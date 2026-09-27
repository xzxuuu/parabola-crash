import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { LOCAL_FIXTURE_PROGRAM_ID } from "./cluster.ts";
import { prepareReferralV4WagerCandidate, type V4WagerInput } from "./referral-v4-wager-candidate.ts";
import type { V4RouteReview } from "./referral-v4-route-preflight.ts";

const program = new PublicKey(LOCAL_FIXTURE_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const owner = new PublicKey("5DkfuQgpgGMdpWbPnNDwnBaNyEzFYYEBpTfGeQLzkF2w");
const referrer = new PublicKey("Hsh6AFMdkiZv2LvuXeFFoeEKMXci7XLxDcKYmJEUmqhq");
const admin = new PublicKey("7PDrHRRfGt9EhjjwgdpsWBQ8mYhNq3CzYRjLCaxqJZBB");
const feeRecipient = new PublicKey("5pnyLWp8oFdTuzAuyhCVjMybeEWStYFJuBpH4MngeYM9");
const delegate = new PublicKey("9xQeWvG816bUx9EPfEsQp9JvT1qc5eEJ9LQzuUjK7w4n");
const sponsor = new PublicKey("So11111111111111111111111111111111111111112");
const campaignHash = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const policyHash = Uint8Array.from({ length: 32 }, (_, index) => index + 33);
const commitment = Buffer.alloc(32, 0xaa);
const stake = 10_000_000n;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const disc = (kind: string, name: string) => createHash("sha256").update(`${kind}:${name}`).digest().subarray(0, 8);
const pda = (seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
const putKey = (data: Buffer, at: number, value: PublicKey) => value.toBuffer().copy(data, at);
const put64 = (data: Buffer, at: number, value: bigint) => data.writeBigUInt64LE(value, at);
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); put64(bytes, 0, value); return bytes; };

const schemas: Record<string, string> = {
  Vault: "admin:pubkey operator:pubkey fee_recipient:pubkey next_seed_commitment:u8x32 next_round_id:u64 active_round_id:u64 total_shares:u64 unsettled_stakes:u64 reserved_payout:u64 operator_bond:u64 accrued_fees:u64 protocol_fee_bps:u16 active:bool paused:bool chain_requires_rotation:bool bump:u8",
  ReferralRouterV4: "vault:pubkey active_campaign:pubkey bump:u8",
  ReferralEscrowV4: "vault:pubkey admin:pubkey promotion_funder:pubkey campaign_id_hash:u8x32 policy_hash:u8x32 starts_at_slot:u64 epoch_length_slots:u64 volume_bps:u16 fee_allocation_bps:u16 max_epoch_award:u64 budget_cap:u64 min_award_lamports:u64 per_owner_epoch_cap:u64 max_owners_per_epoch:u64 total_funded:u64 available:u64 potential_locked:u64 epoch_pool_locked:u64 award_reserved:u64 total_paid:u64 total_withdrawn:u64 pending_bets:u64 unpublished_wager_epochs:u64 activated_slot:u64 closed_slot:u64 phase:u8 bump:u8",
  ReferralEpochV4: "escrow:pubkey index:u64 end_slot:u64 open_bets:u64 pending_stake:u128 settled_volume:u128 owner_count:u64 finalized_owner_count:u64 unallocated_released:bool earned_fees:u128 gross_reserve:u128 locked_max:u64 pool:u64 remaining_pool:u64 summary_hash:u8x32 ever_wagered:bool published:bool bump:u8",
  ReferralBinding: "owner:pubkey referrer:pubkey bound_at_slot:u64 bump:u8",
  OwnerEpochVolumeV4: "escrow:pubkey epoch:pubkey owner:pubkey referrer:pubkey pending_stake:u128 settled_volume:u128 earned_fees:u128 open_bets:u64 award_amount:u64 status:u8 bump:u8",
};
function fixtureIdl() {
  const instruction = (name: string, accounts: string, args: string) => ({
    name, discriminator: [...disc("global", name)],
    accounts: accounts.split(" ").map((item) => { const [account, flags = ""] = item.split(":");
      return { name: account, ...(flags.includes("w") ? { writable: true } : {}),
        ...(flags.includes("s") ? { signer: true } : {}),
        ...(account === "system_program" ? { address: SystemProgram.programId.toBase58() } : {}) }; }),
    args: args.split(" ").map((item) => { const [name, type] = item.split(":"); return { name, type }; }),
  });
  return Buffer.from(JSON.stringify({ address: program.toBase58(), metadata: { name: "crash_bankroll" },
    accounts: Object.keys(schemas).map((name) => ({ name, discriminator: [...disc("account", name)] })),
    types: Object.entries(schemas).map(([name, schema]) => ({ name, type: { kind: "struct",
      fields: schema.split(" ").map((field) => { const [name, type] = field.split(":");
        return { name, type: type === "u8x32" ? { array: ["u8", 32] } : type }; }) } })),
    instructions: [
      instruction("place_referral_bet_v4",
        "vault:w round:w router escrow:w epoch:w binding referrer owner_volume:w bet:w player:ws system_program",
        "nonce:u64 stake:u64 max_cashout_bps:u32"),
      instruction("place_referral_play_bet_v4",
        "vault:w round:w play:w session:w router escrow:w epoch:w binding referrer owner_volume:w play_bet_v4:w delegate:s sponsor:ws system_program",
        "stake:u64 max_cashout_bps:u32"),
    ] }));
}
type Stored = { owner: PublicKey; executable: boolean; data: Buffer; lamports: number };
function programAccount(name: string, size: number, bump: number, lamports = 1_000_000): Stored {
  const data = Buffer.alloc(size); disc("account", name).copy(data); data[size - 1] = bump;
  return { owner: program, executable: false, data, lamports };
}

function fixture() {
  const [vault, vaultBump] = pda("vault");
  const [router, routerBump] = pda("referral_router_v4", vault.toBytes());
  const [binding, bindingBump] = pda("referral_binding", owner.toBytes());
  const [escrow, escrowBump] = pda("referral_escrow_v4", campaignHash);
  const [epoch, epochBump] = pda("referral_epoch_v4", escrow.toBytes(), u64(0n));
  const [ownerVolume] = pda("referral_owner_epoch_v4", escrow.toBytes(), u64(0n), owner.toBytes());
  const [round, roundBump] = pda("round", u64(7n));
  const [play, playBump] = pda("play", owner.toBytes());
  const [session, sessionBump] = pda("play_session", owner.toBytes());
  const [walletBet] = pda("bet_v4", round.toBytes(), owner.toBytes(), u64(123n));
  const [playBet] = pda("play_bet_v4", round.toBytes(), owner.toBytes());
  const programDataAddress = PublicKey.findProgramAddressSync([program.toBytes()], loader)[0];
  const programData = Buffer.alloc(100, 7);
  programData.writeUInt32LE(3, 0); put64(programData, 4, 40n); programData[12] = 1;
  const programDataPointer = Buffer.alloc(36);
  programDataPointer.writeUInt32LE(2, 0); putKey(programDataPointer, 4, programDataAddress);
  const vaultInfo = programAccount("Vault", 198, vaultBump, 10_000_000_000);
  putKey(vaultInfo.data, 8, admin); putKey(vaultInfo.data, 72, feeRecipient);
  put64(vaultInfo.data, 144, 7n); put64(vaultInfo.data, 176, 5_000_000_000n); vaultInfo.data[194] = 1;
  const routerInfo = programAccount("ReferralRouterV4", 73, routerBump);
  putKey(routerInfo.data, 8, vault); putKey(routerInfo.data, 40, escrow);
  const bindingInfo = programAccount("ReferralBinding", 81, bindingBump);
  putKey(bindingInfo.data, 8, owner); putKey(bindingInfo.data, 40, referrer); put64(bindingInfo.data, 72, 20n);
  const escrowInfo = programAccount("ReferralEscrowV4", 318, escrowBump, 3_000_000);
  putKey(escrowInfo.data, 8, vault); putKey(escrowInfo.data, 40, admin);
  putKey(escrowInfo.data, 72, feeRecipient);
  campaignHash.forEach((byte, index) => { escrowInfo.data[104 + index] = byte; });
  policyHash.forEach((byte, index) => { escrowInfo.data[136 + index] = byte; });
  put64(escrowInfo.data, 168, 50n); put64(escrowInfo.data, 176, 100n);
  escrowInfo.data.writeUInt16LE(100, 184); escrowInfo.data.writeUInt16LE(2_000, 186);
  put64(escrowInfo.data, 188, 1_000_000n); put64(escrowInfo.data, 196, 2_000_000n);
  put64(escrowInfo.data, 204, 890_880n); put64(escrowInfo.data, 212, 1_000_000n);
  put64(escrowInfo.data, 220, 10n); put64(escrowInfo.data, 228, 2_000_000n);
  put64(escrowInfo.data, 236, 2_000_000n); put64(escrowInfo.data, 300, 40n); escrowInfo.data[316] = 1;
  const epochInfo = programAccount("ReferralEpochV4", 204, epochBump);
  putKey(epochInfo.data, 8, escrow); put64(epochInfo.data, 40, 0n); put64(epochInfo.data, 48, 149n);
  const roundInfo = programAccount("Round", 191, roundBump);
  putKey(roundInfo.data, 8, vault); put64(roundInfo.data, 40, 7n); put64(roundInfo.data, 48, 120n);
  put64(roundInfo.data, 56, 240n); commitment.copy(roundInfo.data, 64);
  const playInfo = programAccount("PlayAccount", 81, playBump, 50_000_000);
  putKey(playInfo.data, 8, owner); put64(playInfo.data, 40, 50_000_000n);
  const sessionInfo = programAccount("PlaySession", 106, sessionBump);
  putKey(sessionInfo.data, 8, owner); putKey(sessionInfo.data, 40, delegate);
  put64(sessionInfo.data, 72, 300n); put64(sessionInfo.data, 80, 20_000_000n);
  put64(sessionInfo.data, 88, 50_000_000n); sessionInfo.data[104] = 1;
  const system = (lamports: number): Stored => ({ owner: SystemProgram.programId,
    executable: false, data: Buffer.alloc(0), lamports });
  const accounts = new Map<string, Stored>([
    [program.toBase58(), { owner: loader, executable: true, data: programDataPointer, lamports: 1_000_000 }],
    [programDataAddress.toBase58(), { owner: loader, executable: false, data: programData, lamports: 1_000_000 }],
    [vault.toBase58(), vaultInfo], [router.toBase58(), routerInfo],
    [binding.toBase58(), bindingInfo], [escrow.toBase58(), escrowInfo], [epoch.toBase58(), epochInfo],
    [round.toBase58(), roundInfo], [play.toBase58(), playInfo], [session.toBase58(), sessionInfo],
    [referrer.toBase58(), system(1_000_000)], [owner.toBase58(), system(100_000_000)],
  ]);
  const idl = fixtureIdl();
  const review: V4RouteReview = { programId: program, genesisHash: "local-validator-genesis",
    reviewedProgramDataSha256: digest(programData), reviewedIdlSha256: digest(idl),
    idlBytes: idl, campaignIdHash: campaignHash, policyHash };
  let currentSlot = 100;
  let reads = 0;
  const connection = {
    getGenesisHash: async () => "local-validator-genesis",
    getMinimumBalanceForRentExemption: async (size: number) => size === 0 ? 890_880 : 1_000,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], config: unknown) => {
      reads += 1;
      assert.equal(reads === 1 ? config : (config as { commitment: string }).commitment,
        reads === 4 ? "processed" : "finalized");
      return { context: { slot: currentSlot }, value: keys.map((key) => accounts.get(key.toBase58()) ?? null) };
    },
    getSlot: async () => currentSlot,
  } as unknown as V4WagerInput["connection"];
  const base = { connection, review, owner, round: { id: 7n, startSlot: 120n,
    endSlot: 240n, seedCommitmentHex: commitment.toString("hex") }, stake, maxCashoutBps: 20_000 };
  return { base, accounts, addresses: { programDataAddress, vault, router, escrow, epoch, ownerVolume,
    round, play, session, walletBet, playBet }, setSlot: (slot: number) => { currentSlot = slot; }, getReads: () => reads };
}

test("wallet candidate uses the exact V4 owner-bound PDA, data, and account flags", async () => {
  const item = fixture();
  const candidate = await prepareReferralV4WagerCandidate({ ...item.base, funding: "wallet", nonce: 123n });
  assert.equal(candidate.kind, "source-only-v4-wager-candidate");
  assert.equal(candidate.route.kind, "source-only-v4-account-preflight");
  assert.equal(candidate.positionAddress.toBase58(), item.addresses.walletBet.toBase58());
  assert.equal(candidate.observedSlot, 100n);
  assert.equal(candidate.validBeforeSlot, 120n);
  assert.equal(candidate.walletPrincipalAndRentLamports, stake + 2_000n);
  assert.equal(item.getReads(), 4);
  assert.deepEqual([...candidate.instruction.data.subarray(0, 8)], [...disc("global", "place_referral_bet_v4")]);
  assert.equal(candidate.instruction.data.readBigUInt64LE(8), 123n);
  assert.equal(candidate.instruction.data.readBigUInt64LE(16), stake);
  assert.equal(candidate.instruction.data.readUInt32LE(24), 20_000);
  assert.deepEqual(candidate.instruction.keys.map((key) =>
    [key.pubkey.toBase58(), key.isWritable, key.isSigner]), [
    [item.addresses.vault.toBase58(), true, false], [item.addresses.round.toBase58(), true, false],
    [item.addresses.router.toBase58(), false, false], [item.addresses.escrow.toBase58(), true, false],
    [item.addresses.epoch.toBase58(), true, false],
    [candidate.route.binding, false, false], [referrer.toBase58(), false, false],
    [item.addresses.ownerVolume.toBase58(), true, false],
    [item.addresses.walletBet.toBase58(), true, false], [owner.toBase58(), true, true],
    [SystemProgram.programId.toBase58(), false, false],
  ]);
});

test("Play Balance candidate uses owner volume, delegate signature, and sponsor rent payer", async () => {
  const item = fixture();
  const candidate = await prepareReferralV4WagerCandidate({ ...item.base, funding: "play-balance", delegate, sponsor });
  assert.equal(candidate.positionAddress.toBase58(), item.addresses.playBet.toBase58());
  assert.equal(candidate.walletPrincipalAndRentLamports, undefined);
  assert.deepEqual([...candidate.instruction.data.subarray(0, 8)], [...disc("global", "place_referral_play_bet_v4")]);
  assert.equal(candidate.instruction.data.readBigUInt64LE(8), stake);
  assert.equal(candidate.instruction.data.readUInt32LE(16), 20_000);
  assert.deepEqual(candidate.instruction.keys.map((key) => [key.pubkey.toBase58(), key.isWritable, key.isSigner]), [
    [item.addresses.vault.toBase58(), true, false], [item.addresses.round.toBase58(), true, false],
    [item.addresses.play.toBase58(), true, false], [item.addresses.session.toBase58(), true, false],
    [item.addresses.router.toBase58(), false, false], [item.addresses.escrow.toBase58(), true, false],
    [item.addresses.epoch.toBase58(), true, false], [candidate.route.binding, false, false],
    [referrer.toBase58(), false, false], [item.addresses.ownerVolume.toBase58(), true, false],
    [item.addresses.playBet.toBase58(), true, false], [delegate.toBase58(), false, true],
    [sponsor.toBase58(), true, true], [SystemProgram.programId.toBase58(), false, false],
  ]);
});

test("stale slot, changed route, occupied PDA, risk limit, and exhausted session fail before construction", async () => {
  {
    const item = fixture();
    await assert.rejects(prepareReferralV4WagerCandidate({ ...item.base, funding: "wallet", nonce: 123n,
      minRemainingSlots: 0n }), /three remaining slots/);
    assert.equal(item.getReads(), 0);
  }
  {
    const item = fixture(); item.setSlot(117);
    await assert.rejects(prepareReferralV4WagerCandidate({ ...item.base, funding: "wallet", nonce: 123n }), /cutoff is too close/);
  }
  {
    const item = fixture();
    const original = item.base.connection.getMultipleAccountsInfoAndContext.bind(item.base.connection);
    let calls = 0;
    const connection = { ...item.base.connection,
      getMultipleAccountsInfoAndContext: async (...args: Parameters<typeof original>) => {
        calls += 1;
        if (calls === 4) putKey(item.accounts.get(item.addresses.router.toBase58())!.data, 40, owner);
        return original(...args);
      },
    } as V4WagerInput["connection"];
    await assert.rejects(prepareReferralV4WagerCandidate({ ...item.base, connection,
      funding: "wallet", nonce: 123n }), /referral route changed/);
  }
  {
    const item = fixture();
    const original = item.base.connection.getMultipleAccountsInfoAndContext.bind(item.base.connection);
    let calls = 0;
    const connection = { ...item.base.connection,
      getMultipleAccountsInfoAndContext: async (...args: Parameters<typeof original>) => {
        calls += 1;
        if (calls === 4) item.accounts.get(item.addresses.programDataAddress.toBase58())!.data[80] ^= 1;
        return original(...args);
      },
    } as V4WagerInput["connection"];
    await assert.rejects(prepareReferralV4WagerCandidate({ ...item.base, connection,
      funding: "wallet", nonce: 123n }), /processed ProgramData/);
  }
  {
    const item = fixture();
    item.accounts.set(item.addresses.walletBet.toBase58(), programAccount("BetV4", 234, 1));
    await assert.rejects(prepareReferralV4WagerCandidate({ ...item.base, funding: "wallet", nonce: 123n }), /position changed/);
  }
  {
    const item = fixture();
    put64(item.accounts.get(item.addresses.vault.toBase58())!.data, 176, 1n);
    await assert.rejects(prepareReferralV4WagerCandidate({ ...item.base, funding: "wallet", nonce: 123n }), /maximum payout/);
  }
  {
    const item = fixture();
    put64(item.accounts.get(item.addresses.session.toBase58())!.data, 96, 45_000_000n);
    await assert.rejects(prepareReferralV4WagerCandidate({ ...item.base, funding: "play-balance", delegate, sponsor }), /delegated session/);
  }
});

const stagedDevnetIdl = new URL("../../../../target/devnet/staging-v4-governance/crash_bankroll.devnet.json", import.meta.url);
test("candidate instruction bytes and metas agree with the staged V4 Anchor ABI", { skip: !existsSync(stagedDevnetIdl) }, async () => {
  const idl = JSON.parse(readFileSync(stagedDevnetIdl, "utf8")) as { instructions: Array<{
    name: string; discriminator: number[]; accounts: Array<{ writable?: boolean; signer?: boolean }> }> };
  for (const [funding, name] of [["wallet", "place_referral_bet_v4"],
    ["play-balance", "place_referral_play_bet_v4"]] as const) {
    const item = fixture();
    const prepared = await prepareReferralV4WagerCandidate(funding === "wallet"
      ? { ...item.base, funding, nonce: 123n }
      : { ...item.base, funding, delegate, sponsor });
    const instruction = idl.instructions.find((value) => value.name === name);
    assert.ok(instruction, `${name} must exist in the staged V4 IDL`);
    assert.deepEqual([...prepared.instruction.data.subarray(0, 8)], instruction.discriminator);
    assert.deepEqual(prepared.instruction.keys.map((account) => [account.isWritable, account.isSigner]),
      instruction.accounts.map((account) => [!!account.writable, !!account.signer]));
  }
});

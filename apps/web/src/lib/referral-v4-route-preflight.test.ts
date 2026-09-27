import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { LOCAL_FIXTURE_PROGRAM_ID } from "./cluster.ts";
import { availableWagerModes, type VerifiedWagerRoutes } from "./referral-wager-mode.ts";
import { readFinalizedV4RoutePreflight, type V4RouteReview } from "./referral-v4-route-preflight.ts";

const program = new PublicKey(LOCAL_FIXTURE_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const owner = new PublicKey("5DkfuQgpgGMdpWbPnNDwnBaNyEzFYYEBpTfGeQLzkF2w");
const referrer = new PublicKey("Hsh6AFMdkiZv2LvuXeFFoeEKMXci7XLxDcKYmJEUmqhq");
const admin = new PublicKey("7PDrHRRfGt9EhjjwgdpsWBQ8mYhNq3CzYRjLCaxqJZBB");
const feeRecipient = new PublicKey("5pnyLWp8oFdTuzAuyhCVjMybeEWStYFJuBpH4MngeYM9");
const campaignHash = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const policyHash = Uint8Array.from({ length: 32 }, (_, index) => index + 33);
const stake = 10_000_000n;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const disc = (kind: string, name: string) => createHash("sha256").update(`${kind}:${name}`).digest().subarray(0, 8);
const derive = (seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
const write64 = (bytes: Buffer, at: number, value: bigint) => bytes.writeBigUInt64LE(value, at);
const putKey = (bytes: Buffer, at: number, value: PublicKey) => value.toBuffer().copy(bytes, at);

const schemas: Record<string, string> = {
  Vault: "admin:pubkey operator:pubkey fee_recipient:pubkey next_seed_commitment:u8x32 next_round_id:u64 active_round_id:u64 total_shares:u64 unsettled_stakes:u64 reserved_payout:u64 operator_bond:u64 accrued_fees:u64 protocol_fee_bps:u16 active:bool paused:bool chain_requires_rotation:bool bump:u8",
  ReferralRouterV4: "vault:pubkey active_campaign:pubkey bump:u8",
  ReferralEscrowV4: "vault:pubkey admin:pubkey promotion_funder:pubkey campaign_id_hash:u8x32 policy_hash:u8x32 starts_at_slot:u64 epoch_length_slots:u64 volume_bps:u16 fee_allocation_bps:u16 max_epoch_award:u64 budget_cap:u64 min_award_lamports:u64 per_owner_epoch_cap:u64 max_owners_per_epoch:u64 total_funded:u64 available:u64 potential_locked:u64 epoch_pool_locked:u64 award_reserved:u64 total_paid:u64 total_withdrawn:u64 pending_bets:u64 unpublished_wager_epochs:u64 activated_slot:u64 closed_slot:u64 phase:u8 bump:u8",
  ReferralEpochV4: "escrow:pubkey index:u64 end_slot:u64 open_bets:u64 pending_stake:u128 settled_volume:u128 owner_count:u64 finalized_owner_count:u64 unallocated_released:bool earned_fees:u128 gross_reserve:u128 locked_max:u64 pool:u64 remaining_pool:u64 summary_hash:u8x32 ever_wagered:bool published:bool bump:u8",
  ReferralBinding: "owner:pubkey referrer:pubkey bound_at_slot:u64 bump:u8",
  OwnerEpochVolumeV4: "escrow:pubkey epoch:pubkey owner:pubkey referrer:pubkey pending_stake:u128 settled_volume:u128 earned_fees:u128 open_bets:u64 award_amount:u64 status:u8 bump:u8",
};

function idlBytes() {
  const accounts = Object.keys(schemas).map((name) => ({ name, discriminator: [...disc("account", name)] }));
  const types = Object.entries(schemas).map(([name, schema]) => ({ name, type: { kind: "struct", fields:
    schema.split(" ").map((field) => { const [fieldName, type] = field.split(":");
      return { name: fieldName, type: type === "u8x32" ? { array: ["u8", 32] } : type }; }) } }));
  const instruction = (name: string, accountText: string, argText: string) => ({
    name, discriminator: [...disc("global", name)],
    accounts: accountText.split(" ").map((part) => { const [account, flags = ""] = part.split(":");
      return { name: account, ...(flags.includes("w") ? { writable: true } : {}),
        ...(flags.includes("s") ? { signer: true } : {}),
        ...(account === "system_program" ? { address: SystemProgram.programId.toBase58() } : {}) }; }),
    args: argText.split(" ").map((part) => { const [arg, type] = part.split(":"); return { name: arg, type }; }),
  });
  const value = { address: program.toBase58(), metadata: { name: "crash_bankroll" }, accounts, types,
    instructions: [
      instruction("place_referral_bet_v4",
        "vault:w round:w router escrow:w epoch:w binding referrer owner_volume:w bet:w player:ws system_program",
        "nonce:u64 stake:u64 max_cashout_bps:u32"),
      instruction("place_referral_play_bet_v4",
        "vault:w round:w play:w session:w router escrow:w epoch:w binding referrer owner_volume:w play_bet_v4:w delegate:s sponsor:ws system_program",
        "stake:u64 max_cashout_bps:u32"),
    ] };
  return Buffer.from(JSON.stringify(value));
}

type FixtureAccount = { owner: PublicKey; executable: boolean; data: Buffer; lamports: number };
function account(name: string, size: number, bump: number, lamports = 1_000_000): FixtureAccount {
  const data = Buffer.alloc(size);
  disc("account", name).copy(data, 0);
  data[size - 1] = bump;
  return { owner: program, executable: false, data, lamports };
}

function fixture() {
  const [vault, vaultBump] = derive("vault");
  const [router, routerBump] = derive("referral_router_v4", vault.toBytes());
  const [binding, bindingBump] = derive("referral_binding", owner.toBytes());
  const [escrow, escrowBump] = derive("referral_escrow_v4", campaignHash);
  const epochIndex = Buffer.alloc(8);
  const [epoch, epochBump] = derive("referral_epoch_v4", escrow.toBytes(), epochIndex);
  const [ownerVolume, ownerVolumeBump] = derive("referral_owner_epoch_v4", escrow.toBytes(), epochIndex, owner.toBytes());
  const programDataAddress = PublicKey.findProgramAddressSync([program.toBytes()], loader)[0];
  const programData = Buffer.alloc(100, 7);
  programData.writeUInt32LE(3, 0); write64(programData, 4, 40n); programData[12] = 1;
  const programAccount = Buffer.alloc(36);
  programAccount.writeUInt32LE(2, 0); putKey(programAccount, 4, programDataAddress);
  const vaultAccount = account("Vault", 198, vaultBump);
  putKey(vaultAccount.data, 8, admin); putKey(vaultAccount.data, 72, feeRecipient);
  const routerAccount = account("ReferralRouterV4", 73, routerBump);
  putKey(routerAccount.data, 8, vault); putKey(routerAccount.data, 40, escrow);
  const bindingAccount = account("ReferralBinding", 81, bindingBump);
  putKey(bindingAccount.data, 8, owner); putKey(bindingAccount.data, 40, referrer);
  write64(bindingAccount.data, 72, 20n);
  const escrowAccount = account("ReferralEscrowV4", 318, escrowBump, 3_000_000);
  putKey(escrowAccount.data, 8, vault); putKey(escrowAccount.data, 40, admin);
  putKey(escrowAccount.data, 72, feeRecipient);
  Buffer.from(campaignHash).copy(escrowAccount.data, 104);
  Buffer.from(policyHash).copy(escrowAccount.data, 136);
  write64(escrowAccount.data, 168, 50n); write64(escrowAccount.data, 176, 100n);
  escrowAccount.data.writeUInt16LE(100, 184); escrowAccount.data.writeUInt16LE(2_000, 186);
  write64(escrowAccount.data, 188, 1_000_000n); write64(escrowAccount.data, 196, 2_000_000n);
  write64(escrowAccount.data, 204, 890_880n); write64(escrowAccount.data, 212, 1_000_000n);
  write64(escrowAccount.data, 220, 10n); write64(escrowAccount.data, 228, 2_000_000n);
  write64(escrowAccount.data, 236, 2_000_000n); write64(escrowAccount.data, 300, 40n);
  escrowAccount.data[316] = 1;
  const epochAccount = account("ReferralEpochV4", 204, epochBump);
  putKey(epochAccount.data, 8, escrow); write64(epochAccount.data, 40, 0n);
  write64(epochAccount.data, 48, 149n);
  const idl = idlBytes();
  const review: V4RouteReview = { programId: program, genesisHash: "local-validator-genesis",
    reviewedProgramDataSha256: digest(programData), reviewedIdlSha256: digest(idl),
    idlBytes: idl, campaignIdHash: campaignHash, policyHash };
  const accounts = new Map<string, FixtureAccount>([
    [program.toBase58(), { owner: loader, executable: true, data: programAccount, lamports: 1_000_000 }],
    [programDataAddress.toBase58(), { owner: loader, executable: false, data: programData, lamports: 1_000_000 }],
    [vault.toBase58(), vaultAccount], [router.toBase58(), routerAccount],
    [binding.toBase58(), bindingAccount], [escrow.toBase58(), escrowAccount],
    [epoch.toBase58(), epochAccount],
    [referrer.toBase58(), { owner: SystemProgram.programId, executable: false,
      data: Buffer.alloc(0), lamports: 1_000_000 }],
  ]);
  let calls = 0;
  const connection = {
    getGenesisHash: async () => "local-validator-genesis",
    getMinimumBalanceForRentExemption: async (size: number) => size === 0 ? 890_880 : 1_000,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], config: unknown) => {
      calls += 1;
      assert.equal(calls === 1 ? config : (config as { commitment: string }).commitment, "finalized");
      return { context: { slot: 100 }, value: keys.map((key) => accounts.get(key.toBase58()) ?? null) };
    },
  } as unknown as Pick<Connection,
    "getGenesisHash" | "getMultipleAccountsInfoAndContext" | "getMinimumBalanceForRentExemption">;
  return { connection, review, accounts, addresses: { router, escrow, epoch, binding, ownerVolume, ownerVolumeBump,
    programDataAddress, referrer }, getCalls: () => calls };
}

test("finalized V4 identity and funded campaign are a read-only source proof", async () => {
  const item = fixture();
  const snapshot = await readFinalizedV4RoutePreflight(item.connection, item.review, owner, stake);
  assert.equal(snapshot.kind, "source-only-v4-account-preflight");
  assert.equal(snapshot.escrow, item.addresses.escrow.toBase58());
  assert.equal(snapshot.epochIndex, "0");
  assert.equal(snapshot.ownerVolumeExists, false);
  assert.equal(snapshot.placementBudgetLamports, "100000");
  assert.equal(item.getCalls(), 3);
  // The private route brand still cannot be obtained from this proof.
  assert.deepEqual(availableWagerModes("wallet", snapshot as unknown as VerifiedWagerRoutes), ["standard"]);
  assert.deepEqual(availableWagerModes("play-balance", snapshot as unknown as VerifiedWagerRoutes), ["standard"]);
});

test("wrong IDL, full ProgramData, and campaign account identity fail closed", async () => {
  {
    const item = fixture();
    await assert.rejects(readFinalizedV4RoutePreflight(item.connection,
      { ...item.review, reviewedIdlSha256: "0".repeat(64) }, owner, stake), /raw-byte digest/);
    assert.equal(item.getCalls(), 0);
  }
  {
    const item = fixture();
    const idl = JSON.parse(Buffer.from(item.review.idlBytes).toString("utf8"));
    idl.instructions[0].accounts[0].writable = false;
    const bytes = Buffer.from(JSON.stringify(idl));
    await assert.rejects(readFinalizedV4RoutePreflight(item.connection,
      { ...item.review, idlBytes: bytes, reviewedIdlSha256: digest(bytes) }, owner, stake),
    /instruction ABI differs/);
    assert.equal(item.getCalls(), 0);
  }
  {
    const item = fixture();
    item.accounts.get(item.addresses.programDataAddress.toBase58())!.data[60] ^= 1;
    await assert.rejects(readFinalizedV4RoutePreflight(item.connection, item.review, owner, stake), /full ProgramData/);
  }
  {
    const item = fixture();
    putKey(item.accounts.get(item.addresses.router.toBase58())!.data, 40, owner);
    await assert.rejects(readFinalizedV4RoutePreflight(item.connection, item.review, owner, stake), /active V4 escrow/);
  }
  {
    const item = fixture();
    item.accounts.get(item.addresses.escrow.toBase58())!.data[104] ^= 1;
    await assert.rejects(readFinalizedV4RoutePreflight(item.connection, item.review, owner, stake), /campaign.*identity|canonical V4/i);
  }
  {
    const item = fixture();
    const wrongPolicy = Uint8Array.from(policyHash); wrongPolicy[0] ^= 1;
    await assert.rejects(readFinalizedV4RoutePreflight(item.connection,
      { ...item.review, policyHash: wrongPolicy }, owner, stake), /active campaign policy/);
  }
});

test("existing owner may wager when its epoch owner cohort is full", async () => {
  const item = fixture();
  const epoch = item.accounts.get(item.addresses.epoch.toBase58())!;
  write64(epoch.data, 96, 10n);
  const ownerVolume = account("OwnerEpochVolumeV4", 202, item.addresses.ownerVolumeBump);
  putKey(ownerVolume.data, 8, item.addresses.escrow);
  putKey(ownerVolume.data, 40, item.addresses.epoch);
  putKey(ownerVolume.data, 72, owner); putKey(ownerVolume.data, 104, referrer);
  item.accounts.set(item.addresses.ownerVolume.toBase58(), ownerVolume);
  const result = await readFinalizedV4RoutePreflight(item.connection, item.review, owner, stake);
  assert.equal(result.ownerVolumeExists, true);
  putKey(ownerVolume.data, 104, admin);
  await assert.rejects(readFinalizedV4RoutePreflight(fixtureWithOwnerVolume(item), item.review, owner, stake),
    /owner V4 epoch account identity/);
});

function fixtureWithOwnerVolume(item: ReturnType<typeof fixture>) {
  // Reuse the fixture map with a fresh call counter and the same finalized slot.
  return { getGenesisHash: async () => "local-validator-genesis",
    getMinimumBalanceForRentExemption: async (size: number) => size === 0 ? 890_880 : 1_000,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => ({ context: { slot: 100 },
      value: keys.map((key) => item.accounts.get(key.toBase58()) ?? null) }),
  } as unknown as Pick<Connection,
    "getGenesisHash" | "getMultipleAccountsInfoAndContext" | "getMinimumBalanceForRentExemption">;
}

test("recent binding, wrong epoch, weak referrer, and budget exhaustion fail closed", async () => {
  const cases: Array<[string, (item: ReturnType<typeof fixture>) => void, RegExp]> = [
    ["binding", (item) => write64(item.accounts.get(item.addresses.binding.toBase58())!.data, 72, 100n), /binding is too recent/],
    ["epoch", (item) => write64(item.accounts.get(item.addresses.epoch.toBase58())!.data, 40, 1n), /campaign.*epoch|canonical V4/i],
    ["recipient", (item) => { item.accounts.get(item.addresses.referrer.toBase58())!.lamports = 1; }, /funded System wallet/],
    ["budget", (item) => { write64(item.accounts.get(item.addresses.escrow.toBase58())!.data, 236, 0n); }, /escrow budget is ineligible/],
  ];
  for (const [label, change, pattern] of cases) {
    const item = fixture(); change(item);
    await assert.rejects(readFinalizedV4RoutePreflight(item.connection, item.review, owner, stake), pattern, label);
  }
});

test("campaign changes and finalized cohort rollover cannot be stitched across reads", async () => {
  {
    const item = fixture();
    const original = item.connection.getMultipleAccountsInfoAndContext.bind(item.connection);
    let reads = 0;
    const connection = { ...item.connection,
      getMultipleAccountsInfoAndContext: async (...args: Parameters<typeof original>) => {
        reads += 1;
        if (reads === 3) putKey(item.accounts.get(item.addresses.router.toBase58())!.data, 40, owner);
        return original(...args);
      },
    } as typeof item.connection;
    await assert.rejects(readFinalizedV4RoutePreflight(connection, item.review, owner, stake), /canonical V4/);
  }
  {
    const item = fixture();
    const original = item.connection.getMultipleAccountsInfoAndContext.bind(item.connection);
    let reads = 0;
    const connection = { ...item.connection,
      getMultipleAccountsInfoAndContext: async (...args: Parameters<typeof original>) => {
        const value = await original(...args);
        reads += 1;
        return { ...value, context: { ...value.context, slot: reads === 3 ? 150 : reads === 2 ? 149 : 100 } };
      },
    } as typeof item.connection;
    await assert.rejects(readFinalizedV4RoutePreflight(connection, item.review, owner, stake), /finalized epoch changed/);
  }
});

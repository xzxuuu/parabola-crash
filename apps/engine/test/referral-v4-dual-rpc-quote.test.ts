import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  type AccountInfo, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { pairedFinalizedFloor, quoteV4SponsorPlacement,
  reserveVerifiedV4SponsorPlacement } from
  "../src/referral-v4-dual-rpc-quote.ts";
import { V4SponsorLedger } from "../src/referral-v4-sponsor-ledger.ts";
import { prepareV4SponsorPlacementV1 }
  from "../src/referral-v4-sponsor-lifecycle.ts";

type Account = AccountInfo<Buffer> | null;
const program = new PublicKey(DEVNET_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const owner = Keypair.generate().publicKey;
const delegate = Keypair.generate();
const sponsor = Keypair.generate();
const referrer = Keypair.generate().publicKey;
const roundId = 8n;
const epochIndex = 0n;
const stake = 10_000_000n;
const maxCashoutBps = 20_000;
const campaignHash = createHash("sha256").update("quote test campaign").digest();
const policyHash = createHash("sha256").update("quote test policy").digest();
const seedHash = createHash("sha256").update("quote test seed").digest();
const blockhash = Keypair.generate().publicKey.toBase58();
const floorBlockhash = Keypair.generate().publicKey.toBase58();
const parentBlockhash = Keypair.generate().publicKey.toBase58();
const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const pda = (seed: string, ...parts: Uint8Array[]) => PublicKey.findProgramAddressSync(
  [Buffer.from(seed), ...parts], program);
const vaultAddress = pda("vault")[0];
const roundAddress = pda("round", u64(roundId))[0];
const playAddress = pda("play", owner.toBuffer())[0];
const sessionAddress = pda("play_session", owner.toBuffer())[0];
const routerAddress = pda("referral_router_v4", vaultAddress.toBuffer())[0];
const escrowAddress = pda("referral_escrow_v4", campaignHash)[0];
const epochAddress = pda("referral_epoch_v4", escrowAddress.toBuffer(), u64(epochIndex))[0];
const bindingAddress = pda("referral_binding", owner.toBuffer())[0];
const volumeAddress = pda("referral_owner_epoch_v4", escrowAddress.toBuffer(), u64(epochIndex), owner.toBuffer())[0];
const betAddress = pda("play_bet_v4", roundAddress.toBuffer(), owner.toBuffer())[0];
const programDataAddress = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
const accountMeta = [
  ["vault", true, false, vaultAddress], ["round", true, false, roundAddress],
  ["play", true, false, playAddress], ["session", true, false, sessionAddress],
  ["router", false, false, routerAddress], ["escrow", true, false, escrowAddress],
  ["epoch", true, false, epochAddress], ["binding", false, false, bindingAddress],
  ["referrer", false, false, referrer], ["owner_volume", true, false, volumeAddress],
  ["play_bet_v4", true, false, betAddress], ["delegate", false, true, delegate.publicKey],
  ["sponsor", true, true, sponsor.publicKey], ["system_program", false, false, SystemProgram.programId],
] as const;
const disc = createHash("sha256").update("global:place_referral_play_bet_v4").digest().subarray(0, 8);
const idl = Buffer.from(JSON.stringify({ address: program.toBase58(), metadata: { name: "crash_bankroll" },
  instructions: [{ name: "place_referral_play_bet_v4", discriminator: [...disc],
    accounts: accountMeta.map(([name, writable, signer]) => ({ name, writable, signer,
      ...(name === "system_program" ? { address: SystemProgram.programId.toBase58() } : {}),
    })), args: [{ name: "stake", type: "u64" }, { name: "max_cashout_bps", type: "u32" }],
  }],
}));
function account(data: Buffer, ownerKey = program, lamports = 2_000_000): AccountInfo<Buffer> {
  return { data, owner: ownerKey, lamports, executable: false, rentEpoch: 0 };
}
function write64(data: Buffer, at: number, value: bigint) { data.writeBigUInt64LE(value, at); }
function writeKey(data: Buffer, at: number, value: PublicKey) { value.toBuffer().copy(data, at); }
function sourceAccount(name: string, size: number, bump: number, lamports?: number): AccountInfo<Buffer> {
  const data = Buffer.alloc(size);
  createHash("sha256").update(`account:${name}`).digest().subarray(0, 8).copy(data);
  data[size - 1] = bump;
  return account(data, program, lamports);
}
function fixture() {
  const programData = Buffer.alloc(46);
  programData.writeUInt32LE(3, 0); write64(programData, 4, 10n);
  programData[12] = 0;
  const executable = Buffer.alloc(36);
  executable.writeUInt32LE(2, 0); programDataAddress.toBuffer().copy(executable, 4);
  const vault = sourceAccount("Vault", 198, pda("vault")[1], 10_000_000_000);
  writeKey(vault.data, 8, Keypair.generate().publicKey);
  writeKey(vault.data, 72, Keypair.generate().publicKey);
  write64(vault.data, 144, roundId); write64(vault.data, 176, 5_000_000_000n);
  vault.data[194] = 1;
  const round = sourceAccount("Round", 191, pda("round", u64(roundId))[1]);
  writeKey(round.data, 8, vaultAddress);
  write64(round.data, 40, roundId); write64(round.data, 48, 130n); write64(round.data, 56, 250n);
  seedHash.copy(round.data, 64);
  const play = sourceAccount("PlayAccount", 81, pda("play", owner.toBuffer())[1]);
  writeKey(play.data, 8, owner); write64(play.data, 40, 1_000_000_000n);
  const session = sourceAccount("PlaySession", 106, pda("play_session", owner.toBuffer())[1]);
  writeKey(session.data, 8, owner); writeKey(session.data, 40, delegate.publicKey);
  write64(session.data, 72, 300n); write64(session.data, 80, 1_000_000_000n);
  write64(session.data, 88, 1_000_000_000n); session.data[104] = 1;
  const router = sourceAccount("ReferralRouterV4", 73, pda("referral_router_v4", vaultAddress.toBuffer())[1]);
  writeKey(router.data, 8, vaultAddress); writeKey(router.data, 40, escrowAddress);
  const escrow = sourceAccount("ReferralEscrowV4", 318, pda("referral_escrow_v4", campaignHash)[1],
    104_000_000);
  writeKey(escrow.data, 8, vaultAddress); vault.data.subarray(8, 40).copy(escrow.data, 40);
  vault.data.subarray(72, 104).copy(escrow.data, 72);
  campaignHash.copy(escrow.data, 104); policyHash.copy(escrow.data, 136);
  write64(escrow.data, 168, 80n); write64(escrow.data, 176, 100n);
  escrow.data.writeUInt16LE(100, 184); write64(escrow.data, 188, 10_000_000n);
  write64(escrow.data, 196, 100_000_000n); write64(escrow.data, 220, 5n);
  write64(escrow.data, 228, 100_000_000n); write64(escrow.data, 236, 100_000_000n);
  write64(escrow.data, 300, 80n); escrow.data[316] = 1;
  const epoch = sourceAccount("ReferralEpochV4", 204,
    pda("referral_epoch_v4", escrowAddress.toBuffer(), u64(epochIndex))[1]);
  writeKey(epoch.data, 8, escrowAddress); write64(epoch.data, 48, 179n);
  const binding = sourceAccount("ReferralBinding", 81, pda("referral_binding", owner.toBuffer())[1]);
  writeKey(binding.data, 8, owner); writeKey(binding.data, 40, referrer);
  write64(binding.data, 72, 90n);
  const keys = [program, programDataAddress, vaultAddress, roundAddress, playAddress,
    sessionAddress, routerAddress, escrowAddress, epochAddress, bindingAddress,
    referrer, volumeAddress, betAddress, sponsor.publicKey];
  const accounts: Account[] = [
    { ...account(executable, loader), executable: true }, account(programData, loader),
    vault, round, play, session, router, escrow, epoch, binding,
    account(Buffer.alloc(0), SystemProgram.programId, 1_000_000), null, null,
    account(Buffer.alloc(0), SystemProgram.programId, 50_000_000),
  ];
  const data = Buffer.alloc(20); disc.copy(data); write64(data, 8, stake);
  data.writeUInt32LE(maxCashoutBps, 16);
  const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: blockhash });
  tx.add(new TransactionInstruction({ programId: program, data,
    keys: accountMeta.map(([, isWritable, isSigner, pubkey]) => ({ pubkey, isWritable, isSigner })) }));
  tx.partialSign(delegate);
  const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const pins = { genesisHash: DEVNET_GENESIS_HASH, programId: program,
    programDataSha256: digest(programData), idlSha256: digest(idl), idlBytes: idl };
  const expected = { sponsor: sponsor.publicKey, owner, referrer,
    delegate: delegate.publicKey, roundId, epochIndex,
    campaignIdHash: campaignHash, stake, maxCashoutBps };
  const review = { policyHash, roundStartSlot: 130n, roundEndSlot: 250n, seedCommitment: seedHash };
  return { keys, accounts, raw, pins, expected, review };
}
type Fake = Pick<Connection, "rpcEndpoint" | "getGenesisHash" | "getMultipleAccountsInfoAndContext" |
  "getMinimumBalanceForRentExemption" | "getLatestBlockhashAndContext" |
  "isBlockhashValid" | "getFeeForMessage" | "getSlot" | "getBlockHeight" |
  "getBlocks" | "getBlock">;
let provider = 0;
function rpc(f: ReturnType<typeof fixture>, changes: { endpoint?: string; genesis?: string; snapshotSlot?: number;
  currentSlot?: number; rent?: number; fee?: number | null; blockhash?: string;
  accountIndex?: number; account?: Account; blockValid?: boolean;
  finalizedTip?: number; produced?: number[]; floorHash?: string;
  floorHeight?: number | null; noFloorBlock?: boolean } = {}): Fake {
  const accounts = f.accounts.slice();
  if (changes.accountIndex !== undefined) accounts[changes.accountIndex] = changes.account ?? null;
  return {
    rpcEndpoint: changes.endpoint ?? `https://provider-${++provider}.example/rpc`,
    getGenesisHash: async () => changes.genesis ?? DEVNET_GENESIS_HASH,
    getMultipleAccountsInfoAndContext: async (keys) => {
      if (keys.length === 2) return { context: { slot: 90 }, value: accounts.slice(0, 2) };
      assert.deepEqual(keys.map((key) => key.toBase58()), f.keys.map((key) => key.toBase58()));
      return { context: { slot: changes.snapshotSlot ?? 100 }, value: accounts };
    },
    getMinimumBalanceForRentExemption: async (size) => changes.rent ??
      ({ 0: 890_880, 198: 2_000_000, 202: 2_500_000, 298: 3_000_000, 318: 4_000_000 } as Record<number, number>)[size]!,
    getLatestBlockhashAndContext: async () => ({ context: { slot: 100 }, value: {
      blockhash: changes.blockhash ?? blockhash, lastValidBlockHeight: 200 } }),
    isBlockhashValid: async () => ({ context: { slot: 100 }, value: changes.blockValid ?? true }),
    getFeeForMessage: async () => ({ context: { slot: 100 }, value: changes.fee === undefined ? 10_000 : changes.fee }),
    getSlot: async (commitment) => commitment === "finalized"
      ? changes.finalizedTip ?? 91 : changes.currentSlot ?? 100,
    getBlockHeight: async () => 100,
    getBlocks: async (start, end) => (changes.produced ?? [88, 90])
      .filter((value) => value >= start && value <= (end ?? start)),
    getBlock: async () => changes.noFloorBlock ? null : ({
      blockhash: changes.floorHash ?? floorBlockhash,
      previousBlockhash: parentBlockhash,
      parentSlot: 88,
      blockHeight: changes.floorHeight === undefined ? 89 : changes.floorHeight,
    }),
  } as Fake;
}
function ledger() {
  return new V4SponsorLedger(":memory:", { genesisHash: DEVNET_GENESIS_HASH,
    programId: program.toBase58(), programDataSha256: fixture().pins.programDataSha256,
    sponsor: sponsor.publicKey.toBase58() }, {
    rollingDayPermanentLamports: 50_000_000n,
    outstandingPlayBetRentLamports: 50_000_000n, minimumWalletReserveLamports: 1_000_000n,
    uniqueOwnersPerEpoch: 5, uniqueOwnersPerReferrerEpoch: 5,
    ownerActionsPerWindow: 5, referrerActionsPerWindow: 5,
    globalActionsPerWindow: 5, actionWindowMs: 60_000,
    campaigns: { [escrowAddress.toBase58()]: { permanentLamports: 50_000_000n } },
  });
}
test("dual RPC quote binds exact message, matched accounts, fees, rents, and sponsor balance", async () => {
  const f = fixture();
  const quoted = await quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f)]);
  assert.equal(quoted.quote.observedSlot, 100n);
  assert.equal(quoted.quote.finalizedFloorSlot, 90n);
  assert.equal(quoted.quote.finalizedFloorBlockHeight, 89n);
  assert.equal(quoted.quote.finalizedFloorBlockhash, floorBlockhash);
  assert.equal(quoted.quote.firstOwnerInEpoch, true);
  assert.equal(quoted.quote.ownerRentLamports, 2_500_000n);
  assert.equal(quoted.quote.playBetRentLamports, 3_000_000n);
  const journal = ledger();
  try {
    assert.equal(reserveVerifiedV4SponsorPlacement(journal, quoted).status, "reserved_unsigned");
    assert.throws(() => reserveVerifiedV4SponsorPlacement(journal,
      { inspected: quoted.inspected, quote: quoted.quote }), /not produced/);
  } finally { journal.close(); }
});
test("referral preparation rejects fresh cutoffs or stale evidence after the finalized-floor proof", async (t) => {
  for (const mutation of ["slot cutoff", "height cutoff", "epoch cutoff", "invalid hash",
    "stale validity", "regressed slot", "regressed height", "slot skew",
    "height skew", "malformed tip", "late validity"] as const) {
    const f = fixture();
    if (mutation === "epoch cutoff") {
      f.review.roundStartSlot = 200n;
      write64(f.accounts[3]!.data, 48, 200n);
    }
    const providers = [rpc(f), rpc(f)] as const;
    const journal = ledger();
    let floorComplete = false;
    providers.forEach((provider, index) => {
      const header = provider.getBlock.bind(provider);
      t.mock.method(provider, "getBlock", async (...args: Parameters<Fake["getBlock"]>) => {
        const result = await header(...args);
        floorComplete = true;
        return result;
      });
      t.mock.method(provider, "getSlot", async (commitment: string) => {
        if (commitment === "finalized") return 91;
        if (!floorComplete) return 100;
        if (mutation === "slot cutoff") return 127;
        if (mutation === "epoch cutoff") return 177;
        if (mutation === "regressed slot") return 99;
        if (mutation === "slot skew") return index === 0 ? 100 : 103;
        if (mutation === "malformed tip") return NaN;
        return 101;
      });
      t.mock.method(provider, "getBlockHeight", async () => !floorComplete ? 100
        : mutation === "height cutoff" ? 180
          : mutation === "regressed height" ? 99
            : mutation === "height skew" ? (index === 0 ? 100 : 103) : 101);
      t.mock.method(provider, "isBlockhashValid", async () => ({
        context: { slot: !floorComplete || mutation === "stale validity" ? 100
          : mutation === "late validity" ? 127 : 101 },
        value: !floorComplete || mutation !== "invalid hash",
      }));
    });
    try {
      await assert.rejects(prepareV4SponsorPlacementV1(journal, f.raw,
        f.pins, f.expected, f.review, providers as unknown as
          Parameters<typeof prepareV4SponsorPlacementV1>[5], 1_000_000),
      /post-floor|during the finalized floor proof/, mutation);
      assert.equal(floorComplete, true, mutation);
      assert.equal(journal.snapshot(1_000_000).pendingIntentCount, 0, mutation);
      assert.equal(journal.snapshot(1_000_000).outstandingPlayBetRentLamports, 0n, mutation);
      assert.equal(journal.haltReason(), null, mutation);
    } finally { journal.close(); }
  }
});
test("referral quote retains its original floor and expiry while certifying fresh validity context", async (t) => {
  const f = fixture();
  const providers = [rpc(f), rpc(f)] as const;
  const journal = ledger();
  let floorComplete = false;
  let freshValidityReads = 0;
  providers.forEach((provider) => {
    const header = provider.getBlock.bind(provider);
    t.mock.method(provider, "getBlock", async (...args: Parameters<Fake["getBlock"]>) => {
      const result = await header(...args);
      floorComplete = true;
      return result;
    });
    t.mock.method(provider, "getSlot", async (commitment: string) =>
      commitment === "finalized" ? 91 : floorComplete ? 101 : 100);
    t.mock.method(provider, "getBlockHeight", async () => floorComplete ? 101 : 100);
    t.mock.method(provider, "isBlockhashValid", async (hash: string,
      config: { commitment: string; minContextSlot: number }) => {
      assert.equal(hash, blockhash);
      if (floorComplete) {
        assert.equal(config.commitment, "processed");
        assert.equal(config.minContextSlot, 101);
        freshValidityReads++;
      }
      return { context: { slot: floorComplete ? 102 : 100 }, value: true };
    });
  });
  try {
    const quoted = await quoteV4SponsorPlacement(f.raw, f.pins, f.expected,
      f.review, providers);
    assert.equal(freshValidityReads, 2);
    assert.equal(quoted.quote.observedSlot, 102n);
    assert.equal(quoted.quote.observedBlockHeight, 101n);
    assert.equal(quoted.quote.lastValidBlockHeight, 200n);
    assert.equal(quoted.quote.finalizedFloorSlot, 90n);
    assert.equal(quoted.quote.finalizedFloorBlockHeight, 89n);
    assert.equal(reserveVerifiedV4SponsorPlacement(journal, quoted).status,
      "reserved_unsigned");
  } finally { journal.close(); }
});
test("finalized floor accepts skipped slots but denies missing or disagreeing block evidence", async () => {
  const f = fixture();
  const first = rpc(f);
  const second = rpc(f);
  const quoted = await quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [first, second]);
  assert.equal(quoted.quote.finalizedFloorSlot, 90n);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { produced: [88] })]), /produced-block lists disagree/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f, { produced: [88] }), rpc(f, { produced: [88] })]),
  /precedes reviewed program context/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { floorHash: Keypair.generate().publicKey.toBase58() })]), /block header/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f, { floorHash: "not-a-blockhash" }),
      rpc(f, { floorHash: "not-a-blockhash" })]), /block header/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { floorHeight: 88 })]), /block header/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { noFloorBlock: true })]), /block header/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f, { floorHeight: 100 }), rpc(f, { floorHeight: 100 })]),
  /before the observed processed tip/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f, { produced: [] }), rpc(f, { produced: [] })]), /produced-block lists disagree/);
});
test("finalized floor uses a stable block behind both provider tips", async () => {
  const ranges: Array<[number, number]> = [];
  const provider = (tip: number) => ({
    getSlot: async () => tip,
    getBlocks: async (start: number, end: number) => {
      ranges.push([start, end]);
      return end === 200 ? [190, 192, 200] : [190, 192];
    },
    getBlock: async (selected: number) => {
      if (selected === 200) return null;
      assert.equal(selected, 192);
      return { blockHeight: 180, parentSlot: 191,
        blockhash: floorBlockhash, previousBlockhash: parentBlockhash };
    },
  });
  const floor = await pairedFinalizedFloor([provider(200), provider(201)] as
    unknown as Parameters<typeof pairedFinalizedFloor>[0],
    300n, 300n, 100n);
  assert.equal(floor.finalizedFloorSlot, 192n);
  assert.deepEqual(ranges, [[169, 200], [169, 200],
    [161, 192], [161, 192]]);
});
test("finalized floor stays before a processed quote when RPC tips advance", async () => {
  const ranges: Array<[number, number]> = [];
  const provider = {
    getSlot: async () => 200,
    getBlocks: async (start: number, end: number) => {
      ranges.push([start, end]);
      return [190, 192].filter((slot) => slot >= start && slot <= end);
    },
    getBlock: async (slot: number) => {
      assert.equal(slot, 192);
      return { blockHeight: 180, parentSlot: 191,
        blockhash: floorBlockhash, previousBlockhash: parentBlockhash };
    },
  };
  const floor = await pairedFinalizedFloor([provider, { ...provider }] as
    unknown as Parameters<typeof pairedFinalizedFloor>[0],
    195n, 190n, 100n);
  assert.equal(floor.finalizedFloorSlot, 192n);
  assert.deepEqual(ranges, [[163, 194], [163, 194]]);
});
test("rejects wrong network, ProgramData, and account disagreement", async () => {
  const f = fixture();
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { genesis: "mainnet" })]), /genesis/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { accountIndex: 1 })]), /ProgramData/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { accountIndex: 12, account: account(Buffer.alloc(1)) })]), /disagree/);
});
test("rejects RPC fee, rent, blockhash, freshness, and policy mismatches", async () => {
  const f = fixture();
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { fee: 11_000 })]), /fee RPCs disagree/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { rent: 2_000_000 })]), /rent RPCs disagree/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { blockhash: Keypair.generate().publicKey.toBase58() })]), /blockhash/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f, { currentSlot: 129 })]), /tip is stale or disagrees/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected,
    { ...f.review, policyHash: Buffer.alloc(32, 1) }, [rpc(f), rpc(f)]), /policy/);
});
test("rejects matching but ineligible Play session, sponsor, and expired betting window", async () => {
  const f = fixture();
  f.accounts[5]!.data[104] = 0;
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f)]), /Play Balance or delegated session/);
  f.accounts[5]!.data[104] = 1;
  f.accounts[13]!.lamports = 1;
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f), rpc(f)]), /sponsor balance/);
  f.accounts[13]!.lamports = 50_000_000;
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f, { currentSlot: 128 }), rpc(f, { currentSlot: 128 })]), /cutoff/);
});
test("existing owner volume consumes no new owner rent, while duplicate RPC is rejected", async () => {
  const f = fixture();
  const volume = sourceAccount("OwnerEpochVolumeV4", 202,
    pda("referral_owner_epoch_v4", escrowAddress.toBuffer(), u64(epochIndex), owner.toBuffer())[1]);
  writeKey(volume.data, 8, escrowAddress); writeKey(volume.data, 40, epochAddress);
  writeKey(volume.data, 72, owner); writeKey(volume.data, 104, referrer);
  f.accounts[11] = volume;
  write64(f.accounts[8]!.data, 96, 1n);
  const a = rpc(f);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [a, a]), /distinct configured RPC/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [a, rpc(f, { endpoint: "https://provider-" + provider + ".example/other-key" })]), /independent endpoint/);
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [rpc(f, { endpoint: "http://primary.example/rpc" }), rpc(f)]), /both Devnet RPC providers must use HTTPS/);
  const quoted = await quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [a, rpc(f)]);
  assert.equal(quoted.quote.firstOwnerInEpoch, false);
  assert.equal(quoted.quote.ownerRentLamports, 0n);
});
test("private RPC transport errors are redacted at the quote boundary", async () => {
  const f = fixture();
  const broken = rpc(f);
  broken.getGenesisHash = async () => { throw new Error("https://private-key.example/rpc?secret=do-not-log"); };
  await assert.rejects(quoteV4SponsorPlacement(f.raw, f.pins, f.expected, f.review,
    [broken, rpc(f)]), (error: unknown) => {
    assert.match(String(error), /RPC evidence is unavailable/);
    assert.doesNotMatch(String(error), /do-not-log/);
    return true;
  });
});

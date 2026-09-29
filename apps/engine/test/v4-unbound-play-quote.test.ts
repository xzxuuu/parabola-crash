import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { assertVerifiedV4UnboundQuote, quoteV4UnboundPlacement }
  from "../src/v4-unbound-play-quote.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN }
  from "../src/referral-v4-sponsor-ledger.ts";
import { reserveVerifiedV4UnboundPlacement }
  from "../src/v4-unbound-play-admission.ts";
import { prepareV4UnboundPlacementV1,
  persistSignedV4UnboundPlacementV1, sponsorSignableV4UnboundTransactionV1 }
  from "../src/v4-unbound-play-lifecycle.ts";
import { reviewExactV4UnboundRetryV1, V4_UNBOUND_RETRY_HALT,
  V4SponsorLifecycleError, type V4PlacementRetryTiming, type V4SponsorLifecycleRpc }
  from "../src/referral-v4-sponsor-lifecycle.ts";
import { sendPersistedV4UnboundPlacementV1 }
  from "../src/referral-v4-sponsor-sender.ts";
import { V4SponsorWorkerLock }
  from "../src/referral-v4-sponsor-worker-lock.ts";
import { V4SponsorSerialWorker }
  from "../src/referral-v4-sponsor-serial-worker.ts";
import { signPreparedV4UnboundWithLocalKey }
  from "../src/referral-v4-sponsor-local-signer.ts";

type Account = AccountInfo<Buffer> | null;
const program = new PublicKey(DEVNET_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const roundId = 8n;
const stake = 10_000_000n;
const cap = 20_000;
const seed = createHash("sha256").update("unbound seed").digest();
const blockhash = Keypair.generate().publicKey.toBase58();
const floorHash = Keypair.generate().publicKey.toBase58();
const parentHash = Keypair.generate().publicKey.toBase58();
const idlBytes = readFileSync(new URL(
  "../../web/public/idl/crash_bankroll.v4.candidate.json", import.meta.url));
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const u64 = (value: bigint) => {
  const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes;
};
const pda = (name: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(name), ...parts], program);
const vaultAddress = pda("vault")[0];
const roundAddress = pda("round", u64(roundId))[0];
const playAddress = pda("play", owner.toBuffer())[0];
const sessionAddress = pda("play_session", owner.toBuffer())[0];
const betAddress = pda("play_bet", roundAddress.toBuffer(), owner.toBuffer())[0];
const bindingAddress = pda("referral_binding", owner.toBuffer())[0];
const dataAddress = PublicKey.findProgramAddressSync([program.toBuffer()],
  loader)[0];
const addressList = [program, dataAddress, vaultAddress, roundAddress,
  playAddress, sessionAddress, betAddress, bindingAddress,
  sponsor.publicKey];
const processedAddressList = addressList.filter((key) => !key.equals(dataAddress));
const writeKey = (data: Buffer, at: number, key: PublicKey) =>
  key.toBuffer().copy(data, at);
const write64 = (data: Buffer, at: number, value: bigint) =>
  data.writeBigUInt64LE(value, at);
const account = (data: Buffer, ownerKey = program,
  lamports = 2_000_000, executable = false): AccountInfo<Buffer> =>
  ({ data, owner: ownerKey, lamports, executable, rentEpoch: 0 });
function anchored(name: string, size: number, bump: number,
  lamports = 2_000_000): AccountInfo<Buffer> {
  const data = Buffer.alloc(size);
  createHash("sha256").update(`account:${name}`).digest()
    .copy(data, 0, 0, 8);
  data[size - 1] = bump;
  return account(data, program, lamports);
}
function fixture() {
  const code = Buffer.alloc(46);
  code.writeUInt32LE(3, 0); write64(code, 4, 10n);
  const executable = Buffer.alloc(36);
  executable.writeUInt32LE(2, 0); writeKey(executable, 4, dataAddress);
  const vault = anchored("Vault", 198, pda("vault")[1],
    10_000_000_000);
  write64(vault.data, 144, roundId);
  write64(vault.data, 176, 5_000_000_000n);
  vault.data[194] = 1;
  const round = anchored("Round", 191, pda("round", u64(roundId))[1]);
  writeKey(round.data, 8, vaultAddress);
  write64(round.data, 40, roundId);
  write64(round.data, 48, 130n);
  write64(round.data, 56, 250n);
  seed.copy(round.data, 64);
  const play = anchored("PlayAccount", 81,
    pda("play", owner.toBuffer())[1]);
  writeKey(play.data, 8, owner);
  write64(play.data, 40, 1_000_000_000n);
  const session = anchored("PlaySession", 106,
    pda("play_session", owner.toBuffer())[1]);
  writeKey(session.data, 8, owner);
  writeKey(session.data, 40, delegate.publicKey);
  write64(session.data, 72, 300n);
  write64(session.data, 80, 1_000_000_000n);
  write64(session.data, 88, 1_000_000_000n);
  session.data[104] = 1;
  const accounts: Account[] = [account(executable, loader, 1_000_000, true),
    account(code, loader), vault, round, play, session, null, null,
    account(Buffer.alloc(0), SystemProgram.programId, 50_000_000)];
  const data = Buffer.alloc(20);
  createHash("sha256").update("global:place_play_bet").digest()
    .copy(data, 0, 0, 8);
  write64(data, 8, stake);
  data.writeUInt32LE(cap, 16);
  const keys = [
    [vaultAddress, true, false], [roundAddress, true, false],
    [playAddress, true, false], [sessionAddress, true, false],
    [betAddress, true, false], [delegate.publicKey, false, true],
    [sponsor.publicKey, true, true], [SystemProgram.programId, false, false],
  ] as const;
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: blockhash });
  tx.add(new TransactionInstruction({ programId: program, data,
    keys: keys.map(([pubkey, isWritable, isSigner]) =>
      ({ pubkey, isWritable, isSigner })) }));
  tx.partialSign(delegate);
  return { accounts, raw: tx.serialize({ requireAllSignatures: false,
    verifySignatures: true }), pins: {
    genesisHash: DEVNET_GENESIS_HASH, programId: program,
    programDataSha256: sha(code), idlSha256: sha(idlBytes), idlBytes,
  }, expected: { sponsor: sponsor.publicKey, owner,
    delegate: delegate.publicKey, roundId, stake, maxCashoutBps: cap },
    review: { roundStartSlot: 130n, roundEndSlot: 250n,
      seedCommitment: seed } };
}
type Rpc = V4SponsorLifecycleRpc;
let serial = 0;
function rpc(f: ReturnType<typeof fixture>, changes: {
  accountIndex?: number; value?: Account; genesis?: string;
  fee?: number | null; rent?: number; currentSlot?: number;
  blockhash?: string; validBlockhash?: boolean;
  advancingExpiry?: boolean;
  failGenesisAfter?: number;
  slot?: number; endpoint?: string;
} = {}): Rpc {
  let latestReads = 0;
  let genesisReads = 0;
  const accountsNow = () => {
    const accounts = f.accounts.slice();
    if (changes.accountIndex !== undefined) {
      accounts[changes.accountIndex] = changes.value ?? null;
    }
    return accounts;
  };
  return {
    rpcEndpoint: changes.endpoint ?? `https://unbound-${++serial}.example/rpc`,
    getGenesisHash: async () => {
      genesisReads += 1;
      if (changes.failGenesisAfter !== undefined &&
            genesisReads > changes.failGenesisAfter) {
        throw new Error("https://private-rpc.example/key should stay hidden");
      }
      return changes.genesis ?? DEVNET_GENESIS_HASH;
    },
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      const accounts = accountsNow();
      if (keys.length === 2) return { context: { slot: 90 },
        value: accounts.slice(0, 2) };
      assert.deepEqual(keys.map((key) => key.toBase58()),
        processedAddressList.map((key) => key.toBase58()));
      return { context: { slot: changes.slot ?? 100 },
        value: accounts.filter((_, index) => index !== 1) };
    },
    getMinimumBalanceForRentExemption: async (size: number) => changes.rent ??
      (size === 198 ? 2_000_000 : 2_500_000),
    getLatestBlockhashAndContext: async () => ({ context: { slot: 100 },
      value: { blockhash: changes.blockhash ?? blockhash,
        lastValidBlockHeight: changes.advancingExpiry ? 200 + latestReads++ : 200 } }),
    isBlockhashValid: async () => ({ context: { slot: 100 },
      value: changes.validBlockhash ?? true }),
    getFeeForMessage: async () => ({ context: { slot: 100 },
      value: changes.fee === undefined ? 10_000 : changes.fee }),
    getSlot: async (commitment: string) => commitment === "finalized" ? 91
      : changes.currentSlot ?? 100,
    getBlockHeight: async () => 100,
    getBlocks: async () => [88, 90],
    getBlock: async () => ({ blockhash: floorHash,
      previousBlockhash: parentHash, parentSlot: 88,
      blockHeight: 89 }),
    getTransaction: async () => null,
    getSignatureStatuses: async () => ({ context: { slot: 100 },
      value: [null] }),
    getAccountInfoAndContext: async (key: PublicKey,
      config: string | { commitment?: string }) => ({
      context: { slot: config === "finalized" ||
        typeof config === "object" && config.commitment === "finalized"
        ? 90 : 100 },
      value: key.equals(program) ? accountsNow()[0] :
        key.equals(dataAddress) ? accountsNow()[1] : null,
    }),
  } as unknown as Rpc;
}

function makeLedger(f: ReturnType<typeof fixture>, path = ":memory:") {
  return new V4SponsorLedger(path, {
    genesisHash: DEVNET_GENESIS_HASH, programId: program.toBase58(),
    programDataSha256: f.pins.programDataSha256,
    sponsor: sponsor.publicKey.toBase58(),
  }, {
    rollingDayPermanentLamports: 100_000n,
    outstandingPlayBetRentLamports: 3_000_000n,
    minimumWalletReserveLamports: 1_000_000n,
    uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
    ownerActionsPerWindow: 3, referrerActionsPerWindow: 3,
    globalActionsPerWindow: 10, actionWindowMs: 60_000,
    campaigns: { [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 100_000n } },
  });
}
const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let value = "";
  while (number > 0n) { value = alphabet[Number(number % 58n)] + value; number /= 58n; }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  return "1".repeat(zeros) + value;
}

test("unbound quote matches V4 code, accounts, fees, rent, and floor on two providers", async () => {
  const f = fixture();
  const result = await quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f)]);
  assertVerifiedV4UnboundQuote(result);
  assert.equal(result.playBetRentLamports, 2_500_000n);
  assert.equal(result.quotedNetworkFeeLamports, 10_000n);
  assert.equal(result.finalizedFloor.finalizedFloorSlot, 90n);
  assert.equal(result.inspected.playBet, betAddress.toBase58());
  assert.throws(() => assertVerifiedV4UnboundQuote({ ...result }),
    /did not come/);
});

test("unbound preparation rejects margins consumed during the finalized-floor proof before reserving", async (t) => {
  for (const mutation of ["slot cutoff", "height cutoff", "invalid hash",
    "stale validity", "regressed slot", "regressed height", "slot skew",
    "height skew", "malformed tip", "late validity"] as const) {
    const f = fixture();
    const providers = [rpc(f), rpc(f)] as const;
    const ledger = makeLedger(f);
    let floorComplete = false;
    providers.forEach((provider, index) => {
      const header = provider.getBlock.bind(provider);
      t.mock.method(provider, "getBlock", async (...args: Parameters<Rpc["getBlock"]>) => {
        const result = await header(...args);
        floorComplete = true;
        return result;
      });
      t.mock.method(provider, "getSlot", async (commitment: string) => {
        if (commitment === "finalized") return 91;
        if (!floorComplete) return 100;
        if (mutation === "slot cutoff") return 127;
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
      await assert.rejects(prepareV4UnboundPlacementV1(ledger, f.raw,
        f.pins, f.expected, f.review, providers, 1_000_000),
      /post-floor|during the finalized floor proof/, mutation);
      assert.equal(floorComplete, true, mutation);
      assert.equal(ledger.snapshot(1_000_000).pendingIntentCount, 0, mutation);
      assert.equal(ledger.snapshot(1_000_000).outstandingPlayBetRentLamports, 0n, mutation);
      assert.equal(ledger.haltReason(), null, mutation);
    } finally { ledger.close(); }
  }
});

test("unbound preparation records fresh post-floor observations and rechecks the original hash", async (t) => {
  const f = fixture();
  const providers = [rpc(f), rpc(f)] as const;
  const ledger = makeLedger(f);
  let floorComplete = false;
  let freshValidityReads = 0;
  providers.forEach((provider) => {
    const header = provider.getBlock.bind(provider);
    t.mock.method(provider, "getBlock", async (...args: Parameters<Rpc["getBlock"]>) => {
      const result = await header(...args);
      floorComplete = true;
      return result;
    });
    t.mock.method(provider, "getSlot", async (commitment: string) =>
      commitment === "finalized" ? 91 : floorComplete ? 101 : 100);
    t.mock.method(provider, "getBlockHeight", async () => floorComplete ? 101 : 100);
    t.mock.method(provider, "isBlockhashValid", async (hash: string,
      config: { commitment: string; minContextSlot: number }) => {
      assert.equal(hash, blockhash, "only the delegate's original signed hash is reviewed");
      if (floorComplete) {
        assert.equal(config.commitment, "processed");
        assert.equal(config.minContextSlot, 101);
        freshValidityReads++;
      }
      return { context: { slot: floorComplete ? 102 : 100 }, value: true };
    });
  });
  try {
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    assert.equal(freshValidityReads, 2);
    const row = ledger.db.prepare(`SELECT observed_slot, observed_block_height,
      last_valid_block_height, finalized_floor_slot, finalized_floor_block_height
      FROM v4_sponsor_intents WHERE intent_key=?`).get(handle.intentKey);
    assert.deepEqual({ ...row }, { observed_slot: "102", observed_block_height: "101",
      last_valid_block_height: "200", finalized_floor_slot: "90",
      finalized_floor_block_height: "89" });
    assert.deepEqual(sponsorSignableV4UnboundTransactionV1(handle), f.raw);
  } finally { ledger.close(); }
});

test("only a certified exact unbound quote enters the shared sponsor journal", async () => {
  const f = fixture();
  const quote = await quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f)]);
  const ledger = new V4SponsorLedger(":memory:", {
    genesisHash: DEVNET_GENESIS_HASH, programId: program.toBase58(),
    programDataSha256: f.pins.programDataSha256,
    sponsor: sponsor.publicKey.toBase58(),
  }, {
    rollingDayPermanentLamports: 100_000n,
    outstandingPlayBetRentLamports: 3_000_000n,
    minimumWalletReserveLamports: 1_000_000n,
    uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
    ownerActionsPerWindow: 3, referrerActionsPerWindow: 3,
    globalActionsPerWindow: 10, actionWindowMs: 60_000,
    campaigns: { [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 100_000n } },
  });
  try {
    assert.throws(() => reserveVerifiedV4UnboundPlacement(ledger,
      { ...quote }), /did not come/);
    const admission = reserveVerifiedV4UnboundPlacement(ledger, quote, 1_000_000);
    assert.equal(admission.status, "reserved_unsigned");
    const row = ledger.db.prepare(`SELECT route_kind, campaign, referrer,
      owner_volume_address FROM v4_sponsor_intents WHERE intent_key = ?`)
      .get(admission.key) as Record<string, string>;
    assert.deepEqual({ ...row }, { route_kind: "unbound",
      campaign: V4_UNBOUND_CAMPAIGN, referrer: owner.toBase58(),
      owner_volume_address: betAddress.toBase58() });
    assert.equal(ledger.snapshot(1_000_000).outstandingPlayBetRentLamports,
      2_500_000n);
    assert.equal(reserveVerifiedV4UnboundPlacement(ledger, quote, 1_000_001).key,
      admission.key);
    quote.inspected.message[0] ^= 1;
    assert.throws(() => reserveVerifiedV4UnboundPlacement(ledger, quote, 1_000_002),
      /did not come/);
  } finally { ledger.close(); }
});

test("unbound lifecycle persists one signature and retries only its saved bytes", async () => {
  const f = fixture();
  const providers = [rpc(f), rpc(f)] as const;
  const ledger = makeLedger(f);
  try {
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    assert.throws(() => sponsorSignableV4UnboundTransactionV1({ ...handle }),
      /unavailable/);
    const signable = sponsorSignableV4UnboundTransactionV1(handle);
    signable[0] ^= 1;
    assert.deepEqual(sponsorSignableV4UnboundTransactionV1(handle), f.raw);
    await assert.rejects(prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_001), /already have/);
    const tx = Transaction.from(f.raw);
    tx.partialSign(sponsor);
    const bytes = tx.serialize();
    const persisted = await persistSignedV4UnboundPlacementV1(handle,
      bytes, 1_000_001);
    assert.equal(persisted.messageSha256, handle.messageSha256);
    assert.throws(() => sponsorSignableV4UnboundTransactionV1(handle),
      /unavailable/);
    const reviewed = await reviewExactV4UnboundRetryV1(ledger,
      handle.intentKey, providers, 1_000_002);
    assert.equal(reviewed.kind, "exact_retry");
    if (reviewed.kind !== "exact_retry") throw new Error("unexpected retry");
    assert.deepEqual(reviewed.signedTransaction, bytes);
    const sent: Buffer[] = [];
    let attempt = 0;
    const transport = { async sendRawTransaction(raw: Uint8Array) {
      sent.push(Buffer.from(raw));
      if (attempt++ === 0) throw new Error("RPC accepted but timed out");
      return base58(tx.signature!);
    } };
    const first = await sendPersistedV4UnboundPlacementV1(ledger,
      handle.intentKey, providers, transport, 1_000_003);
    assert.equal(first.kind, "submission_unknown");
    assert.equal(ledger.snapshot(1_000_003).pendingIntentCount, 1);
    const second = await sendPersistedV4UnboundPlacementV1(ledger,
      handle.intentKey, providers, transport, 1_000_004);
    assert.equal(second.kind, "submitted");
    assert.deepEqual(sent, [bytes, bytes]);
  } finally { ledger.close(); }
});

test("exact retry samples signed blockhash validity after the processed tips", async () => {
  const f = fixture();
  const providers = [rpc(f), rpc(f)] as const;
  const ledger = makeLedger(f);
  try {
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    const tx = Transaction.from(f.raw);
    tx.partialSign(sponsor);
    await persistSignedV4UnboundPlacementV1(handle, tx.serialize(), 1_000_001);
    const floors: number[] = [];
    const retryProviders = providers.map((source) => ({ ...source,
      getSlot: async (commitment: string) => commitment === "finalized"
        ? source.getSlot(commitment) : 101,
      isBlockhashValid: async (_hash: string, config: {
        commitment: string; minContextSlot?: number }) => {
        assert.equal(config.commitment, "processed");
        assert.equal(config.minContextSlot, 101);
        floors.push(config.minContextSlot);
        return { context: { slot: 101 }, value: true };
      },
      getAccountInfoAndContext: async (address: PublicKey,
        config: Parameters<Rpc["getAccountInfoAndContext"]>[1]) => {
        const result = await source.getAccountInfoAndContext(address, config);
        if (typeof config === "object" && config.commitment === "processed") {
          assert.equal(config.minContextSlot, 101);
          return { ...result, context: { slot: 101 } };
        }
        return result;
      },
    })) as unknown as [Rpc, Rpc];
    const reviewed = await reviewExactV4UnboundRetryV1(ledger,
      handle.intentKey, retryProviders, 1_000_002);
    assert.equal(reviewed.kind, "exact_retry");
    assert.deepEqual(floors, [101, 101]);
  } finally { ledger.close(); }
});

test("placement retry timing observes receipt, independent reads, and journal without authorizing a send", async () => {
  const f = fixture();
  const providers = [rpc(f), rpc(f)] as const;
  const ledger = makeLedger(f);
  try {
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    const tx = Transaction.from(f.raw);
    tx.partialSign(sponsor);
    await persistSignedV4UnboundPlacementV1(handle, tx.serialize(), 1_000_001);
    let timing: V4PlacementRetryTiming | undefined;
    const reviewed = await reviewExactV4UnboundRetryV1(ledger,
      handle.intentKey, providers, 1_000_002, (value) => { timing = value; });
    assert.equal(reviewed.kind, "exact_retry");
    assert.equal(timing?.outcome, "exact_retry");
    assert.equal(timing?.phase, "journal admission");
    assert.deepEqual(timing?.stages.map((stage) => stage.phase), ["route",
      "placement receipt", "absence guard", "journal bytes", "processed tips",
      "signed blockhash validity", "finalized deployment", "processed deployment",
      "journal admission"]);
    assert.equal(timing?.reads.length, 14);
    assert.ok(timing?.reads.every((read) => read.outcome === "ok" &&
      Number.isSafeInteger(read.elapsedMs) && read.elapsedMs >= 0));
    assert.ok(Object.isFrozen(timing) && Object.isFrozen(timing?.reads) &&
      timing?.reads.every(Object.isFrozen));
    assert.ok(!JSON.stringify(timing).includes(handle.intentKey));
    assert.ok(!JSON.stringify(timing).includes(tx.recentBlockhash!));
    assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1);
    const same = await reviewExactV4UnboundRetryV1(ledger, handle.intentKey,
      providers, 1_000_002, () => { throw new Error("observer failed"); });
    assert.equal(same.kind, "exact_retry", "logging cannot deny or grant admission");
    if (same.kind !== "exact_retry") throw new Error("unexpected review");
    assert.deepEqual(same.signedTransaction, tx.serialize());
  } finally { ledger.close(); }
});

test("placement retry diagnostics distinguish tip and validity gates while holding exact bytes", async (t) => {
  const reasons = {
    malformed: "processed values invalid", expired: "blockhash height expired",
    regressed: "processed tip regressed", height_skew: "provider heights disagree",
    slot_skew: "provider slots disagree", invalid_hash: "signed blockhash invalid",
    malformed_validity: "validity context invalid", stale_validity: "validity context stale",
  } as const;
  for (const [mutation, reason] of Object.entries(reasons)) {
    const f = fixture();
    const providers = [rpc(f), rpc(f)] as const;
    const ledger = makeLedger(f);
    try {
      const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
        f.pins, f.expected, f.review, providers, 1_000_000);
      const tx = Transaction.from(f.raw);
      tx.partialSign(sponsor);
      await persistSignedV4UnboundPlacementV1(handle, tx.serialize(), 1_000_001);
      if (mutation === "malformed" || mutation === "expired" || mutation === "height_skew") {
        t.mock.method(providers[1], "getBlockHeight", async (commitment: string) =>
          commitment === "finalized" ? 100 : mutation === "malformed" ? NaN
            : mutation === "expired" ? 201 : 103);
      }
      if (mutation === "regressed" || mutation === "slot_skew") {
        t.mock.method(providers[1], "getSlot", async () => mutation === "regressed" ? 99 : 103);
      }
      if (["invalid_hash", "malformed_validity", "stale_validity"].includes(mutation)) {
        t.mock.method(providers[1], "isBlockhashValid", async () => ({
          context: { slot: mutation === "malformed_validity" ? NaN
            : mutation === "stale_validity" ? 99 : 100 },
          value: mutation !== "invalid_hash" }));
      }
      let timing: V4PlacementRetryTiming | undefined;
      await assert.rejects(reviewExactV4UnboundRetryV1(ledger, handle.intentKey,
        providers, 1_000_002, (value) => { timing = value; }), /exact retry is unavailable/);
      assert.equal(timing?.outcome, "unavailable", mutation);
      assert.equal(timing?.failure, reason, mutation);
      assert.equal(timing?.phase, mutation.includes("validity") || mutation === "invalid_hash"
        ? "signed blockhash validity" : "processed tips", mutation);
      assert.equal(ledger.haltReason(), V4_UNBOUND_RETRY_HALT);
      assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1);
      const row = ledger.db.prepare(`SELECT status,signed_transaction
        FROM v4_sponsor_intents WHERE intent_key=?`).get(handle.intentKey) as {
        status: string; signed_transaction: Uint8Array };
      assert.equal(row.status, "signed");
      assert.deepEqual(Buffer.from(row.signed_transaction), tx.serialize());
    } finally { ledger.close(); }
  }
});

test("placement retry logs fixed provider labels and redacts arbitrary names and lifecycle messages", async (t) => {
  for (const kind of ["name", "lifecycle-message", "throwing-name", "object-name"] as const) {
    const f = fixture();
    const providers = [rpc(f), rpc(f)] as const;
    const ledger = makeLedger(f);
    try {
      const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
        f.pins, f.expected, f.review, providers, 1_000_000);
      const tx = Transaction.from(f.raw);
      tx.partialSign(sponsor);
      await persistSignedV4UnboundPlacementV1(handle, tx.serialize(), 1_000_001);
      let output = "";
      t.mock.method(process.stderr, "write", (chunk: string) => {
        output += String(chunk);
        return true;
      });
      t.mock.method(providers[1], "getSlot", async () => {
        const error = kind === "lifecycle-message"
          ? new V4SponsorLifecycleError("https://secret.example/private-key")
          : new Error("https://secret.example/private-key");
        if (kind === "throwing-name") {
          Object.defineProperty(error, "name", { get() {
            throw new Error("https://secret.example/private-key");
          } });
        } else if (kind === "object-name") {
          Object.defineProperty(error, "name", { value: {
            toString: () => "Error",
            toJSON: () => "https://secret.example/private-key",
          } });
        } else { error.name = "https://secret.example/private-key"; }
        throw error;
      });
      let sends = 0;
      await assert.rejects(sendPersistedV4UnboundPlacementV1(ledger, handle.intentKey,
        providers, { async sendRawTransaction() { sends++; return "unreachable"; } },
        1_000_002), (error: Error) => /exact retry is unavailable/.test(error.message) &&
          !error.message.includes("private-key"));
      assert.equal(sends, 0);
      assert.ok(!output.includes("private-key") && !output.includes("secret.example"));
      const record = JSON.parse(output.trim()) as V4PlacementRetryTiming;
      assert.equal(record.event, "v4_placement_retry_timing");
      assert.equal(record.phase, "processed tips");
      const failed = record.reads.find((read) => read.outcome === "unavailable");
      assert.equal(failed?.method, "processed slot");
      assert.equal(failed?.provider, "audit");
      assert.equal(failed?.type, kind === "lifecycle-message" ? "V4SponsorLifecycleError" : "unknown");
      assert.equal(ledger.haltReason(), V4_UNBOUND_RETRY_HALT);
      assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1);
    } finally { ledger.close(); }
  }
});

test("the initial conservative expiry bound remains in the signed journal", async () => {
  const f = fixture();
  const providers = [rpc(f, { advancingExpiry: true }),
    rpc(f, { advancingExpiry: true })] as const;
  const ledger = makeLedger(f);
  try {
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    const tx = Transaction.from(f.raw);
    tx.partialSign(sponsor);
    await persistSignedV4UnboundPlacementV1(handle, tx.serialize(), 1_000_001);
    const row = ledger.db.prepare(`SELECT status,last_valid_block_height
      FROM v4_sponsor_intents WHERE intent_key=?`).get(handle.intentKey) as
      { status: string; last_valid_block_height: string };
    assert.deepEqual({ ...row }, { status: "signed", last_valid_block_height: "200" });
    assert.equal(ledger.haltReason(), null);
  } finally { ledger.close(); }
});

test("signed bytes are journaled without another provider read", async () => {
  const f = fixture();
  const providers = [rpc(f), rpc(f, { failGenesisAfter: 1 })] as const;
  const ledger = makeLedger(f);
  try {
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    const tx = Transaction.from(f.raw);
    tx.partialSign(sponsor);
    await persistSignedV4UnboundPlacementV1(handle, tx.serialize(), 1_000_001);
    assert.equal(ledger.haltReason(), null);
    assert.equal((ledger.db.prepare(`SELECT status FROM v4_sponsor_intents
      WHERE intent_key=?`).get(handle.intentKey) as { status: string }).status,
    "signed");
  } finally { ledger.close(); }
});

test("local signature is persisted even if account state changes before sender review", async () => {
  for (const mutation of ["binding", "balance"] as const) {
    const f = fixture();
    const providers = [rpc(f), rpc(f)] as const;
    const ledger = makeLedger(f);
    try {
      const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
        f.pins, f.expected, f.review, providers, 1_000_000);
      const tx = Transaction.from(f.raw);
      tx.partialSign(sponsor);
      if (mutation === "binding") {
        f.accounts[7] = anchored("ReferralBinding", 81,
          pda("referral_binding", owner.toBuffer())[1]);
      } else {
        f.accounts[8] = { ...f.accounts[8]!, lamports: 3_000_000 };
      }
      await persistSignedV4UnboundPlacementV1(handle,
        tx.serialize(), 1_000_001);
      assert.equal(ledger.haltReason(), null);
      assert.equal(ledger.snapshot(1_000_001).pendingIntentCount, 1);
      const row = ledger.db.prepare(`SELECT status,signed_transaction
        FROM v4_sponsor_intents WHERE intent_key=?`).get(handle.intentKey) as
        { status: string; signed_transaction: Uint8Array };
      assert.equal(row.status, "signed");
      assert.deepEqual(Buffer.from(row.signed_transaction), tx.serialize());
    } finally { ledger.close(); }
  }
});

test("sender evidence failure holds the already journaled unbound signature", async () => {
  const f = fixture();
  const changed: { validBlockhash?: boolean } = {};
  const providers = [rpc(f), rpc(f, changed)] as const;
  const ledger = makeLedger(f);
  try {
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    const tx = Transaction.from(f.raw);
    tx.partialSign(sponsor);
    const signed = tx.serialize();
    await persistSignedV4UnboundPlacementV1(handle, signed, 1_000_001);
    changed.validBlockhash = false;
    let sent = false;
    await assert.rejects(sendPersistedV4UnboundPlacementV1(ledger,
      handle.intentKey, providers, { async sendRawTransaction() {
        sent = true; return "unreachable";
      } }, 1_000_002), /exact retry is unavailable/);
    assert.equal(sent, false);
    assert.equal(ledger.haltReason(), V4_UNBOUND_RETRY_HALT);
    const row = ledger.db.prepare(`SELECT status,signed_transaction
      FROM v4_sponsor_intents WHERE intent_key=?`).get(handle.intentKey) as
      { status: string; signed_transaction: Uint8Array };
    assert.equal(row.status, "signed");
    assert.deepEqual(Buffer.from(row.signed_transaction), signed);
  } finally { ledger.close(); }
});

test("unbound lifecycle rejects a second blockhash after sponsor signing", async () => {
  const f = fixture();
  const providers = [rpc(f), rpc(f)] as const;
  const ledger = makeLedger(f);
  try {
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    const tx = Transaction.from(f.raw);
    tx.recentBlockhash = Keypair.generate().publicKey.toBase58();
    tx.sign(delegate, sponsor);
    await assert.rejects(persistSignedV4UnboundPlacementV1(handle,
      tx.serialize(), 1_000_001), /journal halted/);
    assert.equal(ledger.snapshot(1_000_001).pendingIntentCount, 1);
    assert.match(ledger.haltReason() ?? "", /not safely persisted/);
  } finally { ledger.close(); }
});

test("exclusive local worker signs, journals, then sends the same unbound bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-unbound-worker-"));
  chmodSync(dir, 0o700);
  const journalPath = join(dir, "sponsor.sqlite");
  const keyPath = join(dir, "sponsor.json");
  writeFileSync(keyPath, JSON.stringify([...sponsor.secretKey]), { mode: 0o600 });
  const f = fixture();
  let ledger: V4SponsorLedger | null = null;
  let lock: V4SponsorWorkerLock | null = null;
  try {
    ledger = makeLedger(f, journalPath);
    lock = V4SponsorWorkerLock.acquire(journalPath);
    const providers = [rpc(f), rpc(f)] as const;
    const handle = await prepareV4UnboundPlacementV1(ledger, f.raw,
      f.pins, f.expected, f.review, providers, 1_000_000);
    assert.throws(() => signPreparedV4UnboundWithLocalKey(
      ledger!, lock!, handle, keyPath), /active exclusive operation/);
    await lock.runExclusive(journalPath, async () => {
      const bytes = signPreparedV4UnboundWithLocalKey(ledger!, lock!,
        handle, keyPath);
      await persistSignedV4UnboundPlacementV1(handle, bytes, 1_000_001);
      const result = await sendPersistedV4UnboundPlacementV1(ledger!,
        handle.intentKey, providers, { async sendRawTransaction(raw) {
          const row = ledger!.db.prepare(`SELECT status,signed_transaction
            FROM v4_sponsor_intents WHERE intent_key=?`).get(handle.intentKey) as
            { status: string; signed_transaction: Uint8Array };
          assert.equal(row.status, "signed");
          assert.deepEqual(Buffer.from(row.signed_transaction), Buffer.from(raw));
          return base58(Transaction.from(Buffer.from(raw)).signature!);
        } }, 1_000_002, lock!);
      assert.equal(result.kind, "submitted");
    });
  } finally {
    lock?.close(); ledger?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serial worker keeps an ambiguous unbound send on one signature", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-unbound-serial-"));
  chmodSync(dir, 0o700);
  const journalPath = join(dir, "sponsor.sqlite");
  const keyPath = join(dir, "sponsor.json");
  writeFileSync(keyPath, JSON.stringify([...sponsor.secretKey]), { mode: 0o600 });
  const f = fixture();
  let ledger: V4SponsorLedger | null = null;
  let lock: V4SponsorWorkerLock | null = null;
  try {
    ledger = makeLedger(f, journalPath);
    lock = V4SponsorWorkerLock.acquire(journalPath);
    const providers = [rpc(f), rpc(f)] as const;
    const sent: Buffer[] = [];
    let attempt = 0;
    const transport = { async sendRawTransaction(raw: Uint8Array) {
      sent.push(Buffer.from(raw));
      if (attempt++ === 0) throw new Error("uncertain first broadcast");
      return base58(Transaction.from(Buffer.from(raw)).signature!);
    } };
    const worker = new V4SponsorSerialWorker(ledger, lock, keyPath,
      providers, providers as unknown as
        ConstructorParameters<typeof V4SponsorSerialWorker>[4],
      providers as unknown as
        ConstructorParameters<typeof V4SponsorSerialWorker>[5], transport);
    const first = await worker.placeUnbound(f.raw, f.pins, f.expected, f.review);
    assert.equal(first.kind, "submission_unknown");
    assert.equal(ledger.snapshot().pendingIntentCount, 1);
    const second = await worker.retryUnboundPlacement(first.intentKey);
    assert.equal(second.kind, "submitted");
    assert.deepEqual(sent, [sent[0], sent[0]]);
    const row = ledger.db.prepare(`SELECT status,signed_transaction
      FROM v4_sponsor_intents WHERE intent_key=?`).get(first.intentKey) as
      { status: string; signed_transaction: Uint8Array };
    assert.equal(row.status, "signed");
    assert.deepEqual(Buffer.from(row.signed_transaction), sent[0]);
  } finally {
    lock?.close(); ledger?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unbound quote rejects an existing bet or referral binding", async () => {
  const f = fixture();
  const existing = anchored("PlayBet", 186,
    pda("play_bet", roundAddress.toBuffer(), owner.toBuffer())[1]);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { accountIndex: 6, value: existing })]),
  /snapshots disagree/);
  f.accounts[7] = anchored("ReferralBinding", 81,
    pda("referral_binding", owner.toBuffer())[1]);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f)]), /referral binding/);
});

test("unbound quote accepts independent latest hashes but rejects invalid signed hash", async () => {
  const f = fixture();
  const otherLatest = Keypair.generate().publicKey.toBase58();
  const quote = await quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { blockhash: otherLatest })]);
  assertVerifiedV4UnboundQuote(quote);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { validBlockhash: false })]),
  /blockhash validity providers disagree/);
});

test("unbound quote rejects changed code, fee, and stale slot", async () => {
  const f = fixture();
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { accountIndex: 1 })]),
  /ProgramData/);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { fee: 11_000 })]),
  /fee providers disagree/);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { currentSlot: 129 })]),
  /tip is stale or disagrees/);
});

test("unbound quote redacts provider errors containing private RPC credentials", async () => {
  const f = fixture();
  const primary = rpc(f);
  const broken = { ...rpc(f), getGenesisHash: async () => {
    throw new Error("https://private.example/rpc?api-key=do-not-leak");
  } } as Rpc;
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [primary, broken]), (error: Error) =>
      !error.message.includes("do-not-leak") &&
      /provider evidence is unavailable/.test(error.message));
});

test("unbound quote snapshots caller wager before asynchronous provider reads", async () => {
  const f = fixture();
  const mutable = { ...f.expected };
  const primary = rpc(f);
  const audit = rpc(f);
  const slow = { ...primary, getGenesisHash: async () => {
    mutable.roundId = 9n;
    mutable.maxCashoutBps = 999_999;
    return DEVNET_GENESIS_HASH;
  } } as Rpc;
  const result = await quoteV4UnboundPlacement(f.raw, f.pins,
    mutable, f.review, [slow, audit]);
  assert.equal(result.inspected.round, roundAddress.toBase58());
  assert.equal(result.inspected.maxCashoutBps, cap);
});

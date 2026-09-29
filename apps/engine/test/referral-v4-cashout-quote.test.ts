import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { assertCertifiedV4CashoutQuote,
  quoteV4PlayCashout, type V4CashoutQuoteTiming }
  from "../src/referral-v4-cashout-quote.ts";
import { assertClaimedV4CashoutTicketWindow, SourceOnlyV4CashoutTicket }
  from "../src/referral-v4-cashout-ticket.ts";
import { reserveClaimedV4CashoutFee, sponsorSignableV4Cashout,
  verifyV4CashoutClickBalance }
  from "../src/referral-v4-cashout-lifecycle.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN }
  from "../src/referral-v4-sponsor-ledger.ts";
import { V4SponsorWorkerLock } from "../src/referral-v4-sponsor-worker-lock.ts";
import { V4SponsorSerialWorker }
  from "../src/referral-v4-sponsor-serial-worker.ts";
import { reconcileV4SponsorPlacement, type V4SponsorReceiptRpc }
  from "../src/referral-v4-sponsor-receipt.ts";
import { SourceOnlyV4CashoutTicketPool, type V4CashoutOfferTiming }
  from "../src/referral-v4-cashout-ticket-pool.ts";
import { signClaimedV4CashoutWithLocalKey }
  from "../src/referral-v4-sponsor-local-signer.ts";
import { sendFreshlySignedV4Cashout }
  from "../src/referral-v4-cashout-retry.ts";
import { base58 } from "../src/referral-v4-sponsor-absence.ts";
import { backupV4SponsorJournal }
  from "../src/referral-v4-sponsor-backup.ts";

const program = new PublicKey(DEVNET_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const disc = (scope: string, name: string) => createHash("sha256")
  .update(`${scope}:${name}`).digest().subarray(0, 8);
const u64 = (value: bigint) => {
  const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes;
};
const pda = (seed: string, ...parts: Buffer[]) => PublicKey.findProgramAddressSync([
  Buffer.from(seed), ...parts,
], program);
const programAccount = (data: Buffer, owner = program,
  executable = false, lamports = 1_000_000): AccountInfo<Buffer> => ({
  data, owner, executable, lamports, rentEpoch: 0,
});

function fixture(routeKind: "referral" | "unbound" = "referral") {
  const sponsor = Keypair.generate();
  const delegate = Keypair.generate();
  const owner = Keypair.generate().publicKey;
  const roundId = 0n;
  const round = pda("round", u64(roundId));
  const bet = pda(routeKind === "unbound" ? "play_bet" : "play_bet_v4",
    round[0].toBuffer(), owner.toBuffer());
  const session = pda("play_session", owner.toBuffer());
  const blockhash = Keypair.generate().publicKey.toBase58();
  const floorHash = Keypair.generate().publicKey.toBase58();
  const previousHash = Keypair.generate().publicKey.toBase58();
  const abi = [["round", false, false],
    [routeKind === "unbound" ? "play_bet" : "play_bet_v4", true, false],
    ["session", false, false], ["authority", false, true],
    ["sponsor", true, true]] as const;
  const action = routeKind === "unbound" ? "request_play_cashout"
    : "request_referral_play_cashout_v4";
  const idl = Buffer.from(JSON.stringify({ address: program.toBase58(),
    metadata: { name: "crash_bankroll" }, instructions: [{
      name: action,
      discriminator: [...disc("global", action)],
      accounts: abi.map(([name, writable, signer]) => ({ name, writable, signer })),
      args: [],
    }],
  }));
  const keys = [round[0], bet[0], session[0], delegate.publicKey, sponsor.publicKey]
    .map((pubkey, index) => ({ pubkey,
      isWritable: abi[index]![1], isSigner: abi[index]![2] }));
  const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: blockhash });
  tx.add(new TransactionInstruction({ programId: program, keys,
    data: disc("global", action) }));
  tx.partialSign(delegate);
  const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const [dataAddress] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  const executable = Buffer.alloc(36);
  executable.writeUInt32LE(2, 0);
  dataAddress.toBuffer().copy(executable, 4);
  const programData = Buffer.alloc(46);
  programData.writeUInt32LE(3, 0);
  u64(10n).copy(programData, 4);
  const programHash = createHash("sha256").update(programData).digest("hex");
  const roundData = Buffer.alloc(191);
  disc("account", "Round").copy(roundData);
  pda("vault")[0].toBuffer().copy(roundData, 8);
  u64(roundId).copy(roundData, 40);
  u64(500n).copy(roundData, 48);
  u64(700n).copy(roundData, 56);
  roundData[190] = round[1];
  const betData = Buffer.alloc(routeKind === "unbound" ? 186 : 298);
  disc("account", routeKind === "unbound" ? "PlayBet" : "PlayBetV4")
    .copy(betData);
  round[0].toBuffer().copy(betData, 8);
  owner.toBuffer().copy(betData, 40);
  delegate.publicKey.toBuffer().copy(betData, 72);
  sponsor.publicKey.toBuffer().copy(betData, 104);
  if (routeKind === "unbound") {
    u64(10_000_000n).copy(betData, 136);
    betData.writeUInt32LE(30_000, 144);
    u64(30_000_000n).copy(betData, 148);
    betData[185] = bet[1];
  } else {
    Keypair.generate().publicKey.toBuffer().copy(betData, 136);
    Keypair.generate().publicKey.toBuffer().copy(betData, 168);
    Keypair.generate().publicKey.toBuffer().copy(betData, 200);
    u64(10_000_000n).copy(betData, 232);
    betData.writeUInt32LE(30_000, 240);
    u64(30_000_000n).copy(betData, 244);
    u64(520n).copy(betData, 264);
    u64(100_000n).copy(betData, 280);
    betData[297] = bet[1];
  }
  const sessionData = Buffer.alloc(106);
  disc("account", "PlaySession").copy(sessionData);
  owner.toBuffer().copy(sessionData, 8);
  delegate.publicKey.toBuffer().copy(sessionData, 40);
  u64(700n).copy(sessionData, 72);
  u64(100_000_000n).copy(sessionData, 80);
  u64(1_000_000_000n).copy(sessionData, 88);
  sessionData[104] = 1;
  sessionData[105] = session[1];
  const infos = new Map([
    [program.toBase58(), programAccount(executable, loader, true)],
    [dataAddress.toBase58(), programAccount(programData, loader)],
    [round[0].toBase58(), programAccount(roundData)],
    [bet[0].toBase58(), programAccount(betData)],
    [session[0].toBase58(), programAccount(sessionData)],
    [sponsor.publicKey.toBase58(), programAccount(Buffer.alloc(0),
      SystemProgram.programId, false, 2_000_000)],
  ]);
  const pins = { genesisHash: DEVNET_GENESIS_HASH, programId: program,
    programDataSha256: programHash,
    idlSha256: createHash("sha256").update(idl).digest("hex"), idlBytes: idl };
  const expected = { sponsor: sponsor.publicKey, owner,
    delegate: delegate.publicKey, roundId, routeKind };
  const review = { minimumSponsorReserveLamports: 1_000_000n };
  const state = { finalProcessedSlot: 552, postFloorSlot: 0,
    processedSlotCalls: 0, auditBetMismatch: false,
    wrongProgram: false, throwWithSecret: false,
    auditLatestHash: false, signedHashInvalid: false,
    invalidateAfterFirst: false, validityCalls: 0,
    finalizedContextSlot: 520, auditProcessedContextSlot: 550,
    throwFeeWithSecretName: false };
  function rpc(host: string, audit: boolean): Connection {
    return {
      rpcEndpoint: `https://${host}/private-api-key`,
      async getGenesisHash() {
        if (state.throwWithSecret) throw new Error("https://secret/private-api-key");
        return DEVNET_GENESIS_HASH;
      },
      async getMultipleAccountsInfoAndContext(addresses: PublicKey[], config: unknown) {
        const finalized = config === "finalized";
        return { context: { slot: finalized ? state.finalizedContextSlot
          : audit ? state.auditProcessedContextSlot : 550 },
          value: addresses.map((address) => {
            const info = infos.get(address.toBase58()) ?? null;
            if (audit && state.auditBetMismatch && address.equals(bet[0])) {
              return programAccount(Buffer.from(betData).fill(1,
                routeKind === "unbound" ? 168 : 280,
                routeKind === "unbound" ? 176 : 288));
            }
            if (state.wrongProgram && address.equals(dataAddress)) {
              return programAccount(Buffer.from(programData).fill(9, 45), loader);
            }
            return info;
          }) };
      },
      async getFeeForMessage() {
        if (audit && state.throwFeeWithSecretName) {
          const error = new Error("https://secret/private-api-key");
          error.name = "https://secret/private-api-key";
          throw error;
        }
        return { context: { slot: 551 }, value: 10_000 };
      },
      async getLatestBlockhashAndContext() {
        return { context: { slot: 551 }, value: {
          blockhash: audit && state.auditLatestHash ? floorHash : blockhash,
          lastValidBlockHeight: audit && state.auditLatestHash ? 999 : 1_000,
        } };
      },
      async isBlockhashValid() {
        state.validityCalls++;
        return { context: { slot: 552 }, value: !state.signedHashInvalid &&
          !(state.invalidateAfterFirst && state.validityCalls > 2) };
      },
      async getSlot(commitment: string) {
        if (commitment === "finalized") return 540;
        state.processedSlotCalls += 1;
        return state.postFloorSlot && state.processedSlotCalls > 2
          ? state.postFloorSlot : state.finalProcessedSlot;
      },
      async getBlockHeight() { return 800; },
      async getBlocks() { return [540]; },
      async getBlock() { return { blockhash: floorHash, previousBlockhash: previousHash,
        parentSlot: 539, blockHeight: 790 }; },
    } as unknown as Connection;
  }
  return { raw, pins, expected, review, state, sponsor, delegate, owner, infos,
    round: round[0], bet: bet[0], rpcs: [rpc("primary.example", false),
    rpc("audit.example", true)] as const };
}

test("V4 Play cashout quote binds code, bet, session, fee, and finalized floor across two RPCs", async () => {
  const f = fixture();
  const result = await quoteV4PlayCashout(f.raw, f.pins, f.expected, f.review, f.rpcs);
  assert.equal(result.networkFeeLamports, 10_000n);
  assert.equal(result.observedSlot, 552n);
  assert.equal(result.finalizedFloorSlot, 540n);
  assert.equal(result.maxCashoutBps, 30_000);
  assert.equal(result.lastValidBlockHeight, 1_000n);
  assert.doesNotThrow(() => assertCertifiedV4CashoutQuote(result));
  assert.throws(() => assertCertifiedV4CashoutQuote({ ...result }), /not produced intact/);
  result.inspected.message[0] ^= 1;
  assert.throws(() => assertCertifiedV4CashoutQuote(result), /not produced intact/);
});

test("cashout cannot certify a ticket when final validity context consumes its existing window", async (t) => {
  for (const routeKind of ["unbound", "referral"] as const) {
    for (const cutoff of ["round end", "session expiry", "multiplier cap"] as const) {
      const f = fixture(routeKind);
      const bet = f.infos.get(f.bet.toBase58())!;
      const session = [...f.infos.values()].find((info) => info.data.length === 106)!;
      if (cutoff === "round end") {
        bet.data.writeUInt32LE(1_000_000, routeKind === "unbound" ? 144 : 240);
        u64(1_000_000_000n).copy(bet.data, routeKind === "unbound" ? 148 : 244);
        u64(800n).copy(session.data, 72);
      } else if (cutoff === "session expiry") {
        u64(560n).copy(session.data, 72);
      }
      const lateSlot = cutoff === "round end" ? 699
        : cutoff === "session expiry" ? 559 : 565;
      f.rpcs.forEach((provider) => {
        let calls = 0;
        t.mock.method(provider, "isBlockhashValid", async () => ({
          context: { slot: ++calls > 1 ? lateSlot : 552 }, value: true,
        }));
      });
      let timing: V4CashoutQuoteTiming | undefined;
      await assert.rejects(async () => {
        const quote = await quoteV4PlayCashout(f.raw, f.pins, f.expected,
          f.review, f.rpcs, (value) => { timing = value; });
        return new SourceOnlyV4CashoutTicket(quote, f.raw);
      }, /cutoff advanced during signed blockhash validity/, `${routeKind}: ${cutoff}`);
      assert.equal(timing?.outcome, "rejected");
      assert.equal(timing?.stage, "post-floor blockhash validity");
    }
  }
});

test("cashout records a later valid context without extending original expiry or floor", async (t) => {
  const f = fixture("unbound");
  f.rpcs.forEach((provider) => {
    let calls = 0;
    t.mock.method(provider, "isBlockhashValid", async (hash: string,
      config: { commitment: string; minContextSlot: number }) => {
      assert.equal(hash, Transaction.from(f.raw).recentBlockhash);
      if (++calls > 1) assert.equal(config.minContextSlot, 552);
      return { context: { slot: calls > 1 ? 554 : 552 }, value: true };
    });
  });
  const quote = await quoteV4PlayCashout(f.raw, f.pins, f.expected,
    f.review, f.rpcs);
  assert.equal(quote.observedSlot, 554n);
  assert.equal(quote.observedBlockHeight, 800n);
  assert.equal(quote.lastValidBlockHeight, 1_000n);
  assert.equal(quote.finalizedFloorSlot, 540n);
  assert.equal(quote.finalizedFloorBlockHeight, 790n);
  assert.throws(() => new SourceOnlyV4CashoutTicket(quote, f.raw).claim(553n, 800n),
    /ticket is stale/);
  assert.doesNotThrow(() => new SourceOnlyV4CashoutTicket(quote, f.raw).claim(554n, 800n));
});

test("cashout rejects a processed snapshot preceding the finalized deployment", async () => {
  const f = fixture("unbound");
  f.state.finalizedContextSlot = 551;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs), /processed account batches disagree or are stale/);
});

test("identical processed accounts tolerate measured provider skew but fail closed beyond four slots", async () => {
  const f = fixture("unbound");
  f.state.auditProcessedContextSlot = 547;
  const quote = await quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs);
  assert.equal(quote.observedSlot, 552n);
  f.state.auditProcessedContextSlot = 545;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs), /processed account batches disagree or are stale/);
  f.state.auditProcessedContextSlot = 547;
  f.state.auditBetMismatch = true;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs), /processed account batches disagree or are stale/);
});

test("cashout quote logs a bounded provider and method without leaking a malicious error name", async (t) => {
  for (const kind of ["name", "object-name", "throwing-name"] as const) {
    const f = fixture("unbound");
    let log = "";
    t.mock.method(process.stderr, "write", (chunk: string) => {
      log += String(chunk);
      return true;
    });
    t.mock.method(f.rpcs[1], "getFeeForMessage", async () => {
      const error = new Error("https://secret/private-api-key");
      if (kind === "object-name") {
        Object.defineProperty(error, "name", { value: {
          toString: () => "Error", toJSON: () => "https://secret/private-api-key",
        } });
      } else if (kind === "throwing-name") {
        Object.defineProperty(error, "name", { get() {
          throw new Error("https://secret/private-api-key");
        } });
      } else { error.name = "https://secret/private-api-key"; }
      throw error;
    });
    await assert.rejects(quoteV4PlayCashout(f.raw, f.pins,
      f.expected, f.review, f.rpcs),
      /independent provider or candidate inspection is unavailable/);
    const record = JSON.parse(log.trim());
    assert.deepEqual(record, { event: "v4_cashout_quote_provider_error",
      stage: "message fee", provider: "audit", type: "unknown" });
    assert.ok(!log.includes("private-api-key"));
  }
});

test("cashout quote timing identifies completed RPC phases and fail-closed account rejection", async (t) => {
  const f = fixture("unbound");
  let monotonic = 100;
  t.mock.method(performance, "now", () => monotonic += 10);
  const timings: V4CashoutQuoteTiming[] = [];
  const quote = await quoteV4PlayCashout(f.raw, f.pins, f.expected,
    f.review, f.rpcs, (timing) => { timings.push(timing); });
  assert.doesNotThrow(() => assertCertifiedV4CashoutQuote(quote));
  const ready = timings[0]!;
  assert.equal(ready.event, "v4_cashout_quote_timing");
  assert.equal(ready.outcome, "ready");
  assert.deepEqual(ready.stages.map((value) => value.stage), ["input",
    "reviewed deployment", "processed accounts", "fee, blockhash, and tip",
    "finalized floor", "post-floor tip", "post-floor blockhash validity"]);
  assert.equal(ready.elapsedMs, ready.stages.reduce((sum, phase) =>
    sum + phase.elapsedMs, 0));
  assert.ok(ready.stages.every((phase) => Number.isSafeInteger(phase.elapsedMs) &&
    phase.elapsedMs >= 0));
  assert.ok(Object.isFrozen(ready) && Object.isFrozen(ready.stages) &&
    ready.stages.every(Object.isFrozen));
  f.state.auditProcessedContextSlot = 545;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins, f.expected,
    f.review, f.rpcs, (timing) => { timings.push(timing); }),
  /processed account batches disagree or are stale/);
  assert.equal(timings[1]!.outcome, "rejected");
  assert.equal(timings[1]!.stage, "processed accounts");
  assert.ok(!JSON.stringify(timings).includes("private-api-key"));
  f.state.auditProcessedContextSlot = 550;
  assert.doesNotThrow(() => assertCertifiedV4CashoutQuote(quote));
  await quoteV4PlayCashout(f.raw, f.pins, f.expected, f.review, f.rpcs,
    () => { throw new Error("telemetry observer unavailable"); });
});

test("cashout floor provider failures identify the fixed method and provider without secrets", async (t) => {
  const f = fixture("unbound");
  let log = "";
  let timing: V4CashoutQuoteTiming | undefined;
  t.mock.method(process.stderr, "write", (chunk: string) => {
    log += String(chunk);
    return true;
  });
  t.mock.method(f.rpcs[1], "getBlocks", async () => {
    const error = new Error("https://secret/private-api-key");
    error.name = "https://secret/private-api-key";
    throw error;
  });
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs, (value) => { timing = value; }),
  /independent provider or candidate inspection is unavailable/);
  assert.deepEqual(JSON.parse(log.trim()), {
    event: "v4_cashout_quote_provider_error", stage: "finalized floor blocks",
    provider: "audit", type: "unknown" });
  assert.equal(timing?.outcome, "unavailable");
  assert.equal(timing?.stage, "finalized floor");
  assert.ok(!log.includes("private-api-key"));
  assert.ok(!JSON.stringify(timing).includes("private-api-key"));
});

test("unbound quote verifies legacy PlayBet and the same delegate authority", async () => {
  const f = fixture("unbound");
  const quote = await quoteV4PlayCashout(f.raw, f.pins, f.expected,
    f.review, f.rpcs);
  assert.equal(quote.inspected.routeKind, "unbound");
  assert.equal(quote.inspected.playBet, f.bet.toBase58());
  assert.equal(quote.maxCashoutBps, 30_000);
  const wrong = f.infos.get(f.bet.toBase58())!;
  const altered = Buffer.from(wrong.data);
  Keypair.generate().publicKey.toBuffer().copy(altered, 72);
  f.infos.set(f.bet.toBase58(), programAccount(altered));
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins, f.expected,
    f.review, f.rpcs), /delegated session is not cashout eligible/);
});

test("cashout accepts a valid signed hash after one provider advances its tip", async () => {
  const f = fixture("unbound");
  f.state.auditLatestHash = true;
  const quote = await quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs);
  assert.equal(quote.lastValidBlockHeight, 999n);
  f.state.signedHashInvalid = true;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs), /blockhash validity/);
  f.state.signedHashInvalid = false;
  f.state.validityCalls = 0;
  f.state.invalidateAfterFirst = true;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs), /expired during the finalized floor proof/);
});

test("cashout ticket can be prepared before LIVE but cannot be claimed until LIVE", async () => {
  const f = fixture("unbound");
  const roundInfo = f.infos.get(f.round.toBase58())!;
  roundInfo.data.writeBigUInt64LE(600n, 48);
  const quote = await quoteV4PlayCashout(f.raw, f.pins,
    f.expected, f.review, f.rpcs);
  const ticket = new SourceOnlyV4CashoutTicket(quote, f.raw);
  assert.throws(() => ticket.claim(599n, 801n), /beyond the on-chain cashout window/);
  const ready = new SourceOnlyV4CashoutTicket(quote, f.raw);
  assert.equal(ready.claim(601n, 801n).quote.roundStartSlot, 600n);
});

test("cashout ticket pool reconciles a signed unbound placement before offering", async () => {
  const f = fixture("unbound");
  const directory = mkdtempSync(join(tmpdir(), "v4-unbound-cashout-pool-"));
  const journal = join(directory, "sponsor.sqlite");
  const ledger = new V4SponsorLedger(journal, {
    genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
    programDataSha256: f.pins.programDataSha256,
    sponsor: f.sponsor.publicKey.toBase58(),
  }, { rollingDayPermanentLamports: 100_000n,
    outstandingPlayBetRentLamports: 100_000n,
    minimumWalletReserveLamports: 100n,
    uniqueOwnersPerEpoch: 3, uniqueOwnersPerReferrerEpoch: 3,
    ownerActionsPerWindow: 5, referrerActionsPerWindow: 5,
    globalActionsPerWindow: 10, actionWindowMs: 60_000,
    campaigns: { [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 100_000n } },
  });
  try {
    const placement = new Transaction({ feePayer: f.sponsor.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58() });
    const placementData = Buffer.alloc(20);
    disc("global", "place_play_bet").copy(placementData);
    placementData.writeBigUInt64LE(10_000_000n, 8);
    placementData.writeUInt32LE(30_000, 16);
    const placementKeys = [pda("vault")[0], f.round,
      pda("play", f.owner.toBuffer())[0],
      pda("play_session", f.owner.toBuffer())[0], f.bet,
      f.delegate.publicKey, f.sponsor.publicKey, SystemProgram.programId];
    placement.add(new TransactionInstruction({ programId: program,
      data: placementData, keys: placementKeys.map((pubkey, index) => ({ pubkey,
        isWritable: index <= 4 || index === 6,
        isSigner: index === 5 || index === 6 })) }));
    const placed = ledger.reserve({ routeKind: "unbound",
      campaign: V4_UNBOUND_CAMPAIGN, round: f.round.toBase58(),
      owner: f.owner.toBase58(), referrer: f.owner.toBase58(),
      epochIndex: 0n, playBetAddress: f.bet.toBase58(),
      ownerVolumeAddress: f.bet.toBase58(),
      message: placement.serializeMessage(), lastValidBlockHeight: 900n,
      firstOwnerInEpoch: false, ownerRentLamports: 0n,
      playBetRentLamports: 200n, maximumFeeLamports: 10n,
      observedSponsorBalanceLamports: 2_000_000n,
      observedSlot: 520n, observedBlockHeight: 750n }, 1_000_000);
    placement.sign(f.sponsor, f.delegate);
    const signed = ledger.recordSigned(placed.key, placement.serialize(),
      { nowMs: 1_000_001, observedBlockHeight: 751n });
    let route: string | undefined;
    let reconciles = 0;
    let quotes = 0;
    let clicks = 0;
    let finalized = false;
    const timings: V4CashoutOfferTiming[] = [];
    const message = placement.compileMessage();
    const preBalances = message.accountKeys.map((address) =>
      address.equals(f.sponsor.publicKey) ? 2_000_000 : 0);
    const postBalances = message.accountKeys.map((address) =>
      address.equals(f.sponsor.publicKey) ? 1_999_792 :
        address.equals(f.bet) ? 200 : 0);
    const receipt = { slot: 530, transaction: { message,
      signatures: placement.signatures.map((entry) => base58(entry.signature!)) },
    meta: { err: null, fee: 8, preBalances, postBalances }, version: "legacy" };
    const receiptRpcs = f.rpcs.map((rpc) => ({ ...rpc,
      async getTransaction() { return finalized ? receipt : null; },
      async getSignatureStatuses() { return { context: { slot: 552 },
        value: [{ slot: 530, err: null,
          confirmationStatus: finalized ? "finalized" : "confirmed" }] }; },
      async getAccountInfoAndContext(address: PublicKey) {
        return { context: { slot: 552 },
          value: f.infos.get(address.toBase58()) ?? null };
      },
    })) as unknown as [V4SponsorReceiptRpc, V4SponsorReceiptRpc];
    const pool = new SourceOnlyV4CashoutTicketPool(ledger, {
      async reconcilePlacement(key) {
        assert.equal(key, placed.key);
        reconciles++;
        return reconcileV4SponsorPlacement(ledger, key,
          receiptRpcs[0], receiptRpcs[1], "devnet");
      },
      async prepareCashoutTicket(_raw, _pins, expected) {
        quotes++;
        route = expected.routeKind;
        const quote = await quoteV4PlayCashout(f.raw, f.pins,
          expected, f.review, f.rpcs);
        return new SourceOnlyV4CashoutTicket(quote, f.raw);
      },
      async cashout() { clicks++; throw new Error("unused"); },
    }, f.pins, f.review, (timing) => { timings.push(timing); });
    const snapshot = ledger.snapshot(1_000_002);
    await assert.rejects(pool.offer(placed.key, 0n, f.raw),
      /requires a finalized sponsored placement/);
    assert.equal(route, undefined);
    assert.equal(quotes, 0, "pending finality cannot prepare a quote or ticket");
    assert.equal(clicks, 0);
    assert.equal(ledger.haltReason(), null);
    assert.deepEqual(ledger.snapshot(1_000_002), snapshot);
    const pending = ledger.db.prepare(`SELECT status,signed_transaction,signature_hex
      FROM v4_sponsor_intents WHERE intent_key=?`).get(placed.key) as {
      status: string; signed_transaction: Uint8Array; signature_hex: string };
    assert.equal(pending.status, "signed");
    assert.equal(pending.signature_hex, signed.signatureHex);
    assert.deepEqual(Buffer.from(pending.signed_transaction), placement.serialize());
    assert.deepEqual(pool.status(placed.key), { kind: "none" });
    assert.equal(timings[0]!.event, "v4_cashout_ticket_offer_timing");
    assert.equal(timings[0]!.outcome, "unavailable");
    assert.equal(timings[0]!.stage, "placement receipt");
    assert.equal(timings[0]!.quoteMs, 0);
    await assert.rejects(pool.click(placed.key, "A".repeat(43), "A".repeat(86)),
      /ticket is unavailable or expired/);
    finalized = true;
    const prepared = await pool.offer(placed.key, 0n, f.raw);
    assert.equal(reconciles, 2);
    assert.equal(quotes, 1);
    assert.equal(clicks, 0, "an offer alone cannot sign or broadcast cashout");
    assert.equal(timings[1]!.outcome, "ready");
    assert.equal(timings[1]!.stage, "ticket issue");
    assert.ok(timings.every((timing) => Object.isFrozen(timing) &&
      [timing.elapsedMs, timing.receiptMs, timing.quoteMs].every((value) =>
        Number.isSafeInteger(value) && value >= 0)));
    assert.ok(!JSON.stringify(timings).includes(placed.key));
    assert.equal(route, "unbound");
    assert.equal(prepared.playBet, f.bet.toBase58());
  } finally { ledger.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("V4 Play cashout quote refuses provider disagreement, changed code, and lost cutoff", async () => {
  const f = fixture();
  f.state.auditBetMismatch = true;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins, f.expected, f.review, f.rpcs),
    /processed account batches disagree/);
  f.state.auditBetMismatch = false;
  f.state.wrongProgram = true;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins, f.expected, f.review, f.rpcs),
    /ProgramData pin/);
  f.state.wrongProgram = false;
  f.state.finalProcessedSlot = 699;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins, f.expected, f.review, f.rpcs),
    /too near its cutoff/);
  f.state.finalProcessedSlot = 552;
  f.state.processedSlotCalls = 0;
  f.state.postFloorSlot = 699;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins, f.expected, f.review, f.rpcs),
    /cutoff advanced while proving/);
  f.state.postFloorSlot = 0;
  f.state.throwWithSecret = true;
  await assert.rejects(quoteV4PlayCashout(f.raw, f.pins, f.expected, f.review, f.rpcs),
    (error: Error) => !error.message.includes("private-api-key") &&
      /provider.*unavailable/.test(error.message));
});

test("a prepared V4 cashout ticket is single use and keeps the quoted message", async () => {
  const f = fixture();
  const quote = await quoteV4PlayCashout(f.raw, f.pins, f.expected, f.review, f.rpcs);
  const ticket = new SourceOnlyV4CashoutTicket(quote, f.raw);
  assert.equal(ticket.identity.playBet, quote.inspected.playBet);
  const original = Buffer.from(f.raw);
  const claimed = ticket.claim(553n, 801n);
  assert.deepEqual(claimed.delegateSignedBytes, f.raw);
  assert.doesNotThrow(() => assertClaimedV4CashoutTicketWindow(
    claimed, 554n, 802n));
  assert.throws(() => assertClaimedV4CashoutTicketWindow(
    claimed, 620n, 802n), /stale or beyond/);
  assert.throws(() => assertClaimedV4CashoutTicketWindow(
    claimed, 554n, 980n), /stale or beyond/);
  claimed.delegateSignedBytes[0] ^= 1;
  assert.throws(() => assertClaimedV4CashoutTicketWindow(
    claimed, 554n, 802n), /not produced intact/);
  assert.deepEqual(f.raw, original);
  assert.throws(() => ticket.claim(553n, 801n), /already claimed/);
  const stale = new SourceOnlyV4CashoutTicket(quote, f.raw);
  assert.throws(() => stale.claim(620n, 802n), /stale or beyond/);
  assert.throws(() => stale.claim(553n, 801n), /already claimed/);
  const corrupt = Buffer.from(f.raw);
  corrupt[corrupt.length - 1] ^= 1;
  assert.throws(() => new SourceOnlyV4CashoutTicket(quote, corrupt),
    /delegate signature or message differs/);
});

test("delaying ticket construction cannot renew an old certified quote", async (t) => {
  const f = fixture();
  const quote = await quoteV4PlayCashout(f.raw, f.pins, f.expected,
    f.review, f.rpcs);
  const afterIssue = performance.now();
  t.mock.method(performance, "now", () => afterIssue + 30_001);
  assert.throws(() => new SourceOnlyV4CashoutTicket(quote, f.raw),
    /older than the click window/);
});

test("certified ticket reserves one fee and local signer durably saves both signatures", async (t) => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), "v4-cashout-certified-"));
  const journal = join(directory, "sponsor.sqlite");
  const keyPath = join(directory, "sponsor.json");
  const campaign = Keypair.generate().publicKey.toBase58();
  const identity = { genesisHash: DEVNET_GENESIS_HASH,
    programId: DEVNET_PROGRAM_ID,
    programDataSha256: f.pins.programDataSha256,
    sponsor: f.sponsor.publicKey.toBase58() };
  const limits = { rollingDayPermanentLamports: 100_000n,
    outstandingPlayBetRentLamports: 100_000n,
    minimumWalletReserveLamports: 100n,
    uniqueOwnersPerEpoch: 3, uniqueOwnersPerReferrerEpoch: 3,
    ownerActionsPerWindow: 5, referrerActionsPerWindow: 5,
    globalActionsPerWindow: 10, actionWindowMs: 60_000,
    campaigns: { [campaign]: { permanentLamports: 100_000n } } };
  const ledger = new V4SponsorLedger(journal, identity, limits);
  let worker: V4SponsorWorkerLock | null = null;
  try {
    const placement = new Transaction({ feePayer: f.sponsor.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58() });
    placement.add(SystemProgram.transfer({ fromPubkey: f.sponsor.publicKey,
      toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    const placed = ledger.reserve({ campaign, round: f.round.toBase58(),
      owner: f.owner.toBase58(), referrer: Keypair.generate().publicKey.toBase58(),
      epochIndex: 1n, playBetAddress: f.bet.toBase58(),
      ownerVolumeAddress: Keypair.generate().publicKey.toBase58(),
      message: placement.serializeMessage(), lastValidBlockHeight: 900n,
      firstOwnerInEpoch: true, ownerRentLamports: 100n,
      playBetRentLamports: 200n, maximumFeeLamports: 10n,
      observedSponsorBalanceLamports: 2_000_000n,
      observedSlot: 520n, observedBlockHeight: 750n }, 1_000_000);
    placement.sign(f.sponsor);
    const signedPlacement = ledger.recordSigned(placed.key, placement.serialize(),
      { nowMs: 1_000_001, observedBlockHeight: 751n });
    ledger.recordFinalizedSuccess(placed.key, {
      signatureHex: signedPlacement.signatureHex!, finalizedSlot: 530n,
      sponsorPreLamports: 2_000_000n, sponsorPostLamports: 1_999_692n,
      feeLamports: 8n, ownerRentLamports: 100n, playBetRentLamports: 200n });
    writeFileSync(keyPath, JSON.stringify([...f.sponsor.secretKey]),
      { flag: "wx", mode: 0o600 });
    worker = V4SponsorWorkerLock.acquire(journal);
    const quote = await quoteV4PlayCashout(f.raw, f.pins, f.expected,
      f.review, f.rpcs);
    const ticket = new SourceOnlyV4CashoutTicket(quote, f.raw);
    const claim = ticket.claim(553n, 801n);
    const result = await worker.runExclusive(journal, async () => {
      const serial = new V4SponsorSerialWorker(ledger, worker!, keyPath,
        f.rpcs as unknown as ConstructorParameters<typeof V4SponsorSerialWorker>[3],
        f.rpcs as unknown as ConstructorParameters<typeof V4SponsorSerialWorker>[4],
        f.rpcs as unknown as ConstructorParameters<typeof V4SponsorSerialWorker>[5],
        { async sendRawTransaction() { throw new Error("unused"); } });
      const mutable = Buffer.from(f.raw);
      const background = serial.prepareCashoutTicket(mutable,
        f.pins, f.expected, f.review);
      mutable[0] ^= 1;
      assert.equal((await background).identity.playBet,
        quote.inspected.playBet);
      let clicks = 0;
      const pool = new SourceOnlyV4CashoutTicketPool(ledger, {
        prepareCashoutTicket: serial.prepareCashoutTicket.bind(serial),
        async cashout(key, preparedTicket) {
          clicks++;
          assert.equal(key, placed.key);
          assert.equal(preparedTicket.identity.playBet,
            quote.inspected.playBet);
          return { kind: "submitted", cashoutKey: key,
            signature: "test-only" } as const;
        },
      }, f.pins, f.review);
      assert.deepEqual(pool.capabilities(), { version: 4, enabled: true,
        programId: program.toBase58(), genesisHash: DEVNET_GENESIS_HASH,
        sponsor: f.sponsor.publicKey.toBase58(),
        programDataSha256: f.pins.programDataSha256,
        idlSha256: f.pins.idlSha256 });
      assert.deepEqual(pool.status(placed.key), { kind: "none" });
      await assert.rejects(pool.offer("not-a-placement", 0n, f.raw),
        /finalized sponsored placement/);
      const oldClick = await pool.offer(placed.key, 0n, f.raw);
      const readyClick = await pool.offer(placed.key, 0n, f.raw);
      const delegateKey = createPrivateKey({ key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        Buffer.from(f.delegate.secretKey.subarray(0, 32)),
      ]), format: "der", type: "pkcs8" });
      const clickSignature = (message: string) => sign(null,
        Buffer.from(message, "utf8"), delegateKey).toString("base64url");
      await assert.rejects(pool.click(placed.key, readyClick.nonce,
        "A".repeat(86)), /signature.*invalid/);
      assert.equal((await pool.click(placed.key, oldClick.nonce,
        clickSignature(oldClick.message))).kind, "submitted");
      assert.equal(clicks, 1);
      await assert.rejects(pool.click(placed.key, readyClick.nonce,
        clickSignature(readyClick.message)), /unavailable or expired/);
      const alternateCashout = () => {
        const tx = Transaction.from(Buffer.from(f.raw));
        tx.recentBlockhash = Keypair.generate().publicKey.toBase58();
        tx.partialSign(f.delegate);
        return tx.serialize({ requireAllSignatures: false,
          verifySignatures: false });
      };
      const handoffPool = new SourceOnlyV4CashoutTicketPool(ledger, {
        async prepareCashoutTicket(raw) {
          const reviewed = await quoteV4PlayCashout(raw, f.pins,
            f.expected, f.review, f.rpcs);
          return new SourceOnlyV4CashoutTicket(reviewed, raw);
        },
        async cashout() {
          return { kind: "submitted", cashoutKey: placed.key,
            signature: "test-only" } as const;
        },
      }, f.pins, f.review);
      const evicted = await handoffPool.offer(placed.key, 0n, f.raw);
      const retained = await handoffPool.offer(placed.key, 0n, alternateCashout());
      const newest = await handoffPool.offer(placed.key, 0n, alternateCashout());
      await assert.rejects(handoffPool.click(placed.key, evicted.nonce,
        clickSignature(evicted.message)), /unavailable or expired/);
      assert.equal((await handoffPool.click(placed.key, retained.nonce,
        clickSignature(retained.message))).kind, "submitted");
      await assert.rejects(handoffPool.click(placed.key, newest.nonce,
        clickSignature(newest.message)), /unavailable or expired/);
      let releaseOld!: (ticket: SourceOnlyV4CashoutTicket) => void;
      const oldQuote = new Promise<SourceOnlyV4CashoutTicket>((resolve) => {
        releaseOld = resolve;
      });
      let releaseClick!: () => void;
      const clickGate = new Promise<void>((resolve) => {
        releaseClick = resolve;
      });
      let refreshes = 0;
      const racingPool = new SourceOnlyV4CashoutTicketPool(ledger, {
        async prepareCashoutTicket() {
          return ++refreshes === 1 ? oldQuote
            : new SourceOnlyV4CashoutTicket(quote, f.raw);
        },
        async cashout(key) {
          await clickGate;
          return { kind: "submitted", cashoutKey: key,
            signature: "test-only" } as const;
        },
      }, f.pins, f.review);
      const older = racingPool.offer(placed.key, 0n, f.raw);
      const identicalRetry = racingPool.offer(placed.key, 0n, f.raw);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(refreshes, 1, "an identical in-flight offer shares one RPC quote");
      releaseOld(new SourceOnlyV4CashoutTicket(quote, f.raw));
      const [first, retried] = await Promise.all([older, identicalRetry]);
      assert.deepEqual(retried, first);
      const cached = await racingPool.offer(placed.key, 0n, f.raw);
      assert.deepEqual(cached, first);
      assert.equal(refreshes, 1, "a retry uses the live ticket until expiry");
      const pendingClick = racingPool.click(placed.key, first.nonce,
        clickSignature(first.message));
      assert.deepEqual(racingPool.status(placed.key), { kind: "processing" });
      await assert.rejects(racingPool.offer(placed.key, 0n, f.raw),
        /preparation is unavailable/);
      releaseClick();
      assert.equal((await pendingClick).kind, "submitted");
      assert.deepEqual(racingPool.status(placed.key), { kind: "none" });
      const baseTime = performance.now();
      let monotonicTime = baseTime;
      t.mock.method(performance, "now", () => monotonicTime);
      let releaseRenewal!: (ticket: SourceOnlyV4CashoutTicket) => void;
      const renewal = new Promise<SourceOnlyV4CashoutTicket>((resolve) => {
        releaseRenewal = resolve;
      });
      let pruningCalls = 0;
      const pruningPool = new SourceOnlyV4CashoutTicketPool(ledger, {
        async prepareCashoutTicket() {
          return ++pruningCalls === 1
            ? new SourceOnlyV4CashoutTicket(quote, f.raw) : renewal;
        },
        async cashout() { throw new Error("unused"); },
      }, f.pins, f.review);
      const oldTicket = await pruningPool.offer(placed.key, 0n, f.raw);
      monotonicTime += 19_000;
      const pendingRenewal = pruningPool.offer(placed.key, 0n, f.raw);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(pruningCalls, 2);
      const renewedTicket = new SourceOnlyV4CashoutTicket(quote, f.raw);
      monotonicTime += 2_000;
      const duplicateRenewal = pruningPool.offer(placed.key, 0n, f.raw);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(pruningCalls, 2,
        "pruning an expired ticket must preserve the pending quote");
      releaseRenewal(renewedTicket);
      const [next, same] = await Promise.all([pendingRenewal, duplicateRenewal]);
      assert.deepEqual(same, next);
      assert.notEqual(next.nonce, oldTicket.nonce);
      let releaseSuperseded!: (ticket: SourceOnlyV4CashoutTicket) => void;
      const delayedOld = new Promise<SourceOnlyV4CashoutTicket>((resolve) => {
        releaseSuperseded = resolve;
      });
      const supersedingPool = new SourceOnlyV4CashoutTicketPool(ledger, {
        async prepareCashoutTicket(raw) {
          if (Buffer.from(raw).equals(Buffer.from(f.raw))) return delayedOld;
          const reviewed = await quoteV4PlayCashout(raw, f.pins,
            f.expected, f.review, f.rpcs);
          return new SourceOnlyV4CashoutTicket(reviewed, raw);
        },
        async cashout() { throw new Error("unused"); },
      }, f.pins, f.review);
      const superseded = supersedingPool.offer(placed.key, 0n, f.raw);
      const replacement = await supersedingPool.offer(placed.key, 0n,
        alternateCashout());
      releaseSuperseded(new SourceOnlyV4CashoutTicket(quote, f.raw));
      await assert.rejects(superseded, /superseded/);
      assert.equal(replacement.playBet, f.bet.toBase58());
      const balanceRpc = (host: string, lamports = 1_900_000,
        wrongCode = false, slot = 553) => ({
        rpcEndpoint: `https://${host}/private-key`,
        async getMultipleAccountsInfoAndContext(addresses: PublicKey[]) {
          return { context: { slot },
            value: addresses.map((address) => address.equals(f.sponsor.publicKey)
              ? programAccount(Buffer.alloc(0), SystemProgram.programId,
                false, lamports)
              : wrongCode && !address.equals(program)
                ? programAccount(Buffer.alloc(46, 9), loader)
                : f.infos.get(address.toBase58()) ?? null) };
        },
      }) as unknown as Connection;
      await assert.rejects(verifyV4CashoutClickBalance(ledger,
        [balanceRpc("primary.example"), balanceRpc("audit.example", 1_800_000)],
        553n, worker!), /providers disagree/);
      await assert.rejects(verifyV4CashoutClickBalance(ledger,
        [balanceRpc("primary.example"), balanceRpc("audit.example", 1_900_000, true)],
        553n, worker!), /ProgramData pin differs/);
      const clickBalance = await verifyV4CashoutClickBalance(ledger,
        [balanceRpc("primary.example"),
          balanceRpc("audit.example", 1_900_000, false, 554)],
        553n, worker!);
      assert.equal(clickBalance.lamports, 1_900_000n);
      assert.equal(clickBalance.contextSlot, 554n);
      assertClaimedV4CashoutTicketWindow(claim,
        clickBalance.contextSlot, 802n);
      assert.throws(() => reserveClaimedV4CashoutFee(ledger, placed.key,
        claim, { ...clickBalance }, 1_000_002, worker!), /not certified/);
      const prepared = reserveClaimedV4CashoutFee(ledger,
        placed.key, claim, clickBalance, 1_000_002, worker!);
      assert.deepEqual(sponsorSignableV4Cashout(prepared, ledger), f.raw);
      const bytes = signClaimedV4CashoutWithLocalKey(ledger, worker!,
        prepared, keyPath, { nowMs: 1_000_003,
          observedBlockHeight: 802n });
      assert.equal(pool.status(placed.key).kind, "signed");
      await assert.rejects(pool.offer(placed.key, 0n, f.raw),
        /unresolved attempt/);
      const key = prepared.admission.key;
      const sends: Buffer[] = [];
      const transport = { async sendRawTransaction(raw: Uint8Array,
        options: { skipPreflight: false; maxRetries: 0 }) {
        assert.deepEqual(options, { skipPreflight: false, maxRetries: 0 });
        sends.push(Buffer.from(raw));
        return base58(Transaction.from(raw).signature!);
      } };
      await assert.rejects(sendFreshlySignedV4Cashout(ledger, key,
        bytes, { ...clickBalance }, 802n, transport, 1_000_004, worker!),
      /certificate expired/);
      await assert.rejects(sendFreshlySignedV4Cashout(ledger, key,
        Buffer.from(bytes), clickBalance, 802n, transport, 1_000_004, worker!),
      /freshly journaled bytes/);
      const sent = await sendFreshlySignedV4Cashout(ledger, key,
        bytes, clickBalance, 802n, transport, 1_000_004, worker!);
      assert.deepEqual(sent, { kind: "submitted", cashoutKey: key,
        signature: base58(Transaction.from(bytes).signature!) });
      await assert.rejects(sendFreshlySignedV4Cashout(ledger, key,
        bytes, clickBalance, 802n, transport, 1_000_005, worker!),
      /freshly journaled bytes/);
      assert.deepEqual(sends, [bytes]);
      return { bytes, key };
    });
    const saved = ledger.db.prepare(`SELECT status,signed_transaction,observed_balance
      FROM v4_sponsor_cashout_intents WHERE cashout_key=?`).get(result.key) as
      { status: string; signed_transaction: Uint8Array; observed_balance: string };
    assert.equal(saved.status, "signed");
    assert.equal(saved.observed_balance, "1900000");
    assert.deepEqual(Buffer.from(saved.signed_transaction), result.bytes);
    assert.ok(Transaction.from(result.bytes).verifySignatures());
    assert.equal(ledger.pendingWalletCommitmentLamports(), 10_000n);
    const backup = await backupV4SponsorJournal(journal,
      join(directory, "snapshot.sqlite"));
    assert.equal(backup.pendingIntents, 1);
  } finally {
    worker?.close();
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

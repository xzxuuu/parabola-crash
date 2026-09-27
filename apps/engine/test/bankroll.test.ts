import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { Connection, PublicKey } from "@solana/web3.js";
import { BankrollRpcRateLimitedError, IncompleteRoundHistoryError, OnchainBankrollMetrics, sharePrice, summarizeSettledRound } from "../src/bankroll.ts";
import { DEFAULT_PROGRAM_ID } from "../src/solana.ts";
import { BET_V4_ACCOUNT_BYTES, PLAY_BET_V4_ACCOUNT_BYTES } from "../src/referral-v4-settlement.ts";
import { EngineStore } from "../src/store.ts";

const disc = (name: string) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
const le64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const le32 = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const le16 = (value: number) => { const bytes = Buffer.alloc(2); bytes.writeUInt16LE(value); return bytes; };
const account = (programId: PublicKey, data: Buffer, lamports = 0) => ({ data, lamports, owner: programId, executable: false, rentEpoch: 0 });

function vaultBytes(nextRoundId: bigint, active = false, unsettledStakes = 0n): Buffer {
  return Buffer.concat([
    disc("Vault"), Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3), Buffer.alloc(32, 4),
    le64(nextRoundId), le64(active ? nextRoundId - 1n : 0n), le64(20_000n), le64(unsettledStakes), le64(0n),
    le64(10_000n), le64(0n), le16(25), Buffer.from([active ? 1 : 0, 0, 0, 1]),
  ]);
}

function roundBytes(vaultAddress: PublicKey, id: bigint, totalStakes: bigint, outstandingBets = 0n): Buffer {
  return Buffer.concat([
    disc("Round"), vaultAddress.toBuffer(), le64(id), le64(150n), le64(250n),
    Buffer.alloc(32, 4), Buffer.alloc(32, 5), Buffer.alloc(32, 6), le32(20_000),
    le64(totalStakes), le64(0n), le64(outstandingBets), Buffer.from([1, 1, 1]),
  ]);
}

function betFor(programId: PublicKey, roundAddress: PublicKey, nonce = 7n) {
  const player = new PublicKey(Buffer.alloc(32, 9));
  const betAddress = PublicKey.findProgramAddressSync([
    Buffer.from("bet"), roundAddress.toBuffer(), player.toBuffer(), le64(nonce),
  ], programId)[0];
  const betBytes = Buffer.concat([
    disc("Bet"), roundAddress.toBuffer(), player.toBuffer(), le64(nonce), le64(1000n),
    le32(20_000), le64(2000n), le32(0), le64(0n), le64(0n), Buffer.from([1, 1]),
  ]);
  return { pubkey: betAddress, account: account(programId, betBytes) };
}

function playBetFor(programId: PublicKey, roundAddress: PublicKey) {
  const player = new PublicKey(Buffer.alloc(32, 10));
  const playBetAddress = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet"), roundAddress.toBuffer(), player.toBuffer(),
  ], programId)[0];
  const bytes = Buffer.concat([
    disc("PlayBet"), roundAddress.toBuffer(), player.toBuffer(),
    Buffer.alloc(32, 11), Buffer.alloc(32, 12),
    le64(1000n), le32(20_000), le64(2000n), le32(0),
    le64(0n), le64(0n), le64(450n), Buffer.from([1, 1]),
  ]);
  return { pubkey: playBetAddress, account: account(programId, bytes) };
}

function betV4For(programId: PublicKey, roundAddress: PublicKey) {
  const player = new PublicKey(Buffer.alloc(32, 13));
  const referrer = new PublicKey(Buffer.alloc(32, 14));
  const nonce = 17n;
  const [pubkey, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("bet_v4"), roundAddress.toBuffer(), player.toBuffer(), le64(nonce),
  ], programId);
  const bytes = Buffer.alloc(BET_V4_ACCOUNT_BYTES);
  disc("BetV4").copy(bytes);
  roundAddress.toBuffer().copy(bytes, 8);
  player.toBuffer().copy(bytes, 40);
  referrer.toBuffer().copy(bytes, 72);
  Buffer.alloc(32, 15).copy(bytes, 104);
  Buffer.alloc(32, 16).copy(bytes, 136);
  le64(nonce).copy(bytes, 168);
  le64(10_000_000n).copy(bytes, 176);
  le32(20_000).copy(bytes, 184);
  le64(20_000_000n).copy(bytes, 188);
  le64(100n).copy(bytes, 208);
  le64(100_000n).copy(bytes, 224);
  bytes[232] = 1;
  bytes[233] = bump;
  return { pubkey, account: account(programId, bytes) };
}

function playBetV4For(programId: PublicKey, roundAddress: PublicKey) {
  const player = new PublicKey(Buffer.alloc(32, 18));
  const referrer = new PublicKey(Buffer.alloc(32, 19));
  const [pubkey, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), roundAddress.toBuffer(), player.toBuffer(),
  ], programId);
  const bytes = Buffer.alloc(PLAY_BET_V4_ACCOUNT_BYTES);
  disc("PlayBetV4").copy(bytes);
  roundAddress.toBuffer().copy(bytes, 8);
  player.toBuffer().copy(bytes, 40);
  Buffer.alloc(32, 20).copy(bytes, 72);
  Buffer.alloc(32, 21).copy(bytes, 104);
  referrer.toBuffer().copy(bytes, 136);
  Buffer.alloc(32, 22).copy(bytes, 168);
  Buffer.alloc(32, 23).copy(bytes, 200);
  le64(10_000_000n).copy(bytes, 232);
  le32(20_000).copy(bytes, 240);
  le64(20_000_000n).copy(bytes, 244);
  le64(100n).copy(bytes, 264);
  le64(100_000n).copy(bytes, 280);
  le64(450n).copy(bytes, 288);
  bytes[296] = 1;
  bytes[297] = bump;
  return { pubkey, account: account(programId, bytes) };
}

test("settled bankroll arithmetic separates protocol fees and cancelled-round bond slash", () => {
  const loss = { stake: 1000n, payout: 0n, maxPayout: 2000n, maxCashoutBps: 20_000, requestedBps: 0, settled: true };
  const win = { stake: 1000n, payout: 1600n, maxPayout: 2000n, maxCashoutBps: 20_000, requestedBps: 16_000, settled: true };
  const common = { roundId: "7", roundAddress: "round-pda", totalStakes: 2000n, outstandingBets: 0n, crashBps: 18_000, protocolFeeBps: 25, bets: [loss, win] };
  const revealed = summarizeSettledRound({ ...common, state: "revealed" });
  assert.equal(revealed.protocolFeesLamports, "2");
  assert.equal(revealed.operatorBondSlashedLamports, "0");
  assert.equal(revealed.netToSharesLamports, "398");
  const cancelled = summarizeSettledRound({ ...common, state: "cancelled", bets: [{ ...loss, payout: 1000n }, win] });
  assert.equal(cancelled.protocolFeesLamports, "0");
  assert.equal(cancelled.operatorBondSlashedLamports, "4000");
  assert.equal(cancelled.netToSharesLamports, "3400");
  assert.throws(() => summarizeSettledRound({ ...common, state: "cancelled" }), IncompleteRoundHistoryError,
    "a cancelled bet cannot have a zero refund");
});

test("closed or unsettled Bet accounts make the historical total unavailable", () => {
  const input = {
    roundId: "8", roundAddress: "round-pda", state: "revealed" as const,
    totalStakes: 1000n, outstandingBets: 0n, crashBps: 20_000, protocolFeeBps: 25, bets: [],
  };
  assert.throws(() => summarizeSettledRound(input), IncompleteRoundHistoryError);
  assert.throws(() => summarizeSettledRound({ ...input, totalStakes: 0n, outstandingBets: 1n }), IncompleteRoundHistoryError);
});

test("share price change uses the initial one-lamport-per-share basis without an APR", () => {
  assert.deepEqual(sharePrice(21_000n, 20_000n), { pricePpm: "1050000", returnPpm: "50000" });
  assert.deepEqual(sharePrice(18_000n, 20_000n), { pricePpm: "900000", returnPpm: "-100000" });
  assert.deepEqual(sharePrice(0n, 0n), { pricePpm: null, returnPpm: null });
});

test("on-chain reader reconciles Bet accounts to Round.total_stakes and fails closed after rent reclaim", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const roundAddress = PublicKey.findProgramAddressSync([Buffer.from("round"), le64(0n)], programId)[0];
  let betClosed = false;
  let missingNewestRound = false;
  const rpc = {
    getAccountInfoAndContext: async (key: PublicKey) => ({
      context: { slot: 500 },
      value: key.equals(vaultAddress) ? account(programId, vaultBytes(missingNewestRound ? 2n : 1n), 31_000) : null,
    }),
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => ({
      context: { slot: 500 },
      value: keys.map((key) => key.equals(vaultAddress)
        ? account(programId, vaultBytes(missingNewestRound ? 2n : 1n), 31_000)
        : key.equals(roundAddress) ? account(programId, roundBytes(vaultAddress, 0n, 1000n)) : null),
    }),
    getMinimumBalanceForRentExemption: async () => 0,
    getProgramAccounts: async () => betClosed ? [] : [betFor(programId, roundAddress)],
  } as unknown as Connection;
  // The stub's lamports value is deliberately below Number.MAX_SAFE_INTEGER.
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const anchor = store.provisionChain(2).anchor;
    store.reserveRound("0", anchor);
    store.recordOpen("0", "150", "250", roundAddress.toBase58(), "open");
    store.recordLive("0");
    store.recordSettling("0");
    const seed = store.getSecretSeed("0");
    store.recordReveal("0", seed.toString("hex"), 20_000, "reveal");
    seed.fill(0);
    store.markSettlementComplete("0");
    const reader = new OnchainBankrollMetrics(rpc, programId, vaultAddress, store);
    const complete = await reader.snapshot();
    assert.equal(complete.house.status, "complete");
    assert.equal(complete.house.netToSharesLamports, "998");
    assert.equal(complete.house.allHistory, true);
    assert.equal(complete.house.newestIncludedRoundId, "0");
    assert.equal(complete.house.oldestIncludedRoundId, "0");
    assert.equal(complete.share.returnPpm, "50000");
    betClosed = true;
    // Expiry of the 60-second verified-account cache is simulated by a new reader.
    const incomplete = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(incomplete.house.status, "unavailable");
    assert.match(incomplete.house.reason ?? "", /archival transaction data/);
    assert.equal(incomplete.house.netToSharesLamports, null);
    assert.equal(incomplete.share.returnPpm, "50000");
    betClosed = false;
    missingNewestRound = true;
    const missingRound = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(missingRound.house.status, "unavailable");
    assert.match(missingRound.house.reason ?? "", /on-chain Round account for round 1/);
    assert.equal(missingRound.house.latestOpenedRoundId, "1");
  } finally {
    store.close();
  }
});

test("bankroll history includes settled wallet and play-balance bets in the same round", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const roundAddress = PublicKey.findProgramAddressSync([Buffer.from("round"), le64(0n)], programId)[0];
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 }, value: account(programId, vaultBytes(1n), 31_000) }),
    getMinimumBalanceForRentExemption: async () => 0,
    getMultipleAccountsInfoAndContext: async () => ({
      context: { slot: 500 },
      value: [account(programId, vaultBytes(1n), 31_000), account(programId, roundBytes(vaultAddress, 0n, 2000n))],
    }),
    getProgramAccounts: async (_program: PublicKey, config: { filters: Array<{ memcmp?: { bytes: string } }> }) => {
      assert.equal(config.filters[0].memcmp?.bytes, roundAddress.toBase58());
      return [betFor(programId, roundAddress), playBetFor(programId, roundAddress)];
    },
  } as unknown as Connection;
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const history = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(history.house.status, "complete");
    assert.equal(history.house.rounds[0].betCount, 2);
    assert.equal(history.house.playerStakesLamports, "2000");
    assert.equal(history.house.protocolFeesLamports, "4");
    assert.equal(history.house.netToSharesLamports, "1996");
  } finally {
    store.close();
  }
});

test("bankroll history reconciles legacy and V4 wallet and Play Balance wagers in one round", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const roundAddress = PublicKey.findProgramAddressSync([Buffer.from("round"), le64(0n)], programId)[0];
  const legacy = betFor(programId, roundAddress);
  const legacyPlay = playBetFor(programId, roundAddress);
  const directV4 = betV4For(programId, roundAddress);
  const playV4 = playBetV4For(programId, roundAddress);
  let bets = [legacy, legacyPlay, directV4, playV4];
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 },
      value: account(programId, vaultBytes(1n), 31_000) }),
    getMinimumBalanceForRentExemption: async () => 0,
    getMultipleAccountsInfoAndContext: async () => ({
      context: { slot: 500 }, value: [
        account(programId, vaultBytes(1n), 31_000),
        account(programId, roundBytes(vaultAddress, 0n, 20_002_000n)),
      ],
    }),
    getProgramAccounts: async (_program: PublicKey,
      config: { filters: Array<{ memcmp?: { offset: number; bytes: string } }> }) => {
      assert.deepEqual(config.filters, [{ memcmp: { offset: 8,
        bytes: roundAddress.toBase58() } }]);
      return bets;
    },
  } as unknown as Connection;
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const result = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(result.house.status, "complete");
    assert.equal(result.house.rounds[0].betCount, 4);
    assert.equal(result.house.playerStakesLamports, "20002000");
    assert.equal(result.house.protocolFeesLamports, "50004");
    assert.equal(result.house.netToSharesLamports, "19951996");

    bets = [legacy, legacyPlay, directV4];
    const missing = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(missing.house.status, "unavailable");
    assert.match(missing.house.reason ?? "", /archival transaction data/);
    assert.equal(missing.house.netToSharesLamports, null);

    bets = [legacy, legacyPlay, directV4,
      { pubkey: playV4.pubkey, account: { ...playV4.account, owner: PublicKey.default } }];
    const wrongOwner = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(wrongOwner.house.status, "unavailable");
    assert.equal(wrongOwner.house.netToSharesLamports, null);

    bets = [legacy, legacyPlay,
      { pubkey: legacy.pubkey, account: directV4.account }, playV4];
    const wrongPda = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(wrongPda.house.status, "unavailable");
    assert.equal(wrongPda.house.netToSharesLamports, null);

    bets = [legacy, legacyPlay, directV4,
      { pubkey: playV4.pubkey, account: account(programId,
        Buffer.from(playV4.account.data.subarray(0, -1))) }];
    const wrongSize = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(wrongSize.house.status, "unavailable");

    const forged = Buffer.from(playV4.account.data);
    forged[0] ^= 1;
    bets = [legacy, legacyPlay, directV4,
      { pubkey: playV4.pubkey, account: account(programId, forged) }];
    const wrongDiscriminator = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(wrongDiscriminator.house.status, "unavailable");
  } finally { store.close(); }
});

test("bankroll history is a contiguous on-chain window with serial scans only for wagered rounds", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const addressFor = (id: bigint) => PublicKey.findProgramAddressSync([Buffer.from("round"), le64(id)], programId)[0];
  const ids = [4n, 3n, 2n, 1n, 0n];
  let closedOldestBet = true;
  let batchCalls = 0;
  let scans = 0;
  let activeScans = 0;
  let maxActiveScans = 0;
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 }, value: account(programId, vaultBytes(5n), 31_000) }),
    getMinimumBalanceForRentExemption: async () => 0,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], config: { minContextSlot: number }) => {
      batchCalls += 1;
      assert.equal(config.minContextSlot, 500);
      assert.deepEqual(keys.map((key) => key.toBase58()), [vaultAddress.toBase58(), ...ids.map((id) => addressFor(id).toBase58())]);
      return { context: { slot: 505 }, value: [
        account(programId, vaultBytes(5n), 31_000),
        ...ids.map((id) => account(programId, roundBytes(vaultAddress, id, id % 2n === 0n ? 1000n : 0n))),
      ] };
    },
    getProgramAccounts: async (_program: PublicKey, config: { minContextSlot: number; filters: Array<{ memcmp?: { bytes: string } }> }) => {
      scans += 1;
      activeScans += 1;
      maxActiveScans = Math.max(maxActiveScans, activeScans);
      assert.equal(config.minContextSlot, 505);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const round = ids.find((id) => addressFor(id).toBase58() === config.filters[0].memcmp?.bytes);
      activeScans -= 1;
      assert.notEqual(round, undefined);
      return round === 0n && closedOldestBet ? [] : [betFor(programId, addressFor(round!))];
    },
  } as unknown as Connection;
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    // The local database has no round history. All included numbers are derived
    // from the vault counter and verified against the on-chain Round PDAs.
    const reader = new OnchainBankrollMetrics(rpc, programId, vaultAddress, store);
    const [partial, concurrent] = await Promise.all([reader.snapshot(), reader.snapshot()]);
    assert.strictEqual(partial, concurrent, "concurrent callers share one bounded RPC verification");
    assert.equal(partial.house.status, "complete");
    assert.deepEqual(partial.house.rounds.map((round) => round.roundId), ["4", "3", "2", "1"]);
    assert.equal(partial.house.netToSharesLamports, "1996");
    assert.equal(partial.house.newestIncludedRoundId, "4");
    assert.equal(partial.house.oldestIncludedRoundId, "1");
    assert.equal(partial.house.allHistory, false);
    assert.match(partial.house.truncatedReason ?? "", /round 0 bet accounts are incomplete/);
    assert.equal(batchCalls, 1);
    assert.equal(scans, 3, "zero-stake rounds do not need a Bet account scan");
    assert.equal(maxActiveScans, 1);

    closedOldestBet = false;
    const complete = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(complete.house.status, "complete");
    assert.equal(complete.house.netToSharesLamports, "2994");
    assert.equal(complete.house.oldestIncludedRoundId, "0");
    assert.equal(complete.house.allHistory, true);
    assert.equal(complete.house.truncatedReason, undefined);
  } finally {
    store.close();
  }
});

test("bankroll metrics cap account batches and new Bet scans as round history grows", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const addressFor = (id: bigint) => PublicKey.findProgramAddressSync([Buffer.from("round"), le64(id)], programId)[0];
  const selected = Array.from({ length: 16 }, (_, index) => 19n - BigInt(index));
  const store = new EngineStore(":memory:", randomBytes(32));
  let now = 1_000;
  let batches = 0;
  let scans = 0;
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 }, value: account(programId, vaultBytes(20n), 31_000) }),
    getMinimumBalanceForRentExemption: async () => 0,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      batches++;
      assert.deepEqual(keys.map((key) => key.toBase58()),
        [vaultAddress.toBase58(), ...selected.map((id) => addressFor(id).toBase58())]);
      return { context: { slot: 505 }, value: [
        account(programId, vaultBytes(20n), 31_000),
        ...selected.map((id) => account(programId, roundBytes(vaultAddress, id, 1000n))),
      ] };
    },
    getProgramAccounts: async (_program: PublicKey, config: { filters: Array<{ memcmp?: { bytes: string } }> }) => {
      scans++;
      const id = selected.find((id) => addressFor(id).toBase58() === config.filters[0].memcmp?.bytes);
      assert.notEqual(id, undefined);
      return [betFor(programId, addressFor(id!))];
    },
  } as unknown as Connection;
  try {
    const reader = new OnchainBankrollMetrics(rpc, programId, vaultAddress, store, () => now);
    const first = await reader.snapshot();
    assert.equal(first.house.status, "complete");
    assert.equal(first.house.windowLimit, 16);
    assert.deepEqual(first.house.rounds.map((round) => round.roundId), ["19", "18", "17", "16"]);
    assert.equal(first.house.netToSharesLamports, "3992");
    assert.equal(first.house.allHistory, false);
    assert.match(first.house.truncatedReason ?? "", /scan budget reached/);
    assert.equal(scans, 4);
    assert.equal(batches, 1);

    now += 30_000;
    assert.strictEqual(await reader.snapshot(), first);
    assert.equal(scans, 4);
    now += 30_001;
    const refreshed = await reader.snapshot();
    assert.equal(refreshed.house.status, "complete");
    assert.equal(scans, 8, "expired historical Bet scans are reverified within the same hard cap");
    assert.equal(batches, 2);
  } finally { store.close(); }
});

test("bankroll verification identifies RPC rate limits without exposing endpoint details", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const store = new EngineStore(":memory:", randomBytes(32));
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 }, value: account(programId, vaultBytes(1n), 31_000) }),
    getMinimumBalanceForRentExemption: async () => 0,
    getMultipleAccountsInfoAndContext: async () => {
      throw new Error("429 Too Many Requests https://private-rpc.example/token");
    },
  } as unknown as Connection;
  try {
    const result = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(result.house.status, "unavailable");
    assert.match(result.house.reason ?? "", /rate-limited/);
    assert.doesNotMatch(result.house.reason ?? "", /private-rpc|token/);
    assert.equal(result.house.netToSharesLamports, null);
    assert.equal(result.house.newestIncludedRoundId, null);
  } finally {
    store.close();
  }
});

test("a rate-limited vault read fails explicitly and pauses new bankroll RPC calls for 60 seconds", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const store = new EngineStore(":memory:", randomBytes(32));
  let now = 1_000;
  let reads = 0;
  let rateLimited = true;
  const rpc = {
    getAccountInfoAndContext: async () => {
      reads++;
      if (rateLimited) throw new Error("429 Connection rate limits exceeded https://private-rpc.example/token");
      return { context: { slot: 500 }, value: account(programId, vaultBytes(0n), 31_000) };
    },
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 500 }, value: [account(programId, vaultBytes(0n), 31_000)] }),
    getMinimumBalanceForRentExemption: async () => 0,
  } as unknown as Connection;
  try {
    const reader = new OnchainBankrollMetrics(rpc, programId, vaultAddress, store, () => now);
    await assert.rejects(reader.snapshot(), BankrollRpcRateLimitedError);
    now += 40_000;
    await assert.rejects(reader.snapshot(), BankrollRpcRateLimitedError);
    assert.equal(reads, 1, "backoff must answer without another public RPC read");
    now += 20_001;
    rateLimited = false;
    assert.equal((await reader.snapshot()).house.status, "complete");
    assert.equal(reads, 2, "bankroll verification retries after the bounded backoff");
  } finally { store.close(); }
});

test("a rate-limited history batch stays unavailable until its retry cache expires", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const store = new EngineStore(":memory:", randomBytes(32));
  let now = 1_000;
  let batches = 0;
  let rateLimited = true;
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 }, value: account(programId, vaultBytes(0n), 31_000) }),
    getMultipleAccountsInfoAndContext: async () => {
      batches++;
      if (rateLimited) throw new Error("429 Connection rate limits exceeded");
      return { context: { slot: 501 }, value: [account(programId, vaultBytes(0n), 31_000)] };
    },
    getMinimumBalanceForRentExemption: async () => 0,
  } as unknown as Connection;
  try {
    const reader = new OnchainBankrollMetrics(rpc, programId, vaultAddress, store, () => now);
    const first = await reader.snapshot();
    assert.equal(first.house.status, "unavailable");
    assert.match(first.house.reason ?? "", /rate-limited/);
    now += 40_000;
    assert.strictEqual(await reader.snapshot(), first);
    assert.equal(batches, 1, "failed history batch is not retried before 60 seconds");
    now += 20_001;
    rateLimited = false;
    const recovered = await reader.snapshot();
    assert.equal(recovered.house.status, "complete");
    assert.equal(recovered.asOfSlot, "501");
    assert.equal(batches, 2);
  } finally { store.close(); }
});

test("a slow verified history read starts its snapshot TTL when the read finishes", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const roundAddress = PublicKey.findProgramAddressSync([Buffer.from("round"), le64(0n)], programId)[0];
  const store = new EngineStore(":memory:", randomBytes(32));
  let now = 1_000;
  let batches = 0;
  let scans = 0;
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 }, value: account(programId, vaultBytes(1n), 31_000) }),
    getMultipleAccountsInfoAndContext: async () => {
      batches++;
      return { context: { slot: 500 }, value: [
        account(programId, vaultBytes(1n), 31_000), account(programId, roundBytes(vaultAddress, 0n, 1000n)),
      ] };
    },
    getMinimumBalanceForRentExemption: async () => 0,
    getProgramAccounts: async () => {
      scans++;
      now += 65_000; // Simulate a scan that outlasts the normal 60-second snapshot TTL.
      return [betFor(programId, roundAddress)];
    },
  } as unknown as Connection;
  try {
    const reader = new OnchainBankrollMetrics(rpc, programId, vaultAddress, store, () => now);
    const first = await reader.snapshot();
    assert.equal(first.house.status, "complete");
    assert.strictEqual(await reader.snapshot(), first);
    assert.equal(batches, 1, "the next request must not repeat an expensive just-finished scan");
    assert.equal(scans, 1);
    now += 60_001;
    const refreshed = await reader.snapshot();
    assert.equal(refreshed.house.status, "complete");
    assert.equal(batches, 2, "snapshot refreshes after 60 seconds from completion");
    assert.equal(scans, 2, "an expired Bet scan is reverified rather than served as current history");
  } finally { store.close(); }
});

test("a newest revealed round awaiting claims is explicitly excluded from the realized window", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const ids = [1n, 0n];
  const store = new EngineStore(":memory:", randomBytes(32));
  let betScans = 0;
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 }, value: account(programId, vaultBytes(2n, false, 1000n), 32_000) }),
    getMinimumBalanceForRentExemption: async () => 0,
    getMultipleAccountsInfoAndContext: async () => ({
      context: { slot: 505 },
      value: [
        account(programId, vaultBytes(2n, false, 1000n), 32_000),
        ...ids.map((id) => account(programId, roundBytes(vaultAddress, id, id === 1n ? 1000n : 0n, id === 1n ? 1n : 0n))),
      ],
    }),
    getProgramAccounts: async () => { betScans += 1; return []; },
  } as unknown as Connection;
  try {
    const result = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(result.house.status, "complete");
    assert.equal(result.house.latestOpenedRoundId, "1");
    assert.equal(result.house.pendingNewestRoundId, "1");
    assert.equal(result.house.newestIncludedRoundId, "0");
    assert.equal(result.house.oldestIncludedRoundId, "0");
    assert.equal(result.house.netToSharesLamports, "0");
    assert.equal(result.house.allHistory, false);
    assert.equal(result.share.pendingSettlement, true);
    assert.equal(betScans, 0);
  } finally {
    store.close();
  }
});

test("vault NAV and house rounds come from one confirmed account bank after a bounded counter retry", async () => {
  const programId = new PublicKey(DEFAULT_PROGRAM_ID);
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const addressFor = (id: bigint) => PublicKey.findProgramAddressSync([Buffer.from("round"), le64(id)], programId)[0];
  const store = new EngineStore(":memory:", randomBytes(32));
  let batches = 0;
  const rpc = {
    getAccountInfoAndContext: async () => ({ context: { slot: 500 }, value: account(programId, vaultBytes(1n), 31_000) }),
    getMinimumBalanceForRentExemption: async () => 0,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], config: { minContextSlot: number }) => {
      batches += 1;
      assert.equal(config.minContextSlot, batches === 1 ? 500 : 505);
      assert.deepEqual(keys.map((key) => key.toBase58()), batches === 1
        ? [vaultAddress.toBase58(), addressFor(0n).toBase58()]
        : [vaultAddress.toBase58(), addressFor(1n).toBase58(), addressFor(0n).toBase58()]);
      return { context: { slot: batches === 1 ? 505 : 510 }, value: [
        account(programId, vaultBytes(2n), 41_000),
        ...(batches === 1 ? [0n] : [1n, 0n]).map((id) => account(programId, roundBytes(vaultAddress, id, 0n))),
      ] };
    },
    getProgramAccounts: async () => { throw new Error("zero-stake round should not trigger Bet scan"); },
  } as unknown as Connection;
  try {
    const result = await new OnchainBankrollMetrics(rpc, programId, vaultAddress, store).snapshot();
    assert.equal(batches, 2);
    assert.equal(result.asOfSlot, "510");
    assert.equal(result.share.navLamports, "31000", "NAV must use the batched Vault, not the discovery read");
    assert.deepEqual(result.house.rounds.map((round) => round.roundId), ["1", "0"]);
    assert.equal(result.house.allHistory, true);
  } finally {
    store.close();
  }
});

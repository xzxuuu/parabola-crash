import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  type AccountInfo, type Connection } from "@solana/web3.js";
import { SourceOnlyMixedV4SettlementExecutor } from "../src/mixed-v4-settlement-executor.ts";
import { checkMixedV4SettlementReceipt,
  type MixedV4SettlementReceiptRpc }
  from "../src/mixed-v4-settlement-receipt.ts";
import { base58 } from "../src/referral-v4-sponsor-absence.ts";
import { EngineStore } from "../src/store.ts";
import { assertReviewedMixedV4Candidate, LIVE_V2_DEVNET_PROGRAMDATA_SHA256,
  MIXED_V4_ACCOUNT_LAYOUT,
  SourceOnlyMixedV4SettlementGateway, type ReviewedMixedV4Candidate } from "../src/mixed-v4-settlement.ts";
import { BET_V4_ACCOUNT_BYTES, PLAY_BET_V4_ACCOUNT_BYTES,
  OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES, REFERRAL_EPOCH_V4_ACCOUNT_BYTES,
  REFERRAL_ESCROW_V4_ACCOUNT_BYTES } from "../src/referral-v4-settlement.ts";
import { PLAY_BET_ACCOUNT_BYTES, WALLET_BET_ACCOUNT_BYTES } from "../src/solana.ts";

const disc = (scope: string, name: string) => createHash("sha256")
  .update(`${scope}:${name}`).digest().subarray(0, 8);
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const u128 = (value: bigint) => Buffer.concat([u64(value & ((1n << 64n) - 1n)), u64(value >> 64n)]);
const account = (program: PublicKey, data: Buffer): AccountInfo<Buffer> => ({
  data, executable: false, owner: program, lamports: 1_000_000, rentEpoch: 0,
});
function receiptProviders(connection: Connection,
  receipt: (signature: string) => unknown = () => null,
  archive?: { head: () => number; blocks: Map<number, {
    blockhash: string; previousBlockhash: string;
    parentSlot: number; blockHeight: number;
    transactions: unknown[] }> }):
  readonly [MixedV4SettlementReceiptRpc, MixedV4SettlementReceiptRpc] {
  const blockhash = new PublicKey(Buffer.alloc(32, 199)).toBase58();
  const previousBlockhash = new PublicKey(Buffer.alloc(32, 198)).toBase58();
  const defaultBlock = { blockhash, previousBlockhash,
    parentSlot: 498, blockHeight: 49, transactions: [] };
  const getBlock = (slot: number) => archive?.blocks.get(slot) ??
    (slot === 499 ? defaultBlock : null);
  const make = (rpcEndpoint: string) => ({ rpcEndpoint,
    getGenesisHash: async () => "localnet-fixture-genesis",
    getSlot: async () => archive?.head() ?? 499,
    getFirstAvailableBlock: async () => 0,
    getBlocks: async (from: number, end: number) =>
      (archive ? [...archive.blocks.keys()] : [499])
        .filter((slot) => slot >= from && slot <= end &&
          slot <= (archive?.head() ?? 499)).sort((a, b) => a - b),
    getBlock: async (slot: number) => getBlock(slot),
    getParsedBlock: async (slot: number) => getBlock(slot),
    getAccountInfoAndContext: async () => ({ context: { slot: 501 }, value: null }),
    getSignatureStatuses: (signatures: string[]) =>
      connection.getSignatureStatuses(signatures, { searchTransactionHistory: true }),
    getTransaction: async (signature: string) => receipt(signature),
  }) as unknown as MixedV4SettlementReceiptRpc;
  return [make("http://127.0.0.1:8899"), make("http://localhost:8899")];
}

function candidateIdl(program: PublicKey): Buffer {
  const instruction = (name: string, names: string[], args: Array<[string, string]>) => ({
    name, discriminator: [...disc("global", name)],
    accounts: names.map((account) => ({ name: account, writable: true, signer: false })),
    args: args.map(([name, type]) => ({ name, type })),
  });
  const roundInstruction = (name: string,
    accounts: Array<[string, boolean, boolean]>,
    args: Array<[string, unknown]>) => ({
    name, discriminator: [...disc("global", name)],
    accounts: accounts.map(([account, writable, signer]) =>
      ({ name: account, writable, signer })),
    args: args.map(([arg, type]) => ({ name: arg, type })),
  });
  const wallet = ["vault", "exit_guard", "round", "bet", "player"];
  const play = ["vault", "exit_guard", "round", "play_bet", "play"];
  const directV4 = ["vault", "exit_guard", "round", "bet", "escrow", "epoch", "owner_volume", "player"];
  const playV4 = ["vault", "exit_guard", "round", "play_bet_v4", "play", "escrow", "epoch", "owner_volume"];
  const lengths: Record<string, number> = {
    pubkey: 32, u8: 1, bool: 1, u16: 2, u32: 4, u64: 8, u128: 16, "array:u8:32": 32,
  };
  const types = Object.entries(MIXED_V4_ACCOUNT_LAYOUT).map(([name, layout]) => {
    const fields: Array<{ name: string; type: string | { array: [string, number] } }> = [];
    let cursor = 8;
    for (const [field, [offset, type]] of Object.entries(layout.fields).sort((a, b) => a[1][0] - b[1][0])) {
      if (offset > cursor) fields.push({ name: `pad_${cursor}`,
        type: { array: ["u8", offset - cursor] } });
      fields.push({ name: field, type: type === "array:u8:32" ? { array: ["u8", 32] } : type });
      cursor = offset + lengths[type];
    }
    if (cursor < layout.bytes) fields.push({ name: `pad_${cursor}`,
      type: { array: ["u8", layout.bytes - cursor] } });
    return { name, type: { kind: "struct", fields } };
  });
  return Buffer.from(JSON.stringify({
    address: program.toBase58(), metadata: { name: "crash_bankroll" },
    accounts: Object.keys(MIXED_V4_ACCOUNT_LAYOUT)
      .map((name) => ({ name, discriminator: [...disc("account", name)] })),
    types,
    instructions: [
      roundInstruction("open_round", [["vault", true, false],
        ["exit_guard", false, false], ["round", true, false],
        ["operator", true, true], ["system_program", false, false]],
      [["round_id", "u64"], ["start_slot", "u64"], ["duration_slots", "u64"]]),
      roundInstruction("capture_entropy", [["round", true, false],
        ["slot_hashes", false, false]], []),
      roundInstruction("reveal_round", [["vault", true, false],
        ["round", true, false]], [["seed", { array: ["u8", 32] }]]),
      roundInstruction("cancel_round", [["vault", true, false],
        ["round", true, false]], []),
      instruction("settle_bet", wallet, [["expected_payout", "u64"]]),
      instruction("refund_bet", wallet, []),
      instruction("settle_play_bet", play, [["expected_payout", "u64"]]),
      instruction("refund_play_bet", play, []),
      instruction("settle_referral_bet_v4", directV4, [["expected_payout", "u64"]]),
      instruction("refund_referral_bet_v4", directV4, []),
      instruction("settle_referral_play_bet_v4", playV4, [["expected_payout", "u64"]]),
      instruction("refund_referral_play_bet_v4", playV4, []),
    ],
  }));
}

function fixture() {
  const program = Keypair.generate().publicKey;
  const players = Array.from({ length: 4 }, () => Keypair.generate().publicKey);
  const referrer = Keypair.generate().publicKey;
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [round, roundBump] = PublicKey.findProgramAddressSync([Buffer.from("round"), u64(7n)], program);
  const campaignHash = Buffer.alloc(32, 37);
  const [escrow] = PublicKey.findProgramAddressSync([Buffer.from("referral_escrow_v4"), campaignHash], program);
  const [epoch] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_epoch_v4"), escrow.toBuffer(), u64(0n),
  ], program);
  const rows = new Map<string, AccountInfo<Buffer>>();
  const put = (key: PublicKey, data: Buffer) => { rows.set(key.toBase58(), account(program, data)); };

  const roundData = Buffer.alloc(191);
  disc("account", "Round").copy(roundData);
  vault.toBuffer().copy(roundData, 8);
  u64(7n).copy(roundData, 40);
  roundData.writeUInt32LE(15_000, 160);
  u64(4n).copy(roundData, 180);
  roundData[189] = 1;
  roundData[190] = roundBump;
  put(round, roundData);

  const stake = 10_000_000n;
  const [walletBet, walletBump] = PublicKey.findProgramAddressSync([
    Buffer.from("bet"), round.toBuffer(), players[0].toBuffer(), u64(1n),
  ], program);
  const walletData = Buffer.alloc(WALLET_BET_ACCOUNT_BYTES);
  disc("account", "Bet").copy(walletData);
  round.toBuffer().copy(walletData, 8);
  players[0].toBuffer().copy(walletData, 40);
  u64(1n).copy(walletData, 72);
  u64(stake).copy(walletData, 80);
  walletData.writeUInt32LE(20_000, 88);
  u64(20_000_000n).copy(walletData, 92);
  walletData.writeUInt32LE(11_000, 100);
  u64(105n).copy(walletData, 104);
  walletData[121] = walletBump;
  put(walletBet, walletData);

  const [playBet, playBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet"), round.toBuffer(), players[1].toBuffer(),
  ], program);
  const playData = Buffer.alloc(PLAY_BET_ACCOUNT_BYTES);
  disc("account", "PlayBet").copy(playData);
  round.toBuffer().copy(playData, 8);
  players[1].toBuffer().copy(playData, 40);
  Keypair.generate().publicKey.toBuffer().copy(playData, 72);
  Keypair.generate().publicKey.toBuffer().copy(playData, 104);
  u64(stake).copy(playData, 136);
  playData.writeUInt32LE(20_000, 144);
  u64(20_000_000n).copy(playData, 148);
  playData.writeUInt32LE(13_000, 156);
  u64(105n).copy(playData, 160);
  playData[185] = playBump;
  put(playBet, playData);
  const [legacyPlayAccount, legacyPlayAccountBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play"), players[1].toBuffer(),
  ], program);
  const legacyBalanceData = Buffer.alloc(81);
  disc("account", "PlayAccount").copy(legacyBalanceData);
  players[1].toBuffer().copy(legacyBalanceData, 8);
  legacyBalanceData[80] = legacyPlayAccountBump;
  put(legacyPlayAccount, legacyBalanceData);

  const [directV4, directBump] = PublicKey.findProgramAddressSync([
    Buffer.from("bet_v4"), round.toBuffer(), players[2].toBuffer(), u64(2n),
  ], program);
  const directData = Buffer.alloc(BET_V4_ACCOUNT_BYTES);
  disc("account", "BetV4").copy(directData);
  round.toBuffer().copy(directData, 8);
  players[2].toBuffer().copy(directData, 40);
  referrer.toBuffer().copy(directData, 72);
  escrow.toBuffer().copy(directData, 104);
  epoch.toBuffer().copy(directData, 136);
  u64(2n).copy(directData, 168);
  u64(stake).copy(directData, 176);
  directData.writeUInt32LE(20_000, 184);
  u64(20_000_000n).copy(directData, 188);
  directData.writeUInt32LE(12_000, 196);
  u64(105n).copy(directData, 200);
  u64(103n).copy(directData, 208);
  u64(100_000n).copy(directData, 224);
  directData[233] = directBump;
  put(directV4, directData);

  const [playV4, playV4Bump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), round.toBuffer(), players[3].toBuffer(),
  ], program);
  const playV4Data = Buffer.alloc(PLAY_BET_V4_ACCOUNT_BYTES);
  disc("account", "PlayBetV4").copy(playV4Data);
  round.toBuffer().copy(playV4Data, 8);
  players[3].toBuffer().copy(playV4Data, 40);
  Keypair.generate().publicKey.toBuffer().copy(playV4Data, 72);
  Keypair.generate().publicKey.toBuffer().copy(playV4Data, 104);
  referrer.toBuffer().copy(playV4Data, 136);
  escrow.toBuffer().copy(playV4Data, 168);
  epoch.toBuffer().copy(playV4Data, 200);
  u64(stake).copy(playV4Data, 232);
  playV4Data.writeUInt32LE(20_000, 240);
  u64(20_000_000n).copy(playV4Data, 244);
  playV4Data.writeUInt32LE(14_000, 252);
  u64(105n).copy(playV4Data, 256);
  u64(103n).copy(playV4Data, 264);
  u64(100_000n).copy(playV4Data, 280);
  playV4Data[297] = playV4Bump;
  put(playV4, playV4Data);

  const escrowData = Buffer.alloc(REFERRAL_ESCROW_V4_ACCOUNT_BYTES);
  disc("account", "ReferralEscrowV4").copy(escrowData);
  vault.toBuffer().copy(escrowData, 8);
  campaignHash.copy(escrowData, 104);
  u64(100n).copy(escrowData, 168);
  u64(20n).copy(escrowData, 176);
  escrowData.writeUInt16LE(100, 184);
  escrowData[316] = 1;
  put(escrow, escrowData);

  const epochData = Buffer.alloc(REFERRAL_EPOCH_V4_ACCOUNT_BYTES);
  disc("account", "ReferralEpochV4").copy(epochData);
  escrow.toBuffer().copy(epochData, 8);
  u64(119n).copy(epochData, 48);
  u64(2n).copy(epochData, 56);
  u128(stake * 2n).copy(epochData, 64);
  put(epoch, epochData);
  for (const player of [players[2], players[3]]) {
    const [owner] = PublicKey.findProgramAddressSync([
      Buffer.from("referral_owner_epoch_v4"), escrow.toBuffer(), u64(0n), player.toBuffer(),
    ], program);
    const ownerData = Buffer.alloc(OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES);
    disc("account", "OwnerEpochVolumeV4").copy(ownerData);
    escrow.toBuffer().copy(ownerData, 8);
    epoch.toBuffer().copy(ownerData, 40);
    player.toBuffer().copy(ownerData, 72);
    referrer.toBuffer().copy(ownerData, 104);
    u128(stake).copy(ownerData, 136);
    u64(1n).copy(ownerData, 184);
    put(owner, ownerData);
  }
  const [playAccount, playAccountBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play"), players[3].toBuffer(),
  ], program);
  const balanceData = Buffer.alloc(81);
  disc("account", "PlayAccount").copy(balanceData);
  players[3].toBuffer().copy(balanceData, 8);
  balanceData[80] = playAccountBump;
  put(playAccount, balanceData);

  const idl = candidateIdl(program);
  const candidate: ReviewedMixedV4Candidate = {
    network: "localnet", allowLocalnet: true, programDataSha256: "a".repeat(64),
    idlSha256: createHash("sha256").update(idl).digest("hex"), candidateIdlBytes: idl,
  };
  const scanCalls: number[] = [];
  let failSize = 0;
  const connection = {
    async getAccountInfoAndContext(address: PublicKey) {
      return { context: { slot: 500 }, value: rows.get(address.toBase58()) ?? null };
    },
    async getProgramAccounts(_program: PublicKey, config: { filters: Array<{ dataSize?: number }> }) {
      const size = config.filters[0].dataSize!;
      scanCalls.push(size);
      if (size === failSize) throw new Error("filtered scan unavailable");
      return [...rows.entries()].filter(([, value]) => value.data.length === size)
        .map(([address, value]) => ({ pubkey: new PublicKey(address), account: value }));
    },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[]) {
      return { context: { slot: 500 }, value: addresses.map((address) => rows.get(address.toBase58()) ?? null) };
    },
    async sendTransaction() { throw new Error("source-only gateway must not send"); },
  } as unknown as Connection;
  return { program, players, roundData, walletData, playV4Data, rows, connection, candidate,
    scanCalls, setFailSize: (size: number) => { failSize = size; } };
}

test("source-only mixed gateway scans and prepares all four bet generations", async () => {
  const f = fixture();
  const gateway = await SourceOnlyMixedV4SettlementGateway.create(f.connection, f.program, f.candidate);
  const scan = await gateway.scanRound("7", "450");
  assert.deepEqual(f.scanCalls.slice().sort((a, b) => a - b),
    [WALLET_BET_ACCOUNT_BYTES, PLAY_BET_ACCOUNT_BYTES, BET_V4_ACCOUNT_BYTES, PLAY_BET_V4_ACCOUNT_BYTES]
      .sort((a, b) => a - b));
  assert.equal(scan.outstandingBets, "4");
  assert.deepEqual(new Set(scan.bets.map((bet) => bet.kind)),
    new Set(["wallet", "play", "referral-v4", "referral-play-v4"]));
  const prepared = await gateway.prepareNextBatch(scan);
  assert.equal(prepared.length, 4);
  assert.deepEqual(Object.fromEntries(prepared.map((item) => [item.kind, item.expectedPayoutLamports])), {
    wallet: 11_000_000n, play: 13_000_000n,
    "referral-v4": 12_000_000n, "referral-play-v4": 14_000_000n,
  });
  for (const item of prepared) {
    const name = item.kind === "wallet" ? "settle_bet" :
      item.kind === "play" ? "settle_play_bet" :
        item.kind === "referral-v4" ? "settle_referral_bet_v4" : "settle_referral_play_bet_v4";
    assert.deepEqual(item.instruction.data,
      Buffer.concat([disc("global", name), u64(item.expectedPayoutLamports)]));
    assert.equal(item.instruction.keys.length, item.kind === "wallet" || item.kind === "play" ? 5 : 8);
    assert.ok(item.instruction.keys.every((key) => key.isWritable && !key.isSigner));
  }
  assert.equal("send" in gateway, false);
  assert.equal("sendMany" in gateway, false);
});

test("mixed gateway rejects an unavailable generation scan, changed round, or changed bet", async () => {
  const f = fixture();
  const gateway = await SourceOnlyMixedV4SettlementGateway.create(f.connection, f.program, f.candidate);
  f.setFailSize(PLAY_BET_V4_ACCOUNT_BYTES);
  await assert.rejects(gateway.scanRound("7"), /filtered scan unavailable/);
  f.setFailSize(0);
  const scan = await gateway.scanRound("7");
  f.roundData[189] = 2;
  await assert.rejects(gateway.prepareNextBatch(scan), /snapshot changed/);
  f.roundData[189] = 1;
  f.walletData[93] ^= 1;
  await assert.rejects(gateway.prepareNextBatch(scan), /legacy bet changed/);
  f.walletData[93] ^= 1;
  const [legacyPlayAccount] = PublicKey.findProgramAddressSync([
    Buffer.from("play"), f.players[1].toBuffer(),
  ], f.program);
  f.rows.delete(legacyPlayAccount.toBase58());
  await assert.rejects(gateway.prepareNextBatch(scan), /PlayAccount.*length/);
});

test("mixed gateway refunds a cancelled round with version-specific terminal instructions", async () => {
  const f = fixture();
  f.roundData[189] = 2;
  const gateway = await SourceOnlyMixedV4SettlementGateway.create(f.connection, f.program, f.candidate);
  const scan = await gateway.scanRound("7");
  assert.equal(scan.action, "refund");
  const prepared = await gateway.prepareNextBatch(scan);
  assert.equal(prepared.length, 4);
  for (const item of prepared) {
    assert.equal(item.instruction.data.length, 8);
    assert.equal(item.expectedPayoutLamports > 0n, true);
  }
});

test("mixed V4 candidate gate rejects the live V2 pin and a forged terminal ABI", () => {
  const f = fixture();
  assert.throws(() => assertReviewedMixedV4Candidate({
    ...f.candidate, network: "devnet", allowLocalnet: false,
    programDataSha256: LIVE_V2_DEVNET_PROGRAMDATA_SHA256,
  }, f.program), /live V2 Devnet fingerprint/);
  assert.throws(() => assertReviewedMixedV4Candidate({
    ...f.candidate, idlSha256: "b".repeat(64),
  }, f.program), /IDL SHA-256 mismatch/);
  const forged = JSON.parse(Buffer.from(f.candidate.candidateIdlBytes).toString("utf8"));
  forged.instructions.find((item: { name: string }) =>
    item.name === "settle_referral_play_bet_v4").accounts[7].writable = false;
  const bytes = Buffer.from(JSON.stringify(forged));
  assert.throws(() => assertReviewedMixedV4Candidate({
    ...f.candidate, candidateIdlBytes: bytes,
    idlSha256: createHash("sha256").update(bytes).digest("hex"),
  }, f.program), /terminal ABI mismatch: settle_referral_play_bet_v4/);
  const wrongRound = JSON.parse(Buffer.from(f.candidate.candidateIdlBytes).toString("utf8"));
  wrongRound.instructions.find((item: { name: string }) =>
    item.name === "open_round").accounts[3].signer = false;
  const wrongRoundBytes = Buffer.from(JSON.stringify(wrongRound));
  assert.throws(() => assertReviewedMixedV4Candidate({
    ...f.candidate, candidateIdlBytes: wrongRoundBytes,
    idlSha256: createHash("sha256").update(wrongRoundBytes).digest("hex"),
  }, f.program), /round engine ABI mismatch: open_round/);
  const wrongVault = JSON.parse(Buffer.from(f.candidate.candidateIdlBytes).toString("utf8"));
  wrongVault.types.find((item: { name: string }) => item.name === "Vault")
    .type.fields.find((item: { name: string }) => item.name === "reserved_payout").type = "u32";
  const wrongVaultBytes = Buffer.from(JSON.stringify(wrongVault));
  assert.throws(() => assertReviewedMixedV4Candidate({
    ...f.candidate, candidateIdlBytes: wrongVaultBytes,
    idlSha256: createHash("sha256").update(wrongVaultBytes).digest("hex"),
  }, f.program), /account layout mismatch: Vault/);
  const shifted = JSON.parse(Buffer.from(f.candidate.candidateIdlBytes).toString("utf8"));
  shifted.types.find((item: { name: string }) => item.name === "PlayBetV4")
    .type.fields.find((item: { name: string }) => item.name === "stake").type = "u32";
  const shiftedBytes = Buffer.from(JSON.stringify(shifted));
  assert.throws(() => assertReviewedMixedV4Candidate({
    ...f.candidate, candidateIdlBytes: shiftedBytes,
    idlSha256: createHash("sha256").update(shiftedBytes).digest("hex"),
  }, f.program), /account layout mismatch: PlayBetV4/);
});

test("Devnet mixed gateway requires a finalized, matching ProgramData account", async () => {
  const f = fixture();
  const connection = {
    async getAccountInfo() { return null; },
  } as unknown as Connection;
  await assert.rejects(SourceOnlyMixedV4SettlementGateway.create(connection, f.program, {
    ...f.candidate, network: "devnet", allowLocalnet: false,
  }), /not a finalized upgradeable deployment/);
});

test("mixed V4 sender retains one exact signed batch across ambiguous send and restart", async () => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), "mixed-v4-send-"));
  const database = join(directory, "engine.db");
  const key = randomBytes(32);
  const operator = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  let sends = 0;
  let saved: Buffer | undefined;
  let finalized = false;
  let leaseHeld = true;
  Object.assign(f.connection, {
    async getLatestBlockhashAndContext() {
      return { context: { slot: 501 }, value: { blockhash, lastValidBlockHeight: 100 } };
    },
    async getFeeForMessage() { return { value: 5_000 }; },
    async getBalance() { return 2_000_000; },
    async sendRawTransaction(bytes: Buffer) {
      sends += 1;
      if (saved) assert.deepEqual(bytes, saved);
      else saved = Buffer.from(bytes);
      if (sends === 1) throw new Error("ambiguous transport timeout");
      return base58(Transaction.from(bytes).signature!);
    },
    async getSignatureStatuses() {
      return { context: { slot: 502 },
        value: [finalized ? { confirmationStatus: "finalized", slot: 502, err: null } : null] };
    },
    async getBlockHeight() { return 50; },
    async isBlockhashValid() { return { context: { slot: 502 }, value: true }; },
  });
  try {
    const planner = await SourceOnlyMixedV4SettlementGateway.create(
      f.connection, f.program, f.candidate);
    const store = new EngineStore(database, key);
    const receiptRpcs = receiptProviders(f.connection, (signature) =>
      finalized && saved ? { slot: 502, version: "legacy",
        transaction: { signatures: [signature],
          message: Transaction.from(saved).compileMessage() },
        meta: { err: null, fee: 5_000 } } : null);
    const createExecutor = (journal: EngineStore) => new SourceOnlyMixedV4SettlementExecutor({
      planner, store: journal, operator, assertLease: () => leaseHeld,
      receiptRpcs,
    });
    const first = await createExecutor(store).runOnce("7");
    assert.equal(first.kind, "submission_unknown");
    await assert.rejects(createExecutor(store).assertUnopenedRoundScans("8", "500"),
      /signed settlement remains unresolved/);
    const floor = store.db.prepare(`SELECT finalized_floor_slot,
      finalized_floor_height,finalized_floor_hash
      FROM mixed_v4_settlement_attempts`).get() as {
        finalized_floor_slot: number; finalized_floor_height: number;
        finalized_floor_hash: string };
    assert.equal(floor.finalized_floor_slot, 499);
    assert.equal(floor.finalized_floor_height, 49);
    assert.equal(floor.finalized_floor_hash,
      new PublicKey(Buffer.alloc(32, 199)).toBase58());
    assert.equal(sends, 1);
    assert.equal(Transaction.from(saved!).instructions.length, 5);
    assert.deepEqual(new Set(Transaction.from(saved!).instructions
      .filter((instruction) => instruction.programId.equals(f.program))
      .map((instruction) => instruction.data.subarray(0, 8).toString("hex"))),
    new Set(["settle_bet", "settle_play_bet", "settle_referral_bet_v4",
      "settle_referral_play_bet_v4"].map((name) => disc("global", name).toString("hex"))));
    store.db.close();
    const reopened = new EngineStore(database, key);
    const executor = createExecutor(reopened);
    const originalGuard = planner.assertCurrentDeployment.bind(planner);
    planner.assertCurrentDeployment = async () => {
      await originalGuard();
      leaseHeld = false;
    };
    await assert.rejects(executor.runOnce("7"), /operator lease is not held/);
    assert.equal(sends, 1);
    planner.assertCurrentDeployment = originalGuard;
    leaseHeld = true;
    const retry = await executor.runOnce("7");
    assert.equal(retry.kind, "submitted");
    assert.equal(retry.signature, first.signature);
    assert.equal(sends, 2);
    finalized = true;
    const receipt = await executor.runOnce("7");
    assert.equal(receipt.kind, "finalized_success");
    assert.equal(sends, 2);
    reopened.db.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a finalized failed mixed batch halts automatic fees until its exact receipt is acknowledged", async () => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), "mixed-v4-failure-"));
  const database = join(directory, "engine.sqlite");
  const key = randomBytes(32);
  const operator = Keypair.generate();
  const failedError = { InstructionError: [0, { Custom: 6000 }] };
  let blockhash = Keypair.generate().publicKey.toBase58();
  let failedSignature: string | null = null;
  let saved: Buffer | null = null;
  let sends = 0;
  Object.assign(f.connection, {
    async getLatestBlockhashAndContext() {
      return { context: { slot: 501 }, value: { blockhash,
        lastValidBlockHeight: 100 } };
    },
    async getFeeForMessage() { return { value: 5_000 }; },
    async getBalance() { return 2_000_000; },
    async sendRawTransaction(bytes: Buffer) {
      sends += 1;
      saved = Buffer.from(bytes);
      return base58(Transaction.from(bytes).signature!);
    },
    async getSignatureStatuses(signatures: string[]) {
      return { context: { slot: 503 }, value: [
        signatures[0] === failedSignature ?
          { confirmationStatus: "finalized", slot: 502, err: failedError } : null,
      ] };
    },
    async getBlockHeight() { return 50; },
    async isBlockhashValid() { return { context: { slot: 503 }, value: true }; },
  });
  try {
    const planner = await SourceOnlyMixedV4SettlementGateway.create(
      f.connection, f.program, f.candidate);
    const rpcs = receiptProviders(f.connection, (signature) =>
      signature === failedSignature && saved ? { slot: 502, version: "legacy",
        transaction: { signatures: [signature],
          message: Transaction.from(saved).compileMessage() },
        meta: { err: failedError, fee: 5_000 } } : null);
    const make = (store: EngineStore) => new SourceOnlyMixedV4SettlementExecutor({
      planner, store, operator, assertLease: () => true, receiptRpcs: rpcs,
    });
    const firstStore = new EngineStore(database, key);
    const first = await make(firstStore).runOnce("7");
    assert.equal(first.kind, "submitted");
    failedSignature = first.signature;
    assert.equal(sends, 1);
    const failed = await make(firstStore).runOnce("7");
    assert.equal(failed.kind, "finalized_failure");
    const row = firstStore.db.prepare(`SELECT receipt_sha256,
      receipt_slot,receipt_fee_lamports,failure_acknowledged_at
      FROM mixed_v4_settlement_attempts WHERE signature=?`)
      .get(failedSignature) as { receipt_sha256: string; receipt_slot: number;
        receipt_fee_lamports: number; failure_acknowledged_at: number | null };
    assert.match(row.receipt_sha256, /^[0-9a-f]{64}$/);
    assert.equal(row.receipt_slot, 502);
    assert.equal(row.receipt_fee_lamports, 5_000);
    assert.equal(row.failure_acknowledged_at, null);
    firstStore.close();
    const reopened = new EngineStore(database, key);
    const restarted = make(reopened);
    await assert.rejects(restarted.runOnce("7"), /journal is halted/);
    assert.equal(sends, 1, "restart cannot automatically spend another fee");
    await assert.rejects(restarted.acknowledgeFinalizedFailure(
      failedSignature, "0".repeat(64)), /differs from acknowledgment/);
    assert.equal(sends, 1);
    await restarted.acknowledgeFinalizedFailure(failedSignature,
      row.receipt_sha256);
    blockhash = Keypair.generate().publicKey.toBase58();
    const retry = await restarted.runOnce("7");
    assert.equal(retry.kind, "submitted");
    assert.notEqual(retry.signature, failedSignature);
    assert.equal(sends, 2);
    reopened.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("mixed V4 sender halts on an expired unknown attempt and keeps its signature", async () => {
  const f = fixture();
  const operator = Keypair.generate();
  let sends = 0;
  Object.assign(f.connection, {
    async getLatestBlockhashAndContext() {
      return { context: { slot: 501 }, value: {
        blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 } };
    },
    async getFeeForMessage() { return { value: 5_000 }; },
    async getBalance() { return 2_000_000; },
    async sendRawTransaction() { sends += 1; throw new Error("transport timeout"); },
    async getSignatureStatuses() { return { context: { slot: 502 }, value: [null] }; },
    async getBlockHeight() { return 101; },
    async isBlockhashValid() { return { context: { slot: 502 }, value: false }; },
  });
  const planner = await SourceOnlyMixedV4SettlementGateway.create(
    f.connection, f.program, f.candidate);
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const executor = new SourceOnlyMixedV4SettlementExecutor({
      planner, store, operator, assertLease: () => true,
      receiptRpcs: receiptProviders(f.connection),
    });
    await executor.runOnce("7");
    await assert.rejects(executor.runOnce("7"), /expired or blockhash evidence is unavailable/);
    await assert.rejects(executor.runOnce("7"), /journal is halted/);
    assert.equal(sends, 1);
    const pending = store.db.prepare("SELECT status FROM mixed_v4_settlement_attempts").get() as { status: string };
    assert.equal(pending.status, "pending");
  } finally { store.db.close(); }
});

test("mixed V4 sender preserves a pending attempt on a wrong RPC signature", async () => {
  const f = fixture();
  Object.assign(f.connection, {
    async getLatestBlockhashAndContext() {
      return { context: { slot: 501 }, value: {
        blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 } };
    },
    async getFeeForMessage() { return { value: 5_000 }; },
    async getBalance() { return 2_000_000; },
    async sendRawTransaction() { return "wrong-signature"; },
  });
  const planner = await SourceOnlyMixedV4SettlementGateway.create(
    f.connection, f.program, f.candidate);
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const operator = Keypair.generate();
    const executor = new SourceOnlyMixedV4SettlementExecutor({
      planner, store, operator, assertLease: () => true,
      receiptRpcs: receiptProviders(f.connection),
    });
    await assert.rejects(executor.runOnce("7"), /different signature/);
    const pending = store.db.prepare(`SELECT signature,status FROM mixed_v4_settlement_attempts`)
      .get() as { signature: string; status: string };
    assert.equal(pending.status, "pending");
    assert.notEqual(pending.signature, "wrong-signature");
    await assert.rejects(executor.runOnce("7"), /journal is halted/);
    await assert.rejects(executor.recoverExpiredAttempt(pending.signature),
      /requires an expired-attempt halt/);
    assert.throws(() => new SourceOnlyMixedV4SettlementExecutor({
      planner, store, operator: Keypair.generate(), assertLease: () => true,
      receiptRpcs: receiptProviders(f.connection),
    }), /journal identity differs/);
    store.db.prepare("UPDATE mixed_v4_settlement_attempts SET round_id='8'").run();
    assert.throws(() => new SourceOnlyMixedV4SettlementExecutor({
      planner, store, operator, assertLease: () => true,
      receiptRpcs: receiptProviders(f.connection),
    }), /persisted signed attempt is malformed/);
  } finally { store.db.close(); }
});

test("mixed V4 receipt gate requires two matching finalized saved transactions", async () => {
  const operator = Keypair.generate();
  const tx = new Transaction({ feePayer: operator.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58() });
  tx.add(SystemProgram.transfer({ fromPubkey: operator.publicKey,
    toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  tx.sign(operator);
  const bytes = tx.serialize();
  const signature = base58(tx.signature!);
  const receipt = (fee: number, message = tx.compileMessage()) => ({
    slot: 502, version: "legacy", transaction: { signatures: [signature], message },
    meta: { err: null, fee },
  });
  const provider = (host: string, fee: number | null,
    status = "finalized") => ({ rpcEndpoint: `http://${host}:8899`,
    getGenesisHash: async () => "localnet-fixture-genesis",
    getTransaction: async () => fee === null ? null : receipt(fee),
    getSignatureStatuses: async () => ({ context: { slot: 503 },
      value: [status === "missing" ? null :
        { confirmationStatus: status, slot: 502, err: null }] }),
  }) as unknown as MixedV4SettlementReceiptRpc;
  const first = provider("127.0.0.1", 5_000);
  const second = provider("localhost", 5_000);
  const verified = await checkMixedV4SettlementReceipt(bytes, signature, 501,
    "localnet", [first, second]);
  assert.equal(verified.kind, "finalized_success");
  await assert.rejects(checkMixedV4SettlementReceipt(bytes, signature, 501,
    "localnet", [first, provider("localhost", 6_000)]),
  /independent finalized receipts disagree/);
  await assert.rejects(checkMixedV4SettlementReceipt(bytes, signature, 501,
    "localnet", [first, provider("localhost", null)]),
  /finalized receipt availability differs/);
  await assert.rejects(checkMixedV4SettlementReceipt(bytes, signature, 501,
    "localnet", [first, provider("localhost", 5_000, "confirmed")]),
  /finalized status and receipt disagree/);
  const pending = await checkMixedV4SettlementReceipt(bytes, signature, 501,
    "localnet", [provider("127.0.0.1", null, "missing"),
      provider("localhost", null, "missing")]);
  assert.deepEqual(pending, { kind: "pending", seenStatus: false });
});

test("mixed V4 expired attempt needs a complete saved-floor archive proof", async () => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), "mixed-v4-absence-"));
  const database = join(directory, "engine.sqlite");
  const key = randomBytes(32);
  const operator = Keypair.generate();
  let head = 499;
  let lastValid = 50;
  let blockhash = Keypair.generate().publicKey.toBase58();
  let sends = 0;
  const block = (slot: number, height: number) => ({
    blockhash: new PublicKey(Buffer.alloc(32, slot - 300)).toBase58(),
    previousBlockhash: new PublicKey(Buffer.alloc(32, slot - 301)).toBase58(),
    parentSlot: slot - 1, blockHeight: height,
    transactions: [] as unknown[],
  });
  const blocks = new Map([[499, block(499, 49)],
    [500, block(500, 50)], [501, block(501, 51)]]);
  Object.assign(f.connection, {
    async getLatestBlockhashAndContext() {
      return { context: { slot: 501 }, value: { blockhash,
        lastValidBlockHeight: lastValid } };
    },
    async getFeeForMessage() { return { value: 5_000 }; },
    async getBalance() { return 2_000_000; },
    async sendRawTransaction(bytes: Buffer) {
      sends += 1;
      if (sends === 1) throw new Error("ambiguous transport timeout");
      return base58(Transaction.from(bytes).signature!);
    },
    async getSignatureStatuses() {
      return { context: { slot: 502 }, value: [null] };
    },
    async getBlockHeight() { return 51; },
    async isBlockhashValid() {
      return { context: { slot: 502 }, value: false };
    },
  });
  try {
    const planner = await SourceOnlyMixedV4SettlementGateway.create(
      f.connection, f.program, f.candidate);
    const store = new EngineStore(database, key);
    const receiptRpcs = receiptProviders(f.connection, () => null,
      { head: () => head, blocks });
    const make = (journal: EngineStore) => new SourceOnlyMixedV4SettlementExecutor({
      planner, store: journal, operator, assertLease: () => true, receiptRpcs,
    });
    const executor = make(store);
    const first = await executor.runOnce("7");
    assert.equal(first.kind, "submission_unknown");
    head = 501;
    await assert.rejects(executor.runOnce("7"), /expired or blockhash evidence/);
    const middle = blocks.get(500)!;
    blocks.delete(500);
    await assert.rejects(executor.recoverExpiredAttempt(first.signature!),
      /finalized chain has a gap/);
    blocks.set(500, middle);
    const signed = store.db.prepare(`SELECT signed_transaction FROM
      mixed_v4_settlement_attempts WHERE signature=?`).get(first.signature) as {
        signed_transaction: Uint8Array };
    const included = Transaction.from(Buffer.from(signed.signed_transaction));
    const message = included.compileMessage();
    middle.transactions = [{ transaction: { signatures: [first.signature],
      message: { recentBlockhash: included.recentBlockhash,
        accountKeys: message.accountKeys.map((pubkey, index) => ({ pubkey,
          signer: message.isAccountSigner(index),
          writable: message.isAccountWritable(index) })),
        instructions: included.instructions.map((instruction) => ({
          programId: instruction.programId,
          accounts: instruction.keys.map((key) => key.pubkey),
          data: base58(instruction.data),
        })) } }, meta: { err: null, fee: 5_000,
          preBalances: message.accountKeys.map(() => 10_000),
          postBalances: message.accountKeys.map(() => 10_000) } }];
    await assert.rejects(executor.recoverExpiredAttempt(first.signature!),
      /saved settlement was included/);
    middle.transactions = [];
    const proof = await executor.recoverExpiredAttempt(first.signature!);
    assert.equal(proof.floorSlot, 499);
    assert.equal(proof.terminalSlot, 501);
    const resolved = store.db.prepare(`SELECT status,absence_digest FROM
      mixed_v4_settlement_attempts WHERE signature=?`).get(first.signature) as {
        status: string; absence_digest: string };
    assert.equal(resolved.status, "proven_absent");
    assert.equal(resolved.absence_digest, proof.blockDigest);
    lastValid = 100;
    blockhash = Keypair.generate().publicKey.toBase58();
    const second = await executor.runOnce("7");
    assert.equal(second.kind, "submitted");
    assert.notEqual(second.signature, first.signature);
    assert.equal(sends, 2);
    store.db.prepare(`UPDATE mixed_v4_settlement_absence_blocks
      SET block_json='{}' WHERE signature=? AND sequence=1`).run(first.signature);
    store.db.close();
    const reopened = new EngineStore(database, key);
    try {
      assert.throws(() => make(reopened), /durable block bytes differ/);
    } finally { reopened.db.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("mixed V4 operator journal migrates its old status constraint without inventing a floor", async () => {
  const f = fixture();
  const planner = await SourceOnlyMixedV4SettlementGateway.create(
    f.connection, f.program, f.candidate);
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    store.db.exec(`CREATE TABLE mixed_v4_settlement_attempts (
      signature TEXT PRIMARY KEY, round_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('settle','refund')),
      status TEXT NOT NULL CHECK(status IN
        ('pending','finalized_success','finalized_failure')),
      signed_transaction BLOB NOT NULL, signed_sha256 TEXT NOT NULL,
      last_valid_block_height INTEGER NOT NULL, observed_slot INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );`);
    store.db.prepare(`INSERT INTO mixed_v4_settlement_attempts
      (signature,round_id,action,status,signed_transaction,signed_sha256,
        last_valid_block_height,observed_slot,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run("legacy-finalized", "7", "settle",
      "finalized_success", Buffer.from([0]), "legacy", 100, 500, 1);
    new SourceOnlyMixedV4SettlementExecutor({ planner, store,
      operator: Keypair.generate(), assertLease: () => true,
      receiptRpcs: receiptProviders(f.connection) });
    const schema = store.db.prepare(`SELECT sql FROM sqlite_master WHERE
      name='mixed_v4_settlement_attempts'`).get() as { sql: string };
    assert.match(schema.sql, /'proven_absent'/);
    const columns = store.db.prepare(`PRAGMA table_info(mixed_v4_settlement_attempts)`)
      .all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "finalized_floor_slot"));
    assert.ok(columns.some((column) => column.name === "absence_digest"));
    const retained = store.db.prepare(`SELECT status,finalized_floor_slot,
      absence_digest FROM mixed_v4_settlement_attempts WHERE
      signature='legacy-finalized'`).get() as { status: string;
        finalized_floor_slot: number | null; absence_digest: string | null };
    assert.deepEqual({ ...retained }, { status: "finalized_success",
      finalized_floor_slot: null, absence_digest: null });
  } finally { store.db.close(); }
});

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  type AccountInfo,
} from "@solana/web3.js";
import { PlayRelay, PlayRelayError } from "../src/play-relay.ts";
import { EngineStore } from "../src/store.ts";

const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const blockhash = Keypair.generate().publicKey.toBase58();
const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let encoded = "";
  while (number > 0n) { encoded = alphabet[Number(number % 58n)] + encoded; number /= 58n; }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return "1".repeat(zeroes) + encoded;
}

function disc(namespace: "account" | "global", name: string): Buffer {
  return createHash("sha256").update(`${namespace}:${name}`).digest().subarray(0, 8);
}

function account(owner: PublicKey, data: Buffer, executable = false): AccountInfo<Buffer> {
  return { owner, data, executable, lamports: 1_000_000, rentEpoch: 0 };
}

function writer(name: string, size: number) {
  const buffer = Buffer.alloc(size);
  disc("account", name).copy(buffer, 0);
  let offset = 8;
  return {
    buffer,
    pubkey(value: PublicKey) { value.toBuffer().copy(buffer, offset); offset += 32; },
    u64(value: number) { buffer.writeBigUInt64LE(BigInt(value), offset); offset += 8; },
    u32(value: number) { buffer.writeUInt32LE(value, offset); offset += 4; },
    u16(value: number) { buffer.writeUInt16LE(value, offset); offset += 2; },
    bytes(count: number) { offset += count; },
    u8(value: number) { buffer[offset++] = value; },
  };
}

function fixture() {
  const store = new EngineStore(":memory:", randomBytes(32));
  const sponsor = Keypair.generate();
  const delegate = Keypair.generate();
  const owner = Keypair.generate().publicKey;
  const programId = Keypair.generate().publicKey;
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const roundAddress = PublicKey.findProgramAddressSync([Buffer.from("round"), Buffer.from([7, 0, 0, 0, 0, 0, 0, 0])], programId)[0];
  const playAddress = PublicKey.findProgramAddressSync([Buffer.from("play"), owner.toBuffer()], programId)[0];
  const sessionAddress = PublicKey.findProgramAddressSync([Buffer.from("play_session"), owner.toBuffer()], programId)[0];
  const betAddress = PublicKey.findProgramAddressSync([Buffer.from("play_bet"), roundAddress.toBuffer(), owner.toBuffer()], programId)[0];
  const programDataAddress = Keypair.generate().publicKey;
  const program = Buffer.alloc(36);
  program.writeUInt32LE(2, 0);
  programDataAddress.toBuffer().copy(program, 4);
  const programData = Buffer.alloc(64, 41);
  programData.writeUInt32LE(3, 0);
  const expectedProgramDataSha256 = createHash("sha256").update(programData).digest("hex");

  const vault = writer("Vault", 8 + 32 * 3 + 32 + 8 * 7 + 2 + 4);
  vault.pubkey(owner); vault.pubkey(owner); vault.pubkey(owner); vault.bytes(32);
  vault.u64(8); vault.u64(7); vault.u64(0); vault.u64(0); vault.u64(0); vault.u64(1_000_000_000); vault.u64(0);
  vault.u16(0); vault.u8(1); vault.u8(0); vault.u8(0); vault.u8(255);

  const round = writer("Round", 191);
  round.pubkey(vaultAddress); round.u64(7); round.u64(120); round.u64(240);
  round.bytes(96); round.u32(0); round.u64(0); round.u64(0); round.u64(0);
  round.u8(0); round.u8(0); round.u8(255);

  const play = writer("PlayAccount", 81);
  play.pubkey(owner); play.u64(50_000_000); play.u64(50_000_000); play.u64(1); play.u64(40); play.u64(50_000_000); play.u8(255);

  const session = writer("PlaySession", 106);
  session.pubkey(owner); session.pubkey(delegate.publicKey);
  session.u64(400); session.u64(20_000_000); session.u64(100_000_000); session.u64(0);
  session.u8(1); session.u8(255);

  const chainAccounts = [vault.buffer, round.buffer, play.buffer, session.buffer];
  let sends = 0;
  let rpcBalance = 1_000_000_000;
  let failSend = false;
  let signatureStatus: { err: unknown; confirmationStatus: string } | null = null;
  let blockHeight = 1_000;
  let currentBlockhash = blockhash;
  let lastValidBlockHeight = 2_000;
  const sentBytes: string[] = [];
  let currentSlot = 100;
  let playBetData: Buffer | null = null;
  const connection = {
    getAccountInfo: async (key: PublicKey) => key.equals(programId)
      ? account(loader, program, true) : key.equals(programDataAddress) ? account(loader, programData)
        : key.equals(vaultAddress) ? account(programId, vault.buffer) : null,
    getGenesisHash: async () => "test-genesis",
    getLatestBlockhash: async () => ({ blockhash: currentBlockhash, lastValidBlockHeight }),
    getBlockHeight: async () => blockHeight,
    getMultipleAccountsInfoAndContext: async () => ({
      context: { slot: currentSlot },
      value: [...chainAccounts.map((data) => account(programId, data)), playBetData ? account(programId, playBetData) : null],
    }),
    getMinimumBalanceForRentExemption: async () => 1_000_000,
    getBalance: async () => rpcBalance,
    getSignatureStatus: async () => ({ context: { slot: currentSlot }, value: signatureStatus }),
    sendRawTransaction: async (raw: Buffer, options: { skipPreflight?: boolean }) => {
      sends += 1;
      sentBytes.push(Buffer.from(raw).toString("base64"));
      const signed = Transaction.from(raw);
      assert.equal(signed.verifySignatures(), true);
      const cashout = signed.instructions.some((ix) => ix.data.equals(disc("global", "request_play_cashout")));
      assert.equal(options.skipPreflight, cashout, "cashout bypasses simulation latency after strict relay checks");
      if (failSend) throw new Error("ambiguous RPC timeout");
      return base58(signed.signatures[0].signature!);
    },
  } as unknown as Connection;
  const relay = new PlayRelay({
    store, connection, programId, vaultAddress, sponsor, expectedProgramDataSha256,
    genesisHash: "test-genesis", playerDailyLamports: 1_020_000,
    globalDailyLamports: 5_000_000, sponsorReserveLamports: 100_000_000,
  });
  const instruction = (stake = 10_000_000, maxCashoutBps = 30_000) => new TransactionInstruction({
    programId,
    keys: [
      { pubkey: vaultAddress, isWritable: true, isSigner: false },
      { pubkey: roundAddress, isWritable: true, isSigner: false },
      { pubkey: playAddress, isWritable: true, isSigner: false },
      { pubkey: sessionAddress, isWritable: true, isSigner: false },
      { pubkey: betAddress, isWritable: true, isSigner: false },
      { pubkey: delegate.publicKey, isWritable: false, isSigner: true },
      { pubkey: sponsor.publicKey, isWritable: true, isSigner: true },
      { pubkey: SystemProgram.programId, isWritable: false, isSigner: false },
    ],
    data: Buffer.concat([disc("global", "place_play_bet"), (() => {
      const args = Buffer.alloc(12);
      args.writeBigUInt64LE(BigInt(stake), 0);
      args.writeUInt32LE(maxCashoutBps, 8);
      return args;
    })()]),
  });
  const cashoutInstruction = () => new TransactionInstruction({
    programId,
    keys: [
      { pubkey: roundAddress, isWritable: false, isSigner: false },
      { pubkey: betAddress, isWritable: true, isSigner: false },
      { pubkey: sessionAddress, isWritable: false, isSigner: false },
      { pubkey: delegate.publicKey, isWritable: false, isSigner: true },
      { pubkey: sponsor.publicKey, isWritable: true, isSigner: true },
    ],
    data: disc("global", "request_play_cashout"),
  });
  const body = (ix = instruction(), action: "place" | "cashout" = "place") => {
    const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: currentBlockhash });
    tx.add(ix);
    tx.partialSign(delegate);
    return {
      action, owner: owner.toBase58(), lastValidBlockHeight,
      transactionBase64: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    };
  };
  return {
    store, relay, body, instruction, cashoutInstruction, sponsor, programId, vaultAddress, connection, expectedProgramDataSha256,
    get sends() { return sends; },
    setBalance(value: number) { rpcBalance = value; },
    setSendFailure(value: boolean) { failSend = value; },
    setSignatureStatus(value: { err: unknown; confirmationStatus: string } | null) { signatureStatus = value; },
    setBlockHeight(value: number) { blockHeight = value; },
    rotateBlockhash() { currentBlockhash = Keypair.generate().publicKey.toBase58(); lastValidBlockHeight += 100; },
    get sentBytes() { return sentBytes; },
    setSlot(value: number) { currentSlot = value; },
    setSessionActive(value: boolean) { session.buffer[104] = value ? 1 : 0; },
    setPlayBet() {
      const bet = writer("PlayBet", 186);
      bet.pubkey(roundAddress); bet.pubkey(owner); bet.pubkey(delegate.publicKey); bet.pubkey(sponsor.publicKey);
      bet.u64(10_000_000); bet.u32(30_000); bet.u64(30_000_000); bet.u32(0);
      bet.u64(0); bet.u64(0); bet.u64(0); bet.u8(0); bet.u8(255);
      playBetData = bet.buffer;
    },
  };
}

test("V2 relay remains disabled until exact deployed ProgramData is verified", async () => {
  const f = fixture();
  try {
    assert.equal((await f.relay.capabilities()).enabled, true);
    const wrong = new PlayRelay({
      store: f.store, connection: f.connection, programId: f.programId, vaultAddress: f.vaultAddress,
      sponsor: f.sponsor, genesisHash: "test-genesis", expectedProgramDataSha256: "0".repeat(64),
    });
    const capabilities = await wrong.capabilities();
    assert.equal(capabilities.enabled, false);
    assert.match(capabilities.reason!, /not verified/);
    await assert.rejects(wrong.blockhash(), (error: unknown) => error instanceof PlayRelayError && error.status === 503);
  } finally { f.store.close(); }
});

test("V2 capability stays disabled when the sponsor has no fee reserve", async () => {
  const f = fixture();
  try {
    f.setBalance(1);
    const capabilities = await f.relay.capabilities();
    assert.equal(capabilities.enabled, false);
    assert.match(capabilities.reason!, /sponsor balance/);
    await assert.rejects(f.relay.blockhash(), (error: unknown) => error instanceof PlayRelayError && error.status === 503);
  } finally { f.store.close(); }
});

test("V2 relay checks session and exact accounts, then signs only an authorized play bet", async () => {
  const f = fixture();
  try {
    await f.relay.blockhash();
    const first = await f.relay.submit(f.body());
    assert.equal(first.lastValidBlockHeight, 2_000);
    assert.equal(first.signature.length > 80, true);
    assert.deepEqual(await f.relay.submit(f.body()), first);
    assert.equal(f.sends, 1);
    await assert.rejects(f.relay.submit({ ...f.body(), lastValidBlockHeight: 999_999 }),
      (error: unknown) => error instanceof PlayRelayError && error.status === 409);
    const stored = f.store.db.prepare("SELECT last_valid_block_height FROM play_relay_submissions").get() as { last_valid_block_height: number };
    assert.equal(stored.last_valid_block_height, 2_000);
    assert.equal(f.sends, 1);
    const bad = f.instruction();
    bad.keys[2] = { ...bad.keys[2], pubkey: Keypair.generate().publicKey };
    await assert.rejects(f.relay.submit(f.body(bad)), (error: unknown) => error instanceof PlayRelayError && error.status === 400);
    await assert.rejects(f.relay.submit(f.body(f.instruction(1))),
      (error: unknown) => error instanceof PlayRelayError && error.status === 409);
    await assert.rejects(f.relay.submit(f.body(f.instruction(10_000_000, 1_000_000))),
      (error: unknown) => error instanceof PlayRelayError && error.status === 400);
    assert.equal(f.sends, 1);
  } finally { f.store.close(); }
});

test("V2 relay persists per-player sponsor budget and refuses undersupplied sponsor", async () => {
  const f = fixture();
  try {
    await f.relay.blockhash();
    await f.relay.submit(f.body());
    await assert.rejects(f.relay.submit(f.body(f.instruction(11_000_000))),
      (error: unknown) => error instanceof PlayRelayError && error.status === 429);
    assert.equal(f.sends, 1);
    f.setBalance(100_000_001);
    await assert.rejects(f.relay.submit(f.body(f.instruction(12_000_000))),
      (error: unknown) => error instanceof PlayRelayError && error.status === 503);
    assert.equal(f.sends, 1);
  } finally { f.store.close(); }
});

test("V2 cashout uses the live slot and rejects expired or revoked sessions", async () => {
  const f = fixture();
  try {
    await f.relay.blockhash();
    f.setPlayBet();
    f.setSlot(140);
    const cashout = await f.relay.submit(f.body(f.cashoutInstruction(), "cashout"));
    assert.equal(cashout.lastValidBlockHeight, 2_000);
    assert.equal(cashout.signature.length > 80, true);
    assert.equal(f.sends, 1);
  } finally { f.store.close(); }
  const late = fixture();
  try {
    await late.relay.blockhash();
    late.setPlayBet();
    late.setSlot(239);
    await assert.rejects(late.relay.submit(late.body(late.cashoutInstruction(), "cashout")),
      (error: unknown) => error instanceof PlayRelayError && error.status === 409);
    late.setSlot(140);
    late.setSessionActive(false);
    await assert.rejects(late.relay.submit(late.body(late.cashoutInstruction(), "cashout")),
      (error: unknown) => error instanceof PlayRelayError && error.status === 409);
    assert.equal(late.sends, 0);
  } finally { late.store.close(); }
});

test("ambiguous transport safely rebroadcasts identical signed bytes without another budget row", async () => {
  const f = fixture();
  try {
    await f.relay.blockhash();
    f.setSendFailure(true);
    const request = f.body();
    let signature: string | undefined;
    await assert.rejects(f.relay.submit(request), (error: unknown) => {
      assert.ok(error instanceof PlayRelayError);
      signature = error.signature;
      return error.status === 503 && Boolean(signature);
    });
    const row = f.store.db.prepare("SELECT status,signature FROM play_relay_submissions").get() as { status: string; signature: string };
    assert.equal(row.status, "pending");
    assert.equal(row.signature, signature);
    f.setSendFailure(false);
    // Advance the persisted throttle without waiting in the test.
    f.store.db.exec("UPDATE play_relay_submissions SET last_broadcast_at = 0");
    // A fresh relay instance represents process restart; the issued-blockhash
    // memory cache is gone, so replay must use the durable signed bytes.
    const restarted = new PlayRelay({
      store: f.store, connection: f.connection, programId: f.programId, vaultAddress: f.vaultAddress,
      sponsor: f.sponsor, genesisHash: "test-genesis", expectedProgramDataSha256: f.expectedProgramDataSha256,
      playerDailyLamports: 1_020_000, globalDailyLamports: 5_000_000, sponsorReserveLamports: 100_000_000,
    });
    const retried = await restarted.submit(request);
    assert.equal(retried.signature, signature);
    assert.equal(f.sends, 2);
    assert.equal(f.sentBytes[0], f.sentBytes[1]);
    const rows = f.store.db.prepare("SELECT COUNT(*) AS count, SUM(reserved_lamports) AS cost FROM play_relay_submissions").get() as { count: number; cost: number };
    assert.equal(rows.count, 1);
    assert.equal(rows.cost, 1_010_000);
    await assert.rejects(restarted.submit({ ...request, lastValidBlockHeight: 2_001 }),
      (error: unknown) => error instanceof PlayRelayError && error.status === 409);
    f.store.db.exec("UPDATE play_relay_submissions SET request_sha256 = '0'");
    await assert.rejects(restarted.submit(request), (error: unknown) =>
      error instanceof PlayRelayError && error.status === 400);
    assert.equal(f.sends, 2);
  } finally { f.store.close(); }
});

test("known failure releases the client for a fresh signed retry; expiry and ineligibility prevent replay", async () => {
  const f = fixture();
  try {
    await f.relay.blockhash();
    f.setPlayBet();
    f.setSlot(140);
    const request = f.body(f.cashoutInstruction(), "cashout");
    await f.relay.submit(request);
    f.setSignatureStatus({ err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed" });
    await assert.rejects(f.relay.submit(request), (error: unknown) =>
      error instanceof PlayRelayError && error.status === 409 && Boolean(error.signature));
    assert.equal((f.store.db.prepare("SELECT status FROM play_relay_submissions").get() as { status: string }).status, "failed");
    f.setSignatureStatus(null);
    // A new blockhash/message permits a fresh attempt while the round is open.
    f.rotateBlockhash();
    await f.relay.blockhash();
    const fresh = await f.relay.submit(f.body(f.cashoutInstruction(), "cashout"));
    assert.equal(fresh.lastValidBlockHeight, 2_100);
    assert.equal(f.sends, 2);
    assert.notEqual(f.sentBytes[0], f.sentBytes[1]);
  } finally { f.store.close(); }
  const expired = fixture();
  try {
    await expired.relay.blockhash();
    expired.setPlayBet();
    expired.setSlot(140);
    const request = expired.body(expired.cashoutInstruction(), "cashout");
    expired.setSendFailure(true);
    await assert.rejects(expired.relay.submit(request));
    expired.setBlockHeight(2_001);
    await assert.rejects(expired.relay.submit(request), (error: unknown) =>
      error instanceof PlayRelayError && error.status === 503 && Boolean(error.signature));
    assert.equal(expired.sends, 1);
    expired.setBlockHeight(1_000);
    expired.setSlot(239);
    await assert.rejects(expired.relay.submit(request), (error: unknown) =>
      error instanceof PlayRelayError && error.status === 503 && Boolean(error.signature));
    assert.equal(expired.sends, 1);
  } finally { expired.store.close(); }
});

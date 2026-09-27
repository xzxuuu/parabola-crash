import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  Connection, Keypair, PublicKey, Transaction, type AccountInfo,
} from "@solana/web3.js";
import { PlayRentKeeper } from "../src/play-rent-keeper.ts";
import { EngineStore } from "../src/store.ts";

function disc(name: string): Buffer {
  return createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
}

function writer(name: string, size: number) {
  const buffer = Buffer.alloc(size);
  disc(name).copy(buffer);
  let at = 8;
  return {
    buffer,
    pubkey(key: PublicKey) { key.toBuffer().copy(buffer, at); at += 32; },
    u64(value: number) { buffer.writeBigUInt64LE(BigInt(value), at); at += 8; },
    u32(value: number) { buffer.writeUInt32LE(value, at); at += 4; },
    u16(value: number) { buffer.writeUInt16LE(value, at); at += 2; },
    u8(value: number) { buffer[at++] = value; },
    bytes(count: number) { at += count; },
  };
}

function account(owner: PublicKey, data: Buffer, lamports = 2_000_000): AccountInfo<Buffer> {
  return { owner, data, lamports, executable: false, rentEpoch: 0 };
}

function fixture() {
  const store = new EngineStore(":memory:", randomBytes(32));
  const programId = Keypair.generate().publicKey;
  const sponsor = Keypair.generate();
  const player = Keypair.generate().publicKey;
  const delegate = Keypair.generate().publicKey;
  const vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const id = Buffer.alloc(8); id.writeBigUInt64LE(7n);
  const [roundAddress, roundBump] = PublicKey.findProgramAddressSync([Buffer.from("round"), id], programId);
  const [betAddress, betBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("play_bet"), roundAddress.toBuffer(), player.toBuffer()], programId,
  );
  const vault = writer("Vault", 198);
  vault.pubkey(player); vault.pubkey(player); vault.pubkey(player); vault.bytes(32);
  vault.u64(8); vault.u64(7); vault.u64(0); vault.u64(0); vault.u64(0);
  vault.u64(0); vault.u64(0); vault.u16(0); vault.u8(1); vault.u8(0); vault.u8(0); vault.u8(255);
  const round = writer("Round", 191);
  round.pubkey(vaultAddress); round.u64(7); round.u64(100); round.u64(200);
  round.bytes(96); round.u32(30_000); round.u64(0); round.u64(0); round.u64(0);
  round.u8(1); round.u8(1); round.u8(roundBump);
  const bet = writer("PlayBet", 186);
  bet.pubkey(roundAddress); bet.pubkey(player); bet.pubkey(delegate); bet.pubkey(sponsor.publicKey);
  bet.u64(10_000_000); bet.u32(20_000); bet.u64(20_000_000); bet.u32(0);
  bet.u64(0); bet.u64(0); bet.u64(100); bet.u8(1); bet.u8(betBump);

  let slot = 216_101;
  let blockHeight = 100;
  let blockhash = Keypair.generate().publicKey.toBase58();
  let live = true;
  let sendError = false;
  let sends = 0;
  let scanCount = 0;
  let batchCount = 0;
  let lease = true;
  let programChecks = 0;
  let status: { err: unknown; confirmationStatus: string } | null = null;
  let scannedOwner = programId;
  let candidateCount = 1;
  const connection = {
    getAccountInfoAndContext: async (key: PublicKey) => ({
      context: { slot },
      value: key.equals(vaultAddress) ? account(programId, vault.buffer)
        : key.equals(roundAddress) ? account(programId, round.buffer)
          : key.equals(betAddress) && live ? account(programId, bet.buffer) : null,
    }),
    getProgramAccounts: async (_program: PublicKey, config: { filters: unknown[]; dataSlice: unknown }) => {
      scanCount++;
      assert.equal(config.filters.length, 4);
      assert.deepEqual(config.dataSlice, { offset: 0, length: 0 });
      return live ? Array.from({ length: candidateCount }, () =>
        ({ pubkey: betAddress, account: account(scannedOwner, Buffer.alloc(0)) })) : [];
    },
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      batchCount++;
      assert.deepEqual(keys.map((key) => key.toBase58()), [betAddress.toBase58()]);
      return { context: { slot }, value: [live ? account(programId, bet.buffer) : null] };
    },
    getGenesisHash: async () => "fixture-genesis",
    getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 200 }),
    getFeeForMessage: async () => ({ context: { slot }, value: 5_000 }),
    getBalance: async () => 100_000_000,
    getSignatureStatuses: async () => ({ context: { slot }, value: [status] }),
    getBlockHeight: async () => blockHeight,
    sendRawTransaction: async (raw: Buffer, options: { skipPreflight: boolean }) => {
      sends++;
      assert.equal(options.skipPreflight, false);
      const tx = Transaction.from(raw);
      assert.equal(tx.verifySignatures(), true);
      assert.equal(tx.feePayer?.toBase58(), sponsor.publicKey.toBase58());
      assert.equal(tx.instructions.length, 1);
      assert.equal(tx.instructions[0].programId.toBase58(), programId.toBase58());
      assert.deepEqual(tx.instructions[0].keys.map((key) => key.pubkey.toBase58()),
        [betAddress.toBase58(), sponsor.publicKey.toBase58()]);
      assert.deepEqual(tx.instructions[0].data,
        createHash("sha256").update("global:close_play_bet").digest().subarray(0, 8));
      if (sendError) throw new Error("RPC timeout");
      const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
      let n = BigInt(`0x${tx.signature!.toString("hex")}`);
      let encoded = "";
      while (n > 0n) { encoded = alphabet[Number(n % 58n)] + encoded; n /= 58n; }
      let zeroes = 0;
      while (zeroes < tx.signature!.length && tx.signature![zeroes] === 0) zeroes++;
      return "1".repeat(zeroes) + encoded;
    },
  } as unknown as Connection;
  const keeper = new PlayRentKeeper({
    connection, store, programId, vaultAddress, sponsor, genesisHash: "fixture-genesis",
    assertLease: () => lease,
    assertProgram: async () => { programChecks++; },
  });
  return {
    store, keeper, bet, sponsor, programId, vaultAddress,
    get sends() { return sends; }, get scanCount() { return scanCount; },
    get batchCount() { return batchCount; }, get programChecks() { return programChecks; },
    setSlot(value: number) { slot = value; },
    setLive(value: boolean) { live = value; },
    setSendError(value: boolean) { sendError = value; },
    setBlockHeight(value: number) { blockHeight = value; },
    rotateBlockhash() { blockhash = Keypair.generate().publicKey.toBase58(); },
    setLease(value: boolean) { lease = value; },
    setScannedOwner(value: PublicKey) { scannedOwner = value; },
    setCandidateCount(value: number) { candidateCount = value; },
    setStatus(value: { err: unknown; confirmationStatus: string } | null) { status = value; },
  };
}

test("mature settled PlayBet closes to its recorded sponsor and waits for finalized absence", async () => {
  const f = fixture();
  try {
    const result = await f.keeper.runOnce();
    assert.equal(result.kind, "submitted");
    assert.equal(f.sends, 1);
    assert.equal(f.scanCount, 1);
    assert.equal(f.batchCount, 1);
    assert.equal(f.programChecks, 1);
    assert.equal((await f.keeper.runOnce()).kind, "pending");
    assert.equal(f.sends, 1, "a pending signature prevents a second fee payment");
    f.setLive(false);
    f.setSlot(216_100);
    await assert.rejects(f.keeper.runOnce(), /regressed behind the pre-send account snapshot/);
    f.setSlot(216_102);
    const recovered = await f.keeper.runOnce();
    assert.deepEqual(recovered, { kind: "recovered", round: "7",
      bet: result.kind === "submitted" ? result.bet : "", rentLamports: "2000000" });
    assert.equal(f.sends, 1);
  } finally { f.store.close(); }
});

test("retention window and operator lease gate all close sends", async () => {
  const f = fixture();
  try {
    f.setSlot(216_099);
    assert.equal((await f.keeper.runOnce()).kind, "scanned");
    assert.equal(f.sends, 0);
    f.setLease(false);
    await assert.rejects(f.keeper.runOnce(), /lease is not held/);
    assert.equal(f.sends, 0);
  } finally { f.store.close(); }
});

test("RPC candidate owner and immutable sponsor mismatches fail closed", async () => {
  const f = fixture();
  try {
    f.setScannedOwner(Keypair.generate().publicKey);
    await assert.rejects(f.keeper.runOnce(), /invalid PlayBet scan candidate/);
    f.setScannedOwner(f.programId);
    Keypair.generate().publicKey.toBuffer().copy(f.bet.buffer, 104);
    await assert.rejects(f.keeper.runOnce(), /canonical account checks/);
    assert.equal(f.sends, 0);
  } finally { f.store.close(); }
});

test("ambiguous RPC send remains journaled until finalized blockhash expiry", async () => {
  const f = fixture();
  try {
    f.setSendError(true);
    await assert.rejects(f.keeper.runOnce(), /journal retained/);
    assert.equal(f.sends, 1);
    assert.equal((await f.keeper.runOnce()).kind, "pending");
    assert.equal(f.sends, 1);
    f.setBlockHeight(201);
    assert.equal((await f.keeper.runOnce()).kind, "expired");
    f.setSendError(false);
    f.rotateBlockhash();
    assert.equal((await f.keeper.runOnce()).kind, "submitted");
    assert.equal(f.sends, 2);
  } finally { f.store.close(); }
});

test("sweep journal cannot be reused with another sponsor", () => {
  const f = fixture();
  try {
    assert.throws(() => new PlayRentKeeper({
      connection: {} as Connection, store: f.store, programId: f.programId,
      vaultAddress: f.vaultAddress, genesisHash: "fixture-genesis", sponsor: Keypair.generate(),
      assertLease: () => true, assertProgram: async () => {},
    }), /different program, cluster, or sponsor/);
  } finally { f.store.close(); }
});

test("a provider response above the on-chain round cap is rejected before account reads", async () => {
  const f = fixture();
  try {
    f.setCandidateCount(4_097);
    await assert.rejects(f.keeper.runOnce(), /exceeds admission cap/);
    assert.equal(f.batchCount, 0);
    assert.equal(f.sends, 0);
  } finally { f.store.close(); }
});

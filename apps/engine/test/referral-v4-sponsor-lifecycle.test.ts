import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, type AccountInfo } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { V4SponsorLedger } from "../src/referral-v4-sponsor-ledger.ts";
import { prepareV4SponsorPlacementV1, persistSignedV4SponsorPlacementV1,
  reconcileV4SponsorPlacementV1, reviewExactV4SponsorRetryV1,
  sponsorSignableV4TransactionV1, type V4SponsorLifecycleRpc }
  from "../src/referral-v4-sponsor-lifecycle.ts";
import { sendPersistedV4SponsorPlacementV1 }
  from "../src/referral-v4-sponsor-sender.ts";
import { signPreparedV4PlacementWithLocalKey }
  from "../src/referral-v4-sponsor-local-signer.ts";
import { V4SponsorWorkerLock }
  from "../src/referral-v4-sponsor-worker-lock.ts";
import { V4SponsorSerialWorker }
  from "../src/referral-v4-sponsor-serial-worker.ts";
import { base58, proveV4SponsorPlacementAbsent }
  from "../src/referral-v4-sponsor-absence.ts";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const program = new PublicKey(DEVNET_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const referrer = Keypair.generate().publicKey;
const campaignHash = createHash("sha256").update("lifecycle campaign").digest();
const policyHash = createHash("sha256").update("lifecycle policy").digest();
const seedHash = createHash("sha256").update("lifecycle seed").digest();
const blockhash = Keypair.generate().publicKey.toBase58();
const floorBlockhash = Keypair.generate().publicKey.toBase58();
const parentBlockhash = Keypair.generate().publicKey.toBase58();
const roundId = 8n;
const stake = 10_000_000n;
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const pda = (seed: string, ...parts: Uint8Array[]) => PublicKey.findProgramAddressSync(
  [Buffer.from(seed), ...parts], program);
const vault = pda("vault")[0];
const round = pda("round", u64(roundId))[0];
const escrow = pda("referral_escrow_v4", campaignHash)[0];
const epoch = pda("referral_epoch_v4", escrow.toBuffer(), u64(0n))[0];
const volume = pda("referral_owner_epoch_v4", escrow.toBuffer(), u64(0n), owner.toBuffer())[0];
const bet = pda("play_bet_v4", round.toBuffer(), owner.toBuffer())[0];
const programData = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
const disc = createHash("sha256").update("global:place_referral_play_bet_v4").digest().subarray(0, 8);
const metas = [
  ["vault", true, false, vault], ["round", true, false, round],
  ["play", true, false, pda("play", owner.toBuffer())[0]],
  ["session", true, false, pda("play_session", owner.toBuffer())[0]],
  ["router", false, false, pda("referral_router_v4", vault.toBuffer())[0]],
  ["escrow", true, false, escrow], ["epoch", true, false, epoch],
  ["binding", false, false, pda("referral_binding", owner.toBuffer())[0]],
  ["referrer", false, false, referrer], ["owner_volume", true, false, volume],
  ["play_bet_v4", true, false, bet], ["delegate", false, true, delegate.publicKey],
  ["sponsor", true, true, sponsor.publicKey],
  ["system_program", false, false, SystemProgram.programId],
] as const;
const idl = Buffer.from(JSON.stringify({ address: program.toBase58(),
  metadata: { name: "crash_bankroll" }, instructions: [
    { name: "place_referral_play_bet_v4", discriminator: [...disc],
      accounts: metas.map(([name, writable, signer]) => ({ name, writable, signer,
        ...(name === "system_program" ? { address: SystemProgram.programId.toBase58() } : {}),
      })), args: [{ name: "stake", type: "u64" },
        { name: "max_cashout_bps", type: "u32" }],
    },
  ],
}));
type Account = AccountInfo<Buffer> | null;
function account(data: Buffer, ownerKey = program, lamports = 2_000_000): AccountInfo<Buffer> {
  return { data, owner: ownerKey, lamports, executable: false, rentEpoch: 0 };
}
function source(name: string, size: number, bump: number, lamports?: number): AccountInfo<Buffer> {
  const data = Buffer.alloc(size);
  createHash("sha256").update(`account:${name}`).digest().subarray(0, 8).copy(data);
  data[size - 1] = bump;
  return account(data, program, lamports);
}
const write64 = (data: Buffer, offset: number, value: bigint) => data.writeBigUInt64LE(value, offset);
const writeKey = (data: Buffer, offset: number, value: PublicKey) => value.toBuffer().copy(data, offset);
function fixture() {
  const programDataBytes = Buffer.alloc(46);
  programDataBytes.writeUInt32LE(3, 0); write64(programDataBytes, 4, 10n);
  const executable = Buffer.alloc(36);
  executable.writeUInt32LE(2, 0); programData.toBuffer().copy(executable, 4);
  const vaultAccount = source("Vault", 198, pda("vault")[1], 10_000_000_000);
  writeKey(vaultAccount.data, 8, Keypair.generate().publicKey);
  writeKey(vaultAccount.data, 72, Keypair.generate().publicKey);
  write64(vaultAccount.data, 144, roundId); write64(vaultAccount.data, 176, 5_000_000_000n);
  vaultAccount.data[194] = 1;
  const roundAccount = source("Round", 191, pda("round", u64(roundId))[1]);
  writeKey(roundAccount.data, 8, vault); write64(roundAccount.data, 40, roundId);
  write64(roundAccount.data, 48, 130n); write64(roundAccount.data, 56, 250n);
  seedHash.copy(roundAccount.data, 64);
  const play = source("PlayAccount", 81, pda("play", owner.toBuffer())[1]);
  writeKey(play.data, 8, owner); write64(play.data, 40, 1_000_000_000n);
  const session = source("PlaySession", 106, pda("play_session", owner.toBuffer())[1]);
  writeKey(session.data, 8, owner); writeKey(session.data, 40, delegate.publicKey);
  write64(session.data, 72, 300n); write64(session.data, 80, 1_000_000_000n);
  write64(session.data, 88, 1_000_000_000n); session.data[104] = 1;
  const router = source("ReferralRouterV4", 73, pda("referral_router_v4", vault.toBuffer())[1]);
  writeKey(router.data, 8, vault); writeKey(router.data, 40, escrow);
  const escrowAccount = source("ReferralEscrowV4", 318,
    pda("referral_escrow_v4", campaignHash)[1], 104_000_000);
  writeKey(escrowAccount.data, 8, vault);
  vaultAccount.data.subarray(8, 40).copy(escrowAccount.data, 40);
  vaultAccount.data.subarray(72, 104).copy(escrowAccount.data, 72);
  campaignHash.copy(escrowAccount.data, 104); policyHash.copy(escrowAccount.data, 136);
  write64(escrowAccount.data, 168, 80n); write64(escrowAccount.data, 176, 100n);
  escrowAccount.data.writeUInt16LE(100, 184); write64(escrowAccount.data, 188, 10_000_000n);
  write64(escrowAccount.data, 196, 100_000_000n); write64(escrowAccount.data, 220, 5n);
  write64(escrowAccount.data, 228, 100_000_000n); write64(escrowAccount.data, 236, 100_000_000n);
  write64(escrowAccount.data, 300, 80n); escrowAccount.data[316] = 1;
  const epochAccount = source("ReferralEpochV4", 204,
    pda("referral_epoch_v4", escrow.toBuffer(), u64(0n))[1]);
  writeKey(epochAccount.data, 8, escrow); write64(epochAccount.data, 48, 179n);
  const binding = source("ReferralBinding", 81, pda("referral_binding", owner.toBuffer())[1]);
  writeKey(binding.data, 8, owner); writeKey(binding.data, 40, referrer);
  write64(binding.data, 72, 90n);
  const keys = [program, programData, vault, round,
    pda("play", owner.toBuffer())[0], pda("play_session", owner.toBuffer())[0],
    pda("referral_router_v4", vault.toBuffer())[0], escrow, epoch,
    pda("referral_binding", owner.toBuffer())[0], referrer, volume, bet,
    sponsor.publicKey];
  const accounts: Account[] = [
    { ...account(executable, loader), executable: true }, account(programDataBytes, loader),
    vaultAccount, roundAccount, play, session, router, escrowAccount, epochAccount,
    binding, account(Buffer.alloc(0), SystemProgram.programId, 1_000_000), null,
    null, account(Buffer.alloc(0), SystemProgram.programId, 50_000_000),
  ];
  const data = Buffer.alloc(20);
  disc.copy(data); write64(data, 8, stake); data.writeUInt32LE(20_000, 16);
  const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: blockhash });
  tx.add(new TransactionInstruction({ programId: program, data,
    keys: metas.map(([, isWritable, isSigner, pubkey]) => ({ pubkey, isWritable, isSigner })) }));
  tx.partialSign(delegate);
  const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const pins = { genesisHash: DEVNET_GENESIS_HASH, programId: program,
    programDataSha256: hash(programDataBytes), idlSha256: hash(idl), idlBytes: idl };
  const expected = { sponsor: sponsor.publicKey, owner, referrer,
    delegate: delegate.publicKey, roundId, epochIndex: 0n,
    campaignIdHash: campaignHash, stake, maxCashoutBps: 20_000 };
  const review = { policyHash, roundStartSlot: 130n,
    roundEndSlot: 250n, seedCommitment: seedHash };
  return { keys, accounts, raw, pins, expected, review };
}
type Fixture = ReturnType<typeof fixture>;
function ledger(f: Fixture, path = ":memory:") {
  return new V4SponsorLedger(path, { genesisHash: DEVNET_GENESIS_HASH,
    programId: program.toBase58(), programDataSha256: f.pins.programDataSha256,
    sponsor: sponsor.publicKey.toBase58() }, {
    rollingDayPermanentLamports: 50_000_000n,
    outstandingPlayBetRentLamports: 50_000_000n,
    minimumWalletReserveLamports: 1_000_000n,
    uniqueOwnersPerEpoch: 5, uniqueOwnersPerReferrerEpoch: 5,
    ownerActionsPerWindow: 5, referrerActionsPerWindow: 5,
    globalActionsPerWindow: 5, actionWindowMs: 60_000,
    campaigns: { [escrow.toBase58()]: { permanentLamports: 50_000_000n } },
  });
}
let provider = 0;
function rpc(f: Fixture, settings: { endpoint?: string; slot?: number; height?: number;
  balance?: number; blockValid?: boolean; receipt?: unknown;
  floorHash?: string; floorHeight?: number | null } = {}): V4SponsorLifecycleRpc {
  const endpoint = settings.endpoint ?? `https://lifecycle-${++provider}.example/rpc`;
  return {
    rpcEndpoint: endpoint,
    getGenesisHash: async () => DEVNET_GENESIS_HASH,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      if (keys.length === 2) return { context: { slot: 90 }, value: f.accounts.slice(0, 2) };
      assert.deepEqual(keys.map((key) => key.toBase58()), f.keys.map((key) => key.toBase58()));
      const accounts = f.accounts.slice();
      if (settings.balance !== undefined) accounts[13] =
        { ...accounts[13]!, lamports: settings.balance };
      return { context: { slot: settings.slot ?? 100 }, value: accounts };
    },
    getMinimumBalanceForRentExemption: async (size: number) =>
      ({ 0: 890_880, 198: 2_000_000, 202: 2_500_000,
        298: 3_000_000, 318: 4_000_000 } as Record<number, number>)[size]!,
    getLatestBlockhashAndContext: async () => ({ context: { slot: settings.slot ?? 100 },
      value: { blockhash, lastValidBlockHeight: 200 } }),
    isBlockhashValid: async () => ({ context: { slot: settings.slot ?? 100 },
      value: settings.blockValid ?? true }),
    getFeeForMessage: async () => ({ context: { slot: settings.slot ?? 100 }, value: 10_000 }),
    getSlot: async (commitment: string) => commitment === "finalized" ? 91 : settings.slot ?? 100,
    getBlockHeight: async () => settings.height ?? 100,
    getBlocks: async (start: number, end: number) => [88, 90]
      .filter((value) => value >= start && value <= end),
    getBlock: async () => ({ blockhash: settings.floorHash ?? floorBlockhash,
      previousBlockhash: parentBlockhash, parentSlot: 88,
      blockHeight: settings.floorHeight === undefined ? 89 : settings.floorHeight }),
    getTransaction: async () => settings.receipt ?? null,
    getSignatureStatuses: async () => ({ context: { slot: 100 }, value: [null] }),
    getAccountInfoAndContext: async (address: PublicKey) => ({ context: { slot: 100 },
      value: address.equals(program) ? f.accounts[0] :
        address.equals(programData) ? f.accounts[1] : null }),
  } as unknown as V4SponsorLifecycleRpc;
}
function sign(raw: Buffer): Buffer {
  const tx = Transaction.from(raw);
  tx.partialSign(sponsor);
  return tx.serialize();
}

test("V1 lifecycle reserves one exact quote, persists post-sign re-quote, and returns saved bytes for retry", async () => {
  const f = fixture();
  const a = rpc(f), b = rpc(f);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    assert.equal(handle.version, 1);
    assert.throws(() => sponsorSignableV4TransactionV1({ ...handle }), /unavailable/);
    assert.equal(journal.snapshot(1_000_000).pendingIntentCount, 1);
    await assert.rejects(prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_001), /already have/);
    const signable = sponsorSignableV4TransactionV1(handle);
    signable[0] ^= 1;
    assert.deepEqual(sponsorSignableV4TransactionV1(handle), f.raw);
    const signed = sign(f.raw);
    const persisted = await persistSignedV4SponsorPlacementV1(handle, signed, 1_000_001);
    assert.equal(persisted.version, 1);
    assert.equal(persisted.messageSha256, handle.messageSha256);
    assert.throws(() => sponsorSignableV4TransactionV1(handle), /unavailable/);
    await assert.rejects(persistSignedV4SponsorPlacementV1(handle, signed, 1_000_002), /unavailable/);
    const retry = await reviewExactV4SponsorRetryV1(journal,
      handle.intentKey, [a, b], 1_000_002);
    assert.equal(retry.kind, "exact_retry");
    if (retry.kind === "exact_retry") {
      assert.deepEqual(retry.signedTransaction, signed);
      retry.signedTransaction[0] ^= 1;
      assert.deepEqual((await reviewExactV4SponsorRetryV1(journal,
        handle.intentKey, [a, b], 1_000_003) as { signedTransaction: Buffer }).signedTransaction, signed);
    }
  } finally { journal.close(); }
});

test("local Devnet signer needs the held worker lock and prepared placement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-local-signer-"));
  const journalPath = join(dir, "sponsor.sqlite");
  const keyPath = join(dir, "sponsor.json");
  const f = fixture();
  const journal = ledger(f, journalPath);
  let worker: V4SponsorWorkerLock | null = null;
  try {
    writeFileSync(keyPath, JSON.stringify([...sponsor.secretKey]),
      { flag: "wx", mode: 0o600 });
    worker = V4SponsorWorkerLock.acquire(journalPath);
    const a = rpc(f), b = rpc(f);
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    worker.close();
    assert.throws(() => signPreparedV4PlacementWithLocalKey(journal, worker!,
      handle, keyPath), /does not own/);
    worker = V4SponsorWorkerLock.acquire(journalPath);
    chmodSync(keyPath, 0o644);
    await worker.runExclusive(journalPath, () => {
      assert.throws(() => signPreparedV4PlacementWithLocalKey(journal, worker!,
        handle, keyPath), /owner-only regular file/);
    });
    chmodSync(keyPath, 0o600);
    const wrongKeyPath = join(dir, "wrong.json");
    writeFileSync(wrongKeyPath,
      JSON.stringify([...Keypair.generate().secretKey]),
      { flag: "wx", mode: 0o600 });
    await worker.runExclusive(journalPath, () => {
      assert.throws(() => signPreparedV4PlacementWithLocalKey(journal, worker!,
        handle, wrongKeyPath), /differs from journal sponsor/);
    });
    assert.equal(journal.haltReason(), null);
    assert.throws(() => signPreparedV4PlacementWithLocalKey(journal, worker!,
      handle, keyPath), /active exclusive operation/);
    const bytes = await worker.runExclusive(journalPath, () =>
      signPreparedV4PlacementWithLocalKey(journal, worker!, handle, keyPath));
    const tx = Transaction.from(bytes);
    assert.ok(tx.verifySignatures());
    assert.deepEqual(tx.serializeMessage(), Transaction.from(f.raw).serializeMessage());
    const persisted = await persistSignedV4SponsorPlacementV1(handle, bytes, 1_000_001);
    assert.equal(persisted.signatureHex, tx.signature?.toString("hex"));
    worker.close();
    assert.throws(() => worker!.assertHeld(journalPath), /does not own/);
  } finally {
    worker?.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serial worker persists before broadcast and queues exact retry until send finishes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-serial-place-"));
  const journalPath = join(dir, "sponsor.sqlite");
  const keyPath = join(dir, "sponsor.json");
  const f = fixture();
  const journal = ledger(f, journalPath);
  let lock: V4SponsorWorkerLock | null = null;
  try {
    writeFileSync(keyPath, JSON.stringify([...sponsor.secretKey]),
      { flag: "wx", mode: 0o600 });
    lock = V4SponsorWorkerLock.acquire(journalPath);
    const a = rpc(f), b = rpc(f);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    let sends = 0;
    let signed: Buffer | null = null;
    const transport = { async sendRawTransaction(bytes: Uint8Array) {
      sends++;
      const copy = Buffer.from(bytes);
      const row = journal.db.prepare(`SELECT status,signed_transaction
        FROM v4_sponsor_intents`).get() as {
          status: string; signed_transaction: Buffer;
        };
      assert.equal(row.status, "signed");
      assert.deepEqual(Buffer.from(row.signed_transaction), copy);
      if (signed) assert.deepEqual(copy, signed);
      else signed = copy;
      if (sends === 1) { firstStarted(); await firstGate; }
      return base58(Transaction.from(copy).signature!);
    } };
    const serial = new V4SponsorSerialWorker(journal, lock, keyPath,
      [a, b],
      [a, b] as unknown as ConstructorParameters<typeof V4SponsorSerialWorker>[4],
      [a, b] as unknown as ConstructorParameters<typeof V4SponsorSerialWorker>[5],
      transport);
    const placing = serial.place(f.raw, f.pins, f.expected, f.review);
    await Promise.race([started, placing.then((result) => {
      throw Error(`placement finished before first broadcast: ${result.kind}`);
    })]);
    assert.throws(() => lock!.close(), /active or queued/);
    const key = (journal.db.prepare("SELECT intent_key FROM v4_sponsor_intents")
      .get() as { intent_key: string }).intent_key;
    const retrying = serial.retryPlacement(key);
    assert.equal(sends, 1);
    releaseFirst();
    const [placed, retried] = await Promise.all([placing, retrying]);
    assert.equal(placed.kind, "submitted");
    assert.deepEqual(retried, placed);
    assert.equal(sends, 2);
    assert.equal(journal.snapshot().pendingIntentCount, 1);
  } finally {
    lock?.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serial retry never broadcasts after worker lock file is replaced during review", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-serial-lock-loss-"));
  const journalPath = join(dir, "sponsor.sqlite");
  const f = fixture();
  const journal = ledger(f, journalPath);
  let lock: V4SponsorWorkerLock | null = null;
  try {
    lock = V4SponsorWorkerLock.acquire(journalPath);
    const a = rpc(f), b = rpc(f);
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], Date.now());
    await persistSignedV4SponsorPlacementV1(handle, sign(f.raw), Date.now());
    let bypassSends = 0;
    const bypassTransport = { async sendRawTransaction() {
      bypassSends++;
      throw Error("bypass transport must not be called");
    } };
    await assert.rejects(sendPersistedV4SponsorPlacementV1(journal,
      handle.intentKey, [a, b], bypassTransport), /requires the serial worker/);
    await assert.rejects(sendPersistedV4SponsorPlacementV1(journal,
      handle.intentKey, [a, b], bypassTransport, Date.now(), lock),
    /active exclusive operation/);
    await assert.rejects(proveV4SponsorPlacementAbsent(journal,
      handle.intentKey,
      a as unknown as Parameters<typeof proveV4SponsorPlacementAbsent>[2],
      b as unknown as Parameters<typeof proveV4SponsorPlacementAbsent>[3]),
    /requires the serial worker/);
    assert.equal(bypassSends, 0);
    assert.equal(journal.haltReason(), null);
    let replaced = false;
    const changing = { ...a,
      getAccountInfoAndContext: async (address: PublicKey, config: unknown) => {
        const value = await (a.getAccountInfoAndContext as
          (key: PublicKey, options: unknown) => Promise<unknown>)(address, config);
        if (!replaced && typeof config === "object" && config !== null &&
            "commitment" in config && config.commitment === "processed") {
          unlinkSync(lock!.lockPath);
          replaced = true;
        }
        return value;
      },
    } as unknown as V4SponsorLifecycleRpc;
    let sends = 0;
    const serial = new V4SponsorSerialWorker(journal, lock,
      join(dir, "unused-key.json"), [changing, b],
      [a, b] as unknown as ConstructorParameters<typeof V4SponsorSerialWorker>[4],
      [a, b] as unknown as ConstructorParameters<typeof V4SponsorSerialWorker>[5],
      { async sendRawTransaction() { sends++; throw Error("must not broadcast"); } });
    await assert.rejects(serial.retryPlacement(handle.intentKey),
      /worker ownership lost before broadcast/);
    assert.equal(replaced, true);
    assert.equal(sends, 0);
    assert.match(journal.haltReason()!, /worker ownership lost/);
    assert.equal(journal.snapshot().pendingIntentCount, 1);
  } finally {
    lock?.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("placement and close absence scans block saved-byte retry without replacing their halt", async () => {
  const f = fixture();
  const a = rpc(f), b = rpc(f);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    await persistSignedV4SponsorPlacementV1(handle, sign(f.raw), 1_000_001);
    for (const reason of [
      "V4 sponsor absence proof in progress; pending intent remains held",
      "V4 sponsor close absence proof in progress; pending close held",
    ]) {
      journal.halt(reason);
      await assert.rejects(reviewExactV4SponsorRetryV1(journal,
        handle.intentKey, [a, b], 1_000_002), /paused during sponsor absence proof/);
      assert.throws(() => journal.exactRetry(handle.intentKey,
        Transaction.from(f.raw).serializeMessage(),
        { nowMs: 1_000_002, observedBlockHeight: 100n }), /paused during absence proof/);
      assert.equal(journal.haltReason(), reason);
      assert.equal(journal.snapshot().pendingIntentCount, 1);
    }
  } finally { journal.close(); }
});

test("externally signed bytes with a changed blockhash halt the original reservation", async () => {
  const f = fixture();
  const a = rpc(f), b = rpc(f);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    const changed = Transaction.from(f.raw);
    changed.recentBlockhash = Keypair.generate().publicKey.toBase58();
    changed.sign(delegate, sponsor);
    await assert.rejects(persistSignedV4SponsorPlacementV1(handle,
      changed.serialize(), 1_000_001), /journal halted/);
    assert.equal(journal.db.prepare("SELECT status FROM v4_sponsor_intents")
      .get()?.status, "reserved_unsigned");
  } finally { journal.close(); }
});

test("post-sign cutoff or reserve drift halts before signed-byte persistence", async () => {
  for (const change of ["cutoff", "balance"] as const) {
    const f = fixture();
    let late = false;
    const a = rpc(f), b = rpc(f);
    const dynamic = (base: V4SponsorLifecycleRpc): V4SponsorLifecycleRpc => ({
      ...base,
      getSlot: async (commitment) => commitment === "finalized" ? 91 :
        late && change === "cutoff" ? 128 : 100,
      getMultipleAccountsInfoAndContext: async (keys, commitment) => {
        const result = await base.getMultipleAccountsInfoAndContext(keys, commitment);
        if (late && change === "balance" && keys.length > 2) {
          const accounts = result.value.slice();
          accounts[13] = { ...accounts[13]!, lamports: 6_000_000 };
          return { ...result, value: accounts };
        }
        return result;
      },
    });
    const journal = ledger(f);
    try {
      const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
        f.pins, f.expected, f.review, [dynamic(a), dynamic(b)], 1_000_000);
      late = true;
      await assert.rejects(persistSignedV4SponsorPlacementV1(handle, sign(f.raw),
        1_000_001), /journal halted/);
      assert.match(journal.haltReason()!, /not safely persisted/);
      assert.equal(journal.snapshot(1_000_001).pendingIntentCount, 1);
      assert.equal(journal.db.prepare("SELECT status FROM v4_sponsor_intents")
        .get()?.status, "reserved_unsigned");
    } finally { journal.close(); }
  }
});
test("post-sign finalized floor drift halts the original reservation", async () => {
  const f = fixture();
  let changed = false;
  const changedHash = Keypair.generate().publicKey.toBase58();
  const dynamic = (base: V4SponsorLifecycleRpc): V4SponsorLifecycleRpc => ({
    ...base,
    getBlock: async (slot: number,
      config: Parameters<V4SponsorLifecycleRpc["getBlock"]>[1]) => {
      const value = await base.getBlock(slot, config);
      return changed && value ? { ...value,
        blockhash: changedHash } : value;
    },
  } as unknown as V4SponsorLifecycleRpc);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [dynamic(rpc(f)), dynamic(rpc(f))], 1_000_000);
    changed = true;
    await assert.rejects(persistSignedV4SponsorPlacementV1(handle, sign(f.raw),
      1_000_001), /journal halted/);
    assert.equal(journal.db.prepare("SELECT status FROM v4_sponsor_intents")
      .get()?.status, "reserved_unsigned");
  } finally { journal.close(); }
});
test("later finalized floor is accepted after signing while journal keeps the earliest floor", async () => {
  const f = fixture();
  let advanced = false;
  const laterHash = Keypair.generate().publicKey.toBase58();
  const dynamic = (base: V4SponsorLifecycleRpc): V4SponsorLifecycleRpc => ({
    ...base,
    getSlot: async (commitment?: Parameters<V4SponsorLifecycleRpc["getSlot"]>[0]) =>
      commitment === "finalized" && advanced ? 96 :
      base.getSlot(commitment),
    getBlocks: async (start: number, end?: number,
      _commitment?: Parameters<V4SponsorLifecycleRpc["getBlocks"]>[2]) =>
      (advanced ? [88, 90, 95] : [88, 90])
      .filter((value) => value >= start && value <= (end ?? start)),
    getBlock: async (slot: number,
      config: Parameters<V4SponsorLifecycleRpc["getBlock"]>[1]) => slot === 95 ? ({
        blockhash: laterHash, previousBlockhash: floorBlockhash,
        parentSlot: 90, blockHeight: 94,
      }) : base.getBlock(slot, config),
  } as unknown as V4SponsorLifecycleRpc);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [dynamic(rpc(f)), dynamic(rpc(f))], 1_000_000);
    advanced = true;
    const saved = await persistSignedV4SponsorPlacementV1(handle, sign(f.raw), 1_000_001);
    assert.equal(saved.version, 1);
    const row = journal.db.prepare("SELECT finalized_floor_slot, finalized_floor_block_height, finalized_floor_blockhash FROM v4_sponsor_intents")
      .get() as Record<string, string>;
    assert.equal(row.finalized_floor_slot, "90");
    assert.equal(row.finalized_floor_block_height, "89");
    assert.equal(row.finalized_floor_blockhash, floorBlockhash);
  } finally { journal.close(); }
});
test("regressed finalized floor halts signed-byte persistence", async () => {
  const f = fixture();
  let regressed = false;
  const regressedHash = Keypair.generate().publicKey.toBase58();
  const dynamic = (base: V4SponsorLifecycleRpc): V4SponsorLifecycleRpc => ({
    ...base,
    getSlot: async (commitment?: Parameters<V4SponsorLifecycleRpc["getSlot"]>[0]) =>
      commitment === "finalized" && regressed ? 90 :
      base.getSlot(commitment),
    getBlocks: async (start: number, end?: number,
      _commitment?: Parameters<V4SponsorLifecycleRpc["getBlocks"]>[2]) =>
      (regressed ? [88, 89] : [88, 90])
      .filter((value) => value >= start && value <= (end ?? start)),
    getBlock: async (slot: number,
      config: Parameters<V4SponsorLifecycleRpc["getBlock"]>[1]) => slot === 89 ? ({
        blockhash: regressedHash, previousBlockhash: parentBlockhash,
        parentSlot: 88, blockHeight: 88,
      }) : base.getBlock(slot, config),
  } as unknown as V4SponsorLifecycleRpc);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [dynamic(rpc(f)), dynamic(rpc(f))], 1_000_000);
    regressed = true;
    await assert.rejects(persistSignedV4SponsorPlacementV1(handle,
      sign(f.raw), 1_000_001), /journal halted/);
    assert.equal(journal.db.prepare("SELECT status FROM v4_sponsor_intents")
      .get()?.status, "reserved_unsigned");
  } finally { journal.close(); }
});

test("restart halts admissions; uncertain unsigned reservation cannot retry", async () => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), "parabola-v4-lifecycle-"));
  const path = join(directory, "sponsor.sqlite");
  const a = rpc(f), b = rpc(f);
  try {
    let journal = ledger(f, path);
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    journal.close();
    journal = ledger(f, path);
    assert.match(journal.haltReason()!, /restart/);
    await assert.rejects(reconcileV4SponsorPlacementV1(journal,
      handle.intentKey, [a, b]), /unsigned reservation/);
    assert.match(journal.haltReason()!, /unsigned/);
    journal.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("restart permits only persisted exact signed bytes after receipt-first review", async () => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), "parabola-v4-lifecycle-signed-"));
  const path = join(directory, "sponsor.sqlite");
  const a = rpc(f), b = rpc(f);
  const signed = sign(f.raw);
  try {
    let journal = ledger(f, path);
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    await persistSignedV4SponsorPlacementV1(handle, signed, 1_000_001);
    journal.close();
    journal = ledger(f, path);
    assert.match(journal.haltReason()!, /restart/);
    const retry = await reviewExactV4SponsorRetryV1(journal,
      handle.intentKey, [a, b], 1_000_002);
    assert.equal(retry.kind, "exact_retry");
    if (retry.kind === "exact_retry") assert.deepEqual(retry.signedTransaction, signed);
    assert.match(journal.haltReason()!, /restart/);
    journal.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("expired processed blockhash never yields retry bytes or releases the intent", async () => {
  const f = fixture();
  let expired = false;
  const a = rpc(f), b = rpc(f);
  const dynamic = (base: V4SponsorLifecycleRpc): V4SponsorLifecycleRpc => ({
    ...base,
    getBlockHeight: async (commitment) => expired && commitment === "processed" ? 201 : 100,
  });
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [dynamic(a), dynamic(b)], 1_000_000);
    await persistSignedV4SponsorPlacementV1(handle, sign(f.raw), 1_000_001);
    expired = true;
    await assert.rejects(reviewExactV4SponsorRetryV1(journal, handle.intentKey,
      [dynamic(a), dynamic(b)], 1_000_002), /unavailable/);
    assert.equal(journal.db.prepare("SELECT status FROM v4_sponsor_intents")
      .get()?.status, "signed");
    assert.match(journal.haltReason()!, /retry evidence/);
  } finally { journal.close(); }
});

test("null receipts do not permit exact retry after current ProgramData changes", async () => {
  const f = fixture();
  const a = rpc(f), b = rpc(f);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    await persistSignedV4SponsorPlacementV1(handle, sign(f.raw), 1_000_001);
    // Both providers report no receipt, but now serve an upgraded ProgramData.
    f.accounts[1]!.data[45] ^= 1;
    await assert.rejects(reviewExactV4SponsorRetryV1(journal,
      handle.intentKey, [a, b], 1_000_002), /unavailable/);
    assert.equal(journal.db.prepare("SELECT status FROM v4_sponsor_intents")
      .get()?.status, "signed");
    assert.match(journal.haltReason()!, /retry evidence/);
  } finally { journal.close(); }
});

test("sender broadcasts only saved signed bytes and keeps an ambiguous attempt reserved", async () => {
  const f = fixture();
  const a = rpc(f), b = rpc(f);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    const signed = sign(f.raw);
    await persistSignedV4SponsorPlacementV1(handle, signed, 1_000_001);
    let sends = 0;
    const unknown = await sendPersistedV4SponsorPlacementV1(journal,
      handle.intentKey, [a, b], { async sendRawTransaction(bytes, options) {
        sends++;
        assert.deepEqual(bytes, signed);
        assert.deepEqual(options, { skipPreflight: false, maxRetries: 0 });
        const row = journal.db.prepare(`SELECT status,signed_transaction
          FROM v4_sponsor_intents WHERE intent_key=?`).get(handle.intentKey) as {
            status: string; signed_transaction: Buffer };
        assert.equal(row.status, "signed");
        assert.deepEqual(row.signed_transaction, signed,
          "the exact bytes must be durable before any send");
        throw Error("transport timed out after possible acceptance");
      } }, 1_000_002);
    assert.equal(unknown.kind, "submission_unknown");
    assert.equal(journal.snapshot(1_000_003).pendingIntentCount, 1);
    assert.equal(sends, 1);
    assert.equal(journal.haltReason(), null);
    if (unknown.kind !== "submission_unknown") throw Error("unexpected result");
    const retried = await sendPersistedV4SponsorPlacementV1(journal,
      handle.intentKey, [a, b], { async sendRawTransaction(bytes) {
        sends++;
        assert.deepEqual(bytes, signed);
        return unknown.signature;
      } }, 1_000_004);
    assert.deepEqual(retried, { kind: "submitted", intentKey: handle.intentKey,
      signature: unknown.signature });
    assert.equal(sends, 2);
    assert.equal(journal.snapshot(1_000_005).pendingIntentCount, 1,
      "successful send is not a finalized receipt");
  } finally { journal.close(); }
});

test("sender rejects a transport signature mismatch and retains the reservation", async () => {
  const f = fixture();
  const a = rpc(f), b = rpc(f);
  const journal = ledger(f);
  try {
    const handle = await prepareV4SponsorPlacementV1(journal, f.raw,
      f.pins, f.expected, f.review, [a, b], 1_000_000);
    await persistSignedV4SponsorPlacementV1(handle, sign(f.raw), 1_000_001);
    await assert.rejects(sendPersistedV4SponsorPlacementV1(journal,
      handle.intentKey, [a, b], { async sendRawTransaction() {
        return "different-signature";
      } }, 1_000_002), /transport signature mismatch/);
    assert.match(journal.haltReason()!, /different signature/);
    assert.equal(journal.snapshot(1_000_003).pendingIntentCount, 1);
  } finally { journal.close(); }
});

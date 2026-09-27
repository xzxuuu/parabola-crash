import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';

// The Solana CLI uploads many buffer writes concurrently. This narrowly scoped
// helper resumes the existing, admin-controlled devnet buffer at a measured
// public-RPC rate. It does not create, deploy, upgrade, or close a program.
const rpcUrl = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const expectedGenesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const root = resolve(import.meta.dirname, '..');
const binary = readFileSync(process.env.DEVNET_CANDIDATE_ELF
  ? resolve(process.env.DEVNET_CANDIDATE_ELF)
  : resolve(root, 'target/devnet/build/crash_bankroll.so'));
const binarySha256 = createHash('sha256').update(binary).digest('hex');
if (process.env.DEVNET_CANDIDATE_ELF &&
    (!/^[0-9a-fA-F]{64}$/.test(process.env.DEVNET_CANDIDATE_SHA256 ?? '') ||
      process.env.DEVNET_CANDIDATE_SHA256.toLowerCase() !== binarySha256)) {
  throw new Error('candidate ELF requires a matching DEVNET_CANDIDATE_SHA256 pin');
}
const adminPath = resolve(root, 'target/devnet/admin.json');
const bufferPath = process.env.DEVNET_BUFFER_KEYPAIR
  ? resolve(process.env.DEVNET_BUFFER_KEYPAIR)
  : resolve(root, 'target/devnet/buffer.json');
const CHUNK_BYTES = 900;
const BATCH_SIZE = 8;
const SEND_SPACING_MS = 450;
const DRY_RUN = process.env.DEVNET_UPLOAD_DRY_RUN === '1';
const LIMIT = Number(process.env.DEVNET_UPLOAD_LIMIT || '0');
if (!Number.isSafeInteger(LIMIT) || LIMIT < 0) throw new Error('DEVNET_UPLOAD_LIMIT must be a nonnegative integer');

function privateKey(path) {
  if (statSync(path).mode & 0o077) throw new Error(`private key file must be mode 0600: ${path}`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
}

async function retry(label, action, attempts = 6) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { return await action(); }
    catch (error) {
      last = error;
      if (attempt + 1 < attempts) await delay(Math.min(1_000 * 2 ** attempt, 10_000));
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${last instanceof Error ? last.message : String(last)}`);
}

function writeInstruction(bufferAddress, authority, offset, chunk) {
  // bincode(UpgradeableLoaderInstruction::Write { offset: u32, bytes: Vec<u8> }):
  // 4-byte enum tag 1, little-endian u32 offset, little-endian u64 length,
  // followed by raw ELF bytes. The loader interprets offset from byte 37.
  const data = Buffer.alloc(16 + chunk.length);
  data.writeUInt32LE(1, 0);
  data.writeUInt32LE(offset, 4);
  data.writeBigUInt64LE(BigInt(chunk.length), 8);
  chunk.copy(data, 16);
  return new TransactionInstruction({
    programId: loader,
    keys: [
      { pubkey: bufferAddress, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

async function main() {
  const admin = privateKey(adminPath);
  const buffer = privateKey(bufferPath);
  const connection = new Connection(rpcUrl, 'confirmed');
  assert.equal(await retry('genesis read', () => connection.getGenesisHash()), expectedGenesis);
  const readBuffer = () => retry('buffer account read', () => connection.getAccountInfo(buffer.publicKey, 'confirmed'));
  const account = await readBuffer();
  assert.ok(account, 'persistent buffer account must already exist');
  assert.ok(account.owner.equals(loader) && !account.executable, 'buffer must be owned by upgradeable loader');
  assert.equal(account.data.readUInt32LE(0), 1, 'account must be a Buffer, not ProgramData');
  assert.equal(account.data[4], 1, 'buffer authority must be present');
  assert.deepEqual(account.data.subarray(5, 37), admin.publicKey.toBuffer(), 'admin controls buffer');
  assert.equal(account.data.length, binary.length + 37, 'buffer size must match the devnet ELF');
  const original = account.data.subarray(37);
  const offsets = [];
  for (let offset = 0; offset < binary.length; offset += CHUNK_BYTES) {
    if (!binary.subarray(offset, offset + CHUNK_BYTES).equals(original.subarray(offset, offset + CHUNK_BYTES))) {
      offsets.push(offset);
    }
  }
  const selected = LIMIT ? offsets.slice(0, LIMIT) : offsets;
  const first = selected[0];
  if (first !== undefined) {
    const preview = new Transaction({ feePayer: admin.publicKey, recentBlockhash: PublicKey.default.toBase58() })
      .add(writeInstruction(buffer.publicKey, admin.publicKey, first, binary.subarray(first, first + CHUNK_BYTES)));
    preview.sign(admin);
    assert.ok(preview.serialize().length <= 1232, 'write transaction exceeds Solana packet limit');
  }
  process.stdout.write(JSON.stringify({
    buffer: buffer.publicKey.toBase58(), admin: admin.publicKey.toBase58(),
    localSha256: binarySha256,
    binaryBytes: binary.length, chunkBytes: CHUNK_BYTES,
    mismatchedChunks: offsets.length, selectedChunks: selected.length,
    dryRun: DRY_RUN,
  }) + '\n');
  if (DRY_RUN || selected.length === 0) return;

  let done = 0;
  for (let start = 0; start < selected.length; start += BATCH_SIZE) {
    let pending = selected.slice(start, start + BATCH_SIZE);
    for (let pass = 1; pending.length > 0 && pass <= 5; pass += 1) {
      const { blockhash } = await retry('recent blockhash', () => connection.getLatestBlockhash('confirmed'));
      for (const offset of pending) {
        const chunk = binary.subarray(offset, offset + CHUNK_BYTES);
        const transaction = new Transaction({ feePayer: admin.publicKey, recentBlockhash: blockhash })
          .add(writeInstruction(buffer.publicKey, admin.publicKey, offset, chunk));
        transaction.sign(admin);
        const raw = transaction.serialize();
        assert.ok(raw.length <= 1232, 'write transaction exceeds Solana packet limit');
        await retry(`write at ${offset}`, () => connection.sendRawTransaction(raw, {
          skipPreflight: true, maxRetries: 0,
        }));
        await delay(SEND_SPACING_MS);
      }
      // A confirmed buffer read is authoritative even if an RPC response for
      // a submitted signature was lost or throttled.
      await delay(1_600);
      const updated = await readBuffer();
      assert.ok(updated?.owner.equals(loader) && updated.data.length === binary.length + 37,
        'buffer disappeared or changed owner/size during upload');
      pending = pending.filter((offset) => !binary.subarray(offset, offset + CHUNK_BYTES)
        .equals(updated.data.subarray(37 + offset, 37 + offset + CHUNK_BYTES)));
      if (pending.length > 0) await delay(1_000 * pass);
    }
    if (pending.length > 0) throw new Error(`buffer writes did not confirm at offsets ${pending.join(', ')}`);
    done += selected.slice(start, start + BATCH_SIZE).length;
    if (done % 40 < BATCH_SIZE || done === selected.length) {
      process.stdout.write(`confirmed ${done}/${selected.length} selected chunks\n`);
    }
  }

  const completed = await readBuffer();
  if (LIMIT) {
    assert.ok(completed, 'buffer is unavailable after pilot upload');
    for (const offset of selected) {
      assert.ok(binary.subarray(offset, offset + CHUNK_BYTES)
        .equals(completed.data.subarray(37 + offset, 37 + offset + CHUNK_BYTES)),
      `pilot chunk at ${offset} did not confirm`);
    }
    process.stdout.write(`verified ${selected.length} pilot chunk(s); run without DEVNET_UPLOAD_LIMIT for full ELF\n`);
    return;
  }
  assert.ok(completed?.data.subarray(37).equals(binary), 'buffer ELF differs from local binary after upload');
  process.stdout.write(`verified buffer SHA-256 ${createHash('sha256').update(completed.data.subarray(37)).digest('hex')}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`devnet buffer upload failed: ${message.replaceAll(rpcUrl, '[RPC URL]')}\n`);
  process.exitCode = 1;
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';

const mode = process.argv[2];
if (mode !== 'buffer' && mode !== 'program') {
  throw new Error('Usage: node scripts/verify-devnet-bytecode.mjs buffer|program');
}
const root = resolve(import.meta.dirname, '..');
const rpcUrl = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const expectedGenesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const program = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const bufferPath = process.env.DEVNET_BUFFER_KEYPAIR
  ? resolve(process.env.DEVNET_BUFFER_KEYPAIR)
  : resolve(root, 'target/devnet/buffer.json');
const adminPath = resolve(root, 'target/devnet/admin.json');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const binary = readFileSync(process.env.DEVNET_CANDIDATE_ELF
  ? resolve(process.env.DEVNET_CANDIDATE_ELF)
  : resolve(root, 'target/devnet/build/crash_bankroll.so'));
const binarySha256 = sha256(binary);
if (process.env.DEVNET_CANDIDATE_ELF &&
    (!/^[0-9a-fA-F]{64}$/.test(process.env.DEVNET_CANDIDATE_SHA256 ?? '') ||
      process.env.DEVNET_CANDIDATE_SHA256.toLowerCase() !== binarySha256)) {
  throw new Error('candidate ELF requires a matching DEVNET_CANDIDATE_SHA256 pin');
}
const connection = new Connection(rpcUrl, 'finalized');

function readPrivateKey(path) {
  if (statSync(path).mode & 0o077) throw new Error(`private key must have mode 0600: ${path}`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
}

async function accountAt(address) {
  let last;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const account = await connection.getAccountInfo(address, 'finalized');
      if (account) return account;
      last = new Error('account is not finalized yet');
    } catch (error) { last = error; }
    await delay(Math.min(1_000 * 2 ** attempt, 10_000));
  }
  throw new Error(`finalized account ${address.toBase58()} unavailable: ${last instanceof Error ? last.message : String(last)}`);
}

async function main() {
  assert.equal(await connection.getGenesisHash(), expectedGenesis, 'RPC must be Solana devnet');
  const admin = readPrivateKey(adminPath).publicKey;
  let account;
  let bytes;
  let address;
  let deploymentSlot;
  if (mode === 'buffer') {
    address = readPrivateKey(bufferPath).publicKey;
    account = await accountAt(address);
    assert.ok(account.owner.equals(loader) && !account.executable, 'buffer must be loader-owned and nonexecutable');
    assert.equal(account.data.readUInt32LE(0), 1, 'account must be a Buffer');
    assert.equal(account.data[4], 1, 'buffer must retain an authority');
    assert.deepEqual(account.data.subarray(5, 37), admin.toBuffer(), 'buffer authority must be admin');
    bytes = account.data.subarray(37);
  } else {
    const executable = await accountAt(program);
    assert.ok(executable.owner.equals(loader) && executable.executable, 'program account must be executable under loader');
    assert.equal(executable.data.readUInt32LE(0), 2, 'account must be a Program');
    const programDataAddress = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
    assert.deepEqual(executable.data.subarray(4, 36), programDataAddress.toBuffer(), 'ProgramData PDA mismatch');
    address = programDataAddress;
    account = await accountAt(address);
    assert.ok(account.owner.equals(loader) && !account.executable, 'ProgramData must be loader-owned');
    assert.equal(account.data.readUInt32LE(0), 3, 'account must be ProgramData');
    deploymentSlot = account.data.readBigUInt64LE(4).toString();
    assert.equal(account.data[12], 1, 'ProgramData must retain an upgrade authority');
    assert.deepEqual(account.data.subarray(13, 45), admin.toBuffer(), 'upgrade authority must be admin');
    bytes = account.data.subarray(45);
  }
  assert.ok(bytes.length >= binary.length, 'on-chain bytecode is shorter than local ELF');
  assert.ok(bytes.subarray(0, binary.length).equals(binary), 'on-chain ELF differs from local devnet build');
  assert.ok(bytes.subarray(binary.length).every((value) => value === 0), 'trailing program capacity contains nonzero bytes');
  process.stdout.write(JSON.stringify({
    mode, programId: program.toBase58(), address: address.toBase58(),
    ...(deploymentSlot ? { deploymentSlot } : {}),
    localBytes: binary.length, accountBytecodeCapacity: bytes.length,
    localSha256: binarySha256, onChainElfSha256: sha256(bytes.subarray(0, binary.length)),
    ...(mode === 'program' ? { programDataSha256: sha256(account.data) } : {}),
    trailingZeroBytes: bytes.length - binary.length,
    commitment: 'finalized', verified: true,
  }, null, 2) + '\n');
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`devnet bytecode verification failed: ${message.replaceAll(rpcUrl, '[RPC URL]')}\n`);
  process.exitCode = 1;
});

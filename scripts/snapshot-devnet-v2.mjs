/** Owner-only local rollback snapshot for the pinned live V2 Devnet program.
 * It reads chain state and uses SQLite's online backup API. No transaction. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync,
  readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, isAbsolute, basename } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';

const root = resolve(import.meta.dirname, '..');
const devnet = resolve(root, 'target/devnet');
const program = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const dataAddress = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
const V2_PROGRAMDATA_SHA = 'ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03';
const V2_ELF_SHA = '5d0ebc121af6b9bb7f9cc0db44189bd6e293c47d45b649d9cbd425bdfefecbbd';
const V2_IDL_SHA = '02b66cd693550c00424271680daa8a966739d0cc6b99613c544a0d05fd980948';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
let phase = 'private-inputs';
const sources = [
  ['admin.json', 'target/devnet/admin.json', true],
  ['program.json', 'target/devnet/program.json', true],
  ['operator.json', 'target/devnet/operator.json', true],
  ['play-sponsor.json', 'target/devnet/play-sponsor.json', true],
  ['player.json', 'target/devnet/player.json', true],
  ['lp.json', 'target/devnet/lp.json', true],
  ['engine.env', 'target/devnet/engine.env', true],
  ['private-rpc-url.txt', 'target/devnet/private-rpc-url.txt', true],
  ['private-audit-rpc-url.txt', 'target/devnet/private-audit-rpc-url.txt', true],
  ['crash_bankroll.so', 'target/devnet/build/crash_bankroll.so', false],
  ['crash_bankroll.json', 'apps/web/public/idl/crash_bankroll.json', false],
  ['web.env.local', 'apps/web/.env.local', false],
];

function checkedBytes(relative, privateFile) {
  const path = resolve(root, relative);
  const info = lstatSync(path);
  assert.ok(info.isFile() && !info.isSymbolicLink() &&
    (!privateFile || (info.mode & 0o077) === 0),
  `rollback source is missing or has unsafe permissions: ${relative}`);
  return readFileSync(path);
}

function verifyPublished(path, expectedManifestSha256) {
  phase = 'offline-restore-verification';
  assert.ok(isAbsolute(path) && dirname(path) === devnet &&
    /^backup-pre-v4-[A-Za-z0-9.TZ-]+-[a-f0-9]{8}$/.test(basename(path)) &&
    /^[a-f0-9]{64}$/.test(expectedManifestSha256),
  'rollback verification needs an exact private snapshot and manifest hash');
  const directory = lstatSync(path);
  assert.ok(directory.isDirectory() && !directory.isSymbolicLink() &&
    (directory.mode & 0o077) === 0, 'rollback snapshot directory is not private');
  const manifestBytes = readFileSync(join(path, 'manifest.json'));
  assert.equal(sha256(manifestBytes), expectedManifestSha256,
    'rollback manifest differs from the saved digest');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.ok(manifest.kind === 'devnet-v2-local-rollback-snapshot' &&
    manifest.programId === program.toBase58() &&
    manifest.programDataSha256 === V2_PROGRAMDATA_SHA &&
    manifest.elfSha256 === V2_ELF_SHA &&
    Number.isSafeInteger(manifest.finalizedSlot),
  'rollback manifest identity differs from the pinned V2 deployment');
  const expectedFiles = [...sources.map(([name]) => name),
    'programdata.bin', 'engine.sqlite'].sort();
  assert.deepEqual(Object.keys(manifest.files).sort(), expectedFiles,
    'rollback manifest file list is incomplete');
  assert.deepEqual(readdirSync(path).sort(), [...expectedFiles, 'manifest.json'].sort(),
    'rollback snapshot contains an unexpected or missing file');
  for (const file of [...expectedFiles, 'manifest.json']) {
    const entry = lstatSync(join(path, file));
    assert.ok(entry.isFile() && !entry.isSymbolicLink() &&
      (entry.mode & 0o077) === 0, `rollback file is not private: ${file}`);
    if (file !== 'manifest.json') {
      assert.equal(sha256(readFileSync(join(path, file))), manifest.files[file],
        `rollback file digest differs: ${file}`);
    }
  }
  const data = readFileSync(join(path, 'programdata.bin'));
  const elf = readFileSync(join(path, 'crash_bankroll.so'));
  const savedAdmin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(
    readFileSync(join(path, 'admin.json'), 'utf8')))).publicKey;
  const savedProgram = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(
    readFileSync(join(path, 'program.json'), 'utf8')))).publicKey;
  assert.ok(savedProgram.equals(program) && data.length >= 45 &&
    data.readUInt32LE(0) === 3 && data[12] === 1 &&
    data.subarray(13, 45).equals(savedAdmin.toBuffer()) &&
    sha256(elf) === V2_ELF_SHA &&
    sha256(readFileSync(join(path, 'crash_bankroll.json'))) === V2_IDL_SHA &&
    /^ENGINE_PROGRAMDATA_SHA256=ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03$/m
      .test(readFileSync(join(path, 'engine.env'), 'utf8')) &&
    data.subarray(45, 45 + elf.length).equals(elf) &&
    data.subarray(45 + elf.length).every((byte) => byte === 0),
  'rollback keys, config, IDL, or ELF differ from saved ProgramData');
  const temp = mkdtempSync(join(tmpdir(), 'v2-rollback-verify-'));
  try {
    const candidate = join(temp, 'engine.sqlite');
    copyFileSync(join(path, 'engine.sqlite'), candidate);
    const db = new DatabaseSync(candidate, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok',
        'restored rollback database integrity check failed');
    } finally { db.close(); }
  } finally { rmSync(temp, { recursive: true, force: true }); }
  process.stdout.write(`${JSON.stringify({ verified: true, path,
    finalizedSlot: manifest.finalizedSlot, files: expectedFiles.length,
    manifestSha256: expectedManifestSha256 })}\n`);
}

async function main() {
  process.umask(0o077);
  if (process.argv[2] === '--verify' && process.argv.length === 5) {
    verifyPublished(process.argv[3], process.argv[4]);
    return;
  }
  assert.equal(process.argv.length, 3);
  assert.equal(process.argv[2], '--run',
    'usage: node scripts/snapshot-devnet-v2.mjs --run|--verify PATH MANIFEST_SHA256');
  const parent = lstatSync(devnet);
  assert.ok(parent.isDirectory() && !parent.isSymbolicLink() &&
    (parent.mode & 0o077) === 0, 'Devnet backup parent must be owner-only');
  const files = sources.map(([name, relative, privateFile]) =>
    [name, checkedBytes(relative, privateFile)]);
  phase = 'live-program-verification';
  const bytesFor = (name) => files.find(([file]) => file === name)[1];
  assert.equal(sha256(bytesFor('crash_bankroll.json')), V2_IDL_SHA,
    'served IDL is not the pinned V2 interface');
  assert.match(bytesFor('engine.env').toString('utf8'),
    /^ENGINE_PROGRAMDATA_SHA256=ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03$/m,
  'engine environment is not pinned to the live V2 ProgramData');
  const sourceDbInfo = lstatSync(join(devnet, 'engine.sqlite'));
  assert.ok(sourceDbInfo.isFile() && !sourceDbInfo.isSymbolicLink() &&
    (sourceDbInfo.mode & 0o077) === 0,
  'live engine database is not an owner-only regular file');
  assert.ok(Keypair.fromSecretKey(Uint8Array.from(JSON.parse(
    bytesFor('program.json').toString('utf8')))).publicKey.equals(program),
  'private program key differs from the live Devnet address');
  const localElf = bytesFor('crash_bankroll.so');
  assert.equal(sha256(localElf), V2_ELF_SHA, 'local rollback ELF is not the pinned V2 binary');
  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(
    bytesFor('admin.json').toString('utf8')))).publicKey;
  const rpcUrl = bytesFor('private-rpc-url.txt').toString('utf8').trim();
  let endpoint;
  try { endpoint = new URL(rpcUrl); }
  catch { throw new Error('private Devnet RPC URL is invalid'); }
  assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password,
    'private Devnet RPC must use HTTPS');
  const connection = new Connection(rpcUrl, 'finalized');
  assert.equal(await connection.getGenesisHash(),
    'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    'rollback snapshot requires canonical Devnet');
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    [program, dataAddress], 'finalized');
  const [programAccount, dataAccount] = value;
  assert.ok(programAccount && programAccount.owner.equals(loader) &&
    programAccount.executable && programAccount.data.readUInt32LE(0) === 2 &&
    programAccount.data.subarray(4, 36).equals(dataAddress.toBuffer()),
  'live program linkage differs from the V2 rollback pin');
  assert.ok(dataAccount && dataAccount.owner.equals(loader) &&
    !dataAccount.executable && dataAccount.data.readUInt32LE(0) === 3 &&
    dataAccount.data[12] === 1 &&
    dataAccount.data.subarray(13, 45).equals(admin.toBuffer()),
  'live ProgramData authority differs from the private admin');
  assert.equal(sha256(dataAccount.data), V2_PROGRAMDATA_SHA,
    'live ProgramData differs from the V2 rollback pin');
  assert.ok(dataAccount.data.subarray(45, 45 + localElf.length).equals(localElf) &&
    dataAccount.data.subarray(45 + localElf.length).every((byte) => byte === 0),
  'local rollback ELF differs from live code');

  phase = 'private-snapshot-directory';
  const name = `backup-pre-v4-${new Date().toISOString().replace(/[-:]/g, '')}-${randomBytes(4).toString('hex')}`;
  const staged = join(devnet, `.${name}.incomplete`);
  const published = join(devnet, name);
  mkdirSync(staged, { mode: 0o700 });
  try {
    phase = 'file-copy';
    const hashes = {};
    for (const [file, bytes] of files) {
      writeFileSync(join(staged, file), bytes, { flag: 'wx', mode: 0o600 });
      hashes[file] = sha256(bytes);
    }
    writeFileSync(join(staged, 'programdata.bin'), dataAccount.data,
      { flag: 'wx', mode: 0o600 });
    hashes['programdata.bin'] = V2_PROGRAMDATA_SHA;
    const sourceDb = new DatabaseSync(join(devnet, 'engine.sqlite'), { readOnly: true });
    phase = 'sqlite-online-backup';
    try { await backup(sourceDb, join(staged, 'engine.sqlite'), { rate: 1_000 }); }
    finally { sourceDb.close(); }
    const copyDb = new DatabaseSync(join(staged, 'engine.sqlite'), { readOnly: true });
    phase = 'sqlite-validation';
    try {
      assert.equal(copyDb.prepare('PRAGMA quick_check').get().quick_check, 'ok',
        'rollback database integrity check failed');
    } finally { copyDb.close(); }
    const walPath = join(staged, 'engine.sqlite-wal');
    if (existsSync(walPath)) {
      assert.equal(statSync(walPath).size, 0,
        'rollback validation left uncheckpointed SQLite pages');
      rmSync(walPath);
    }
    const shmPath = join(staged, 'engine.sqlite-shm');
    if (existsSync(shmPath)) rmSync(shmPath);
    const copiedDb = statSync(join(staged, 'engine.sqlite'));
    assert.ok((copiedDb.mode & 0o077) === 0, 'rollback database is not owner-only');
    hashes['engine.sqlite'] = sha256(readFileSync(join(staged, 'engine.sqlite')));
    phase = 'manifest-validation';
    const manifest = { kind: 'devnet-v2-local-rollback-snapshot',
      programId: program.toBase58(), finalizedSlot: context.slot,
      programDataSha256: V2_PROGRAMDATA_SHA, elfSha256: V2_ELF_SHA,
      createdAt: new Date().toISOString(), files: hashes };
    writeFileSync(join(staged, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    assert.equal(readdirSync(staged).length, files.length + 3);
    phase = 'publish';
    renameSync(staged, published);
    process.stdout.write(`${JSON.stringify({ path: published,
      finalizedSlot: context.slot, files: Object.keys(hashes).length,
      manifestSha256: sha256(readFileSync(join(published, 'manifest.json'))) })}\n`);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
}

main().catch(() => {
  // RPC failures can contain a credentialed URL. Keep all error detail local.
  process.stderr.write(`V2 Devnet rollback snapshot unavailable at ${phase}; inspect private inputs\n`);
  process.exitCode = 1;
});

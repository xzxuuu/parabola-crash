import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const base = 'review-candidates/v4-devnet-2026-09-27';
const manifest = JSON.parse(readFileSync(resolve(root, base, 'manifest.json'), 'utf8'));
assert.equal(manifest.kind, 'source-only-v4-governance-play-devnet-candidate');
assert.equal(manifest.programId, '9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const artifact = (record, name) => {
  assert.equal(record.path, `${base}/${name}`, `review artifact path differs: ${name}`);
  assert.match(record.sha256, /^[0-9a-f]{64}$/);
  const bytes = readFileSync(resolve(root, record.path));
  assert.equal(bytes.length, record.bytes, `review artifact length differs: ${name}`);
  assert.equal(sha256(bytes), record.sha256, `review artifact hash differs: ${name}`);
  return bytes;
};
const elf = artifact(manifest.elf, 'crash_bankroll.so');
assert.equal(elf.subarray(0, 4).toString('hex'), '7f454c46', 'candidate is not an ELF');
const localnet = artifact(manifest.generatedIdl, 'crash_bankroll.localnet.json');
const devnet = artifact(manifest.devnetIdl, 'crash_bankroll.devnet.json');
const localIdl = JSON.parse(localnet.toString('utf8'));
const devIdl = JSON.parse(devnet.toString('utf8'));
assert.equal(localIdl.address, '5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX');
assert.equal(devIdl.address, manifest.programId);
assert.equal(devIdl.metadata?.name, 'crash_bankroll');
assert.equal(localnet.toString('utf8').split(localIdl.address).length, 2,
  'localnet IDL must have exactly one root address');
assert.equal(devnet.toString('utf8'),
  localnet.toString('utf8').replace(localIdl.address, manifest.programId),
  'Devnet IDL differs beyond the exact root address substitution');

const source = Object.entries(manifest.sourceSha256);
assert.deepEqual(source.map(([path]) => path).sort(), [
  'Anchor.toml', 'Cargo.lock', 'programs/crash_bankroll/Cargo.toml',
  'programs/crash_bankroll/src/lib.rs',
]);
for (const [path, expected] of source) {
  assert.match(expected, /^[0-9a-f]{64}$/);
  assert.equal(sha256(readFileSync(resolve(root, path))), expected,
    `candidate source has changed: ${path}`);
}
console.log('Verified V4 review bundle artifacts, address substitution, and source hashes.');

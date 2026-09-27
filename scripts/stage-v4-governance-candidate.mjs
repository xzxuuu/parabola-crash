import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PublicKey } from '@solana/web3.js';

// Reproducibly stage a source-only candidate after an explicit devnet SBF build
// and a matching localnet Anchor build. This script never contacts an RPC or
// changes the served IDL, signing keys, or a deployed program.
const root = resolve(import.meta.dirname, '..');
const stage = resolve(root, 'target/devnet/staging-v4-governance');
const localIdlPath = resolve(root, 'target/idl/crash_bankroll.json');
const elfPath = resolve(stage, 'crash_bankroll.so');
const fixtureId = '5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX';
const devnetId = '9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB';
const elf = readFileSync(elfPath);
assert.ok(elf.includes(Buffer.from(new PublicKey(devnetId).toBytes())),
  'devnet ELF does not contain its expected program ID');
assert.ok(!elf.includes(Buffer.from(new PublicKey(fixtureId).toBytes())),
  'devnet ELF contains the localnet fixture program ID');
const localText = readFileSync(localIdlPath, 'utf8');
const localIdl = JSON.parse(localText);
assert.equal(localIdl.address, fixtureId, 'generated IDL must retain the localnet fixture address');
assert.equal(localIdl.metadata?.name, 'crash_bankroll');
for (const name of [
  'place_referral_bet_v4', 'place_referral_play_bet_v4',
  'request_referral_play_cashout_v4', 'settle_referral_play_bet_v4',
  'refund_referral_play_bet_v4', 'close_referral_play_bet_v4',
]) {
  assert.ok(localIdl.instructions?.some((item) => item.name === name),
    `generated IDL is missing ${name}`);
}
assert.ok(localIdl.accounts?.some((item) => item.name === 'PlayBetV4'),
  'generated IDL is missing the V4 Play Balance account');
const needle = `"address": "${fixtureId}"`;
assert.equal(localText.split(needle).length - 1, 1,
  'generated IDL must contain exactly one root address field to replace');
const devnetText = localText.replace(needle, `"address": "${devnetId}"`);
const devnetIdl = JSON.parse(devnetText);
assert.equal(devnetIdl.address, devnetId);
assert.deepEqual({ ...devnetIdl, address: fixtureId }, localIdl,
  'staged Devnet IDL differs beyond the one root address');

const localBytes = Buffer.from(localText);
const devnetBytes = Buffer.from(devnetText);
const localStage = resolve(stage, 'crash_bankroll.localnet.json');
const devnetStage = resolve(stage, 'crash_bankroll.devnet.json');
writeFileSync(localStage, localBytes);
writeFileSync(devnetStage, devnetBytes);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sourcePaths = [
  'programs/crash_bankroll/src/lib.rs',
  'programs/crash_bankroll/Cargo.toml',
  'Cargo.lock',
  'Anchor.toml',
];
const manifest = {
  kind: 'source-only-v4-governance-play-devnet-candidate',
  programId: devnetId,
  elf: {
    path: 'target/devnet/staging-v4-governance/crash_bankroll.so',
    bytes: elf.length,
    sha256: sha256(elf),
  },
  generatedIdl: {
    path: 'target/devnet/staging-v4-governance/crash_bankroll.localnet.json',
    bytes: localBytes.length,
    sha256: sha256(localBytes),
  },
  devnetIdl: {
    path: 'target/devnet/staging-v4-governance/crash_bankroll.devnet.json',
    bytes: devnetBytes.length,
    sha256: sha256(devnetBytes),
    transformation: 'one exact root address substitution from generated localnet IDL',
  },
  sourceSha256: Object.fromEntries(sourcePaths.map((path) =>
    [path, sha256(readFileSync(resolve(root, path)))])),
};
writeFileSync(resolve(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
process.stdout.write(JSON.stringify(manifest, null, 2) + '\n');

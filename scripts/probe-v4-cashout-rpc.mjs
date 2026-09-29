/** Read-only latency probe for the two configured Devnet RPC providers.
 * It does not load keys, send transactions, or print private endpoint URLs. */
import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Connection, PublicKey } from '@solana/web3.js';

const root = resolve(import.meta.dirname, '..');
const program = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
const rounds = Number(process.argv[2] ?? '6');
assert.ok(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 30,
  'usage: node scripts/probe-v4-cashout-rpc.mjs [1..30]');

function privateRpc(name) {
  const path = resolve(root, 'target/devnet', name);
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0,
    `${name} must be owner-only`);
  const value = readFileSync(path, 'utf8').trim();
  let parsed;
  try { parsed = new URL(value); }
  catch { throw new Error(`${name} must be a private HTTPS URL`); }
  assert.ok(parsed.protocol === 'https:' && parsed.hostname &&
    !parsed.username && !parsed.password, `${name} must be a private HTTPS URL`);
  return { url: value, host: parsed.hostname.toLowerCase() };
}

const addresses = [privateRpc('private-rpc-url.txt'),
  privateRpc('private-audit-rpc-url.txt')];
assert.notEqual(addresses[0].host, addresses[1].host,
  'RPC providers must have distinct hostnames');
const rpcs = addresses.map(({ url }) => new Connection(url, {
  commitment: 'processed',
  fetch: (input, init = {}) => {
    const timeout = AbortSignal.timeout(12_000);
    return fetch(input, { ...init, signal: init.signal
      ? AbortSignal.any([init.signal, timeout]) : timeout });
  },
}));

const samples = [];
let stage = 'genesis';
async function timed(name, fn) {
  stage = name;
  const start = performance.now();
  const value = await fn();
  return { value, ms: Math.round(performance.now() - start) };
}
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (p) => sorted[Math.ceil(p * sorted.length) - 1];
  return { min: sorted[0], median: quantile(0.5), p95: quantile(0.95),
    max: sorted.at(-1) };
}
try {
  const genesis = await timed('genesis', () => Promise.all(rpcs.map((rpc) =>
    rpc.getGenesisHash())));
  assert.ok(genesis.value[0] === genesis.value[1] &&
    genesis.value[0] === 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  'RPC genesis differs from canonical Devnet');
  for (let i = 0; i < rounds; i++) {
    const startedAt = performance.now();
    const record = {};
    const deployment = await timed('finalized program batch', () =>
      Promise.all(rpcs.map((rpc) => rpc.getMultipleAccountsInfoAndContext(
        [program, programData], 'finalized'))));
    record.deploymentMs = deployment.ms;
    assert.ok(deployment.value.every((entry) => entry.value.length === 2 &&
      entry.value[0]?.executable && entry.value[1]?.data.length > 45),
    'deployment snapshot incomplete');
    const minimum = Math.max(...deployment.value.map((entry) => entry.context.slot));
    const accounts = await timed('processed program batch', () =>
      Promise.all(rpcs.map((rpc) => rpc.getMultipleAccountsInfoAndContext(
        [program, programData], { commitment: 'processed',
          minContextSlot: minimum }))));
    record.accountsMs = accounts.ms;
    assert.ok(accounts.value.every((entry) => entry.context.slot >= minimum),
      'processed account context precedes finalized deployment');
    record.accountSkew = Math.abs(accounts.value[0].context.slot -
      accounts.value[1].context.slot);
    const processed = await timed('processed tips', () => Promise.all(rpcs.map(
      async (rpc) => ({ slot: await rpc.getSlot('processed'),
        height: await rpc.getBlockHeight('processed') }))));
    record.processedMs = processed.ms;
    record.processedSkew = Math.abs(processed.value[0].slot -
      processed.value[1].slot);
    const finalized = await timed('finalized tips', () => Promise.all(rpcs.map(
      (rpc) => rpc.getSlot('finalized'))));
    record.finalizedMs = finalized.ms;
    record.finalizedSkew = Math.abs(finalized.value[0] - finalized.value[1]);
    const tip = Math.min(...finalized.value);
    const blocks = await timed('finalized produced list', () =>
      Promise.all(rpcs.map((rpc) => rpc.getBlocks(tip - 31, tip,
        'finalized'))));
    record.blocksMs = blocks.ms;
    assert.deepEqual(blocks.value[0], blocks.value[1],
      'finalized produced lists disagree');
    const selected = blocks.value[0].at(-1);
    assert.ok(Number.isSafeInteger(selected), 'no finalized produced block');
    const header = await timed('finalized block header', () =>
      Promise.all(rpcs.map((rpc) => rpc.getBlock(selected, {
        commitment: 'finalized', transactionDetails: 'none', rewards: false,
        maxSupportedTransactionVersion: 0 }))));
    record.headerMs = header.ms;
    assert.ok(header.value[0] && header.value[1] &&
      header.value[0].blockhash === header.value[1].blockhash,
    'finalized block headers disagree');
    record.readPathMs = Math.round(performance.now() - startedAt);
    samples.push(record);
  }
  const fields = ['readPathMs', 'deploymentMs', 'accountsMs',
    'processedMs', 'finalizedMs',
    'blocksMs', 'headerMs', 'accountSkew', 'processedSkew', 'finalizedSkew'];
  process.stdout.write(`${JSON.stringify({ readOnly: true, samples: rounds,
    genesisMs: genesis.ms,
    measurements: Object.fromEntries(fields.map((name) => [name,
      stats(samples.map((sample) => sample[name]))])) }, null, 2)}\n`);
} catch (error) {
  // Provider exceptions can embed credentials in endpoint URLs.
  process.stderr.write(`V4 cashout RPC probe failed during ${stage}; details redacted.\n`);
  process.exitCode = 1;
}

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
  disableRetryOnRateLimit: true,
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
    const hashes = await timed('fresh processed blockhash', () =>
      Promise.all(rpcs.map((rpc) => rpc.getLatestBlockhashAndContext({
        commitment: 'processed', minContextSlot: minimum }))));
    record.blockhashMs = hashes.ms;
    assert.ok(hashes.value.every((entry) =>
      Number.isSafeInteger(entry.context.slot) && entry.context.slot >= minimum &&
      Number.isSafeInteger(entry.value.lastValidBlockHeight) &&
      entry.value.lastValidBlockHeight > 0 &&
      typeof entry.value.blockhash === 'string'), 'blockhash evidence invalid');
    // This is feasibility evidence for a future original-hash witness. It
    // does not certify a caller's hash or authorize a production quote.
    record.hashPairMatched = hashes.value[0].value.blockhash ===
      hashes.value[1].value.blockhash &&
      hashes.value[0].value.lastValidBlockHeight ===
      hashes.value[1].value.lastValidBlockHeight;
    const processed = await timed('processed tips', () => Promise.all(rpcs.map(
      async (rpc) => {
        const [slot, height] = await Promise.all([
          rpc.getSlot('processed'), rpc.getBlockHeight('processed')]);
        return { slot, height };
      })));
    record.processedMs = processed.ms;
    assert.ok(processed.value.every((entry) =>
      Number.isSafeInteger(entry.slot) && entry.slot >= 0 &&
      Number.isSafeInteger(entry.height) && entry.height >= 0),
    'processed tip evidence invalid');
    record.processedSkew = Math.abs(processed.value[0].slot -
      processed.value[1].slot);
    record.heightSkew = Math.abs(processed.value[0].height - processed.value[1].height);
    const minimumTip = Math.max(...processed.value.map((entry) => entry.slot));
    const validity = await timed('fresh hash validity after tips', () =>
      Promise.all(rpcs.map((rpc) => rpc.isBlockhashValid(hashes.value[0].value.blockhash,
        { commitment: 'processed', minContextSlot: minimumTip }))));
    record.validityMs = validity.ms;
    assert.ok(validity.value.every((entry) =>
      Number.isSafeInteger(entry.context.slot) && typeof entry.value === 'boolean'),
    'validity evidence invalid');
    record.tipGatePassed = record.processedSkew <= 2 && record.heightSkew <= 2 &&
      processed.value.every((entry) => entry.slot >= Math.max(
        ...hashes.value.map((hash) => hash.context.slot)));
    record.validityGatePassed = validity.value.every((entry) =>
      entry.value && entry.context.slot >= minimumTip);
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
  const fields = ['readPathMs', 'deploymentMs', 'accountsMs', 'blockhashMs',
    'processedMs', 'validityMs', 'finalizedMs', 'blocksMs', 'headerMs',
    'accountSkew', 'processedSkew', 'heightSkew', 'finalizedSkew'];
  process.stdout.write(`${JSON.stringify({ readOnly: true, samples: rounds,
    scope: 'synthetic fresh-hash reads; excludes signed intent, receipt, fee, browser and inclusion',
    matchingHashExpiryPairs: samples.filter((sample) => sample.hashPairMatched).length,
    tipGatePasses: samples.filter((sample) => sample.tipGatePassed).length,
    validityGatePasses: samples.filter((sample) => sample.validityGatePassed).length,
    genesisMs: genesis.ms,
    measurements: Object.fromEntries(fields.map((name) => [name,
      stats(samples.map((sample) => sample[name]))])) }, null, 2)}\n`);
} catch (error) {
  // Provider exceptions can embed credentials in endpoint URLs.
  process.stderr.write(`V4 cashout RPC probe failed during ${stage}; details redacted.\n`);
  process.exitCode = 1;
}

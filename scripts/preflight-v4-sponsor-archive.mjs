/** Read-only V4 sponsor archival provider check. It never loads a signing key,
 * sends a transaction, or enables a V4 route. Private RPC URLs are not logged. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Connection, PublicKey } from '@solana/web3.js';

const root = resolve(import.meta.dirname, '..');
const mode = process.argv[2] ?? '--provider-only';
assert.ok(['--provider-only', '--release'].includes(mode) && process.argv.length <= 3,
  'usage: node scripts/preflight-v4-sponsor-archive.mjs [--provider-only|--release]');
const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const program = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const positive = (value) => Number.isSafeInteger(value) && value >= 0;
const canonicalJson = (value) => JSON.stringify(value, (_name, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0)) : item);
let phase = 'configuration';

function privateRpc(file) {
  const path = resolve(root, 'target/devnet', file);
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() &&
    (stat.mode & 0o077) === 0, `${file} must be owner-only`);
  const raw = readFileSync(path, 'utf8').trim();
  const url = new URL(raw);
  assert.equal(url.protocol, 'https:', `${file} must use HTTPS`);
  assert.ok(!url.username && !url.password && url.hostname,
    `${file} must have a hostname and no URL user credentials`);
  return { raw, host: url.hostname.toLowerCase() };
}
function client(url) {
  return new Connection(url, { commitment: 'finalized',
    fetch: (input, init = {}) => {
      const timeout = AbortSignal.timeout(12_000);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return fetch(input, { ...init, signal });
    },
  });
}
function checkedProgramPair(left, right) {
  const validate = (response) => {
    if (!positive(response.context.slot) || response.value.length !== 2) throw Error('account context incomplete');
    const [code, data] = response.value;
    if (!code?.executable || !code.owner.equals(loader) || code.data.length !== 36 ||
        code.data.readUInt32LE(0) !== 2 ||
        !code.data.subarray(4, 36).equals(programData.toBuffer()) ||
        !data || data.executable || !data.owner.equals(loader) ||
        data.data.length <= 45 || data.data.readUInt32LE(0) !== 3 ||
        data.data.readBigUInt64LE(4) > BigInt(response.context.slot)) {
      throw Error('program or ProgramData link differs');
    }
    return { code: code.data, data: data.data,
      deploymentSlot: Number(data.data.readBigUInt64LE(4)),
      programDataSha256: sha256(data.data) };
  };
  const a = validate(left), b = validate(right);
  if (!a.code.equals(b.code) || !a.data.equals(b.data) ||
      a.deploymentSlot !== b.deploymentSlot) throw Error('program deployment differs between providers');
  return a;
}
function blockDigest(block) {
  if (!block || !positive(block.blockHeight) || !positive(block.parentSlot) ||
      !Array.isArray(block.transactions)) throw Error('finalized block is incomplete');
  const transactions = block.transactions.map((item) => {
    if (!item.transaction?.signatures?.length || !item.transaction?.message ||
        !item.meta || item.meta.err === undefined || !positive(item.meta.fee)) {
      throw Error('finalized transaction is incomplete');
    }
    const message = item.transaction.message;
    return {
      signatures: item.transaction.signatures,
      recentBlockhash: message.recentBlockhash,
      accountKeys: message.accountKeys.map((entry) =>
        [entry.pubkey.toBase58(), entry.signer, entry.writable]),
      instructions: message.instructions.map((instruction) => [
        instruction.programId.toBase58(),
        'accounts' in instruction ? instruction.accounts.map((key) => key.toBase58()) : null,
        'data' in instruction ? instruction.data : canonicalJson(instruction.parsed),
      ]),
      err: item.meta.err, fee: item.meta.fee,
      preBalances: item.meta.preBalances, postBalances: item.meta.postBalances,
    };
  });
  return sha256(JSON.stringify({ blockhash: block.blockhash,
    previousBlockhash: block.previousBlockhash, parentSlot: block.parentSlot,
    blockHeight: block.blockHeight, transactions }));
}
async function matchedBlock(primary, audit, slot) {
  // Current Devnet blocks contain version 1 transactions. Incomplete provider
  // support must fail closed rather than silently omitting those transactions.
  const config = { commitment: 'finalized', maxSupportedTransactionVersion: 1,
    transactionDetails: 'full', rewards: false };
  const [one, two] = await Promise.all([
    primary.getParsedBlock(slot, config), audit.getParsedBlock(slot, config),
  ]);
  const a = blockDigest(one), b = blockDigest(two);
  if (a !== b) throw Error('finalized block differs between providers');
  return { slot, blockHeight: one.blockHeight,
    transactionCount: one.transactions.length, digest: a };
}
async function main() {
  const first = privateRpc('private-rpc-url.txt');
  const second = privateRpc('private-audit-rpc-url.txt');
  assert.notEqual(first.host, second.host, 'RPC providers must have distinct hostnames');
  const primary = client(first.raw), audit = client(second.raw);
  phase = 'cluster and program snapshot';
  const [genesisA, genesisB, heads, firstBlocks, accounts] = await Promise.all([
    primary.getGenesisHash(), audit.getGenesisHash(),
    Promise.all([primary.getSlot('finalized'), audit.getSlot('finalized')]),
    Promise.all([primary.getFirstAvailableBlock(), audit.getFirstAvailableBlock()]),
    Promise.all([primary, audit].map((rpc) =>
      rpc.getMultipleAccountsInfoAndContext([program, programData], 'finalized'))),
  ]);
  assert.equal(genesisA, genesis, 'primary is not canonical Devnet');
  assert.equal(genesisB, genesis, 'audit is not canonical Devnet');
  // This is a read-only capability sample, not an atomic cross-provider
  // snapshot. A few finalized slots of lag are acceptable; compare identical
  // historical windows below the slower provider's head.
  assert.ok(heads.every(positive) && Math.abs(heads[0] - heads[1]) <= 32,
    'finalized RPC heads are stale or disagree');
  const deployment = checkedProgramPair(accounts[0], accounts[1]);
  if (mode === '--release') {
    const pin = process.env.V4_SPONSOR_EXPECTED_PROGRAMDATA_SHA256?.toLowerCase();
    assert.match(pin ?? '', /^[0-9a-f]{64}$/,
      'release mode requires V4_SPONSOR_EXPECTED_PROGRAMDATA_SHA256');
    assert.equal(deployment.programDataSha256, pin,
      'deployed ProgramData differs from reviewed V4 release');
  }
  const commonHead = Math.min(...heads);
  const recentFrom = Math.max(0, commonHead - 32);
  const historicalFrom = Math.max(0, commonHead - 1_024);
  assert.ok(firstBlocks.every(positive) &&
    firstBlocks.every((slot) => slot <= historicalFrom),
    'one provider has already pruned the 1,024-slot recovery window');
  phase = 'produced-slot coverage';
  const [recentLists, historicalLists] = await Promise.all([
    Promise.all([primary, audit].map((rpc) =>
      rpc.getBlocks(recentFrom, commonHead, 'finalized'))),
    Promise.all([primary, audit].map((rpc) =>
      rpc.getBlocks(historicalFrom, Math.min(commonHead, historicalFrom + 32), 'finalized'))),
  ]);
  assert.deepEqual(recentLists[0], recentLists[1], 'recent produced slots differ');
  assert.deepEqual(historicalLists[0], historicalLists[1], 'historical produced slots differ');
  assert.ok(recentLists[0].length > 0 && historicalLists[0].length > 0,
    'one provider lacks produced blocks for read-only comparison');
  phase = 'full-block comparison';
  const recent = await matchedBlock(primary, audit, recentLists[0].at(-1));
  const historical = await matchedBlock(primary, audit, historicalLists[0][0]);
  process.stdout.write(`${JSON.stringify({
    mode, network: 'devnet', readOnly: true, providerHostsDistinct: true,
    finalizedHead: commonHead, finalizedHeadSkew: Math.abs(heads[0] - heads[1]),
    firstAvailableBlocks: firstBlocks,
    programId: program.toBase58(), programDataSha256: deployment.programDataSha256,
    deploymentSlot: deployment.deploymentSlot, recent, historical,
  }, null, 2)}\n`);
}
main().catch((error) => {
  const message = error instanceof Error ? error.message : '';
  const safe = error?.code === 'ENOENT'
    ? 'missing target/devnet/private-rpc-url.txt or target/devnet/private-audit-rpc-url.txt'
    : /^(?:usage:|RPC providers must|finalized RPC heads|one provider|recent produced|historical produced|primary is|audit is|program or ProgramData|program deployment|deployed ProgramData|release mode|finalized block|finalized transaction|.* must be owner-only|.* must use HTTPS|.* must have a hostname)/.test(message)
    ? message : `RPC evidence unavailable during ${phase}`;
  process.stderr.write(`V4 sponsor archive preflight: ${safe}\n`);
  process.exitCode = 1;
});

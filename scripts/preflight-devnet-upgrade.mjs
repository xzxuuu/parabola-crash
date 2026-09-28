import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { assertPairedUpgradeSnapshot } from './devnet-upgrade-snapshot.mjs';

// Read-only upgrade budget and quiescence check. A passing budget never
// authorizes an upgrade: the game must be paused and drained separately.
const requireReady = process.argv.length === 3 &&
  process.argv[2] === '--require-ready';
assert.ok(process.argv.length === 2 || requireReady,
  'usage: node scripts/preflight-devnet-upgrade.mjs [--require-ready]');
const root = resolve(import.meta.dirname, '..');
const privateRpcPath = resolve(root, 'target/devnet/private-rpc-url.txt');
const auditRpcPath = resolve(root, 'target/devnet/private-audit-rpc-url.txt');
const adminPath = resolve(root, 'target/devnet/admin.json');
const engineEnvPath = resolve(root, 'target/devnet/engine.env');
const candidatePath = process.env.DEVNET_CANDIDATE_ELF;
const expectedSha = process.env.DEVNET_CANDIDATE_SHA256?.toLowerCase();
const candidateIdlPath = process.env.DEVNET_CANDIDATE_IDL;
const expectedIdlSha = process.env.DEVNET_CANDIDATE_IDL_SHA256?.toLowerCase();
let phase = 'configuration';
assert.ok(candidatePath && /^[a-f0-9]{64}$/.test(expectedSha ?? ''),
  'set DEVNET_CANDIDATE_ELF and its reviewed DEVNET_CANDIDATE_SHA256');
assert.ok(candidateIdlPath && /^[a-f0-9]{64}$/.test(expectedIdlSha ?? ''),
  'set DEVNET_CANDIDATE_IDL and its reviewed DEVNET_CANDIDATE_IDL_SHA256');
for (const path of [privateRpcPath, auditRpcPath, adminPath, engineEnvPath]) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0,
    `private file must be an owner-only regular file: ${path}`);
}
const rpcUrl = readFileSync(privateRpcPath, 'utf8').trim();
const auditRpcUrl = readFileSync(auditRpcPath, 'utf8').trim();
function checkedEndpoint(raw) {
  try { return new URL(raw); }
  catch { throw new Error('private Devnet RPC URL is invalid'); }
}
const primaryEndpoint = checkedEndpoint(rpcUrl);
const auditEndpoint = checkedEndpoint(auditRpcUrl);
for (const endpoint of [primaryEndpoint, auditEndpoint]) {
  assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password,
    'Devnet RPC must use HTTPS without URL credentials');
}
assert.notEqual(primaryEndpoint.hostname, auditEndpoint.hostname,
  'upgrade preflight requires distinct RPC provider hosts');
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(adminPath, 'utf8')))).publicKey;
const program = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const vault = PublicKey.findProgramAddressSync([Buffer.from('vault')], program)[0];
const programData = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
const elf = readFileSync(resolve(candidatePath));
const candidateSha = createHash('sha256').update(elf).digest('hex');
assert.equal(candidateSha, expectedSha, 'candidate ELF differs from reviewed SHA-256');
const idlBytes = readFileSync(resolve(candidateIdlPath));
const candidateIdlSha = createHash('sha256').update(idlBytes).digest('hex');
assert.equal(candidateIdlSha, expectedIdlSha, 'candidate IDL differs from reviewed SHA-256');
const candidateIdl = JSON.parse(idlBytes.toString('utf8'));
assert.equal(candidateIdl.metadata?.name, 'crash_bankroll', 'candidate IDL is for a different program');
const candidateIdlAddress = new PublicKey(candidateIdl.address).toBase58();
assert.equal(candidateIdlAddress, program.toBase58(),
  'candidate IDL address is not the Devnet program');
assert.ok(Array.isArray(candidateIdl.instructions) && candidateIdl.instructions.length > 0,
  'candidate IDL has no instructions');
assert.ok(Array.isArray(candidateIdl.accounts) && candidateIdl.accounts.length > 0,
  'candidate IDL has no accounts');
const discriminatorKeys = new Set();
const instructionNames = new Set();
for (const instruction of candidateIdl.instructions) {
  assert.ok(typeof instruction.name === 'string' && instruction.name.length > 0,
    'candidate IDL has an unnamed instruction');
  assert.ok(!instructionNames.has(instruction.name), `duplicate IDL instruction: ${instruction.name}`);
  instructionNames.add(instruction.name);
  assert.ok(Array.isArray(instruction.discriminator) && instruction.discriminator.length === 8 &&
    instruction.discriminator.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255),
  `invalid IDL discriminator: ${instruction.name}`);
  const key = instruction.discriminator.join(',');
  assert.ok(!discriminatorKeys.has(key), `duplicate IDL discriminator: ${instruction.name}`);
  discriminatorKeys.add(key);
}
const pinnedProgramDataSha = /^ENGINE_PROGRAMDATA_SHA256=([a-f0-9]{64})$/m
  .exec(readFileSync(engineEnvPath, 'utf8'))?.[1];
assert.ok(pinnedProgramDataSha, 'engine ProgramData pin is missing');

async function main() {
  const client = (url) => new Connection(url, { commitment: 'finalized',
    disableRetryOnRateLimit: true,
    fetch: (input, init = {}) => {
      const timeout = AbortSignal.timeout(12_000);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return fetch(input, { ...init, signal });
    },
  });
  const connection = client(rpcUrl);
  const auditConnection = client(auditRpcUrl);
  const providers = [connection, auditConnection];
  phase = 'Devnet genesis';
  const genesis = await Promise.all(providers.map((rpc) => rpc.getGenesisHash()));
  assert.ok(genesis.every((value) => value === 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'),
    'both RPCs must be canonical Solana Devnet');
  const addresses = [program, programData, vault, admin];
  phase = 'finalized account and buffer-rent snapshot';
  const providerViews = await Promise.all(providers.map(async (rpc) => {
    const [snapshot, head, bufferRent] = await Promise.all([
      rpc.getMultipleAccountsInfoAndContext(addresses, 'finalized'),
      rpc.getSlot('finalized'),
      rpc.getMinimumBalanceForRentExemption(37 + elf.length, 'finalized'),
    ]);
    return { slot: snapshot.context.slot, head, accounts: snapshot.value,
      bufferRent };
  }));
  phase = 'paired account and program validation';
  const agreement = assertPairedUpgradeSnapshot(providerViews[0], providerViews[1]);
  assert.equal(providerViews[0].bufferRent, providerViews[1].bufferRent,
    'upgrade providers disagree on buffer rent');
  const { slot: snapshotSlot, accounts, bufferRent, head: currentSlot } = providerViews[0];
  const [programAccount, dataAccount, vaultAccount, adminAccount] = accounts;
  assert.ok(programAccount && dataAccount && vaultAccount && adminAccount,
    'program, ProgramData, vault, and funded admin must exist');
  assert.ok(adminAccount.owner.equals(SystemProgram.programId) &&
    !adminAccount.executable && adminAccount.data.length === 0,
  'upgrade admin must be a funded System wallet to pay upgrade rent');
  const balance = adminAccount.lamports;
  assert.ok(programAccount.owner.equals(loader) && programAccount.executable &&
    programAccount.data.length >= 36 && programAccount.data.readUInt32LE(0) === 2 &&
    programAccount.data.subarray(4, 36).equals(programData.toBuffer()), 'program loader linkage changed');
  assert.ok(dataAccount.owner.equals(loader) && dataAccount.data.length >= 45 &&
    dataAccount.data.readUInt32LE(0) === 3 && dataAccount.data[12] === 1 &&
    dataAccount.data.subarray(13, 45).equals(admin.toBuffer()), 'upgrade authority changed');
  const programDataSha = createHash('sha256').update(dataAccount.data).digest('hex');
  assert.equal(programDataSha, pinnedProgramDataSha, 'live program differs from engine pin');
  assert.ok(vaultAccount.owner.equals(program) && vaultAccount.data.length === 198 &&
    vaultAccount.data.subarray(0, 8).equals(createHash('sha256')
      .update('account:Vault').digest().subarray(0, 8)), 'vault layout changed');
  assert.ok(vaultAccount.data.subarray(8, 40).equals(admin.toBuffer()), 'vault admin changed');
  const unsettled = vaultAccount.data.readBigUInt64LE(160);
  const reserved = vaultAccount.data.readBigUInt64LE(168);
  const active = vaultAccount.data[194] === 1;
  const paused = vaultAccount.data[195] === 1;
  const existingCapacity = dataAccount.data.length - 45;
  const targetDataBytes = Math.max(dataAccount.data.length, 45 + elf.length + 10_240);
  phase = 'paired ProgramData rent quote';
  const targetRents = await Promise.all(providers.map((rpc) =>
    rpc.getMinimumBalanceForRentExemption(targetDataBytes, 'finalized')));
  assert.equal(targetRents[0], targetRents[1],
    'upgrade providers disagree on ProgramData rent');
  const targetRent = targetRents[0];
  const extensionRent = Math.max(0, targetRent - dataAccount.lamports);
  const txFeeReserve = 20_000_000;
  const temporaryRequired = bufferRent + extensionRent + txFeeReserve;
  const exposureClear = unsettled === 0n && reserved === 0n && !active;
  const budgetReady = balance >= temporaryRequired;
  const quiescent = paused && exposureClear;
  process.stdout.write(JSON.stringify({
    network: 'devnet', commitment: 'finalized', snapshotSlot,
    providerAgreement: agreement,
    finalizedHeadSlot: currentSlot, programId: program.toBase58(),
    admin: admin.toBase58(), adminBalanceLamports: balance,
    currentProgramDataSha256: programDataSha,
    candidateElfSha256: candidateSha, candidateElfBytes: elf.length,
    candidateIdlSha256: candidateIdlSha, candidateIdlBytes: idlBytes.length,
    candidateIdlInstructions: candidateIdl.instructions.length,
    candidateIdlAddress, candidateIdlAddressMatchesProgram: candidateIdlAddress === program.toBase58(),
    existingProgramCapacityBytes: existingCapacity,
    targetProgramCapacityBytes: targetDataBytes - 45,
    newBufferRentLamports: bufferRent,
    programDataRentTopUpLamports: extensionRent,
    transactionFeeReserveLamports: txFeeReserve,
    temporaryRequiredLamports: temporaryRequired,
    budgetSurplusLamports: balance - temporaryRequired,
    vault: { paused, active, unsettledStakesLamports: unsettled.toString(),
      reservedPayoutLamports: reserved.toString() },
    budgetReady, quiescent,
    resourceAndQuiescenceReady: budgetReady && quiescent,
  }, null, 2) + '\n');
  if (requireReady && (!budgetReady || !quiescent)) process.exitCode = 2;
}

main().catch(() => {
  // Provider exceptions can include credentialed URLs or fragments of API
  // tokens. Keep the operational phase, never the raw transport exception.
  process.stderr.write(`Devnet upgrade preflight failed during ${phase}; inspect private inputs and RPC evidence\n`);
  process.exitCode = 1;
});

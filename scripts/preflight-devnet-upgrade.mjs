import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';

// Read-only upgrade budget and quiescence check. A passing budget never
// authorizes an upgrade: the game must be paused and drained separately.
const root = resolve(import.meta.dirname, '..');
const privateRpcPath = resolve(root, 'target/devnet/private-rpc-url.txt');
const adminPath = resolve(root, 'target/devnet/admin.json');
const engineEnvPath = resolve(root, 'target/devnet/engine.env');
const candidatePath = process.env.DEVNET_CANDIDATE_ELF;
const expectedSha = process.env.DEVNET_CANDIDATE_SHA256?.toLowerCase();
const candidateIdlPath = process.env.DEVNET_CANDIDATE_IDL;
const expectedIdlSha = process.env.DEVNET_CANDIDATE_IDL_SHA256?.toLowerCase();
assert.ok(candidatePath && /^[a-f0-9]{64}$/.test(expectedSha ?? ''),
  'set DEVNET_CANDIDATE_ELF and its reviewed DEVNET_CANDIDATE_SHA256');
assert.ok(candidateIdlPath && /^[a-f0-9]{64}$/.test(expectedIdlSha ?? ''),
  'set DEVNET_CANDIDATE_IDL and its reviewed DEVNET_CANDIDATE_IDL_SHA256');
for (const path of [privateRpcPath, adminPath, engineEnvPath]) {
  assert.equal(statSync(path).mode & 0o077, 0, `private file must be owner-only: ${path}`);
}
const rpcUrl = readFileSync(privateRpcPath, 'utf8').trim();
assert.ok(/^https:\/\//.test(rpcUrl), 'Devnet RPC must use HTTPS');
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
  const connection = new Connection(rpcUrl, 'finalized');
  assert.equal(await connection.getGenesisHash(), 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    'RPC must be canonical Solana Devnet');
  const [{ context, value: accounts }, bufferRent, currentSlot] = await Promise.all([
    connection.getMultipleAccountsInfoAndContext([program, programData, vault, admin], 'finalized'),
    connection.getMinimumBalanceForRentExemption(37 + elf.length, 'finalized'),
    connection.getSlot('finalized'),
  ]);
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
  const targetRent = await connection.getMinimumBalanceForRentExemption(targetDataBytes, 'finalized');
  const extensionRent = Math.max(0, targetRent - dataAccount.lamports);
  const txFeeReserve = 20_000_000;
  const temporaryRequired = bufferRent + extensionRent + txFeeReserve;
  const exposureClear = unsettled === 0n && reserved === 0n && !active;
  process.stdout.write(JSON.stringify({
    network: 'devnet', commitment: 'finalized', snapshotSlot: context.slot,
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
    budgetReady: balance >= temporaryRequired,
    quiescent: paused && exposureClear,
  }, null, 2) + '\n');
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Devnet upgrade preflight failed: ${message.replaceAll(rpcUrl, '[RPC URL]')}\n`);
  process.exitCode = 1;
});

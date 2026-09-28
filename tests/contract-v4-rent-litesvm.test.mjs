import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FailedTransactionMetadata, LiteSVM } from 'litesvm';
import {
  AccountRole, address, appendTransactionMessageInstruction,
  createTransactionMessage, generateKeyPairSigner, lamports, pipe,
  setTransactionMessageFeePayerSigner, signTransactionMessageWithSigners,
} from '@solana/kit';
import { Keypair, PublicKey } from '@solana/web3.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest();
const fixtureProgram = '5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX';
const devnetProgram = '9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB';
const binaryPath = process.env.CONTRACT_TEST_BINARY_PATH ??
  fileURLToPath(new URL('../target/deploy/crash_bankroll.so', import.meta.url));
const expectedProgram = process.env.CONTRACT_TEST_PROGRAM_ID ?? fixtureProgram;
assert.equal(Boolean(process.env.CONTRACT_TEST_BINARY_PATH),
  Boolean(process.env.CONTRACT_TEST_PROGRAM_ID),
  'the placed program ID and binary must be selected together');
assert.ok(isAbsolute(binaryPath), 'the placed binary path must be absolute');
const candidateElf = process.env.CONTRACT_TEST_CANDIDATE_ELF;
const candidateSha256 = process.env.CONTRACT_TEST_CANDIDATE_SHA256;
const candidateProgramId = process.env.CONTRACT_TEST_CANDIDATE_PROGRAM_ID;
const hasCandidateConfig = [candidateElf, candidateSha256, candidateProgramId].some(Boolean);
if (hasCandidateConfig) {
  assert.ok(candidateElf && candidateSha256 && candidateProgramId,
    'candidate rent test requires ELF, SHA256, and PROGRAM_ID together');
  assert.ok(isAbsolute(candidateElf), 'candidate ELF must be an absolute path');
  assert.match(candidateSha256, /^[0-9a-f]{64}$/,
    'candidate SHA256 must be the exact lowercase hex digest');
}

const u64le = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

function settledSnapshot() {
  const statePath = process.env.CONTRACT_TEST_WARP_STATE_FILE;
  assert.ok(statePath, 'prepare-rent localnet phase must supply a settled account snapshot');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const binary = readFileSync(binaryPath);
  assert.equal(state.programId, expectedProgram);
  assert.equal(sha(binary).toString('hex'), state.programSha256,
    'the LiteSVM binary must equal the one used for localnet placement and settlement');
  const betData = Buffer.from(state.accountDataBase64, 'base64');
  assert.equal(betData.length, 298);
  assert.deepEqual(betData.subarray(0, 8), sha('account:PlayBetV4').subarray(0, 8));
  assert.equal(new PublicKey(betData.subarray(104, 136)).toBase58(), state.rentPayer);
  assert.equal(betData[296], 1, 'localnet snapshot must be settled');
  assert.equal(betData.readBigUInt64LE(288), BigInt(state.settledSlot));
  assert.equal(BigInt(state.retentionSlot), BigInt(state.settledSlot) + 216_000n);
  const program = new PublicKey(state.programId);
  const [roundZero] = PublicKey.findProgramAddressSync(
    [Buffer.from('round'), u64le(0)], program);
  assert.deepEqual(betData.subarray(8, 40), roundZero.toBuffer(),
    'the original settled bet must reference round 0 under the placed program');
  const [expectedBet, bump] = PublicKey.findProgramAddressSync([
    Buffer.from('play_bet_v4'), roundZero.toBuffer(), betData.subarray(40, 72),
  ], program);
  assert.equal(state.playBetV4, expectedBet.toBase58(),
    'snapshot must be the canonical PlayBetV4 PDA');
  assert.equal(betData[297], bump);
  const accountRent = BigInt(state.rentLamports);
  assert.ok(accountRent > 0n && accountRent < 100_000_000n);
  return { state, betData, accountRent };
}

async function verifyRentReturn({ state, betData, accountRent, programId, elfPath, betAddress }) {
  const svm = new LiteSVM();
  svm.addProgramFromFile(address(programId), elfPath);
  assert.ok(accountRent >= svm.minimumBalanceForRentExemption(298n));
  svm.setAccount({
    address: address(betAddress), data: betData, executable: false,
    lamports: lamports(accountRent), programAddress: address(programId),
    space: 298n,
  });
  const wrongRecipient = Keypair.generate().publicKey;
  svm.airdrop(address(state.rentPayer), lamports(1_000_000n));
  svm.airdrop(address(wrongRecipient.toBase58()), lamports(1_000_000n));
  const transactionPayer = await generateKeyPairSigner();
  svm.airdrop(transactionPayer.address, lamports(1_000_000_000n));
  const instructionData = sha('global:close_referral_play_bet_v4').subarray(0, 8);

  async function close(recipient) {
    const instruction = {
      programAddress: address(programId),
      accounts: [
        { address: address(betAddress), role: AccountRole.WRITABLE },
        { address: address(recipient), role: AccountRole.WRITABLE },
      ],
      data: instructionData,
    };
    const transaction = await pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayerSigner(transactionPayer, message),
      (message) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(message),
      (message) => appendTransactionMessageInstruction(instruction, message),
      (message) => signTransactionMessageWithSigners(message),
    );
    return svm.sendTransaction(transaction);
  }

  const sponsorBefore = svm.getBalance(address(state.rentPayer));
  svm.warpToSlot(BigInt(state.retentionSlot) - 1n);
  const early = await close(state.rentPayer);
  assert.ok(early instanceof FailedTransactionMetadata, 'early close must fail');
  assert.match(early.meta().logs().join('\n'), /PlayBetRetention/);
  assert.equal(svm.getBalance(address(state.rentPayer)), sponsorBefore);
  assert.equal(svm.getAccount(address(betAddress)).exists, true);

  svm.warpToSlot(BigInt(state.retentionSlot));
  svm.expireBlockhash();
  const wrong = await close(wrongRecipient.toBase58());
  assert.ok(wrong instanceof FailedTransactionMetadata, 'wrong rent recipient must fail');
  assert.match(wrong.meta().logs().join('\n'), /InvalidAuthority/);
  assert.equal(svm.getBalance(address(state.rentPayer)), sponsorBefore);

  svm.expireBlockhash();
  const valid = await close(state.rentPayer);
  if (valid instanceof FailedTransactionMetadata) {
    throw new Error(`retained bet close failed: ${valid.meta().logs().join(' | ')}`);
  }
  assert.equal(svm.getBalance(address(state.rentPayer)), sponsorBefore + accountRent,
    'the saved sponsor must receive exactly the settled account lamports');
  assert.equal(svm.getAccount(address(betAddress)).exists, false);
}

test('compiled V4 close returns the saved sponsor rent at the exact retention slot',
  { timeout: 90_000 }, async () => {
    const { state, betData, accountRent } = settledSnapshot();
    await verifyRentReturn({ state, betData, accountRent, programId: state.programId,
      elfPath: binaryPath, betAddress: state.playBetV4 });
  });

if (hasCandidateConfig) {
  test('staged Devnet-key V4 close returns the saved sponsor rent at the exact retention slot',
    { timeout: 90_000 }, async () => {
      const { state, betData: originalData, accountRent } = settledSnapshot();
      assert.equal(candidateProgramId, devnetProgram,
        'candidate path must exercise the pinned Devnet deployment program ID');
      const candidateProgram = new PublicKey(candidateProgramId);
      assert.equal(sha(readFileSync(candidateElf)).toString('hex'), candidateSha256,
        'candidate ELF must match the explicitly reviewed digest');
      const [candidateRound] = PublicKey.findProgramAddressSync(
        [Buffer.from('round'), u64le(0)], candidateProgram);
      const [candidateBet, candidateBump] = PublicKey.findProgramAddressSync([
        Buffer.from('play_bet_v4'), candidateRound.toBuffer(), originalData.subarray(40, 72),
      ], candidateProgram);
      const candidateData = Buffer.from(originalData);
      candidateRound.toBuffer().copy(candidateData, 8);
      candidateData[297] = candidateBump;
      const unchanged = Buffer.from(candidateData);
      originalData.subarray(8, 40).copy(unchanged, 8);
      unchanged[297] = originalData[297];
      assert.deepEqual(unchanged, originalData,
        'candidate fixture may change only the round key and PDA bump');
      assert.equal(new PublicKey(candidateData.subarray(8, 40)).toBase58(),
        candidateRound.toBase58());
      await verifyRentReturn({ state, betData: candidateData, accountRent,
        programId: candidateProgramId, elfPath: candidateElf,
        betAddress: candidateBet.toBase58() });
    });
}

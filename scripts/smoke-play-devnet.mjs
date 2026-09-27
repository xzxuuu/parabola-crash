/**
 * A deliberately narrow Devnet V2 smoke test. It never opens a round, places a
 * bet, cashes out, or touches LP shares. The only writes are one player-signed
 * PlayAccount funding/authorization, revocation, and withdrawal.
 *
 * Default: offline --dry-run. To send test-SOL transactions after the V2
 * upgrade is independently verified:
 *   DEVNET_PLAY_PROGRAMDATA_SHA256=<verified hash> \
 *     node scripts/smoke-play-devnet.mjs --run
 * If an RPC error interrupts the run, use --recover with the same fingerprint.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';

const root = resolve(import.meta.dirname, '..');
const mode = process.argv[2] || '--dry-run';
if (!['--dry-run', '--run', '--recover'].includes(mode) || process.argv.length > 3) {
  throw new Error('Usage: node scripts/smoke-play-devnet.mjs [--dry-run|--run|--recover]');
}
const rpcUrl = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const expectedGenesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const programId = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const upgradeAuthority = new PublicKey('BF4KEcYYFJ1BuenJXSEfByXSTNawR7UffTHWCE3L6pmK');
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const playerPath = resolve(root, 'target/devnet/player.json');
const binaryPath = resolve(root, 'target/devnet/build/crash_bankroll.so');
const journalPath = resolve(root, 'target/devnet/play-smoke.json');
const previewIdlPath = resolve(root, 'packages/idl/crash_bankroll.v2.preview.json');
const trackedIdlPath = resolve(root, 'packages/idl/crash_bankroll.json');
const deposit = 10_000_000n; // 0.01 Devnet SOL; below the referral campaign threshold.
const perBetCap = 10_000_000n;
const totalWagerCap = 20_000_000n;
const sessionSlots = 600n;
const minimumWallet = 50_000_000; // Fee and two new PDA rent buffers, plus the test deposit.
const minimumRecoveryWallet = 100_000; // Enough for owner-signed revoke and withdrawal fees.
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bn = (value) => new anchor.BN(value.toString());
const log = (message) => process.stderr.write(`[play smoke] ${message}\n`);

function checkedRpcUrl() {
  const url = new URL(rpcUrl);
  assert.ok(['http:', 'https:'].includes(url.protocol), 'RPC must use HTTP(S)');
  assert.ok(url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
    'non-loopback RPC must use HTTPS');
  return url;
}

function privatePlayer() {
  assert.equal(statSync(playerPath).mode & 0o077, 0, 'target/devnet/player.json must have mode 0600');
  const player = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(playerPath, 'utf8'))));
  assert.ok(!player.publicKey.equals(upgradeAuthority), 'smoke player cannot be the deployment admin');
  return player;
}

function readV2Idl(requireTracked) {
  const preview = JSON.parse(readFileSync(previewIdlPath, 'utf8'));
  const required = [
    ['fund_and_authorize_play', ['play', 'session', 'owner', 'system_program'],
      ['amount:u64', 'delegate:pubkey', 'expires_at_slot:u64', 'max_stake:u64', 'max_cumulative_stake:u64'],
      [238, 199, 245, 76, 79, 193, 56, 178]],
    ['revoke_play_session', ['session', 'owner'], [], [217, 179, 199, 42, 232, 246, 84, 118]],
    ['withdraw_play', ['play', 'owner'], ['amount:u64'], [198, 28, 206, 56, 205, 90, 164, 242]],
  ];
  for (const [name, accounts, args, discriminator] of required) {
    const instruction = preview.instructions.find((entry) => entry.name === name);
    assert.ok(instruction, `V2 preview IDL lacks ${name}`);
    assert.deepEqual(instruction.accounts.map((entry) => entry.name), accounts,
      `V2 preview IDL has an unexpected ${name} account layout`);
    assert.deepEqual(instruction.args.map((entry) => `${entry.name}:${String(entry.type)}`), args,
      `V2 preview IDL has an unexpected ${name} argument layout`);
    assert.deepEqual(instruction.discriminator, discriminator,
      `V2 preview IDL has an unexpected ${name} discriminator`);
  }
  for (const name of ['PlayAccount', 'PlaySession']) {
    assert.ok(preview.accounts.some((entry) => entry.name === name), `V2 preview IDL lacks ${name}`);
  }
  if (requireTracked) {
    const tracked = JSON.parse(readFileSync(trackedIdlPath, 'utf8'));
    // Address is rebound only after the deployed binary is fingerprinted. The
    // public IDL must otherwise be the exact reviewed V2 artifact.
    assert.deepEqual({ ...tracked, address: '' }, { ...preview, address: '' },
      'tracked public IDL is not the reviewed V2 IDL');
  }
  return { ...preview, address: programId.toBase58() };
}

function pda(seed, owner) {
  return PublicKey.findProgramAddressSync([Buffer.from(seed), owner.toBuffer()], programId)[0];
}

function readJournal(player, play, session) {
  const value = JSON.parse(readFileSync(journalPath, 'utf8'));
  assert.equal(value.cluster, 'devnet');
  assert.equal(value.programId, programId.toBase58());
  assert.equal(value.player, player.publicKey.toBase58());
  assert.equal(value.play, play.toBase58());
  assert.equal(value.session, session.toBase58());
  assert.equal(value.depositLamports, deposit.toString());
  assert.ok(typeof value.delegate === 'string' && new PublicKey(value.delegate), 'journal delegate is invalid');
  return value;
}

function saveJournal(value, exclusive = false) {
  mkdirSync(resolve(root, 'target/devnet'), { recursive: true, mode: 0o700 });
  if (exclusive) {
    writeFileSync(journalPath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } else {
    const temporary = `${journalPath}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, journalPath);
  }
}

async function verifiedProgram(connection, expectedFingerprint) {
  assert.match(expectedFingerprint, /^[0-9a-f]{64}$/, 'set DEVNET_PLAY_PROGRAMDATA_SHA256 to the finalized V2 ProgramData hash');
  assert.equal(await connection.getGenesisHash(), expectedGenesis, 'RPC genesis must be canonical Devnet');
  const executable = await connection.getAccountInfo(programId, 'finalized');
  assert.ok(executable?.executable && executable.owner.equals(loader), 'Devnet program is not upgradeable-loader executable');
  assert.equal(executable.data.readUInt32LE(0), 2, 'program account has an unexpected layout');
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
  assert.deepEqual(executable.data.subarray(4, 36), programData.toBuffer(), 'program does not point to the expected ProgramData PDA');
  const account = await connection.getAccountInfo(programData, 'finalized');
  assert.ok(account && account.owner.equals(loader) && !account.executable, 'ProgramData is missing or has an unexpected owner');
  assert.equal(account.data.readUInt32LE(0), 3, 'ProgramData account has an unexpected layout');
  assert.equal(account.data[12], 1, 'ProgramData has no upgrade authority');
  assert.deepEqual(account.data.subarray(13, 45), upgradeAuthority.toBuffer(), 'Devnet upgrade authority changed');
  assert.equal(sha256(account.data), expectedFingerprint, 'deployed ProgramData fingerprint differs from reviewed V2 release');
  const binary = readFileSync(binaryPath);
  const deployedBytes = account.data.subarray(45);
  assert.ok(deployedBytes.length >= binary.length && deployedBytes.subarray(0, binary.length).equals(binary),
    'deployed V2 ELF differs from local Devnet build');
  assert.ok(deployedBytes.subarray(binary.length).every((byte) => byte === 0), 'ProgramData tail is not zero-filled');
  return { fingerprint: expectedFingerprint, elfSha256: sha256(binary) };
}

async function readAccounts(connection, program, player, play, session) {
  const [playInfo, sessionInfo] = await Promise.all([
    connection.getAccountInfo(play, 'finalized'), connection.getAccountInfo(session, 'finalized'),
  ]);
  for (const [name, info] of [['PlayAccount', playInfo], ['PlaySession', sessionInfo]]) {
    if (info) assert.ok(info.owner.equals(programId) && !info.executable, `${name} has an unexpected owner`);
  }
  // Program normalizes IDL account names to camelCase internally; its coder
  // also exposes camelCase field names. BorshAccountsCoder constructed from
  // the raw IDL would instead use the original PascalCase/snake_case names.
  const playState = playInfo ? program.coder.accounts.decode('playAccount', playInfo.data) : null;
  const sessionState = sessionInfo ? program.coder.accounts.decode('playSession', sessionInfo.data) : null;
  if (playState) {
    assert.ok(playState.owner.equals(player.publicKey), 'PlayAccount belongs to another wallet');
    assert.ok(BigInt(playState.balance.toString()) >= 0n, 'invalid PlayAccount balance');
    const rent = await connection.getMinimumBalanceForRentExemption(playInfo.data.length, 'finalized');
    assert.ok(BigInt(playInfo.lamports) >= BigInt(rent) + BigInt(playState.balance.toString()),
      'PlayAccount lamports do not cover its spendable balance plus rent');
  }
  if (sessionState) assert.ok(sessionState.owner.equals(player.publicKey), 'PlaySession belongs to another wallet');
  return { playState, sessionState };
}

async function finalizedState(connection, program, player, play, session, check) {
  const deadline = Date.now() + 50_000;
  let last;
  while (Date.now() < deadline) {
    try {
      const state = await readAccounts(connection, program, player, play, session);
      if (check(state)) return state;
    } catch (error) { last = error; }
    await delay(1_000);
  }
  throw new Error(`expected finalized PlayAccount state was not observed${last ? `: ${last.message}` : ''}`);
}

async function sendOwnerMethod(connection, program, player, method, label, journal) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('finalized');
  const tx = await method.transaction();
  assert.equal(tx.instructions.length, 1, `${label} must have exactly one instruction`);
  assert.ok(tx.instructions[0].programId.equals(programId), `${label} must invoke only the V2 game program`);
  tx.feePayer = player.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(player);
  const signature = bs58.encode(tx.signature);
  journal.actions[label] = { signature, lastValidBlockHeight, state: 'signed' };
  saveJournal(journal);
  const raw = tx.serialize();
  try {
    const returned = await connection.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 2 });
    assert.equal(returned, signature, 'RPC returned a different transaction signature');
  } catch (error) {
    // A timeout can occur after broadcast. Never create a second transaction
    // with a new blockhash on the same run; reconcile by this exact signature.
    log(`${label} broadcast returned ${String(error)}; checking the signed signature`);
  }
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (status?.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(status.err)}`);
      if (status?.confirmationStatus === 'finalized') {
        journal.actions[label].state = 'finalized';
        saveJournal(journal);
        return signature;
      }
    } catch (error) {
      if (/failed on-chain/.test(String(error))) throw error;
    }
    await delay(1_000);
  }
  throw new Error(`${label} has an unknown outcome. Inspect signature ${signature} and run --recover; no new signature was created.`);
}

async function main() {
  checkedRpcUrl();
  const idl = readV2Idl(mode !== '--dry-run');
  if (mode === '--dry-run') {
    let trackedV2IdlReady = true;
    try { readV2Idl(true); }
    catch { trackedV2IdlReady = false; }
    process.stdout.write(JSON.stringify({
      mode: 'offline dry-run', network: 'devnet', programId: programId.toBase58(),
      trackedV2IdlReady,
      actions: ['fund_and_authorize_play', 'revoke_play_session', 'withdraw_play'],
      depositLamports: deposit.toString(), perBetCapLamports: perBetCap.toString(),
      totalWagerCapLamports: totalWagerCap.toString(), sessionSlots: sessionSlots.toString(),
      referralThresholdExcluded: true, placesBet: false, touchesHouseVault: false,
    }, null, 2) + '\n');
    return;
  }

  const fingerprint = process.env.DEVNET_PLAY_PROGRAMDATA_SHA256?.toLowerCase() || '';
  const connection = new Connection(rpcUrl, { commitment: 'finalized', disableRetryOnRateLimit: true });
  const release = await verifiedProgram(connection, fingerprint);
  const player = privatePlayer();
  const play = pda('play', player.publicKey);
  const session = pda('play_session', player.publicKey);
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(player), {
    commitment: 'finalized', preflightCommitment: 'confirmed',
  });
  const program = new anchor.Program(idl, provider);
  const startingWallet = await connection.getBalance(player.publicKey, 'finalized');
  assert.ok(startingWallet >= (mode === '--run' ? minimumWallet : minimumRecoveryWallet),
    mode === '--run'
      ? 'disposable Devnet player needs at least 0.05 test SOL for deposit, account rents and fees'
      : 'disposable Devnet player needs test SOL to pay recovery transaction fees');
  const initial = await readAccounts(connection, program, player, play, session);
  let journal;
  if (mode === '--run') {
    assert.ok(!existsSync(journalPath), 'a previous smoke journal exists; inspect it or use --recover first');
    assert.equal(initial.playState, null, 'first-deposit smoke requires a fresh player PlayAccount');
    assert.equal(initial.sessionState, null, 'first-deposit smoke requires a fresh player PlaySession');
    const delegate = Keypair.generate(); // Never persisted, exported, funded, or sent to the relay.
    const observedSlot = BigInt(await connection.getSlot('finalized'));
    journal = {
      cluster: 'devnet', programId: programId.toBase58(), player: player.publicKey.toBase58(),
      play: play.toBase58(), session: session.toBase58(), delegate: delegate.publicKey.toBase58(),
      depositLamports: deposit.toString(), release, actions: {}, complete: false,
    };
    saveJournal(journal, true);
    const signature = await sendOwnerMethod(connection, program, player,
      program.methods.fundAndAuthorizePlay(bn(deposit), delegate.publicKey,
        bn(observedSlot + sessionSlots), bn(perBetCap), bn(totalWagerCap))
        .accountsStrict({ play, session, owner: player.publicKey, systemProgram: SystemProgram.programId }),
      'fund_and_authorize_play', journal);
    log(`0.01 test SOL PlayAccount funding finalized: ${signature}`);
  } else {
    assert.ok(existsSync(journalPath), 'no prior smoke journal exists for recovery');
    journal = readJournal(player, play, session);
    assert.deepEqual(journal.release, release, 'journal release differs from current deployed V2 fingerprint');
  }

  const funded = await finalizedState(connection, program, player, play, session,
    ({ playState, sessionState }) => Boolean(playState && sessionState));
  assert.equal(BigInt(funded.playState.depositCount.toString()), 1n, 'smoke wallet must have exactly one deposit');
  assert.equal(BigInt(funded.playState.totalFunded.toString()), deposit, 'smoke wallet funding history changed');
  assert.equal(BigInt(funded.playState.firstDepositAmount.toString()), deposit, 'first deposit differs from smoke amount');
  assert.ok(funded.sessionState.delegate.equals(new PublicKey(journal.delegate)), 'smoke delegate was replaced');
  assert.ok([0n, deposit].includes(BigInt(funded.playState.balance.toString())),
    'smoke balance changed outside this script; refusing to withdraw it');

  if (funded.sessionState.active) {
    const signature = await sendOwnerMethod(connection, program, player,
      program.methods.revokePlaySession().accountsStrict({ session, owner: player.publicKey }),
      'revoke_play_session', journal);
    await finalizedState(connection, program, player, play, session,
      ({ sessionState }) => sessionState?.active === false);
    log(`session revocation finalized: ${signature}`);
  }

  const beforeWithdraw = await readAccounts(connection, program, player, play, session);
  const available = BigInt(beforeWithdraw.playState.balance.toString());
  if (available === deposit) {
    const signature = await sendOwnerMethod(connection, program, player,
      program.methods.withdrawPlay(bn(deposit)).accountsStrict({ play, owner: player.publicKey }),
      'withdraw_play', journal);
    await finalizedState(connection, program, player, play, session,
      ({ playState }) => BigInt(playState.balance.toString()) === 0n);
    log(`0.01 test SOL available principal withdrawal finalized: ${signature}`);
  } else assert.equal(available, 0n, 'unexpected partial PlayAccount balance');

  const final = await readAccounts(connection, program, player, play, session);
  assert.equal(BigInt(final.playState.balance.toString()), 0n, 'PlayAccount available balance did not return to zero');
  assert.equal(final.sessionState.active, false, 'session is still active');
  journal.complete = true;
  saveJournal(journal);
  process.stdout.write(JSON.stringify({
    mode: mode.slice(2), network: 'devnet', release, player: player.publicKey.toBase58(),
    play: play.toBase58(), session: session.toBase58(),
    initialWalletLamports: startingWallet, finalWalletLamports: await connection.getBalance(player.publicKey, 'finalized'),
    finalSpendablePlayLamports: '0', sessionActive: false, actions: journal.actions,
    note: 'The program-owned PlayAccount and PlaySession retain their rent deposits after withdrawal.',
  }, null, 2) + '\n');
}

main().catch((error) => {
  process.stderr.write(`play Devnet smoke failed: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});

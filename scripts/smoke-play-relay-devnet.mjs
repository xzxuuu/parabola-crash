/**
 * One bounded, real Devnet Play Balance bet through the local sponsor relay.
 * The owner wallet approves a 0.01 test-SOL deposit/session, then the ephemeral
 * delegate signs one bet and one cashout request without further wallet signing.
 * A losing or missed cashout can consume the 0.01 test SOL. The relay pays fees.
 *
 * Default is offline. Set DEVNET_PLAY_PROGRAMDATA_SHA256 to the independently
 * checked full ProgramData hash and run --run. --recover revokes the last session
 * and withdraws its available Play Balance after any bet has settled.
 * Never put the private RPC URL or a secret key on the command line.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';

const root = resolve(import.meta.dirname, '..');
const mode = process.argv[2] || '--dry-run';
assert.ok(['--dry-run', '--run', '--recover'].includes(mode) && process.argv.length <= 3,
  'usage: node scripts/smoke-play-relay-devnet.mjs [--dry-run|--run|--recover]');
const programId = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const admin = new PublicKey('BF4KEcYYFJ1BuenJXSEfByXSTNawR7UffTHWCE3L6pmK');
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const relayUrl = 'http://127.0.0.1:8788';
const amount = 10_000_000n;
const capBps = 65_200;
const sessionSlots = 1_800n;
const journalPath = resolve(root, 'target/devnet/play-relay-smoke.json');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bn = (value) => new anchor.BN(value.toString());
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const log = (message) => process.stderr.write(`[play relay smoke] ${message}\n`);

function saveJournal(value, exclusive = false) {
  mkdirSync(resolve(root, 'target/devnet'), { recursive: true, mode: 0o700 });
  if (exclusive) writeFileSync(journalPath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  else {
    const temp = `${journalPath}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, journalPath);
  }
}

function readPrivate(path) {
  assert.equal(statSync(path).mode & 0o077, 0, `${path} must be owner-only`);
  return readFileSync(path, 'utf8').trim();
}

function cleanRpcUrl() {
  const raw = process.env.DEVNET_RPC_URL || readPrivate(resolve(root, 'target/devnet/private-rpc-url.txt'));
  const url = new URL(raw);
  assert.ok(url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)),
  'Devnet RPC must use HTTPS or loopback HTTP');
  return raw;
}

async function verifyDeployment(connection) {
  const expected = process.env.DEVNET_PLAY_PROGRAMDATA_SHA256?.toLowerCase();
  assert.match(expected || '', /^[a-f0-9]{64}$/, 'provide the reviewed full ProgramData SHA-256');
  assert.equal(await connection.getGenesisHash(), genesis, 'RPC is not canonical Devnet');
  const program = await connection.getAccountInfo(programId, 'finalized');
  assert.ok(program?.executable && program.owner.equals(loader) && program.data.readUInt32LE(0) === 2,
    'program deployment is unexpected');
  // The ProgramData PDA is derived from the loader, not from the game program.
  const expectedData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
  assert.deepEqual(program.data.subarray(4, 36), expectedData.toBuffer(), 'ProgramData pointer changed');
  const account = await connection.getAccountInfo(expectedData, 'finalized');
  assert.ok(account && account.owner.equals(loader) && account.data.readUInt32LE(0) === 3,
    'ProgramData account is unexpected');
  assert.equal(account.data[12], 1, 'upgrade authority is absent');
  assert.deepEqual(account.data.subarray(13, 45), admin.toBuffer(), 'upgrade authority changed');
  assert.equal(sha256(account.data), expected, 'deployed release fingerprint changed');
  const elf = readFileSync(resolve(root, 'target/devnet/build/crash_bankroll.so'));
  assert.deepEqual(account.data.subarray(45, 45 + elf.length), elf, 'local ELF differs from deployed release');
  assert.ok(account.data.subarray(45 + elf.length).every((byte) => byte === 0), 'ProgramData tail is not empty');
  return expected;
}

async function relay(path, body) {
  const response = await fetch(`${relayUrl}${path}`, {
    ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(8_000), cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`relay ${path} returned ${response.status}: ${String(result.error || 'unknown error')}`);
  return result;
}

async function readAccount(connection, program, address, type, commitment = 'confirmed') {
  const info = await connection.getAccountInfo(address, commitment);
  if (!info) return null;
  assert.ok(info.owner.equals(programId) && !info.executable, `${type} owner is unexpected`);
  return program.coder.accounts.decode(type, info.data);
}

async function signedOwnerMethod(connection, program, player, method, label, journal) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('finalized');
  const tx = await method.transaction();
  assert.equal(tx.instructions.length, 1, `${label} must contain exactly one instruction`);
  assert.ok(tx.instructions[0].programId.equals(programId), `${label} must invoke only the game program`);
  tx.feePayer = player.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(player);
  const signature = bs58.encode(tx.signature);
  journal.actions[label] = signature;
  saveJournal(journal);
  try {
    const sent = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 2 });
    assert.equal(sent, signature, 'RPC returned a different signature');
  } catch { log(`${label} broadcast is ambiguous; checking the original signature`); }
  const deadline = Date.now() + 65_000;
  while (Date.now() < deadline) {
    try {
      const status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (status?.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(status.err)}`);
      if (status?.confirmationStatus === 'finalized') return signature;
    } catch (error) {
      if (String(error).includes('failed on-chain')) throw error;
    }
    await delay(1_000);
  }
  throw new Error(`${label} has unknown inclusion; inspect ${signature} before re-running`);
}

async function waitForSignature(connection, signature, label, timeout = 55_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (status?.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(status.err)}`);
      if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return;
    } catch (error) {
      if (String(error).includes('failed on-chain')) throw error;
    }
    await delay(600);
  }
  throw new Error(`${label} inclusion is unknown; inspect ${signature}`);
}

async function submitSponsored(delegate, sponsor, owner, action, method, journal) {
  const tx = await method.transaction();
  assert.equal(tx.instructions.length, 1, 'sponsored action must contain one game instruction');
  const block = await relay('/api/play/blockhash');
  assert.ok(typeof block.blockhash === 'string' && Number.isSafeInteger(block.lastValidBlockHeight),
    'relay blockhash response is invalid');
  tx.feePayer = sponsor;
  tx.recentBlockhash = block.blockhash;
  tx.partialSign(delegate);
  const body = { action, owner: owner.toBase58(),
    transactionBase64: tx.serialize({ requireAllSignatures: false, verifySignatures: true }).toString('base64'),
    lastValidBlockHeight: block.lastValidBlockHeight };
  const result = await relay('/api/play/submit', body);
  assert.ok(typeof result.signature === 'string' && result.lastValidBlockHeight === block.lastValidBlockHeight,
    'relay returned an invalid signature receipt');
  journal.actions[action] = result.signature;
  saveJournal(journal);
  return result.signature;
}

async function findBettingRound(connection, program, vault, journal) {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const state = await relay('/api/state');
    const round = state.round;
    if (state.status === 'ok' && round?.phase === 'betting' && round.onChain === true &&
        /^\d+$/.test(round.id) && /^\d+$/.test(round.startSlot) &&
        Number.isSafeInteger(Number(state.currentSlot)) &&
        BigInt(round.startSlot) - BigInt(state.currentSlot) >= 25n) {
      const id = BigInt(round.id);
      const idBytes = Buffer.alloc(8); idBytes.writeBigUInt64LE(id);
      const address = pda(Buffer.from('round'), idBytes);
      assert.equal(round.roundAddress, address.toBase58(), 'engine round address differs from PDA');
      const [chainVault, chainRound, slot] = await Promise.all([
        readAccount(connection, program, vault, 'vault'),
        readAccount(connection, program, address, 'round'),
        connection.getSlot('confirmed'),
      ]);
      if (chainVault && chainRound && chainVault.active && !chainVault.paused &&
          chainVault.activeRoundId.toString() === round.id &&
          chainRound.id.toString() === round.id && chainRound.state === 0 &&
          Number(chainRound.startSlot.toString()) - slot >= 12) {
        journal.roundId = round.id;
        journal.roundAddress = address.toBase58();
        saveJournal(journal);
        return { address, id, startSlot: BigInt(round.startSlot), endSlot: BigInt(round.endSlot) };
      }
    }
    await delay(800);
  }
  throw new Error('no safe Devnet betting window opened within four minutes');
}

async function cleanup(connection, program, player, play, session, journal) {
  let sessionState = await readAccount(connection, program, session, 'playSession', 'finalized');
  if (sessionState?.active) {
    const signature = await signedOwnerMethod(connection, program, player,
      program.methods.revokePlaySession().accountsStrict({ session, owner: player.publicKey }),
      'revoke', journal);
    log(`session revoked: ${signature}`);
  }
  sessionState = await readAccount(connection, program, session, 'playSession', 'finalized');
  assert.equal(sessionState?.active, false, 'session remains active');
  const playState = await readAccount(connection, program, play, 'playAccount', 'finalized');
  const balance = BigInt(playState?.balance.toString() || 0);
  if (balance > 0n) {
    const signature = await signedOwnerMethod(connection, program, player,
      program.methods.withdrawPlay(bn(balance)).accountsStrict({ play, owner: player.publicKey }),
      'withdraw', journal);
    log(`available Play Balance withdrawn: ${signature}`);
  }
  const after = await readAccount(connection, program, play, 'playAccount', 'finalized');
  assert.equal(after?.balance.toString(), '0', 'spendable Play Balance remains');
  journal.complete = true;
  saveJournal(journal);
}

async function main() {
  if (mode === '--dry-run') {
    console.log(JSON.stringify({ mode: 'offline', network: 'devnet', stakeLamports: amount.toString(),
      maximumCashoutBps: capBps, oneBetOnly: true,
      steps: ['owner fund and authorize', 'delegate bet via sponsor', 'delegate cashout via sponsor',
        'automatic settlement', 'owner revoke and withdraw'] }, null, 2));
    return;
  }
  const connection = new Connection(cleanRpcUrl(), { commitment: 'confirmed', disableRetryOnRateLimit: true });
  const fingerprint = await verifyDeployment(connection);
  const player = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readPrivate(resolve(root, 'target/devnet/player.json')))));
  assert.ok(!player.publicKey.equals(admin), 'deployment admin may not be the smoke player');
  const play = pda(Buffer.from('play'), player.publicKey.toBuffer());
  const session = pda(Buffer.from('play_session'), player.publicKey.toBuffer());
  const vault = pda(Buffer.from('vault'));
  const idl = JSON.parse(readFileSync(resolve(root, 'packages/idl/crash_bankroll.json'), 'utf8'));
  const reviewed = JSON.parse(readFileSync(resolve(root, 'packages/idl/crash_bankroll.v2.preview.json'), 'utf8'));
  assert.deepEqual({ ...idl, address: '' }, { ...reviewed, address: '' },
    'tracked IDL differs from the reviewed V2 ABI');
  // The public IDL retains the localnet fixture address; the deployed bytes
  // and program account above provide the independent Devnet binding.
  idl.address = programId.toBase58();
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(player),
    { commitment: 'confirmed', preflightCommitment: 'confirmed' });
  const program = new anchor.Program(idl, provider);
  if (mode === '--run' && existsSync(journalPath)) {
    const prior = JSON.parse(readPrivate(journalPath));
    assert.equal(prior.complete, true, 'prior play relay smoke is incomplete; recover it first');
    renameSync(journalPath, `${journalPath}.${Date.now()}.complete`);
  }
  const journal = mode === '--recover' ? JSON.parse(readPrivate(journalPath)) : {
    network: 'devnet', fingerprint, player: player.publicKey.toBase58(),
    play: play.toBase58(), session: session.toBase58(),
    stakeLamports: amount.toString(), actions: {}, complete: false,
  };
  assert.equal(journal.fingerprint, fingerprint, 'journal release differs from deployed release');
  assert.equal(journal.player, player.publicKey.toBase58(), 'journal belongs to another player');
  assert.equal(journal.play, play.toBase58(), 'journal PlayAccount differs');
  assert.equal(journal.session, session.toBase58(), 'journal PlaySession differs');
  if (mode === '--recover') {
    if (journal.roundAddress) {
      const roundAddress = new PublicKey(journal.roundAddress);
      const betAddress = pda(Buffer.from('play_bet'), roundAddress.toBuffer(), player.publicKey.toBuffer());
      const bet = await readAccount(connection, program, betAddress, 'playBet', 'finalized');
      if (!bet && journal.actions.place) {
        const status = (await connection.getSignatureStatuses([journal.actions.place], { searchTransactionHistory: true })).value[0];
        assert.ok(status?.confirmationStatus === 'finalized' && status.err,
          'placed bet is absent but its signed transaction has no finalized failure; recovery is unsafe');
      }
      if (!bet && !journal.actions.place) {
        const round = await readAccount(connection, program, roundAddress, 'round', 'finalized');
        assert.ok(round && round.state !== 0,
          'a round was selected but bet submission outcome is unknown; wait until the round closes');
      }
      assert.ok(!bet || bet.settled, 'PlayBet is unresolved; wait for automatic settlement before recovery');
    }
    await cleanup(connection, program, player, play, session, journal);
    console.log(JSON.stringify({ mode: 'recover', complete: true, actions: journal.actions }, null, 2));
    return;
  }
  assert.ok(!existsSync(journalPath), 'prior play relay smoke journal exists; inspect or recover it first');
  const caps = await relay('/api/play/capabilities');
  assert.ok(caps.enabled === true && caps.programId === programId.toBase58() && caps.genesisHash === genesis,
    'Play Relay is not enabled for the verified Devnet program');
  const sponsor = new PublicKey(caps.sponsor);
  assert.ok(!sponsor.equals(player.publicKey), 'sponsor must be separate from the player');
  journal.sponsor = sponsor.toBase58();
  assert.ok((await connection.getBalance(player.publicKey, 'finalized')) >= 30_000_000,
    'disposable player needs at least 0.03 test SOL');
  const [initialPlay, initialSession] = await Promise.all([
    readAccount(connection, program, play, 'playAccount', 'finalized'),
    readAccount(connection, program, session, 'playSession', 'finalized'),
  ]);
  assert.equal(initialPlay?.balance.toString() || '0', '0', 'pre-existing Play Balance must be zero');
  assert.ok(!initialSession?.active, 'pre-existing PlaySession must be inactive');
  const delegate = Keypair.generate(); // Deliberately never persisted or sent to the relay.
  journal.delegate = delegate.publicKey.toBase58();
  saveJournal(journal, true);
  const expires = BigInt(await connection.getSlot('finalized')) + sessionSlots;
  const fundSig = await signedOwnerMethod(connection, program, player,
    program.methods.fundAndAuthorizePlay(bn(amount), delegate.publicKey, bn(expires), bn(amount), bn(amount))
      .accountsStrict({ play, session, owner: player.publicKey, systemProgram: SystemProgram.programId }),
    'fund', journal);
  log(`funding and one-bet authorization finalized: ${fundSig}`);
  const [funded, grant] = await Promise.all([
    readAccount(connection, program, play, 'playAccount', 'finalized'),
    readAccount(connection, program, session, 'playSession', 'finalized'),
  ]);
  assert.equal(funded?.balance.toString(), amount.toString(), 'deposit did not reach Play Balance');
  assert.ok(grant?.active && grant.delegate.equals(delegate.publicKey) &&
    grant.maxStake.toString() === amount.toString() && grant.maxCumulativeStake.toString() === amount.toString(),
  'on-chain grant differs from one-bet authorization');
  const round = await findBettingRound(connection, program, vault, journal);
  const betAddress = pda(Buffer.from('play_bet'), round.address.toBuffer(), player.publicKey.toBuffer());
  assert.equal(await readAccount(connection, program, betAddress, 'playBet'), null, 'PlayBet already exists');
  const placeSig = await submitSponsored(delegate, sponsor, player.publicKey, 'place',
    program.methods.placePlayBet(bn(amount), capBps).accountsStrict({
      vault, round: round.address, play, session, playBet: betAddress,
      delegate: delegate.publicKey, sponsor, systemProgram: SystemProgram.programId,
    }), journal);
  log(`one sponsored bet submitted: ${placeSig}`);
  await waitForSignature(connection, placeSig, 'play bet');
  const placed = await readAccount(connection, program, betAddress, 'playBet');
  assert.ok(placed && !placed.settled && placed.stake.toString() === amount.toString() &&
    placed.maxCashoutBps === capBps && placed.player.equals(player.publicKey), 'on-chain PlayBet differs');
  const liveDeadline = Date.now() + 90_000;
  while (BigInt(await connection.getSlot('confirmed')) <= round.startSlot + 3n) {
    if (Date.now() > liveDeadline) throw new Error('flight did not begin in time');
    await delay(350);
  }
  assert.ok(BigInt(await connection.getSlot('confirmed')) + 8n < round.endSlot,
    'cashout submission is too close to the round end');
  const cashoutSig = await submitSponsored(delegate, sponsor, player.publicKey, 'cashout',
    program.methods.requestPlayCashout().accountsStrict({
      round: round.address, playBet: betAddress, session, authority: delegate.publicKey, sponsor,
    }), journal);
  log(`popup-free cashout request submitted: ${cashoutSig}`);
  await waitForSignature(connection, cashoutSig, 'play cashout');
  const requested = await readAccount(connection, program, betAddress, 'playBet');
  assert.ok(requested && requested.requestedBps >= 10_103 && requested.requestedBps <= capBps &&
    BigInt(requested.cashoutSlot.toString()) > round.startSlot,
  'on-chain PlayBet did not record a valid cashout quote');
  log(`on-chain cashout quote recorded: ${(requested.requestedBps / 10_000).toFixed(4)}x`);
  const settlementDeadline = Date.now() + 300_000;
  let settled, finalRound;
  while (Date.now() < settlementDeadline) {
    [settled, finalRound] = await Promise.all([
      readAccount(connection, program, betAddress, 'playBet', 'finalized'),
      readAccount(connection, program, round.address, 'round', 'finalized'),
    ]);
    if (settled?.settled && finalRound?.state !== 0) break;
    await delay(1_500);
  }
  assert.ok(settled?.settled && finalRound?.state !== 0, 'automatic PlayBet settlement was not finalized');
  const crashBps = finalRound.crashBps;
  const expectedPayout = finalRound.state === 2
    ? (settled.requestedBps > 0 ? amount * BigInt(settled.requestedBps) / 10_000n : amount)
    : settled.requestedBps > 0 && settled.requestedBps <= crashBps
      ? amount * BigInt(settled.requestedBps) / 10_000n : 0n;
  assert.equal(settled.payout.toString(), expectedPayout.toString(), 'automatic payout differs from chain math');
  await cleanup(connection, program, player, play, session, journal);
  console.log(JSON.stringify({ network: 'devnet', programId: programId.toBase58(), round: round.id.toString(),
    stakeLamports: amount.toString(), requestedBps: settled.requestedBps,
    crashBps, payoutLamports: settled.payout.toString(), automaticSettlement: true,
    sessionRevoked: true, spendablePlayLamports: '0', actions: journal.actions }, null, 2));
}

main().catch((error) => {
  // RPC libraries sometimes put credential-bearing URLs in error messages.
  // Keep stderr generic and use the owner-only journal for signature recovery.
  const safeReason = error instanceof assert.AssertionError ? error.message : error?.constructor?.name || 'unknown error';
  log(`failed (${safeReason}); inspect the owner-only journal and run --recover after any bet settles`);
  process.exitCode = 1;
});

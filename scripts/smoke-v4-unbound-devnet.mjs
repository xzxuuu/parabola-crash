/** End-to-end Devnet-only V4 standard Play Balance smoke. It spends 0.01 test
 * SOL on one round. Run only with an idle disposable player and the pilot
 * engine; no unknown signed transaction is ever reconstructed or retried. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import WebSocket from 'ws';
import { InMemoryPlaySession, playAccountPda, playSessionPda,
  readVerifiedPlaySessionGrant } from '../apps/web/src/lib/play-session.ts';
import { loadV4DeploymentReview, verifyV4UnboundSponsorCapabilities }
  from '../apps/web/src/lib/v4-game-activation.ts';
import { prepareV4UnboundPlacement } from '../apps/web/src/lib/v4-unbound-placement.ts';
import { createActivatedV4UnboundPlayFlow }
  from '../apps/web/src/lib/v4-game-browser.ts';
import { prepareV4UnboundOwnerCashout }
  from '../apps/web/src/lib/v4-unbound-owner-cashout.ts';

const root = resolve(import.meta.dirname, '..');
const mode = process.argv[2] ?? '--dry-run';
assert.ok(['--dry-run', '--run', '--owner-recovery'].includes(mode) && process.argv.length <= 3,
  'usage: node --experimental-strip-types scripts/smoke-v4-unbound-devnet.mjs [--dry-run|--run|--owner-recovery]');
const programId = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const idlPath = resolve(root, 'review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json');
const configPath = resolve(root, 'target/devnet/v4-pilot-engine.json');
const playerPath = resolve(root, 'target/devnet/player.json');
const journalName = process.env.DEVNET_V4_SMOKE_JOURNAL ?? 'v4-unbound-smoke.json';
assert.match(journalName, /^[a-z0-9-]+\.json$/,
  'DEVNET_V4_SMOKE_JOURNAL must be a simple JSON filename');
const journalPath = resolve(root, 'target/devnet', journalName);
const engineUrl = 'http://127.0.0.1:8788';
const stake = 10_000_000n;
const capBps = 65_200;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const note = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
// A browser adds Origin to cross-origin POSTs. Node fetch does not; supply it
// explicitly so the smoke exercises the same engine CORS gate as the web UI.
const browserFetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set('Origin', 'http://localhost:3000');
  const response = await fetch(input, { ...init, headers });
  if (response.status >= 400 && init?.method === 'POST') {
    const body = await response.clone().text();
    note({ action: 'engine_rejection', path: new URL(input).pathname,
      status: response.status, body: body.slice(0, 512) });
  }
  return response;
};

function privateBytes(path) {
  const file = statSync(path);
  assert.equal(file.mode & 0o077, 0, `${path} must be owner-only`);
  return readFileSync(path);
}
function rpcUrl(file) {
  const url = privateBytes(resolve(root, 'target/devnet', file)).toString().trim();
  assert.equal(new URL(url).protocol, 'https:');
  return url;
}
async function state() {
  let last;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(engineUrl + '/api/state',
        { signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200, 'engine state unavailable');
      return await response.json();
    } catch (error) {
      last = error;
      if (attempt < 4) await delay(500);
    }
  }
  throw last;
}
function journal(record) {
  writeFileSync(journalPath, `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 });
}
async function finalizedSignature(connection, signature, label) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const status = (await connection.getSignatureStatuses([signature],
      { searchTransactionHistory: true })).value[0];
    if (status?.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === 'finalized') return;
    await delay(800);
  }
  throw new Error(`${label} outcome is uncertain; inspect exact signature ${signature}`);
}
async function ownerTransaction(connection, player, transaction, label, record,
  preservePreparedMessage = false) {
  if (preservePreparedMessage) {
    assert.ok(transaction.feePayer?.equals(player.publicKey) &&
      transaction.recentBlockhash, 'prepared owner transaction identity changed');
    const valid = await connection.isBlockhashValid(transaction.recentBlockhash,
      { commitment: 'processed' });
    assert.equal(valid.value, true, 'prepared owner blockhash expired');
  } else {
    const { blockhash } = await connection.getLatestBlockhash('finalized');
    transaction.feePayer = player.publicKey;
    transaction.recentBlockhash = blockhash;
  }
  transaction.sign(player);
  const signature = bs58.encode(transaction.signature);
  record.actions[label] = { signature, state: 'signed' };
  journal(record);
  try {
    const returned = await connection.sendRawTransaction(transaction.serialize(),
      { skipPreflight: false, maxRetries: 2 });
    assert.equal(returned, signature);
  } catch { /* A lost RPC acknowledgement is reconciled by the exact signature. */ }
  await finalizedSignature(connection, signature, label);
  record.actions[label].state = 'finalized';
  journal(record);
  note({ action: label, signature, finalized: true });
}
async function main() {
  const config = JSON.parse(privateBytes(configPath));
  const idlBytes = readFileSync(idlPath);
  assert.equal(sha256(idlBytes), '7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea');
  assert.equal(config.programDataSha256,
    '979cd44392d3e73d3fea446ddc4dada8ccc640005aa93356bfb44ff25dd61e3d');
  if (mode === '--dry-run') {
    note({ mode, program: programId.toBase58(), stake: stake.toString(),
      capBps, actions: ['fund and authorize', 'place one unbound PlayBet',
        'prepare ticket or revoke delegate', 'cashout click or owner request',
        'observe settlement'] });
    return;
  }
  assert.ok(!existsSync(journalPath),
    'a previous V4 smoke journal exists; inspect its signed actions before another run');
  const player = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(privateBytes(playerPath))));
  assert.ok(!player.publicKey.equals(new PublicKey(config.sponsor)));
  const connection = new Connection(rpcUrl('private-rpc-url.txt'),
    { commitment: 'confirmed', disableRetryOnRateLimit: true });
  const audit = new Connection(rpcUrl('private-audit-rpc-url.txt'), 'finalized');
  assert.equal(await connection.getGenesisHash(), genesis);
  assert.equal(await audit.getGenesisHash(), genesis);
  const pins = { enabled: true, network: 'devnet', allowMainnetTransactions: false,
    programId: programId.toBase58(), programDataSha256: config.programDataSha256,
    idlSha256: sha256(idlBytes), campaignIdHash: config.campaignIdHash,
    policyHash: config.policyHash };
  const deployment = await loadV4DeploymentReview({ connection, idlBytes, pins });
  const activation = await verifyV4UnboundSponsorCapabilities(deployment, engineUrl);
  const binding = PublicKey.findProgramAddressSync([Buffer.from('referral_binding'),
    player.publicKey.toBuffer()], programId)[0];
  assert.equal(await connection.getAccountInfo(binding, 'finalized'), null,
    'smoke player is referral-bound');
  assert.ok((await connection.getBalance(player.publicKey, 'finalized')) >= 50_000_000,
    'disposable player needs at least 0.05 Devnet SOL');
  const [play, grantPda] = [playAccountPda(programId, player.publicKey),
    playSessionPda(programId, player.publicKey)];
  const oldPlay = await connection.getAccountInfo(play, 'finalized');
  let existingBalance = 0n;
  if (oldPlay) {
    const old = new anchor.BorshAccountsCoder(JSON.parse(idlBytes)).decode('PlayAccount', oldPlay.data);
    existingBalance = BigInt(old.balance.toString());
    assert.ok(existingBalance === 0n || existingBalance >= stake,
      'existing disposable Play Balance is below one test stake');
  }
  const observedSlot = BigInt(await connection.getSlot('confirmed'));
  const session = new InMemoryPlaySession({ owner: player.publicKey,
    programId, genesisHash: genesis, expiresAtSlot: observedSlot + 4_000n,
    maxStake: stake, maxCumulativeStake: stake }, observedSlot);
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(player),
    { commitment: 'confirmed', preflightCommitment: 'confirmed' });
  const program = new anchor.Program(JSON.parse(idlBytes), provider);
  const record = { mode: 'v4-unbound-devnet-smoke', programId: programId.toBase58(),
    player: player.publicKey.toBase58(), sponsor: activation.sponsor.toBase58(),
    actions: {}, roundId: null, result: null };
  const ownerAccounts = { play, session: grantPda, owner: player.publicKey,
    systemProgram: SystemProgram.programId };
  if (existingBalance === 0n) {
    const fund = await program.methods.fundAndAuthorizePlay(new anchor.BN('20000000'),
      session.delegate, new anchor.BN(session.expiresAtSlot.toString()),
      new anchor.BN(stake.toString()), new anchor.BN(stake.toString()))
      .accountsStrict(ownerAccounts).transaction();
    await ownerTransaction(connection, player, fund, 'fund_and_authorize', record);
  } else {
    const authorize = await program.methods.authorizePlaySession(session.delegate,
      new anchor.BN(session.expiresAtSlot.toString()),
      new anchor.BN(stake.toString()), new anchor.BN(stake.toString()))
      .accountsStrict(ownerAccounts).transaction();
    await ownerTransaction(connection, player, authorize, 'authorize', record);
  }
  const verified = await readVerifiedPlaySessionGrant(connection,
    JSON.parse(idlBytes), programId, player.publicKey, genesis);
  session.activate(verified.grant, verified.observedSlot);
  note({ action: 'session', delegate: session.delegate.toBase58(),
    expirySlot: session.expiresAtSlot.toString() });

  // A viewer wakes the scheduler. Close it after this single round so an
  // unattended smoke does not cause repeated empty flights.
  const viewer = new WebSocket('ws://127.0.0.1:8788/ws',
    { headers: { Origin: 'http://localhost:3000' } });
  await new Promise((resolveOpen, rejectOpen) => {
    viewer.once('open', resolveOpen); viewer.once('error', rejectOpen);
  });
  let flow = null;
  try {
    const deadline = Date.now() + 12 * 60_000;
    while (Date.now() < deadline && !flow) {
      const snapshot = await state();
      const round = snapshot.round;
      // The two-RPC sponsor quote includes full ProgramData and block proofs.
      // Start the smoke near the opening of the 140-slot betting lead, not
      // near its final slots where a valid candidate can expire in transit.
      if (round?.phase === 'betting' && round.startSlot && round.endSlot &&
          round.commitment && BigInt(snapshot.currentSlot) + 80n < BigInt(round.startSlot)) {
        try {
          const fresh = await readVerifiedPlaySessionGrant(connection,
            JSON.parse(idlBytes), programId, player.publicKey, genesis);
          session.activate(fresh.grant, fresh.observedSlot);
          const prepared = await prepareV4UnboundPlacement({ connection,
            review: activation.review, session, sponsor: activation.sponsor,
            round: { id: BigInt(round.id), startSlot: BigInt(round.startSlot),
              endSlot: BigInt(round.endSlot), seedCommitmentHex: round.commitment },
            stake, maxCashoutBps: capBps });
          flow = createActivatedV4UnboundPlayFlow({ activation, session,
            prepared, connection, engineOrigin: engineUrl,
            fetcher: browserFetch });
          record.roundId = round.id;
          // Preserve the exact one-use candidate privately for offline
          // inspection if the engine rejects it before journaling an intent.
          record.preparedTransactionBase64 = prepared.transactionBase64;
          record.preparedMessageSha256 = sha256(prepared.serializedTransaction);
          journal(record);
          const placed = await flow.place();
          record.actions.place = placed;
          journal(record);
          note({ action: 'place', roundId: round.id, result: placed.kind,
            signature: placed.signature ?? null });
          if (placed.kind === 'finalized_failure') throw Error('placement failed');
        } catch (error) {
          if (flow) throw error; // A signed attempt is never reconstructed.
          note({ action: 'prepare', skippedRound: round.id,
            reason: error instanceof Error ? error.message : String(error) });
        }
      }
      if (!flow) await delay(600);
    }
    assert.ok(flow, 'no eligible round opened before smoke deadline');
    viewer.close();
    const roundId = record.roundId;
    let ticketPrepared = false;
    let ticketAttempts = 0;
    let nextTicketAttemptAt = 0;
    let revoked = false;
    const cashoutDeadline = Date.now() + 100_000;
    while (Date.now() < cashoutDeadline) {
      const observed = await flow.observe('processed');
      const current = await state();
      if (observed.position.kind === 'missing' &&
          ['none', 'finalized_failure', 'proven_absent', 'rent_recovered']
            .includes(observed.journal?.kind)) {
        throw new Error(`placement ended without an on-chain PlayBet: ${observed.journal.kind}`);
      }
      if (mode === '--owner-recovery' && !revoked &&
          ['signed', 'finalized_success'].includes(observed.journal?.kind) &&
          observed.position.kind === 'present' &&
          observed.position.roundState === 'open' &&
          observed.position.outcome === 'open') {
        const revoke = await program.methods.revokePlaySession()
          .accountsStrict({ session: grantPda, owner: player.publicKey })
          .transaction();
        await ownerTransaction(connection, player, revoke, 'revoke', record);
        session.deactivate();
        revoked = true;
      }
      if (mode === '--run' &&
          ['signed', 'finalized_success'].includes(observed.journal?.kind) &&
          observed.position.kind === 'present' &&
          observed.position.roundState === 'open' &&
          observed.position.outcome === 'open') {
        if (!ticketPrepared && Date.now() >= nextTicketAttemptAt) {
          try {
            await flow.prepareCashout();
            ticketPrepared = true;
            note({ action: 'ticket_ready', roundId,
              beforeFlight: BigInt(current.currentSlot) <= observed.position.startSlot });
          } catch (error) {
            ticketAttempts++;
            if (ticketAttempts >= 6) throw error;
            nextTicketAttemptAt = Date.now() + 3_000;
            note({ action: 'ticket_retry', roundId, attempt: ticketAttempts });
          }
        }
      }
      if (mode === '--run' && ticketPrepared &&
          observed.position.kind === 'present' &&
          observed.position.roundState === 'open' &&
          observed.position.outcome === 'open' &&
          BigInt(current.currentSlot) > observed.position.startSlot &&
          flow.cashoutState === 'ready') {
        const clicked = await flow.clickCashout();
        record.actions.cashout = clicked;
        journal(record);
        note({ action: 'cashout', roundId, result: clicked });
        break;
      }
      if (mode === '--owner-recovery' && revoked &&
          observed.position.kind === 'present' &&
          observed.position.roundState === 'open' &&
          observed.position.outcome === 'open' &&
          BigInt(current.currentSlot) > observed.position.startSlot) {
        const candidate = await prepareV4UnboundOwnerCashout({
          connection, review: activation.review, owner: player.publicKey,
          roundId: BigInt(roundId),
        });
        await ownerTransaction(connection, player, candidate.transaction,
          'owner_cashout', record, true);
        record.actions.cashout = { kind: 'owner_finalized',
          signature: record.actions.owner_cashout.signature };
        journal(record);
        note({ action: 'cashout', roundId,
          result: record.actions.cashout });
        break;
      }
      await delay(700);
    }
    assert.ok(record.actions.cashout,
      'cashout was not submitted; inspect placement and on-chain position');
    const settlementDeadline = Date.now() + 180_000;
    while (Date.now() < settlementDeadline) {
      const observed = await flow.observe('finalized');
      if (observed.position.kind === 'present' &&
          ['won', 'lost', 'refunded'].includes(observed.position.outcome)) {
        record.result = { outcome: observed.position.outcome,
          payout: observed.position.payout?.toString() ?? null,
          journalKind: observed.journal?.kind ?? null };
        journal(record);
        note({ action: 'settled', roundId, ...record.result });
        break;
      }
      await delay(1_000);
    }
    assert.ok(record.result, 'settlement not finalized before smoke deadline');
  } finally {
    viewer.close(); flow?.dispose(); session.dispose();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`V4 Devnet smoke stopped: ${message.replace(/https?:\/\/[^\s]+/g, '[RPC endpoint]')}\n`);
  process.exitCode = 1;
});

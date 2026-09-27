/** Read-only V4 sponsor archival retention sample. No signer or sender. */
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Connection } from '@solana/web3.js';
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from '../apps/engine/src/cluster.ts';
import { sampleV4ArchivalHeaderAgreement }
  from '../apps/engine/src/referral-v4-archival-header.ts';
import { evaluateV4SponsorRetention, readV4SponsorRetentionJournal }
  from '../apps/engine/src/referral-v4-sponsor-retention.ts';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
if (args.length !== 0 && (args.length !== 2 || args[0] !== '--journal')) {
  process.stderr.write('usage: node --experimental-strip-types scripts/monitor-v4-sponsor-retention.mjs [--journal /absolute/path/to/v4-sponsor.sqlite]\n');
  process.exit(3);
}
function checkedPrivateFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw Error('private input must be an owner-only regular file');
  }
}
function privateFile(path) {
  checkedPrivateFile(path);
  return readFileSync(path, 'utf8').trim();
}
function rpc(file) {
  const raw = privateFile(resolve(root, 'target/devnet', file));
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw Error('private RPC must be an HTTPS endpoint');
  }
  return { host: url.hostname, connection: new Connection(raw, {
    commitment: 'finalized', fetch: (input, init = {}) => {
      const timeout = AbortSignal.timeout(12_000);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return fetch(input, { ...init, signal });
    },
  }) };
}
function pendingFloors(path) {
  // Read only; never initialize or migrate a sponsor journal from monitoring.
  checkedPrivateFile(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return readV4SponsorRetentionJournal(db, DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID);
  } finally { db.close(); }
}

async function main() {
  const primary = rpc('private-rpc-url.txt');
  const audit = rpc('private-audit-rpc-url.txt');
  if (primary.host === audit.host) throw Error('providers require distinct hosts');
  const clients = [primary.connection, audit.connection];
  const [genesis, heads, firstAvailable] = await Promise.all([
    Promise.all(clients.map((client) => client.getGenesisHash())),
    Promise.all(clients.map((client) => client.getSlot('finalized'))),
    Promise.all(clients.map((client) => client.getFirstAvailableBlock())),
  ]);
  if (genesis.some((value) => value !== DEVNET_GENESIS_HASH)) {
    throw Error('provider is not canonical Devnet');
  }
  const journal = args.length === 2 ? pendingFloors(resolve(args[1])) : null;
  const result = evaluateV4SponsorRetention({ finalizedHeads: heads,
    firstAvailableBlocks: firstAvailable,
    pendingFloors: journal?.pendingFloors ?? [],
    pendingCloseFloors: journal?.pendingCloseFloors ?? [],
    pendingCashoutFloors: journal?.pendingCashoutFloors ?? [],
    warningMarginSlots: 50_000 });
  // A current header sample catches provider disagreement between deeper
  // capability preflights; it does not prove continuous block coverage.
  const header = result.status === 'healthy'
    ? await sampleV4ArchivalHeaderAgreement(clients, heads) : null;
  const journalChecked = args.length === 2;
  const status = !journalChecked && result.status === 'healthy'
    ? 'warning' : result.status;
  const reasons = journalChecked ? result.reasons
    : [...result.reasons, 'journal_not_checked'];
  process.stdout.write(`${JSON.stringify({ readOnly: true, journalChecked,
    ...result, status, reasons, sampledFinalizedHeader: header,
    pendingIntentCount: journalChecked ? result.pendingIntentCount : null,
    pendingCloseCount: journalChecked ? result.pendingCloseCount : null,
    pendingCashoutCount: journalChecked ? result.pendingCashoutCount : null,
    oldestPendingCashoutFloor: journalChecked ? result.oldestPendingCashoutFloor : null,
    legacyPendingCashoutCount: journalChecked ? result.legacyPendingCashoutCount : null,
    legacyPendingCloseCount: journalChecked ? result.legacyPendingCloseCount : null,
    oldestPendingCloseFloor: journalChecked ? result.oldestPendingCloseFloor : null,
    legacyPendingIntentCount: journalChecked ? result.legacyPendingIntentCount : null,
    oldestPendingFloor: journalChecked ? result.oldestPendingFloor : null,
    minimumPendingMarginSlots: journalChecked ? result.minimumPendingMarginSlots : null,
  })}\n`);
  process.exitCode = status === 'healthy' ? 0 : status === 'warning' ? 2 : 1;
}

main().catch(() => {
  // RPC/library errors can contain a credentialed URL. Never forward them.
  process.stderr.write('V4 sponsor retention monitor: provider or journal evidence unavailable\n');
  process.exitCode = 3;
});

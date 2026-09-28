/** Read-only V4 sponsor archival retention sample. No signer or sender. */
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Connection } from '@solana/web3.js';
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from '../apps/engine/src/cluster.ts';
import { sampleV4ArchivalHeaderAgreement }
  from '../apps/engine/src/referral-v4-archival-header.ts';
import { evaluateV4SponsorRetention, readV4AwardRetentionJournal,
  readV4SponsorRetentionJournal }
  from '../apps/engine/src/referral-v4-sponsor-retention.ts';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const paths = new Map();
for (let index = 0; index < args.length; index += 2) {
  if (index + 1 >= args.length ||
      !['--journal', '--award-journal'].includes(args[index]) ||
      paths.has(args[index]) || !args[index + 1]?.startsWith('/')) {
    process.stderr.write('usage: node --experimental-strip-types scripts/monitor-v4-sponsor-retention.mjs [--journal /absolute/sponsor.sqlite] [--award-journal /absolute/award.sqlite]\n');
    process.exit(3);
  }
  paths.set(args[index], args[index + 1]);
}
if (args.length > 4) {
  process.stderr.write('usage: monitor-v4-sponsor-retention.mjs [--journal ABSOLUTE] [--award-journal ABSOLUTE]\n');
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
function pendingAwardFloors(path) {
  checkedPrivateFile(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return readV4AwardRetentionJournal(db, path,
      DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID);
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
  const journal = paths.has('--journal')
    ? pendingFloors(resolve(paths.get('--journal'))) : null;
  const award = paths.has('--award-journal')
    ? pendingAwardFloors(resolve(paths.get('--award-journal'))) : null;
  const result = evaluateV4SponsorRetention({ finalizedHeads: heads,
    firstAvailableBlocks: firstAvailable,
    pendingFloors: journal?.pendingFloors ?? [],
    pendingCloseFloors: journal?.pendingCloseFloors ?? [],
    pendingCashoutFloors: journal?.pendingCashoutFloors ?? [],
    pendingAwardFloors: award?.pendingAwardFloors ?? [],
    awardWitnessGapCount: award?.awardWitnessGapCount ?? 0,
    awardJournalHalted: award?.awardJournalHalted ?? false,
    warningMarginSlots: 50_000 });
  // A current header sample catches provider disagreement between deeper
  // capability preflights; it does not prove continuous block coverage.
  const header = result.status === 'healthy'
    ? await sampleV4ArchivalHeaderAgreement(clients, heads) : null;
  const awardJournalChecked = award !== null;
  const sponsorJournalChecked = journal !== null;
  const status = !sponsorJournalChecked && result.status === 'healthy'
    ? 'warning' : result.status;
  const reasons = sponsorJournalChecked ? result.reasons
    : [...result.reasons, 'journal_not_checked'];
  process.stdout.write(`${JSON.stringify({ readOnly: true,
    journalChecked: sponsorJournalChecked, awardJournalChecked,
    ...result, status, reasons, sampledFinalizedHeader: header,
    pendingIntentCount: sponsorJournalChecked ? result.pendingIntentCount : null,
    pendingCloseCount: sponsorJournalChecked ? result.pendingCloseCount : null,
    pendingCashoutCount: sponsorJournalChecked ? result.pendingCashoutCount : null,
    oldestPendingCashoutFloor: sponsorJournalChecked ? result.oldestPendingCashoutFloor : null,
    legacyPendingCashoutCount: sponsorJournalChecked ? result.legacyPendingCashoutCount : null,
    legacyPendingCloseCount: sponsorJournalChecked ? result.legacyPendingCloseCount : null,
    oldestPendingCloseFloor: sponsorJournalChecked ? result.oldestPendingCloseFloor : null,
    legacyPendingIntentCount: sponsorJournalChecked ? result.legacyPendingIntentCount : null,
    pendingAwardCount: awardJournalChecked ? result.pendingAwardCount : null,
    oldestPendingAwardFloor: awardJournalChecked ? result.oldestPendingAwardFloor : null,
    legacyPendingAwardCount: awardJournalChecked ? result.legacyPendingAwardCount : null,
    awardWitnessGapCount: awardJournalChecked ? result.awardWitnessGapCount : null,
    awardJournalHalted: awardJournalChecked ? result.awardJournalHalted : null,
    oldestPendingFloor: sponsorJournalChecked || awardJournalChecked
      ? result.oldestPendingFloor : null,
    minimumPendingMarginSlots: sponsorJournalChecked || awardJournalChecked
      ? result.minimumPendingMarginSlots : null,
  })}\n`);
  process.exitCode = status === 'healthy' ? 0 : status === 'warning' ? 2 : 1;
}

main().catch(() => {
  // RPC/library errors can contain a credentialed URL. Never forward them.
  process.stderr.write('V4 sponsor retention monitor: provider or journal evidence unavailable\n');
  process.exitCode = 3;
});

/** Source-only local encrypted journal backup and validated restore. */
import { createV4SponsorBackupKey, encryptV4SponsorJournalBackup,
  restoreV4SponsorJournalBackup }
  from '../apps/engine/src/referral-v4-sponsor-encrypted-backup.ts';

const [action, first, second, third, ...extra] = process.argv.slice(2);
async function main() {
  if (extra.length || action === 'keygen' && (!first || second || third) ||
      action !== 'keygen' && (!first || !second || !third) ||
      !['keygen', 'backup', 'restore'].includes(action)) {
    process.stderr.write('usage: node --experimental-strip-types scripts/backup-v4-sponsor-journal.mjs keygen KEY_PATH | backup JOURNAL_PATH ENCRYPTED_PATH KEY_PATH | restore ENCRYPTED_PATH RESTORED_JOURNAL_PATH KEY_PATH\n');
    process.exitCode = 2;
    return;
  }
  if (action === 'keygen') {
    createV4SponsorBackupKey(first);
    process.stdout.write('V4 backup key created in owner-only file\n');
    return;
  }
  const result = action === 'backup'
    ? await encryptV4SponsorJournalBackup(first, second, third)
    : await restoreV4SponsorJournalBackup(first, second, third);
  process.stdout.write(`${JSON.stringify({ action, ...result })}\n`);
}
main().catch(() => {
  // Paths and SQLite errors can include sensitive operational details.
  process.stderr.write('V4 local backup operation failed; inputs or evidence unavailable\n');
  process.exitCode = 1;
});

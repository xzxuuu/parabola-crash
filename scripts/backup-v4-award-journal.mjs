/** Source-only encrypted award journal backup and validated restore. */
import { createV4AwardBackupKey, encryptV4AwardJournalBackup,
  restoreV4AwardJournalBackup }
  from '../apps/engine/src/referral-v4-award-encrypted-backup.ts';

const [action, first, second, third, ...extra] = process.argv.slice(2);
async function main() {
  if (extra.length || action === 'keygen' && (!first || second || third) ||
      action !== 'keygen' && (!first || !second || !third) ||
      !['keygen', 'backup', 'restore'].includes(action)) {
    process.stderr.write('usage: node --experimental-strip-types scripts/backup-v4-award-journal.mjs keygen KEY_PATH | backup JOURNAL_PATH ENCRYPTED_PATH KEY_PATH | restore ENCRYPTED_PATH RESTORED_JOURNAL_PATH KEY_PATH\n');
    process.exitCode = 2;
    return;
  }
  if (action === 'keygen') {
    createV4AwardBackupKey(first);
    process.stdout.write('V4 award backup key created in owner-only file\n');
    return;
  }
  const result = action === 'backup'
    ? await encryptV4AwardJournalBackup(first, second, third)
    : await restoreV4AwardJournalBackup(first, second, third);
  process.stdout.write(`${JSON.stringify({ action, ...result })}\n`);
}
main().catch(() => {
  process.stderr.write('V4 award local backup operation failed; inputs or evidence unavailable\n');
  process.exitCode = 1;
});

/** Prevent forced Git additions from publishing local Devnet credentials or
 * mutable runtime state. This is a path guard, not a content secret scanner. */
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

const fixture = 'tests/fixtures/localnet-crash-bankroll-keypair.json';
const paths = execFileSync('git', ['ls-files', '--cached', '-z'], {
  encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
}).split('\0').filter(Boolean);

const forbidden = paths.filter((path) => {
  if (path === fixture) return false;
  const file = basename(path);
  const parts = path.split('/');
  if (parts.some((part) => [
    'target', '.anchor', 'node_modules', '.next', '.next-build',
    'coverage', 'dist', 'build',
  ].includes(part))) return true;
  if (file === '.env.example') return false;
  return file === '.env' || file.startsWith('.env.') ||
    file === 'engine.env' || file === 'admin.json' ||
    file === 'operator.json' || file === 'private-rpc-url.txt' ||
    file === 'private-audit-rpc-url.txt' ||
    file.endsWith('.signature-witness.json') ||
    file.endsWith('-backup-key.bin') || file.endsWith('.pbe') ||
    /-keypair\.json$|\.(?:sqlite|db|pem|p12|key|log)(?:-(?:wal|shm))?$/.test(file);
});

if (forbidden.length) {
  process.stderr.write(`Refusing ${forbidden.length} tracked private/runtime path(s):\n`);
  for (const path of forbidden) process.stderr.write(`  ${path}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`Checked ${paths.length} tracked paths for private/runtime files.\n`);
}

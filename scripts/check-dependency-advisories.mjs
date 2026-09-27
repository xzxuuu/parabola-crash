/** CI gate for the current npm dependency advisory baseline. The two known
 * advisories enter through jayson@4.3.0, a transitive dependency of Solana
 * web3.js 1.99.0. This is not a claim that the packages are patched. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const known = new Map([
  ['GHSA-528h-pc64-c93x', { package: 'stream-json', version: '1.9.1' }],
  ['GHSA-w5hq-g745-h8pq', { package: 'uuid', version: '8.3.2' }],
]);
const affectedNames = new Set([
  '@coral-xyz/anchor', '@coral-xyz/borsh',
  '@solana-mobile/mobile-wallet-adapter-protocol-web3js',
  '@solana-mobile/wallet-adapter-mobile',
  '@solana/wallet-adapter-base', '@solana/wallet-adapter-base-ui',
  '@solana/wallet-adapter-react', '@solana/wallet-adapter-react-ui',
  '@solana/wallet-standard-wallet-adapter-base',
  '@solana/wallet-standard-wallet-adapter-react', '@solana/web3.js',
  'jayson', 'stream-json', 'uuid',
]);

export function assessDependencyAdvisories(report, lock) {
  if (report?.auditReportVersion !== 2 || !report.vulnerabilities ||
      !report.metadata?.vulnerabilities || !lock?.packages) {
    throw new Error('npm audit report or package lock is unavailable');
  }
  const findings = new Set();
  const names = Object.keys(report.vulnerabilities);
  for (const name of names) {
    const entry = report.vulnerabilities[name];
    if (!affectedNames.has(name) || entry?.severity !== 'moderate' ||
        !Array.isArray(entry.via)) {
      throw new Error('npm audit found a new or more severe dependency finding');
    }
    for (const via of entry.via) {
      if (typeof via === 'string') continue;
      const id = /^https:\/\/github\.com\/advisories\/(GHSA-[a-z0-9-]+)$/
        .exec(via?.url ?? '')?.[1];
      if (!id || !known.has(id) || via.name !== name) {
        throw new Error('npm audit found a new dependency advisory');
      }
      findings.add(id);
    }
  }
  const totals = report.metadata.vulnerabilities;
  if (totals.high !== 0 || totals.critical !== 0 ||
      totals.low !== 0 || totals.info !== 0 ||
      totals.moderate !== names.length) {
    throw new Error('npm audit severity totals differ from the reviewed baseline');
  }
  if (findings.size > 0) {
    if (lock.packages['node_modules/jayson']?.version !== '4.3.0' ||
        lock.packages['node_modules/@solana/web3.js']?.version !== '1.99.0') {
      throw new Error('npm audit dependency path changed; review required');
    }
    for (const id of findings) {
      const item = known.get(id);
      if (lock.packages[`node_modules/${item.package}`]?.version !== item.version) {
        throw new Error('npm audit affected package version changed; review required');
      }
    }
  }
  return Object.freeze({ vulnerablePackages: names.length,
    reviewedAdvisories: [...findings].sort() });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let output;
  try { output = execFileSync('npm', ['audit', '--omit=dev', '--json'],
    { encoding: 'utf8', maxBuffer: 8_000_000 }); }
  catch (error) { output = error?.stdout; }
  try {
    const result = assessDependencyAdvisories(JSON.parse(output),
      JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')));
    process.stdout.write(`Reviewed npm audit baseline: ${result.vulnerablePackages} affected packages, ${result.reviewedAdvisories.length} known advisories.\n`);
  } catch {
    // npm registry errors and package metadata can contain credentialed URLs.
    process.stderr.write('npm dependency advisory baseline changed or audit unavailable\n');
    process.exitCode = 1;
  }
}

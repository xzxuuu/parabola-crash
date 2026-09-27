import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assessDependencyAdvisories }
  from './check-dependency-advisories.mjs';

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url)));
const empty = () => ({ auditReportVersion: 2, vulnerabilities: {},
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0,
    high: 0, critical: 0 } } });

test('dependency gate accepts a clean report and the reviewed transitive path', () => {
  assert.deepEqual(assessDependencyAdvisories(empty(), lock),
    { vulnerablePackages: 0, reviewedAdvisories: [] });
  const report = empty();
  report.vulnerabilities['stream-json'] = { severity: 'moderate', via: [
    { name: 'stream-json', url: 'https://github.com/advisories/GHSA-528h-pc64-c93x' },
  ] };
  report.vulnerabilities.jayson = { severity: 'moderate', via: ['stream-json'] };
  report.metadata.vulnerabilities.moderate = 2;
  assert.deepEqual(assessDependencyAdvisories(report, lock),
    { vulnerablePackages: 2,
      reviewedAdvisories: ['GHSA-528h-pc64-c93x'] });
});

test('dependency gate rejects new advisories, severity changes, and changed paths', () => {
  const report = empty();
  report.vulnerabilities.uuid = { severity: 'moderate', via: [
    { name: 'uuid', url: 'https://github.com/advisories/GHSA-new-finding' },
  ] };
  report.metadata.vulnerabilities.moderate = 1;
  assert.throws(() => assessDependencyAdvisories(report, lock),
    /new dependency advisory/);
  report.vulnerabilities.uuid.via[0].url =
    'https://github.com/advisories/GHSA-w5hq-g745-h8pq';
  report.vulnerabilities.uuid.severity = 'high';
  assert.throws(() => assessDependencyAdvisories(report, lock),
    /new or more severe/);
  report.vulnerabilities.uuid.severity = 'moderate';
  const changedLock = structuredClone(lock);
  changedLock.packages['node_modules/jayson'].version = '5.0.0';
  assert.throws(() => assessDependencyAdvisories(report, changedLock),
    /dependency path changed/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupAlerts } from './advisories.mjs';

const alert = (number, name, severity, manifest = 'pnpm-lock.yaml', patched = '1.0.1') => ({
  number, html_url: `alert/${number}`, created_at: '2026-01-01T00:00:00Z',
  dependency: { package: { ecosystem: 'npm', name }, manifest_path: manifest, scope: 'runtime', relationship: 'direct' },
  security_advisory: { ghsa_id: `GHSA-${number}`, summary: 'x', severity: 'low' },
  security_vulnerability: {
    severity, vulnerable_version_range: '< 1.0.1', first_patched_version: patched && { identifier: patched },
  },
});

test('groups the alerts of one package and lockfile, the most severe group first', () => {
  const groups = groupAlerts([
    alert(1, 'a', 'low'), alert(2, 'b', 'high'), alert(3, 'a', 'critical'), alert(4, 'a', 'medium', 'x/package-lock.json'),
  ]);
  assert.deepEqual(groups.map(({ name, manifest, severity, alerts }) =>
    [name, manifest, severity, alerts.map(({ number }) => number)]), [
    ['a', 'pnpm-lock.yaml', 'critical', [3, 1]],
    ['b', 'pnpm-lock.yaml', 'high', [2]],
    ['a', 'x/package-lock.json', 'medium', [4]],
  ]);
});

test('shows that no version has the fix', () => {
  assert.equal(groupAlerts([alert(1, 'a', 'high', 'Cargo.lock', null)])[0].alerts[0].patched, null);
});

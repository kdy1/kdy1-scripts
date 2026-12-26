import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findResolved, findSimilar } from './issues.mjs';

const pull = (number, closes, changes = {}) => ({
  __typename: 'CrossReferencedEvent', willCloseTarget: closes,
  source: { url: `pull/${number}`, title: '', state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z',
    baseRefName: 'main', repository: { nameWithOwner: 'o/r' }, ...changes },
});
const issue = (number, title, ...nodes) => ({ number, url: `issues/${number}`, title, timelineItems: { nodes } });

test('lists merged pull requests of the repository, closing ones first', () => {
  const resolved = findResolved([
    issue(1, 'mentioned', pull(10, false)),
    issue(2, 'open', pull(11, true, { state: 'OPEN' })),
    issue(3, 'other', pull(12, true, { repository: { nameWithOwner: 'fork/r' } })),
    // An issue can also be mentioned by an issue, which has no pull request fields.
    issue(4, 'closing', { __typename: 'CrossReferencedEvent', source: {} }, pull(13, true)),
  ], 'o/r');
  assert.deepEqual(resolved.map((entry) => entry.number), [4, 1]);
});

test('shows that an issue was reopened after the fix', () => {
  const [entry] = findResolved([issue(1, 'x', pull(10, true),
    { __typename: 'ReopenedEvent', createdAt: '2026-01-03T00:00:00Z' })], 'o/r');
  assert.equal(entry.merged[0].beforeReopen, true);
});

test('similar titles need several shared words', () => {
  const pairs = findSimilar([
    issue(1, 'Minifier drops the default export of a class'),
    issue(2, 'minifier drops default export class!'),
    issue(3, 'Minifier crash'), issue(4, 'minifier crash')]);
  assert.deepEqual(pairs.map((pair) => [pair.older.number, pair.newer.number]), [[1, 2]]);
});

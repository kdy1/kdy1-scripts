import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyFiles, isDependencyUpdate, isFix, mergedPeriods } from './fixes.mjs';

test('finds bug fixes by title and label', () => {
  const fix = (title, ...labels) => isFix({ title, labels: labels.map((name) => ({ name })) });
  assert.ok(fix('fix(parser): x'));
  assert.ok(fix('Fix crash'));
  assert.ok(fix('Handle null', 'C-bug'));
  assert.ok(!fix('feat: add fixtures', 'debug-tools'));
  assert.ok(!fix('fixture cleanup'));
});

test('ignores dependency updates, but not the fixes of other bots', () => {
  const update = (login, headRefName) => isDependencyUpdate({ author: { login, is_bot: true }, headRefName });
  assert.ok(update('app/renovate', 'renovate/a-1.x'));
  assert.ok(update('app/dependabot', 'dependabot/npm_and_yarn/a-1.2.3'));
  assert.ok(update('app/self-hosted', 'renovate/a-1.x'));
  assert.ok(!update('app/my-coding-bot', 'fix/crash'));
  assert.ok(!update('person', 'fix/renovate-config'));
});

test('splits a period that has more results than one search returns', async () => {
  const start = Date.UTC(2026, 0, 1);
  const hour = 60 * 60 * 1000;
  // One merge each minute for 40 hours: 2400 pull requests.
  const merged = Array.from({ length: 40 * 60 }, (_, index) => start + index * 60_000);
  const inRange = (range) => {
    const [from, to] = range.split('..').map(Date.parse);
    return merged.filter((time) => time >= from && time <= to);
  };
  const periods = [];
  for await (const period of mergedPeriods(start, start + 40 * hour, {
    count: async (range) => inRange(range).length, list: async (range) => inRange(range),
  })) periods.push(period);
  assert.equal(periods.length, 4);
  assert.ok(periods.every(({ pulls }) => pulls.length <= 1000));
  assert.deepEqual(periods.flatMap(({ pulls }) => pulls).sort((a, b) => a - b), merged);
  assert.ok(periods[0].from > periods[1].from);
});

const classify = (...files) =>
  classifyFiles(files.map(([filename, patch]) => ({ filename, patch })));

test('finds tests by path and in the source file', () => {
  assert.deepEqual(classify(['src/a.ts'], ['src/a.test.ts'], ['tests/x/input.js'], ['pkg/a_test.go']), {
    tests: ['src/a.test.ts', 'tests/x/input.js', 'pkg/a_test.go'], sources: ['src/a.ts'] });
  assert.deepEqual(classify(['src/lib.rs', '@@\n+    #[test]\n+    fn works() {']).tests, ['src/lib.rs']);
  // An existing test in the context of the patch is not a new test.
  assert.deepEqual(classify(['src/lib.rs', '@@\n     #[test]\n+    let x = 1;']).tests, []);
});

test('documents, configuration, and lockfiles are not sources', () => {
  assert.deepEqual(classify(['README.md'], ['.github/x.js'], ['pnpm-lock.yaml'], ['src/latest.ts'], ['src/contest.ts'])
    .sources, ['src/latest.ts', 'src/contest.ts']);
});

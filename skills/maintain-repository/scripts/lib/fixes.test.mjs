import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyFiles, isFix } from './fixes.mjs';

test('finds bug fixes by title and label', () => {
  const fix = (title, ...labels) => isFix({ title, labels: labels.map((name) => ({ name })) });
  assert.ok(fix('fix(parser): x'));
  assert.ok(fix('Fix crash'));
  assert.ok(fix('Handle null', 'C-bug'));
  assert.ok(!fix('feat: add fixtures', 'debug-tools'));
  assert.ok(!fix('fixture cleanup'));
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

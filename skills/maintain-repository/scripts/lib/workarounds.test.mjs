import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRepository } from './fixtures.mjs';
import { forcedDependencies, scanText, workarounds } from './workarounds.mjs';

test('finds comments that give a reason to remove code', () => {
  const lines = (text) => scanText('a.js', text).conditions.map(({ place }) => Number(place.split(':')[1]));
  assert.deepEqual(lines([
    '// Remove this when the pinned CLI does it.',
    '// Workaround for Safari.',
    ' * Drop the old header check once every client sends it.',
    'x(); // FIXME: slow',
    '// Keep this until the parser is fixed.',
  ].join('\n')), [1, 2, 3, 4, 5]);
  assert.deepEqual(lines([
    '// Writes to a temporary directory.',
    '// The lock is free when the owner is released.',
    'const text = "Remove this when done";',
    'run(); // cargo hack check --each-feature',
  ].join('\n')), []);
});

test('finds issues in comments and in the reason of a skipped test', () => {
  const issues = (path, text) => scanText(path, text).references.map(({ issue }) => issue);
  assert.deepEqual(issues('a.rs', '// See https://github.com/o/r/issues/1#issuecomment-2 and a-b/c.js#3.\n'
    + '#[ignore = "https://github.com/o/r/pull/4"]'), ['o/r#1', 'a-b/c.js#3', 'o/r#4']);
  assert.deepEqual(issues('a.js', '// https://example.com/a/b#5\nopen("https://github.com/o/r/issues/6");'), []);
});

test('lists skipped tests, and only counts those with a condition', () => {
  const skips = (path, text) => {
    const { skips: found, conditionalSkips } = scanText(path, text);
    return [found.map(({ place }) => place), conditionalSkips];
  };
  assert.deepEqual(skips('a.test.ts', 'it.skip("x", f);\ntest.skipIf(ci)("y", f);\nlist.skip(1);'), [['a.test.ts:1'], 1]);
  assert.deepEqual(skips('a_test.go', 'func TestA(t *testing.T) {\n\tt.Skip("broken")\n}\n'
    + 'func TestB(t *testing.T) {\n\tif short {\n\t\tlog()\n\t\tt.Skipf("slow")\n\t}\n}'), [['a_test.go:2'], 1]);
  assert.deepEqual(skips('a.rs', '#[ignore]\n#[cfg_attr(windows, ignore)]'), [['a.rs:1'], 1]);
  assert.deepEqual(skips('test_a.py', '@pytest.mark.skip(reason="x")\n@pytest.mark.skipif(ci)'), [['test_a.py:1'], 1]);
});

test('finds dependencies that a manifest forces', () => {
  const forced = (path, text) => forcedDependencies(path, text).map((entry) => `${entry.kind} ${entry.text}`);
  assert.deepEqual(forced('package.json', '{"resolutions": {"a": "1"}, "pnpm": {"overrides": {"b": "2"}}}'),
    ['resolutions a: "1"', 'pnpm.overrides b: "2"']);
  assert.deepEqual(forced('pnpm-workspace.yaml', 'packages:\n  - a\noverrides:\n  # why\n  b: 2\ncatalog:\n  c: 3\n'),
    ['overrides b: 2']);
  assert.deepEqual(forced('x/Cargo.toml', '[dependencies]\na = "1"\n[patch.crates-io]\nb = { git = "u" }\n\n'
    + '[patch.crates-io.c]\npath = "c"\n[profile.dev]\ndebug = 1\n'),
  ['patch b = { git = "u" }', 'patch [patch.crates-io.c]', 'patch path = "c"']);
  assert.deepEqual(forced('go.mod', 'module m\nrequire a v1\nreplace a => b v2\nreplace (\n\tc v1 => ../c\n)\n'),
    ['replace a => b v2', 'replace c v1 => ../c']);
});

test('reads each issue one time, and lists a patch file one time', () => withRepository({
  'src/a.js': '// o/r#5\n// o/r#1\n// o/r#2\n',
  'src/b.js': '// Workaround for o/r#1\n// Remove this when o/r#3 is fixed.\n// Workaround: o/r#2\n',
  'docs.md': '<!-- o/r#4 -->',
  'patches/x.patch': '+// Remove this when done.',
  'patches/y.patch': '',
  'package.json': '{"pnpm": {"patchedDependencies": {"x": "patches/x.patch"}}}',
  'bad/package.json': '{',
}, async (root) => {
  const reads = [];
  const result = await workarounds(root, { exclude: [], limit: 3 }, async (issue) => {
    reads.push(issue);
    return issue === 'o/r#3' ? null : { state: issue === 'o/r#1' ? 'closed' : 'open' };
  });
  assert.deepEqual(reads.sort(), ['o/r#1', 'o/r#2', 'o/r#3']);
  assert.deepEqual(result.closedIssues.map(({ issue, places }) => [issue, places.map(({ place }) => place)]),
    [['o/r#1', ['src/a.js:2', 'src/b.js:1']]]);
  assert.equal(result.openIssues, 1);
  assert.deepEqual(result.unknownIssues.map(({ issue }) => issue), ['o/r#3']);
  assert.equal(result.unreadIssues, 1); // o/r#5 gives no reason.
  assert.equal(result.conditions.length, 3);
  assert.deepEqual(result.forced.map(({ kind }) => kind), ['pnpm.patchedDependencies', 'patch-file']);
  assert.deepEqual(result.errors.map(({ path }) => path), ['bad/package.json']);
}));

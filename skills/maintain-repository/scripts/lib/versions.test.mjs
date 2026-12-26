import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { withRepository } from './fixtures.mjs';
import { cargoDependencies, declaredVersions } from './versions.mjs';

test('npm versions: finds only real differences', () => withRepository({
  'package.json': '{"dependencies": {"a": "^1", "b": "^1", "c": "workspace:*"}}',
  'app/package.json': '{"devDependencies": {"a": "^2", "b": "^1", "c": "^1"},'
    + ' "peerDependencies": {"b": "*"}}',
  'x/fixtures/y/package.json': '{"dependencies": {"b": "^9"}}',
  'broken/package.json': '{',
}, async (root) => {
  const result = await declaredVersions(root, ['*/fixtures/*']);
  assert.deepEqual(result.duplicates, [{
    ecosystem: 'npm', name: 'a', versions: { '^1': ['package.json'], '^2': ['app/package.json'] },
  }]);
  assert.deepEqual(result.errors.map((error) => error.path), ['broken/package.json']);
}));

test('cargo dependencies: skips local crates, and keeps the git revision', () => {
  const git = 'git+https://example.com/b?rev=abc';
  assert.deepEqual(cargoDependencies({ dependencies: [
    { name: 'a', req: '^1', source: 'registry+x' },
    { name: 'local', req: '^1', source: null, path: '/local' },
    { name: 'b', req: '*', source: git },
  ] }), [['a', '^1'], ['b', git]]);
});

const hasCargo = (() => {
  try {
    execFileSync('cargo', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('cargo versions: reads each workspace one time', { skip: !hasCargo }, () => withRepository({
  'Cargo.toml': '[workspace]\nmembers = ["one", "two"]\nresolver = "2"\n'
    + '[workspace.dependencies]\nshared = "2"\n',
  'one/Cargo.toml': '[package]\nname = "one"\nversion = "0.1.0"\n'
    + '[dependencies]\na = "1"\nshared = { workspace = true }\nold = { package = "a", version = "0.9" }\n',
  'one/src/lib.rs': '',
  'two/Cargo.toml': '[package]\nname = "two"\nversion = "0.1.0"\n'
    + '[dependencies]\na = "^1"\nshared = "2"\none = { path = "../one", version = "0.1" }\n',
  'two/src/lib.rs': '',
}, async (root) => {
  const result = await declaredVersions(root);
  assert.deepEqual(result, {
    manifests: 2, errors: [],
    duplicates: [{
      ecosystem: 'cargo', name: 'a',
      versions: { '^0.9': ['one/Cargo.toml'], '^1': ['one/Cargo.toml', 'two/Cargo.toml'] },
    }],
  });
}));

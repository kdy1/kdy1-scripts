import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('mutate.mjs', import.meta.url));
const CODE = 'export const add = (a, b) =>\n  a + b;\n';
const PATCH = `--- a/code.mjs
+++ b/code.mjs
@@ -1,2 +1,2 @@
 export const add = (a, b) =>
-  a + b;
+  a - b;
`;
const HANG_WHEN_BROKEN = 'if (add(1, 1) !== 2) setInterval(() => {}, 1000);';

const directories = [];
after(() => { for (const dir of directories) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'mutate-test-'));
  directories.push(directory);
  const root = join(directory, 'repo');
  const code = join(root, 'code.mjs');
  const patch = join(directory, 'broken.patch');
  mkdirSync(root);
  writeFileSync(code, CODE);
  writeFileSync(patch, PATCH);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'init');
  const args = (body, ...options) => [SCRIPT, '--patch', patch, '--log-dir', join(directory, 'logs'),
    ...options, '--', process.execPath, '--input-type=module', '-e',
    `import { add } from './code.mjs'; ${body}`];
  return {
    root, code, args,
    run: (body, { options = [], cwd = root } = {}) =>
      spawnSync(process.execPath, args(body, ...options), { cwd, encoding: 'utf8' }),
  };
}

function assertOutcome(body, expected, options) {
  const { code, run } = fixture();
  const result = run(body, { options });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).mutations[0].outcome, expected);
  assert.equal(readFileSync(code, 'utf8'), CODE);
}

test('a test that sees the change kills the mutation', () => {
  assertOutcome('if (add(2, 1) !== 3) process.exit(1);', 'killed');
});

test('a test that does not see the change survives', () => {
  assertOutcome('if (add(2, 0) !== 2) process.exit(1);', 'survived');
});

test('a hanging mutation is a timeout', () => {
  assertOutcome(HANG_WHEN_BROKEN, 'timeout', ['--timeout', '2']);
});

test('rejects a command that fails on the unchanged code', () => {
  const result = fixture().run('process.exit(1);');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fails on the unchanged code/);
});

test('rejects a command that changes the worktree', () => {
  const result = fixture().run("(await import('node:fs')).writeFileSync('new.snap', '');");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /changes the worktree/);
});

test('keeps uncommitted changes', () => {
  const { code, run } = fixture();
  writeFileSync(code, `${CODE}// mine\n`);
  assert.match(run('').stderr, /uncommitted changes/);
  assert.equal(readFileSync(code, 'utf8'), `${CODE}// mine\n`);
});

test('rejects a subdirectory', () => {
  const { root, run } = fixture();
  mkdirSync(join(root, 'sub'));
  assert.match(run('', { cwd: join(root, 'sub') }).stderr, /worktree root/);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`restores the code on ${signal}`, { skip: process.platform === 'win32' }, async () => {
    const { root, code, args } = fixture();
    const child = spawn(process.execPath, args(HANG_WHEN_BROKEN), { cwd: root, stdio: 'ignore' });
    const exit = once(child, 'exit');
    const deadline = Date.now() + 20_000;
    while (readFileSync(code, 'utf8') === CODE && Date.now() < deadline) await sleep(20);
    assert.notEqual(readFileSync(code, 'utf8'), CODE);
    child.kill(signal);
    assert.equal((await exit)[0], 1);
    assert.equal(readFileSync(code, 'utf8'), CODE);
  });
}

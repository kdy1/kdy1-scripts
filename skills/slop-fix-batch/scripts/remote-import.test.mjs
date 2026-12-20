import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { importCommits } from './remote-import.mjs';
import { patchId } from './patch-id-compare.mjs';

const bot = { name: 'batch-bot[bot]', email: 'bot@users.noreply.github.com' };
function git(repo, ...args) { return execFileSync('git', ['-C', repo, '-c', 'user.name=Human', '-c', 'user.email=human@example.com', ...args], { encoding: 'utf8' }).trim(); }

// A "remote" clone that holds human-authored work, and a coordinator repository that has only the starting commit.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'remote-import-test-'));
  const remote = join(dir, 'remote'), coordinator = join(dir, 'coordinator');
  execFileSync('git', ['init', '-q', '-b', 'main', remote]);
  writeFileSync(join(remote, 'a.txt'), 'one\ntwo\n'); git(remote, 'add', '.'); git(remote, 'commit', '-qm', 'base');
  const startSha = git(remote, 'rev-parse', 'HEAD');
  execFileSync('git', ['clone', '-q', remote, coordinator]);
  writeFileSync(join(remote, 'a.txt'), 'one\ntwo\nthree\n'); git(remote, 'commit', '-qam', 'fix: add three\n\nBody line.');
  writeFileSync(join(remote, 'b.bin'), Buffer.from([0, 1, 2, 255, 254, 0, 7])); git(remote, 'add', '.'); git(remote, 'commit', '-qm', 'test: add binary fixture');
  return { dir, remote, coordinator, startSha, tip: git(remote, 'rev-parse', 'HEAD') };
}

test('a format-patch mailbox is re-created with the coordinator identity and the same change', () => {
  const f = fixture();
  try {
    const mailbox = join(f.dir, 'work.mbox');
    writeFileSync(mailbox, execFileSync('git', ['-C', f.remote, 'format-patch', '--binary', '--stdout', `${f.startSha}..${f.tip}`]));
    const expected = patchId(f.remote, f.tip, f.startSha).id;
    const config = git(f.coordinator, 'config', '--local', '--list');
    const result = importCommits({ repo: f.coordinator, startSha: f.startSha, branch: 'kdy1/x-work', mailbox, identity: bot, expectPatchId: expected });
    assert.equal(git(f.coordinator, 'config', '--local', '--list'), config);
    assert.equal(result.commits.length, 2);
    assert.equal(result.patchIdVerified, true);
    assert.equal(git(f.coordinator, 'rev-parse', `${result.finalSha}^{tree}`), git(f.remote, 'rev-parse', `${f.tip}^{tree}`));
    assert.equal(git(f.coordinator, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', result.finalSha), `${bot.name} <${bot.email}>|${bot.name} <${bot.email}>`);
    assert.equal(git(f.coordinator, 'log', '--format=%an', `${f.startSha}..${result.finalSha}`).split('\n').every(n => n === bot.name), true);
    assert.equal(git(f.coordinator, 'log', '-1', '--format=%B', result.commits[0]), 'fix: add three\n\nBody line.');
    assert.equal(git(f.coordinator, 'rev-parse', 'refs/heads/kdy1/x-work'), result.finalSha);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('a fetched range is re-created and a wrong patch-id or an existing branch is refused', () => {
  const f = fixture();
  try {
    git(f.coordinator, 'fetch', '-q', f.remote, 'main');
    const range = `${f.startSha}..${f.tip}`;
    assert.throws(() => importCommits({ repo: f.coordinator, startSha: f.startSha, branch: 'w', range, identity: bot, expectPatchId: 'f'.repeat(40) }), /differs from the reported/);
    assert.throws(() => git(f.coordinator, 'rev-parse', '--verify', '-q', 'refs/heads/w'));
    const result = importCommits({ repo: f.coordinator, startSha: f.startSha, branch: 'w', range, identity: bot });
    assert.equal(git(f.coordinator, 'rev-parse', `${result.finalSha}^{tree}`), git(f.coordinator, 'rev-parse', `${f.tip}^{tree}`));
    assert.notEqual(result.finalSha, f.tip);
    assert.throws(() => importCommits({ repo: f.coordinator, startSha: f.startSha, branch: 'w', range, identity: bot }), /already exists/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('a range that does not start at the assigned SHA and invalid inputs are rejected', () => {
  const f = fixture();
  try {
    git(f.coordinator, 'fetch', '-q', f.remote, 'main');
    const mid = git(f.coordinator, 'rev-parse', `${f.tip}^`);
    assert.throws(() => importCommits({ repo: f.coordinator, startSha: f.startSha, branch: 'w2', range: `${mid}..${f.tip}`, identity: bot }), /starting SHA/);
    assert.throws(() => importCommits({ repo: f.coordinator, startSha: f.startSha, branch: '-bad', range: `${f.startSha}..${f.tip}`, identity: bot }), /branch/);
    assert.throws(() => importCommits({ repo: f.coordinator, startSha: f.startSha, branch: 'w3', identity: bot }), /exactly one/);
    assert.throws(() => importCommits({ repo: f.coordinator, startSha: f.startSha, branch: 'w3', range: `${f.startSha}..${f.tip}` }), /identity/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { comparePatchIds, parseSide } from './patch-id-compare.mjs';

function git(repo, ...args) { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim(); }

function fixture() {
  const repo = mkdtempSync(join(tmpdir(), 'patch-id-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  return repo;
}

test('a rebased commit keeps its patch-id while a changed commit does not', () => {
  const repo = fixture();
  try {
    git(repo, 'switch', '-qc', 'work');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\nfour\n');
    git(repo, 'commit', '-qam', 'work');
    git(repo, 'switch', '-q', 'main');
    writeFileSync(join(repo, 'b.txt'), 'unrelated\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'main moves');
    git(repo, 'switch', '-qc', 'rebased', 'work');
    git(repo, 'rebase', '-q', 'main');
    const same = comparePatchIds(repo, 'work', 'rebased');
    assert.equal(same.equal, true);
    assert.notEqual(git(repo, 'rev-parse', 'work'), git(repo, 'rev-parse', 'rebased'));
    git(repo, 'switch', '-qc', 'changed', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\nfive\n');
    git(repo, 'commit', '-qam', 'different');
    const different = comparePatchIds(repo, 'work', 'changed');
    assert.equal(different.equal, false);
    assert.match(different.reason, /differ/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('a squashed range compares equal to the single commit with the same change', () => {
  const repo = fixture();
  try {
    git(repo, 'switch', '-qc', 'two-commits');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\nfour\n'); git(repo, 'commit', '-qam', 'first');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n'); git(repo, 'commit', '-qam', 'second');
    git(repo, 'switch', '-qc', 'squashed', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n'); git(repo, 'commit', '-qam', 'squash');
    assert.equal(comparePatchIds(repo, 'main..two-commits', 'squashed').equal, true);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('empty diffs never compare equal and invalid revisions are rejected', () => {
  const repo = fixture();
  try {
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'empty');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'empty again');
    const result = comparePatchIds(repo, 'HEAD', 'HEAD~1');
    assert.equal(result.equal, false);
    assert.match(result.reason, /empty/);
    assert.throws(() => comparePatchIds(repo, '--output=x', 'HEAD'), /Invalid revision/);
    assert.deepEqual(parseSide('a..b'), { base: 'a', rev: 'b' });
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

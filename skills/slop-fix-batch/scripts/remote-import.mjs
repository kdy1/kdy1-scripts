#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { check, cli, nonempty, sha } from './helper-common.mjs';
import { patchId } from './patch-id-compare.mjs';

// Imports the commits of a remote implementation worker into the coordinator repository as a new local branch.
// The remote machine shares no object database with the coordinator, so the worker returns either a `git format-patch`
// mailbox or a revision range that the coordinator already fetched. The import re-creates each commit on the assigned
// starting SHA with the coordinator's identity (the batch bot in a gh-bot-auth batch), so no remote author reaches the
// PR: a squash merge would add every commit author as a Co-authored-by trailer.
// The import uses Git plumbing (read-tree, apply --cached, commit-tree), which runs no commit hooks. The worker already ran the
// repository hooks and checks before handoff; the import changes no content. It checks that the imported change carries the
// patch-id the worker reported.
function git(repo, args, { input, env } = {}) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', input, env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024 });
}

function identityEnv(identity) {
  const { name, email } = identity;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

function patchesFromMailbox(repo, mailbox, work) {
  const dir = join(work, 'split');
  mkdirSync(dir);
  const count = Number(git(repo, ['mailsplit', `-o${dir}`, mailbox]).trim());
  check(count > 0, 'The mailbox contains no patches');
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name);
    const msg = join(work, `${name}.msg`), patch = join(work, `${name}.patch`);
    const head = git(repo, ['mailinfo', msg, patch], { input: readFileSync(file) });
    const subject = /^Subject: (.*)$/m.exec(head)?.[1] ?? '';
    check(subject, 'A patch has no subject');
    const body = readFileSync(msg, 'utf8').trim();
    out.push({ message: body ? `${subject}\n\n${body}\n` : `${subject}\n`, patch });
  }
  return out;
}

export function importCommits({ repo, startSha, branch, mailbox, range, identity, expectPatchId, force = false }) {
  nonempty(repo, 'repository'); sha(startSha);
  check(/^[A-Za-z0-9._\/-]+$/.test(nonempty(branch, 'branch')) && !branch.startsWith('-') && !branch.includes('..'), 'Invalid branch name');
  check(Boolean(mailbox) !== Boolean(range), 'Pass exactly one of a mailbox or a range');
  check(identity?.name && identity?.email, 'Missing commit identity');
  git(repo, ['cat-file', '-e', `${startSha}^{commit}`]);
  const ref = `refs/heads/${branch}`;
  const existing = (() => { try { return git(repo, ['rev-parse', '--verify', '-q', ref]).trim(); } catch { return null; } })();
  check(!existing || force, `Branch ${branch} already exists at ${existing}`);

  const work = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'remote-import-'));
  try {
    const env = { ...identityEnv(identity), GIT_INDEX_FILE: join(work, 'index') };
    let steps;
    if (range) {
      const [base, tip] = range.split('..');
      check(base && tip, 'Invalid range');
      check(git(repo, ['rev-parse', `${base}^{commit}`]).trim() === startSha, 'The range must start at the assigned starting SHA; ask the worker to rebase onto it or send a mailbox');
      const commits = git(repo, ['rev-list', '--reverse', '--first-parent', `${base}..${tip}`]).trim().split('\n').filter(Boolean);
      check(commits.length > 0, 'The range contains no commits');
      check(git(repo, ['rev-list', '--merges', `${base}..${tip}`]).trim() === '', 'The range contains a merge commit');
      let previous = startSha;
      for (const c of commits) {
        check(git(repo, ['rev-parse', `${c}^`]).trim() === previous, 'The range is not linear from the starting SHA');
        previous = c;
      }
      steps = commits.map(c => ({ message: git(repo, ['log', '-1', '--format=%B', c]).replace(/\n+$/, '\n'), tree: git(repo, ['rev-parse', `${c}^{tree}`]).trim() }));
    } else {
      steps = patchesFromMailbox(repo, mailbox, work);
    }
    let parent = startSha;
    const created = [];
    for (const step of steps) {
      let tree = step.tree;
      if (!tree) {
        git(repo, ['read-tree', parent], { env });
        git(repo, ['apply', '--cached', '--binary', step.patch], { env });
        tree = git(repo, ['write-tree'], { env }).trim();
      }
      parent = git(repo, ['commit-tree', tree, '-p', parent, '-F', '-'], { env, input: step.message }).trim();
      created.push(parent);
    }
    const finalSha = created.at(-1);
    const id = patchId(repo, finalSha, startSha).id;
    if (expectPatchId) check(id === expectPatchId, `Imported patch-id ${id} differs from the reported ${expectPatchId}`);
    git(repo, ['update-ref', ref, finalSha, ...(existing ? [existing] : [''])]);
    return { version: 1, complete: true, branch, startSha, commits: created, finalSha, patchId: id, patchIdVerified: Boolean(expectPatchId) };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

cli(import.meta.url, 'remote-import.mjs <input.json>  input: {version:1, repo, startSha, branch, mailbox | range, identity:{name,email}, expectPatchId?, force?}', args => {
  check(args.length === 1, 'Usage: remote-import.mjs <input.json>');
  const input = JSON.parse(readFileSync(args[0], 'utf8'));
  check(input.version === 1, 'Unsupported version');
  return importCommits(input);
});

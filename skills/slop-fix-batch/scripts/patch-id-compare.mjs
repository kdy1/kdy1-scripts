#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { check, cli } from './helper-common.mjs';

// Compares the stable patch-id of two commits (or of a commit range tip against a base) so the coordinator can
// prove that a remote or earlier-validated SHA and a rebased PR head carry the same change.
// A remote worker validates the worker SHA; integration and merge-time rebases change SHAs but not the patch.
// Equal patch-ids mean the validation covers the PR head. Different ids mean the change differs: re-validate.
function git(repo, args, input) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024 });
}

export function patchId(repo, rev, base) {
  check(/^[A-Za-z0-9._\/~^@{}-]+$/.test(rev) && !rev.startsWith('-'), 'Invalid revision');
  const parent = base ?? `${rev}^`;
  check(/^[A-Za-z0-9._\/~^@{}-]+$/.test(parent) && !parent.startsWith('-'), 'Invalid base revision');
  const diff = git(repo, ['diff', '--no-ext-diff', '--binary', parent, rev]);
  if (!diff) return { id: null, empty: true };
  const out = git(repo, ['patch-id', '--stable'], diff).trim();
  return { id: out.split(/\s+/)[0] || null, empty: false };
}

// Each side is `rev` (single commit against its parent) or `base..rev` (squashed range).
export function parseSide(side) {
  check(typeof side === 'string' && side.length > 0, 'Missing revision');
  const match = /^(.+)\.\.(.+)$/.exec(side);
  return match ? { base: match[1], rev: match[2] } : { rev: side };
}

export function comparePatchIds(repo, left, right) {
  const a = parseSide(left), b = parseSide(right);
  const l = patchId(repo, a.rev, a.base), r = patchId(repo, b.rev, b.base);
  const equal = l.id !== null && l.id === r.id;
  return {
    version: 1,
    equal,
    left: { revision: left, patchId: l.id },
    right: { revision: right, patchId: r.id },
    reason: l.empty || r.empty ? 'A side has an empty diff; empty patches never count as equal.' : equal ? 'Patch-ids match.' : 'Patch-ids differ; re-validate the right side.',
  };
}

cli(import.meta.url, 'patch-id-compare.mjs <repo> <left> <right>  (each side: <rev> or <base>..<rev>); exit 2 when the patch-ids differ', args => {
  check(args.length === 3, 'Usage: patch-id-compare.mjs <repo> <left> <right>');
  const result = comparePatchIds(args[0], args[1], args[2]);
  if (!result.equal) result.status = 'blocked';
  return result;
});

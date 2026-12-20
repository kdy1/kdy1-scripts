#!/usr/bin/env node
import { gitIdentityPolicy } from './git-identity.mjs';
import { absolute, check, cli, nonempty, object, readJson, save, version } from './helper-common.mjs';

// Builds the self-contained brief for a read-only diagnostic job on a linked machine (see references/remote-workers.md,
// "Diagnostic jobs on linked machines"). A diagnostic job reads a pull request branch, reruns a command and returns a
// short verdict. It never edits the branch, never pushes and never writes to GitHub or Linear, so the linked machine
// needs no GitHub credentials and the coordinator reads only a few lines of the answer.
export const roles = ['ci-triage', 'repro', 'conflict-triage', 'linux-validation'];

const VERDICTS = {
  'ci-triage': 'FLAKY | CODE-DEFECT | CONFLICT | INFRASTRUCTURE | UNKNOWN',
  repro: 'PASSES <n> OF <total> RUNS | FAILS <n> OF <total> RUNS',
  'conflict-triage': 'TRIVIAL | NEEDS-JUDGMENT | OBSOLETE (an equivalent change is already on the base branch)',
  'linux-validation': 'PASS | FAIL | BLOCKED',
};

const STEPS = {
  'ci-triage': input => [
    'Run the failed check command(s) once on the branch head. If it fails, run it twice more on the same head.',
    'Classify the failure: FLAKY (passes on some runs of the same head), CODE-DEFECT (fails on every run and the failing assertion touches the changed files), CONFLICT (the branch does not merge or build against the base branch), INFRASTRUCTURE (missing credentials, network, disk or tool errors that a code change cannot fix), UNKNOWN.',
    `Also run the same command on the base branch (${input.baseBranch}) detached worktree when the failure is not obviously caused by the changed files, and report whether it fails there too.`,
  ],
  repro: input => [
    `Run the command ${input.repeat} times in a row on the branch head, one run after the other, and record how many runs pass and fail.`,
    'Report the first failing run\'s assertion text or error line, and the elapsed time of one passing run.',
  ],
  'conflict-triage': input => [
    `Run git fetch origin ${input.baseBranch} and git merge-tree --write-tree origin/${input.baseBranch} HEAD (or git merge --no-commit --no-ff in the detached worktree, then git merge --abort) to list the conflicting files.`,
    'For each conflicting file name the base-branch commit that last changed the conflicting lines (git log -1 --format=%h%x20%s) and say whether that change already contains the intent of this branch.',
    'Do not resolve, commit or push anything.',
  ],
  'linux-validation': () => [
    'Run the commands named in the validation line on the branch head and report each one as PASS, FAIL or BLOCKED with the exit code.',
    'A command that needs a missing credential, a missing tool or a native platform that this machine does not have is BLOCKED. Name exactly what is missing and never report it as passed.',
  ],
};

export function buildDiagnoseMessage(input) {
  check(roles.includes(input.role), `Unknown diagnostic role: ${input.role}`);
  nonempty(input.repository, 'repository'); absolute(input.checkoutPath);
  const pr = object(input.pr, 'pr');
  check(Number.isSafeInteger(pr.number) && pr.number > 0, 'Invalid pull request number');
  // Branch and base names reach a shell command; allow only the characters Git refs use in this repository.
  const ref = /^[A-Za-z0-9._\/-]+$/;
  check(ref.test(nonempty(pr.headBranch, 'head branch')) && !pr.headBranch.startsWith('-') && !pr.headBranch.includes('..'), 'Invalid head branch');
  const baseBranch = input.baseBranch ?? 'main';
  check(ref.test(baseBranch) && !baseBranch.startsWith('-') && !baseBranch.includes('..'), 'Invalid base branch');
  if (input.role === 'repro') { nonempty(input.command, 'command'); check(Number.isSafeInteger(input.repeat) && input.repeat >= 2 && input.repeat <= 50, 'repeat must be 2 to 50'); }
  if (input.role === 'ci-triage') check(Array.isArray(input.failedChecks) && input.failedChecks.length > 0, 'Missing failed checks');
  if (input.role === 'linux-validation') check(Array.isArray(input.commands) && input.commands.length > 0, 'Missing validation commands');
  const resolved = { ...input, baseBranch };
  const lines = [
    `READ-ONLY DIAGNOSTIC JOB (${input.role}) for pull request #${pr.number} of ${input.repository}.`,
    '',
    'You run on a linked machine. Do not edit the branch, do not commit to it, do not push, do not open or comment on pull requests or issues, and do not write to Linear. This machine has no GitHub write access and needs none. Use disposable resources only and remove every worktree and temporary file that you create. Run every command in `bash -lc`. The installed tools are under ~/.local and ~/.cargo; `jq` may be missing, so use python3 for JSON.',
    '',
    gitIdentityPolicy,
    '',
    'SETUP:',
    `1. cd ${input.checkoutPath}; git fetch origin ${pr.headBranch} ${baseBranch}`,
    `2. git worktree add --detach ../diag-${pr.number} FETCH_HEAD (the PR head), then cd ../diag-${pr.number}. A new worktree does not change your shell directory. Run every later command in that worktree and check that git rev-parse --show-toplevel prints it. Record the SHA with git rev-parse HEAD. Run pnpm install --frozen-lockfile in it only when the commands need node_modules; add no dependencies.`,
    ...(pr.headSha ? [`3. Confirm that the head SHA starts with ${pr.headSha.slice(0, 12)}; if it differs, report HEAD-MOVED with the SHA you found and stop.`] : []),
    '',
    'STEPS:',
    ...STEPS[input.role](resolved).map((step, i) => `${i + 1}. ${step}`),
    '',
  ];
  if (input.role === 'ci-triage') lines.push(`Failed checks to reproduce: ${input.failedChecks.join('; ')}.`, ...(input.command ? [`Command: ${input.command}`] : []), '');
  if (input.role === 'repro') lines.push(`Command: ${input.command}`, '');
  if (input.role === 'linux-validation') lines.push('Commands:', ...input.commands.map(c => `- ${c}`), '');
  lines.push(
    'RETURN: at most 25 lines, nothing else. Line 1: `VERDICT: ' + VERDICTS[input.role] + '`. Then the tested head SHA, the exact commands that you ran with their exit codes, the key output lines (an assertion, an error or a count, at most 10 lines), the operating system and architecture, and the elapsed time. Never paste whole logs or diffs. Before you reply, cd back to the main checkout and remove the worktree with git worktree remove --force ../diag-' + pr.number + '.',
  );
  return lines.join('\n');
}

export function buildDiagnose(input) {
  version(input); absolute(input.outPath);
  const message = buildDiagnoseMessage(input);
  save(input.outPath, { message });
  return { version: 1, complete: true, role: input.role, pr: input.pr.number, messagePath: input.outPath, bytes: Buffer.byteLength(message) };
}

cli(import.meta.url, `remote-diagnose.mjs <input.json>  input: {version:1, role: ${roles.join('|')}, repository, checkoutPath, baseBranch?, pr:{number, headBranch, headSha?}, failedChecks? (ci-triage), command? (repro, ci-triage), repeat? (repro), commands? (linux-validation), outPath}; writes {message} to outPath`, args => {
  check(args.length === 1, 'Usage: remote-diagnose.mjs <input.json>');
  return buildDiagnose(readJson(args[0]));
});

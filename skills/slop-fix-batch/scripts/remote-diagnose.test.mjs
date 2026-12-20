import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDiagnose, buildDiagnoseMessage, roles } from './remote-diagnose.mjs';

const base = { version: 1, repository: 'github.com/o/r', checkoutPath: '/home/agent/projects/r', pr: { number: 12, headBranch: 'kdy1/fix-it', headSha: 'a'.repeat(40) } };

test('every role renders the read-only contract, its steps and a short return format', () => {
  const inputs = {
    'ci-triage': { failedChecks: ['e2e'], command: 'pnpm exec turbo run test:e2e --filter=app' },
    repro: { command: 'go test ./x -run TestY -count=1', repeat: 20 },
    'conflict-triage': {},
    'linux-validation': { commands: ['go vet ./...', 'go test ./x'] },
  };
  assert.deepEqual(Object.keys(inputs).sort(), [...roles].sort());
  for (const role of roles) {
    const message = buildDiagnoseMessage({ ...base, role, ...inputs[role] });
    assert.match(message, /READ-ONLY DIAGNOSTIC JOB/);
    assert.match(message, /do not push/);
    assert.match(message, /Never change `user.name`, `user.email`.*any Git config file/);
    assert.match(message, /cd \/home\/agent\/projects\/r; git fetch origin kdy1\/fix-it main/);
    assert.match(message, /at most 25 lines/);
    assert.match(message, /VERDICT:/);
    assert.match(message, /Confirm that the head SHA starts with aaaaaaaaaaaa/);
    // A new worktree does not change the shell directory, so the brief must enter it before it records or tests anything.
    assert.match(message, /git worktree add --detach \.\.\/diag-12 FETCH_HEAD \(the PR head\), then cd \.\.\/diag-12\./);
    assert.match(message, /git rev-parse --show-toplevel/);
    assert.match(message, /git worktree remove --force \.\.\/diag-12\./);
    assert.doesNotMatch(message, /\$\{/);
  }
});

test('role specific content reaches the brief', () => {
  assert.match(buildDiagnoseMessage({ ...base, role: 'repro', command: 'go test ./x', repeat: 7 }), /Run the command 7 times/);
  assert.match(buildDiagnoseMessage({ ...base, role: 'ci-triage', failedChecks: ['e2e', 'quality'] }), /Failed checks to reproduce: e2e; quality/);
  assert.match(buildDiagnoseMessage({ ...base, role: 'conflict-triage', baseBranch: 'develop' }), /git fetch origin develop/);
  assert.match(buildDiagnoseMessage({ ...base, role: 'linux-validation', commands: ['go vet ./...'] }), /- go vet \.\/\.\.\./);
});

test('invalid input is rejected before a brief is built', () => {
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'implement' }), /Unknown diagnostic role/);
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'conflict-triage', pr: { number: 12, headBranch: 'x; rm -rf /' } }), /Invalid head branch/);
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'conflict-triage', pr: { number: 12, headBranch: '--upload-pack=x' } }), /Invalid head branch/);
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'conflict-triage', baseBranch: 'a..b' }), /Invalid base branch/);
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'conflict-triage', pr: { number: 0, headBranch: 'x' } }), /pull request number/);
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'repro', command: 'go test', repeat: 1 }), /repeat/);
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'repro', command: 'go test', repeat: 51 }), /repeat/);
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'ci-triage', failedChecks: [] }), /failed checks/);
  assert.throws(() => buildDiagnoseMessage({ ...base, role: 'linux-validation', commands: [] }), /validation commands/);
  assert.throws(() => buildDiagnoseMessage({ ...base, checkoutPath: 'relative', role: 'conflict-triage' }), /absolute/);
});

test('buildDiagnose saves the message and reports its size', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-diagnose-'));
  try {
    const outPath = join(dir, 'brief.json');
    const result = buildDiagnose({ ...base, role: 'conflict-triage', outPath });
    assert.equal(result.complete, true);
    assert.equal(result.pr, 12);
    assert.match(JSON.parse(readFileSync(outPath, 'utf8')).message, /conflict-triage/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

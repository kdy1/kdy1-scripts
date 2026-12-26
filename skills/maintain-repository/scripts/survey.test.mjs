import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  cargoDependencies, classifyRenovate, declaredVersions, findFlakes, selectRuns, summarizeMain,
  summarizeStreak, summarizeTimes, waitForMain,
} from './survey.mjs';

const at = (second) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const run = (id, conclusion = 'success', changes = {}) => ({
  id, conclusion, name: 'CI', path: 'ci.yml', event: 'push', head_sha: 'a', run_attempt: 1,
  status: 'completed', created_at: at(id), html_url: `run/${id}`,
  head_repository: { full_name: 'o/r' }, repository: { full_name: 'o/r' }, ...changes,
});

const job = (id, conclusion = 'success', { name = 'test', start = 0, end = 10, steps = [] } = {}) => ({
  id, name, conclusion, html_url: `job/${id}`, created_at: at(0), started_at: at(start),
  completed_at: at(end),
  steps: steps.map(([step, result, time]) => (
    { name: step, conclusion: result, started_at: at(0), completed_at: at(time) })),
});

test('a red streak gives the range that broke main', () => {
  const entry = summarizeStreak([
    run(5, 'cancelled', { head_sha: 'e' }), run(4, 'failure', { head_sha: 'd' }),
    run(3, 'skipped', { head_sha: 'x' }), run(2, 'timed_out', { head_sha: 'c' }),
    run(1, 'success', { head_sha: 'b' })]);
  assert.deepEqual([entry.red, entry.sha, entry.firstRedSha, entry.lastGreenSha, entry.redRuns],
    [true, 'd', 'c', 'b', 2]);
});

test('a workflow that was never green has no last green commit', () => {
  const entry = summarizeStreak([run(2, 'failure'), run(1, 'failure', { head_sha: 'first' })]);
  assert.deepEqual([entry.redRuns, entry.firstRedSha, entry.lastGreenSha], [2, 'first', null]);
});

test('an older failure does not make a green workflow red', () => {
  assert.equal(summarizeStreak([run(2), run(1, 'failure')]).red, false);
});

const summarize = (runs, external = []) =>
  summarizeMain([{ workflow: { name: 'CI', path: 'ci.yml' }, runs }], external);

test('main status ignores a fork branch and pull request runs', () => {
  const fork = run(3, 'failure', { head_repository: { full_name: 'other/r' } });
  assert.equal(summarize([fork, run(2, 'failure', { event: 'pull_request' }), run(1)]).green, true);
});

test('main status reports external failures and running workflows', () => {
  const status = summarize([run(2, null, { status: 'in_progress' }), run(1)],
    [{ name: 'deploy', app: null, url: '', state: 'FAILURE' }]);
  assert.equal(status.green, false);
  assert.equal(status.pending.length, 1);
});

/** Return timedOut and the time that passed on a fake clock. */
async function wait(isPending, timeout) {
  let clock = 0;
  const result = await waitForMain(async () => ({ pending: isPending(clock) ? ['run'] : [] }),
    timeout, { now: () => clock, pause: async (time) => { clock += time; } });
  return [result.timedOut, clock];
}

test('wait stops at the limit', async () => {
  assert.deepEqual(await wait(() => true, 100), [true, 100]);
  assert.deepEqual(await wait(() => false, 5), [false, 5]);
});

test('wait sees runs that start after the merge', async () => {
  assert.deepEqual(await wait((now) => now > 50 && now < 200, 1000), [false, 240]);
});

const flakes = (runs, jobs) =>
  findFlakes(selectRuns(runs, 5).reruns, new Map(Object.entries(jobs).map(([k, v]) => [Number(k), v])));

test('a rerun that passes is a flake', () => {
  const failed = job(1, 'failure', { steps: [['unit', 'failure', 5]] });
  const [flake] = flakes([run(1, 'success', { event: 'pull_request', run_attempt: 2 })],
    { 1: [failed, job(2, 'success', { start: 20, end: 30 })] });
  assert.deepEqual([flake.job, flake.failures, flake.failedSteps], ['test', 1, { unit: 1 }]);
});

test('only runs of the same code are comparable', () => {
  const jobs = { 1: [job(1, 'failure')], 2: [job(2, 'success', { start: 1 })] };
  assert.equal(flakes([run(1, 'failure'), run(2)], jobs).length, 1);
  assert.deepEqual(flakes([run(1, 'failure'), run(2, 'success', { head_sha: 'b' })], jobs), []);
  // The base of a pull request can change between two runs of one head commit.
  const event = { event: 'pull_request' };
  assert.deepEqual(flakes([run(1, 'failure', event), run(2, 'success', event)], jobs), []);
});

test('a job that fails again is not a flake', () => {
  const jobs = { 1: [job(1, 'failure'), job(2, 'failure', { start: 20, end: 30 })] };
  assert.deepEqual(flakes([run(1, 'failure', { run_attempt: 2 })], jobs), []);
});

test('a copied job of a partial rerun counts one time', () => {
  const jobs = {
    1: [job(1, 'failure'), job(2, 'failure'), job(3, 'success', { start: 20, end: 30 })],
  };
  assert.equal(flakes([run(1, 'success', { run_attempt: 2 })], jobs)[0].failures, 1);
});

test('times find the job and the step that decide the wall time', () => {
  const times = summarizeTimes([run(1)], new Map([[1, [
    job(1, 'success', { name: 'lint', end: 5 }),
    job(2, 'success', { start: 2, end: 40, steps: [['run', 'success', 8], ['build', 'success', 30]] }),
  ]]]));
  assert.deepEqual([times.medianWallSeconds, times.medianJobSecondsTotal], [40, 43]);
  const [slowest] = times.jobs;
  assert.deepEqual([slowest.job, slowest.finishedLast, slowest.medianQueueSeconds,
    slowest.slowestSteps[0].step], ['test', 1, 2, 'build']);
});

const pr = (changes = {}) => ({
  number: 1, url: '', title: '', headRefName: 'renovate/x', headRefOid: 'a', baseRefName: 'main',
  createdAt: '', labels: [], isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  reviewDecision: '', statusCheckRollup: [], autoMergeRequest: null,
  commits: [{ oid: 'a', authors: [{ login: 'renovate[bot]' }] }], ...changes,
});

test('Renovate states', () => {
  const classify = (changes) => {
    const { state, blockers, waits } = classifyRenovate(pr(changes));
    return [state, blockers, waits];
  };
  const age = { context: 'renovate/stability-days', state: 'PENDING', startedAt: '1' };
  assert.deepEqual(classify(), ['ready', [], []]);
  assert.deepEqual(classify({ mergeable: 'CONFLICTING' }), ['blocked', ['conflict'], []]);
  assert.deepEqual(classify({ statusCheckRollup: [age] }), ['waiting', [], ['pending-checks']]);
  assert.deepEqual(classify({ reviewDecision: 'REVIEW_REQUIRED' }),
    ['waiting', [], ['review-required']]);
});

test('Renovate checks: a running check is pending, and the newest result counts', () => {
  const old = { name: 't', workflowName: 'CI', conclusion: 'FAILURE', startedAt: '1' };
  const state = (...statusCheckRollup) => classifyRenovate(pr({ statusCheckRollup })).state;
  const passed = { ...old, conclusion: 'SUCCESS', startedAt: '2' };
  assert.equal(state(old, passed), 'ready');
  assert.equal(state(passed, old), 'ready');
  assert.equal(state({ ...old, conclusion: '', status: 'IN_PROGRESS' }), 'waiting');
});

test('reports commits by others', () => {
  const commits = [{ oid: 'b', authors: [{ login: 'someone' }] }];
  assert.deepEqual(classifyRenovate(pr({ commits })).commitsByOthers, ['b']);
});

async function withRepository(files, check) {
  const root = mkdtempSync(join(tmpdir(), 'survey-test-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    await check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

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

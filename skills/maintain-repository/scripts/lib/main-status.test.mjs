import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from './fixtures.mjs';
import { summarizeMain, summarizeStreak, waitForMain } from './main-status.mjs';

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

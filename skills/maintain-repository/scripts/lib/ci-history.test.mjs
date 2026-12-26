import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFlakes, selectRuns, summarizeTimes } from './ci-history.mjs';
import { at, run } from './fixtures.mjs';

const job = (id, conclusion = 'success', { name = 'test', start = 0, end = 10, steps = [] } = {}) => ({
  id, name, conclusion, html_url: `job/${id}`, created_at: at(0), started_at: at(start),
  completed_at: at(end),
  steps: steps.map(([step, result, time]) => (
    { name: step, conclusion: result, started_at: at(0), completed_at: at(time) })),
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

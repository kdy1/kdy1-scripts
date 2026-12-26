import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareSelection, findRules } from './job-selection.mjs';

test('finds the rules that select jobs from the changed files', () => {
  const text = `on:
  pull_request:
    paths: ['src/**']
    # paths-ignore: old
jobs:
  a:
    steps:
      - uses: dorny/paths-filter@v3
      - run: pnpm turbo test --affected
      - run: git diff origin/main --name-only
      - run: echo "path: x"
`;
  assert.deepEqual(findRules([{ path: 'ci.yml', text }]).map((rule) => rule.line), [3, 8, 9, 10]);
});

const job = (name, conclusion = 'success') => ({ workflow: 'ci.yml', name, conclusion, url: name });
const pull = (number, jobs, mergeJobs = []) => ({ number, url: '', files: ['a'], jobs, mergeJobs });

test('separates jobs that ran, jobs that were skipped, and workflows that did not start', () => {
  const { jobs, pullRequests: [first, second] } = compareSelection([
    pull(1, [job('unit'), job('docs', 'skipped')]),
    pull(2, [job('unit', 'skipped'), job('unit', 'failure')])]);
  assert.deepEqual([first.ran, first.skipped, first.absent], [['ci.yml / unit'], ['ci.yml / docs'], []]);
  assert.deepEqual([second.ran, second.skipped, second.absent], [['ci.yml / unit'], [], ['ci.yml / docs']]);
  assert.deepEqual(jobs[0], { job: 'ci.yml / unit', ran: 2, skipped: 0 });
});

test('a job is missed only when it failed after the merge and the pull request did not run it', () => {
  const failed = ['unit', 'docs', 'deploy'].map((name) => job(name, 'failure'));
  const { pullRequests } = compareSelection([
    pull(1, [job('unit'), job('docs', 'skipped')], [...failed, job('docs')])]);
  // No pull request has the deploy job, so a rule for changed files does not select it.
  assert.deepEqual(pullRequests[0].missed.map((entry) => entry.job), ['ci.yml / docs']);
});

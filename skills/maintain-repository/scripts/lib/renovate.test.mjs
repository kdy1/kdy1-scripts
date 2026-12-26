import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyRenovate } from './renovate.mjs';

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

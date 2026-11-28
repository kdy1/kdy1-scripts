import test from 'node:test';
import assert from 'node:assert/strict';
import { delegateTaskId, delegateWorkerId } from './delegate-worker-id.mjs';

const session = 'f22a4687-bd42-4c75-b20a-88d5ae8702fd';

test('worker identity percent-encodes the whole delegate task ID', () => {
  const taskId = delegateTaskId(session, 'batch1-impl-deli-2945');
  assert.equal(taskId, `command:mcp:${session}:delegate-task:batch1-impl-deli-2945`);
  assert.equal(delegateWorkerId(taskId), `node:delegated-task:command%3Amcp%3A${session}%3Adelegate-task%3Abatch1-impl-deli-2945`);
});

test('malformed task IDs and session IDs fail', () => {
  assert.throws(() => delegateWorkerId('batch1-impl'), /Unrecognized/);
  assert.throws(() => delegateWorkerId(''), /task ID/);
  assert.throws(() => delegateTaskId('not-a-uuid', 'batch1-x'), /session ID/);
  assert.throws(() => delegateTaskId(session, 'a b'), /client request ID/);
});

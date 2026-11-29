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
  assert.throws(() => delegateWorkerId('has space'), /Unrecognized/);
  assert.throws(() => delegateWorkerId('a/b'), /Unrecognized/);
  assert.throws(() => delegateWorkerId(''), /task ID/);
  assert.throws(() => delegateTaskId('not-a-uuid', 'batch1-x'), /session ID/);
  assert.throws(() => delegateTaskId(session, 'a b'), /client request ID/);
});

test('a remote machine thread ID is encoded verbatim', () => {
  assert.equal(delegateWorkerId('mcp:launch:940e1c60-aaaa'), 'node:delegated-task:mcp%3Alaunch%3A940e1c60-aaaa');
});

test('an identity that a remote delegate already returned in final form is kept verbatim', () => {
  const id = 'node:delegated-task:command%3Amcp%3Af22a4687-bd42-4c75-b20a-88d5ae8702fd%3Aremote-delegate%3Aroundtrip-mac-1';
  assert.equal(delegateWorkerId(id), id);
});

#!/usr/bin/env node
import { check, cli, nonempty } from './helper-common.mjs';

// Builds the worker identity that `batch-coordinator.mjs start` records for a T3 Code `delegate_task` actor.
// The returned task ID embeds a session UUID that changes after environment updates, so never reuse an old UUID:
// derive the identity from the task ID of the delegate that was just created.
export function delegateWorkerId(taskId) {
  nonempty(taskId, 'task ID');
  // A remote delegate returns the identity already in its final form: `node:delegated-task:<percent-encoded task ID>`.
  // Keep it verbatim; encoding it again would never match the worker that the ledger must recognize.
  if (/^node:delegated-task:[A-Za-z0-9._%-]+$/.test(taskId)) return taskId;
  // Local delegates return `command:mcp:<session>:delegate-task:<clientRequestId>`; a remote machine's thread can return another
  // opaque form such as `mcp:launch:<id>`. Accept any identifier without whitespace or path characters and keep it verbatim.
  check(/^[A-Za-z0-9][A-Za-z0-9:._%-]*$/.test(taskId), 'Unrecognized delegate task ID');
  return `node:delegated-task:${encodeURIComponent(taskId)}`;
}

// Reconstructs the task ID from the session UUID and the delegate's clientRequestId (for example `batch1-<assignmentId>`).
export function delegateTaskId(sessionId, clientRequestId) {
  check(/^[0-9a-f-]{36}$/i.test(nonempty(sessionId, 'session ID')), 'Invalid session ID');
  check(/^[A-Za-z0-9._-]+$/.test(nonempty(clientRequestId, 'client request ID')), 'Invalid client request ID');
  return `command:mcp:${sessionId}:delegate-task:${clientRequestId}`;
}

cli(import.meta.url, 'delegate-worker-id.mjs <taskId> | --session <uuid> --request <clientRequestId>', args => {
  if (args[0] === '--session') {
    check(args.length === 4 && args[2] === '--request', 'Usage: delegate-worker-id.mjs --session <uuid> --request <clientRequestId>');
    return { version: 1, taskId: delegateTaskId(args[1], args[3]), worker: delegateWorkerId(delegateTaskId(args[1], args[3])) };
  }
  check(args.length === 1, 'Usage: delegate-worker-id.mjs <taskId>');
  return { version: 1, taskId: args[0], worker: delegateWorkerId(args[0]) };
});

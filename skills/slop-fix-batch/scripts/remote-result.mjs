#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { absolute, check, cli, nonempty, save, sha } from './helper-common.mjs';

// Extracts the result and the commit mailbox from the final message of a remote implementation worker.
// The worker returns fenced blocks labelled slop-fix-result (JSON) and slop-fix-mailbox (git format-patch output).
function block(text, label) {
  const match = new RegExp('```' + label + '\\n([\\s\\S]*?)\\n```', 'g');
  const all = [...text.matchAll(match)];
  return all.length ? all.at(-1)[1] : null;
}

export function parseRemoteResult(text, { groupId, startSha }) {
  const raw = block(text, 'slop-fix-result');
  check(raw, 'The message has no slop-fix-result block');
  let result;
  try { result = JSON.parse(raw); } catch { throw new Error('The slop-fix-result block is not valid JSON'); }
  check(result.groupId === groupId, 'The result is for another group');
  check(result.startSha === startSha, 'The result starts at another SHA');
  sha(result.finalSha);
  check(/^[a-f0-9]{40}$/.test(result.patchId ?? ''), 'Missing patchId');
  check(Array.isArray(result.commits) && result.commits.length > 0 && result.commits.every(c => /^[a-f0-9]{40}$/.test(c)), 'Invalid commits');
  check(result.commits.at(-1) === result.finalSha, 'The last commit must be finalSha');
  check(Array.isArray(result.checks) && result.checks.length > 0, 'Missing checks');
  check(Array.isArray(result.blockers), 'Missing blockers array');
  const status = result.realWorldValidation?.status;
  check(['passed', 'not-applicable', 'blocked', 'failed'].includes(status), 'Invalid realWorldValidation status');
  return { result, mailbox: block(text, 'slop-fix-mailbox'), publishable: status !== 'blocked' && status !== 'failed' && result.blockers.length === 0 };
}

cli(import.meta.url, 'remote-result.mjs <messageFile> <groupId> <startSha> <resultOut> [mailboxOut]', ([messageFile, groupId, startSha, resultOut, mailboxOut]) => {
  check(messageFile && groupId && startSha && resultOut, 'Usage: remote-result.mjs <messageFile> <groupId> <startSha> <resultOut> [mailboxOut]');
  absolute(resultOut);
  const parsed = parseRemoteResult(readFileSync(messageFile, 'utf8'), { groupId: nonempty(groupId, 'group'), startSha });
  save(resultOut, parsed.result);
  let mailboxPath = null;
  if (parsed.mailbox) {
    check(mailboxOut, 'Pass a mailbox output path');
    absolute(mailboxOut);
    // The mailbox is plain text, not JSON.
    writeFileSync(mailboxOut, `${parsed.mailbox}\n`);
    mailboxPath = mailboxOut;
  }
  return { version: 1, complete: true, groupId, finalSha: parsed.result.finalSha, patchId: parsed.result.patchId, resultPath: resultOut, mailboxPath, publishable: parsed.publishable };
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRemoteResult } from './remote-result.mjs';
import { wrapRemoteMessage } from './remote-handoff.mjs';

const start = 'a'.repeat(40), fin = 'b'.repeat(40);
const result = { groupId: 'g1', startSha: start, finalSha: fin, patchId: 'c'.repeat(40), commits: [fin], checks: [{ command: 'go test', result: 'pass', coveredSha: fin }],
  realWorldValidation: { status: 'passed', sha: fin, environment: 'Windows 11 x64', evidence: 'ran' }, blockers: [] };
const text = r => `done\n\`\`\`slop-fix-result\n${JSON.stringify(r)}\n\`\`\`\n\`\`\`slop-fix-mailbox\nFrom x\nSubject: [PATCH] s\n\`\`\`\n`;

test('the last result and mailbox blocks are extracted and validated', () => {
  const parsed = parseRemoteResult(text(result), { groupId: 'g1', startSha: start });
  assert.equal(parsed.publishable, true);
  assert.match(parsed.mailbox, /Subject/);
});

test('blocked validation or blockers make the result not publishable and bad results fail', () => {
  const blocked = parseRemoteResult(text({ ...result, realWorldValidation: { status: 'blocked' }, blockers: ['no elevation'] }), { groupId: 'g1', startSha: start });
  assert.equal(blocked.publishable, false);
  assert.throws(() => parseRemoteResult('no block', { groupId: 'g1', startSha: start }), /no slop-fix-result/);
  assert.throws(() => parseRemoteResult(text(result), { groupId: 'g2', startSha: start }), /another group/);
  assert.throws(() => parseRemoteResult(text({ ...result, startSha: fin }), { groupId: 'g1', startSha: start }), /another SHA/);
  assert.throws(() => parseRemoteResult(text({ ...result, commits: ['d'.repeat(40)] }), { groupId: 'g1', startSha: start }), /finalSha/);
  assert.throws(() => parseRemoteResult(text({ ...result, realWorldValidation: { status: 'skipped' } }), { groupId: 'g1', startSha: start }), /status/);
});

test('the remote preamble pins the base SHA and the return contract', () => {
  const message = wrapRemoteMessage('Implement group.', { startSha: start, groupId: 'g1', repository: 'github.com/o/r' });
  assert.match(message, new RegExp(`exact commit ${start}`));
  assert.match(message, /slop-fix-result/);
  assert.match(message, /Never change stored Git identity settings.*for that command only/);
  assert.match(message, /--- Handoff ---\nImplement group\./);
  assert.throws(() => wrapRemoteMessage('', { startSha: start, groupId: 'g1', repository: 'r' }), /message/);
});

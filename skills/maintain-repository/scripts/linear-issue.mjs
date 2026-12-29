#!/usr/bin/env node
// Read, select, and close Linear issues for the housekeeping task. The Linear operations
// reuse the $add-issue Linear client and its stored API key.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, run } from './lib/linear.mjs';

const USAGE = [
  'linear-issue.mjs read <linear-issue-url>',
  'linear-issue.mjs collect <workspace> <filter.json>',
  'linear-issue.mjs close <linear-issue-url> <comment-file> <record-file> [completed-state-id]',
].join('\n');
const ISSUE_URL = /^https:\/\/linear\.app\/([a-z0-9][a-z0-9-]*)\/issue\/([a-z][a-z0-9]*-[1-9]\d*)(?:\/[^?#]*)?(?:[?#].*)?$/i;
const PULL_URL = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/[1-9]\d*\/?$/;
const CLOSED = ['completed', 'canceled'];
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

export function parseIssueUrl(url) {
  const match = String(url ?? '').trim().match(ISSUE_URL);
  check(match, `Expected a Linear issue URL such as https://linear.app/<workspace>/issue/ENG-123: ${url}`);
  const workspace = match[1].toLowerCase(), identifier = match[2].toUpperCase();
  return { tracker: 'linear', workspace, identifier, url: `https://linear.app/${workspace}/issue/${identifier}` };
}

// Pass authentication and keyring results through unchanged, so the caller can follow
// the $add-issue authentication procedure.
const passthrough = (result, fields) => ({ ...result, ...fields });

async function read([url], deps) {
  const target = parseIssueUrl(url);
  const result = await deps.linear('read', { workspace: target.workspace, identifiers: [target.identifier] });
  if (result.status !== 'verified') return passthrough(result, { target });
  const [issue] = result.issues;
  return {
    version: 1, complete: true, status: 'verified', tracker: 'linear', workspace: target.workspace,
    // Linear keeps old identifiers working after a team move; report the current identifier.
    identifier: issue.identifier, requestedIdentifier: target.identifier, url: issue.url,
    closed: CLOSED.includes(issue.state.type), state: issue.state,
    // Linear attaches linked GitHub PRs to the issue; they show existing work for it.
    pullRequests: issue.attachments.map(a => a.url).filter(u => PULL_URL.test(u ?? '')),
    issue,
  };
}

async function collect([workspace, filterFile], deps) {
  check(workspace && filterFile, USAGE);
  return deps.linear('collect', { workspace: workspace.toLowerCase(), filter: readJson(filterFile) });
}

// The record file keeps one client comment ID for every attempt to close this issue,
// so a retry after a lost response never posts a second evidence comment.
async function close([url, commentFile, recordFile, stateId], deps) {
  check(url && commentFile && recordFile, USAGE);
  const target = parseIssueUrl(url);
  const comment = resolve(commentFile), path = resolve(recordFile);
  let record;
  if (existsSync(path)) {
    record = readJson(path);
    check(record.version === 1 && record.workspace === target.workspace && record.identifier === target.identifier,
      `The record file ${path} belongs to another issue`);
    check(record.commentFile === comment, `The record file ${path} uses the comment file ${record.commentFile}`);
  } else {
    record = { version: 1, workspace: target.workspace, identifier: target.identifier, commentFile: comment, commentId: deps.uuid() };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  }
  const result = await deps.linear('close', {
    workspace: target.workspace, identifier: target.identifier, commentFile: comment, commentId: record.commentId,
    ...(stateId ? { stateId } : {}),
  });
  return passthrough(result, { recordFile: path, commentId: record.commentId });
}

const commands = { read, collect, close };
export async function main(args, deps = {}) {
  const [command, ...rest] = args;
  check(commands[command], USAGE);
  return commands[command](rest, {
    linear: deps.linear ?? run,
    uuid: deps.uuid ?? randomUUID,
  });
}

// argv[1] may run through a symlinked skill directory; import.meta.url is the real path.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) console.log(USAGE);
  else main(args).then(result => {
    console.log(JSON.stringify(result, null, 2));
    if (result.complete === false || ['blocked', 'uncertain'].includes(result.status)) process.exitCode = 2;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

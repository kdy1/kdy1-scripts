// workflows: permissions, actions that are not pinned, and secrets of GitHub workflows.

import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { api, trackedFiles } from './common.mjs';

/**
 * Give the key path of each line of a block-style YAML file. This is not a YAML parser: it is
 * sufficient to find keys and expressions in workflow files. List items have no key of their own.
 */
export function yamlLines(text) {
  const stack = [];
  const lines = [];
  let scalar = null; // The block scalar that contains the current line.
  for (const [index, raw] of text.split('\n').entries()) {
    if (!raw.trim()) continue;
    const indent = raw.search(/\S/);
    if (scalar && indent > scalar.indent) {
      lines.push({ line: index + 1, path: scalar.path, key: null, value: raw.trim() });
      continue;
    }
    scalar = null;
    if (raw.trim().startsWith('#')) continue;
    const dashes = raw.slice(indent).match(/^(- +)*/)[0].length;
    const column = indent + dashes;
    // A list item can have the same indent as the key that contains it.
    while (stack.length && (dashes ? stack.at(-1).column > indent || (stack.at(-1).column === indent && stack.at(-1).inItem)
      : stack.at(-1).column >= indent)) stack.pop();
    const match = raw.slice(column).match(/^("[^"]*"|'[^']*'|[^\s#:'"][^:#]*?)\s*:(?:\s+(.*))?$/);
    const value = (match ? match[2] ?? '' : raw.slice(column)).replace(/(^|\s)#.*$/, '').trim();
    const comment = raw.match(/\s#\s*(.*)$/)?.[1].trim() ?? null;
    if (match) stack.push({ column, inItem: dashes > 0, key: match[1].replace(/^["']|["']$/g, '') });
    const path = stack.map((entry) => entry.key);
    lines.push({ line: index + 1, path, key: match ? path.at(-1) : null, value, comment });
    if (match && /^[|>][-+\d]*$/.test(value)) scalar = { indent: column, path };
  }
  return lines;
}

/** Read a permissions block: { all: 'read-all' } or { contents: 'read', ... }. Null: no block. */
function permissionsAt(lines, path) {
  const starts = (line) => path.every((key, index) => line.path[index] === key);
  const block = lines.filter((line) => line.key && line.path.length >= path.length && starts(line));
  if (!block.length) return null;
  const [head, ...scopes] = block;
  const flow = [...head.value.matchAll(/([\w-]+)\s*:\s*(\w+)/g)].map(([, scope, access]) => [scope, access]);
  if (/^[\w-]+$/.test(head.value)) return { all: head.value };
  return Object.fromEntries([...flow, ...scopes.map((line) => [line.key, line.value])]);
}

const isWrite = (permissions) => Object.entries(permissions ?? {})
  .filter(([scope, access]) => access === 'write' || (scope === 'all' && access === 'write-all'))
  .map(([scope]) => scope);

const SCOPES = [
  ['workflow-env', (path) => path[0] === 'env'],
  ['job-env', (path) => path[0] === 'jobs' && path[2] === 'env'],
  ['called-workflow', (path) => path[0] === 'jobs' && path[2] === 'secrets'],
  ['step', () => true],
];

export function auditWorkflow(path, text) {
  const lines = yamlLines(text);
  const isWorkflow = lines.some((line) => line.path[0] === 'jobs');
  const jobNames = [...new Set(lines.filter((line) => line.path[0] === 'jobs' && line.path.length > 1)
    .map((line) => line.path[1]))];
  const top = permissionsAt(lines, ['permissions']);
  const jobs = jobNames.map((job) => ({ job, permissions: permissionsAt(lines, ['jobs', job, 'permissions']) }));
  const uses = lines.filter((line) => line.key === 'uses').map((line) => ({
    line: line.line, uses: line.value.replace(/^["']|["']$/g, ''), comment: line.comment }));
  const secrets = lines.flatMap((line) => [...line.value.matchAll(/\bsecrets\.([\w-]+)|\bsecrets\[/g)]
    .map(([, name]) => ({
      line: line.line, secret: name ?? 'computed name', job: line.path[0] === 'jobs' ? line.path[1] : null,
      key: line.path.at(-1), scope: SCOPES.find(([, matches]) => matches(line.path))[0],
    })));
  const triggers = ['pull_request_target', 'workflow_run'].filter((trigger) => lines.some((line) =>
    line.path[0] === 'on' && (line.path[1] === trigger || new RegExp(`\\b${trigger}\\b`).test(line.value))));
  return {
    path,
    ...(isWorkflow && {
      permissions: top, jobs,
      // These jobs get the default permissions of the repository.
      jobsWithoutPermissions: top ? [] : jobs.filter((job) => !job.permissions).map((job) => job.job),
      // Every job without its own block gets these.
      workflowWrites: isWrite(top),
      jobWrites: jobs.filter((job) => isWrite(job.permissions).length)
        .map((job) => ({ job: job.job, scopes: isWrite(job.permissions) })),
      triggersWithSecrets: triggers,
      inheritsSecrets: lines.filter((line) => line.key === 'secrets' && line.value === 'inherit')
        .map((line) => ({ line: line.line, job: line.path[1] })),
    }),
    unpinned: uses.filter(({ uses: action }) => !action.startsWith('./')
      && !/@[0-9a-f]{40}$/.test(action) && !/@sha256:[0-9a-f]{64}$/.test(action)),
    secrets: secrets.filter(({ secret }) => secret !== 'GITHUB_TOKEN'),
  };
}

export async function workflows(repo, root) {
  const paths = (await trackedFiles(root)).filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)
    || /^action\.ya?ml$/.test(basename(path)));
  const files = paths.map((path) => auditWorkflow(path, readFileSync(join(root, path), 'utf8')));
  const actions = new Set(files.flatMap((file) => file.unpinned.map((entry) => entry.uses)));
  const commits = new Map(await Promise.all([...actions].map(async (action) => {
    const [name, ref] = action.split('@');
    if (!ref || action.startsWith('docker://')) return [action, null];
    const [owner, project] = name.split('/');
    const commit = await api(`repos/${owner}/${project}/commits/${encodeURIComponent(ref)}`).catch(() => null);
    return [action, commit?.sha ?? null];
  })));
  for (const entry of files.flatMap((file) => file.unpinned)) entry.commit = commits.get(entry.uses);
  // Only an administrator can read this setting.
  const defaults = await api(`repos/${repo}/actions/permissions/workflow`).catch(() => null);
  return { repo, defaultPermissions: defaults?.default_workflow_permissions ?? 'unknown', files };
}

// workarounds: code that can be there only because of a problem that is solved now.

import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getOrAdd, gh, trackedFiles } from './common.mjs';
import { SOURCE, isGenerated, markedAsGenerated } from './large-files.mjs';

const CONFIG = /(^|\/)(Dockerfile|Makefile|justfile|\.npmrc|\.gitattributes)[^/]*$|\.(ya?ml|toml|jsonc|json5|mk|cmake|gradle|tf|nix|bzl|css|scss)$/i;
const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|[^/]*\.lock)$/;
const PATCH_FILE = /(^|\/)(patches|\.yarn\/patches)\/.*\.(patch|diff)$/;

const COMMENT = /(^|\s)(\/\/|\/?\*|#(?!\[)|<!--)/;
const CONDITION = new RegExp([
  String.raw`\bwork-?\s?arounds?\b`, String.raw`\ba hack\b`, String.raw`\btemporarily\b`,
  String.raw`\btemporary (fix|hack|solution|measure|patch|pin)\b`,
  String.raw`\b(remove|delete|drop|revert) (this|these|it|them|the)?( [\w-]+){0,4} ?(when|once|after|as soon as)\b`,
  String.raw`\b(until|once|when)\b.*\b(fixed|lands|upstream)\b`,
].join('|'), 'i');
const MARKER = /\b(HACK|FIXME)\b/;
const isCondition = (line) => MARKER.test(line) || CONDITION.test(line);
const REFERENCE = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)|(?<![\w./:@-])([\w-]+\/[\w.-]+)#(\d+)\b/g;
const SKIPS = {
  js: /\b(it|test|describe|suite)(\.\w+)*\.(skip|fixme|skipIf|runIf)\b|\bx(it|test|describe)\(/,
  rs: /#\[ignore\b|#\[cfg_attr\([^\n]*\bignore\b/,
  go: /\b[tb]\.Skip(f|Now)?\(/,
  py: /@(pytest\.mark|unittest)\.(skip|xfail|expectedFailure)|\bpytest\.(skip|xfail)\(/,
  java: /@(Disabled|Ignore)\b/,
};
const EXTENSIONS = {
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', mts: 'js', cts: 'js',
  rs: 'rs', go: 'go', py: 'py', java: 'java', kt: 'java',
};
const CONDITIONAL_SKIP = /\.(skipIf|runIf)\b|skipif\b|cfg_attr/i;
const SKIP_CALL = /\.Skip(f|Now)?\(|\bpytest\.(skip|xfail)\(/;
const MAX_TEXT = 200;

const indentation = (line) => line.search(/\S/);

/** Tell whether a condition decides about a skip, for example `if !hasDocker {` around t.Skip(). */
function isConditional(lines, index) {
  if (CONDITIONAL_SKIP.test(lines[index])) return true;
  if (!SKIP_CALL.test(lines[index])) return false;
  for (let above = index - 1; above >= 0; above -= 1) {
    const indent = indentation(lines[above]);
    if (indent < 0 || indent >= indentation(lines[index])) continue;
    return /^\s*(\}?\s*else|if|elif|switch|case|default|select|for|except|try)\b/.test(lines[above]);
  }
  return false;
}

/** Find the comments and skipped tests of one file. */
export function scanText(path, text) {
  const found = { conditions: [], references: [], skips: [], conditionalSkips: 0 };
  const skip = SKIPS[EXTENSIONS[path.split('.').at(-1)]];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    const place = { place: `${path}:${index + 1}`, text: line.trim().slice(0, MAX_TEXT) };
    if (skip?.test(line)) {
      if (isConditional(lines, index)) found.conditionalSkips += 1;
      else found.skips.push(place);
    }
    // An issue in the message of a skip or an ignore attribute has no comment marker.
    if (!COMMENT.test(line) && !skip?.test(line)) continue;
    if (isCondition(line)) found.conditions.push(place);
    for (const [, urlRepo, urlNumber, shortRepo, shortNumber] of line.matchAll(REFERENCE)) {
      found.references.push({ issue: `${urlRepo ?? shortRepo}#${urlNumber ?? shortNumber}`, ...place });
    }
  }
  return found;
}

/** Return the lines of the blocks of a TOML or YAML file whose header matches. */
function blocks(text, header, end) {
  const lines = [];
  let inside = false;
  for (const line of text.split('\n')) {
    if (header.test(line)) {
      inside = true;
      if (/^\[.+\..+\..+\]/.test(line)) lines.push(line.trim()); // [patch.crates-io.name]
    } else if (end.test(line)) inside = false;
    else if (inside && line.trim() && !/^\s*#/.test(line)) lines.push(line.trim());
  }
  return lines;
}

/** Find the dependency versions and patches that a manifest forces. */
export function forcedDependencies(path, text) {
  const name = basename(path);
  if (name === 'package.json') {
    const manifest = JSON.parse(text);
    return [['overrides', manifest.overrides], ['resolutions', manifest.resolutions],
      ['pnpm.overrides', manifest.pnpm?.overrides], ['pnpm.patchedDependencies', manifest.pnpm?.patchedDependencies]]
      .flatMap(([kind, entries]) => Object.entries(entries ?? {})
        .map(([key, value]) => ({ path, kind, text: `${key}: ${JSON.stringify(value)}` })));
  }
  const entries = (kind, lines) => lines.map((line) => ({ path, kind, text: line }));
  if (name === 'pnpm-workspace.yaml') {
    return ['overrides', 'patchedDependencies'].flatMap((kind) =>
      entries(kind, blocks(text, new RegExp(`^${kind}:`), /^\S/)));
  }
  if (name === 'Cargo.toml') return entries('patch', blocks(text, /^\[(patch\.|replace\b)/, /^\[/));
  if (name === 'go.mod') {
    return entries('replace', [...text.matchAll(/^\s*(?:replace\s+)?([^\s/][^\n]*=>[^\n]*)$/gm)].map((match) => match[1].trim()));
  }
  return [];
}

/** Read the state of an issue or pull request. null: it does not exist, or this account cannot read it. */
async function readIssue(issue) {
  const [repo, number] = issue.split('#');
  try {
    const data = await gh('api', `repos/${repo}/issues/${number}`);
    return {
      title: data.title, state: data.state, reason: data.state_reason ?? null, closedAt: data.closed_at,
      merged: data.pull_request ? Boolean(data.pull_request.merged_at) : null,
    };
  } catch (error) {
    if (/HTTP 4(04|10|51)/.test(error.message)) return null;
    throw error;
  }
}

export async function workarounds(root, { exclude, limit }, read = readIssue) {
  const paths = (await trackedFiles(root, ['*node_modules/*', ...exclude])).filter((path) => !LOCKFILE.test(path));
  const marked = markedAsGenerated(root, paths);
  const result = { conditions: [], skips: [], conditionalSkips: 0, forced: [], errors: [] };
  const issues = new Map();
  for (const path of paths) {
    if (PATCH_FILE.test(path)) {
      result.forced.push({ path, kind: 'patch-file', text: basename(path) });
      continue;
    }
    const manifest = ['package.json', 'go.mod'].includes(basename(path));
    if (marked.has(path) || !(manifest || SOURCE.test(path) || CONFIG.test(path))) continue;
    let text;
    try {
      text = readFileSync(join(root, path), 'utf8');
    } catch (error) {
      if (['ENOENT', 'EISDIR'].includes(error.code)) continue; // Deleted locally, or a link.
      throw error;
    }
    if (isGenerated(path, text)) continue;
    const { conditions, references, skips, conditionalSkips } = scanText(path, text);
    result.conditions.push(...conditions);
    result.skips.push(...skips);
    result.conditionalSkips += conditionalSkips;
    for (const { issue, ...place } of references) getOrAdd(issues, issue, () => []).push(place);
    try {
      result.forced.push(...forcedDependencies(path, text));
    } catch (error) {
      result.errors.push({ path, error: error.message });
    }
  }
  // A manifest can already name the patch file.
  const forcedText = result.forced.filter(({ kind }) => kind !== 'patch-file').map((entry) => entry.text).join('\n');
  result.forced = result.forced.filter(({ kind, text }) => kind !== 'patch-file' || !forcedText.includes(text));
  // Most links only explain code or a test. Read those first that are part of a reason.
  const isReason = ([, places]) => places.some(({ text }) => isCondition(text) || /skip|ignore/i.test(text));
  const ordered = [...issues].sort((a, b) => isReason(b) - isReason(a));
  const references = await Promise.all(ordered.slice(0, limit).map(async ([issue, places]) =>
    ({ issue, ...(await read(issue) ?? { state: 'unknown' }), places })));
  const select = (state) => references.filter((reference) => reference.state === state);
  return {
    closedIssues: select('closed'), openIssues: select('open').length,
    unknownIssues: select('unknown').map(({ issue, places }) => ({ issue, places })),
    unreadIssues: Math.max(0, ordered.length - limit), ...result,
  };
}

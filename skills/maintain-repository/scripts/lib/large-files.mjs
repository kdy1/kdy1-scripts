// large-files: long source files that people edit.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_BUFFER, trackedFiles } from './common.mjs';

export const SOURCE = /\.(c|cc|cpp|cs|cts|dart|ex|exs|go|h|hpp|java|js|jsx|kt|lua|m|mjs|mts|php|py|rb|rs|scala|sh|svelte|swift|ts|tsx|vue|zig)$/;
const GENERATED = /@generated|do not edit|code generated|auto-?generated/i;

const GENERATED_PATH = /(^|[/._-])generated[/.]|\.min\.\w+$|\.pb\.\w+$/i;

export function isGenerated(path, text) {
  return GENERATED_PATH.test(path) || GENERATED.test(text.split('\n', 10).join('\n'));
}

/** Return the paths that .gitattributes marks as generated or vendored. */
export function markedAsGenerated(root, paths) {
  const { stdout } = spawnSync('git',
    ['-C', root, 'check-attr', '-z', '--stdin', 'linguist-generated', 'linguist-vendored'],
    { input: paths.join('\0'), encoding: 'utf8', maxBuffer: MAX_BUFFER });
  const fields = stdout.split('\0');
  const marked = new Set();
  for (let index = 0; index + 2 < fields.length; index += 3) {
    if (['set', 'true'].includes(fields[index + 2])) marked.add(fields[index]);
  }
  return marked;
}

/** Read the source files that are not generated. */
export async function sourceFiles(root, exclude) {
  const paths = (await trackedFiles(root, exclude)).filter((path) => SOURCE.test(path));
  const marked = markedAsGenerated(root, paths);
  const files = [];
  for (const path of paths) {
    if (marked.has(path)) continue;
    let text;
    try {
      text = readFileSync(join(root, path), 'utf8');
    } catch (error) {
      if (['ENOENT', 'EISDIR'].includes(error.code)) continue; // Deleted locally, or a link.
      throw error;
    }
    if (!isGenerated(path, text)) files.push({ path, text });
  }
  return files;
}

export async function largeFiles(root, { minLines, days, exclude }) {
  const files = (await sourceFiles(root, exclude))
    .map(({ path, text }) => ({ path, lines: text.split('\n').length }))
    .filter((file) => file.lines >= minLines);
  const log = files.length ? spawnSync('git', ['-C', root, 'log', `--since=${days} days ago`, '--no-merges',
    '--name-only', '--format=', '--', ...files.map((file) => file.path)],
  { encoding: 'utf8', maxBuffer: MAX_BUFFER }).stdout : '';
  const commits = new Map();
  for (const path of log.split('\n')) commits.set(path, (commits.get(path) ?? 0) + 1);
  return {
    minLines, days,
    files: files.map((file) => ({ ...file, commits: commits.get(file.path) ?? 0 }))
      .sort((a, b) => b.lines - a.lines),
  };
}

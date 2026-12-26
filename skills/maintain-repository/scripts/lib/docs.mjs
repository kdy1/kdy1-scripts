// docs: files and scripts that tracked documents name, but that do not exist.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { MAX_BUFFER, getOrAdd, trackedFiles } from './common.mjs';

const DOCUMENT = /\.(md|mdx|markdown)$/i;
const DEFAULT_EXCLUDE = ['*CHANGELOG*', '*node_modules/*', '.changeset/*'];
const PAGE_EXTENSIONS = ['', '.md', '.mdx', '/README.md', '/index.md', '/index.mdx'];
// Characters of a placeholder or a pattern, for example <name>, {id}, *, $DIR, or `...`.
const PLACEHOLDER = /[<>{}*$|\\[\]()"'`,;=\s]|\.\.\.|…/;

/** Find the local links, the paths in code, and the package scripts that a document names. */
export function extractFacts(text) {
  const facts = [];
  let fence = null;
  for (const [index, line] of text.split('\n').entries()) {
    const add = (kind, value) => facts.push({ kind, value, line: index + 1 });
    const mark = /^\s*(?:>\s*)*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence ? null : mark;
      continue;
    }
    const spans = fence ? [line] : [...line.matchAll(/(`+)(.+?)\1(?!`)/g)].map((match) => match[2]);
    for (const code of spans) {
      for (const [, script] of code.matchAll(/\b(?:npm|pnpm|yarn|bun) run ([a-z][\w:.-]*)/gi)) add('script', script);
    }
    if (fence) continue;
    for (const code of spans) {
      const path = code.trim().replace(/^\.\//, '').replace(/(:\d+(-\d+)?|#.*)$/, '').replace(/\/$/, '');
      if (path.includes('/') && !path.startsWith('/') && !path.includes('://') && !PLACEHOLDER.test(path)) add('path', path);
    }
    const prose = line.replace(/(`+)(.+?)\1(?!`)/g, (code) => 'x'.repeat(code.length));
    const targets = [...prose.matchAll(/\]\(\s*(?:<([^>]+)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))/g),
      ...prose.matchAll(/^\s{0,3}\[[^\]^][^\]]*\]:\s*(?:<([^>]+)>|(\S+))/g)];
    for (const [, quoted, plain] of targets) {
      const target = (quoted ?? plain).replace(/[?#].*$/, '');
      // An absolute path is a route of a site, and `a:` starts a URL or an alias.
      if (!target || /^(\/|[\w@~-]+:)/.test(target) || /[{}$<>]/.test(target)) continue;
      add('link', target);
    }
  }
  return facts;
}

function decode(target) {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/** Return the paths that git ignores, for example build output. */
function ignoredPaths(root, paths) {
  if (!paths.length) return new Set();
  const { stdout } = spawnSync('git', ['-C', root, 'check-ignore', '-z', '--stdin'],
    { input: paths.join('\0'), encoding: 'utf8', maxBuffer: MAX_BUFFER });
  return new Set((stdout ?? '').split('\0').filter(Boolean));
}

export async function documentFacts(root, exclude) {
  const tracked = await trackedFiles(root);
  const known = new Set(tracked);
  for (const path of tracked) {
    for (let parent = posix.dirname(path); parent !== '.' && !known.has(parent); parent = posix.dirname(parent)) known.add(parent);
  }
  // A document of one package often gives a path from the root of that package.
  const isSuffix = (value) => [...known].some((path) => path.endsWith(`/${value}`));
  const read = (path) => {
    try {
      return readFileSync(join(root, path), 'utf8');
    } catch (error) {
      if (['ENOENT', 'EISDIR'].includes(error.code)) return null; // Deleted locally, or a link.
      throw error;
    }
  };
  const scripts = new Set();
  for (const path of tracked.filter((file) => basename(file) === 'package.json')) {
    try {
      Object.keys(JSON.parse(read(path) ?? '{}').scripts ?? {}).forEach((name) => scripts.add(name));
    } catch {
      // A broken manifest is a fixture, or another check finds it.
    }
  }
  const documents = (await trackedFiles(root, [...DEFAULT_EXCLUDE, ...exclude])).filter((path) => DOCUMENT.test(path));
  const missing = { link: new Map(), path: new Map(), script: new Map() };
  const candidates = new Map();
  for (const document of documents) {
    const directory = posix.dirname(document);
    for (const { kind, value, line } of extractFacts(read(document) ?? '')) {
      const places = () => getOrAdd(missing[kind], value, () => []);
      const place = `${document}:${line}`;
      if (kind === 'script') {
        if (scripts.size && !scripts.has(value)) places().push(place);
        continue;
      }
      if (kind === 'link') {
        const target = posix.join(directory, decode(value)).replace(/\/$/, '');
        if (target === '.' || PAGE_EXTENSIONS.some((extension) => known.has(target + extension))) continue;
        // `../../issues` leaves the repository, and is a page of GitHub.
        if (target.startsWith('..')) continue;
        places().push(place);
        continue;
      }
      // A path starts at the root, at the document, or at a directory above it.
      const bases = ['.'];
      for (let base = directory; base !== '.'; base = posix.dirname(base)) bases.push(base);
      const [first] = value.split('/');
      const starts = bases.filter((base) => known.has(posix.join(base, first)));
      if (!starts.length || first === '..') continue; // `owner/repo` or `and/or`.
      const options = starts.map((base) => posix.join(base, value));
      if (options.some((path) => known.has(path)) || isSuffix(value)) continue;
      getOrAdd(candidates, value, () => ({ options: new Set(), places })).places().push(place);
      options.forEach((path) => candidates.get(value).options.add(path));
    }
  }
  const ignored = ignoredPaths(root, [...candidates.values()].flatMap(({ options }) => [...options]));
  for (const [value, { options }] of candidates) {
    if ([...options].some((path) => ignored.has(path))) missing.path.delete(value);
  }
  const list = (map, name) => [...map].map(([value, places]) => ({ [name]: value, places }));
  return {
    documents: documents.length, missingLinks: list(missing.link, 'target'),
    missingPaths: list(missing.path, 'path'), missingScripts: list(missing.script, 'script'),
  };
}

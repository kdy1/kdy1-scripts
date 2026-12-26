// GitHub reads, repository files, and small helpers that the surveys share.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const execFileAsync = promisify(execFile);
export const MAX_BUFFER = 256 * 1024 * 1024;
const MAX_REQUESTS = 10; // GitHub limits concurrent requests.

export const FAILED = ['failure', 'timed_out', 'startup_failure'];
export const CHECK_FAILED = ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR'];
export const CHECK_PENDING = ['PENDING', 'QUEUED', 'EXPECTED'];

let activeRequests = 0;
const queuedRequests = [];

export async function gh(...args) {
  if (activeRequests >= MAX_REQUESTS) await new Promise((start) => queuedRequests.push(start));
  else activeRequests += 1;
  try {
    const { stdout } = await execFileAsync('gh', args, { maxBuffer: MAX_BUFFER });
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (error) {
    throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${(error.stderr || error.message).trim()}`);
  } finally {
    // A queued request takes over the slot of this one.
    const next = queuedRequests.shift();
    if (next) next();
    else activeRequests -= 1;
  }
}

/** Read one object, or, with key, every item of a paginated list (at most limit). */
export async function api(path, key, limit = Infinity) {
  if (!key) return gh('api', path);
  const read = (page) => gh('api', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
  const first = await read(1);
  const pageCount = Math.ceil(Math.min(first.total_count, limit) / 100);
  const others = await Promise.all(
    Array.from({ length: Math.max(0, pageCount - 1) }, (_, index) => read(index + 2)));
  return [first, ...others].flatMap((page) => page[key]).slice(0, limit);
}

export const seconds = (start, end) =>
  start && end ? Math.max(0, (Date.parse(end) - Date.parse(start)) / 1000) : null;

export const round = (value) => Math.round(value * 10) / 10;

export function median(values) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const half = sorted.length >> 1;
  return round(sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2);
}

/** Return the value of key in map, and add create() first when it is missing. */
export function getOrAdd(map, key, create) {
  if (!map.has(key)) map.set(key, create());
  return map.get(key);
}

export const matchesGlob = (path, glob) => new RegExp(`^${glob
  .replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`, 's').test(path);

/** List the tracked files that no exclude glob matches. */
export async function trackedFiles(root, exclude = []) {
  const { stdout } = await execFileAsync('git', ['-C', root, 'ls-files', '-z'],
    { maxBuffer: MAX_BUFFER });
  return stdout.split('\0')
    .filter((path) => path && !exclude.some((glob) => matchesGlob(path, glob)));
}

// links: external links in tracked documents that do not work.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getOrAdd, gh, matchesGlob, trackedFiles } from './common.mjs';

const DOCUMENT = /\.(md|mdx|markdown|rst|adoc)$/i;
const DEFAULT_EXCLUDE = ['*CHANGELOG*', '*node_modules/*'];
const PRIVATE_HOST = /^(localhost|.*\.(local|localhost|internal|test|invalid|example)|(.*\.)?example\.(com|org|net)|[\d.]+|\[.*\]|[^.]+)$/i;
const TIMEOUT = 15_000;
const PER_HOST = 2;
const PARALLEL = 32;

/** Return the external URLs of a text with their first line. */
export function extractLinks(text) {
  const links = new Map();
  for (const [index, line] of text.split('\n').entries()) {
    // The second URL of [![badge](first)](second) starts after `](`.
    for (const { 0: raw, index: at } of line.matchAll(/https?:\/\/(?:(?!\]\()[^\s<>"'`\\|{}])+/g)) {
      // A template such as https://host/$NAME, https://host/{id}, or https://host/... is not a link.
      if (/\$|\.\.\.|…|%s/.test(raw) || line[at + raw.length] === '{') continue;
      let url = raw.replaceAll('&amp;', '&').replace(/[*_]+$/, '');
      // The closing bracket of a Markdown link is not part of the URL, but `/wiki/A_(b)` is.
      for (;;) {
        const last = url.at(-1);
        const unbalanced = (open, close) => last === close && url.split(close).length > url.split(open).length;
        if (/[.,;:!?]/.test(last) || unbalanced('(', ')') || unbalanced('[', ']')) url = url.slice(0, -1);
        else break;
      }
      url = url.replace(/\)[\],.;:].*$/, '');
      if (!URL.canParse(url)) continue;
      const { hostname, username, hash } = new URL(url);
      if (username || PRIVATE_HOST.test(hostname)) continue;
      const target = hash ? url.slice(0, url.indexOf('#')) : url;
      if (!links.has(target)) links.set(target, index + 1);
    }
  }
  return links;
}

/** Decide what the result of a request proves. */
export function classifyLink({ status, error, finalUrl }, url) {
  if (error) return error === 'ENOTFOUND' ? 'broken' : 'uncertain';
  if (status === 404 || status === 410) return 'broken';
  if (status >= 400) return 'uncertain'; // The site can refuse robots.
  return finalUrl && new URL(finalUrl).href !== new URL(url).href ? 'redirected' : 'ok';
}

async function request(url, method) {
  try {
    const response = await fetch(url, {
      method, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; link-check)', accept: 'text/html,*/*' },
    });
    await response.body?.cancel();
    return { status: response.status, finalUrl: response.url };
  } catch (error) {
    return { error: error.cause?.code ?? error.name };
  }
}

async function check(url) {
  let result = await request(url, 'HEAD');
  // Many servers do not support HEAD. A second failure also excludes a short outage.
  if (result.error || result.status >= 400) {
    await sleep(1000);
    result = await request(url, 'GET');
  }
  const { hostname, pathname } = new URL(url);
  if (result.status === 404 && hostname === 'github.com') {
    // GitHub hides a private repository from this request, which has no sign-in.
    const [, owner, name] = pathname.split('/');
    const repository = name && await gh('api', `repos/${owner}/${name}`).catch(() => null);
    if (repository?.private) return { ...result, state: 'uncertain', note: 'private repository' };
  }
  return { ...result, state: classifyLink(result, url) };
}

/** Run task on each URL, with at most PER_HOST at one time for each host. */
async function forEachUrl(urls, task) {
  const hosts = new Map();
  for (const url of urls) getOrAdd(hosts, new URL(url).hostname, () => []).push(url);
  // Start with the hosts that need the most time.
  const lanes = [...hosts.values()].sort((a, b) => b.length - a.length)
    .flatMap((queue) => Array.from({ length: Math.min(PER_HOST, queue.length) }, () => queue));
  const worker = async () => {
    for (let queue = lanes.shift(); queue; queue = lanes.shift()) {
      while (queue.length) await task(queue.shift());
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
}

export async function externalLinks(root, { include, exclude }) {
  const paths = (await trackedFiles(root, [...DEFAULT_EXCLUDE, ...exclude]))
    .filter((path) => DOCUMENT.test(path) || include.some((glob) => matchesGlob(path, glob)));
  const places = new Map();
  for (const path of paths) {
    let text;
    try {
      text = readFileSync(join(root, path), 'utf8');
    } catch (error) {
      if (['ENOENT', 'EISDIR'].includes(error.code)) continue; // Deleted locally, or a link.
      throw error;
    }
    for (const [url, line] of extractLinks(text)) getOrAdd(places, url, () => []).push(`${path}:${line}`);
  }
  const results = [];
  await forEachUrl(places.keys(), async (url) => {
    results.push({ url, ...(await check(url)), places: places.get(url) });
  });
  const select = (state) => results.filter((result) => result.state === state)
    .map(({ state: _, ...result }) => result).sort((a, b) => (a.url < b.url ? -1 : 1));
  return {
    files: paths.length, links: places.size, broken: select('broken'), uncertain: select('uncertain'),
    redirected: select('redirected').map(({ url, finalUrl, places: at }) => ({ url, finalUrl, places: at })),
  };
}

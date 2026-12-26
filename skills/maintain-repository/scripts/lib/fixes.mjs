// fixes: merged bug fixes that changed no test.

import { api, gh } from './common.mjs';

const TEST_PATH = /(^|[/._-])(tests?|__tests__|specs?|e2e|testing|fixtures?|testdata|__snapshots__|snapshots?)([/._-]|$)/i;
const TEST_CODE = /^\+\s*(#\[(\w+::)*(test|rstest|test_case)\b|(it|test|describe)(\.\w+)*\(|def test_|func Test|@(Parameterized)?Test\b)/m;
const NO_CODE = /(^|\/)(docs?|\.github|\.changeset)\/|(^|\/)(CHANGELOG|LICENSE)|\.(md|mdx|txt|lock|ya?ml|toml|json|svg|png)$|lock\.(json|yaml)$/i;

const DEPENDENCY_BOT = /^(app\/)?(renovate|dependabot|snyk)\b/i;
const DEPENDENCY_BRANCH = /^(renovate|dependabot|snyk-(fix|upgrade))[/-]/;
const SEARCH_LIMIT = 1000; // GitHub returns no more results for one search.

const isBugLabel = (label) => /(^|[^a-z])(bug|regression)([^a-z]|$)/i.test(label.name);

export function isFix(pull) {
  return /^(fix|bugfix|hotfix)\b/i.test(pull.title) || /\bregression\b/i.test(pull.title)
    || pull.labels.some(isBugLabel);
}

/** A dependency update has no behavior to test. Other bots write real fixes, for example a coding agent. */
export function isDependencyUpdate(pull) {
  return DEPENDENCY_BOT.test(pull.author?.login ?? '') || DEPENDENCY_BRANCH.test(pull.headRefName);
}

/**
 * Yield the merged pull requests between two times in milliseconds, the newest period first. A period
 * with more results than one search returns is split. count and list get the period as a search range.
 */
export async function* mergedPeriods(from, to, { count, list }) {
  const iso = (time) => `${new Date(time).toISOString().slice(0, 19)}Z`;
  const range = `${iso(from)}..${iso(to)}`;
  if (to - from >= 2000 && await count(range) > SEARCH_LIMIT) {
    const middle = Math.floor((from + to) / 2000) * 1000;
    yield* mergedPeriods(middle + 1000, to, { count, list });
    yield* mergedPeriods(from, middle, { count, list });
  } else {
    yield { from: iso(from), pulls: await list(range) };
  }
}

/** Split the files of a pull request. files: { filename, status, patch } of the GitHub API. */
export function classifyFiles(files) {
  // Tests can be in the source file, for example in a Rust `mod tests`.
  const isTest = (file) => TEST_PATH.test(file.filename) || TEST_CODE.test(file.patch ?? '');
  return {
    tests: files.filter(isTest).map((file) => file.filename),
    sources: files.filter((file) => !isTest(file) && !NO_CODE.test(file.filename)).map((file) => file.filename),
  };
}

export async function fixes(repo, days, limit) {
  const { default_branch: branch } = await api(`repos/${repo}`);
  const search = (range) => `base:${branch} merged:${range}`;
  const queries = {
    count: async (range) => (await gh('api', 'graphql',
      '-f', 'query=query($q: String!) { search(type: ISSUE, query: $q) { issueCount } }',
      '-f', `q=repo:${repo} is:pr is:merged ${search(range)}`)).data.search.issueCount,
    list: (range) => gh('pr', 'list', '-R', repo, '--state', 'merged', '--limit', String(SEARCH_LIMIT),
      '--search', search(range), '--json',
      'number,url,title,mergedAt,mergeCommit,author,headRefName,labels,closingIssuesReferences'),
  };
  const now = Math.floor(Date.now() / 1000) * 1000;
  const start = now - Math.round(days * 24 * 60 * 60) * 1000;
  const candidates = [];
  let mergedPullRequests = 0;
  let since;
  for await (const { from, pulls } of mergedPeriods(start, now, queries)) {
    mergedPullRequests += pulls.length;
    candidates.push(...pulls.filter((pull) => isFix(pull) && !isDependencyUpdate(pull)));
    since = from;
    if (candidates.length > limit) break; // Each fix needs a request.
  }
  const truncated = candidates.length > limit;
  const examined = candidates.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt)).slice(0, limit);
  if (truncated) since = examined.at(-1).mergedAt;
  const pulls = await Promise.all(examined.map(async (pull) => ({
    number: pull.number, url: pull.url, title: pull.title, mergedAt: pull.mergedAt,
    mergeCommit: pull.mergeCommit?.oid ?? null,
    issues: pull.closingIssuesReferences.map((issue) => issue.url),
    ...classifyFiles((await api(`repos/${repo}/pulls/${pull.number}/files?per_page=100`)) ?? []),
  })));
  return {
    repo, since, mergedPullRequests, truncated, fixes: pulls.length,
    withoutTests: pulls.filter((pull) => pull.sources.length && !pull.tests.length)
      .map(({ tests, ...pull }) => pull),
  };
}

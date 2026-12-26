// fixes: merged bug fixes that changed no test.

import { api, gh } from './common.mjs';

const TEST_PATH = /(^|[/._-])(tests?|__tests__|specs?|e2e|testing|fixtures?|testdata|__snapshots__|snapshots?)([/._-]|$)/i;
const TEST_CODE = /^\+\s*(#\[(\w+::)*(test|rstest|test_case)\b|(it|test|describe)(\.\w+)*\(|def test_|func Test|@(Parameterized)?Test\b)/m;
const NO_CODE = /(^|\/)(docs?|\.github|\.changeset)\/|(^|\/)(CHANGELOG|LICENSE)|\.(md|mdx|txt|lock|ya?ml|toml|json|svg|png)$|lock\.(json|yaml)$/i;

const isBugLabel = (label) => /(^|[^a-z])(bug|regression)([^a-z]|$)/i.test(label.name);

export function isFix(pull) {
  return /^(fix|bugfix|hotfix)\b/i.test(pull.title) || /\bregression\b/i.test(pull.title)
    || pull.labels.some(isBugLabel);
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

export async function fixes(repo, days) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { default_branch: branch } = await api(`repos/${repo}`);
  const merged = await gh('pr', 'list', '-R', repo, '--state', 'merged', '--limit', '500', '--search',
    `base:${branch} merged:>=${since}`, '--json',
    'number,url,title,mergedAt,mergeCommit,author,labels,closingIssuesReferences');
  const candidates = merged.filter((pull) => isFix(pull) && !pull.author.is_bot);
  const pulls = await Promise.all(candidates.map(async (pull) => ({
    number: pull.number, url: pull.url, title: pull.title, mergedAt: pull.mergedAt,
    mergeCommit: pull.mergeCommit?.oid ?? null,
    issues: pull.closingIssuesReferences.map((issue) => issue.url),
    ...classifyFiles((await api(`repos/${repo}/pulls/${pull.number}/files?per_page=100`)) ?? []),
  })));
  return {
    repo, since, mergedPullRequests: merged.length, truncated: merged.length >= 500, fixes: pulls.length,
    withoutTests: pulls.filter((pull) => pull.sources.length && !pull.tests.length)
      .map(({ tests, ...pull }) => pull),
  };
}

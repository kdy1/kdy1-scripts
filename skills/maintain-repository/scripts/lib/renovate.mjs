// renovate: open pull requests and issues of Renovate.

import { CHECK_FAILED, CHECK_PENDING, gh } from './common.mjs';

function latestChecks(rollup) {
  const latest = new Map();
  for (const check of rollup ?? []) {
    const name = check.name ?? check.context;
    const key = JSON.stringify([check.workflowName, name]);
    const startedAt = check.startedAt ?? '';
    if (latest.has(key) && latest.get(key).startedAt >= startedAt) continue;
    latest.set(key, {
      name, workflow: check.workflowName ?? null, startedAt,
      state: check.conclusion || check.state || 'PENDING',
      url: check.detailsUrl ?? check.targetUrl ?? null,
    });
  }
  return [...latest.values()];
}

export function classifyRenovate(pr, commitLogin = 'renovate[bot]') {
  const checks = latestChecks(pr.statusCheckRollup);
  const failing = checks.filter((check) => CHECK_FAILED.includes(check.state));
  const pending = checks.filter((check) => CHECK_PENDING.includes(check.state));
  const names = (conditions) =>
    Object.entries(conditions).filter(([, applies]) => applies).map(([name]) => name);
  const blockers = names({
    conflict: pr.mergeable === 'CONFLICTING',
    'failing-checks': failing.length,
    'changes-requested': pr.reviewDecision === 'CHANGES_REQUESTED',
    draft: pr.isDraft,
  });
  const waits = names({
    'pending-checks': pending.length,
    'unknown-mergeability': pr.mergeable === 'UNKNOWN',
    'review-required': pr.reviewDecision === 'REVIEW_REQUIRED',
    'behind-base': pr.mergeStateStatus === 'BEHIND',
  });
  return {
    number: pr.number, url: pr.url, title: pr.title, headRefName: pr.headRefName,
    headSha: pr.headRefOid, baseRefName: pr.baseRefName, createdAt: pr.createdAt,
    labels: pr.labels.map((label) => label.name),
    state: blockers.length ? 'blocked' : waits.length ? 'waiting' : 'ready',
    blockers, waits, failing, pending, autoMerge: Boolean(pr.autoMergeRequest),
    // Renovate does not update a branch that has a commit from another author.
    commitsByOthers: pr.commits
      .filter((commit) => !commit.authors.some((author) => author.login === commitLogin))
      .map((commit) => commit.oid),
  };
}

export async function renovate(repo, author) {
  const list = (...args) => gh(args[0], 'list', '-R', repo, '--state', 'open', ...args.slice(1));
  const [listed, issues] = await Promise.all([
    list('pr', '--author', author, '--limit', '200', '--json', 'url'),
    // gh finds no issues of an app with --author.
    list('issue', '--search', `author:${author}`, '--limit', '20', '--json', 'number,title,url'),
  ]);
  // Checks and commits of many pull requests in one query exceed GitHub's node limit.
  const pullRequests = await Promise.all(listed.map(({ url }) => gh('pr', 'view', url, '--json',
    'number,url,title,headRefName,headRefOid,baseRefName,createdAt,labels,isDraft,mergeable,'
    + 'mergeStateStatus,reviewDecision,statusCheckRollup,commits,autoMergeRequest,'
    + 'isCrossRepository')));
  const login = author.startsWith('app/') ? `${author.slice(4)}[bot]` : author;
  const result = {
    repo, author, issues,
    // A fork branch is not from the repository's own Renovate.
    pullRequests: pullRequests.filter((pr) => !pr.isCrossRepository)
      .map((pr) => classifyRenovate(pr, login)),
  };
  if (!result.pullRequests.length) {
    const others = await list('pr', '--search', 'head:renovate/', '--json', 'author,isCrossRepository');
    result.otherAuthors = [...new Set(others.filter((pr) => !pr.isCrossRepository)
      .map((pr) => pr.author.login))].sort();
  }
  return result;
}

// issues: open issues that can be resolved or duplicates.

import { gh } from './common.mjs';

const QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 100, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number url title createdAt updatedAt
        author { __typename login }
        labels(first: 20) { nodes { name } }
        timelineItems(last: 50, itemTypes: [CROSS_REFERENCED_EVENT, REOPENED_EVENT]) {
          nodes {
            __typename
            ... on ReopenedEvent { createdAt }
            ... on CrossReferencedEvent {
              willCloseTarget
              source {
                ... on PullRequest { url title state mergedAt baseRefName repository { nameWithOwner } }
              }
            }
          }
        }
      }
    }
  }
}`;
const COMMON_WORDS = new Set(['a', 'an', 'and', 'are', 'as', 'be', 'bug', 'by', 'can', 'does', 'error', 'for',
  'from', 'in', 'is', 'it', 'not', 'of', 'on', 'or', 'the', 'to', 'when', 'with', 'using']);

const words = (title) => new Set(title.toLowerCase().split(/[^\p{L}\p{N}_$@]+/u)
  .filter((word) => word.length > 1 && !COMMON_WORDS.has(word)));

/** Find issues that a merged pull request says it closes, or mentions. */
export function findResolved(issues, repo) {
  return issues.flatMap((issue) => {
    const events = issue.timelineItems.nodes;
    const reopenedAt = events.filter((event) => event.__typename === 'ReopenedEvent').at(-1)?.createdAt ?? null;
    const merged = events.filter((event) => event.source?.state === 'MERGED'
      && event.source.repository.nameWithOwner === repo)
      .map(({ willCloseTarget, source }) => ({
        url: source.url, title: source.title, mergedAt: source.mergedAt, base: source.baseRefName,
        closes: willCloseTarget,
        beforeReopen: Boolean(reopenedAt && Date.parse(source.mergedAt) < Date.parse(reopenedAt)),
      }));
    return merged.length ? [{ number: issue.number, url: issue.url, title: issue.title, reopenedAt, merged }] : [];
  }).sort((a, b) => b.merged.some((pull) => pull.closes) - a.merged.some((pull) => pull.closes));
}

/** Find pairs of issues with similar titles, the most similar pairs first. */
export function findSimilar(issues, minimum = 0.5) {
  const items = issues.map((issue) => ({ issue, words: words(issue.title) }));
  const summary = ({ number, url, title }) => ({ number, url, title });
  const pairs = [];
  for (const [index, first] of items.entries()) {
    for (const second of items.slice(index + 1)) {
      const shared = [...first.words].filter((word) => second.words.has(word)).length;
      const similarity = shared / (first.words.size + second.words.size - shared);
      if (shared >= 3 && similarity >= minimum) {
        pairs.push({ similarity: Math.round(similarity * 100) / 100,
          older: summary(first.issue), newer: summary(second.issue) });
      }
    }
  }
  return pairs.sort((a, b) => b.similarity - a.similarity);
}

export async function openIssues(repo) {
  const [owner, name] = repo.split('/');
  const issues = [];
  let cursor = null;
  do {
    const { data } = await gh('api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
      ...(cursor ? ['-f', `cursor=${cursor}`] : []));
    const { nodes, pageInfo } = data.repository.issues;
    issues.push(...nodes);
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);
  // A bot owns its issue, for example the Dependency Dashboard of Renovate.
  const people = issues.filter((issue) => issue.author?.__typename !== 'Bot');
  return {
    repo, open: people.length, possiblyResolved: findResolved(people, repo), similarTitles: findSimilar(people),
    issues: people.map(({ number, title, createdAt, updatedAt, labels }) => (
      { number, title, createdAt, updatedAt, labels: labels.nodes.map((label) => label.name) })),
  };
}

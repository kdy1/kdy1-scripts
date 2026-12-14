#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { exit } from "node:process";
import { fileURLToPath } from "node:url";
import { readChecks as collectChecks, isFailingCheck } from "./lib/common.mjs";

const REVIEW_AUTHOR = "chatgpt-codex-connector[bot]";
const REVIEW_BOTS = [REVIEW_AUTHOR, "cubic-dev-ai[bot]"];
// Repository permissions that make a user account a maintainer whose review
// threads are repair input. GitHub reports `maintain` as `write` in the legacy
// `permission` field.
const MAINTAINER_PERMISSIONS = ["admin", "maintain", "write"];

// import.meta.url is the real path; argv[1] may run through a symlinked skill directory.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`repair-pr: ${error.message}\n`); process.exitCode = 1;
  });
}

async function main(args) {
  const command = args[0];
  if (!command || command === "--help" || command === "-h") {
    printGlobalHelp(); process.exitCode = command ? 0 : 1; return;
  }
  if (command === "status") statusCommand(args.slice(1));
  else if (command === "reply-thread") replyThreadCommand(args.slice(1));
  else if (command === "resolve-thread") resolveThreadCommand(args.slice(1));
  else if (["preflight", "session", "ci-logs", "publish", "update-body", "finish-threads"].includes(command)) {
    const { workflowCommand } = await import("./lib/workflow.mjs");
    workflowCommand(command, args.slice(1));
  } else fail(`Unknown command: ${command}`);
}

function statusCommand(rawArgs) {
  const options = parseStatusArgs(rawArgs);

  if (options.help) {
    printStatusHelp();
    exit(0);
  }

  const pr = readPullRequest(options.pr);
  const repo = parsePullRequestUrl(pr.url) ?? readCurrentRepo();
  const { threads: reviewThreads, viewerLogin } = readReviewThreads(repo, pr.number);
  const maintainers = readMaintainers(
    repo,
    reviewThreads.filter((thread) => !thread.isResolved && !thread.isOutdated),
    viewerLogin,
  );
  const reviewAuthors = [...REVIEW_BOTS, viewerLogin, ...maintainers.logins];
  const unresolvedThreads = reviewThreads.filter((thread) =>
    isRelevantReviewThread(thread, viewerLogin, maintainers),
  );
  const checks = readChecks(pr.url);
  const failingChecks = checks.items.filter(isFailingCheck);

  const report = {
    pullRequest: {
      number: pr.number,
      url: pr.url,
      title: pr.title,
      baseRefName: pr.baseRefName,
      headRefName: pr.headRefName,
      mergeStateStatus: pr.mergeStateStatus,
      reviewDecision: pr.reviewDecision,
      isDraft: pr.isDraft,
    },
    reviewAuthor: REVIEW_AUTHOR,
    reviewAuthors,
    maintainers: {
      logins: maintainers.logins,
      unverified: maintainers.unverified,
    },
    unresolvedReviewThreads: unresolvedThreads.map((thread) =>
      formatThread(thread, viewerLogin, maintainers),
    ),
    checks: {
      error: checks.error,
      complete: checks.complete,
      exitCode: checks.exitCode,
      failing: failingChecks.map(formatCheck),
      total: checks.items.length,
    },
    codspeed: checks.codspeed,
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printStatusReport(report);
  }
}

function replyThreadCommand(rawArgs) {
  const options = parseReplyThreadArgs(rawArgs);

  if (options.help) {
    printReplyThreadHelp();
    exit(0);
  }

  if (!options.threadId) {
    fail("Missing review thread id.");
  }

  if ((options.body === null) === (options.bodyFile === null)) {
    fail("Provide exactly one of --body or --body-file.");
  }

  let body = options.body;

  if (options.bodyFile !== null) {
    try {
      body = readFileSync(options.bodyFile, "utf8");
    } catch (error) {
      fail(`Could not read reply body file ${options.bodyFile}: ${error.message}`);
    }
  }

  if (!body?.trim()) {
    fail("Review thread reply body must not be empty.");
  }

  const query = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {
    pullRequestReviewThreadId: $threadId
    body: $body
  }) {
    comment {
      id
      url
    }
  }
}`;
  const result = runJson("gh", [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-F",
    `threadId=${options.threadId}`,
    "-f",
    `body=${body}`,
  ]);
  failOnGraphQLErrors(result, "reply to review thread");

  const comment = result?.data?.addPullRequestReviewThreadReply?.comment;

  if (!comment?.id) {
    fail(`GitHub did not report a reply for thread ${options.threadId}.`);
  }

  process.stdout.write(`Replied to review thread ${options.threadId}\n`);
  if (comment.url) {
    process.stdout.write(`${comment.url}\n`);
  }
}

function resolveThreadCommand(rawArgs) {
  const options = parseResolveThreadArgs(rawArgs);

  if (options.help) {
    printResolveThreadHelp();
    exit(0);
  }

  if (!options.threadId) {
    fail("Missing review thread id.");
  }

  const query = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}`;
  const result = runJson("gh", [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-F",
    `threadId=${options.threadId}`,
  ]);
  failOnGraphQLErrors(result, "resolve review thread");

  const thread = result?.data?.resolveReviewThread?.thread;

  if (!thread?.isResolved) {
    fail(`GitHub did not report thread ${options.threadId} as resolved.`);
  }

  process.stdout.write(`Resolved review thread ${thread.id}\n`);
}

function parseReplyThreadArgs(rawArgs) {
  const parsed = {
    body: null,
    bodyFile: null,
    help: false,
    threadId: null,
  };

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];

    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--body") {
      if (parsed.body !== null) {
        fail("--body may be provided only once.");
      }
      parsed.body = requireValue(rawArgs, ++i, arg);
    } else if (arg.startsWith("--body=")) {
      if (parsed.body !== null) {
        fail("--body may be provided only once.");
      }
      parsed.body = arg.slice("--body=".length);
    } else if (arg === "--body-file") {
      if (parsed.bodyFile !== null) {
        fail("--body-file may be provided only once.");
      }
      parsed.bodyFile = requireValue(rawArgs, ++i, arg);
    } else if (arg.startsWith("--body-file=")) {
      if (parsed.bodyFile !== null) {
        fail("--body-file may be provided only once.");
      }
      parsed.bodyFile = arg.slice("--body-file=".length);
    } else if (arg.startsWith("--")) {
      fail(`Unknown reply-thread argument: ${arg}`);
    } else if (!parsed.threadId) {
      parsed.threadId = arg;
    } else {
      fail(`Unexpected reply-thread argument: ${arg}`);
    }
  }

  return parsed;
}

function parseStatusArgs(rawArgs) {
  const parsed = {
    help: false,
    json: false,
    pr: null,
  };

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];

    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--pr") {
      parsed.pr = requireValue(rawArgs, ++i, arg);
    } else if (arg.startsWith("--pr=")) {
      parsed.pr = arg.slice("--pr=".length);
    } else {
      fail(`Unknown status argument: ${arg}`);
    }
  }

  return parsed;
}

function parseResolveThreadArgs(rawArgs) {
  const parsed = {
    help: false,
    threadId: null,
  };

  for (const arg of rawArgs) {
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg.startsWith("--")) {
      fail(`Unknown resolve-thread argument: ${arg}`);
    } else if (!parsed.threadId) {
      parsed.threadId = arg;
    } else {
      fail(`Unexpected resolve-thread argument: ${arg}`);
    }
  }

  return parsed;
}

function requireValue(rawArgs, index, flag) {
  const value = rawArgs[index];

  if (!value || value.startsWith("--")) {
    fail(`Missing value for ${flag}`);
  }

  return value;
}

function readPullRequest(prArg) {
  const ghArgs = ["pr", "view"];

  if (prArg) {
    ghArgs.push(prArg);
  }

  ghArgs.push(
    "--json",
    [
      "baseRefName",
      "headRefName",
      "isDraft",
      "mergeStateStatus",
      "number",
      "reviewDecision",
      "title",
      "url",
    ].join(","),
  );

  return runJson("gh", ghArgs);
}

function readCurrentRepo() {
  const repo = runJson("gh", ["repo", "view", "--json", "nameWithOwner"]);
  const [owner, name] = String(repo.nameWithOwner ?? "").split("/");

  if (!owner || !name) {
    fail("Could not determine the current GitHub repository.");
  }

  return { owner, name };
}

function parsePullRequestUrl(url) {
  const match = String(url).match(
    /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/[0-9]+/,
  );

  if (!match) {
    return null;
  }

  return {
    host: match[1],
    owner: match[2],
    name: match[3],
  };
}

export function readReviewThreads(repo, number) {
  const query = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  viewer {
    login
  }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          startLine
          originalStartLine
          comments(first: 100) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              author {
                __typename
                login
              }
              body
              createdAt
              url
              isMinimized
              minimizedReason
            }
          }
        }
      }
    }
  }
}`;
  const threads = [];
  let viewerLogin = null;
  let cursor = null;
  const seen = new Set();

  for (;;) {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-F",
      `owner=${repo.owner}`,
      "-F",
      `name=${repo.name}`,
      "-F",
      `number=${number}`,
    ];

    if (cursor) {
      args.push("-F", `cursor=${cursor}`);
    }

    if (repo.host && repo.host !== "github.com") args.push("--hostname", repo.host);
    const result = runJson("gh", args);
    failOnGraphQLErrors(result, "read review threads");

    const currentViewerLogin = result?.data?.viewer?.login;
    if (typeof currentViewerLogin !== "string" || !currentViewerLogin.trim()) {
      fail("GitHub did not return the authenticated user's login (@me).");
    }
    if (viewerLogin && viewerLogin !== currentViewerLogin) {
      fail("The authenticated GitHub user changed while reading review threads.");
    }
    viewerLogin = currentViewerLogin;

    const connection = result?.data?.repository?.pullRequest?.reviewThreads;

    if (!connection || !Array.isArray(connection.nodes) || typeof connection.pageInfo?.hasNextPage !== "boolean") {
      fail("GitHub did not return review thread data for this PR.");
    }

    threads.push(...(connection.nodes ?? []));

    if (!connection.pageInfo?.hasNextPage) {
      break;
    }

    cursor = connection.pageInfo.endCursor;
    if (!cursor || seen.has(cursor)) fail("Invalid or repeated review-thread cursor.");
    seen.add(cursor);
  }

  return { threads: threads.map(thread => readAllThreadComments(thread, repo.host)), viewerLogin };
}

function readAllThreadComments(thread, host) {
  const comments = thread.comments?.nodes ?? [];
  let pageInfo = thread.comments?.pageInfo;
  if (!Array.isArray(thread.comments?.nodes) || typeof pageInfo?.hasNextPage !== "boolean") fail("Incomplete thread comments.");
  const seen = new Set();

  while (pageInfo?.hasNextPage) {
    if (!pageInfo.endCursor || seen.has(pageInfo.endCursor)) fail("Invalid or repeated comment cursor.");
    seen.add(pageInfo.endCursor);
    const page = readThreadCommentsPage(thread.id, pageInfo.endCursor, host);
    comments.push(...(page.nodes ?? []));
    pageInfo = page.pageInfo;
  }

  return {
    ...thread,
    comments: {
      nodes: comments,
    },
  };
}

function readThreadCommentsPage(threadId, cursor, host) {
  const query = `
query($threadId: ID!, $cursor: String) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          author {
            __typename
            login
          }
          body
          createdAt
          url
          isMinimized
          minimizedReason
        }
      }
    }
  }
}`;
  const result = runJson("gh", [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-F",
    `threadId=${threadId}`,
    "-F",
    `cursor=${cursor}`,
    ...(host && host !== "github.com" ? ["--hostname", host] : []),
  ]);
  failOnGraphQLErrors(result, `read comments for review thread ${threadId}`);

  const comments = result?.data?.node?.comments;

  if (!comments || !Array.isArray(comments.nodes) || typeof comments.pageInfo?.hasNextPage !== "boolean") {
    fail(`GitHub did not return comments for review thread ${threadId}.`);
  }

  return comments;
}

function readChecks(prArg) { return collectChecks(prArg, { codspeed: true }); }

// Finds which human comment authors of the given threads are maintainers of
// the repository: user accounts with write, maintain, or admin permission.
// Only GitHub's permission API decides this. Text in a comment, such as a
// claim to be a maintainer, never does. When GitHub does not answer (for
// example, 403 because the authenticated user cannot read collaborator
// permissions), the author stays ineligible and is listed in `unverified`.
export function readMaintainers(repo, threads, viewerLogin) {
  const candidates = new Map();
  for (const thread of threads) {
    for (const comment of thread.comments?.nodes ?? []) {
      const author = comment.author;
      if (!isMaintainerCandidate(author, viewerLogin)) continue;
      const key = author.login.toLowerCase();
      if (!candidates.has(key)) candidates.set(key, author.login);
    }
  }

  const logins = [];
  const unverified = [];
  for (const login of candidates.values()) {
    const endpoint = `repos/${repo.owner}/${repo.name}/collaborators/${encodeURIComponent(login)}/permission`;
    const result = run("gh", ["api", "--hostname", repo.host ?? "github.com", endpoint], {
      allowFailure: true,
    });
    if (!result.ok) {
      const detail = (result.stderr.trim() || result.stdout.trim()).split("\n")[0];
      // 404: the user is not a collaborator of the repository.
      if (/HTTP 404/.test(detail)) continue;
      unverified.push({ login, error: detail || `gh api exited with ${result.status}` });
      continue;
    }

    let permission;
    try {
      permission = JSON.parse(result.stdout);
    } catch (error) {
      unverified.push({ login, error: `Could not parse the permission response: ${error.message}` });
      continue;
    }
    if (String(permission?.user?.login ?? "").toLowerCase() !== login.toLowerCase()) {
      unverified.push({ login, error: "The permission response is for another user." });
      continue;
    }
    if (hasMaintainerPermission(permission)) logins.push(login);
  }

  return { logins, unverified, set: new Set(logins.map((login) => login.toLowerCase())) };
}

export function hasMaintainerPermission(permission) {
  const push = permission?.user?.permissions?.push;
  if (typeof push === "boolean") return push;
  return [permission?.role_name, permission?.permission].some((role) =>
    MAINTAINER_PERMISSIONS.includes(role),
  );
}

function isMaintainerCandidate(author, viewerLogin) {
  const login = author?.login;
  return (
    author?.__typename === "User" &&
    typeof login === "string" &&
    login.trim() !== "" &&
    !login.endsWith("[bot]") &&
    !isReviewBot(login) &&
    login.toLowerCase() !== viewerLogin.toLowerCase()
  );
}

export function isRelevantReviewThread(thread, viewerLogin, maintainers) {
  if (thread.isResolved || thread.isOutdated) {
    return false;
  }

  return (thread.comments?.nodes ?? []).some((comment) =>
    reviewAuthorRole(comment.author, viewerLogin, maintainers) !== null,
  );
}

// The role of an eligible review author: `bot` (a review bot), `viewer` (the
// authenticated user, @me), or `maintainer` (a user with write access that
// readMaintainers verified). null means that the author is not eligible, and
// the comment is only context for the eligible comments of its thread.
export function reviewAuthorRole(author, viewerLogin, maintainers) {
  const login = author?.login;
  if (isReviewBot(login)) return "bot";
  if (typeof login !== "string") return null;
  if (login.toLowerCase() === viewerLogin.toLowerCase()) return "viewer";
  if (isMaintainerCandidate(author, viewerLogin) && maintainers?.set?.has(login.toLowerCase())) {
    return "maintainer";
  }
  return null;
}

export function isReviewBot(login) {
  return REVIEW_BOTS.some((bot) => authorLoginMatches(login, bot));
}

function authorLoginMatches(actual, expected) {
  if (actual === expected) {
    return true;
  }

  return stripBotSuffix(actual) === stripBotSuffix(expected);
}

function stripBotSuffix(login) {
  return String(login ?? "").replace(/\[bot\]$/, "");
}


function formatThread(thread, viewerLogin, maintainers) {
  const comments = thread.comments?.nodes ?? [];
  const selectedComment = comments.find((comment) =>
    reviewAuthorRole(comment.author, viewerLogin, maintainers) !== null,
  );

  return {
    id: thread.id,
    path: thread.path,
    line: thread.line ?? thread.originalLine ?? null,
    startLine: thread.startLine ?? thread.originalStartLine ?? null,
    url: selectedComment?.url ?? comments[0]?.url ?? null,
    comments: comments.map((comment) => ({
      id: comment.id,
      author: comment.author?.login ?? null,
      authorRole: reviewAuthorRole(comment.author, viewerLogin, maintainers),
      body: comment.body,
      createdAt: comment.createdAt,
      url: comment.url,
      isMinimized: comment.isMinimized,
      minimizedReason: comment.minimizedReason,
    })),
  };
}

function formatCheck(check) {
  return {
    name: check.name,
    workflow: check.workflow,
    state: check.state,
    bucket: check.bucket,
    link: check.link,
    description: check.description,
    startedAt: check.startedAt,
    completedAt: check.completedAt,
  };
}

function printStatusReport(report) {
  const pr = report.pullRequest;

  process.stdout.write(`PR #${pr.number}: ${pr.title}\n`);
  process.stdout.write(`${pr.url}\n`);
  process.stdout.write(`Base: ${pr.baseRefName}\n`);
  process.stdout.write(`Head: ${pr.headRefName}\n`);
  process.stdout.write(`Merge state: ${pr.mergeStateStatus ?? "unknown"}\n`);
  process.stdout.write(`Review decision: ${pr.reviewDecision ?? "unknown"}\n`);
  process.stdout.write(`Draft: ${pr.isDraft ? "yes" : "no"}\n\n`);

  process.stdout.write(
    `Unresolved ${report.reviewAuthors.join(" and ")} review threads: ${report.unresolvedReviewThreads.length}\n`,
  );
  for (const { login, error } of report.maintainers.unverified) {
    process.stdout.write(`  Could not check whether ${login} is a maintainer: ${error}\n`);
  }
  for (const thread of report.unresolvedReviewThreads) {
    const location = thread.line ? `${thread.path}:${thread.line}` : thread.path;
    const firstComment = thread.comments[0]?.body
      ?.replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);

    process.stdout.write(`- ${thread.id} ${location}\n`);
    if (thread.url) {
      process.stdout.write(`  ${thread.url}\n`);
    }
    if (firstComment) {
      process.stdout.write(`  ${firstComment}\n`);
    }
  }

  process.stdout.write(`\nFailing checks: ${report.checks.failing.length}\n`);
  if (report.checks.error) {
    process.stdout.write(`Checks error: ${report.checks.error}\n`);
  }
  for (const check of report.checks.failing) {
    process.stdout.write(`- ${check.name} [${check.state ?? check.bucket}]\n`);
    if (check.link) {
      process.stdout.write(`  ${check.link}\n`);
    }
    if (check.description) {
      process.stdout.write(`  ${check.description}\n`);
    }
  }

  printCodspeed(report.codspeed);
}

function printCodspeed(codspeed) {
  if (!codspeed) return;
  const title = codspeed.title ? `: ${codspeed.title}` : "";
  process.stdout.write(`\nCodSpeed: ${codspeed.state}${title}\n`);
  if (codspeed.error) process.stdout.write(`CodSpeed error: ${codspeed.error}\n`);
  if (codspeed.link) process.stdout.write(`  ${codspeed.link}\n`);
  for (const r of codspeed.regressions ?? []) {
    process.stdout.write(`- ${r.benchmark}: ${r.base} -> ${r.head} (${r.change})\n`);
  }
  for (const warning of codspeed.warnings ?? []) {
    process.stdout.write(`  warning: ${warning}\n`);
  }
}

function printGlobalHelp() {
  process.stdout.write(`Usage: repair-pr.mjs <command> [options]

Commands:
  preflight       Check checkout, PR identity, remotes, and stack ownership.
  session         Initialize, record, or verify a repair session.
  ci-logs         Collect current-head failing Actions logs.
  publish         Publish verified ordinary-PR repairs once.
  update-body     Update a PR body when needed after publication verification.
  finish-threads  Reconcile replies and resolutions after publication.
  status          Show PR merge state, unresolved review threads of the review bots, @me, and maintainers, failing checks, and the CodSpeed result.
  reply-thread    Reply to a GitHub review thread by node id.
  resolve-thread  Resolve a GitHub review thread by node id.

Run "repair-pr.mjs <command> --help" for command-specific options.
`);
}

function printReplyThreadHelp() {
  process.stdout.write(`Usage: repair-pr.mjs reply-thread <thread-id> (--body <text> | --body-file <path>)

Arguments:
  thread-id                      GitHub review thread GraphQL node id.

Options:
  --body <text>                  Reply body.
  --body-file <path>             Read the reply body from a UTF-8 file.
  -h, --help                     Show this help.
`);
}

function printStatusHelp() {
  process.stdout.write(`Usage: repair-pr.mjs status [options]

Options:
  --pr <number-or-url>           PR to inspect. Defaults to the current branch's PR.
  --json                         Print machine-readable JSON.
  -h, --help                     Show this help.

Includes unresolved, non-outdated inline threads with a comment from
chatgpt-codex-connector[bot], cubic-dev-ai[bot], the authenticated GitHub user
(@me), or a repository maintainer (a user account with write, maintain, or
admin permission, from GitHub's permission API), and the CodSpeed result of
the head commit (regressed, passed, pending, absent, or unknown). Each comment
has an authorRole: bot, viewer, maintainer, or null for an ineligible author.
`);
}

function printResolveThreadHelp() {
  process.stdout.write(`Usage: repair-pr.mjs resolve-thread <thread-id>

Arguments:
  thread-id                      GitHub review thread GraphQL node id.

Options:
  -h, --help                     Show this help.
`);
}

function runJson(commandName, commandArgs) {
  const result = run(commandName, commandArgs);

  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    fail(
      `Could not parse JSON from ${commandName} ${commandArgs.join(" ")}: ${error.message}`,
    );
  }
}

function failOnGraphQLErrors(result, operation) {
  if (Array.isArray(result?.errors) && result.errors.length > 0) {
    fail(`GraphQL errors while trying to ${operation}: ${JSON.stringify(result.errors)}`);
  }
}

function run(commandName, commandArgs, options = {}) {
  const result = spawnSync(commandName, commandArgs, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.error) {
    fail(result.error.message);
  }

  const ok = result.status === 0;

  if (!ok && !options.allowFailure) {
    const detail = result.stderr.trim() || result.stdout.trim();
    fail(
      detail
        ? `${commandName} ${commandArgs.join(" ")} failed:\n${detail}`
        : `${commandName} ${commandArgs.join(" ")} failed with status ${result.status}`,
    );
  }

  return {
    ok,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function fail(message) { throw new Error(message); }

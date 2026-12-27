#!/usr/bin/env node

import { spawnSync } from "node:child_process";

const help = `Usage:
  node merge-pr.mjs resolve-current
  node merge-pr.mjs merge <PR_URL|number>... [--repo [HOST/]OWNER/REPO]
      [--no-auto] [--match-head-commit SHA [--lower-layer PR_URL@SHA]...]

Outputs JSON. Handoff options require exactly one PR.
The caller owns authorization, target selection, readiness gates, and stack progression.
Without handoff options, each PR gets up to MERGE_PR_MAX_ATTEMPTS attempts (default 5)
with exponential backoff from MERGE_PR_RETRY_BASE_MS (default 2000). A failed --auto
attempt switches to an immediate merge, and a failed immediate merge switches back.
Handoff options make exactly one attempt.
A PR in a GitHub stack cannot use gh pr merge or auto-merge. For such a PR the helper
uses the asynchronous merge API (PUT .../merge-async) with squash, polls the result
every MERGE_PR_POLL_MS (default 2000) for up to MERGE_PR_ASYNC_TIMEOUT_MS (default
600000), and refuses a merge that would also merge a lower layer that is not a target.
--lower-layer authorizes one lower layer of the target's stack at that exact head SHA, so
that one request merges the target and its lower layers. The helper refuses the merge when
an open lower layer is not listed or has another head, or when the target is not in a stack.
Exit code: 0 when every PR is verified merged, queued, or auto-merge pending; 1 otherwise.
`;

const maxAttempts = positiveInteger(process.env.MERGE_PR_MAX_ATTEMPTS, 5);
const retryBaseMs = positiveInteger(process.env.MERGE_PR_RETRY_BASE_MS, 2000, true);
const pollMs = positiveInteger(process.env.MERGE_PR_POLL_MS, 2000, true);
const asyncTimeoutMs = positiveInteger(process.env.MERGE_PR_ASYNC_TIMEOUT_MS, 600000, true);
// Errors that the same command can clear on a later attempt, for example after
// GitHub recalculates mergeability because an earlier PR in the run changed the base.
const transientError = /Base branch was modified|submitted too quickly|secondary rate limit|still being processed|mergeability|timed? ?out|HTTP 5\d\d|ECONNRESET|connection reset|unexpected EOF/i;

function positiveInteger(value, fallback, allowZero = false) {
  if (value === undefined || value === "") return fallback;
  const number = Number(value);
  return Number.isInteger(number) && (number > 0 || (allowZero && number === 0)) ? number : fallback;
}

function sleep(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseArgs(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return { help: true };
  const [command, ...rest] = args;
  if (command === "resolve-current") {
    if (rest.length) throw new Error("resolve-current accepts no arguments");
    return { command };
  }
  if (command !== "merge") throw new Error("Expected resolve-current or merge; use --help for usage");
  const options = { command, targets: [], auto: true, lowerLayers: new Map() };
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (["--repo", "--match-head-commit", "--no-auto"].includes(arg)) {
      if (seen.has(arg)) throw new Error(`Duplicate option: ${arg}`);
      seen.add(arg);
      if (arg === "--no-auto") options.auto = false;
      else {
        const value = rest[++i];
        if (!value || value.startsWith("-")) throw new Error(`Missing value for ${arg}`);
        if (arg === "--repo") {
          if (!/^(?:[A-Za-z0-9.-]+\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
            throw new Error("Expected --repo [HOST/]OWNER/REPO");
          }
          options.repo = value;
        } else {
          if (!/^[a-f0-9]{40}$/i.test(value)) throw new Error("Expected a full 40-character head SHA");
          options.head = value;
        }
      }
    } else if (arg === "--lower-layer") {
      const match = rest[++i]?.match(/^(.+)@([a-f0-9]{40})$/i);
      const identity = match && pullRequestIdentity(match[1]);
      if (!identity) throw new Error("Expected --lower-layer PR_URL@SHA with a full 40-character head SHA");
      const key = identityKey(identity);
      if (options.lowerLayers.has(key)) throw new Error(`Duplicate lower layer: ${match[1]}`);
      options.lowerLayers.set(key, match[2].toLowerCase());
    } else {
      if (arg.startsWith("-")) throw new Error(`Unsupported option: ${arg}`);
      if (!/^[1-9][0-9]*$/.test(arg) && !pullRequestIdentity(arg)) {
        throw new Error(`Expected a PR URL or positive PR number: ${arg}`);
      }
      options.targets.push(arg);
    }
  }
  if (!options.targets.length) throw new Error("At least one PR is required");
  if ((!options.auto || options.head) && options.targets.length !== 1) {
    throw new Error("Handoff options require exactly one PR");
  }
  if (options.lowerLayers.size && !options.head) throw new Error("--lower-layer requires --match-head-commit");
  return options;
}

function pullRequestIdentity(value) {
  try {
    const url = new URL(value);
    const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]*)\/?$/);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !match) return null;
    return { host: url.host, repo: `${match[1]}/${match[2]}`, number: match[3] };
  } catch { return null; }
}

function repositoryIdentity(value) {
  if (!value) return null;
  const parts = value.split("/");
  return parts.length === 3
    ? { host: parts[0], repo: `${parts[1]}/${parts[2]}` }
    : { host: "github.com", repo: value };
}

function runGh(args) {
  const result = spawnSync("gh", args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    exitCode: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message ?? (result.signal ? `Terminated by ${result.signal}` : null),
  };
}

function readJson(result) {
  if (result.exitCode !== 0 || result.error) {
    throw new Error(result.error || result.stderr.trim() || `gh exited with code ${result.exitCode}`);
  }
  const value = JSON.parse(result.stdout);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a PR JSON object");
  return value;
}

function mergeOutput(merge) {
  return `${merge.stdout}\n${merge.stderr}\n${merge.error ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
}

function confirmsQueue(merge, url) {
  const identity = pullRequestIdentity(url);
  if (!identity) return false;
  // Only the CLI's explicit confirmation counts. Future queue eligibility does not.
  // https://github.com/cli/cli/blob/trunk/pkg/cmd/pr/merge/merge.go
  return mergeOutput(merge).split(/\r?\n/).some((line) => {
    const match = line.match(/^\s*(?:[!✓✔]\s+)?Pull request (\S+)#([1-9][0-9]*) is already queued to merge\s*$/);
    return match && match[1] === identity.repo && match[2] === identity.number;
  });
}

function identityKey(identity) {
  return `${identity.host}/${identity.repo}#${identity.number}`.toLowerCase();
}

// Resolves the host, repository, and number of a target once, before any merge.
function resolveIdentity(target, options) {
  let identity = pullRequestIdentity(target);
  let lookup = null;
  if (!identity && options.repo) identity = { ...repositoryIdentity(options.repo), number: target };
  if (!identity) {
    lookup = runGh(["pr", "view", target, "--json", "url"]);
    try { identity = pullRequestIdentity(readJson(lookup).url); } catch { /* Preserve lookup failure as verification evidence. */ }
  }
  return { identity, lookup };
}

function readPullRequest(identity) {
  return runGh(["api", "--hostname", identity.host, `repos/${identity.repo}/pulls/${identity.number}`]);
}

// The stack membership of a PR. GitHub sets the REST "stack" object only for a PR in a stack.
function stackOf(pr) {
  const stack = pr?.stack;
  if (!stack || typeof stack !== "object" || !Number.isInteger(stack.number)) return null;
  return { number: stack.number, position: stack.position ?? null, size: stack.size ?? null };
}

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch { return null; }
}

// Finds open, unmerged lower layers of the stack that are not targets of this run.
// The asynchronous merge API also merges every such layer, so the helper refuses it.
// lowerLayers maps the layers of --lower-layer to their expected head SHA.
function unauthorizedLowerLayers(identity, stack, authorized, lowerLayers) {
  if (stack.position === 1 && !lowerLayers.size) return { layers: [] };
  const read = runGh(["api", "--hostname", identity.host, `repos/${identity.repo}/stacks/${stack.number}`]);
  const members = parseJson(read.stdout)?.pull_requests;
  if (read.exitCode !== 0 || read.error || !Array.isArray(members)) {
    return { read, error: `Cannot read the members of stack ${stack.number}` };
  }
  const index = members.findIndex((member) => String(member?.number) === identity.number);
  if (index < 0) return { read, error: `Stack ${stack.number} does not contain #${identity.number}` };
  const keyOf = (member) => identityKey({ ...identity, number: String(member?.number) });
  const lower = members.slice(0, index);
  const open = lower.filter((member) => member?.state === "open" && member?.merged_at == null);
  const foreign = [...lowerLayers.keys()].filter((key) => !lower.some((member) => keyOf(member) === key));
  if (foreign.length) {
    return { read, refused: `Not a lower layer of #${identity.number} in stack ${stack.number}: ${foreign.join(", ")}` };
  }
  const moved = open.filter((member) => lowerLayers.has(keyOf(member)) && member.head?.sha?.toLowerCase() !== lowerLayers.get(keyOf(member)));
  if (moved.length) {
    return { read, refused: `The head of a lower stack layer is not the expected commit: ${moved.map((member) => `#${member.number} (${member.head?.sha ?? "missing"})`).join(", ")}` };
  }
  const layers = open.filter((member) => !authorized.has(keyOf(member)) && !lowerLayers.has(keyOf(member)))
    .map((member) => member.number);
  return { read, layers };
}

// Compares a pending merge request with the requested squash method and head SHA.
// A 409 Conflict returns an existing request whose options can differ, so its
// fields must be present and match. A new request is checked only for the fields it has.
function requestMismatch(details, options, existing) {
  const method = details?.merge_method;
  const head = details?.expected_head_sha;
  if (existing ? method !== "squash" : method != null && method !== "squash") {
    return `merge_method is ${method ?? "missing"}, not squash`;
  }
  if (options.head && (existing ? head?.toLowerCase() !== options.head.toLowerCase() : head != null && head.toLowerCase() !== options.head.toLowerCase())) {
    return `expected_head_sha is ${head ?? "missing"}, not ${options.head}`;
  }
  return null;
}

// Merges a stacked PR through the asynchronous merge API. A stack cannot use the
// synchronous merge endpoints that gh pr merge uses, and it does not support auto-merge.
// https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously
function mergeAsync(identity, stack, options, authorized) {
  const guard = unauthorizedLowerLayers(identity, stack, authorized, options.lowerLayers);
  if (guard.error || guard.refused || guard.layers.length) {
    const message = guard.error ?? guard.refused ?? `Merging #${identity.number} also merges lower stack layers that are not targets: ${guard.layers.map((n) => `#${n}`).join(", ")}. Pass them as targets in bottom-to-top order.`;
    return {
      api: "merge-async", status: null, uuid: null, blocked: !guard.error,
      exitCode: guard.read?.exitCode ?? null, stdout: guard.read?.stdout ?? "",
      stderr: guard.read?.stderr ?? "", error: message,
    };
  }
  const path = `repos/${identity.repo}/pulls/${identity.number}/merge-async`;
  const fields = ["-f", "merge_method=squash", "-f", "merge_action=default"];
  if (options.head) fields.push("-f", `sha=${options.head}`);
  let call = runGh(["api", "--hostname", identity.host, "--method", "PUT", path, ...fields]);
  // gh api prints the response body also for an HTTP error, for example the
  // pending request that a 409 Conflict returns for an existing merge request.
  let body = parseJson(call.stdout);
  const uuid = typeof body?.details?.uuid === "string" ? body.details.uuid : null;
  const mismatch = body?.status === "pending" ? requestMismatch(body.details, options, call.exitCode !== 0) : null;
  if (mismatch) {
    // The options of an existing request can differ from this request. Do not adopt it.
    return {
      api: "merge-async", status: body.status, message: body.details?.message ?? null, uuid, blocked: true,
      exitCode: call.exitCode, stdout: call.stdout, stderr: call.stderr,
      error: `The merge request${uuid ? ` ${uuid}` : ""} does not match this request: ${mismatch}`,
    };
  }
  const deadline = Date.now() + asyncTimeoutMs;
  while (body?.status === "pending" && uuid && Date.now() < deadline) {
    sleep(pollMs);
    const poll = runGh(["api", "--hostname", identity.host, `${path}/${uuid}`]);
    const next = parseJson(poll.stdout);
    call = poll;
    if (poll.exitCode === 0 && !poll.error && typeof next?.status === "string") body = next;
  }
  return {
    api: "merge-async", status: typeof body?.status === "string" ? body.status : null,
    message: body?.details?.message ?? null, uuid,
    exitCode: call.exitCode, stdout: call.stdout, stderr: call.stderr, error: call.error,
  };
}

function attempt(target, options, resolved, stack, authorized) {
  let merge;
  if (stack && resolved.identity) merge = mergeAsync(resolved.identity, stack, options, authorized);
  else if (options.lowerLayers.size) {
    // Without a stack, gh pr merge would merge only the target, into its own base branch.
    merge = {
      api: "merge-async", status: null, uuid: null, blocked: true, exitCode: null, stdout: "", stderr: "",
      error: "--lower-layer needs a PR in a stack, but GitHub did not confirm the stack of the target",
    };
  } else {
    const repoArgs = options.repo ? ["--repo", options.repo] : [];
    const args = ["pr", "merge", target, "--squash"];
    if (options.auto) args.push("--auto");
    if (options.head) args.push("--match-head-commit", options.head);
    merge = { api: "gh pr merge", ...runGh([...args, ...repoArgs]) };
  }
  // A failed lookup can be transient, so look the PR up again after each merge command.
  if (!resolved.identity) {
    Object.assign(resolved, resolveIdentity(target, options));
    if (resolved.identity) authorized.add(identityKey(resolved.identity));
  }
  const { identity, lookup } = resolved;
  const verification = identity ? readPullRequest(identity) : lookup;
  const result = {
    target, url: pullRequestIdentity(target) ? target : null,
    outcome: "unverified", mergeCommitSha: null, state: null, mergedAt: null,
    autoMergeRequest: null, stack, merge, verification: { ...verification, error: null },
  };
  try {
    if (!identity) throw new Error(lookup?.error || lookup?.stderr.trim() || "Cannot identify PR repository");
    const pr = readJson(verification);
    const actual = pullRequestIdentity(pr.html_url);
    if (!actual || actual.host !== identity.host || actual.repo.toLowerCase() !== identity.repo.toLowerCase() || actual.number !== identity.number) throw new Error("Missing or mismatched PR URL");
    result.url = pr.html_url;
    result.stack = stackOf(pr);
    if (typeof pr.merged !== "boolean" || !["open", "closed"].includes(pr.state)) throw new Error("Missing or invalid PR state");
    result.state = pr.merged ? "MERGED" : pr.state.toUpperCase();
    result.mergedAt = pr.merged_at ?? null;
    result.mergeCommitSha = typeof pr.merge_commit_sha === "string" && pr.merge_commit_sha.trim() ? pr.merge_commit_sha : null;
    result.autoMergeRequest = pr.auto_merge ?? null;
    // The helper sent no merge request, so a later state does not confirm this request.
    // For example, a mismatched existing request can merge another head before this read.
    if (merge.blocked) throw new Error(merge.error);
    if (result.state === "MERGED") {
      if (!result.mergeCommitSha) throw new Error("Merged PR has no merge commit SHA");
      result.outcome = "merged";
    } else if (result.state === "OPEN" && (merge.api === "merge-async" ? merge.status === "enqueued" : confirmsQueue(merge, pr.html_url))) {
      result.outcome = "queued";
    } else if (result.state === "OPEN" && pr.auto_merge != null) {
      result.outcome = "auto_merge_pending";
    } else throw new Error("PR result is not confirmed as merged, queued, or auto-merge pending");
  } catch (error) { result.verification.error = error.message; }
  return result;
}

// Chooses the merge mode for the next attempt from the failed attempt's output.
function nextAuto(auto, merge) {
  if (merge.exitCode === 0 && !merge.error) return auto;
  const output = mergeOutput(merge);
  // GitHub rejects auto-merge for a PR that can merge now ("is in clean status").
  if (/clean status/i.test(output)) return false;
  if (transientError.test(output)) return auto;
  return !auto;
}

function mergeTarget(target, options, resolved, authorized) {
  const retry = options.auto && !options.head;
  const attempts = [];
  let auto = options.auto;
  // Read the PR first to find whether it is in a stack, which selects the merge API.
  // A failed read leaves the choice to the verification read of the first attempt.
  let stack = resolved.identity ? stackOf(parseJson(readPullRequest(resolved.identity).stdout)) : null;
  for (let number = 1; ; number++) {
    const result = attempt(target, { ...options, auto: stack ? false : auto }, resolved, stack, authorized);
    attempts.push({
      api: result.merge.api, auto: stack ? false : auto, outcome: result.outcome, exitCode: result.merge.exitCode,
      output: mergeOutput(result.merge).trim(), verificationError: result.verification.error,
    });
    const done = result.outcome !== "unverified" || result.state === "CLOSED" || result.merge.blocked;
    if (done || !retry || number >= maxAttempts) return { ...result, attempts };
    // The latest read decides the merge API of the next attempt.
    stack = result.stack;
    if (stack) {
      // A stack merge has no auto-merge mode to switch to, so retry the same request.
      sleep(retryBaseMs * 2 ** (number - 1));
      continue;
    }
    const next = nextAuto(auto, result.merge);
    // Switching away from a rejected auto-merge request needs no wait.
    if (!(auto && !next)) sleep(retryBaseMs * 2 ** (number - 1));
    auto = next;
  }
}

function main(args) {
  const options = parseArgs(args);
  if (options.help) { process.stdout.write(help); return; }
  if (options.command === "resolve-current") {
    const lookup = runGh(["pr", "view", "--json", "url"]);
    let url = null;
    let error = null;
    try {
      const pr = readJson(lookup);
      if (!pullRequestIdentity(pr.url)) throw new Error("Missing or invalid current-branch PR URL");
      url = pr.url;
    } catch (failure) { error = failure.message; }
    process.stdout.write(`${JSON.stringify({ url, lookup, error }, null, 2)}\n`);
    process.exitCode = error ? 1 : 0;
    return;
  }
  const resolved = options.targets.map((target) => resolveIdentity(target, options));
  const authorized = new Set(resolved.filter((item) => item.identity).map((item) => identityKey(item.identity)));
  const results = options.targets.map((target, i) => mergeTarget(target, options, resolved[i], authorized));
  process.stdout.write(`${JSON.stringify({ results }, null, 2)}\n`);
  process.exitCode = results.some((result) => result.outcome === "unverified") ? 1 : 0;
}

try { main(process.argv.slice(2)); }
catch (error) {
  process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
  process.exitCode = 1;
}

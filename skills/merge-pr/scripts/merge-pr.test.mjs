import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";

const helper = fileURLToPath(new URL("./merge-pr.mjs", import.meta.url));
const url = "https://github.com/owner/repo/pull/1";
const sha = "a".repeat(40);
const merged = { html_url: url, state: "closed", merged: true, merged_at: "2026-10-11T00:00:00Z", merge_commit_sha: sha, auto_merge: null };
const open = { html_url: url, state: "open", merged: false, merged_at: null, merge_commit_sha: null, auto_merge: null };
const view = (target = url, repo = "owner/repo", host = "github.com") => ["api", "--hostname", host, `repos/${repo}/pulls/${target.match(/\d+$/)[0]}`];
const merge = (target = url, extra = ["--auto"]) => ["pr", "merge", target, "--squash", ...extra];
// The helper reads each PR before its first attempt to find whether it is in a stack.
const pre = (target = url, json = open) => ({ args: view(target), json: { ...json, html_url: target } });

// Retries are off unless a test opts in, so each step list stays explicit.
function fixture(t, steps, env = { MERGE_PR_MAX_ATTEMPTS: "1" }) {
  const dir = mkdtempSync(join(tmpdir(), "merge-pr-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  writeFileSync(join(dir, "steps.json"), JSON.stringify(steps));
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const path = process.env.MERGE_PR_TEST_DIR;
const calls = fs.readFileSync(path + "/calls.jsonl", "utf8").trim().split("\\n").filter(Boolean);
const args = process.argv.slice(2);
fs.appendFileSync(path + "/calls.jsonl", JSON.stringify(args) + "\\n");
const step = JSON.parse(fs.readFileSync(path + "/steps.json", "utf8"))[calls.length];
if (!step || JSON.stringify(args) !== JSON.stringify(step.args)) {
  process.stderr.write("Unexpected command: " + JSON.stringify(args)); process.exit(99);
}
process.stdout.write(step.stdout ?? (step.json === undefined ? "" : JSON.stringify(step.json)));
process.stderr.write(step.stderr ?? "");
process.exit(step.exitCode ?? 0);
`, { mode: 0o755 });
  return (...args) => {
    const result = spawnSync(process.execPath, [helper, ...args], {
      encoding: "utf8",
      env: { ...process.env, MERGE_PR_MAX_ATTEMPTS: "", MERGE_PR_RETRY_BASE_MS: "0", ...env, MERGE_PR_TEST_DIR: dir, PATH: `${dir}${delimiter}${process.env.PATH}` },
    });
    const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(calls.length, steps.length, result.stdout + result.stderr);
    assert.deepEqual(calls, steps.map((step) => step.args));
    return { ...result, report: JSON.parse(result.stdout) };
  };
}

test("default merge runs first, verifies its SHA, and uses only squash/auto", (t) => {
  const run = fixture(t, [pre(), { args: merge() }, { args: view(), json: merged }]);
  const result = run("merge", url);
  assert.equal(result.status, 0);
  assert.equal(result.report.results[0].outcome, "merged");
  assert.equal(result.report.results[0].mergeCommitSha, sha);
  assert.equal(result.report.results[0].url, url);
});

test("handoff passes the exact head and omits auto; repo applies to both commands", (t) => {
  const repo = ["--repo", "github.example.com/owner/repo"];
  const run = fixture(t, [
    { args: view("1", "owner/repo", "github.example.com"), json: { ...open, html_url: "https://github.example.com/owner/repo/pull/1" } },
    { args: merge("1", ["--match-head-commit", sha, ...repo]) },
    { args: view("1", "owner/repo", "github.example.com"), json: { ...merged, html_url: "https://github.example.com/owner/repo/pull/1" } },
  ]);
  assert.equal(run("merge", "1", "--no-auto", "--match-head-commit", sha, ...repo).status, 0);
});

test("bare PR number keeps current-repository lookup before REST reads", (t) => {
  const run = fixture(t, [
    { args: ["pr", "view", "1", "--json", "url"], json: { url } },
    pre(),
    { args: merge("1") },
    { args: view(), json: merged },
  ]);
  assert.equal(run("merge", "1").report.results[0].outcome, "merged");
});

test("a failed lookup of a bare PR number is repeated after the merge command", (t) => {
  const lookup = ["pr", "view", "1", "--json", "url"];
  const run = fixture(t, [
    { args: lookup, exitCode: 1, stderr: "Network unavailable" },
    { args: merge("1") },
    { args: lookup, json: { url } },
    { args: view(), json: merged },
  ]);
  const pr = run("merge", "1").report.results[0];
  assert.equal(pr.outcome, "merged");
  assert.equal(pr.url, url);
});

test("a lookup that fails again is retried on the next attempt", (t) => {
  const lookup = ["pr", "view", "1", "--json", "url"];
  const run = fixture(t, [
    { args: lookup, exitCode: 1, stderr: "Network unavailable" },
    { args: merge("1"), exitCode: 1, stderr: "connection reset" },
    { args: lookup, exitCode: 1, stderr: "Network unavailable" },
    { args: merge("1"), exitCode: 1, stderr: "Pull request #1 was already merged" },
    { args: lookup, json: { url } },
    { args: view(), json: merged },
  ], retries);
  const pr = run("merge", "1").report.results[0];
  assert.equal(pr.outcome, "merged");
  assert.equal(pr.attempts.length, 2);
});

test("head matching alone retains auto", (t) => {
  const run = fixture(t, [
    pre(),
    { args: merge(url, ["--auto", "--match-head-commit", sha]) },
    { args: view(), json: merged },
  ]);
  assert.equal(run("merge", url, "--match-head-commit", sha).status, 0);
});

test("no-auto alone supports a single target", (t) => {
  const run = fixture(t, [pre(), { args: merge(url, []) }, { args: view(), json: merged }]);
  assert.equal(run("merge", url, "--no-auto").status, 0);
});

test("multiple PRs preserve order and continue after an individual merge failure", (t) => {
  const run = fixture(t, [
    pre(url.replace(/1$/, "2")),
    { args: merge(url.replace(/1$/, "2")), exitCode: 1, stderr: "Permission denied", stdout: "attempt output" },
    { args: view(url.replace(/1$/, "2")), json: { ...open, html_url: url.replace(/1$/, "2") } },
    pre(url), { args: merge(url) }, { args: view(url), json: merged },
  ]);
  const result = run("merge", url.replace(/1$/, "2"), url);
  assert.equal(result.status, 1);
  assert.deepEqual(result.report.results.map((pr) => pr.target), [url.replace(/1$/, "2"), url]);
  assert.deepEqual(result.report.results.map((pr) => pr.outcome), ["unverified", "merged"]);
  assert.equal(result.report.results[0].merge.stderr, "Permission denied");
  assert.equal(result.report.results[0].merge.stdout, "attempt output");
});

test("a failed command retains a separately verified merged outcome", (t) => {
  const run = fixture(t, [pre(), { args: merge(), exitCode: 1, stderr: "CLI error" }, { args: view(), json: merged }]);
  const result = run("merge", url);
  assert.equal(result.status, 0);
  assert.equal(result.report.results[0].outcome, "merged");
  assert.equal(result.report.results[0].merge.exitCode, 1);
  assert.equal(result.report.results[0].verification.error, null);
});

test("explicit queue confirmation takes precedence over auto-merge pending", (t) => {
  const run = fixture(t, [
    pre(),
    { args: merge(), stderr: "! Pull request owner/repo#1 is already queued to merge\n" },
    { args: view(), json: { ...open, auto_merge: { enabled_at: "today" } } },
  ]);
  const result = run("merge", url);
  assert.equal(result.status, 0);
  assert.equal(result.report.results[0].outcome, "queued");
});

for (const [name, output] of [
  ["future queue eligibility", "✓ Pull request owner/repo#1 will be added to the merge queue for main when ready\n"],
  ["unknown queue wording", "queue request accepted"],
  ["confirmation for another PR", "! Pull request owner/repo#2 is already queued to merge\n"],
  ["confirmation for another repo", "! Pull request other/repo#1 is already queued to merge\n"],
  ["suppressed output", ""],
]) {
  test(`${name} does not establish queue registration`, (t) => {
    const run = fixture(t, [pre(), { args: merge(), stderr: output }, { args: view(), json: open }]);
    const result = run("merge", url);
    assert.equal(result.status, 1);
    assert.equal(result.report.results[0].outcome, "unverified");
  });
}

test("auto-merge request confirms pending despite future queue wording", (t) => {
  const run = fixture(t, [
    pre(),
    { args: merge(), stdout: "will be added to the merge queue when ready" },
    { args: view(), json: { ...open, auto_merge: { enabled_at: "today" } } },
  ]);
  const result = run("merge", url);
  assert.equal(result.status, 0);
  assert.equal(result.report.results[0].outcome, "auto_merge_pending");
});

for (const [name, response] of [
  ["missing merge SHA", { json: { ...merged, merge_commit_sha: null } }],
  ["empty merge SHA", { json: { ...merged, merge_commit_sha: "" } }],
  ["unreadable state", { json: { html_url: url } }],
  ["missing URL", { json: { ...merged, html_url: null } }],
  ["closed PR", { json: { ...open, state: "closed" } }],
  ["verification command failure", { exitCode: 1, stderr: "Network unavailable" }],
  ["malformed JSON", { stdout: "not JSON" }],
  ["non-object JSON", { json: null }],
]) {
  test(`${name} is unverified and preserves verification evidence`, (t) => {
    const run = fixture(t, [pre(), { args: merge() }, { args: view(), ...response }]);
    const result = run("merge", url);
    assert.equal(result.status, 1);
    assert.equal(result.report.results[0].outcome, "unverified");
    assert.ok(result.report.results[0].verification.error);
    if (response.stderr) assert.equal(result.report.results[0].verification.stderr, response.stderr);
  });
}

test("merged result takes precedence over historical queue output", (t) => {
  const run = fixture(t, [
    pre(),
    { args: merge(), stderr: "! Pull request owner/repo#1 is already queued to merge\n" },
    { args: view(), json: merged },
  ]);
  assert.equal(run("merge", url).report.results[0].outcome, "merged");
});

test("verification failure does not stop remaining targets", (t) => {
  const run = fixture(t, [
    pre(url.replace(/1$/, "2")),
    { args: merge(url.replace(/1$/, "2")) }, { args: view(url.replace(/1$/, "2")), exitCode: 1, stderr: "Lookup failed" },
    pre(url), { args: merge(url) }, { args: view(url), json: merged },
  ]);
  const result = run("merge", url.replace(/1$/, "2"), url);
  assert.equal(result.status, 1);
  assert.deepEqual(result.report.results.map((pr) => pr.outcome), ["unverified", "merged"]);
});

test("missing gh executable reports both execution and verification errors", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "merge-pr-no-gh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [helper, "merge", url], {
    encoding: "utf8", env: { ...process.env, MERGE_PR_MAX_ATTEMPTS: "1", PATH: dir },
  });
  const pr = JSON.parse(result.stdout).results[0];
  assert.equal(result.status, 1);
  assert.equal(pr.outcome, "unverified");
  assert.equal(pr.merge.exitCode, null);
  assert.match(pr.merge.error, /ENOENT/);
  assert.match(pr.verification.error, /ENOENT/);
});

const retries = {};
const url2 = url.replace(/1$/, "2");
const open2 = { ...open, html_url: url2 };
const merged2 = { ...merged, html_url: url2 };

test("a rejected auto-merge request for a clean PR falls back to an immediate merge", (t) => {
  const run = fixture(t, [
    pre(),
    { args: merge(), exitCode: 1, stderr: "GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)" },
    { args: view(), json: open },
    { args: merge(url, []) }, { args: view(), json: merged },
  ], retries);
  const result = run("merge", url);
  assert.equal(result.status, 0);
  const pr = result.report.results[0];
  assert.equal(pr.outcome, "merged");
  assert.deepEqual(pr.attempts.map((a) => [a.auto, a.outcome]), [[true, "unverified"], [false, "merged"]]);
});

test("a later PR retries the same mode after an earlier merge modifies the base", (t) => {
  const run = fixture(t, [
    pre(url), { args: merge(url) }, { args: view(url), json: merged },
    pre(url2), { args: merge(url2), exitCode: 1, stderr: "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)" },
    { args: view(url2), json: open2 },
    { args: merge(url2) }, { args: view(url2), json: merged2 },
  ], retries);
  const result = run("merge", url, url2);
  assert.equal(result.status, 0);
  assert.deepEqual(result.report.results.map((pr) => pr.outcome), ["merged", "merged"]);
  assert.equal(result.report.results[1].attempts.length, 2);
});

test("other failures alternate modes and stop after five attempts", (t) => {
  const steps = [pre()];
  for (const extra of [["--auto"], [], ["--auto"], [], ["--auto"]]) {
    steps.push({ args: merge(url, extra), exitCode: 1, stderr: "Pull request is not mergeable" }, { args: view(), json: open });
  }
  const result = fixture(t, steps, retries)("merge", url);
  assert.equal(result.status, 1);
  assert.equal(result.report.results[0].outcome, "unverified");
  assert.equal(result.report.results[0].attempts.length, 5);
});

test("a closed PR is not retried", (t) => {
  const run = fixture(t, [
    pre(),
    { args: merge(), exitCode: 1, stderr: "Pull request is closed" },
    { args: view(), json: { ...open, state: "closed" } },
  ], retries);
  assert.equal(run("merge", url).report.results[0].attempts.length, 1);
});

for (const args of [["--no-auto"], ["--match-head-commit", sha]]) {
  test(`handoff option ${args[0]} makes exactly one attempt`, (t) => {
    const extra = args[0] === "--no-auto" ? [] : ["--auto", ...args];
    const run = fixture(t, [
      pre(),
      { args: merge(url, extra), exitCode: 1, stderr: "Base branch was modified" },
      { args: view(), json: open },
    ], retries);
    const result = run("merge", url, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.report.results[0].attempts.length, 1);
  });
}

// Stacked PRs: GitHub merges them only through the asynchronous merge API.
const stackEnv = { MERGE_PR_POLL_MS: "0" };
const stacked = (position, number = 7) => ({ stack: { id: 1, number, size: 2, position, base: { ref: "main", sha } } });
const asyncPath = (n = 1) => `repos/owner/repo/pulls/${n}/merge-async`;
const putAsync = (n = 1, extra = []) => ["api", "--hostname", "github.com", "--method", "PUT", asyncPath(n), "-f", "merge_method=squash", "-f", "merge_action=default", ...extra];
const pollAsync = (n = 1, uuid = "u1") => ["api", "--hostname", "github.com", `${asyncPath(n)}/${uuid}`];
const pending = (uuid = "u1", details = {}) => ({ status: "pending", details: { message: "Merge request enqueued.", uuid, ...details } });
const stackRead = (members, number = 7) => ({ args: ["api", "--hostname", "github.com", `repos/owner/repo/stacks/${number}`], json: { number, pull_requests: members } });
const member = (number, state = "open", mergedAt = null) => ({ number, state, draft: false, merged_at: mergedAt, head: { ref: `b${number}`, sha } });

test("a stacked PR merges through the asynchronous merge API and polls the result", (t) => {
  const run = fixture(t, [
    pre(url, { ...open, ...stacked(1) }),
    { args: putAsync(), json: pending() },
    { args: pollAsync(), json: pending() },
    { args: pollAsync(), json: { status: "merged", details: { message: "Pull request was merged.", sha } } },
    { args: view(), json: { ...merged, ...stacked(1) } },
  ], { ...retries, ...stackEnv });
  const result = run("merge", url);
  assert.equal(result.status, 0);
  const pr = result.report.results[0];
  assert.equal(pr.outcome, "merged");
  assert.equal(pr.mergeCommitSha, sha);
  assert.deepEqual(pr.stack, { number: 7, position: 1, size: 2 });
  assert.equal(pr.merge.status, "merged");
  assert.deepEqual(pr.attempts.map((a) => [a.api, a.auto, a.outcome]), [["merge-async", false, "merged"]]);
});

test("a stacked handoff passes the head SHA and makes exactly one attempt", (t) => {
  const failed = { status: "failed", details: { message: "Merge conflict: the pull request could not be merged." } };
  const run = fixture(t, [
    pre(url, { ...open, ...stacked(1) }),
    { args: putAsync(1, ["-f", `sha=${sha}`]), json: pending() },
    { args: pollAsync(), json: failed },
    { args: view(), json: { ...open, ...stacked(1) } },
  ], { ...retries, ...stackEnv });
  const result = run("merge", url, "--no-auto", "--match-head-commit", sha);
  assert.equal(result.status, 1);
  const pr = result.report.results[0];
  assert.equal(pr.outcome, "unverified");
  assert.equal(pr.attempts.length, 1);
  assert.match(pr.attempts[0].output, /Merge conflict/);
});

test("an enqueued stack merge is reported as queued", (t) => {
  const run = fixture(t, [
    pre(url, { ...open, ...stacked(1) }),
    { args: putAsync(), json: { status: "enqueued", details: { message: "Pull request was added to the merge queue." } } },
    { args: view(), json: { ...open, ...stacked(1) } },
  ], stackEnv);
  assert.equal(run("merge", url).report.results[0].outcome, "queued");
});

test("an existing stack merge request (409) is polled instead of failing", (t) => {
  const run = fixture(t, [
    pre(url, { ...open, ...stacked(1) }),
    { args: putAsync(), exitCode: 1, json: pending("u9", { merge_method: "squash", expected_head_sha: sha }), stderr: "gh: Conflict (HTTP 409)" },
    { args: pollAsync(1, "u9"), json: { status: "merged", details: { sha } } },
    { args: view(), json: { ...merged, ...stacked(1) } },
  ], stackEnv);
  assert.equal(run("merge", url).report.results[0].outcome, "merged");
});

for (const [name, details, args] of [
  ["a different merge method", { merge_method: "merge", expected_head_sha: sha }, []],
  ["a missing merge method", { expected_head_sha: sha }, []],
  ["a different head SHA", { merge_method: "squash", expected_head_sha: "b".repeat(40) }, ["--match-head-commit", sha]],
  ["a missing head SHA", { merge_method: "squash" }, ["--match-head-commit", sha]],
]) {
  test(`an existing stack merge request (409) with ${name} is not adopted`, (t) => {
    const extra = args.length ? ["-f", `sha=${sha}`] : [];
    const run = fixture(t, [
      pre(url, { ...open, ...stacked(1) }),
      { args: putAsync(1, extra), exitCode: 1, json: pending("u9", details), stderr: "gh: Conflict (HTTP 409)" },
      { args: view(), json: { ...open, ...stacked(1) } },
    ], { ...retries, ...stackEnv });
    const pr = run("merge", url, ...args).report.results[0];
    assert.equal(pr.outcome, "unverified");
    assert.equal(pr.attempts.length, 1);
    assert.equal(pr.merge.blocked, true);
    assert.match(pr.merge.error, /does not match/);
  });
}

test("a mismatched existing request stays unverified when the PR merges before the REST read", (t) => {
  const run = fixture(t, [
    pre(url, { ...open, ...stacked(1) }),
    { args: putAsync(1, ["-f", `sha=${sha}`]), exitCode: 1, json: pending("u9", { merge_method: "squash", expected_head_sha: "b".repeat(40) }), stderr: "gh: Conflict (HTTP 409)" },
    { args: view(), json: { ...merged, ...stacked(1) } },
  ], stackEnv);
  const result = run("merge", url, "--no-auto", "--match-head-commit", sha);
  assert.equal(result.status, 1);
  const pr = result.report.results[0];
  assert.equal(pr.outcome, "unverified");
  assert.equal(pr.state, "MERGED");
  assert.match(pr.verification.error, /does not match/);
});

test("a blocked upper layer stays unverified when the PR merges before the REST read", (t) => {
  const run = fixture(t, [
    pre(url2, { ...open, ...stacked(2) }),
    stackRead([member(1), member(2)]),
    { args: view(url2), json: { ...merged2, ...stacked(2) } },
  ], stackEnv);
  const pr = run("merge", url2).report.results[0];
  assert.equal(pr.outcome, "unverified");
  assert.match(pr.verification.error, /lower stack layers/);
});

test("a new stack merge request with a different head SHA is not adopted", (t) => {
  const run = fixture(t, [
    pre(url, { ...open, ...stacked(1) }),
    { args: putAsync(1, ["-f", `sha=${sha}`]), json: pending("u1", { merge_method: "squash", expected_head_sha: "b".repeat(40) }) },
    { args: view(), json: { ...open, ...stacked(1) } },
  ], stackEnv);
  assert.match(run("merge", url, "--match-head-commit", sha).report.results[0].merge.error, /expected_head_sha/);
});

test("an upper layer is not merged when an open lower layer is not a target", (t) => {
  const run = fixture(t, [
    pre(url2, { ...open, ...stacked(2) }),
    stackRead([member(1), member(2)]),
    { args: view(url2), json: { ...open2, ...stacked(2) } },
  ], { ...retries, ...stackEnv });
  const result = run("merge", url2);
  assert.equal(result.status, 1);
  const pr = result.report.results[0];
  assert.equal(pr.outcome, "unverified");
  assert.equal(pr.attempts.length, 1);
  assert.equal(pr.merge.blocked, true);
  assert.match(pr.merge.error, /#1/);
});

const handoff2 = (...layers) => ["merge", url2, "--no-auto", "--match-head-commit", sha, ...layers.flatMap((layer) => ["--lower-layer", layer])];

test("a stacked handoff merges its verified lower layers in one request", (t) => {
  const run = fixture(t, [
    pre(url2, { ...open, ...stacked(2) }),
    stackRead([member(1), member(2)]),
    { args: putAsync(2, ["-f", `sha=${sha}`]), json: { status: "merged", details: { sha } } },
    { args: view(url2), json: { ...merged2, ...stacked(2) } },
  ], stackEnv);
  const result = run(...handoff2(`${url}@${sha}`));
  assert.equal(result.status, 0);
  assert.equal(result.report.results[0].outcome, "merged");
});

test("a lower layer that merged in the meantime does not block the handoff", (t) => {
  const run = fixture(t, [
    pre(url2, { ...open, ...stacked(2) }),
    stackRead([member(1, "closed", "2026-10-11T00:00:00Z"), member(2)]),
    { args: putAsync(2, ["-f", `sha=${sha}`]), json: { status: "merged", details: { sha } } },
    { args: view(url2), json: { ...merged2, ...stacked(2) } },
  ], stackEnv);
  assert.equal(run(...handoff2(`${url}@${"b".repeat(40)}`)).status, 0);
});

const url3 = url.replace(/1$/, "3");
for (const [name, layers, members, error] of [
  ["has another head", [`${url}@${"b".repeat(40)}`], [member(1), member(2)], /not the expected commit: #1/],
  ["is not listed", [`${url}@${sha}`], [member(1), member(3), member(2)], /not targets: #3/],
  ["is above the target", [`${url3}@${sha}`], [member(1), member(2), member(3)], /Not a lower layer/],
]) {
  test(`a stacked handoff sends no request when a lower layer ${name}`, (t) => {
    const run = fixture(t, [
      pre(url2, { ...open, ...stacked(2) }),
      stackRead(members),
      { args: view(url2), json: { ...open2, ...stacked(2) } },
    ], stackEnv);
    const pr = run(...handoff2(...layers)).report.results[0];
    assert.equal(pr.outcome, "unverified");
    assert.equal(pr.merge.blocked, true);
    assert.match(pr.merge.error, error);
  });
}

test("lower layers are refused when the target is not in a stack", (t) => {
  const run = fixture(t, [pre(url2), { args: view(url2), json: open2 }], stackEnv);
  const pr = run(...handoff2(`${url}@${sha}`)).report.results[0];
  assert.equal(pr.merge.blocked, true);
  assert.match(pr.merge.error, /needs a PR in a stack/);
});

test("an upper layer merges after its lower layer when both are targets", (t) => {
  const run = fixture(t, [
    pre(url, { ...open, ...stacked(1) }),
    { args: putAsync(1), json: { status: "merged", details: { sha } } },
    { args: view(url), json: { ...merged, ...stacked(1) } },
    pre(url2, { ...open, ...stacked(2) }),
    stackRead([member(1, "closed", "2026-10-11T00:00:00Z"), member(2)]),
    { args: putAsync(2), json: { status: "merged", details: { sha } } },
    { args: view(url2), json: { ...merged2, ...stacked(2) } },
  ], stackEnv);
  const result = run("merge", url, url2);
  assert.equal(result.status, 0);
  assert.deepEqual(result.report.results.map((pr) => pr.outcome), ["merged", "merged"]);
});

test("a top-first target list merges the whole requested stack in one request", (t) => {
  const run = fixture(t, [
    pre(url2, { ...open, ...stacked(2) }),
    stackRead([member(1), member(2)]),
    { args: putAsync(2), json: { status: "merged", details: { sha } } },
    { args: view(url2), json: { ...merged2, ...stacked(2) } },
    pre(url, { ...merged, ...stacked(1) }),
    { args: putAsync(1), json: { status: "merged", details: { sha } } },
    { args: view(url), json: { ...merged, ...stacked(1) } },
  ], stackEnv);
  assert.deepEqual(run("merge", url2, url).report.results.map((pr) => pr.outcome), ["merged", "merged"]);
});

test("a stack found by the verification read switches the next attempt to the asynchronous API", (t) => {
  const run = fixture(t, [
    { args: view(), exitCode: 1, stderr: "Network unavailable" },
    { args: merge(), exitCode: 1, stderr: "GraphQL: Stacked pull requests must be merged with the merge-async API" },
    { args: view(), json: { ...open, ...stacked(1) } },
    { args: putAsync(), json: { status: "merged", details: { sha } } },
    { args: view(), json: { ...merged, ...stacked(1) } },
  ], { ...retries, ...stackEnv });
  const pr = run("merge", url).report.results[0];
  assert.equal(pr.outcome, "merged");
  assert.deepEqual(pr.attempts.map((a) => a.api), ["gh pr merge", "merge-async"]);
});

for (const [name, response, success] of [
  ["success", { json: { url } }, true],
  ["CLI failure", { exitCode: 1, stderr: "No PR for branch" }, false],
  ["invalid JSON", { stdout: "bad" }, false],
  ["missing URL", { json: {} }, false],
]) {
  test(`resolve-current ${name} performs only the branch lookup`, (t) => {
    const run = fixture(t, [{ args: ["pr", "view", "--json", "url"], ...response }]);
    const result = run("resolve-current");
    assert.equal(result.status, success ? 0 : 1);
    assert.equal(result.report.url, success ? url : null);
    assert.equal(Boolean(result.report.error), !success);
  });
}

for (const args of [
  [], ["unknown"], ["merge"], ["resolve-current", "1"],
  ["merge", "1", "--subject", "subject"], ["merge", "1", "-t", ""],
  ["merge", "1", "--admin"], ["merge", "1", "--delete-branch"],
  ["merge", "1", "--repo"], ["merge", "1", "--repo", "bad"],
  ["merge", "1", "--no-auto", "--no-auto"],
  ["merge", "1", "2", "--no-auto"], ["merge", "1", "2", "--match-head-commit", sha],
  ["merge", "1", "--match-head-commit", "bad"],
  ["merge", url, "--lower-layer", `${url}@${sha}`],
  ["merge", url, "--match-head-commit", sha, "--lower-layer"], ["merge", url, "--match-head-commit", sha, "--lower-layer", url],
  ["merge", url, "--match-head-commit", sha, "--lower-layer", `${url}@${sha}`, "--lower-layer", `${url}@${sha}`],
  ["merge", "--"], ["merge", "0"], ["merge", "branch"],
  ["merge", "https://github.com/owner/repo/pull/1?bad=1"],
]) {
  test(`invalid arguments invoke no gh: ${JSON.stringify(args)}`, (t) => {
    const result = fixture(t, [])(...args);
    assert.equal(result.status, 1);
    assert.ok(result.report.error);
  });
}

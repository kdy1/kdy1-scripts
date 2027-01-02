import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { repoFromRemoteConfig, repoFromUrl } from "./bot-account.mjs";

const helper = fileURLToPath(new URL("./bot-account.mjs", import.meta.url));
const BOT = { login: "app[bot]", email: "7+app[bot]@users.noreply.github.com" };

// A fake gh-bot-auth. Activation writes a marker file, so that status and
// deactivate can see it. FAKE_FAIL_ACTIVATE makes activate fail like
// gh-bot-auth does when the app has no installation for the owner.
const fake = `#!${process.execPath}
const fs = require("node:fs");
const dir = process.env.FAKE_DIR;
const [command, ...args] = process.argv.slice(2);
fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify([command, ...args]) + "\\n");
const marker = dir + "/active";
const installations = JSON.parse(process.env.FAKE_INSTALLATIONS || '["owner"]');
const print = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
if (command === "activate") {
  if (process.env.FAKE_FAIL_ACTIVATE) { process.stderr.write("gh-bot-auth: The GitHub App is not installed for other\\n"); process.exit(1); }
  if (process.env.FAKE_NO_SHIMS) { print({ active: false, reason: "the gh and git shims are not first in PATH" }); process.exit(0); }
  const i = args.indexOf("--repo");
  fs.writeFileSync(marker, i >= 0 ? args[i + 1] : "");
  print({ active: true, humanRepo: !!process.env.FAKE_HUMAN_REPO, threadKey: "t3-x", login: ${JSON.stringify(BOT.login)}, email: ${JSON.stringify(BOT.email)}, repo: i >= 0 ? args[i + 1] : null });
} else if (command === "deactivate") {
  fs.rmSync(marker, { force: true });
  print({ active: false, threadKey: "t3-x" });
} else if (command === "status") {
  print({ configured: true, humanRepo: !!process.env.FAKE_HUMAN_REPO, active: fs.existsSync(marker), login: ${JSON.stringify(BOT.login)}, installations });
} else if (command === "whoami") {
  process.stdout.write("human\\n");
} else if (command === "identity") {
  print({ name: ${JSON.stringify(BOT.login)}, email: ${JSON.stringify(BOT.email)}, login: ${JSON.stringify(BOT.login)} });
} else { process.exit(9); }
`;

function fixture(t, { withTool = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bot-account-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(dir, "calls.jsonl"), "");
  if (withTool) writeFileSync(join(bin, "gh-bot-auth"), fake, { mode: 0o755 });
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_DIR: dir, GH_BOT_AUTH: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const name of ["CODEX_THREAD_ID", "T3CODE_THREAD_ID", "OPENCODE_SESSION_ID", "GIT_CONFIG_COUNT", "GH_REPO"]) delete env[name];
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  const call = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [helper, ...args], { cwd: repo, encoding: "utf8", env: { ...env, ...extra } });
    return { status: r.status, stderr: r.stderr, json: r.stdout.trim().startsWith("{") ? JSON.parse(r.stdout) : null };
  };
  return { dir, repo, env, git, call };
}

const commit = (git, message, who) => git("-c", `user.name=${who.name}`, "-c", `user.email=${who.email}`, "commit", "-q", "--allow-empty", "-m", message);
const bot = { name: BOT.login, email: BOT.email };
const human = { name: "Human", email: "human@example.com" };

test("repoFromUrl reads github.com remotes only", () => {
  assert.equal(repoFromUrl("https://github.com/o/r.git"), "o/r");
  assert.equal(repoFromUrl("git@github.com:o/r.git"), "o/r");
  assert.equal(repoFromUrl("ssh://git@github.com/o/r"), "o/r");
  assert.equal(repoFromUrl("https://x-access-token:t@github.com/o/r/"), "o/r");
  assert.equal(repoFromUrl("https://gitlab.com/o/r.git"), null);
});

test("repoFromRemoteConfig prefers the gh default, then upstream, then origin", () => {
  const origin = "remote.origin.url https://github.com/me/fork.git";
  const upstream = "remote.upstream.url git@github.com:org/repo.git";
  assert.equal(repoFromRemoteConfig([origin, upstream].join("\n")), "org/repo");
  assert.equal(repoFromRemoteConfig([origin, upstream, "remote.origin.gh-resolved base"].join("\n")), "me/fork");
  assert.equal(repoFromRemoteConfig([origin, "remote.origin.gh-resolved other/name"].join("\n")), "other/name");
  assert.equal(repoFromRemoteConfig("remote.a.url https://gitlab.com/x/y\nremote.b.url https://github.com/b/c"), "b/c");
  assert.equal(repoFromRemoteConfig(""), null);
});

test("activate uses the repository of the working directory", (t) => {
  const { git, call } = fixture(t);
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  const r = call(["activate"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json, { active: true, threadKey: "t3-x", login: BOT.login, email: BOT.email, humanLogin: "human", repo: "owner/repo", humanRepo: false, installations: ["owner"] });
});

test("a human repository needs no installation and keeps the human commits", (t) => {
  const { git, call } = fixture(t);
  const env = { FAKE_HUMAN_REPO: "1" };
  const r = call(["activate", "--repo", "elsewhere/repo"], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.active, true);
  assert.equal(r.json.humanRepo, true);
  commit(git, "base", human);
  git("tag", "base");
  commit(git, "one", human);
  const check = call(["check-commits", "base..HEAD"], env);
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(check.json, { ok: true, humanRepo: true, range: "base..HEAD", notBot: [] });
  const reauthor = call(["reauthor", "base"], env);
  assert.equal(reauthor.status, 2);
  assert.match(reauthor.stderr, /keeps the human account/);
});

test("activate reports a missing tool without failing", (t) => {
  const { call } = fixture(t, { withTool: false });
  const r = call(["activate", "--repo", "owner/repo"], { PATH: "/nonexistent" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json, { active: false, reason: "not installed" });
});

test("activate passes on an inactive result from gh-bot-auth", (t) => {
  const { call } = fixture(t);
  const r = call(["activate", "--repo", "owner/repo"], { FAKE_NO_SHIMS: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.active, false);
  assert.equal(r.json.reason, "the gh and git shims are not first in PATH");
});

test("a failed activation removes an earlier registration", (t) => {
  const { dir, call } = fixture(t);
  call(["activate", "--repo", "owner/repo"]);
  assert.equal(existsSync(join(dir, "active")), true);
  const r = call(["activate", "--repo", "other/repo"], { FAKE_FAIL_ACTIVATE: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json, { active: false, reason: "The GitHub App is not installed for other", repo: "other/repo" });
  assert.equal(existsSync(join(dir, "active")), false);
});

test("activate undoes the registration when the app is not installed for the owner", (t) => {
  const { dir, call } = fixture(t);
  const r = call(["activate", "--repo", "elsewhere/repo"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.active, false);
  assert.equal(r.json.reason, "the GitHub App is not installed for elsewhere");
  assert.equal(existsSync(join(dir, "active")), false);
});

test("activate rejects a malformed repository", (t) => {
  const { call } = fixture(t);
  const r = call(["activate", "--repo", "nope"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /OWNER\/REPO/);
});

test("status and deactivate pass through", (t) => {
  const { call } = fixture(t);
  call(["activate", "--repo", "owner/repo"]);
  assert.equal(call(["status"]).json.active, true);
  assert.equal(call(["deactivate"]).json.active, false);
  assert.equal(call(["status"]).json.active, false);
});

test("check-commits accepts a range that the bot made", (t) => {
  const { git, call } = fixture(t);
  commit(git, "base", human);
  git("tag", "base");
  commit(git, "one", bot);
  commit(git, "two", bot);
  const r = call(["check-commits", "base..HEAD"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json, { ok: true, range: "base..HEAD", bot: `${BOT.login} <${BOT.email}>`, commits: 2, notBot: [] });
});

test("check-commits lists commits with another author or committer", (t) => {
  const { git, call } = fixture(t);
  commit(git, "base", human);
  git("tag", "base");
  commit(git, "by human", human);
  commit(git, "by bot", bot);
  git("-c", `user.name=${bot.name}`, "-c", `user.email=${bot.email}`, "commit", "-q", "--allow-empty", "-m", "authored by human", "--author", "Human <human@example.com>");
  const r = call(["check-commits", "base..HEAD"]);
  assert.equal(r.status, 1);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.commits, 3);
  assert.deepEqual(r.json.notBot.map((c) => c.subject), ["authored by human", "by human"]);
});

test("check-commits uses the upstream by default and needs one", (t) => {
  const { git, call } = fixture(t);
  commit(git, "base", human);
  const missing = call(["check-commits"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /no upstream/);
  git("branch", "base");
  git("branch", "--set-upstream-to=base");
  commit(git, "one", bot);
  const r = call(["check-commits"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.range, "@{upstream}..HEAD");
  assert.equal(r.json.commits, 1);
});

// The fake has no git shim, so these tests give the bot identity through the
// environment, as the shim does.
const botEnv = { GIT_AUTHOR_NAME: bot.name, GIT_AUTHOR_EMAIL: bot.email, GIT_COMMITTER_NAME: bot.name, GIT_COMMITTER_EMAIL: bot.email };

test("reauthor makes the bot the author of local commits", (t) => {
  const { git, call } = fixture(t);
  commit(git, "base", human);
  git("branch", "-q", "base");
  commit(git, "one", human);
  commit(git, "two", human);
  call(["activate", "--repo", "owner/repo"]);
  const r = call(["reauthor", "base"], botEnv);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.changed, 2);
  assert.notEqual(r.json.before, r.json.after);
  assert.equal(git("log", "-1", "--format=%s %ae %ce", "HEAD"), `two ${bot.email} ${bot.email}`);
  assert.equal(git("log", "-1", "--format=%ae", "base"), human.email);
});

test("reauthor refuses an inactive thread, a dirty worktree, and pushed commits", (t) => {
  const { repo, git, call } = fixture(t);
  commit(git, "base", human);
  git("branch", "-q", "base");
  commit(git, "one", human);
  assert.match(call(["reauthor", "base"], botEnv).stderr, /not active/);
  call(["activate", "--repo", "owner/repo"]);
  writeFileSync(join(repo, "file"), "x");
  git("add", "file");
  assert.match(call(["reauthor", "base"], botEnv).stderr, /uncommitted/);
  git("-c", "user.name=Human", "-c", "user.email=human@example.com", "commit", "-q", "-m", "file");
  git("update-ref", "refs/remotes/origin/main", "HEAD~1");
  const r = call(["reauthor", "base"], botEnv);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /1 of the 2 commits .* are on a remote/);
});

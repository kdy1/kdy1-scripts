#!/usr/bin/env node

// bot-account: activate, inspect, and deactivate the gh-bot-auth bot account
// for the current agent thread, and check that commits have the bot as author
// and committer before they are pushed.
//
// All output is one JSON object on stdout. Exit codes: 0 when the command
// worked (also for `active: false`), 1 when `check-commits` found commits that
// the bot did not make, 2 for a usage error or a failed command.

import { spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const help = `Usage:
  bot-account.mjs activate [--repo OWNER/REPO]
  bot-account.mjs status
  bot-account.mjs deactivate
  bot-account.mjs check-commits [<revision range>]
  bot-account.mjs reauthor <base>

activate registers the current agent thread with gh-bot-auth. Without --repo,
the repository is the one in the working directory. check-commits uses
@{upstream}..HEAD when no range is given. reauthor makes the bot the author
and committer of each commit in <base>..HEAD; it works only in an active
thread, on a clean worktree, and on commits that are on no remote. In a
repository that humanRepos of the gh-bot-auth config names, the human account
stays in use: check-commits checks nothing, and reauthor refuses to run.
`;

class UsageError extends Error {}

export function findOnPath(name, env = process.env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const file = join(dir || ".", name);
    try {
      if (statSync(file).isDirectory()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* not here */ }
  }
  return null;
}

// Return OWNER/REPO for a github.com remote URL, else null.
export function repoFromUrl(url) {
  const m = String(url).match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

// Select the repository as gh does: the remote that `gh repo set-default`
// marked, else upstream, github, origin, then the other remotes. The input is
// the output of `git config --get-regexp '^remote\..*\.(url|gh-resolved)$'`.
export function repoFromRemoteConfig(text) {
  const remotes = new Map();
  for (const line of String(text).split("\n")) {
    const m = line.match(/^remote\.(.+)\.(url|gh-resolved) (.+)$/);
    if (!m) continue;
    const entry = remotes.get(m[1]) ?? {};
    entry[m[2]] = m[3];
    remotes.set(m[1], entry);
  }
  for (const entry of remotes.values()) {
    const resolved = entry["gh-resolved"];
    if (!resolved) continue;
    if (resolved === "base") { const repo = repoFromUrl(entry.url); if (repo) return repo; }
    else if (/^[^/\s]+\/[^/\s]+$/.test(resolved)) return resolved;
  }
  for (const name of ["upstream", "github", "origin", ...remotes.keys()]) {
    const repo = remotes.has(name) && repoFromUrl(remotes.get(name).url);
    if (repo) return repo;
  }
  return null;
}

function run(command, args, env, { allowFailure = false } = {}) {
  const r = spawnSync(command, args, { encoding: "utf8", env });
  if (r.error) throw new Error(`${command} ${args.join(" ")}: ${r.error.message}`);
  if (r.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.join(" ")} exited with ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  }
  return r;
}

function json(text, what) {
  try { return JSON.parse(text); } catch { throw new Error(`${what} did not print JSON: ${String(text).trim().slice(0, 200)}`); }
}

// Git reads must not depend on the account, so they run with the normal one.
const gitEnv = (env) => ({ ...env, GH_BOT_AUTH: "0" });

function currentRepo(env) {
  const r = run("git", ["config", "--get-regexp", "^remote\\..*\\.(url|gh-resolved)$"], gitEnv(env), { allowFailure: true });
  return r.status === 0 ? repoFromRemoteConfig(r.stdout) : null;
}

function botAuth(env, args) {
  return run("gh-bot-auth", args, env);
}

export function activate({ repo, env = process.env } = {}) {
  if (!findOnPath("gh-bot-auth", env)) return { active: false, reason: "not installed" };
  if (repo && !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new UsageError("--repo must be OWNER/REPO");
  const target = repo ?? currentRepo(env);
  // A failed activation also removes an earlier registration of the thread,
  // so that the thread is in one known state: the human account.
  const inactive = (fields) => {
    botAuth(env, ["deactivate"]);
    return { active: false, ...fields, repo: target };
  };
  const r = run("gh-bot-auth", ["activate", ...(target ? ["--repo", target] : [])], env, { allowFailure: true });
  if (r.status !== 0) {
    return inactive({ reason: (r.stderr || r.stdout).trim().replace(/^gh-bot-auth: /, "") || `gh-bot-auth activate exited with ${r.status}` });
  }
  const result = json(r.stdout, "gh-bot-auth activate");
  const warnings = r.stderr.split("\n").map((s) => s.replace(/^gh-bot-auth: /, "").trim()).filter(Boolean);
  if (!result.active) return inactive({ ...result, ...(warnings.length ? { warnings } : {}) });

  // An installation token works only for the owner of its installation. When
  // the app is not installed for the target owner, gh-bot-auth falls back to
  // another installation, and writes to the target fail. Undo the activation
  // so that the thread does not stay in that half state.
  const status = json(botAuth(env, ["status", "--json"]).stdout, "gh-bot-auth status");
  const owner = target?.split("/")[0];
  const installations = status.installations ?? [];
  const humanRepo = result.humanRepo === true;
  if (owner && !humanRepo && !installations.some((x) => x.toLowerCase() === owner.toLowerCase())) {
    return inactive({ reason: `the GitHub App is not installed for ${owner}`, login: result.login, installations });
  }
  const humanLogin = botAuth(env, ["whoami", "--human"]).stdout.trim();
  return {
    active: true,
    threadKey: result.threadKey,
    login: result.login,
    email: result.email,
    humanLogin,
    repo: target,
    humanRepo,
    installations,
    ...(warnings.length ? { warnings } : {}),
  };
}

export function status({ env = process.env } = {}) {
  if (!findOnPath("gh-bot-auth", env)) return { installed: false, active: false };
  return { installed: true, ...json(botAuth(env, ["status", "--json"]).stdout, "gh-bot-auth status") };
}

export function deactivate({ env = process.env } = {}) {
  if (!findOnPath("gh-bot-auth", env)) return { active: false, reason: "not installed" };
  return json(botAuth(env, ["deactivate"]).stdout, "gh-bot-auth deactivate");
}

export function checkCommits({ range, env = process.env } = {}) {
  if (!findOnPath("gh-bot-auth", env)) throw new Error("gh-bot-auth is not installed");
  if (!range) {
    const upstream = run("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], gitEnv(env), { allowFailure: true });
    if (upstream.status !== 0) throw new UsageError("The branch has no upstream. Give the range to push, for example origin/main..HEAD");
    range = "@{upstream}..HEAD";
  }
  // The commits of a human repository have the human as author.
  if (status({ env }).humanRepo) return { ok: true, humanRepo: true, range, notBot: [] };
  const identity = json(botAuth(env, ["identity"]).stdout, "gh-bot-auth identity");
  const sep = "\x1f";
  const log = run("git", ["log", "--no-show-signature", `--format=%H${sep}%an${sep}%ae${sep}%cn${sep}%ce${sep}%s`, range, "--"], gitEnv(env));
  const commits = log.stdout.split("\n").filter(Boolean).map((line) => {
    const [sha, authorName, authorEmail, committerName, committerEmail, subject] = line.split(sep);
    return { sha, subject, author: `${authorName} <${authorEmail}>`, committer: `${committerName} <${committerEmail}>`, authorEmail, committerEmail };
  });
  const bot = identity.email.toLowerCase();
  const notBot = commits
    .filter((c) => c.authorEmail.toLowerCase() !== bot || c.committerEmail.toLowerCase() !== bot)
    .map(({ sha, subject, author, committer }) => ({ sha, subject, author, committer }));
  return { ok: notBot.length === 0, range, bot: `${identity.name} <${identity.email}>`, commits: commits.length, notBot };
}

const lines = (text) => text.split("\n").filter(Boolean);

export function reauthor({ base, env = process.env } = {}) {
  if (!base) throw new UsageError("Give the base of the commits to change, for example origin/main");
  const current = status({ env });
  if (!current.active) throw new Error("The bot account is not active in this thread. Run activate first");
  if (current.humanRepo) throw new Error("gh-bot-auth keeps the human account for this repository. Do not re-author its commits");
  const read = (args) => run("git", args, gitEnv(env)).stdout;
  if (read(["status", "--porcelain", "--untracked-files=no"]).trim()) throw new Error("The worktree has uncommitted changes");
  const range = `${base}..HEAD`;
  const all = lines(read(["rev-list", range]));
  if (!all.length) return { changed: 0, ...checkCommits({ range, env }) };
  const pushed = all.length - lines(read(["rev-list", range, "--not", "--remotes"])).length;
  if (pushed) throw new Error(`${pushed} of the ${all.length} commits in ${range} are on a remote. Do not rewrite pushed commits`);
  if (lines(read(["rev-list", "--merges", range])).length) throw new Error(`${range} contains merge commits`);
  const before = read(["rev-parse", "HEAD"]).trim();
  // Run with the thread's environment, so that the git shim gives the bot
  // identity to each amended commit.
  const rebase = run("git", ["rebase", "--quiet", "--exec", "git commit --quiet --amend --no-edit --reset-author --allow-empty", base], env, { allowFailure: true });
  if (rebase.status !== 0) {
    run("git", ["rebase", "--abort"], gitEnv(env), { allowFailure: true });
    throw new Error(`git rebase failed and was aborted: ${(rebase.stderr || rebase.stdout).trim()}`);
  }
  return { changed: all.length, before, after: read(["rev-parse", "HEAD"]).trim(), ...checkCommits({ range, env }) };
}

export function main(argv, { env = process.env, out = (s) => process.stdout.write(s) } = {}) {
  const [command, ...args] = argv;
  const option = (name) => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    if (!args[i + 1] || args[i + 1].startsWith("-")) throw new UsageError(`${name} needs a value`);
    return args[i + 1];
  };
  const print = (value) => out(`${JSON.stringify(value, null, 2)}\n`);
  switch (command) {
    case "activate": print(activate({ repo: option("--repo"), env })); return 0;
    case "status": print(status({ env })); return 0;
    case "deactivate": print(deactivate({ env })); return 0;
    case "check-commits": {
      const result = checkCommits({ range: args.find((a) => !a.startsWith("-")), env });
      print(result);
      return result.ok ? 0 : 1;
    }
    case "reauthor": {
      const result = reauthor({ base: args.find((a) => !a.startsWith("-")), env });
      print(result);
      return result.ok ? 0 : 1;
    }
    case undefined: case "-h": case "--help":
      out(help);
      return command ? 0 : 2;
    default:
      throw new UsageError(`Unknown command: ${command}\n${help}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`bot-account: ${error.message}\n`);
    process.exitCode = 2;
  }
}

#!/usr/bin/env node
// Read-only surveys for Maintain Repository. Each command prints one JSON object.
//
// Usage:
//   node survey.mjs main-status [--repo OWNER/REPO] [--wait SECONDS]
//   node survey.mjs ci-history [--repo OWNER/REPO] [--days 14] [--sample 10]
//   node survey.mjs renovate [--repo OWNER/REPO] [--author app/renovate]
//   node survey.mjs versions [--root DIR] [--exclude GLOB]...
//
// main-status: the state of CI on the default branch. --wait polls until no run
//   is pending, at most this long.
// ci-history: CI times and flaky jobs. --sample is the number of successful runs
//   to time for each workflow and event.
// renovate: open pull requests and issues of Renovate. --author is the login of
//   a self-hosted Renovate.
// versions: dependencies that tracked manifests declare with several versions.
//   --exclude ignores manifest paths, for example '*/fixtures/*'.

import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 256 * 1024 * 1024;

const BRANCH_EVENTS = ['push', 'schedule', 'workflow_run', 'dynamic'];
// Runs of these events build the same commit each time. A pull_request run builds a merge with a
// base that moves, so only the attempts of one pull_request run are comparable.
const SAME_COMMIT_EVENTS = ['push', 'schedule'];
const HISTORY_EVENTS = ['push', 'schedule', 'pull_request', 'merge_group'];
const FAILED = ['failure', 'timed_out', 'startup_failure'];
const CHECK_FAILED = ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR'];
const CHECK_PENDING = ['PENDING', 'QUEUED', 'EXPECTED'];
const RENOVATE = 'app/renovate';
const LOCAL_RANGE = /^(workspace|file|link|portal|catalog):/;
const MAX_LISTED_RUNS = 1000; // GitHub returns no more than this for a filtered run search.
const MAX_REQUESTS = 10; // GitHub limits concurrent requests.

// --- GitHub ------------------------------------------------------------------------------------

let activeRequests = 0;
const queuedRequests = [];

export async function gh(...args) {
  if (activeRequests >= MAX_REQUESTS) await new Promise((start) => queuedRequests.push(start));
  else activeRequests += 1;
  try {
    const { stdout } = await execFileAsync('gh', args, { maxBuffer: MAX_BUFFER });
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (error) {
    throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${(error.stderr || error.message).trim()}`);
  } finally {
    // A queued request takes over the slot of this one.
    const next = queuedRequests.shift();
    if (next) next();
    else activeRequests -= 1;
  }
}

/** Read one object, or, with key, every item of a paginated list (at most limit). */
async function api(path, key, limit = Infinity) {
  if (!key) return gh('api', path);
  const read = (page) => gh('api', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
  const first = await read(1);
  const pageCount = Math.ceil(Math.min(first.total_count, limit) / 100);
  const others = await Promise.all(
    Array.from({ length: Math.max(0, pageCount - 1) }, (_, index) => read(index + 2)));
  return [first, ...others].flatMap((page) => page[key]).slice(0, limit);
}

// --- Numbers -----------------------------------------------------------------------------------

const seconds = (start, end) =>
  start && end ? Math.max(0, (Date.parse(end) - Date.parse(start)) / 1000) : null;

const round = (value) => Math.round(value * 10) / 10;

function median(values) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const half = sorted.length >> 1;
  return round(sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2);
}

/** Return the value of key in map, and add create() first when it is missing. */
function getOrAdd(map, key, create) {
  if (!map.has(key)) map.set(key, create());
  return map.get(key);
}

// --- main-status -------------------------------------------------------------------------------

/** Describe the newest decisive run, and the start of its red streak. runs: newest first. */
export function summarizeStreak(runs) {
  const isRed = (run) => FAILED.includes(run.conclusion);
  const decisive = runs.filter((run) => run.conclusion === 'success' || isRed(run));
  if (!decisive.length) return null;
  const [latest] = decisive;
  const entry = {
    conclusion: latest.conclusion, url: latest.html_url, runId: latest.id, sha: latest.head_sha,
    createdAt: latest.created_at, red: isRed(latest),
  };
  if (!entry.red) return entry;
  const green = decisive.findIndex((run) => !isRed(run));
  const streak = green < 0 ? decisive : decisive.slice(0, green);
  return {
    ...entry, redRuns: streak.length, firstRedSha: streak.at(-1).head_sha,
    lastGreenSha: decisive[green]?.head_sha ?? null,
  };
}

/** Return the checks on sha that GitHub Actions does not own. */
async function externalChecks(repo, sha) {
  const [runs, statuses] = await Promise.all([
    api(`repos/${repo}/commits/${sha}/check-runs?filter=latest`, 'check_runs'),
    api(`repos/${repo}/commits/${sha}/status`, 'statuses'),
  ]);
  return [
    ...runs.filter((run) => run.app.slug !== 'github-actions').map((run) => ({
      name: run.name, app: run.app.slug, url: run.html_url,
      state: (run.conclusion ?? 'pending').toUpperCase(),
    })),
    ...statuses.map((status) => ({
      name: status.context, app: null, url: status.target_url, state: status.state.toUpperCase(),
    })),
  ];
}

export function summarizeMain(histories, external) {
  const workflows = [];
  const running = [];
  for (const { workflow, runs } of histories) {
    for (const event of BRANCH_EVENTS) {
      // A fork can have a branch with the same name.
      const matching = runs.filter((run) => run.event === event
        && run.head_repository?.full_name === run.repository.full_name);
      const label = { workflow: workflow.name, path: workflow.path, event };
      for (const run of matching) {
        if (run.status !== 'completed') running.push({ ...label, url: run.html_url, sha: run.head_sha });
      }
      const summary = summarizeStreak(matching);
      if (summary) workflows.push({ ...label, ...summary });
    }
  }
  const red = workflows.filter((workflow) => workflow.red);
  const redExternal = external.filter((check) => CHECK_FAILED.includes(check.state));
  return {
    green: !red.length && !redExternal.length, red, redExternal,
    pending: [...running, ...external.filter((check) => CHECK_PENDING.includes(check.state))],
    workflows: workflows.filter((workflow) => !workflow.red),
  };
}

async function mainStatus(repo) {
  const branch = (await api(`repos/${repo}`)).default_branch;
  const [{ sha: head }, workflows] = await Promise.all([
    api(`repos/${repo}/commits/${encodeURIComponent(branch)}`),
    api(`repos/${repo}/actions/workflows`, 'workflows'),
  ]);
  const active = workflows.filter((workflow) => workflow.state === 'active');
  const [external, ...histories] = await Promise.all([
    externalChecks(repo, head),
    ...active.map(async (workflow) => ({
      workflow,
      runs: await api(
        `repos/${repo}/actions/workflows/${workflow.id}/runs?branch=${encodeURIComponent(branch)}`,
        'workflow_runs', 100),
    })),
  ]);
  return { repo, branch, head, ...summarizeMain(histories, external) };
}

/** Poll until no run is pending. New runs can appear some seconds after a merge. */
export async function waitForMain(readStatus, timeout, {
  interval = 60, grace = 90, now = () => performance.now() / 1000,
  pause = (time) => sleep(time * 1000),
} = {}) {
  const start = now();
  for (;;) {
    const status = await readStatus();
    const elapsed = now() - start;
    const pending = status.pending.length > 0;
    if (elapsed >= timeout || (!pending && elapsed >= grace)) return { ...status, timedOut: pending };
    await pause(Math.min(interval, timeout - elapsed));
  }
}

// --- ci-history --------------------------------------------------------------------------------

/** Find jobs that both failed and passed on the same code. jobsByRun: run id to jobs. */
export function findFlakes(runs, jobsByRun) {
  const groups = new Map();
  for (const run of runs) {
    for (const job of jobsByRun.get(run.id) ?? []) {
      const code = SAME_COMMIT_EVENTS.includes(run.event) ? run.head_sha : `run-${run.id}`;
      const group = getOrAdd(groups, JSON.stringify([run.path, job.name, run.event, code]),
        () => ({ workflow: run.path, job: job.name, attempts: new Map() }));
      // A partial rerun copies the jobs that it does not run, with a new id.
      getOrAdd(group.attempts, `${run.id} ${job.started_at}`, () => job);
    }
  }
  const flakes = new Map();
  for (const { workflow, job: name, attempts } of groups.values()) {
    const jobs = [...attempts.values()];
    const failed = jobs.filter((job) => FAILED.includes(job.conclusion));
    if (!failed.length || !jobs.some((job) => job.conclusion === 'success')) continue;
    const flake = getOrAdd(flakes, JSON.stringify([workflow, name]),
      () => ({ workflow, job: name, commits: 0, failures: 0, failedSteps: {}, examples: [] }));
    flake.commits += 1;
    flake.failures += failed.length;
    for (const job of failed) {
      for (const step of job.steps ?? []) {
        if (FAILED.includes(step.conclusion)) {
          flake.failedSteps[step.name] = (flake.failedSteps[step.name] ?? 0) + 1;
        }
      }
      flake.examples.push({ jobId: job.id, url: job.html_url, startedAt: job.started_at });
    }
  }
  for (const flake of flakes.values()) {
    flake.examples = flake.examples
      .sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0)).slice(0, 5);
  }
  return [...flakes.values()].sort((a, b) => b.failures - a.failures);
}

/** Summarize successful runs of one workflow and event. */
export function summarizeTimes(runs, jobsByRun, top = 5) {
  const walls = [];
  const totals = [];
  const byName = new Map();
  const duration = (item) => seconds(item.started_at, item.completed_at);
  for (const run of runs) {
    const jobs = (jobsByRun.get(run.id) ?? [])
      .filter((job) => job.conclusion === 'success' && job.started_at && job.completed_at);
    if (!jobs.length) continue;
    const last = jobs.reduce((a, b) =>
      Date.parse(b.completed_at) > Date.parse(a.completed_at) ? b : a);
    walls.push(Math.max(...jobs.map((job) => seconds(job.created_at, last.completed_at))));
    totals.push(jobs.reduce((sum, job) => sum + duration(job), 0));
    for (const job of jobs) {
      const entry = getOrAdd(byName, job.name, () => ({ jobs: [], finishedLast: 0 }));
      entry.jobs.push(job);
      if (job === last) entry.finishedLast += 1;
    }
  }
  if (!walls.length) return null;
  const jobs = [...byName].map(([job, { jobs: samples, finishedLast }]) => {
    const steps = new Map();
    for (const step of samples.flatMap((sample) => sample.steps ?? [])) {
      if (step.conclusion === 'success') getOrAdd(steps, step.name, () => []).push(duration(step));
    }
    return {
      job, runs: samples.length, finishedLast,
      medianSeconds: median(samples.map(duration)),
      medianQueueSeconds: median(samples.map((s) => seconds(s.created_at, s.started_at))),
      slowestSteps: [...steps].map(([step, times]) => ({ step, medianSeconds: median(times) ?? 0 }))
        .sort((a, b) => b.medianSeconds - a.medianSeconds).slice(0, top),
    };
  });
  return {
    runs: walls.length, medianWallSeconds: median(walls), maxWallSeconds: round(Math.max(...walls)),
    medianJobSecondsTotal: median(totals),
    jobs: jobs.sort((a, b) => b.medianSeconds - a.medianSeconds),
  };
}

/** Select the runs to time, by workflow and event, and the runs to compare for flakes. */
export function selectRuns(runs, sample) {
  const timing = new Map();
  const outcomes = new Map();
  const commitKey = (run) => JSON.stringify([run.path, run.event, run.head_sha]);
  for (const run of runs) {
    getOrAdd(outcomes, commitKey(run), () => new Set()).add(run.conclusion);
    if (run.conclusion !== 'success' || run.run_attempt !== 1) continue;
    const group = getOrAdd(timing, JSON.stringify([run.path, run.event]),
      () => ({ workflow: run.path, event: run.event, runs: [] }));
    if (group.runs.length < sample) group.runs.push(run);
  }
  const reruns = runs.filter((run) => {
    const seen = outcomes.get(commitKey(run));
    const mixed = seen.has('success') && FAILED.some((conclusion) => seen.has(conclusion));
    return run.run_attempt > 1 || (SAME_COMMIT_EVENTS.includes(run.event) && mixed);
  });
  return { timing: [...timing.values()], reruns };
}

async function ciHistory(repo, days, sample) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const listed = await Promise.all(HISTORY_EVENTS.map((event) => api(
    `repos/${repo}/actions/runs?status=completed&event=${event}&created=%3E%3D${since}`,
    'workflow_runs', MAX_LISTED_RUNS)));
  const { timing, reruns } = selectRuns(listed.flat(), sample);
  const wanted = new Set([...timing.flatMap((group) => group.runs), ...reruns].map((run) => run.id));
  const jobsByRun = new Map(await Promise.all([...wanted].map(async (id) =>
    [id, await api(`repos/${repo}/actions/runs/${id}/jobs?filter=all`, 'jobs')])));
  return {
    repo, since,
    // A truncated event has older runs in the period that were not read.
    listed: Object.fromEntries(HISTORY_EVENTS.map((event, index) => [event, {
      runs: listed[index].length, truncated: listed[index].length >= MAX_LISTED_RUNS,
      oldest: listed[index].map((run) => run.created_at).sort()[0] ?? null,
    }])),
    runsComparedForFlakes: reruns.length,
    flakes: findFlakes(reruns, jobsByRun),
    workflows: timing
      .map(({ workflow, event, runs }) => ({ workflow, event, ...summarizeTimes(runs, jobsByRun) }))
      .filter((summary) => summary.runs)
      .sort((a, b) => b.medianWallSeconds - a.medianWallSeconds),
  };
}

// --- renovate ----------------------------------------------------------------------------------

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

async function renovate(repo, author) {
  const list = (...args) => gh(args[0], 'list', '-R', repo, '--state', 'open', ...args.slice(1));
  const [listed, issues] = await Promise.all([
    list('pr', '--author', author, '--limit', '200', '--json', 'url'),
    list('issue', '--author', author, '--limit', '20', '--json', 'number,title,url'),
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

// --- versions ----------------------------------------------------------------------------------

function npmDependencies(text) {
  const manifest = JSON.parse(text);
  return ['dependencies', 'devDependencies', 'optionalDependencies']
    .flatMap((section) => Object.entries(manifest[section] ?? {}))
    .filter(([, version]) => typeof version === 'string' && !LOCAL_RANGE.test(version));
}

/** Read the packages of the workspace of one Cargo.toml. Cargo resolves inherited versions. */
async function cargoMetadata(manifest) {
  const { stdout } = await execFileAsync('cargo',
    ['metadata', '--no-deps', '--offline', '--format-version', '1', '--manifest-path', manifest],
    // Never install a toolchain that the repository pins.
    { maxBuffer: MAX_BUFFER, env: { ...process.env, RUSTUP_AUTO_INSTALL: '0' } });
  return JSON.parse(stdout);
}

export function cargoDependencies(pkg) {
  return pkg.dependencies.filter((dependency) => !dependency.path).map(({ name, req, source }) =>
    [name, source?.startsWith('git+') ? source : req]);
}

const matchesGlob = (path, glob) => new RegExp(`^${glob
  .replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`, 's').test(path);

/** Find dependencies that tracked manifests declare with more than one version. */
export async function declaredVersions(directory, exclude = []) {
  const root = realpathSync(directory);
  const { stdout } = await execFileAsync('git', ['-C', root, 'ls-files', '-z'],
    { maxBuffer: MAX_BUFFER });
  const paths = stdout.split('\0')
    .filter((path) => path && !exclude.some((glob) => matchesGlob(path, glob)));
  const named = (name) => paths.filter((path) => basename(path) === name);
  const found = new Map();
  const errors = [];
  let manifests = 0;
  const add = (ecosystem, path, dependencies) => {
    manifests += 1;
    for (const [name, version] of dependencies) {
      const entry = getOrAdd(found, `${ecosystem} ${name}`,
        () => ({ ecosystem, name, versions: new Map() }));
      getOrAdd(entry.versions, version, () => new Set()).add(path);
    }
  };
  for (const path of named('package.json')) {
    try {
      add('npm', path, npmDependencies(readFileSync(join(root, path), 'utf8')));
    } catch (error) {
      errors.push({ path, error: error.message });
    }
  }
  const crates = new Set(named('Cargo.toml'));
  const covered = new Set();
  for (const path of crates) {
    if (covered.has(path)) continue;
    try {
      const { packages } = await cargoMetadata(join(root, path));
      covered.add(path); // A virtual workspace is not one of its packages.
      for (const pkg of packages) {
        const manifest = relative(root, pkg.manifest_path).replaceAll('\\', '/');
        if (!crates.has(manifest) || (covered.has(manifest) && manifest !== path)) continue;
        covered.add(manifest);
        add('cargo', manifest, cargoDependencies(pkg));
      }
    } catch (error) {
      errors.push({ path, error: (error.stderr || error.message).trim() });
    }
  }
  const duplicates = [...found.values()].filter((entry) => entry.versions.size > 1)
    .sort((a, b) => (`${a.ecosystem} ${a.name}` < `${b.ecosystem} ${b.name}` ? -1 : 1))
    .map(({ versions, ...entry }) => ({
      ...entry,
      versions: Object.fromEntries([...versions].sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([version, users]) => [version, [...users].sort()])),
    }));
  return { manifests, duplicates, errors };
}

// --- Command line ------------------------------------------------------------------------------

function positive(value, name) {
  const number = Number(value);
  if (!(number > 0)) throw new Error(`--${name} needs a positive number`);
  return number;
}

const COMMANDS = {
  'main-status': {
    options: { repo: { type: 'string' }, wait: { type: 'string' } },
    run: (repo, { wait }) => (wait === undefined ? mainStatus(repo)
      : waitForMain(() => mainStatus(repo), positive(wait, 'wait'))),
  },
  'ci-history': {
    options: {
      repo: { type: 'string' }, days: { type: 'string', default: '14' },
      sample: { type: 'string', default: '10' },
    },
    run: (repo, { days, sample }) =>
      ciHistory(repo, positive(days, 'days'), positive(sample, 'sample')),
  },
  renovate: {
    options: { repo: { type: 'string' }, author: { type: 'string', default: RENOVATE } },
    run: (repo, { author }) => renovate(repo, author),
  },
  versions: {
    options: {
      root: { type: 'string', default: '.' },
      exclude: { type: 'string', multiple: true, default: [] },
    },
    run: (_, { root, exclude }) => declaredVersions(resolve(root), exclude),
  },
};

async function main([name, ...args]) {
  const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : null;
  if (!command) throw new Error(`usage: survey.mjs ${Object.keys(COMMANDS).join('|')} [options]`);
  const { values } = parseArgs({ args, options: command.options });
  const repo = 'repo' in command.options
    ? values.repo ?? (await gh('repo', 'view', '--json', 'nameWithOwner')).nameWithOwner : null;
  console.log(JSON.stringify(await command.run(repo, values), null, 2));
}

// import.meta.url is the real path; argv[1] may run through a symlinked skill directory.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

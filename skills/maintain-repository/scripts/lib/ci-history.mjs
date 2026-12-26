// ci-history: CI times and flaky jobs.

import { FAILED, api, getOrAdd, median, round, seconds } from './common.mjs';

// Runs of these events build the same commit each time. A pull_request run builds a merge with a
// base that moves, so only the attempts of one pull_request run are comparable.
const SAME_COMMIT_EVENTS = ['push', 'schedule'];
const HISTORY_EVENTS = ['push', 'schedule', 'pull_request', 'merge_group'];
const MAX_LISTED_RUNS = 1000; // GitHub returns no more than this for a filtered run search.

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

export async function ciHistory(repo, days, sample) {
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

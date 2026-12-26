// main-status: the state of CI on the default branch.

import { setTimeout as sleep } from 'node:timers/promises';
import { CHECK_FAILED, CHECK_PENDING, FAILED, api } from './common.mjs';

const BRANCH_EVENTS = ['push', 'schedule', 'workflow_run', 'dynamic'];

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

export async function mainStatus(repo) {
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

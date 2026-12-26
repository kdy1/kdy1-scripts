// job-selection: which CI jobs ran for which changed files.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAILED, api, getOrAdd, gh, trackedFiles } from './common.mjs';

const RULE = /\bpaths(-ignore)?:|paths-filter|changed[-_]files|(^|[^\w-])--affected\b|\bnx affected\b|\baffected[-_:]|--filter[= ]\S*\[|git diff\b.*--name-only|--since[= ]/;
const MAX_FILES = 100; // GitHub returns no more changed files in one pull request query.

/** Find the lines in .github that can select jobs or tests from the changed files. */
export function findRules(files) {
  return files.flatMap(({ path, text }) => text.split('\n')
    .map((line, index) => ({ path, line: index + 1, text: line.trim() }))
    .filter((entry) => !entry.text.startsWith('#') && RULE.test(entry.text)));
}

/**
 * Compare the jobs of each pull request with the jobs of the default branch after its merge.
 * pulls: { number, url, files, jobs, mergeJobs }, with { workflow, name, conclusion } jobs.
 */
export function compareSelection(pulls) {
  const key = (job) => `${job.workflow} / ${job.name}`;
  const totals = new Map();
  const items = pulls.map((pull) => {
    const conclusions = new Map();
    for (const job of pull.jobs) {
      // A job can appear in several runs of one commit. It ran if it ran in one of them.
      if ((conclusions.get(key(job)) ?? 'skipped') === 'skipped') conclusions.set(key(job), job.conclusion);
    }
    const names = [...conclusions.keys()];
    const skipped = names.filter((name) => conclusions.get(name) === 'skipped');
    const ran = names.filter((name) => conclusions.get(name) !== 'skipped');
    for (const name of names) {
      const total = getOrAdd(totals, name, () => ({ job: name, ran: 0, skipped: 0 }));
      total[conclusions.get(name) === 'skipped' ? 'skipped' : 'ran'] += 1;
    }
    return {
      number: pull.number, url: pull.url, files: pull.files, filesTruncated: pull.files.length >= MAX_FILES,
      ran, skipped,
    };
  });
  // Workflows that a path filter stops give no job at all.
  for (const item of items) {
    const seen = new Set([...item.ran, ...item.skipped]);
    item.absent = [...totals.keys()].filter((name) => !seen.has(name));
  }
  // The job failed on the default branch, and the pull request did not run it. A job that no pull
  // request has does not depend on the changed files.
  for (const [index, item] of items.entries()) {
    item.missed = pulls[index].mergeJobs.filter((job) => FAILED.includes(job.conclusion)
      && totals.has(key(job)) && !item.ran.includes(key(job)))
      .map((job) => ({ job: key(job), url: job.url }));
  }
  return { jobs: [...totals.values()], pullRequests: items };
}

export async function jobSelection(repo, root, limit) {
  const paths = (await trackedFiles(root)).filter((path) => /^\.github\/.*\.(ya?ml|m?js|sh|py|ts)$/.test(path));
  const rules = findRules(paths.map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') })));
  if (!rules.length) return { repo, rules, jobs: [], pullRequests: [] };
  const { default_branch: branch } = await api(`repos/${repo}`);
  const listed = await gh('pr', 'list', '-R', repo, '--state', 'merged', '--base', branch, '--limit',
    String(limit), '--json', 'number,url,headRefOid,mergeCommit,files');
  const jobsOf = async (sha, event, wanted = () => true) => {
    const runs = (await api(`repos/${repo}/actions/runs?head_sha=${sha}&event=${event}`, 'workflow_runs'))
      .filter(wanted);
    return (await Promise.all(runs.map(async (run) =>
      (await api(`repos/${repo}/actions/runs/${run.id}/jobs`, 'jobs')).map((job) => ({
        workflow: run.path, name: job.name, conclusion: job.conclusion, url: job.html_url,
      }))))).flat();
  };
  const pulls = await Promise.all(listed.map(async (pull) => {
    const [jobs, mergeJobs] = await Promise.all([
      jobsOf(pull.headRefOid, 'pull_request'),
      pull.mergeCommit ? jobsOf(pull.mergeCommit.oid, 'push', (run) => FAILED.includes(run.conclusion)) : [],
    ]);
    return { ...pull, files: pull.files.map((file) => file.path), jobs, mergeJobs };
  }));
  return { repo, rules, ...compareSelection(pulls) };
}

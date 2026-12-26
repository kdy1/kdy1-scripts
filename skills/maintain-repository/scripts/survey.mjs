#!/usr/bin/env node
// Read-only surveys for Maintain Repository. Each command prints one JSON object.
//
// Usage:
//   node survey.mjs main-status [--repo OWNER/REPO] [--wait SECONDS]
//   node survey.mjs ci-history [--repo OWNER/REPO] [--days 14] [--sample 10]
//   node survey.mjs job-selection [--repo OWNER/REPO] [--root DIR] [--limit 20]
//   node survey.mjs workflows [--repo OWNER/REPO] [--root DIR]
//   node survey.mjs advisories [--repo OWNER/REPO]
//   node survey.mjs renovate [--repo OWNER/REPO] [--author app/renovate]
//   node survey.mjs versions [--root DIR] [--exclude GLOB]...
//   node survey.mjs helpers [--root DIR] [--exclude GLOB]... [--min-lines 4]
//   node survey.mjs large-files [--root DIR] [--exclude GLOB]... [--min-lines 1000] [--days 180]
//   node survey.mjs workarounds [--root DIR] [--exclude GLOB]... [--limit 500]
//   node survey.mjs fixes [--repo OWNER/REPO] [--days 60] [--limit 300]
//   node survey.mjs links [--root DIR] [--include GLOB]... [--exclude GLOB]...
//   node survey.mjs docs [--root DIR] [--exclude GLOB]...
//   node survey.mjs issues [--repo OWNER/REPO]
//
// main-status: the state of CI on the default branch. --wait polls until no run
//   is pending, at most this long.
// ci-history: CI times and flaky jobs. --sample is the number of successful runs
//   to time for each workflow and event.
// job-selection: the rules that select CI jobs from the changed files, and the
//   jobs of the last --limit merged pull requests.
// workflows: permissions, actions that are not pinned, and secrets of workflows.
// advisories: open Dependabot alerts. `available` is false when they are disabled
//   or this account cannot read them.
// renovate: open pull requests and issues of Renovate. --author is the login of
//   a self-hosted Renovate.
// versions: dependencies that tracked manifests declare with several versions.
// helpers: functions that several files define.
// large-files: long source files, with their commits in the last --days days.
// workarounds: closed issues that comments name, comments with a condition for a
//   removal, skipped tests, and dependencies with a patch or a forced version.
//   --limit is the number of issues to read.
// fixes: merged bug fixes that changed no test, of the newest --limit fixes.
// links: external links in tracked documents that do not work. --include adds
//   files that are not documents.
// docs: local links, paths, and package scripts that tracked documents name, but
//   that do not exist.
// issues: open issues that can be resolved or duplicates.
//
// --exclude ignores paths, for example '*/fixtures/*'. `*` also matches `/`.

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { advisories } from './lib/advisories.mjs';
import { ciHistory } from './lib/ci-history.mjs';
import { gh } from './lib/common.mjs';
import { documentFacts } from './lib/docs.mjs';
import { fixes } from './lib/fixes.mjs';
import { duplicateHelpers } from './lib/helpers.mjs';
import { openIssues } from './lib/issues.mjs';
import { jobSelection } from './lib/job-selection.mjs';
import { largeFiles } from './lib/large-files.mjs';
import { externalLinks } from './lib/links.mjs';
import { mainStatus, waitForMain } from './lib/main-status.mjs';
import { renovate } from './lib/renovate.mjs';
import { declaredVersions } from './lib/versions.mjs';
import { workarounds } from './lib/workarounds.mjs';
import { workflows } from './lib/workflows.mjs';

function positive(value, name) {
  const number = Number(value);
  if (!(number > 0)) throw new Error(`--${name} needs a positive number`);
  return number;
}

const REPO = { repo: { type: 'string' } };
const ROOT = { root: { type: 'string', default: '.' } };
const EXCLUDE = { exclude: { type: 'string', multiple: true, default: [] } };

const COMMANDS = {
  'main-status': {
    options: { ...REPO, wait: { type: 'string' } },
    run: (repo, { wait }) => (wait === undefined ? mainStatus(repo)
      : waitForMain(() => mainStatus(repo), positive(wait, 'wait'))),
  },
  'ci-history': {
    options: {
      ...REPO, days: { type: 'string', default: '14' },
      sample: { type: 'string', default: '10' },
    },
    run: (repo, { days, sample }) =>
      ciHistory(repo, positive(days, 'days'), positive(sample, 'sample')),
  },
  advisories: { options: REPO, run: (repo) => advisories(repo) },
  renovate: {
    options: { ...REPO, author: { type: 'string', default: 'app/renovate' } },
    run: (repo, { author }) => renovate(repo, author),
  },
  versions: {
    options: { ...ROOT, ...EXCLUDE },
    run: (_, { root, exclude }) => declaredVersions(resolve(root), exclude),
  },
  'job-selection': {
    options: { ...REPO, ...ROOT, limit: { type: 'string', default: '20' } },
    run: (repo, { root, limit }) => jobSelection(repo, resolve(root), positive(limit, 'limit')),
  },
  workflows: {
    options: { ...REPO, ...ROOT },
    run: (repo, { root }) => workflows(repo, resolve(root)),
  },
  'large-files': {
    options: {
      ...ROOT, ...EXCLUDE, 'min-lines': { type: 'string', default: '1000' },
      days: { type: 'string', default: '180' },
    },
    run: (_, { root, exclude, days, 'min-lines': minLines }) => largeFiles(resolve(root),
      { exclude, minLines: positive(minLines, 'min-lines'), days: positive(days, 'days') }),
  },
  helpers: {
    options: { ...ROOT, ...EXCLUDE, 'min-lines': { type: 'string', default: '4' } },
    run: (_, { root, exclude, 'min-lines': minLines }) =>
      duplicateHelpers(resolve(root), { exclude, minLines: positive(minLines, 'min-lines') }),
  },
  workarounds: {
    options: { ...ROOT, ...EXCLUDE, limit: { type: 'string', default: '500' } },
    run: (_, { root, exclude, limit }) =>
      workarounds(resolve(root), { exclude, limit: positive(limit, 'limit') }),
  },
  fixes: {
    options: {
      ...REPO, days: { type: 'string', default: '60' }, limit: { type: 'string', default: '300' },
    },
    run: (repo, { days, limit }) => fixes(repo, positive(days, 'days'), positive(limit, 'limit')),
  },
  links: {
    options: { ...ROOT, ...EXCLUDE, include: { type: 'string', multiple: true, default: [] } },
    run: (_, { root, include, exclude }) => externalLinks(resolve(root), { include, exclude }),
  },
  docs: {
    options: { ...ROOT, ...EXCLUDE },
    run: (_, { root, exclude }) => documentFacts(resolve(root), exclude),
  },
  issues: { options: REPO, run: (repo) => openIssues(repo) },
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

#!/usr/bin/env node
// Break the code with one patch at a time, run a test command, and restore the code.
//
// Usage:
//   node mutate.mjs --patch broken-1.patch [--patch broken-2.patch]... [--timeout SECONDS]
//     [--log-dir DIR] -- <test command>
//
// Prints one JSON object. "survived" means that the command passed on the broken code.
// --timeout (default 600) applies to each run. --log-dir defaults to a new temporary directory.

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const stopped = new AbortController();

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { ok: result.status === 0, stdout: result.stdout, stderr: result.stderr.trim() };
}

/** Return tracked files that differ from HEAD, and untracked files that are not ignored. */
function changedFiles() {
  const result = git('status', '--porcelain');
  if (!result.ok) throw new Error(result.stderr);
  return result.stdout.split('\n').filter(Boolean);
}

/** Run command in its own process group. Return its exit code, or null when it was killed. */
async function runLogged([file, ...args], log, timeout) {
  const output = openSync(log, 'w');
  let timer;
  let stop;
  let timedOut = false;
  try {
    const child = spawn(file, args, {
      stdio: ['ignore', output, output], detached: process.platform !== 'win32',
      // Snapshot tools must compare, not write, when they run in CI.
      // A cached .pyc of a source with the same size and second would hide a mutation.
      env: { CI: 'true', ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    stop = () => {
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    const exitCode = await new Promise((done, fail) => {
      child.once('error', fail);
      child.once('exit', done);
      timer = setTimeout(() => { timedOut = true; stop(); }, timeout * 1000);
      stopped.signal.addEventListener('abort', stop);
      if (stopped.signal.aborted) stop();
    });
    stop(); // Processes that the command left behind must not see the next change.
    return { exitCode, timedOut };
  } finally {
    clearTimeout(timer);
    if (stop) stopped.signal.removeEventListener('abort', stop);
    closeSync(output);
  }
}

async function measure(name, command, log, timeout) {
  const start = performance.now();
  const run = await runLogged(command, log, timeout);
  return {
    name, ...run, seconds: Math.round((performance.now() - start) / 100) / 10, log,
    tail: readFileSync(log, 'utf8').trimEnd().split('\n').slice(-15),
  };
}

function throwIfStopped() {
  if (stopped.signal.aborted) throw new Error(`stopped by ${stopped.signal.reason}`);
}

async function mutate(patches, command, logDir, timeout) {
  if (changedFiles().length) {
    throw new Error('the worktree has uncommitted changes; commit them first');
  }
  for (const patch of patches) {
    const check = git('apply', '--check', patch);
    if (!check.ok) throw new Error(`${patch} does not apply: ${check.stderr}`);
  }
  const baseline = await measure('baseline', command, join(logDir, 'baseline.log'), timeout);
  throwIfStopped();
  if (baseline.exitCode !== 0) {
    throw new Error(`the command fails on the unchanged code; see ${baseline.log}`);
  }
  if (changedFiles().length) {
    throw new Error(`the command changes the worktree: ${changedFiles().join(', ')}`);
  }
  const mutations = [];
  for (const [index, patch] of patches.entries()) {
    const applied = git('apply', patch);
    if (!applied.ok) throw new Error(`${patch} does not apply: ${applied.stderr}`);
    let run;
    let restored;
    try {
      run = await measure(patch, command, join(logDir, `mutation-${index + 1}.log`), timeout);
    } finally {
      restored = git('apply', '-R', patch);
    }
    const left = changedFiles();
    if (!restored.ok || left.length) {
      throw new Error(`could not restore the worktree after ${patch}: `
        + [restored.stderr, ...left].filter(Boolean).join(', '));
    }
    throwIfStopped();
    const outcome = run.timedOut ? 'timeout' : run.exitCode === 0 ? 'survived' : 'killed';
    mutations.push({ ...run, outcome });
  }
  return { command, baseline, mutations };
}

async function main() {
  const { values, positionals: command } = parseArgs({
    allowPositionals: true,
    options: {
      patch: { type: 'string', multiple: true, default: [] },
      timeout: { type: 'string', default: '600' },
      'log-dir': { type: 'string' },
    },
  });
  const timeout = Number(values.timeout);
  if (!values.patch.length) throw new Error('give at least one --patch');
  if (!command.length) throw new Error('give the test command after --');
  if (!(timeout > 0)) throw new Error('--timeout needs a positive number');
  const top = git('rev-parse', '--show-toplevel');
  if (!top.ok) throw new Error(top.stderr);
  const root = top.stdout.trim();
  // git apply silently ignores the files outside a subdirectory.
  if (realpathSync(process.cwd()) !== realpathSync(root)) {
    throw new Error(`run this from the worktree root: ${root}`);
  }
  const logDir = values['log-dir'] ? resolve(values['log-dir']) : mkdtempSync(join(tmpdir(), 'mutate-'));
  mkdirSync(logDir, { recursive: true });
  const patches = values.patch.map((patch) => resolve(patch));
  console.log(JSON.stringify(await mutate(patches, command, logDir, timeout), null, 2));
}

// Stop the command and restore the code when the caller stops this process.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => stopped.abort(signal));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

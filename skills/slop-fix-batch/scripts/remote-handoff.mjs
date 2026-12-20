#!/usr/bin/env node
import { absolute, check, cli, nonempty, readJson, save, sha, version } from './helper-common.mjs';
import { readStart } from './batch-coordinator.mjs';

// Wraps a committed START handoff for an implementation worker that runs on a linked machine.
// The rendered handoff names coordinator-only paths (checkout, ledger, helpers, scheduling state). A remote worker cannot read
// them, so this preamble overrides those paths and defines the return contract that remote-result.mjs and remote-import.mjs read.
export function wrapRemoteMessage(message, { startSha, groupId, repository }) {
  sha(startSha); nonempty(groupId, 'group ID'); nonempty(repository, 'repository'); nonempty(message, 'message');
  return `REMOTE EXECUTION CONTRACT (overrides the paths and delivery rules in the handoff below)

You run on a linked machine, not on the coordinator device. Paths in the handoff below that name the assigned checkout, integration worktree, ledger, request/scheduler helpers, timing state or any coordinator directory do not exist here. Do not look for them and do not run coordinator helper scripts.

1. In your own checkout of ${repository}, run git fetch origin, then confirm that exact commit ${startSha} exists (git cat-file -e ${startSha}^{commit}). If it is not available, stop and report that; never substitute another base. Create a fresh detached worktree at that SHA in your project's temporary directory and work only there.
2. Do not push, open a PR, or write to GitHub or Linear. Keep the repository's Git hooks enabled (never bypass them). Commit each coherent unit. Never change stored Git identity settings. If you need a placeholder, supply it for that command only and never override a required bot identity. The coordinator re-creates your commits under its own identity.
3. Run the checks and the real-world validation that the handoff requires on this machine. Record the platform, operating system version and architecture as the validation environment.
4. Return exactly one fenced block labelled slop-fix-result in your final message, containing JSON with these keys: groupId ("${groupId}"), startSha ("${startSha}"), finalSha, patchId (output of: git diff --binary ${startSha} <finalSha> | git patch-id --stable, first field), commits (ordered SHAs of this group's commits only), checks (array of {command, result, coveredSha}), realWorldValidation ({status: "passed"|"not-applicable"|"blocked"|"failed", sha, environment, evidence}), acceptance (one entry per issue), blockers (array), diffSummary.
5. Return the commits to the coordinator in one of two ways. Preferred: output of git format-patch --binary --stdout ${startSha}..<finalSha> in a second fenced block labelled slop-fix-mailbox, when it is under about 200 KB. Otherwise push the commits to a work branch of the coordinator-named branch (git push origin <finalSha>:refs/heads/<branch>-remote) if the handoff tells you that you have push access, and say so in the result. Never push to any other branch.
6. The assignment ends at implementation handoff.

--- Handoff ---
${message}`;
}

export function buildRemoteHandoff(input) {
  version(input); absolute(input.ledgerPath); absolute(input.outPath); nonempty(input.assignmentId, 'assignment id');
  const start = readStart({ version: 1, ledgerPath: input.ledgerPath, assignmentId: input.assignmentId });
  check(start.status === 'started', 'START is not committed yet; record START with batch-coordinator.mjs start first');
  const assignment = readJson(input.ledgerPath).assignments[input.assignmentId];
  const message = wrapRemoteMessage(start.message, { startSha: assignment.startSha, groupId: assignment.groupId, repository: input.repository });
  save(input.outPath, { message });
  return { version: 1, complete: true, assignmentId: input.assignmentId, worker: start.worker, messagePath: input.outPath, bytes: Buffer.byteLength(message) };
}

cli(import.meta.url, 'remote-handoff.mjs <input.json>  input: {version:1, ledgerPath, assignmentId, repository, outPath}; writes {message} to outPath', args => {
  check(args.length === 1, 'Usage: remote-handoff.mjs <input.json>');
  return buildRemoteHandoff(readJson(args[0]));
});

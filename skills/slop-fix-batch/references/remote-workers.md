# Linked-machine workers and native verification

Use this reference when the human names a linked machine (for example a Windows or macOS device) for validation, or when the real-world validation of a group needs an operating system, hardware or signing context that the coordinator device cannot provide. A linked machine runs in a separate environment: it shares no filesystem, ledger, helper scripts or Git object database with the coordinator.

## Find and address a machine

1. Run `t3_environment_links` and `t3_project_list` to find the linked environment and the project that holds a checkout of the repository on it. Use the IDs the human named; never guess a device.
2. Create the worker with `delegate_task` after `orchestrator_capabilities`. Address the machine with `target.environmentId` and `projectId`. Use the model family the human required for subagents, and the roles the capabilities list allows (use `test` for verification and `implementation` for a repair; `repair` is not a valid role).
3. Send follow-ups to a remote worker with `t3_thread_send` to its thread. Treat a transient transport error (for example HTTP 400) as unknown delivery: read the thread, then resend once.
4. Remote workers never receive START through `read-start`: they cannot read the ledger. Send the complete instructions in the first message.

## Self-contained briefs

A remote worker cannot read coordinator paths such as `.t3-tmp/batch`. Put everything in the message:

- the exact commands and any fixture or script text, inlined (state which file each block represents);
- the repository, the PR number and head branch, and the acceptance text from the issue;
- the rule to use disposable resources, never push, and never write to GitHub or Linear;
- the report format: `PASS`, `FAIL` or `BLOCKED` for each step, the exact commands, the key output lines, the operating-system version and the architecture.

The worker fetches the PR head branch (`git fetch origin <branch>`, then a detached worktree at `FETCH_HEAD`), tests it, and removes its worktree and temporary files afterwards.

## Prove that the validated change is the PR change

The SHA that an implementation worker validated and the SHA of the PR head differ after integration, rebases and maintenance. Remote machines often cannot fetch the worker SHA. Instead of validating a SHA that you cannot name on the remote machine:

1. On the coordinator, run `node /installed/slop-fix-batch/scripts/patch-id-compare.mjs <repo> <workerSha> <prHeadSha>` (use `<base>..<rev>` for a range). Exit code 0 with `equal: true` means that both SHAs carry the same change.
2. If the patch-ids are equal, the remote worker tests the PR head and the result covers it. If they differ, the change differs: the validation of the earlier SHA does not cover the PR head.
3. After any repair, rebase or update-branch that changes the PR head, compare again and repeat the native verification when the patch-id changed. Record the compared SHAs and patch-ids in the evidence.

## Hold and acceptance procedure

- Before the PR can merge, a native verification that the issue requires holds the PR. Use the batch's hold marker and record the reason (the platform and the missing evidence).
- On `PASS`, post one evidence comment on the PR (host, operating system and architecture, tested revision, commands, results, and the patch-id comparison), then remove the hold. A comment must not contain secrets, user state or raw native content.
- On `FAIL`, repair first (a test-only portability defect is a normal repair), then verify the new head. A failure that also reproduces on the parent revision is a pre-existing baseline defect: record it and repair only when the issue's scope includes it.
- On a partial pass, keep the hold and record exactly which steps ran and which did not. Never report an unrun step as passed.
- A step blocked by a missing prerequisite stays `BLOCKED`. The common prerequisites are an elevated Windows session, a signing identity or entitlement, a `sudo` password, a hypervisor (Hyper-V, Virtualization.framework), OS images, an interactive desktop, deployed-environment credentials and mobile devices. Try the reasonable alternatives first and name what is missing. Keep the PR held, add it to the held list, and put it in the final report so the human can supply the access. Do not mark the issue done.
- A blocker that is environmental but not native (for example missing AI-gateway credentials that CI covers, or host inotify limits) is not a native hold. Record an explicit allow override with the reason instead.

## Remote implementation workers

A linked machine can run an implementation group when the group needs that machine's operating system, hardware or signing context for its real-world validation, or when the human asks for it. The ledger, `read-start` and the branch handoff assume a shared filesystem, so the coordinator bridges them with three helpers. The worker never touches the ledger, and the coordinator keeps START, grants, the group and the stack.

1. **Prepare and reserve as usual.** Run `batch-coordinator.mjs prepare` with a normal coordinator-side checkout. Create that checkout with `batch-stack.mjs worktree` at the exact `startSha`. The remote worker does not use it, but the START identity check and the later import use it.
2. **Create the remote delegate** with `delegate_task` (`target.environmentId` and `projectId`, role `implementation`). Give it the read-only preparation message as its first task, as for a local delegate, and tell it to wait for START. Use a `clientRequestId` of `batch1-<assignmentId>`.
3. **Record START.** Derive the worker identity with [`delegate-worker-id.mjs`](helpers.md#delegate-worker-id) from the task ID that `delegate_task` returned, then run `batch-coordinator.mjs start`.
4. **Send START as a message.** Run [`remote-handoff.mjs`](helpers.md#remote-implementation-helpers). It reads the committed START (the coordinator can call `read-start` for a worker), prepends the remote execution contract (fetch and confirm `startSha`, no coordinator paths, return contract) and saves the text. Send that text to the remote thread with `t3_thread_send`.
5. **Collect the result.** When the worker finishes, read its final message from the thread and save it to a file. Run `remote-result.mjs` to extract and validate the `slop-fix-result` block and the optional `slop-fix-mailbox` block. A result with a `blocked` or `failed` validation or with blockers is not publishable: handle it as for a local worker.
6. **Import the commits.** Run `remote-import.mjs` with the mailbox (or a range that you fetched from the worker's work branch), `startSha`, the assigned branch name, the batch identity (the bot in a `gh-bot-auth` batch) and the worker's `patchId` as `expectPatchId`. It re-creates the commits on `startSha` under that identity, refuses a different patch-id, and creates the branch only if it does not exist. The resulting `finalSha` is the SHA of record.
7. **Continue as for a local group.** Record the result with `finalSha` and the imported `commits`, then use the existing integration, publication and verification steps. Checks and real-world validation ran on the remote machine at the worker's SHAs. The imported commits have the same tree and patch-id, so that coverage applies, but record both SHAs and the matching patch-id as the evidence.

If a repair or rebase later changes the PR head, the same equality rule applies: [compare patch-ids](#prove-that-the-validated-change-is-the-pr-change) and repeat the validation on the machine when the change differs.

### Observed on a real round trip

A probe on a macOS and a Windows machine passed the whole procedure with patch-ids that matched after import. Plan for these observations:

- A remote `delegate_task` already returns the worker identity in final form (`node:delegated-task:…remote-delegate…`). Pass it to `start` unchanged; `delegate-worker-id.mjs` keeps such an identity verbatim.
- The remote worker keeps its own commit author (a human or placeholder). The import replaces author and committer, but it keeps message trailers such as `Co-Authored-By` lines for AI attribution. Review trailers before publication when the batch forbids a human co-author.
- A fresh worktree on the remote machine can lack the repository's Git-hook binaries. The worker installs the pinned dependencies without lifecycle scripts, runs the hooks and reports it in `checks`. It never bypasses the hooks.
- On Windows keep the committed line endings as LF (`core.autocrlf false` in the worker's worktree); otherwise the patch-id differs from what the coordinator computes.

### Capacity and machines

- Every remote worker occupies a ledger slot like a local worker. `device-resources.mjs` measures only the coordinator device, so a remote worker does not count against its CPU or memory. Ask the human for a per-machine limit, and when none is given run at most one implementation worker on each linked Windows or macOS device, because those devices also serve native verification.
- A linked machine that is offline or unreachable is an uncertain actor: reconcile it through the existing recovery rules and never release its slot on a missing handle alone.
- Do not give a remote worker credentials beyond what its brief needs. It never receives the bot token; the coordinator pushes and publishes.

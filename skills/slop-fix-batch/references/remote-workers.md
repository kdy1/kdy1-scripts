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

## Remote implementation workers (not yet supported by the helpers)

The ledger, `read-start`, branch handoff and the stack executor assume a shared filesystem. A remote implementation worker additionally needs:

- the worker branch pushed to a remote that the coordinator can fetch (use the `<slug>-work` branch naming rule of the batch), and the exact SHA in the report;
- a START message in the brief itself instead of `read-start`, with the coordinator recording START under the worker identity from [`delegate-worker-id.mjs`](helpers.md#delegate-worker-id);
- a result file that the coordinator can read: have the worker return the result JSON in its final message, and let the coordinator write it to the batch directory.

Until a batch implements these, use linked machines only for native verification and keep implementation workers on the coordinator device.

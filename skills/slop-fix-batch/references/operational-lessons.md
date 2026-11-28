# Operational lessons from large standalone-PR batches

These rules come from a batch of hundreds of mostly standalone PRs with about ten concurrent Codex implementation workers. They refine the existing procedures and never replace the merge gates.

## Worker identity and START

- The T3 Code `delegate_task` task ID embeds a session UUID that changes after environment updates. Create each delegate with a `clientRequestId` of the form `batch1-<assignmentId>`, read the session UUID from the returned task ID, and derive the START worker identity with `delegate-worker-id.mjs`. Never reuse a UUID from an earlier delegate.
- Delegate and START each reservation immediately after preparing it. If the target branch moves between prepare and START, the recorded `startSha` is stale: cancel that assignment with evidence, release its slot, and redo it from the fresh base as a new assignment (suffix the slug, for example `<slug>b`).

## Delegation capacity

- Capacity is fixed when delegation activates, and `delegation-enable` cannot raise it later. Measure with `device-resources.mjs` first and count CI-like local load: parallel workers run builds and test suites, and a saturated machine produces flaky tests that look like product defects. Choose the capacity once, with margin, and write down the reason.
- Merge throughput is limited by CI queue time more than by worker count. Do not raise capacity to compensate for slow merges.

## Publishing when workers cannot use `gh`

Some worker sessions must use the T3 pull-request tools, which do not use the `gh-bot-auth` bot. In a `gh-bot-auth` batch the worker stops after the verified branch and report, and the coordinator creates the PR with `gh` as the bot, records it with the publication helpers, and links it to the thread with `link_pull_request`.

## Worker outcomes that are not product results

- **Content-filter flags.** A worker that the model's content filter stops repeatedly may already have committed the change. Start a verification worker (a different model such as the repair model) on the existing commit to verify it and write the result, or redo the group with that model. Keep the original assignment active until a result exists.
- **Prerequisite not merged.** A worker that finds that its issue depends on an unmerged batch PR stops. Cancel the assignment with evidence, release the slot, and redo it from a fresh base after the prerequisite merges.
- **Environmental blockers.** Missing credentials for an external gateway, host limits and similar conditions that CI covers are environmental. Record an explicit override with the reason rather than reporting the group as blocked on the product.
- **Already resolved during the batch.** When another batch PR fixes an issue, close it with the merged PR and the evidence, as for any already-resolved issue.

## Merge loop observations

- Report a merge conflict (`mergeable: CONFLICTING`) before reporting "waiting for checks". A conflicted PR has no checks to wait for and will never progress.
- A failed check can be a flake under load. Rerun only the failed jobs of the failed run, at most a bounded number of times per PR head, and reset the counter when the head changes. A failure that survives the bound gets a log investigation and a repair, not further reruns. Never trigger a workflow manually.
- When a merged PR breaks the target branch, many open PRs go red at once. Fix the target branch first, then update each red PR's branch and re-read its checks. Do not repair each PR separately.
- Several PRs that edit the same generated manifest or catalog (for example an imported-skills manifest) conflict repeatedly. Repair them one at a time, each after the previous one merges, and regenerate the file with the repository's generator instead of resolving it by hand.
- After every repair, update the recorded PR head in the batch's publication list; merge decisions use the current head.
- Do not diagnose with large log tails. Read at most a few dozen lines of the failing step and search the full log for the error.

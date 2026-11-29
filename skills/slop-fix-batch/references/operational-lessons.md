# Operational lessons from large standalone-PR batches

These rules come from a batch of hundreds of mostly standalone PRs with about ten concurrent Codex implementation workers. They refine the existing procedures and never replace the merge gates.

## Worker identity and START

- The T3 Code `delegate_task` task ID embeds a session UUID that changes after environment updates. Create each delegate with a `clientRequestId` of the form `batch1-<assignmentId>`, read the session UUID from the returned task ID, and derive the START worker identity with `delegate-worker-id.mjs`. Never reuse a UUID from an earlier delegate.
- Delegate and START each reservation immediately after preparing it. If the target branch moves between prepare and START, the recorded `startSha` is stale: cancel that assignment with evidence, release its slot, and redo it from the fresh base as a new assignment (suffix the slug, for example `<slug>b`).

## Delegation capacity

- Local concurrency is limited by CPU, not by the delegation capacity. On a 32-core device, 14 concurrent Codex implementation workers pushed the 15-minute load average above 100 because each worker runs Go and TypeScript suites, Postgres containers and headless browsers; 8 to 10 workers kept it between 20 and 60. Measure with `device-resources.mjs` before each wave, dispatch a wave of 6 to 8 only when the 1-minute load is below about 25, and let the capacity stay a ceiling. Tell workers to run only the tests, build, lint and typecheck of the packages they changed and to leave repository-wide suites to CI; root-wide runs take more than 10 minutes, saturate the device and fail on unrelated flaky suites.
- Raise a delegation capacity after activation only at the human's request, with `node scripts/delegation-capacity.mjs <ledger.json> <capacity> <coordinator> <reason...>`. It applies the coordinator-only `delegation-capacity` event, which increases the delegation capacity and the scheduler capacity together under the ledger lock and records the old value, the new value and the reason in `delegation.capacityHistory`. The ledger validator checks the result; never edit the ledger file by hand. Capacity stays a ceiling and dispatch stays gated by the device measurement.

- Choose the capacity with margin when delegation activates: `delegation-enable` cannot raise it, and only the human can ask for an increase through `delegation-capacity.mjs` (below). Measure with `device-resources.mjs` first and count CI-like local load: parallel workers run builds and test suites, and a saturated machine produces flaky tests that look like product defects. Choose the capacity once, with margin, and write down the reason.
- Merge throughput is limited by CI queue time more than by worker count. Do not raise capacity to compensate for slow merges.

## Publishing when workers cannot use `gh`

Some worker sessions must use the T3 pull-request tools, which do not use the `gh-bot-auth` bot. In a `gh-bot-auth` batch the worker stops after the verified branch and report, and the coordinator creates the PR with `gh` as the bot, records it with the publication helpers, and links it to the thread with `link_pull_request`.

A coordinator that publishes for the workers does not need a stack-execution worker for standalone single-layer groups. Ask the implementation worker to return the pull request title and body in its result (`pr.title`, `pr.body`, following `$write-ste`, with a standalone `Closes <ID>` line for every issue of the group and every failed or skipped check named). The coordinator then verifies the bot authorship of the commits, pushes the branch, creates the pull request, links it to the thread and records it. Hold a pull request whose group still needs a native acceptance run, record the hold reason, and skip it in the merge loop.

## Worker outcomes that are not product results

- **Corrupt request state.** The shared request helper rejects a state file that lacks any of `cache`, `cooldowns`, `writes` and `observations`. Create the file with all four (`{"version":1,"cache":{},"cooldowns":{},"writes":{},"observations":[]}`), not with only `cooldowns`; otherwise every investigator reports `Corrupt request state` and cannot check for open fixing pull requests.
- **Activation before START.** A worker that reads a preparation message which says to run `gh-bot-auth activate` first may stop before START because activation registers the thread and reads GitHub. Tell prepared workers to skip activation until `read-start` reports `started`, then activate as their first START command.
- **Result shape.** Investigators invent their own result shapes unless the handoff pins one. Give every investigator the exact result format (`assessments[].value` with `classification`, string `evidence` and `acceptance`) and normalise the few that differ before recording them.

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

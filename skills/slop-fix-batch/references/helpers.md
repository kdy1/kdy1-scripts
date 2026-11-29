# Batch procedure helpers

Use these helpers for a human-authorized batch. Loading or testing them does not invoke the batch. All paths supplied to a helper refer to batch state outside tracked source. Resolve `scripts/` against the installed `slop-fix-batch` directory, not the implementation checkout. Require Node.js with built-in `fetch` and `AbortSignal.timeout` (Node 20 or later); do not silently install a runtime.

## Commands and result contract

Each input document uses `version: 1`. JSON commands print one result; redirect machine-to-machine payloads to batch-state files and inspect only needed fields. Handoff/report commands print Markdown. Exit 0 means the local operation completed, 1 means invalid input or a failed local invariant, and 2 means incomplete, blocked, busy, cooldown or uncertain evidence. Never treat either nonzero exit as a successful empty inventory. A complete request response does not prove publication, closure or merging. No helper spawns agents, registers automations or merges on its own. The grant-bound batch-stack helper runs explicit construction Git/gh-stack steps; it never chooses work or merge authority.

```sh
node /installed/slop-fix-batch/scripts/worker-settings.mjs investigation
node /installed/slop-fix-batch/scripts/device-resources.mjs
node /installed/slop-fix-batch/scripts/collect-issues.mjs /batch/selection-input.json
node /installed/slop-fix-batch/scripts/batch-ledger.mjs init /batch/ledger.json /batch/init.json
node /installed/slop-fix-batch/scripts/batch-ledger.mjs apply /batch/ledger.json /batch/event.json coordinator-id
node /installed/slop-fix-batch/scripts/batch-ledger.mjs submit /batch/ledger.json /batch/submission.json
node /installed/slop-fix-batch/scripts/batch-stack.mjs sync-base /batch/base-input.json
node /installed/slop-fix-batch/scripts/batch-stack.mjs run /batch/step.json
node /installed/slop-fix-batch/scripts/batch-stack.mjs reconcile /batch/step-reconciliation.json
node /installed/slop-fix-batch/scripts/batch-ledger.mjs snapshot /batch/ledger.json > /batch/scheduling.json
node /installed/slop-fix-batch/scripts/batch-scheduler.mjs plan /batch/scheduling.json > /batch/allocation.json
node /installed/slop-fix-batch/scripts/verify-publication.mjs /batch/publication-input.json
node /installed/slop-fix-batch/scripts/batch-checkpoints.mjs plan /batch/ledger.json
node /installed/slop-fix-batch/scripts/batch-merger.mjs queue /batch/merger-queue-input.json
node /installed/slop-fix-batch/scripts/render-handoff.mjs pack /batch/handoff-input.json
node /installed/slop-fix-batch/scripts/render-handoff.mjs handoff /batch/handoff-input.json
node /installed/slop-fix-batch/scripts/render-handoff.mjs report /batch/ledger.json
node /installed/slop-fix-batch/scripts/batch-ledger.mjs resume /batch/ledger.json
```

`worker-settings.mjs <role>` takes a role name rather than a versioned input document and returns the three spawn settings as JSON. Unknown roles, incomplete options and duplicate options exit 1. Use these fields as actual spawn arguments under the [worker settings procedure](worker-prompts.md#worker-settings-and-context); the helper does not create an agent.

`device-resources.mjs` takes no arguments and prints `version`, `platform`, `cpuCount`, the 1/5/15-minute `loadAverage`, `idleCpuEstimate` (CPU count minus the 1-minute load, minimum zero) and `memory` with total and available bytes and GiB. On Linux, available memory is `MemAvailable` from `/proc/meminfo`; elsewhere it is `os.freemem()`, which underestimates reclaimable cache. It only measures; the coordinator selects capacity under scheduling's [device resource capacity](scheduling.md#device-resource-capacity).

<a id="delegate-worker-id"></a>
`delegate-worker-id.mjs <taskId>` prints the START worker identity for a T3 Code `delegate_task` actor (`node:delegated-task:` plus the percent-encoded task ID). `delegate-worker-id.mjs --session <uuid> --request <clientRequestId>` first builds the task ID. The task ID's session UUID changes after environment updates, so always take it from the task that was just created. It only formats identities; it does not start a worker.

`patch-id-compare.mjs <repo> <left> <right>` compares the stable `git patch-id` of two commits, or of `<base>..<rev>` ranges, and prints `equal`, both patch-ids and a reason. It exits 2 when they differ and never reports empty diffs as equal. Use it to prove that a remote validation covers a rebased PR head under [linked-machine workers](remote-workers.md#prove-that-the-validated-change-is-the-pr-change).

<a id="delegation-capacity-helper"></a>
`delegation-capacity.mjs <ledger.json> <capacity> <coordinator> <reason...>` raises the delegation capacity of a running ledger at the human's request. It builds a `delegation-capacity` event from the current revision, applies it under the ledger lock and prints the old capacity, the new capacity and the revision. It rejects a value that is not above the current capacity, a missing delegation, an empty reason and a coordinator that does not own the ledger. Capacity stays a ceiling; dispatch still follows `device-resources.mjs`.

<a id="remote-diagnostic-helper"></a>
Remote diagnostic helper (see [diagnostic jobs](remote-workers.md#diagnostic-jobs-on-linked-machines)):

- `remote-diagnose.mjs <input.json>` takes `{version:1, role, repository, checkoutPath, baseBranch?, pr:{number, headBranch, headSha?}, outPath}` plus the fields of the role: `failedChecks` and optional `command` (`ci-triage`), `command` and `repeat` from 2 to 50 (`repro`), `commands` (`linux-validation`), nothing more for `conflict-triage`. It validates the branch names (they reach a shell command), renders a self-contained read-only brief with the 25-line return format, saves `{message}` to `outPath` and prints only the path and size. It sends nothing.

<a id="remote-implementation-helpers"></a>
Remote implementation helpers (see [linked-machine workers](remote-workers.md#remote-implementation-workers)):

- `remote-handoff.mjs <input.json>` takes `{version:1, ledgerPath, assignmentId, repository, outPath}`, requires a committed START, and saves `{message}` (the remote execution contract plus the rendered START handoff) to `outPath`. It prints only the path and size. It does not send the message.
- `remote-result.mjs <messageFile> <groupId> <startSha> <resultOut> [mailboxOut]` extracts the last `slop-fix-result` JSON block (and the `slop-fix-mailbox` block when present) from a worker's final message. It requires the matching group and `startSha`, a `finalSha` equal to the last commit, a `patchId`, non-empty `checks`, a `blockers` array and a valid `realWorldValidation.status`. It prints `publishable: false` for a blocked or failed validation or any blocker.
- `remote-import.mjs <input.json>` takes `{version:1, repo, startSha, branch, mailbox | range, identity:{name,email}, expectPatchId?, force?}`. It re-creates the worker's commits on `startSha` with Git plumbing under `identity`, so no remote author reaches the PR. It rejects a range that does not start at `startSha`, a merge commit, an existing branch (without `force`) and a patch-id that differs from `expectPatchId`. It runs no commit hooks: the worker ran them remotely.

Before the initial investigation and before pinning each new independent stack, the coordinator runs `batch-stack.mjs sync-base` with `{"version":1,"checkout":"/absolute/source/checkout","remote":"origin","targetBranch":"main"}`. Use the recorded target branch in `targetBranch`. Verify the remote identity before calling it. The helper fetches only `refs/heads/<target>` into `refs/remotes/<remote>/<target>`. It does not switch, merge, reset, or edit the source checkout, and it does not move any local branch. The state of the source checkout does not affect the result. Its `baseSha` is the SHA to pin and revalidate, and `remoteRef` names the updated remote-tracking ref. Create worktrees from `baseSha`, not from the local branch. Do not call it to change a base already pinned for an active stack.

Capture the snapshot command's JSON outside source before passing it to the unchanged scheduler CLI. Record its allocation output, policy window and displacement counters in the next coordinator `scheduler` event before dispatch. The ledger reconciles active/reserved/uncertain assignments into the snapshot; `otherOccupiedSlots` in the stored scheduling observations covers only workers outside the ledger, avoiding double counting.

In Plan Mode, issue collection and read-only verification are allowed. Keep the planning observations in chat or permitted scratch state; do not initialize an execution ledger, record execution events, acquire construction ownership, send execution START, or perform remote writes. A planning handoff may use an in-memory ledger-shaped planning document without persisting execution records.

## Shared authenticated requests

```json
{
  "version": 1,
  "statePath": "/batch/github.json",
  "host": "github.com",
  "endpoint": "/repos/owner/repository/issues",
  "method": "GET",
  "parameters": {"per_page": 100},
  "paginate": true,
  "resource": "core"
}
```

Invoke `github-request.mjs request input.json`. Supported methods are GET, POST, PUT, PATCH and DELETE. The endpoint is an API path, not a URL. The host determines the authenticated API origin, including enterprise REST and GraphQL prefixes. An optional `apiVersion` sets the API-version header and partitions cached representations. Pagination follows next links only on the same origin and endpoint; repeated links, unsafe links and page ceilings fail closed. `maxPages` defaults to 10000. Results retain individual pages and their revalidation status.

For GraphQL reads, use POST `/graphql`, `operation: "graphql-read"` and `body: {"query": "query ...", "variables": {}}`. Explicit query operations are required; mutation operations are rejected in read mode. GraphQL errors make the result incomplete. GraphQL cursor pagination remains caller-driven: call through the shared helper for each cursor, retain every page and mark the observation complete only after `hasNextPage` is false. GraphQL POST reads do not use REST representation caching. Other POST requests, including GraphQL mutations, follow write-attempt rules.

Authentication uses GH_TOKEN/GITHUB_TOKEN for github.com, GH_ENTERPRISE_TOKEN/GITHUB_ENTERPRISE_TOKEN for other hosts, or `gh auth token --hostname HOST`. Only a SHA-256 token namespace is stored; tokens and Authorization headers are never persisted or printed. This proves partitioning by the selected token, not the login behind that token. Required exact authenticated identity checks remain mandatory. Switching token namespace clears representations; no fallback namespace claims to identify a stored gh account.

GET reads always make a fresh network request, with If-None-Match or If-Modified-Since when an exact stored representation exists. A 304 reuses its exact text and page links. Missing representations reject 304. Cache keys contain host, token namespace, API version and canonical URL including parameters. There is no TTL shortcut for merge gates.

Requests acquire a batch-local queue lock for the entire bounded network operation. Busy/interrupted locks return incomplete without waiting. The queue lock is separate from ledger and stack locks. Resource cooldowns apply to primary limits; secondary limits pause the entire queue using Retry-After or a conservative bounded backoff. No helper sleeps through cooldowns or retries remote calls automatically.

Writes require a unique `attempt` and optional JSON `body`. Before sending, persist an uncertain attempt and evict all REST representations. Evict again after a response, including failures. Transport errors, 5xx responses and invalid response representations remain uncertain. A fresh response is marked `mutationResponseOnly`; it is not verified remote completion. An unknown prior write on the host blocks new writes until explicit reconciliation. Even a reconciled attempt ID cannot be resubmitted; a corrective retry uses a new ID after evidence and authorization checks.

Use `github-request.mjs control input.json` for:

- `action: "invalidate"`: clear REST representations, preserving attempts, cooldowns and ownership.
- `action: "observe-cli"`, `entryPoint`, optional `limited: true`: record direct CLI coverage gaps. A reported limit without headers pauses all resources conservatively; exact request count remains unknown.
- `action: "reconcile-write"`, `attempt`, `evidence`: retain the original result and add explicit reconciliation evidence. This does not retry the write or authorize a new one.

Direct gh/create-pr calls and gh-stack internal requests are not intercepted. Before such calls, run `github-request.mjs status input.json` to consult shared cooldown state and evict cache entries through `control invalidate`; invalidate again after every attempt and return missing-header limits to the helper. Unknown CLI outcomes also remain in the ledger under their assignment/operation owner. Adopting this helper does not replace existing skill authorization, stack locks or current-identity checks.

## Coordinator observations and dispatch

Use `batch-coordinator.mjs <observe|resume|prepare|start|wait> input.json` at safe boundaries. This local helper reuses the ledger validator, checkpoint planner, scheduler, worker settings and handoff renderer. It never reads GitHub, creates workers, sends messages, takes Git ownership or authorizes a merge. Adopt it for new assignments without restarting active actors; existing assignments without its preparation receipt keep the original handoff procedure. Legacy ledger/CLI schemas remain supported, and delegation still requires explicit safe-boundary activation.

### Observe and recover

`observe` takes `version: 1`, absolute `ledgerPath`, optional absolute `requestState` (defaults to `ledger.context.requestState`), and optional epoch-millisecond `at` (defaults to current time). It reads these files once, runs the existing planners, and saves `coordinator-cursor.json` and `coordinator-plan.json` beside the ledger under a short local lock. The plan file contains the full scheduler snapshot/result for machine consumers; follow `planEvidence` to persist policy/displacement fields without printing the graph. No ledger, scheduler, checkpoint or remote state is changed. Supply the shared request-state path; missing or invalid cooldown state defers remote allocation hints. A known cooldown defers remote hints conservatively across resources; independent local implementation can still be selected. Unknown writes remain visible for scoped reconciliation without globally blocking independent reads.

The result contains `mode`, `changed`, `changes` (assignments, stacks, tasks and changed control state), `nextCheckAt`, `waitMs`, `ledgerPath` and `cursorPath`. Control state includes scheduling errors, allocation and merge candidates, slot accounting, API cooldown/uncertain writes, due/full checkpoints and `remoteRefreshRunnable`. All are scheduling hints. `terminalAccountingCandidate` is only the existing checkpoint planner's hint; perform the full fresh terminal accounting before stopping. Never treat `complete: true` as complete remote coverage or merge permission.

`control.merger` reports whether a merger is active (`assignmentId`, `status`, `worker`), the next `taskId`, grant `generation` and stable `mergeOwner`, the merger queue's `due` stacks and its `finish` rule. `needed` is true in a delegated, unstopped batch after the first verified publication when no merger assignment is open and the finish rule does not allow finishing. In that case the plan's allocations include the `taskId` task in the maintenance lane ahead of every other lane. Start the merger for that task before other assignments.

Unchanged observations omit control state and return empty change maps. New completions/failures, heads, owners, unknown effects, changed review/check results and due deadlines produce changes; observation read timestamps alone do not. Follow returned `{path, field}` evidence pointers only for the needed decisions. Missing, corrupt, foreign or rolled-back cursors produce a recovery summary. `resume` always produces that summary, including original authorization, fixed-scope/context references, active assignments and stack ownership/effects. Read the referenced user constraints and required evidence before resuming work. Finished assignment histories, event bodies and full check logs stay in the ledger. Retain the latest control state between deltas; after compaction call `resume`, not a full-ledger dump. Existing `batch-ledger resume/snapshot` remain available for consumers that need their full schemas; redirect those to files.

### Handle worker completion

On a completion delivered in a new turn, run `resume` on the same ledger. Recover the assignment by its recorded worker identity. Verify the report and reconcile its effects. For an investigation with a coordinator START receipt, call `batch-coordinator.mjs complete-investigation input.json`.

Supply `version: 1`, absolute `ledgerPath`, `coordinator`, `expectedRevision`, ISO `at`, `assignmentId`, actual `worker`, and `evidence`. Give one `assessments` entry with `issueKey` and the normal assessment `value` for each assigned issue. Include confirmed ordinary `groups` and a refreshed `scheduler` snapshot when ready. A new implementation can be listed as a pending scheduler task. Before START, still pin and revalidate the fresh base, register the stack and meet the normal dispatch requirements. Split plans and other worker outcomes use their existing ledger procedures, followed by `observe`. If a report is incomplete, reconcile its outcome through the ordinary assignment procedure and reschedule the missing scope.

The helper atomically records assessments, confirmed groups, the released slot, and any updated scheduler state. It then returns the current observation. A repeated result with the same evidence and payload returns a fresh observation without another write. A conflicting result requires reconciliation. If the result unlocks independent implementation, dispatch it at the next safe boundary, even while another investigator is active.

Every observation returns `next.status` and `next.action`, including unchanged observations. Continue runnable work. Wait on the indicated worker or deadline when progress depends on it. A blocked result identifies the next reconciliation step. Refresh a missing schedule or fill missing issue coverage before deciding whether human input is required. A terminal candidate still requires fresh terminal accounting. It does not establish merge authority or successful completion of every issue.

### Prepare and START

Both commands take `version: 1`, `mode: "execution"`, stable `requestId`, absolute `ledgerPath`, recorded `coordinator`, `expectedRevision`, ISO `at`, `role` and a full renderer `assignment`. Supply `assignment.assignmentId` and the same exact `assignment.ledgerPath`. Use the usual role fields and evidence; do not invent a new abbreviated acceptance format.

- `read-start` is a read-only command for a prepared delegate with shared filesystem access. Its input is `{ "version": 1, "ledgerPath": "/absolute/ledger.json", "assignmentId": "..." }`. It reports `awaiting-start` while the assignment is reserved. It returns the rendered message only from a committed START receipt with matching worker identity, intact handoff, and current authorization. Inactive assignments and stopped management fail the command.

- `prepare` additionally takes the ordinary ledger `reservation`: id/taskId/role/lane, `status: "reserved"`, occupied slots, checkout as `worktree`, exact `startSha`, applicable stack/group IDs and execution facts, and matching complexity/reason. Its id must equal assignmentId. The worker is not yet set. Stack executors retain all existing branch, commit, coordination and coverage fields in the reservation. The helper checks the prospective ledger, packs long evidence, renders preparation, and commits the reservation only after successful validation.
- Create a worker, or reuse a reconciled worker with matching creation settings, with the returned `settings` and the text in `messagePath`'s `message` field. Pass a successfully created worker’s actual identity to `start`. Record uncertain creation outcomes through the existing ledger procedure and reconcile them before START. Preparation permits only read-only work.
- `start` takes the matching assignment with actual `worker`, exact checkout/SHA, and applicable `grantId`/`generation`. For delegated roles also supply the usual `grant` object. The helper requires the original reserved scope/settings, activates the actual assignment, validates the grant and START handoff, then saves these events atomically. A stopped/uncertain assignment or invalid evidence blocks this transition. Worktree creation and whole-stack reservation/claim remain in their existing authorized procedures.
- Send START through the runtime tool only after the helper succeeds. Record delivery and reconcile unknown effects as before. A successful local result does not prove message delivery or worker execution.

Results contain settings, assignment/revision, packed `handoffPath`, `messagePath`, evidence paths, `replayed` and `delivery`. Complete message text is saved as JSON, not printed. Identical retries recover the recorded receipt without adding events and return `delivery: "reconcile-before-send"`; inspect creation/delivery outcomes rather than spawning or messaging again. Conflicting request-ID reuse or changed handoff/message artifacts fail. A receipt for an advanced, stopped or terminal assignment cannot reactivate it. A rejected revision requires rereading current state; do not repeat an uncertain write with a new ID. Artifacts staged before a failed ledger commit have no authority. After interruption, reconcile any retained lock's owner with the existing procedure; never steal the lock.

### Merger queue

`batch-merger.mjs queue input.json` takes `version: 1`, absolute `ledgerPath` and optional epoch-millisecond `at`. It reads only the ledger and never reads GitHub, takes a token or authorizes a merge. For each ready stack that still has an open PR it returns `status`, `due`, `openPrs`, `mergeablePrCount`, `nextCheckAt`, `reason` and a `{path, field}` evidence pointer. It also returns `due` (stack IDs in processing order), `mergedStacks`, `buildingStacks`, `finish` (`allowed` and `reason`), `nextCheckAt` and `waitMs` (0 when work is due or finishing is allowed, otherwise at most 30 seconds).

- Statuses: `effects` (an unreconciled operation, alignment or retained effect that is not a verified auto-merge wait), `merged` (every layer observed as MERGED or CLOSED), `repairing` (an open repair assignment on the stack), `auto-merge-wait`, `blocked` (the latest observation has `blocked: true`) and `waiting`.
- A stack is due when it has effects, has no observation, has a ledger event about it that the merger did not write after its latest observation, or reached its observation's `nextCheckAt`. A missing `nextCheckAt` makes a waiting stack due, but not a blocked one. Repairing and merged stacks are never due. In the stopped state only effects and auto-merge waits are due.
- Order: effects first, then descending `mergeablePrCount`, then ledger stack order.
- `finish.allowed` is true only when implementation has ended, every stack is ready and every ready stack is merged; or when management is stopped or completed and no effect or auto-merge wait remains.

### Wait policy

`wait` takes `version: 1`, epoch-millisecond `at`, optional `nextCheckAt`, nonnegative `unchanged` count, `process` and `actionable` Booleans. It returns only `waitMs` and never waits itself. Process checks use 10 seconds initially, 20 seconds after one unchanged result, then at most 30 seconds. Reset after new output; stop polling on completion, failure or required input. Cap waits at the next relevant deadline. Use the runtime's supported interruptible tool; do not implement polling loops or schedules. A zero wait means collect due work, not busy-poll a process. A wait timeout alone does not authorize API reads or scheduling writes.

## Fixed issue collection

`collect-issues.mjs` takes `version`, `statePath`, `host`, `repository` (owner/name) and the exact `query`. The coordinator resolves natural language and confirms the mandatory repository/type/open qualifiers before calling it. The helper never rewrites Boolean grouping or narrows scope.

It uses authenticated `/search/issues`, every next page and a 100-result page size. A changing total, missing fields/pages, `incomplete_results`, more than 1000 results, or count mismatch blocks collection. It removes PR entries and deduplicates issues by host/repository/number while preserving first occurrence. Its `issues` array includes `key`, `number`, `url` and `canonicalOrder`; pass the complete result directly into ledger initialization as `selection`. A complete empty list ends the batch before initialization or dispatch.

For a Linear batch, `linear-issues.mjs collect` returns the same selection shape with `tracker: "linear"`; each issue also has `tracker`, `identifier` and `id`. The ledger accepts GitHub and Linear fixed issues; an absent `tracker` means GitHub. `linear-issues.mjs read` and `close` read issues and close already-resolved issues. See [Linear issue batches](linear.md) for inputs, results and authentication.

## Ledger and recovery

Successful `init/import/apply/submit/status/validate` CLI output contains only `version`, `complete: true`, `ledgerPath`, `revision`, `appliedEventIds`, and `changed` with issueIds/groupIds/stackIds/assignmentIds. Changed IDs describe the actual before/after transition; identical retries return the same applied IDs with no changed IDs and do not replay effects. Read-only status/validate have no applied or changed IDs. Initialization/import report created identities, not historical event bodies. Success is a local receipt, never GitHub completion evidence. Busy/blocked/error results and exit codes are unchanged.

Add `--full` to those commands only when a consumer needs the full ledger; redirect it to a file rather than echoing it in chat. Saved state and internal function returns are unchanged by default. `snapshot` and `resume` retain their original schemas; capture them to files for scheduler/recovery and read only needed fields. Do not infer missing state from the compact result.


Initialize with `version`, `batchId`, `coordinator`, exact `query`, complete `selection`, `repository` (host/owner/name), `baseBranch`, `remote`, `authorization` (original human request), and 40-character `inspectedSha`. The coordinator may retain original conditions, resolved author, concurrency, installed helper/state paths and capabilities in `context`. Preserve these facts in every subsequent handoff.

The ledger stores fixed issues, issue assessments, confirmed groups, pinned stacks/layers, original worker and integration-change check coverage, assignments/slots, publication records, checkpoint state, scheduling observations, maintenance registration and event history. It does not own actual Git or stack locks. An execution event has `id`, `expectedRevision`, ISO `at`, `type` and the following payload:

| Type | Payload and gate |
| --- | --- |
| `delegation-enable` / `delegation-grant` / `delegation-children` / `delegation-revoke` | Coordinator-only activation, exact actor/scope grants, pre-reserved repair child allocation and evidence-backed revocation; see delegation.md |
| `delegation-capacity` | Coordinator-only increase of the delegation capacity at the human's request: `capacity` greater than the current value and a `reason`; it moves the scheduler capacity with it and records `delegation.capacityHistory`. Run it through `delegation-capacity.mjs` |
| `operation` | Scoped id/kind/owner/headSha with uncertain before effects; progress retains token/command boundary; verified/rejected needs explicit reconciliation evidence |
| `assessment` | `issueKey`, `value` with classification (`already-closed`, `already-resolved`, `existing-pr`, `actionable`, `blocked`) and evidence; include acceptance, fix, estimates and blockers |
| `groups` | Complete initial `groups` array before construction; each group has id, issues (fixed keys), requires, confirmed=true, acceptance and dependencyEvidence |
| `group` | Add/update one confirmed `value` before that group belongs to a stack; preserve constructed and registered split group scopes |
| `split-plan` | Atomic coordinator-only registration of new `groups` and `splitPlans` keyed by fixed issue key; never replace assigned issues or existing groups |
| `stack` | `value` with id, phase=building, groups, empty layers, baseSha, worktree, fetchedAt, revalidationEvidence; retain pinned anchor and build-owner facts |
| `layer` | `stackId`, `value` with groupId, headSha, workerSha, requirementsSatisfied=true, checks, integrationChanged, integrationChecks when needed, realWorldValidation (`passed` at the covered SHA or `not-applicable` with a reason); only append or adapt an unpublished top layer |
| `publication-attempt` | `stackId`, `value` with operation id/status and worker details; preserve active/uncertain protection until verified or reconciled |
| `publication` | `stackId`, complete `verification` input described below; must match current integration prefix and all group issue references |
| `coordination` | `stackId`, `value` with freshly verified phase and evidence plus owner/token facts when applicable; records the existing coordination helper outcome |
| `build-repair-start` | Coordinator-only `stackId`, reserved repair `assignmentId`, published `pr`, `buildOwner`, evidence and verified `coordination` (phase building, mode reserved, owner/token); requires idle construction and a verified published prefix |
| `build-repair-result` | Coordinator-only `stackId`, `reconciled: true`, evidence, full-prefix publication `verification`, changed-layer `coverage` (groupId, oldParentSha, newParentSha, passing checks at new head), and returned build `coordination`; requires finished repair and known effects, retains original layer history and invalidates observations |
| `ready` | `stackId`, detachedSha and evidence of clean checkout/detach; requires every assigned group/layer verified and coordination phase ready |
| `assignment` | `value` with id, taskId, lane, status, slots, and actual worker/worktree/startSha before active/START; finished requires zero slots, verified outcome=succeeded/failed/cancelled and evidence |
| `scheduler` | `value` using scheduling.md's version-1 snapshot, refreshed observations, policy/displacement state and recorded output |
| `checkpoint` | `value` containing one action described below |
| `maintenance` | `value` with mode `batch`, `management: direct`, state `active`/`stopped`/`completed`, authorization and attempt records; no automationId is required |
| `stack-observation` | Ready stack's `stackId`, `value` with fresh evidence, outstandingEffects, alignmentPending, ownershipActive booleans and per-PR review/CI/merge/queue results; remote effect clearance requires reconciliation |
| `hold` / `resume-stack` | `stackId` and evidence; preserve construction work/protection, resume only after reconciliation |
| `closure` | `issueKey`, `value` with exact targetSha, commentUrl and requirement evidence; GitHub needs verified state=CLOSED and stateReason=COMPLETED, Linear needs state=completed and stateName from `linear-issues.mjs close` |
| `implementation-ended` | No active/uncertain construction assignment or building stack may remain; records final checkpoint |

Checks are `{command, status: "passed", sha}`. Original worker checks cover `workerSha`; changed integration checks cover `headSha`. Publication SHA does not extend worker coverage. `realWorldValidation` is `{status: "passed", sha, environment, evidence}`, where `sha` is `workerSha` or, for a changed integration, `headSha`, or `{status: "not-applicable", reason}`. New layers and publication of an unpublished layer reject the legacy `"not-performed"` value; already recorded legacy layers remain valid. Original exact starting SHA, commits/range, timing, the real-world validation result and mandatory command duration remain in the assigned records. Group dependency cycles, missing prerequisites, cross-stack edges and duplicated group membership reject events. Multiple groups may reference one issue only through a complete split plan.

`splitPlans` is optional in the ledger. Each entry has `groups` (at least two unique group IDs), `reason`, `coverageEvidence`, `completionGroup`, and nonempty `requirements`. Each requirement has a unique `id`, `acceptance`, and nonempty `groups` naming its owners. The coordinator must enumerate every original requirement and record evidence for coverage; the helper checks membership and mapping structure, not semantic completeness. Every participating group must own a requirement. The completion group must depend transitively or directly on all other parts. A stack containing any part must contain all parts. Register all involved new groups and split plans in one `split-plan` event before assignment. This event can run while unrelated stacks exist. Registered splits cannot be replaced by `group` or `groups` events; no migration rewrites old ledgers.

`groupReferences(ledger, groupId)` returns sorted `{closes, refs}` arrays of GitHub issue URLs and Linear identifiers. Unsplit issues and split issues owned by their completion group go in `closes`; other split issues go in `refs`. Use these lists when preparing publication. Rendered handoffs include applicable split plans and reference lists. Reports aggregate every participating group’s PR and check coverage before claiming complete publication or merging.

Repeated identical event IDs are idempotent; conflicting IDs, stale revisions and backward timestamps reject. Legacy apply remains coordinator-only. An explicitly enabled delegation grants role/stack-bound submit access; see [delegation](delegation.md). The helper serializes all writes, validates scoped event sequences and retains idempotent receipts. Coordinator-only events include activation/grants/child allocation/revocation, assessments/groups/split-plan/stacks, scheduler, closures, maintenance control state and implementation-ended. Unknown assignments cannot release slots without `reconciled: true` and `evidence`. A vanished worker is not reconciliation. Actual operation owner tokens remain in the coordination store, never fabricated by a ledger event.

Use `validate` before resume and `resume` for unresolved assignments, checkpoints, protected stacks and maintenance. `import ledger.json legacy.json` accepts only an explicitly validated version-1 ledger with complete mandatory fields/history; missing records return a recovery blocker without creating the destination. Convert legacy facts explicitly before import; never invent evidence. Existing ledgers are not overwritten. Busy or interrupted local locks must be inspected and reconciled after proving their owner stopped; helpers never steal locks automatically. Network I/O never runs under the ledger lock.

## Runtime and worker settings

Initialize `context.runtime` to `codex` or `claude-code`. Set `context.githubAccount` to `gh-bot-auth` when the coordinator's `gh-bot-auth activate` reported `active: true`, and `context.humanLogin` to the output of `gh-bot-auth whoami --human`; otherwise omit both or set `githubAccount` to `normal`. With `gh-bot-auth`, every rendered handoff tells the worker to register its own thread first and to use the human login instead of `@me`. The ledger, handoff renderer, publication recorder and stack submission share the runtime helper. Missing runtime in a legacy ledger means `codex`; unknown values fail. There is no runtime-switch event. Recovery retains the original runtime, and `resume` reports it.

`node /installed/slop-fix-batch/scripts/worker-settings.mjs <role> [--runtime codex|claude-code] [--complexity simple|standard]` returns native creation arguments. Omitted runtime means `codex` and omitted complexity means standard, preserving existing settings. Simple investigation/implementation changes only effort to medium. Other roles remain unchanged. Record explicit complexity and its reason before creation; the renderer uses that same choice and rejects START mismatches. Claude output contains `subagent_type`, `model` and `effort`. Use [runtime tools](runtimes.md) to apply them; optional handoff `runtime` must agree with the ledger.

## Publication verification

Input has `version`, `runtime`, `expected` and `observed`. Missing runtime means `codex`; new Claude observations must specify `claude-code`. `expected` contains `stackId`, selected `baseBranch` and the currently integrated `layers`. Each layer contains groupId, url, headRepository (host/owner/name), headBranch, headSha, baseBranch, baseSha, title, exact body and `closes` issue references, plus `refs` references for intermediate split issues (omitted means empty for legacy records). A reference is a GitHub issue URL or a Linear identifier. Bottom base must be the selected target; each later base branch/SHA must match the preceding layer.

`observed` contains the same stackId, ordered layers from authenticated PR/stack reads, and `complete: true`. For T3 Chat, register PRs with `link_pull_request` and verify them with `list_thread_pull_requests`. Set `attachmentComplete: true` only after that list confirms every expected PR, and put the verified URLs in `attachments`. These existing field names record thread links; they do not require `attach_artifact`. For Claude Code, require `attachmentStatus: "not-applicable"`, `attachments: []`, and no `attachmentComplete` field. These fields concern thread PR links, not GitHub body images. Every observed layer includes identity/content fields plus state=OPEN and isDraft=false. Capture the actual catalog-selected stack under its catalog token. For a single layer, supply the locally scoped stack identity and authenticated single-PR observation; do not claim native multi-PR membership. For multiple layers, include complete remote membership/order evidence.

Verification requires exact prefix length/order, identity and SHAs, exact recorded content, separate Closes and Refs lines for their respective expected issues (`Closes ENG-1` and `Ref ENG-1` for Linear), no closing keywords targeting intermediate split issues, no referenced-only Linear identifier in the title or head branch, and the runtime-specific attachment observation. Both staged `preparedPrefix` input and final publication input must match the ledger runtime; stack submission also checks this before external effects. Publication records retain `runtime` and `attachmentStatus`. The ledger verifies that the prefix and Closes/Refs lists match its groups and split plans, including staged publication references. Future groups have no participating layers. Verification failure blocks this stack; it never repairs content, runs integration tests or authorizes merging. Feed successful input into a ledger publication event after prefix submission and complete remote verification.

## Checkpoints and inventory

Store checkpoint/candidate state in the ledger using `checkpoint` events. The helper CLI's `plan` is read-only.

- `enqueue`: unique checkpoint id, reason, optional stackId and numeric epoch-ms at; marks the affected stack due immediately.
- `start`: passId, numeric at and exact captured `prs` URL array; consumes only then-pending events. One pass can be active.
- `finish`: matching passId, numeric at, `inventory` with complete and per-PR url/readComplete/state/headSha/baseSha/readAt (numeric epoch-ms within the pass), optional full=true with nextFullAt, and stack-to-epoch-ms `refresh` map. Full completeness requires exact captured membership; events received during the pass stay pending and their stacks remain immediately due.
- `invalidate`: stackId; marks inventory incomplete and existing candidates stale.
- `candidate`: queue=repair/merge, stackId, inspected prs, evidence/source and observation fields; candidates are hints only.

Run `plan` at safe boundaries to select full versus due targeted reads. Full inventory and targeted refreshes have separate deadlines. The direct coordinator consumes due work at safe boundaries; the helper does not schedule wakeups. A complete captured inventory still cannot establish coverage of newly published PRs; termination checks the current ledger set. Termination additionally requires implementation ended, all recorded PRs terminal, no pending checkpoints/pass, active/reserved/uncertain workers, protected construction, uncertain effects, outstanding ownership or unfinished alignment. Fresh whole-stack gates and ownership remain required for repairs and merges regardless of a plan result.

## Worker assignments and final report

`render-handoff.mjs handoff` takes version, explicit mode (`plan` or `execution`), role, phase (`prepare` or `start`), ledger and assignment. It renders compact labeled facts alongside role constraints, without repeating the complete assignment JSON. Do not execute read-only preparation as permission to implement or publish.

Long evidence uses assignment `evidenceRefs`: an array of `{path, fields, summary, sha256}`. `path` is an absolute regular JSON file inside the directory containing `ledgerPath` (or a subdirectory); symlinks must resolve inside that directory. `sha256` is the lowercase SHA-256 of the file's exact bytes. `fields` selects nonempty JSON keys to supply assignment evidence; the renderer verifies the digest, data and required role constraints before prepare or START. Workers read those fields in full before acting. `summary` is a short description, not completion evidence. Inline/ref conflicts, duplicate fields, missing/changed files and unresolved placeholders fail closed.

Referenceable fields are investigationEvidence, preparationFindings, priorFindings, observations, observationEvidence, checks, integrationChecks, prerequisiteChecks, dependencyEvidence, estimateEvidence, timingEvidence, diffSummary, publicationEvidence and findings. Keep authorization, identity, acceptance, scope, SHA, checkout, commands, complexity/reason and grants inline. Referenceable inline values longer than 1,200 characters require files; the renderer rejects them rather than truncating. Existing shorter inline evidence remains supported. Run `render-handoff.mjs pack <full-input.json>` to move long referenceable values into content-addressed evidence JSON, compute their digests, validate the complete handoff and save a compact input in the batch directory. It returns only version/complete/handoffPath/evidencePaths; render the returned handoffPath. Original input and ledger stay unchanged. Existing references are checked and preserved. It creates scratch evidence/input files, never execution state or authority; in Plan Mode use only permitted planning scratch paths. Invalid input may leave an unused evidence file, but never a successful handoff receipt. Complete results stay in batch files; messages report new facts, changes, coverage and blockers with their result path.

All assignments require scope, repositoryInstructions, concurrency, estimateEvidence, and absolute requestHelper/requestState/schedulerHelper/timingState/ledgerPath. Investigation/preparation/implementation/publication/stack-execution require checkout, inspectedSha and fixed-list issueKeys. Inventory, the merger and delegated maintenance also carry their recorded checkout/startSha for START identity checks. Group roles require stackId, groupId, acceptance, integrationWorktree and dependencyEvidence.

Implementation additionally requires startSha, branch, prerequisiteChecks, checkCommands, explicit repositoryCheckCommands (empty only when none are required), and requiredExecutionTimes (or explicit none). Publication additionally requires headSha/baseSha/headBranch/baseBranch, absolute createPrSkill, original passing checks, all group issue URLs as closes, integrationChanged and any passing integrationChecks, and the realWorldValidation result from the implementation handoff. Retain diff, remote, recorded PR, layer position and frozen ownership in the assignment. Maintenance and merger assignments require absolute batchSkill (the installed slop-fix-batch SKILL.md), batchReference (its internal references/batch-maintenance.md), coordinationRoot, and capacityAccounting; include scheduler allocations, checkpoint state and original conditional merge authorization from the ledger. A merger additionally requires absolute mergerHelper and mergeSkill paths and the stable mergeOwner, and renders only for a delegated ledger.

Child execution START requires assignmentId and actual worker matching the persisted reserved/active ledger assignment. Non-maintenance checkout and implementation starting SHA must match. Legacy coordinator-owned maintenance START requires worker equal to the ledger coordinator and an existing verified ready handoff; it allocates no child slot. Delegated stack-execution/merger/maintenance/inventory START instead requires an active matching grant, generation, assignment, actual worker, checkout and starting SHA; a merger START also requires the recorded mergeOwner. Those actors each occupy a real slot. Stack executors use the integration checkout; implementation workers must use a separate checkout. Include assigned issue evidence, prerequisite integration coverage and preparation findings. Stack-execution additionally requires the resolved coordination/build owner, exact returned commits/original worker checks, integration-change commands and installed stack/create-pr paths; see delegation.md. Missing mandatory fields, ambiguous SHAs/paths and unresolved placeholders reject rendering. Plan Mode renders only read-only investigation/preparation. The coordinator retains grouping, global allocation and product judgment. Assigned stack actors judge in-scope conflict adaptation/evidence and record outcomes without stage-by-stage coordinator approval.

`report` prints every fixed issue, group, stack/layer, actual publication/verified closure/recorded merge outcome, original check commands and covered SHAs, integration-change coverage, blockers, bottom-to-top PR order, pinned base, integration tip and worktree. It retains maintenance registration/outcomes without treating opened or queued PRs as merged. Include the actual ledger path from context and any additional repository-specific evidence in the final response. Local fixture results are not live GitHub validation.

## Skill maintenance checks

After changing runtime behavior, run `node --test skills/slop-fix-batch/scripts/*.test.mjs` from the source repository. Tests use local temporary worktrees and simulated GitHub responses; they do not run a live batch.

Run `python3 skills/slop-fix-batch/scripts/validate-skill.py` and `python3 -m unittest discover -s skills/slop-fix-batch/scripts -p 'test_*.py'` to validate metadata, relative references and dependency copying. These maintenance checks require PyYAML. The provider skill-creator quick validator currently rejects Claude's `disable-model-invocation` extension; do not remove explicit invocation control to satisfy that older allowed-key list. This skill's validator checks both runtime invocation policies and fails on unsupported metadata.

`python3 skills/slop-fix-batch/scripts/prepare-claude-skills.py <destination>` copies the six required sibling skills into an explicitly selected Claude skills directory. It checks all source dependencies and destination collisions before copying, refuses existing entries (including dangling links), and never changes runtime settings. On I/O failure inspect partial copies before retrying; it does not delete them. This is an installation command, not a batch preflight step. Do not install merely to edit or validate the skill; tests use temporary directories.

### Building-prefix repair handoff

Use the shared repair-pr coordination helper's `suspend-build` and `resume-build` contracts in [stack coordination](../../repair-pr/references/stack-coordination.md). Only the coordinator records build-repair events; a repair child returns evidence. Building phase never authorizes merging. Optional coordination plan input `safeBuildingStackIds` lists only currently idle, completely verified registered prefixes; returned candidates still require fresh handoff proof.

`render-handoff` supports role `repair` with exact `prUrl`, `stackId`, `startSha`, installed absolute `repairSkill`/`coordinationHelper`, `reservationOwner`/`reservationToken`, standard fixed-list context and persisted assignment identity. A building repair START must match `build-repair-start`. For completed work whose required prerequisites changed or whose old prerequisite ancestry was rewritten, the executor assignment carries `prerequisiteRevalidation: {oldStartSha, newStartSha, integrationChanged: true, evidence}`; the newStartSha must equal the current repaired tip, and changed integration still requires actual passing checks before publication.

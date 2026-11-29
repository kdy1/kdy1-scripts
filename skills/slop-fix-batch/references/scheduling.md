# Batch scheduling and timing helper

Read this reference before the first execution allocation and reuse it in batch maintenance. Plan Mode may use `plan` with a planning snapshot; do not record execution events or create execution ownership in that mode. Skill editing does not start a batch.

Use `scripts/batch-scheduler.mjs` with Node.js. The coordinator supplies normalized facts, calls the helper at real allocation boundaries, and persists its output in the external batch ledger before dispatch. The helper has no GitHub, Git, agent or automation access. Its queue order and timing state never authorize mutations, prove passing gates, or replace `stack-coordination.mjs` locks. Keep fresh identity, scope, validation, whole-stack ownership and merge gates in their existing workflows. Ordinary workers return facts; granted execution actors submit scoped progress directly to the ledger. The coordinator owns timing-state recording and global scheduling decisions.

## Ledger connection

Use `batch-coordinator.mjs observe` at real allocation boundaries; see the [coordinator contract](helpers.md#coordinator-observations-and-dispatch). It reads persisted scheduling observations, calls `schedulingSnapshot` and the unchanged scheduler `plan`, and emits only changed state and selected candidates. A wait timeout with unchanged facts and no due deadline creates no scheduling event. Store changed normalized facts through the existing coordinator `scheduler` event; persist selected plan results, policy windows and displaced counters before dispatch. Read those fields from the returned `planEvidence` file; the combined helper already saved the full snapshot/plan without printing it. The helper does not invent eligibility or replace ownership/fresh gates. Slot accounting includes active/reserved/uncertain and nested assignments; `otherOccupiedSlots` records only non-ledger occupancy.

## Estimate the path to the last merge

Optimize the time until every intended PR is verified merged. Record blocked or closed-unmerged PRs honestly; do not count them as merged to meet the objective. Model remaining investigation, implementation with worker checks, integration/publication, external CI/review, verified repair/alignment when needed, and merge/result verification as separate graph tasks. There is no cumulative-tip validation stage. Use confirmed edges only. Preserve group dependencies and the requirement that all assigned groups finish before a stack's ready handoff. A stack merge/result task must depend on all necessary publications and external gates. Do not add a repair task without an observed repair signal; an uncertain repair allowance belongs in estimate evidence, not an invented dependency.

CI/review for an early PR can overlap later implementation. Represent parallel stages as branches joining at the ready/merge barrier, rather than adding every stage duration serially. A dependent implementation needs its prerequisite integrated with passing worker checks; it need not wait for that prerequisite's publication or CI. Runtime eligibility still requires its assigned exact prerequisite SHA. Do not preassign a total integration order to make a scheduling graph; add actual integration/publication ordering as it becomes known.

Use observed remaining milliseconds when supported by similar completed tasks or current run timing; record the source and uncertainty. Otherwise use short/medium/long estimates; do not ask every investigator to invent estimates for unobserved external stages. The helper maps these to 1/3/9 minute heuristic weights and defaults unknown estimates to medium. These are ranking weights, not promised completion times. An active/waiting task's estimate is its remaining time, not elapsed plus full original duration. Completed stages cost zero. The helper takes the longest downstream path and counts each unfinished downstream stage once; it does not sum parallel branches. Blocked/external stages contribute latency estimates without becoming dispatchable or reserving slots.

Within merge and maintenance lanes, sort by descending `mergeablePrCount` first and use the following existing order only for ties. In other lanes, keep the existing order: explicit human priority, then longer remaining path to merge, more unfinished downstream stages, lower own cost, completion-report order when applicable, and canonical issue order. Publication keeps whole-stack completion priority after explicit human priority; repair keeps complete-stack unblocking and lowest-layer priority. Legacy coordinator-owned merge candidates are drained before slot allocation. In delegated mode, the merger consumes one actual slot for the whole batch and is selected first: `batch-coordinator.mjs observe` adds its task to the plan when `control.merger.needed` is true. Candidates never authorize merging. Before each new assignment at a safe boundary, check ready stacks for due gates, merges and result verification. Do not wait for a full inventory, other worker results or a delayed refresh. Allocate the merger (or legacy maintenance) → confirmed merge-blocking repair → other repair → publication → implementation/inventory/investigation/preparation. The one-slot progress exception after two consecutive repair-displaced boundaries may precede other repairs, but never maintenance or confirmed merge-blocking repairs. External CI/review waits alone do not prevent independent implementation with available slots. Only the coordinator allocates returned repair suggestions. A maintenance actor spawns only explicitly coordinator-reserved children; a single-slot signal job returns its slot for direct repair dispatch. Human-specific allocations are applied before the snapshot: account reserved capacity in `otherOccupiedSlots` and exclude jobs outside the allowed allocations. Never interrupt active work to follow a new plan.

## Mergeable PR count

The coordinator supplies `mergeablePrCount` for merge candidates and maintenance tasks from complete observations of a ready stack. Count all remaining open PRs when the whole stack passes the existing merge gates. Under **Merge below a confirmed conflict**, count only the contiguous passing lower prefix allowed by that procedure, not the full stack or passing PRs above a blocker. Exclude already-merged PRs and standalone auto-merge candidates whose CI is still pending. If no merge range is supported by complete observations, use zero; do not infer a count from total stack size.

The field is an optional nonnegative safe integer; omission means zero for older snapshots. Recompute it when observations change and reset it to zero when its evidence is invalidated. Persist the count with the candidate's observation evidence and copy it into the scheduling task. Both legacy `mergeCandidates` and delegated maintenance allocations use descending count before existing tie-breakers. A count is a selection hint only: eligibility, capacity, ownership, recovery of pending effects, and fresh whole-stack gates still apply. Do not wait for a full inventory merely to compare candidates or interrupt active work to change the order.

## Device resource capacity

Before you activate delegation and set its capacity, and again at each allocation boundary before a new dispatch, run `node /installed/slop-fix-batch/scripts/device-resources.mjs`. It reports the CPU count, the load average, an idle-CPU estimate and the available memory. It does not choose a number. Other agent sessions, builds and tests on the device are load: use only the resources that remain.

- Select the capacity that the remaining resources can run. Each worker can start builds, tests and language servers, and too many workers at the same time can use all the memory or CPU and stop the device. Heavy work (a large build or a full test suite) needs fewer concurrent workers than light work (investigation, reading code or a review).
- An explicit human limit or the actual runtime capacity stays binding when it is smaller. Device resources never increase a limit.
- Record the measurement, the per-worker resource estimate and the reason for the selected capacity in ledger context.
- Capacity is fixed when delegation activates; only a human request can raise it, through `delegation-capacity.mjs`. When a later measurement shows less headroom (for example, other sessions started, memory is low, or the load is above the CPU count), do not dispatch new work into that shortfall: count it in `otherOccupiedSlots` until a later measurement shows recovery. Never stop active workers for this.
- When the resources are not sufficient for all eligible jobs, dispatch them in batches. The scheduler selects the next jobs when slots return.
- Count the load that the workers themselves create (parallel builds and test suites). A saturated device makes tests flaky and slows every worker. See [operational lessons](operational-lessons.md#delegation-capacity).
- If the remaining resources cannot run two workers, delegated execution cannot start. Tell the human and wait for resources or a human decision.

## Adaptive publication ceiling

An explicit positive human limit is fixed; it is no longer restricted to two through four. Without one, start at three and persist the measured ceiling. Increase by one at an allocation boundary only after at least three successful verified publications since the last adjustment, a larger independent-stack backlog, spare runtime capacity and device headroom under [device resource capacity](#device-resource-capacity), and a healthy observation window. Healthy means no shared API limit/unknown publication outcome, and no increase in publication service or catalog-wait time relative to a comparable earlier window. Do not mark a window healthy without timing and API evidence. Service time includes the executor's entire integration, publication, catalog/submission and verification tail. Record catalog contention separately; do not claim throughput improvement from PR creation alone.

On observed API pressure or increasing catalog/service time, halve the ceiling, with a minimum of one. Consume each pressure observation only once and reset the completed-publication window after an adjustment; do not repeatedly shrink or grow from the same evidence. A shared cooldown pauses new publication dispatch, including under a human limit, and keeps its previous ceiling. All remote workflows still honor the shared API budget. Unknown outcomes retain their slot and same-stack exclusion until reconciled. Lower ceilings never stop active publishers. Repair allocations, actual shared capacity and one-publication-per-stack remain binding. Fewer available jobs reduce actual dispatch without creating idle reservations.

## Scheduling snapshot

Store the snapshot outside tracked source and pass its absolute path:

```sh
node /absolute/skill/path/scripts/batch-scheduler.mjs plan /absolute/batch/scheduling.json
```

The schema is version 1:

```json
{
  "version": 1,
  "capacity": 8,
  "otherOccupiedSlots": 1,
  "boundary": 12,
  "publicationPolicy": {
    "previousCeiling": 3,
    "completedSinceAdjustment": 3,
    "healthy": true,
    "pressure": false,
    "cooldown": false
  },
  "displaced": {},
  "tasks": [
    {"id":"a:publish","stack":"a","lane":"publication","status":"pending","eligible":true,"requires":[],"estimate":"short","finishesStack":true,"canonicalOrder":0},
    {"id":"a:ci","stack":"a","lane":"external","status":"waiting","eligible":false,"requires":["a:publish"],"estimate":"long"},
    {"id":"a:merge","stack":"a","lane":"merge","status":"pending","eligible":false,"requires":["a:ci"],"estimate":"short"}
  ]
}
```

- Every task needs a unique `id`, `stack`, `lane`, `status`, explicit Boolean `eligible`, and `requires` array. Lanes are merge, maintenance, repair, publication, implementation, inventory, investigation, preparation, external. Stack execution (integration through prefix publication/verification) uses publication, never an extra publisher slot. Maintenance covers targeted gates/merges and inventory covers one global captured read pass. Statuses are pending, waiting, active, reserved, uncertain, done, blocked. Missing dependencies or cycles reject the snapshot; do not repair them by dropping jobs.
- `eligible` is a coordinator observation, never a helper gate decision. Only pending tasks with all prerequisite tasks done can be selected. External tasks are never eligible. Active/reserved/uncertain workers need `slots`, including nested reservations. Pending CI/review with no executing actor uses external tasks. Legacy merge scheduling hints do not occupy slots; executing delegated gate/merge actors must use maintenance with a real slot. A pending/uncertain operation retains its actor assignment and protection until effects are reconciled; do not hide it as a free merge hint. Each proposed new assignment consumes one slot; reconcile any nested requirement before starting it. `otherOccupiedSlots` covers workers/reservations absent from this graph, counted once.
- Optional ranking fields are `mergeablePrCount` (defined above), `remainingMs` with nonempty `estimateEvidence`, `estimate`, numeric `priority` (larger first), `completionOrder`, `canonicalOrder`, `finishesStack`, `unblocksMerge`, and `layer`. Set `unblocksMerge: true` only for a confirmed merge blocker in a complete, publication-verified ready stack; pending CI/review or incomplete construction does not qualify. These repairs precede the construction progress exception. Encode only the currently eligible lowest signaled repair per stack. A verified published building-prefix repair is eligible at an idle construction boundary via the coordinator’s build handoff; use lane repair and `unblocksMerge: false`, not a ready-stack maintenance job. Active/reserved/uncertain maintenance/repair/publication entries protect their entire stack from another such assignment. Real coordination ownership can exclude more work.
- Carry forward returned `displaced`, advance `boundary` only at a real allocation boundary, and persist the returned `publicationPolicy.ceiling` as `previousCeiling`. If `resetSamples` is true, reset the observation window/counters and record the evidence consumed. Count successful prefix-verified publication completion, not merely a PR creation response. Persist ranked paths, estimates and reasons, queue sizes, accounting, unused reasons and explicit human overrides. Helper failure blocks new allocations from that snapshot, not independent known merge recovery.
- Returned `mergeCandidates` are hints only. Maintenance still performs fresh whole-stack gates under its edit token. Never dispatch a repair from construction or merge based on this file alone.

## Durable timing transitions

Record investigation, implementation/checks, publication, repair/alignment, CI/review wait, catalog wait, merge request and merge verification timing. Use separate attempt IDs on retries. Keep task/stack/PR/head identity and estimate evidence in the ledger. Record verified milestones and remaining blockers; a submitted merge is not completion.

```sh
node /absolute/skill/path/scripts/batch-scheduler.mjs record /absolute/batch/event.json /absolute/batch/timing.json
```

An event has `id` (idempotency key), `attempt`, `type`, and ISO timestamp `at`. A `started` event also needs `task` and `lane`. Later types are `waiting` with a concrete `reason`, `resumed`, `uncertain`, or `finished` with verified `outcome` succeeded/failed/cancelled. To leave uncertain state, supply `reconciled: true` and `evidence` identifying the actual reconciliation. Identical event retries are idempotent; conflicting duplicates, backward time, missing attempts and post-terminal transitions fail. Unknown effects cannot be marked finished merely because a worker disappeared.

`record` serializes local timing-state transitions with a directory lock and atomic file replacement. Busy/interrupted locks fail closed; inspect their owner and reconcile before retrying, never steal them automatically. This timing lock is separate from Git/stack and ledger ownership. It is released before network operations. Copy the successful timing milestone into the ledger; recover a timing-write/ledger-write interruption by its event ID before dispatch. Use measured elapsed and reasoned wait durations to revise later estimates and publication windows. Report the longest observed path and dominant waits at batch completion. Testing this helper is local scheduling validation, not live GitHub validation.

## Delegated runtime accounting

Reserve the merger before any repair/publication allocation whenever `control.merger.needed` is true. It keeps that slot while it waits for CI/review; this is the only actor that keeps a slot to wait. Delegation capacity must be at least two so that construction keeps a slot. Legacy per-stack maintenance actors are reserved only for independently eligible targeted gate/merge work; waiting review/CI, cooldown and contended stacks do not receive idle reservations. One active inventory actor can observe all assigned stacks but never gates a targeted ready-stack assignment. The scheduler selects implementation, inventory, investigation and preparation after construction publication. Other bounded actors return after a known result so that construction, inventory and direct repair can continue. No actor spawns a child until its extra slot is reserved in the ledger.

Reservations, START, unknown creations and nested repairs all count in batch-ledger snapshots. Declared capacity and the scheduler must match activated delegation capacity; the ledger rejects over-allocation even when reservations are absent from the task graph. Root-approved child allocations may be recorded as explicit overrides with reason; they add no capacity. Do not silently release an uncertain actor or mint a child assignment in a worker.

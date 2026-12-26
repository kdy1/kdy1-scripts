# CI tasks

The rules in [SKILL.md](../SKILL.md) apply to every task.

## Green default branch

`main-status` gives the newest success or failure of each workflow and event on
the default branch, and the failing checks of other apps on its head
(`redExternal`). For a red workflow, `lastGreenSha` and `firstRedSha` give the
range that broke it.

1. Confirm that each `red` item still applies. An old run can be red because
   the workflow does not run for that event now, or because later commits did
   not touch its paths. Look at `createdAt` and the workflow file.
2. Read the log of the failed job (`gh run view <runId> --log-failed`), and
   find the root cause in the commits of the range. If the job passes and fails
   on the same commit, it belongs to [Flaky CI](#flaky-ci).
3. Reproduce the failure locally when possible. Fix the code, the test, or the
   workflow, whichever is wrong. Then run the same command again.
4. Report a cause that is outside the repository, for example an expired
   secret, a service outage, or a missing permission, with the exact action
   that the human must do.

## Flaky CI

`flakes` of `ci-history` lists the jobs that failed and passed on the same
code: attempts of one run, or runs of one commit on a branch. This is evidence,
not a cause.

- Read the failed logs of several `examples`
  (`gh api repos/<repo>/actions/jobs/<jobId>/logs`). Group them by root cause,
  not by job.
- Find the cause, for example a race, a fixed port, shared state, test order,
  time, or a network download. Reproduce it when possible: repeat the test many
  times, in parallel, or in random order.
- Fix the cause. A longer time limit is a fix only when the log shows slow but
  correct progress. A retry is a fix only for a network step that the
  repository does not control, and only on that step.
- Run the test repeatedly after the fix, often enough that the old failure rate
  would have shown the failure. Give the number of runs in the pull request.
- If you cannot find the cause, report the job, its failures, and the evidence.
  Do not disable the test.

## CI time

`workflows` of `ci-history` gives, for successful first attempts, the median
wall time, the total job time, and for each job its median time, its queue
time, its slowest steps, and `finishedLast`: how often it decided the wall
time. Examine the slowest `push` and `pull_request` workflows.

Apply only **obvious** optimizations. All of these must be true:

- The measured times show the waste, and the change removes a clear part of the
  wall time or of the total job time.
- The same checks run on the same inputs, and give the same confidence.
- The change is small and does not need a new paid service or larger runners.

Examples: a dependency or build cache that is missing or never hits, the same
build or install done two times, a job that waits for a job that it does not
need, a full clone where a shallow one is sufficient, old runs of a pull
request that nothing cancels, or a workflow that runs two times for one commit.
A faster job that never finishes last saves job time, not wall time.

Keep these in mind: a renamed job breaks required checks that use the old
name; a skipped required workflow can block pull requests forever; canceled
runs are wrong for the default branch and for releases. Pin new actions as the
repository pins its other actions.

Write the measured times before the change in the pull request. After its CI
ran, compare the times. A cache shows its effect only from the second run. If
the change does not help, revert it.

## Job selection

Do this only when the repository selects CI jobs or tests from the changed
files. `job-selection` lists the lines of `.github` that can do so in `rules`.
If the list is empty, look also for a selection script that a workflow calls.
If there is none, this task finds nothing to do.

The helper compares recent merged pull requests with their jobs:

- `missed`: the job failed on the default branch after the merge, and the pull
  request did not run it. This is the strongest evidence of a missing job. Read
  the log: the failure can also be a flake or come from another commit.
- `ran`, `skipped`, and `absent` (its workflow or matrix entry did not start)
  show which jobs each set of `files` started.

Then examine the rules themselves:

1. For each job, find everything that it reads: the packages that it builds,
   their dependencies inside the repository, and shared inputs such as
   lockfiles, toolchain files, root configuration, build scripts, fixtures,
   generated sources, and the workflow itself. Get the package graph from the
   build tool (for example `cargo metadata` or the workspace graph), not from
   directory names.
2. Compare this list with the rule. Run the selection script locally with
   sample changes when the repository has one.
3. **A missing job:** add the missing input to the rule.
4. **An unnecessary job:** remove an input only when you proved that the job
   does not read it, directly or through a dependency. A missing job is much
   worse than an unnecessary one. If you are not sure, let the job run.

A change to the workflow, the selection script, or the toolchain must start all
jobs that depend on it. A run on the default branch or in the merge queue must
not depend on a guess that no other run checks. If a required check can be
skipped, make sure that GitHub still gets a result for it: a workflow that a
`paths` filter stops never reports, and blocks the pull request.

In the pull request, give a table of sample changes with the jobs before and
after.

## Workflow permissions

`workflows` examines each workflow and composite action of the checkout. If
`zizmor` is installed, run it too. Its findings are also candidates.

**Permissions.** Look at `jobsWithoutPermissions` (they get
`defaultPermissions` of the repository), `workflowWrites` (every job gets
them), and `jobWrites`.

- Find what each job needs from its steps: the documentation of its actions,
  its `gh` and `git` commands, and its API calls. Then give the workflow
  `permissions: {}` or `contents: read`, and give each job only its own scopes.
- A job with a `permissions` block has no access that the block does not name.
  For example, a checkout of a private repository needs `contents: read`. A
  called workflow cannot get more than its caller.
- The setting `defaultPermissions` belongs to an administrator. Report `write`,
  and do not change it.

**Actions.** `unpinned` lists each action whose reference is not a full commit
SHA, with the `commit` that the reference points to now. Pin it as
`owner/action@<commit> # <version>`. Use the exact version tag of that commit
in the comment. Some references are also an input, for example
`dtolnay/rust-toolchain@stable`: then pass the value explicitly. Check that
Renovate or Dependabot updates the pinned actions, so that they do not become
old.

**Secrets.** `secrets` gives the place of each use. Move a secret from
`workflow-env` or `job-env` to the step that needs it. Replace `secrets:
inherit` with the secrets that the called workflow reads. Remove a secret that
nothing reads.

Pull requests do not run release, deployment, and scheduled workflows. Change
one of these only when the documentation of its actions gives the exact
permissions, and tell the human which workflows no run tested.

`triggersWithSecrets` names triggers that give secrets or write access to runs
that outsiders start. If such a run executes code or inserts text of a pull
request, it can be a vulnerability. Tell the human first, in the chat. Do not
describe an attack in a public pull request, commit, or issue.

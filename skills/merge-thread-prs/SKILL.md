---
name: merge-thread-prs
description: "For each open pull request that is linked to the current thread, merge it when Codex gave it a +1, CodSpeed (when the repository has it) shows no regression or only small regressions that the overall improvement outweighs, every required check passed, and it has no merge conflict. Otherwise invoke $repair-pr on it. Use only when a human explicitly invokes $merge-thread-prs or /merge-thread-prs."
argument-hint: "[dry run]"
disable-model-invocation: true
---

# Merge Thread PRs

Merge the good pull requests of the current thread, and invoke `$repair-pr`
for each of the others. Do this one time, and report the results.

## Authorization

Start only when a human invokes this skill directly. Do not start it from
another skill, an agent, a schedule, or an automation. The invocation
authorizes these actions on the pull requests of the thread, and no others:

- Merge each pull request that the [check](#check-the-pull-requests) marks as
  `merge`, through `$merge-pr`.
- Invoke `$repair-pr` on each pull request that the check marks as `repair`.

Do not ask for a confirmation again. When the human asks for a dry run, or
only for a list, run the check and report. Do not merge or repair.

This is a one-time run. Do not wait for checks, reviews, or bots, do not
poll, and do not schedule a later run. A pull request that is not ready now
gets `$repair-pr` or is reported, and the next run can handle it.

## Find the pull requests of the thread

- In T3 Code, call `list_thread_pull_requests`. The targets are the pull
  requests that it returns.
- Outside T3 Code, the targets are the pull requests that this conversation
  created or linked. If there are none, ask the human for the pull request
  URLs.

Do not add other pull requests, for example other pull requests of the same
author or the same repository. If the thread has no pull request, report
that and stop.

## Check the pull requests

Replace `<SKILL_DIR>` with the absolute path of this skill's directory. Give
the URL of each target:

```sh
node <SKILL_DIR>/scripts/merge-thread-prs.mjs check <PR_URL>...
```

The script only reads. It checks these conditions on the head commit of each
open pull request:

- **codex**: `chatgpt-codex-connector[bot]` put a +1 reaction on the pull
  request, and its review state says that Codex completed the review of the
  head commit with no unresolved findings. A +1 for an older commit does not
  count.
- **codspeed**: When the repository has CodSpeed (a workflow mentions
  CodSpeed, or CodSpeed reported on the head commit), the CodSpeed result
  shows no regressed benchmark, or the agent accepted the regressions (see
  [Review the CodSpeed regressions](#review-the-codspeed-regressions)). A
  running analysis fails. When CodSpeed did not run because its jobs were
  skipped, the condition passes. When the repository has no CodSpeed, the
  condition passes.
- **ci**: Every check that the base branch requires (branch protection or
  rulesets) completed with success, neutral, or skipped. A required check
  that is running or did not report fails. Checks that are not required are
  ignored.
- **conflict**: GitHub reports no merge conflict. When GitHub did not compute
  the merge state after a few tries, the condition fails.

The script prints one JSON object. `byVerdict` groups the URLs by verdict.
Each item of `pullRequests` has `verdict`, `reasons`, `headSha`, and `checks`
with `ok` and `detail` for each condition:

| Verdict | Meaning | Action |
| --- | --- | --- |
| `merge` | All conditions pass, and the pull request is ready and targets the default branch. | [Merge](#merge) |
| `review_codspeed` | Only the codspeed condition fails, and CodSpeed lists every regressed benchmark. | [Review the CodSpeed regressions](#review-the-codspeed-regressions) |
| `repair` | At least one condition fails. | [Repair](#repair) |
| `hold` | All conditions pass, but the pull request is a draft, or its base is not the default branch (an upper stack layer). | Report |
| `skip` | The pull request is merged or closed. | Report |
| `error` | A query for this pull request failed. | Report the error |

Exit code 0 means that every pull request was evaluated. Exit code 1 means
that at least one pull request has the `error` verdict. Exit code 2 means
that the arguments are wrong. Do not decide a verdict in another way, and do
not merge a pull request that the script did not mark as `merge`.

## Review the CodSpeed regressions

For each pull request with `review_codspeed`, read its `codspeedReview`:
`title` (the overall result, for example "improve performance by 12%"),
`regressions` and `improvements` (each benchmark with `name`, `base`, `head`,
and `change`), `regressedCount`, `improvedCount`, `improvementsComplete`,
`warnings`, and `link`. Open the link when you need more data.

Accept the regressions only when the overall improvement is large enough that
the regressions are acceptable:

- The improvements are clearly larger than the regressions, in the number of
  benchmarks and in their size. The overall CodSpeed result is an
  improvement.
- Each regression is small, for example a few percent. A large regression
  of one benchmark is not acceptable, even when many benchmarks improve.
- If `improvementsComplete` is false, use the overall result and the link to
  find the size of the improvements.
- If you are not sure, do not accept. CodSpeed warnings, for example
  "different hardware", do not make a regression acceptable.

Record your decision and a short reason for each pull request. Do not ask the
human to confirm it.

Then run the check again with all targets, and with one `--accept-codspeed`
option for each pull request whose regressions you accepted:

```sh
node <SKILL_DIR>/scripts/merge-thread-prs.mjs check --accept-codspeed <key> <PR_URL>...
```

Use only the `key` of `codspeedReview` from this run. The key changes when the
head commit or the regressed benchmarks change. If `codspeedReview.accepted`
is false or the key is in `unmatchedAcceptKeys`, the pull request changed:
use its new verdict. Use the verdicts of this second check. A pull request
whose regressions you did not accept has the verdict `review_codspeed`:
treat it as `repair`.

## Merge

Merge each pull request with the verdict `merge`, one at a time, in the order
of the output. For each one, invoke `$merge-pr` (in Claude Code, the `Skill`
tool with `merge-pr`) as a handoff with these constraints:

- The target is that one pull request URL.
- This skill owns the readiness checks. Pass `--match-head-commit <headSha>`
  with the `headSha` of the check, so that GitHub merges only the checked
  commit.
- Pass `--no-auto`: merge now, or do not merge.

Follow the instructions of `$merge-pr` for the merge and its verification.
Do not merge in another way. Do not use `--admin` or auto-merge.

If `$merge-pr` does not report `merged` for a pull request, run the check
again on that pull request only. If its verdict is now `repair`, for example
because an earlier merge in this run made a conflict, add it to the
pull requests to repair. Otherwise, report the error from `$merge-pr`.

## Repair

After all merges, invoke `$repair-pr` once for each pull request with the
verdict `repair`, one at a time:

- In Claude Code, use the `Skill` tool with the skill `repair-pr` and the
  pull request URL as `args`.
- In other agents, invoke `$repair-pr <PR_URL>`.

Follow the instructions of `$repair-pr` completely for each invocation, and
finish one invocation before you start the next. `$repair-pr` decides what to
repair and what to report. Do not repair a pull request in another way, and
do not merge a pull request after its repair in this run. The next run checks
the new head commit.

Before the first invocation, record the current branch (or the commit for a
detached HEAD) of the checkout. `$repair-pr` checks out each pull request
branch. After the last invocation, when the working tree is clean, switch back
to the recorded branch or commit.

`$repair-pr` needs a checkout of the pull request's repository. If the
current checkout belongs to another repository, do not invoke it for that
pull request. Report the pull request as not repaired, with the reason.

## Report

Write the report in the language of the human's request. For each pull
request, give the linked URL and title, and:

- **Merged**: the merge commit. For accepted CodSpeed regressions, give the
  regressed benchmarks and the reason that you accepted them.
- **Not merged**: the error from `$merge-pr`.
- **Repaired**: the verdict reasons, and the result of `$repair-pr`: the
  repaired problems and commits, the resolved threads, the final head SHA, and
  what it did not repair.
- **Held**, **skipped**, or **error**: the reason.

For a dry run, list each pull request with its verdict and reasons in place
of the results.

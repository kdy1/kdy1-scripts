---
name: maintain-repo
description: "Run the maintenance tasks of the GitHub repository in which it is invoked, one time. The tasks are: merge-good-prs (squash-merge every open pull request that a collaborator with write access opened, that Codex approved with a +1 reaction, and on which CodSpeed found no regression or did not run). Use only when a human explicitly invokes $maintain-repo or /maintain-repo."
argument-hint: "[task names] [dry run]"
disable-model-invocation: true
---

# Maintain Repo

Run the maintenance tasks of the GitHub repository in which this skill is
invoked one time, and report the results.

Start only when a human invokes this skill directly. Do not start it from
another skill, an agent, a schedule, or an automation. The invocation
authorizes the changes that each task describes, for example the merges of
merge-good-prs. Do not ask for a confirmation again.

This is a one-time run. Do not wait for checks, reviews, or bots, do not poll,
and do not schedule a later run. A pull request that is not ready now is
reported, and the next run can handle it.

## Select the tasks

The target is always the GitHub repository of the current checkout: the
repository in which the human invoked this skill. Run the scripts from that
checkout. Do not run a task on another repository, even when the human names
one. If the current directory is not in a checkout of a GitHub repository,
stop and tell the human to invoke the skill in the checkout of the repository
to maintain.

| Task | What it does |
| ---- | ------------ |
| [merge-good-prs](#merge-good-prs) | Squash-merges the good open pull requests. |

- If the human names tasks, run only those tasks. If a name is not in the
  table, stop before you run a task, and show the table.
- Otherwise, run all tasks, in the order of the table.
- If the human asks for a dry run, or only for a list, run each task in its
  read-only mode and change nothing.
- If a task fails, report the failure and continue with the next task.

In the commands, replace `<SKILL_DIR>` with the absolute path of this skill's
directory.

## merge-good-prs

Merge every open pull request that satisfies all of these conditions:

- **state**: The pull request is not a draft, and its base is the default
  branch of the repository. A layer of a stack is merged when its base is the
  default branch.
- **author**: The author is a user with write access to the repository (the
  write, maintain, or admin role). Pull requests of bots, for example
  Renovate, are not merged.
- **codex**: `chatgpt-codex-connector[bot]` put a +1 reaction on the pull
  request. Its review state (the `codex-review-state` comment) also says that
  Codex completed the review of the head commit and has no unresolved
  findings. A +1 for an older commit does not count.
- **codspeed**: CodSpeed found no regressed benchmark in the head commit,
  or CodSpeed did not run on the head commit:
  - The `CodSpeed Performance Analysis` check run of the CodSpeed app is the
    main result. CodSpeed creates it for each analysis, also when it does not
    comment. The check run passes when its conclusion is `success` and it
    reports no `❌` (regressed) benchmark. A `neutral` conclusion, for
    example "Performance Regression: -3.88%" or "1 benchmark regressed",
    fails. A running analysis fails until it completes.
  - Without that check run, a `codspeed[bot]` comment on the head commit is
    the result. "Not alter performance" and "improve performance" with no
    `❌` benchmark pass.
  - Without both, CodSpeed did not run, for example because a workflow path
    filter skipped the benchmarks for a change outside the benchmarked code.
    This passes only when every check run of the head commit is complete and
    every check run with "CodSpeed" in its name was skipped or does not
    exist. A CodSpeed job that ran must give a result, and a running
    workflow can still start CodSpeed.

`scripts/merge-good-prs.mjs` checks these conditions. Do not check them in
another way, and do not merge a pull request that the script does not mark
as `good`.

For a dry run, run the read-only check:

```sh
node <SKILL_DIR>/scripts/merge-good-prs.mjs check
```

Otherwise, check and merge in one command:

```sh
node <SKILL_DIR>/scripts/merge-good-prs.mjs merge
```

The script prints one JSON object. Each item of `pullRequests` has `good`,
and `checks` with the result and a detail for each condition. For `merge`,
each good pull request also has `merge.outcome`:

- `merged`: GitHub merged the pull request. `merge.mergeCommitSha` is the
  commit on the default branch.
- `not_merged`: GitHub did not merge it. `merge.error` has the message, for
  example a pending required check, a conflict, or a new head commit.

The script merges the good pull requests one at a time, in the order of their
numbers. It runs `gh pr merge --squash --match-head-commit <sha>`, so it does
not merge a commit that it did not check. It tries again when an earlier
merge in the same run changed the base branch.

Exit code 0 means that every good pull request merged. Exit code 1 means
that at least one good pull request did not merge. Exit code 2 means that a
query failed: show the error and stop this task. Do not report a partial
result as complete.

Obey these limits:

- Do not use `--admin`, auto-merge, or a merge queue to merge a pull request
  that GitHub does not merge now.
- Do not change a pull request to make it pass a condition. Do not push,
  rebase, approve, comment, react, label, or rerun checks.
- Do not merge a pull request in another way when the script does not merge
  it.

## Report

Write the report in the language of the human's request. Name the
repository. For each task, give the result in a short form:

- merge-good-prs:
  - **Merged**: the linked pull requests, with their titles and merge commits.
  - **Not merged**: the good pull requests that GitHub did not merge, with the
    reason from `merge.error`.
  - **Skipped**: a table of the other open pull requests, with the conditions
    that failed and their details. Group the pull requests that failed for
    the same reason, for example "checks are still running".
  - For a dry run, list the good pull requests in place of **Merged**.

## Add a task

To add a task, add a row to the table in
[Select the tasks](#select-the-tasks) and a section with the same name. Describe the conditions, the commands, the
read-only mode, the limits, and the report of the task. Put a script that the
task uses in `scripts/`, and test its decisions in a `*.test.mjs` file next
to it. Update the `description` in the front matter, `agents/openai.yaml`,
and the row of this skill in the repository `README.md`.

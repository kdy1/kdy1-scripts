---
name: merge-pr
description: "Squash-merge GitHub pull requests immediately or enable auto-merge with the default commit subject when the user explicitly invokes this skill, requests a merge, or authorizes a handoff within that scope."
---

# Merge PR

Merge the requested PRs immediately when possible, or enable auto-merge, and verify each result.

## Authorization

An explicit user invocation of `$merge-pr` is a merge request and authorizes merging the targets identified by the user's request or conversation context. This authorization includes enabling auto-merge for those targets when immediate merging is unavailable. The authorized targets include PRs returned by a selection workflow requested in the same message. Do not request confirmation again because the targets came from tool results rather than manually supplied PR numbers.

Automatic skill selection alone does not authorize merging or enabling auto-merge. A request to edit, inspect, or discuss this skill authorizes that work only. A handoff must retain the original human merge authorization and target scope.

## Core Rules

- Always squash-merge. Use `gh pr merge` with `--squash`, except for a PR in a GitHub stack (see **Stacked PRs**). Do not substitute merge commits or rebase merges.
- Never specify `--subject` or its short form `-t`, including an empty value. Leave the commit subject to the default `gh` and GitHub behavior. Do not override it interactively or through another merge interface, including the `commit_title` and `commit_message` fields of the asynchronous merge API.

See the [GitHub CLI merge documentation](https://cli.github.com/manual/gh_pr_merge) for these options.

## Resolve and Merge

Use the requested PR URLs, numbers, or selection criteria with the repository context. Resolve targets from the request and conversation context, including the complete results of a requested selection workflow. Use those targets even when the checkout has a detached HEAD.

Only when the request and conversation context do not identify targets, resolve the current branch's PR with the helper:

```sh
node <SKILL_DIR>/scripts/merge-pr.mjs resolve-current
```

Use the returned `url`. A lookup failure does not select another target. Ask for a target only when neither source identifies the intended PRs or when the requested scope is genuinely ambiguous. Do not ask for merge authorization again after an explicit invocation. Replace `<SKILL_DIR>` with this skill's absolute directory when running commands.

For an explicitly authorized workflow handoff with merge gates, honor its narrower constraints: let the caller own readiness checks, pass its verified head through `--match-head-commit SHA`, and pass `--no-auto` when auto-merge is forbidden. Either option restricts the helper to one target. To merge a verified part of a stack in one request, the caller also passes each unmerged lower layer with its verified head through `--lower-layer PR_URL@SHA` (see **Stacked PRs**). Return after the single requested merge. The caller owns dependent-stack progression and stops on failure or any pending/unverified result instead of advancing to an upper PR. These constraints do not change the default direct-invocation behavior below.

Once the target is identified for a direct invocation, attempt the merge immediately. Do not preflight authentication, CI, reviews, draft status, conflicts, squash support, merge queues, or head SHAs. Let GitHub enforce its merge requirements. Do not announce plans to check readiness.

```sh
node <SKILL_DIR>/scripts/merge-pr.mjs merge <PR_URL> [<PR_URL>...]
```

An explicit PR number can replace `<PR_URL>`; use the repository checkout or pass `--repo [HOST/]OWNER/REPO`. The helper first reads each PR through REST only to find whether it is in a GitHub stack. This read selects the merge API; it is not a readiness check. For a PR that is not in a stack, the helper runs `gh pr merge` with `--squash --auto` by default, omits `--auto` with `--no-auto`, and never passes a subject, administrator bypass, or branch-deletion option. It accepts no arbitrary `gh` options. The head option requires a full 40-character SHA. Do not fix source, change PR metadata, submit approvals, or bypass rules to make the merge succeed. Additional actions require applicable human instructions. The two core rules still apply.

For multiple directly requested PRs without dependent-stack handoff constraints, pass them in the requested order, or the supplied list order when no separate order is specified. The helper attempts them sequentially and continues after an individual failure.

### Stacked PRs

GitHub cannot merge a PR in a stack through `gh pr merge` or the other synchronous merge endpoints, and it does not support auto-merge for such a PR. When the REST `stack` object of a PR is not null, the helper uses the [asynchronous merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously) instead:

- It sends `PUT .../merge-async` with `merge_method=squash` and `merge_action=default`. GitHub merges directly, or adds the stack to the merge queue of the base branch when the branch requires one. `--match-head-commit` becomes the `sha` field. The helper sends no commit title or message.
- It polls the result every 2 seconds for up to 10 minutes (`MERGE_PR_POLL_MS` and `MERGE_PR_ASYNC_TIMEOUT_MS`). GitHub returns the existing request for a PR that already has one. The helper polls that request only when its `merge_method` is `squash` and, with `--match-head-commit`, its `expected_head_sha` is that SHA. Otherwise it reports the PR as `unverified` with `merge.blocked` set, and does not retry.
- A merge request for a stack layer also merges every unmerged layer below it. Before an upper layer, the helper reads the stack. If an open lower layer is not one of the targets, the helper does not send the request and reports the PR as `unverified` with `merge.blocked` set. To merge an upper layer, pass its unmerged lower layers as targets too, in bottom-to-top order. Ask the user before you add a lower layer that the request did not identify.
- `--no-auto` does not change the request: a stack merge is always immediate. GitHub still enforces branch protection and rules, and no bypass is possible.

A handoff that passes `--match-head-commit` for an upper stack layer has two options, because the helper refuses to merge lower layers that the caller did not name:

- **Stacked merge (preferred):** pass the highest layer to merge as the target, and one `--lower-layer PR_URL@SHA` for each unmerged layer below it. One request merges all of them. The helper sends no request, and reports `unverified` with `merge.blocked` set, when an open lower layer is not listed or its head is not `SHA`, when a listed PR is not below the target in the stack, or when the target is not in a stack. The result covers the target only: read the state of each lower layer after the merge.
- Merge the lower layers first, one at a time. GitHub then rebases the next layer onto the base branch. Its new head commit needs new checks and reviews.

### Retries

The goal of a direct invocation is a merged PR. Whether GitHub merges it now or through auto-merge does not matter. Without handoff options, the helper makes up to five attempts for each PR until GitHub confirms `merged`, `queued`, or `auto_merge_pending`. It waits 2, 4, 8, and 16 seconds between attempts:

- When GitHub rejects the auto-merge request because the PR can merge now (`is in clean status`), the next attempt merges immediately without a wait.
- After a transient error, such as `Base branch was modified` when an earlier PR in the same run changed the base, the next attempt uses the same mode.
- After a different failure, the next attempt switches between auto-merge and an immediate merge.
- The helper does not retry a closed PR, or a stack merge that it refused because of a lower layer that is not a target.
- A stacked PR has no auto-merge mode, so each retry sends the same asynchronous merge request.

With `--no-auto` or `--match-head-commit`, the helper makes exactly one attempt, because the caller owns readiness gates and retries.

## Verify and Report

The helper reads the PR through REST after each attempt, even when the merge command fails. It verifies the REST `merged`, `merged_at`, `merge_commit_sha`, and `auto_merge` fields. A numeric target without `--repo` uses a current-repository PR lookup before the first attempt. When that lookup fails, the helper repeats it after each merge command and before the REST read. Its JSON `results` preserve the input `target`, URL, `outcome`, `mergeCommitSha`, PR state, the `stack` membership (`number`, `position`, `size`, or null), the last merge command's `api`, exit code and output (for a stacked PR, also the asynchronous `status`, `message`, and `uuid`), the verification output/error, and an `attempts` list with the API, mode, outcome, and output of each attempt.

- `merged`: GitHub confirms merged state and a merge commit SHA. Report completion with its URL and SHA.
- `queued`: GitHub confirms open state, and the CLI explicitly confirms queue registration or the asynchronous merge API returns `enqueued`. Report queued and pending.
- `auto_merge_pending`: GitHub confirms open state with non-null `autoMergeRequest`. Report auto-merge enabled and pending.
- `unverified`: State, commit SHA, or the outcome cannot be confirmed. Report the verification error and any known state. A result with `merge.blocked` set is always `unverified`, also when the REST read shows a merged PR, because the helper sent no merge request.

Queue eligibility or a promise to add the PR when ready does not confirm registration. Unknown or suppressed CLI output does not establish a queued result. Pending outcomes are not completed merges. Do not block the attempt because a queue applies or add `--admin` to bypass it.

Exit code 1 means at least one result is `unverified`; inspect every result even on that exit code. Exit code 0 means every result is `merged`, `queued`, or `auto_merge_pending`, so it can include pending outcomes. For a direct invocation, when a target is still `unverified` and its PR is open, run the helper once more with only those targets, in the same order. Do not rerun after that, and do not start a merge-readiness investigation. Report the last GitHub or CLI error briefly for each target that is still unverified, for example when auto-merge is disabled, the PR has conflicts, or permissions are insufficient, along with any verified outcome. Keep the final report concise.

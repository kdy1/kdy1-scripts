# Dependency tasks

The rules in [SKILL.md](../SKILL.md) apply to every task.

## Security alerts

`advisories` lists the open Dependabot alerts, grouped by the package and the
lockfile that one update changes. `patched` is the first version with the fix,
or `null` if none exists.

If `available` is false, the alerts are disabled, or this account cannot read
them. Then use `osv-scanner` when it is installed, or the audit command of each
ecosystem, for example `pnpm audit`, `npm audit`, `cargo audit`, `govulncheck`,
or `pip-audit`. Do not add the tool to the repository. If no tool can check an
ecosystem, report it as **not checked**, not as "nothing found". Do not enable
the alerts: that setting belongs to the human.

For each package:

1. Find every version of it in the lockfile, and what needs each one (for
   example `pnpm why`, `cargo tree -i`, `go mod why`). One lockfile can have a
   vulnerable and a fixed version.
2. Look for an open pull request that already brings the fixed version. A
   Renovate pull request belongs to
   [Renovate pull requests](#renovate-pull-requests).
3. Find out whether the repository uses the vulnerable part, and with input from
   outside. This decides the order of the work and what to tell the human. It is
   not a reason to skip an update that you can prove.
4. Update to the lowest version that fixes all alerts of the package. Prefer, in
   this order: an update of the lockfile inside the declared ranges, a higher
   version of the direct dependency, a higher version of the parent that brings
   it. Do not force a transitive dependency to a version outside the range that
   its parent declares.
5. Read the release notes between the two versions, and do the necessary
   migration. If the update needs a decision of the human, or if no fixed
   version exists, report it with the facts of step 3.
6. Show that the lockfile has no version in a `vulnerable` range, then build and
   test what uses the package.

If the repository has a minimum age for releases, do not bypass it. Report the
date when the update becomes possible.

**Never dismiss an alert**, and do not add it to an ignore list. Report an alert
that does not apply, with its evidence. GitHub closes a fixed alert itself after
the merge.

The advisory is public, but its effect on this repository is not. In pull
requests, commits, and issues, give only the package, the versions, and the
advisory ID. If the repository uses the vulnerable part with input from outside,
tell the human first, in the chat.

## Renovate pull requests

`renovate` lists the open pull requests of Renovate with `state`:

- `blocked`: `blockers` says why (conflict, failing checks, requested changes,
  draft).
- `waiting`: only `waits` remain (running checks, a review, the base).
- `ready`: nothing remains.

`issues` can contain the Dependency Dashboard and configuration errors. Read
them, and fix a broken Renovate configuration. If `pullRequests` is empty and
`otherAuthors` is not, check whether that account is a self-hosted Renovate,
and run the command again with `--author <login>`.

For each `blocked` pull request:

1. If its checks fail only because the default branch is red, do not change it.
   The [green default branch](ci.md#green-default-branch) task repairs it.
2. Read the release notes and the migration guide of the update, from the
   source of the package. Use only the failures and the code to decide what the
   repository needs.
3. If the update needs a decision of the human (a public API, a supported
   runtime version, a license, or a product behavior), or if the new version
   has a known defect, do not change or link it. Report the decision.
4. Otherwise invoke `$repair-pr <URL>` in its own worktree. Do the migration on
   the branch of Renovate. Do not go back to the old version, and do not
   suppress the new error. Renovate stops its updates of a branch with
   other commits, so finish the pull request in this run. `commitsByOthers`
   lists commits that somebody else already made: do not discard them.

A pending `renovate/stability-days` check is a protection against bad
releases. Wait for it in a later run. Never bypass it.

Link (`link_pull_request`) each Renovate pull request that you repaired, that
fails only because of the red default branch, or that is `ready` or waits only
for checks, a review, or an update from its base. Before you link one, read its diff and release notes: it must change
only the dependencies that it names and their migration. Do not link a pull
request with a pending stability check, a release in the notes that needs a
decision, or changes that you do not understand.

## Duplicate dependency versions

Find both kinds:

- **Declared:** `node <SKILL_DIR>/scripts/survey.mjs versions --root <checkout>`
  lists the dependencies that tracked `package.json` and `Cargo.toml` files
  declare with different versions. It reads `Cargo.toml` files through
  `cargo metadata`, so it needs `cargo` for them. Ignore test fixtures and examples with
  `--exclude '<glob>'`.
- **Resolved:** use the package manager, for example `cargo tree -d`,
  `pnpm dedupe --check`, `npm dedupe --dry-run`, or `yarn dedupe --check`.

Unify only versions that are compatible with every user of them. Prefer the
highest version in use, and the shared mechanism that the repository has
(`workspace.dependencies`, pnpm catalogs). Do not force a transitive
dependency to a version outside the range that its parent declares.

Two versions can be correct: a minimum version of a published package, a test
against an old version, or a pinned tool. Find the reason in the history before
you change one. Leave a dependency that an open Renovate pull request updates.
Do not mix unrelated updates into the lockfile change.

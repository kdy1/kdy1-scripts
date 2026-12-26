# Dependency tasks

The rules in [SKILL.md](../SKILL.md) apply to every task.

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

# Code tasks

The rules in [SKILL.md](../SKILL.md) apply to every task.

## Dead code and unused dependencies

Use the tool that the repository already configures. Otherwise run a suitable
one without adding it to the repository, for example `knip` for JavaScript and
TypeScript, `cargo machete` or `cargo shear` for Rust dependencies, `vulture`
or `deptry` for Python, and `deadcode` and `go mod tidy` for Go. Compiler
warnings are also candidates.

Remove a candidate only when all of these are true:

- A text search of the whole repository finds no other use. Include
  configuration, scripts, CI, documentation, templates, generated code, and
  names that are built at run time (dynamic imports, reflection, macros,
  registries, dependency injection, FFI).
- No feature, platform, or build target uses it. For Rust, check all features
  and the `cfg` targets.
- It is not reachable from outside: a published API, an entry point, a CLI, a
  plugin interface, or a serialized format.
- For a dependency: no peer, plugin, preset, type package, binary, or feature
  activation needs it.
- `git log` does not show that it is new work that somebody will connect soon.

Then remove the item with its tests, fixtures, and documentation, and examine
what became unused through that. Build and test all affected targets.

## Expired workarounds

A workaround is expired when the problem that it avoids does not exist any more.
`workarounds` finds the candidates in source and configuration files:

- `closedIssues`: closed GitHub issues and pull requests that a comment or the
  reason of a skipped test names. Most of them only explain code or a regression
  test. Those that are part of a reason come first. `unreadIssues` counts those
  that it did not read because of `--limit`.
- `conditions`: comments that describe a workaround or tell when to remove
  something.
- `forced`: patched dependencies, overrides, and replaced modules. An entry that
  points to a package of the same repository is usually not a workaround.
- `skips`: skipped tests without a visible condition. `conditionalSkips` only
  counts the others, for example a skip on one platform. They are usually
  correct.

Remove a workaround only when all of these are true:

- You know the problem that it avoids, from the comment, `git log`, or the
  upstream issue. If nothing explains it, keep it and report it.
- The fix is in the versions that the repository **uses now**, on every platform
  and runtime version that it supports. A closed issue is not a proof: it can be
  closed as not planned, or fixed only in a later release. Find the release with
  the fix. If the repository does not use it yet, report which update is
  necessary, and do not mix that update into this unit.
- The original problem does not occur without the workaround. Reproduce it with
  the old version when possible, then show the correct result with the current
  version. Run the tests that cover it on the affected platform. If only another
  platform shows it and no CI job runs there, report the candidate.

For special kinds:

- **A patch of a dependency:** compare each hunk with the source of the version
  in use. Remove only the hunks that this version contains or does not need.
- **An override or a forced version:** remove it, resolve the lockfile again, and
  show which version you get. It must not bring back the defect or the
  vulnerability that was the reason.
- **A skipped test:** enable it, and run it repeatedly as in
  [Flaky CI](ci.md#flaky-ci). If it fails, the reason still exists: keep the skip,
  and report it. Do not change the assertion to make it pass.

Remove the code, the comment, and the tests that check only the workaround. Keep
a test for the behavior that the users need.

## Duplicate helpers

`helpers` finds functions in more than one file. `identical` has copies with
the same parameters and body, also under different names. `sameName` has
top-level functions with one name and different bodies: variants of one helper,
or unrelated functions. The helper reads JavaScript, TypeScript, Rust, Go, and
Python, and it is a text search. Ignore test fixtures, benchmarks, and examples
with `--exclude '<glob>'`. Also search for a shared helper that already exists
and that some files do not use.

Unify a group only when all of these are true:

- All copies have the same contract: the same results, errors, and edge cases
  for every input that their callers give. For variants, list each difference,
  and show for each caller that it does not matter. If a difference matters,
  they are different functions.
- They must change together. Two functions that are equal by accident stay
  separate.
- One place exists that all callers can use without a dependency cycle, a new
  dependency between separate packages that is not justified, or a heavier
  build.
- No copy is deliberate, for example vendored code, a package that must stay
  independent, or a test that must not use the code that it tests.

Prefer, in this order: the standard library, a helper that the repository
already shares, the best copy. Do not add an external dependency, and do not add
a flag that only selects between two old behaviors. Move the tests of the
copies to the shared helper, and delete all copies in the same unit. Two copies
of a few obvious lines are usually not worth a shared helper.

## Large files

`large-files` lists source files with at least `--min-lines` lines (default
1000), without generated and vendored files, and how many commits changed each
one in the last `--days` days (default 180). Ignore fixtures and benchmarks with
`--exclude '<glob>'`.

The length of a file is not a reason to split it. Split a file only when the
split is **clearly reasonable**. All of these must be true:

- The file has at least two parts with separate responsibilities, and each part
  has an obvious name. A name such as `utils2`, `helpers`, or `part1` shows
  that the boundary is not real.
- The parts use each other little. The split needs no import cycle, and it does
  not make many private items visible.
- People change the file. A file that nobody changes gives no benefit.
- No open pull request changes the file. Check this with
  `gh pr list --state open --limit 200 --json number,files`.
- The repository does not keep the file whole on purpose, for example one
  table, one state machine, or one grammar.

If one condition is not true, leave the file. Most large files stay.

Move code only. Do not rename, reorder, reformat, or improve it in the same
unit. Keep every public path, for example with re-exports. Show that nothing
else changed: compare the removed and added lines
(`git diff --color-moved=dimmed-zebra`), then build and run the tests. Make one
pull request for each file. Implement the split after the other changes to the
same file, because it conflicts with each of them.

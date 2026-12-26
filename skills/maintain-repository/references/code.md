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
pull request for each file. Do this task after the other code tasks, because it
conflicts with every change to the same file.

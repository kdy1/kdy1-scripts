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

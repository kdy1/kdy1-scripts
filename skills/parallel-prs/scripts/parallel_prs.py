#!/usr/bin/env python3
"""Deterministic helpers for Parallel PRs: inspect, plan layout, verify, and track progress.

A plan file is JSON that defines the base branch, optional work items, and PR units:

    {
      "base": "main",
      "items": [
        {"id": "helper", "summary": "Extract shared parser helper"},
        {"id": "json-mode", "summary": "Add JSON output mode"},
        {"id": "docs", "summary": "Update CLI flags in README"}
      ],
      "units": [
        {"id": "helper", "title": "refactor: extract shared parser helper",
         "items": ["helper"], "dependsOn": [], "branch": "t3/extract-parser-helper"},
        {"id": "json-mode", "title": "feat: add JSON output mode",
         "items": ["json-mode"], "dependsOn": ["helper"], "branch": "t3/add-json-mode"},
        {"id": "docs", "title": "docs: update CLI flags in README",
         "items": ["docs"], "dependsOn": [], "branch": "t3/update-readme-flags"}
      ]
    }

Commands:
- inspect: read-only snapshot of local commits, working tree changes, worktrees, and tools.
- layout: validate the plan and group units into standalone PRs and linear stacked PR chains.
- record: atomically update unit progress in the plan file.
- verify: check branch ancestry, non-empty diffs, clean worktrees, pairwise conflicts between
  independent groups, and optional source-file coverage before publication.
- status: print unit progress in publication order.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

STATUSES = ("planned", "ready", "published", "blocked", "dropped")
ITEM_STATUSES = ("active", "dropped")
PROGRESS_FIELDS = ("status", "branch", "worktree", "head", "pr", "note")

_BAD_BRANCH_CHARS = re.compile(r"[\x00-\x20\x7f~^:?*\[\\]")


class PlanError(ValueError):
    """The plan file or Git verification input is not valid."""


def load(path):
    try:
        plan = json.loads(Path(path).read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise PlanError(f"Cannot read plan {path}: {error}") from error
    if not isinstance(plan, dict):
        raise PlanError("The plan must be a JSON object.")
    return plan


def save(path, plan):
    path = Path(path)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    with os.fdopen(fd, "w") as handle:
        json.dump(plan, handle, indent=2)
        handle.write("\n")
    os.replace(tmp, path)


def _valid_branch_name(name):
    if not isinstance(name, str) or not name or name != name.strip():
        return False
    if name.startswith("-") or name.startswith("/") or name.endswith("/") or name.endswith("."):
        return False
    if "//" in name or ".." in name or "@{" in name or name == "@":
        return False
    if _BAD_BRANCH_CHARS.search(name):
        return False
    for part in name.split("/"):
        if not part or part.startswith(".") or part.endswith(".lock"):
            return False
    return True


def _ids(entries, kind):
    if not isinstance(entries, list) or not entries:
        raise PlanError(f"The plan needs a non-empty '{kind}' list.")
    ids = []
    for index, entry in enumerate(entries):
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not entry["id"].strip():
            raise PlanError(f"{kind}[{index}] needs a non-empty string 'id'.")
        if entry["id"] in ids:
            raise PlanError(f"Duplicate {kind} id: {entry['id']!r}.")
        ids.append(entry["id"])
    return ids


def _deps(unit):
    return list(dict.fromkeys(unit.get("dependsOn", [])))


def _topological(units):
    """Order units so each unit comes after its dependencies; ties keep plan order."""
    order = {unit["id"]: index for index, unit in enumerate(units)}
    pending = {unit["id"]: set(_deps(unit)) for unit in units}
    result = []
    while pending:
        ready = sorted((uid for uid, deps in pending.items() if not deps), key=order.get)
        if not ready:
            raise PlanError(
                "The units have a dependency cycle: "
                + ", ".join(sorted(pending, key=order.get))
                + "."
            )
        uid = ready[0]
        result.append(uid)
        del pending[uid]
        for deps in pending.values():
            deps.discard(uid)
    return result


def _ancestors(units_by_id, uid):
    seen = set()
    stack = list(_deps(units_by_id[uid]))
    while stack:
        current = stack.pop()
        if current in seen or current not in units_by_id:
            continue
        seen.add(current)
        stack.extend(_deps(units_by_id[current]))
    return seen


def validate(plan):
    """Return a list of problems in the plan. An empty list means the plan is valid."""
    problems = []
    base = plan.get("base")
    if not isinstance(base, str) or not base.strip():
        problems.append("The plan needs a non-empty string 'base'.")

    has_items = "items" in plan and plan["items"] is not None
    item_status = {}
    if has_items:
        try:
            _ids(plan["items"], "items")
        except PlanError as error:
            problems.append(str(error))
        else:
            for item in plan["items"]:
                status_val = item.get("status", "active")
                if status_val not in ITEM_STATUSES:
                    problems.append(
                        f"Item {item['id']!r} has unknown status {status_val!r}; "
                        f"use one of {', '.join(ITEM_STATUSES)}."
                    )
                item_status[item["id"]] = status_val

    try:
        unit_ids = _ids(plan.get("units"), "units")
    except PlanError as error:
        return problems + [str(error)]

    units_by_id = {unit["id"]: unit for unit in plan["units"]}
    active_units = []
    owner = {}
    branches = {}

    for unit in plan["units"]:
        uid = unit["id"]
        u_status = unit.get("status", "planned")
        if u_status not in STATUSES:
            problems.append(f"Unit {uid!r} has unknown status {u_status!r}.")
        is_dropped = u_status == "dropped"
        if not is_dropped:
            active_units.append(unit)

        unit_items = unit.get("items")
        if has_items and not is_dropped:
            if not isinstance(unit_items, list) or not unit_items:
                problems.append(f"Unit {uid!r} needs a non-empty 'items' list when 'items' is set.")
                unit_items = []
        elif unit_items is not None and not isinstance(unit_items, list):
            problems.append(f"Unit {uid!r} needs 'items' as a list.")
            unit_items = []

        if isinstance(unit_items, list) and not is_dropped:
            for item_id in unit_items:
                if has_items:
                    if item_id not in item_status:
                        problems.append(f"Unit {uid!r} names unknown item {item_id!r}.")
                    elif item_status[item_id] == "dropped":
                        problems.append(f"Unit {uid!r} includes dropped item {item_id!r}.")
                    elif item_id in owner:
                        problems.append(
                            f"Item {item_id!r} is in units {owner[item_id]!r} and {uid!r}; "
                            "assign it to one unit."
                        )
                    else:
                        owner[item_id] = uid
                else:
                    problems.append(
                        f"Unit {uid!r} references item {item_id!r}, but the plan has no 'items' list."
                    )

        deps = unit.get("dependsOn", [])
        if not isinstance(deps, list):
            problems.append(f"Unit {uid!r} needs 'dependsOn' as a list.")
            deps = []
        for dep in deps:
            if dep == uid:
                problems.append(f"Unit {uid!r} depends on itself.")
            elif dep not in unit_ids:
                problems.append(f"Unit {uid!r} depends on unknown unit {dep!r}.")
            elif not is_dropped and units_by_id[dep].get("status", "planned") == "dropped":
                problems.append(f"Unit {uid!r} depends on dropped unit {dep!r}.")

        branch = unit.get("branch")
        if branch is not None:
            if not _valid_branch_name(branch):
                problems.append(f"Unit {uid!r} has an invalid branch name {branch!r}.")
            elif branch in branches:
                problems.append(f"Units {branches[branch]!r} and {uid!r} use the same branch {branch!r}.")
            elif branch == base:
                problems.append(f"Unit {uid!r} uses the base branch {branch!r} as its head.")
            else:
                branches[branch] = uid

    if has_items:
        for item_id, st in item_status.items():
            if st == "active" and item_id not in owner:
                problems.append(
                    f"Item {item_id!r} is in no unit. Assign it to a unit or mark it dropped."
                )

    if not problems and active_units:
        try:
            _topological(active_units)
        except PlanError as error:
            problems.append(str(error))

    return problems


def layout(plan):
    """Group active units into standalone PRs and linear stacked PR chains."""
    problems = validate(plan)
    if problems:
        raise PlanError("\n".join(problems))

    active_list = [u for u in plan["units"] if u.get("status", "planned") != "dropped"]
    dropped_units = [u["id"] for u in plan["units"] if u.get("status", "planned") == "dropped"]
    dropped_items = [
        item["id"]
        for item in (plan.get("items") or [])
        if item.get("status", "active") == "dropped"
    ]

    units = {unit["id"]: unit for unit in active_list}
    neighbours = {uid: set() for uid in units}
    for uid, unit in units.items():
        for dep in _deps(unit):
            neighbours[uid].add(dep)
            neighbours[dep].add(uid)

    component = {}
    for uid in units:
        if uid in component:
            continue
        todo = [uid]
        while todo:
            current = todo.pop()
            if current in component:
                continue
            component[current] = uid
            todo.extend(neighbours[current] - component.keys())

    ordered = _topological(active_list)
    ancestors_map = {uid: _ancestors(units, uid) for uid in units}
    groups = []
    seen = set()

    for uid in ordered:
        root = component[uid]
        if root in seen:
            continue
        seen.add(root)
        members = [other for other in ordered if component[other] == root]
        layers = []
        for index, member in enumerate(members):
            below = members[index - 1] if index else None
            unit = units[member]
            layer = {
                "unit": member,
                "title": unit.get("title"),
                "branch": unit.get("branch"),
                "base": (
                    plan["base"]
                    if below is None
                    else (units[below].get("branch") or f"<branch of {below}>")
                ),
                "dependsOn": _deps(unit),
            }
            if below is not None and below not in ancestors_map[member]:
                layer["extraParents"] = [below]
            layers.append(layer)
        groups.append({"kind": "standalone" if len(layers) == 1 else "stack", "layers": layers})

    linearized = [
        layer["unit"]
        for group in groups
        for layer in group["layers"]
        if layer.get("extraParents")
    ]
    result = {"base": plan["base"], "groups": groups}
    if dropped_units:
        result["droppedUnits"] = dropped_units
    if dropped_items:
        result["droppedItems"] = dropped_items
    if linearized:
        result["warnings"] = [
            f"Unit {uid!r} sits on a layer that it does not depend on, because a stack is linear. "
            "Check that this ordering is acceptable, merge the units, or drop an unnecessary dependency."
            for uid in linearized
        ]
    return result


def record(plan, unit_id, **fields):
    units = {unit["id"]: unit for unit in plan.get("units", [])}
    if unit_id not in units:
        raise PlanError(f"Unknown unit {unit_id!r}.")
    if fields.get("status") is not None and fields["status"] not in STATUSES:
        raise PlanError(
            f"Unknown status {fields['status']!r}; use one of {', '.join(STATUSES)}."
        )
    unit = units[unit_id]
    for key in PROGRESS_FIELDS:
        if fields.get(key) is not None:
            unit[key] = fields[key]
    problems = validate(plan)
    if problems:
        raise PlanError("\n".join(problems))
    return unit


def status(plan):
    shape = layout(plan)
    units = {unit["id"]: unit for unit in plan["units"]}
    rows = []
    for number, group in enumerate(shape["groups"], 1):
        for position, layer in enumerate(group["layers"], 1):
            unit = units[layer["unit"]]
            rows.append({
                "group": number,
                "kind": group["kind"],
                "position": position,
                "unit": layer["unit"],
                "title": unit.get("title"),
                "items": unit.get("items", []),
                "status": unit.get("status", "planned"),
                "branch": unit.get("branch"),
                "base": layer["base"],
                "head": unit.get("head"),
                "pr": unit.get("pr"),
                "worktree": unit.get("worktree"),
                "note": unit.get("note"),
            })
    open_rows = [row for row in rows if row["status"] not in ("published", "dropped")]
    blocked_rows = [row for row in rows if row["status"] == "blocked"]
    result = {
        "complete": not open_rows,
        "units": rows,
        "open": [row["unit"] for row in open_rows],
        "blocked": [row["unit"] for row in blocked_rows],
    }
    if shape.get("droppedUnits"):
        result["droppedUnits"] = shape["droppedUnits"]
    if shape.get("droppedItems"):
        result["droppedItems"] = shape["droppedItems"]
    return result


def _run(cmd, cwd=None):
    return subprocess.run(cmd, cwd=cwd, text=True, capture_output=True)


def _git(repo, *args):
    return _run(["git", "-C", str(repo), *args])


def _resolve_remote(repo, explicit_remote=None):
    if explicit_remote:
        return explicit_remote
    push_default = _git(repo, "config", "--get", "remote.pushDefault")
    if push_default.returncode == 0 and push_default.stdout.strip():
        return push_default.stdout.strip()
    remotes = _git(repo, "remote")
    if remotes.returncode != 0:
        return None
    names = [line.strip() for line in remotes.stdout.splitlines() if line.strip()]
    if "origin" in names:
        return "origin"
    return names[0] if names else None


def _ref_exists(repo, ref):
    return _git(repo, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}").returncode == 0


def _resolve_base(repo, explicit_base=None, remote=None):
    base_branch = explicit_base
    if not base_branch and remote:
        sym = _git(repo, "symbolic-ref", "--quiet", "--short", f"refs/remotes/{remote}/HEAD")
        if sym.returncode == 0:
            ref = sym.stdout.strip()
            prefix = f"{remote}/"
            base_branch = ref[len(prefix):] if ref.startswith(prefix) else ref
    if not base_branch:
        for candidate in ("main", "master"):
            if (remote and _ref_exists(repo, f"{remote}/{candidate}")) or _ref_exists(repo, candidate):
                base_branch = candidate
                break
    base_ref = None
    if base_branch:
        if remote and _ref_exists(repo, f"{remote}/{base_branch}"):
            base_ref = f"{remote}/{base_branch}"
        elif _ref_exists(repo, base_branch):
            base_ref = base_branch
    return base_branch, base_ref


def _parse_porcelain_z(raw):
    staged = []
    unstaged = []
    untracked = []
    tokens = raw.split("\0")
    i = 0
    while i < len(tokens):
        entry = tokens[i]
        i += 1
        if not entry:
            continue
        code = entry[:2]
        path = entry[3:]
        if (code[0] in ("R", "C") or code[1] in ("R", "C")) and i < len(tokens):
            # In -z format, renames and copies include the original path as the next token.
            i += 1
        if code == "??":
            untracked.append(path)
            continue
        if code[0] not in (" ", "?"):
            staged.append(path)
        if code[1] not in (" ", "?"):
            unstaged.append(path)
    return {"staged": staged, "unstaged": unstaged, "untracked": untracked}


def _list_worktrees(repo):
    res = _git(repo, "worktree", "list", "--porcelain")
    if res.returncode != 0:
        return []
    worktrees = []
    current = {}
    for line in res.stdout.splitlines():
        if not line.strip():
            if current:
                worktrees.append(current)
                current = {}
            continue
        key, _, val = line.partition(" ")
        if key == "worktree":
            current["path"] = val
        elif key == "HEAD":
            current["head"] = val
        elif key == "branch":
            prefix = "refs/heads/"
            current["branch"] = val[len(prefix):] if val.startswith(prefix) else val
        elif key == "detached":
            current["detached"] = True
    if current:
        worktrees.append(current)
    return worktrees


def inspect_repo(repo, explicit_base=None, explicit_remote=None, check_tools=False):
    top = _git(repo, "rev-parse", "--show-toplevel")
    if top.returncode != 0:
        raise PlanError(f"Not a Git repository: {repo} ({top.stderr.strip()})")
    repo_root = top.stdout.strip()

    branch_res = _git(repo_root, "symbolic-ref", "--quiet", "--short", "HEAD")
    current_branch = branch_res.stdout.strip() if branch_res.returncode == 0 else None
    head_res = _git(repo_root, "rev-parse", "--verify", "--quiet", "HEAD")
    head_sha = head_res.stdout.strip() if head_res.returncode == 0 else None

    remote = _resolve_remote(repo_root, explicit_remote)
    base_branch, base_ref = _resolve_base(repo_root, explicit_base, remote)

    merge_base = None
    commits = []
    if base_ref and head_sha:
        mb = _git(repo_root, "merge-base", base_ref, "HEAD")
        if mb.returncode == 0:
            merge_base = mb.stdout.strip()
        log = _git(repo_root, "log", "--reverse", "--format=%H%x1f%s", f"{base_ref}..HEAD")
        if log.returncode == 0:
            for line in log.stdout.splitlines():
                if not line.strip():
                    continue
                sha, _, subject = line.partition("\x1f")
                files_res = _git(
                    repo_root, "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha
                )
                files = [f for f in files_res.stdout.splitlines() if f] if files_res.returncode == 0 else []
                commits.append({"sha": sha, "subject": subject, "files": files})

    st = _git(repo_root, "status", "--porcelain=v1", "-z")
    working_tree = _parse_porcelain_z(st.stdout) if st.returncode == 0 else {
        "staged": [], "unstaged": [], "untracked": []
    }

    result = {
        "repoRoot": repo_root,
        "currentBranch": current_branch,
        "headSha": head_sha,
        "remote": remote,
        "baseBranch": base_branch,
        "baseRef": base_ref,
        "mergeBase": merge_base,
        "commits": commits,
        "workingTree": working_tree,
        "worktrees": _list_worktrees(repo_root),
    }

    if check_tools:
        gh_auth = _run(["gh", "auth", "status"], cwd=repo_root)
        gh_stack_cmds = {}
        for subcmd in ("init", "link", "view"):
            chk = _run(["gh", "stack", subcmd, "--help"], cwd=repo_root)
            gh_stack_cmds[subcmd] = chk.returncode == 0
        result["tools"] = {
            "ghAuthenticated": gh_auth.returncode == 0,
            "ghStackAvailable": all(gh_stack_cmds.values()),
            "ghStackCommands": gh_stack_cmds,
        }

    return result


def _merge_tree_conflicts(repo, base_ref, branch_a, branch_b):
    """Return (supported, conflict_files) for an in-memory 3-way merge of two branches."""
    res = _git(repo, "merge-tree", "--write-tree", "--merge-base", base_ref, branch_a, branch_b)
    if res.returncode == 0:
        return True, []
    if res.returncode == 1:
        conflicts = []
        for line in res.stdout.splitlines():
            if line.startswith("CONFLICT"):
                conflicts.append(line)
        if not conflicts:
            # Parse stage entries from merge-tree output if no CONFLICT lines were printed.
            for line in res.stdout.splitlines():
                if "\t" in line:
                    _, _, fname = line.partition("\t")
                    if fname and fname not in conflicts:
                        conflicts.append(fname)
        return True, conflicts
    return False, []


def _diff_files(repo, ref_a, ref_b, three_dot=False):
    sep = "..." if three_dot else ".."
    res = _git(repo, "diff", "--name-only", f"{ref_a}{sep}{ref_b}")
    if res.returncode != 0:
        return []
    return [f for f in res.stdout.splitlines() if f]


def _source_changed_files(repo, base_ref, source_ref=None, source_worktree=None):
    files = set()
    if source_ref:
        files.update(_diff_files(repo, base_ref, source_ref, three_dot=True))
    if source_worktree:
        mb = _git(source_worktree, "merge-base", base_ref, "HEAD")
        compare_base = mb.stdout.strip() if mb.returncode == 0 else base_ref
        diff_res = _git(source_worktree, "diff", "--name-only", compare_base)
        if diff_res.returncode == 0:
            files.update(f for f in diff_res.stdout.splitlines() if f)
        untracked_res = _git(source_worktree, "ls-files", "--others", "--exclude-standard")
        if untracked_res.returncode == 0:
            files.update(f for f in untracked_res.stdout.splitlines() if f)
    return files


def verify_plan(plan, repo, base_ref=None, source_ref=None, source_worktree=None):
    shape = layout(plan)
    top = _git(repo, "rev-parse", "--show-toplevel")
    if top.returncode != 0:
        raise PlanError(f"Not a Git repository: {repo} ({top.stderr.strip()})")
    repo_root = top.stdout.strip()

    remote = _resolve_remote(repo_root)
    if not base_ref:
        _, base_ref = _resolve_base(repo_root, plan["base"], remote)
    if not base_ref or not _ref_exists(repo_root, base_ref):
        raise PlanError(f"Cannot resolve base ref for {plan['base']!r} in {repo_root}.")

    units_by_id = {u["id"]: u for u in plan["units"]}
    errors = []
    warnings = list(shape.get("warnings", []))
    checked_units = []
    covered_files = set()
    group_tips = []

    for group_idx, group in enumerate(shape["groups"], 1):
        ready_tip = None
        for layer_idx, layer in enumerate(group["layers"]):
            uid = layer["unit"]
            unit = units_by_id[uid]
            u_status = unit.get("status", "planned")
            if u_status not in ("ready", "published"):
                continue

            branch = unit.get("branch")
            if not branch:
                errors.append(f"Unit {uid!r} is {u_status} but has no 'branch'.")
                continue

            branch_ref = f"refs/heads/{branch}"
            sha_res = _git(repo_root, "rev-parse", "--verify", "--quiet", branch_ref)
            if sha_res.returncode != 0:
                errors.append(f"Unit {uid!r} branch {branch!r} does not exist.")
                continue
            actual_sha = sha_res.stdout.strip()

            recorded_head = unit.get("head")
            if recorded_head and recorded_head != actual_sha:
                errors.append(
                    f"Unit {uid!r} recorded head {recorded_head} does not match "
                    f"branch {branch!r} tip {actual_sha}."
                )

            worktree = unit.get("worktree")
            if worktree:
                if not Path(worktree).is_dir():
                    errors.append(f"Unit {uid!r} worktree {worktree!r} does not exist.")
                else:
                    wt_status = _git(worktree, "status", "--porcelain=v1")
                    if wt_status.returncode != 0:
                        errors.append(f"Unit {uid!r} worktree {worktree!r} is not a valid Git checkout.")
                    elif wt_status.stdout.strip():
                        errors.append(
                            f"Unit {uid!r} worktree {worktree!r} has uncommitted changes."
                        )

            if layer_idx == 0:
                parent_ref = base_ref
                parent_label = base_ref
            else:
                parent_uid = group["layers"][layer_idx - 1]["unit"]
                parent_unit = units_by_id[parent_uid]
                parent_status = parent_unit.get("status", "planned")
                if parent_status not in ("ready", "published"):
                    errors.append(
                        f"Unit {uid!r} is {u_status}, but parent layer {parent_uid!r} is {parent_status}."
                    )
                    continue
                parent_branch = parent_unit.get("branch")
                if not parent_branch or not _ref_exists(repo_root, f"refs/heads/{parent_branch}"):
                    errors.append(
                        f"Unit {uid!r} parent layer {parent_uid!r} branch {parent_branch!r} does not exist."
                    )
                    continue
                parent_ref = f"refs/heads/{parent_branch}"
                parent_label = parent_branch

            anc = _git(repo_root, "merge-base", "--is-ancestor", parent_ref, branch_ref)
            if anc.returncode != 0:
                errors.append(
                    f"Unit {uid!r} branch {branch!r} does not have parent {parent_label!r} as an ancestor."
                )
            else:
                cnt_res = _git(repo_root, "rev-list", "--count", f"{parent_ref}..{branch_ref}")
                commit_count = int(cnt_res.stdout.strip()) if cnt_res.returncode == 0 else 0
                changed = _diff_files(repo_root, parent_ref, branch_ref, three_dot=False)
                if commit_count == 0 or not changed:
                    errors.append(
                        f"Unit {uid!r} branch {branch!r} has no diff against {parent_label!r}."
                    )
                else:
                    covered_files.update(changed)
                    checked_units.append({
                        "unit": uid,
                        "branch": branch,
                        "head": actual_sha,
                        "parent": parent_label,
                        "commits": commit_count,
                        "files": changed,
                    })
                    ready_tip = (group_idx, uid, branch)

        if ready_tip:
            group_tips.append(ready_tip)

    conflicts = []
    merge_tree_supported = True
    for i in range(len(group_tips)):
        for j in range(i + 1, len(group_tips)):
            g_a, u_a, b_a = group_tips[i]
            g_b, u_b, b_b = group_tips[j]
            supported, conflict_lines = _merge_tree_conflicts(
                repo_root, base_ref, f"refs/heads/{b_a}", f"refs/heads/{b_b}"
            )
            if not supported:
                merge_tree_supported = False
                break
            if conflict_lines:
                conflicts.append({
                    "groups": [g_a, g_b],
                    "units": [u_a, u_b],
                    "branches": [b_a, b_b],
                    "details": conflict_lines,
                })
                warnings.append(
                    f"Independent groups {g_a} ({u_a}) and {g_b} ({u_b}) conflict when merged "
                    f"on {base_ref}; consider stacking them or separating overlapping edits."
                )
        if not merge_tree_supported:
            warnings.append(
                "Skipped pairwise conflict check because `git merge-tree --write-tree` is unavailable."
            )
            break

    missing_source_files = []
    effective_source_ref = source_ref or plan.get("sourceRef")
    if effective_source_ref or source_worktree:
        if effective_source_ref and not _ref_exists(repo_root, effective_source_ref):
            errors.append(f"Source ref {effective_source_ref!r} does not exist.")
        else:
            source_files = _source_changed_files(
                repo_root,
                base_ref,
                source_ref=effective_source_ref,
                source_worktree=source_worktree,
            )
            missing_source_files = sorted(source_files - covered_files)
            if missing_source_files:
                warnings.append(
                    "Some source files changed against base are not touched by any verified unit: "
                    + ", ".join(missing_source_files)
                )

    result = {
        "ok": not errors,
        "baseRef": base_ref,
        "checkedUnits": checked_units,
        "errors": errors,
        "warnings": warnings,
        "conflicts": conflicts,
        "missingSourceFiles": missing_source_files,
    }
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    insp = sub.add_parser("inspect", help="Inspect local Git state relative to the base branch.")
    insp.add_argument("--repo", default=".", help="Path inside the Git repository.")
    insp.add_argument("--base", help="Base branch name without remote prefix.")
    insp.add_argument("--remote", help="Remote name (defaults to pushDefault or origin).")
    insp.add_argument(
        "--check-tools",
        action="store_true",
        help="Also check gh auth status and gh stack command availability.",
    )

    sub.add_parser("layout", help="Validate the plan and print standalone PRs and stacks.").add_argument("plan")
    sub.add_parser("status", help="Print unit progress in publication order.").add_argument("plan")

    rec = sub.add_parser("record", help="Store progress on one unit.")
    rec.add_argument("plan")
    rec.add_argument("unit")
    rec.add_argument("--status", choices=STATUSES)
    for field in PROGRESS_FIELDS[1:]:
        rec.add_argument(f"--{field}")

    ver = sub.add_parser("verify", help="Verify ready/published branches before PR publication.")
    ver.add_argument("plan")
    ver.add_argument("--repo", default=".", help="Path inside the Git repository.")
    ver.add_argument("--base-ref", help="Exact Git ref for the base (for example origin/main).")
    ver.add_argument("--source-ref", help="Original commit/branch ref being split, for file coverage checks.")
    ver.add_argument(
        "--source-worktree",
        help="Original checkout path with uncommitted changes, for file coverage checks.",
    )

    args = parser.parse_args(argv)

    try:
        if args.command == "inspect":
            output = inspect_repo(
                args.repo,
                explicit_base=args.base,
                explicit_remote=args.remote,
                check_tools=args.check_tools,
            )
            exit_code = 0
        else:
            plan = load(args.plan)
            if args.command == "layout":
                output = layout(plan)
                exit_code = 0
            elif args.command == "status":
                output = status(plan)
                exit_code = 0
            elif args.command == "record":
                fields = {key: getattr(args, key) for key in PROGRESS_FIELDS}
                output = record(plan, args.unit, **fields)
                save(args.plan, plan)
                exit_code = 0
            else:
                output = verify_plan(
                    plan,
                    repo=args.repo,
                    base_ref=args.base_ref,
                    source_ref=args.source_ref,
                    source_worktree=args.source_worktree,
                )
                exit_code = 0 if output["ok"] else 2
    except PlanError as error:
        print(json.dumps({"error": str(error).splitlines()}, indent=2))
        return 2

    print(json.dumps(output, indent=2))
    return exit_code


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Deterministic helpers for Fix All: plan validation, PR layout, and progress records.

A plan file is JSON that lists the work items and the PR units that hold them:

    {
      "base": "main",
      "items": [{"id": "null-crash", "summary": "Parser crashes on empty input"}],
      "units": [
        {"id": "parser", "title": "Fix parser crash", "items": ["null-crash"],
         "dependsOn": [], "branch": "t3/fix-parser-crash"}
      ]
    }

`layout` validates the plan and groups the units: a unit without dependency edges is a
single PR on the base, and each set of connected units is one stack in dependency order.
`record` stores progress on a unit, and `status` reports progress in publication order.
"""

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path

STATUSES = ("planned", "implemented", "published", "blocked", "dropped")
PROGRESS_FIELDS = ("status", "branch", "worktree", "head", "pr", "note")


class PlanError(ValueError):
    """The plan file is not valid."""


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


def validate(plan):
    """Return a list of problems in the plan. An empty list means the plan is valid."""
    problems = []
    if not isinstance(plan.get("base"), str) or not plan["base"].strip():
        problems.append("The plan needs a non-empty string 'base'.")
    try:
        item_ids = _ids(plan.get("items"), "items")
        unit_ids = _ids(plan.get("units"), "units")
    except PlanError as error:
        return problems + [str(error)]

    owner = {}
    branches = {}
    for unit in plan["units"]:
        uid = unit["id"]
        if unit.get("status", "planned") not in STATUSES:
            problems.append(f"Unit {uid!r} has unknown status {unit.get('status')!r}.")
        items = unit.get("items")
        if not isinstance(items, list) or not items:
            problems.append(f"Unit {uid!r} needs a non-empty 'items' list.")
            items = []
        for item in items:
            if item not in item_ids:
                problems.append(f"Unit {uid!r} names unknown item {item!r}.")
            elif item in owner:
                problems.append(f"Item {item!r} is in units {owner[item]!r} and {uid!r}; put it in one unit.")
            else:
                owner[item] = uid
        deps = unit.get("dependsOn", [])
        if not isinstance(deps, list):
            problems.append(f"Unit {uid!r} needs 'dependsOn' as a list.")
            deps = []
        for dep in deps:
            if dep == uid:
                problems.append(f"Unit {uid!r} depends on itself.")
            elif dep not in unit_ids:
                problems.append(f"Unit {uid!r} depends on unknown unit {dep!r}.")
        branch = unit.get("branch")
        if branch is not None:
            if not isinstance(branch, str) or not branch.strip():
                problems.append(f"Unit {uid!r} has an empty 'branch'.")
            elif branch in branches:
                problems.append(f"Units {branches[branch]!r} and {uid!r} use the same branch {branch!r}.")
            elif branch == plan.get("base"):
                problems.append(f"Unit {uid!r} uses the base branch {branch!r} as its head.")
            else:
                branches[branch] = uid

    for item in item_ids:
        if item not in owner:
            problems.append(f"Item {item!r} is in no unit. Put it in a unit, or remove it from the plan.")

    if not problems:
        try:
            _topological(plan["units"])
        except PlanError as error:
            problems.append(str(error))
    return problems


def _deps(unit):
    return list(dict.fromkeys(unit.get("dependsOn", [])))


def _topological(units):
    """Order units so that each unit comes after its dependencies; ties keep plan order."""
    order = {unit["id"]: index for index, unit in enumerate(units)}
    pending = {unit["id"]: set(_deps(unit)) for unit in units}
    result = []
    while pending:
        ready = sorted((uid for uid, deps in pending.items() if not deps), key=order.get)
        if not ready:
            raise PlanError("The units have a dependency cycle: " + ", ".join(sorted(pending, key=order.get)) + ".")
        uid = ready[0]
        result.append(uid)
        del pending[uid]
        for deps in pending.values():
            deps.discard(uid)
    return result


def layout(plan):
    """Group the units into single PRs and stacks. The plan must be valid."""
    problems = validate(plan)
    if problems:
        raise PlanError("\n".join(problems))
    units = {unit["id"]: unit for unit in plan["units"]}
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

    ordered = _topological(plan["units"])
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
                "base": plan["base"] if below is None else (units[below].get("branch") or f"<branch of {below}>"),
                "dependsOn": _deps(unit),
            }
            extra = [] if below is None or below in layer["dependsOn"] else [below]
            if extra:
                layer["extraParents"] = extra
            layers.append(layer)
        groups.append({"kind": "single" if len(layers) == 1 else "stack", "layers": layers})

    linearized = [layer["unit"] for group in groups for layer in group["layers"] if layer.get("extraParents")]
    result = {"base": plan["base"], "groups": groups}
    if linearized:
        result["warnings"] = [
            f"Unit {uid!r} sits on a layer that it does not depend on, because a stack is a chain. "
            "Check that this is acceptable, or change the plan (merge the units, or drop a false dependency)."
            for uid in linearized
        ]
    return result


def record(plan, unit_id, **fields):
    units = {unit["id"]: unit for unit in plan.get("units", [])}
    if unit_id not in units:
        raise PlanError(f"Unknown unit {unit_id!r}.")
    if fields.get("status") is not None and fields["status"] not in STATUSES:
        raise PlanError(f"Unknown status {fields['status']!r}; use one of {', '.join(STATUSES)}.")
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
                "items": unit["items"],
                "status": unit.get("status", "planned"),
                "branch": unit.get("branch"),
                "base": layer["base"],
                "head": unit.get("head"),
                "pr": unit.get("pr"),
                "worktree": unit.get("worktree"),
                "note": unit.get("note"),
            })
    open_rows = [row for row in rows if row["status"] not in ("published", "dropped")]
    return {"complete": not open_rows, "units": rows,
            "open": [row["unit"] for row in open_rows]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("layout", help="Validate the plan and print its single PRs and stacks.").add_argument("plan")
    sub.add_parser("status", help="Print unit progress in publication order.").add_argument("plan")
    rec = sub.add_parser("record", help="Store progress on one unit.")
    rec.add_argument("plan")
    rec.add_argument("unit")
    rec.add_argument("--status", choices=STATUSES)
    for field in PROGRESS_FIELDS[1:]:
        rec.add_argument(f"--{field}")
    args = parser.parse_args(argv)

    try:
        plan = load(args.plan)
        if args.command == "layout":
            output = layout(plan)
        elif args.command == "status":
            output = status(plan)
        else:
            fields = {key: getattr(args, key) for key in PROGRESS_FIELDS}
            output = record(plan, args.unit, **fields)
            save(args.plan, plan)
    except PlanError as error:
        print(json.dumps({"error": str(error).splitlines()}, indent=2))
        return 2
    print(json.dumps(output, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

import io
import json
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from parallel_prs import PlanError, inspect_repo, layout, main, record, status, validate, verify_plan


def plan(units, items=None, base="main"):
    data = {"base": base, "units": units}
    if items is not None:
        data["items"] = [
            item if isinstance(item, dict) else {"id": item, "summary": item}
            for item in items
        ]
    return data


def unit(uid, deps=(), branch=None, items=None, status_val=None):
    entry = {
        "id": uid,
        "title": f"feat: {uid}",
        "dependsOn": list(deps),
        "branch": branch if branch is not None else f"t3/{uid}",
    }
    if items is not None:
        entry["items"] = list(items)
    if status_val is not None:
        entry["status"] = status_val
    return entry


def _git(repo, *args):
    res = subprocess.run(
        ["git", "-C", str(repo), *args],
        text=True,
        capture_output=True,
        check=True,
    )
    return res.stdout.strip()


def _init_repo(path):
    _git(path, "init", "-b", "main")
    _git(path, "config", "user.name", "Test User")
    _git(path, "config", "user.email", "test@example.com")
    (Path(path) / "base.txt").write_text("line1\nline2\nline3\n")
    _git(path, "add", "base.txt")
    _git(path, "commit", "-m", "initial")


class ValidateTests(unittest.TestCase):
    def test_valid_plan_without_items(self):
        self.assertEqual(validate(plan([unit("a"), unit("b", ["a"])])), [])

    def test_valid_plan_with_items_and_dropped_entries(self):
        data = plan(
            [
                unit("a", items=["x"]),
                unit("b", ["a"], items=["y"]),
                unit("old", status_val="dropped"),
            ],
            items=["x", "y", {"id": "z", "summary": "skip", "status": "dropped"}],
        )
        self.assertEqual(validate(data), [])

    def test_reports_coverage_reference_and_branch_problems(self):
        data = plan(
            [
                unit("a", items=["x", "ghost", "skip"]),
                unit("b", ["a", "missing", "b"], branch="t3/a", items=["x"]),
                unit("c", branch="bad branch name", items=["w"]),
            ],
            items=["x", "y", "w", {"id": "skip", "status": "dropped"}],
        )
        text = "\n".join(validate(data))
        self.assertIn("unknown item 'ghost'", text)
        self.assertIn("dropped item 'skip'", text)
        self.assertIn("Item 'x' is in units 'a' and 'b'", text)
        self.assertIn("unknown unit 'missing'", text)
        self.assertIn("Unit 'b' depends on itself", text)
        self.assertIn("same branch 't3/a'", text)
        self.assertIn("invalid branch name 'bad branch name'", text)
        self.assertIn("Item 'y' is in no unit", text)

    def test_rejects_base_as_head_cycles_and_dropped_dependency(self):
        self.assertIn("base branch", "\n".join(validate(plan([unit("a", branch="main")]))))
        cyclic = plan([unit("a", ["b"]), unit("b", ["a"])])
        self.assertIn("dependency cycle: a, b", "\n".join(validate(cyclic)))
        dep_dropped = plan([unit("a", status_val="dropped"), unit("b", ["a"])])
        self.assertIn("depends on dropped unit 'a'", "\n".join(validate(dep_dropped)))


class LayoutTests(unittest.TestCase):
    def test_independent_units_are_standalone_prs(self):
        shape = layout(plan([unit("a"), unit("b")]))
        self.assertEqual([g["kind"] for g in shape["groups"]], ["standalone", "standalone"])
        self.assertEqual([g["layers"][0]["base"] for g in shape["groups"]], ["main", "main"])
        self.assertNotIn("warnings", shape)

    def test_dependent_units_form_stack_in_dependency_order(self):
        shape = layout(plan([
            unit("api", ["core"]),
            unit("solo"),
            unit("core"),
            unit("ui", ["api"]),
        ]))
        kinds = [(g["kind"], [l["unit"] for l in g["layers"]]) for g in shape["groups"]]
        self.assertEqual(kinds, [("standalone", ["solo"]), ("stack", ["core", "api", "ui"])])
        bases = [l["base"] for l in shape["groups"][1]["layers"]]
        self.assertEqual(bases, ["main", "t3/core", "t3/api"])

    def test_redundant_transitive_edge_produces_no_warning(self):
        shape = layout(plan([unit("a"), unit("b", ["a"]), unit("c", ["a", "b"])]))
        self.assertNotIn("warnings", shape)
        self.assertEqual([l["unit"] for l in shape["groups"][0]["layers"]], ["a", "b", "c"])

    def test_branching_and_diamond_dependencies_warn(self):
        shape = layout(plan([
            unit("core"),
            unit("left", ["core"]),
            unit("right", ["core"]),
            unit("top", ["left", "right"]),
        ]))
        layers = shape["groups"][0]["layers"]
        self.assertEqual([l["unit"] for l in layers], ["core", "left", "right", "top"])
        self.assertEqual(layers[2]["extraParents"], ["left"])
        self.assertNotIn("extraParents", layers[3])
        self.assertEqual(len(shape["warnings"]), 1)

    def test_invalid_plan_raises(self):
        with self.assertRaises(PlanError):
            layout(plan([unit("a", ["a"])]))


class ProgressTests(unittest.TestCase):
    def test_record_and_status(self):
        data = plan([unit("core"), unit("api", ["core"]), unit("skip", status_val="dropped")])
        record(data, "core", status="published", head="abc", pr="https://github.com/o/r/pull/1")
        report = status(data)
        self.assertFalse(report["complete"])
        self.assertEqual(report["open"], ["api"])
        self.assertEqual(report["droppedUnits"], ["skip"])
        record(data, "api", status="blocked", note="waiting on schema")
        self.assertEqual(status(data)["blocked"], ["api"])
        record(data, "api", status="published", pr="https://github.com/o/r/pull/2")
        self.assertTrue(status(data)["complete"])

    def test_cli_record_persists_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "plan.json"
            path.write_text(json.dumps(plan([unit("a")])))
            with redirect_stdout(io.StringIO()):
                self.assertEqual(main(["record", str(path), "a", "--status", "ready", "--head", "abc"]), 0)
            saved = json.loads(path.read_text())["units"][0]
            self.assertEqual((saved["status"], saved["head"]), ("ready", "abc"))
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(main(["record", str(path), "a", "--branch", "main"]), 2)
            self.assertIn("base branch", out.getvalue())
            self.assertEqual(json.loads(path.read_text())["units"][0]["branch"], "t3/a")


class GitIntegrationTests(unittest.TestCase):
    def test_inspect_reads_commits_working_tree_and_worktrees(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            _init_repo(repo)
            _git(repo, "checkout", "-b", "feat/big")
            (repo / "a.txt").write_text("hello\n")
            _git(repo, "add", "a.txt")
            _git(repo, "commit", "-m", "add a")
            (repo / "staged file.txt").write_text("staged\n")
            _git(repo, "add", "staged file.txt")
            (repo / "a.txt").write_text("modified\n")
            (repo / "untracked.txt").write_text("new\n")

            info = inspect_repo(repo, explicit_base="main")
            self.assertEqual(info["currentBranch"], "feat/big")
            self.assertEqual(info["baseBranch"], "main")
            self.assertEqual(len(info["commits"]), 1)
            self.assertEqual(info["commits"][0]["files"], ["a.txt"])
            self.assertEqual(info["workingTree"]["staged"], ["staged file.txt"])
            self.assertEqual(info["workingTree"]["unstaged"], ["a.txt"])
            self.assertEqual(info["workingTree"]["untracked"], ["untracked.txt"])
            self.assertEqual(len(info["worktrees"]), 1)

    def test_verify_valid_standalone_and_stack_plus_source_coverage(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            _init_repo(repo)

            # Original branch with 3 changed files
            _git(repo, "checkout", "-b", "orig")
            (repo / "core.txt").write_text("core\n")
            (repo / "api.txt").write_text("api\n")
            (repo / "docs.txt").write_text("docs\n")
            (repo / "forgotten.txt").write_text("oops\n")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "big change")

            # Split into stack (core -> api) and standalone (docs)
            _git(repo, "checkout", "-b", "t3/core", "main")
            (repo / "core.txt").write_text("core\n")
            _git(repo, "add", "core.txt")
            _git(repo, "commit", "-m", "core")
            core_sha = _git(repo, "rev-parse", "HEAD")

            _git(repo, "checkout", "-b", "t3/api", "t3/core")
            (repo / "api.txt").write_text("api\n")
            _git(repo, "add", "api.txt")
            _git(repo, "commit", "-m", "api")
            api_sha = _git(repo, "rev-parse", "HEAD")

            _git(repo, "checkout", "-b", "t3/docs", "main")
            (repo / "docs.txt").write_text("docs\n")
            _git(repo, "add", "docs.txt")
            _git(repo, "commit", "-m", "docs")
            docs_sha = _git(repo, "rev-parse", "HEAD")

            data = plan([
                unit("core", branch="t3/core", status_val="ready"),
                unit("api", ["core"], branch="t3/api", status_val="ready"),
                unit("docs", branch="t3/docs", status_val="ready"),
            ])
            data["units"][0]["head"] = core_sha
            data["units"][1]["head"] = api_sha
            data["units"][2]["head"] = docs_sha

            res = verify_plan(data, repo, base_ref="main", source_ref="orig")
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["errors"], [])
            self.assertEqual(res["conflicts"], [])
            self.assertEqual(res["missingSourceFiles"], ["forgotten.txt"])
            self.assertEqual(len(res["checkedUnits"]), 3)

    def test_verify_detects_ancestry_head_dirty_empty_and_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            _init_repo(repo)

            # Two independent branches editing the same line -> merge conflict warning
            _git(repo, "checkout", "-b", "t3/left", "main")
            (repo / "base.txt").write_text("left-change\nline2\nline3\n")
            _git(repo, "add", "base.txt")
            _git(repo, "commit", "-m", "left")

            _git(repo, "checkout", "-b", "t3/right", "main")
            (repo / "base.txt").write_text("right-change\nline2\nline3\n")
            _git(repo, "add", "base.txt")
            _git(repo, "commit", "-m", "right")

            conflict_plan = plan([
                unit("left", branch="t3/left", status_val="ready"),
                unit("right", branch="t3/right", status_val="ready"),
            ])
            res = verify_plan(conflict_plan, repo, base_ref="main")
            self.assertTrue(res["ok"])
            self.assertEqual(len(res["conflicts"]), 1)

            # Broken ancestry: stack child branched from main instead of parent
            broken = plan([
                unit("parent", branch="t3/left", status_val="ready"),
                unit("child", ["parent"], branch="t3/right", status_val="ready"),
            ])
            broken["units"][0]["head"] = "0000000"
            res_bad = verify_plan(broken, repo, base_ref="main")
            self.assertFalse(res_bad["ok"])
            err_text = "\n".join(res_bad["errors"])
            self.assertIn("does not match branch 't3/left' tip", err_text)
            self.assertIn("does not have parent 't3/left' as an ancestor", err_text)

            # Empty branch and dirty worktree
            _git(repo, "checkout", "-b", "t3/empty", "main")
            (repo / "dirty.txt").write_text("uncommitted\n")
            empty_plan = plan([unit("empty", branch="t3/empty", status_val="ready")])
            empty_plan["units"][0]["worktree"] = str(repo)
            res_empty = verify_plan(empty_plan, repo, base_ref="main")
            self.assertFalse(res_empty["ok"])
            err_text = "\n".join(res_empty["errors"])
            self.assertIn("uncommitted changes", err_text)
            self.assertIn("has no diff against 'main'", err_text)

    def test_verify_source_worktree_and_unready_parent_via_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            _init_repo(repo)

            # Create a ready branch for one file while the original checkout keeps two uncommitted files.
            _git(repo, "checkout", "-b", "t3/part1", "main")
            (repo / "part1.txt").write_text("one\n")
            _git(repo, "add", "part1.txt")
            _git(repo, "commit", "-m", "part1")

            _git(repo, "checkout", "main")
            (repo / "part1.txt").write_text("one\n")
            (repo / "part2.txt").write_text("two\n")

            plan_path = Path(tmp) / "plan.json"
            plan_path.write_text(json.dumps(plan([
                unit("part1", branch="t3/part1", status_val="ready"),
            ])))
            out = io.StringIO()
            with redirect_stdout(out):
                code = main([
                    "verify", str(plan_path),
                    "--repo", str(repo),
                    "--base-ref", "main",
                    "--source-worktree", str(repo),
                ])
            self.assertEqual(code, 0)
            payload = json.loads(out.getvalue())
            self.assertEqual(payload["missingSourceFiles"], ["part2.txt"])

            # Upper stack layer ready while parent layer is blocked must fail verification.
            blocked_plan = plan([
                unit("parent", branch="t3/part1", status_val="blocked"),
                unit("child", ["parent"], branch="t3/part1", status_val="ready"),
            ])
            blocked_plan["units"][1]["branch"] = "t3/child"
            _git(repo, "branch", "t3/child", "t3/part1")
            res_blocked = verify_plan(blocked_plan, repo, base_ref="main")
            self.assertFalse(res_blocked["ok"])
            self.assertIn("parent layer 'parent' is blocked", "\n".join(res_blocked["errors"]))


if __name__ == "__main__":
    unittest.main()

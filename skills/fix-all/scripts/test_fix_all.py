import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from fix_all import PlanError, layout, main, record, status, validate


def plan(units, items=None, base="main"):
    if items is None:
        items = sorted({item for unit in units for item in unit["items"]})
    return {"base": base, "items": [{"id": item, "summary": item} for item in items], "units": units}


def unit(uid, items, deps=(), branch=None):
    entry = {"id": uid, "title": uid.title(), "items": list(items), "dependsOn": list(deps)}
    entry["branch"] = branch or f"t3/{uid}"
    return entry


class ValidateTests(unittest.TestCase):
    def test_valid_plan_has_no_problems(self):
        self.assertEqual(validate(plan([unit("a", ["x"]), unit("b", ["y"], ["a"])])), [])

    def test_reports_coverage_and_reference_problems(self):
        problems = validate(plan(
            [unit("a", ["x", "ghost"]), unit("b", ["x"], ["a", "missing", "b"], branch="t3/a")],
            items=["x", "y"]))
        text = "\n".join(problems)
        self.assertIn("unknown item 'ghost'", text)
        self.assertIn("Item 'x' is in units 'a' and 'b'", text)
        self.assertIn("unknown unit 'missing'", text)
        self.assertIn("Unit 'b' depends on itself", text)
        self.assertIn("same branch 't3/a'", text)
        self.assertIn("Item 'y' is in no unit", text)

    def test_rejects_base_as_head_and_cycles(self):
        self.assertIn("base branch", "\n".join(validate(plan([unit("a", ["x"], branch="main")]))))
        cyclic = plan([unit("a", ["x"], ["b"]), unit("b", ["y"], ["a"])])
        self.assertIn("dependency cycle: a, b", "\n".join(validate(cyclic)))

    def test_rejects_missing_lists(self):
        self.assertTrue(validate({"base": "main", "items": [], "units": []}))
        self.assertTrue(validate({"items": [{"id": "x"}], "units": [unit("a", ["x"])]}))


class LayoutTests(unittest.TestCase):
    def test_independent_units_are_single_prs_on_the_base(self):
        shape = layout(plan([unit("a", ["x"]), unit("b", ["y"])]))
        self.assertEqual([group["kind"] for group in shape["groups"]], ["single", "single"])
        self.assertEqual([group["layers"][0]["base"] for group in shape["groups"]], ["main", "main"])
        self.assertNotIn("warnings", shape)

    def test_dependent_units_form_a_stack_in_dependency_order(self):
        shape = layout(plan([
            unit("api", ["y"], ["core"]),
            unit("solo", ["z"]),
            unit("core", ["x"]),
            unit("ui", ["w"], ["api"]),
        ]))
        kinds = [(group["kind"], [layer["unit"] for layer in group["layers"]]) for group in shape["groups"]]
        self.assertEqual(kinds, [("single", ["solo"]), ("stack", ["core", "api", "ui"])])
        bases = [layer["base"] for layer in shape["groups"][1]["layers"]]
        self.assertEqual(bases, ["main", "t3/core", "t3/api"])

    def test_branching_dependencies_are_linearized_with_a_warning(self):
        shape = layout(plan([unit("core", ["x"]), unit("left", ["y"], ["core"]), unit("right", ["z"], ["core"])]))
        layers = shape["groups"][0]["layers"]
        self.assertEqual([layer["unit"] for layer in layers], ["core", "left", "right"])
        self.assertEqual(layers[2]["extraParents"], ["left"])
        self.assertEqual(len(shape["warnings"]), 1)

    def test_invalid_plan_raises(self):
        with self.assertRaises(PlanError):
            layout(plan([unit("a", ["x"], ["a"])]))


class ProgressTests(unittest.TestCase):
    def test_record_and_status(self):
        data = plan([unit("core", ["x"]), unit("api", ["y"], ["core"])])
        record(data, "core", status="published", head="abc", pr="https://github.com/o/r/pull/1")
        report = status(data)
        self.assertFalse(report["complete"])
        self.assertEqual(report["open"], ["api"])
        self.assertEqual(report["units"][0]["pr"], "https://github.com/o/r/pull/1")
        record(data, "api", status="published")
        self.assertTrue(status(data)["complete"])

    def test_record_rejects_unknown_unit_status_and_branch_clash(self):
        data = plan([unit("a", ["x"]), unit("b", ["y"])])
        with self.assertRaises(PlanError):
            record(data, "nope", status="published")
        with self.assertRaises(PlanError):
            record(data, "a", status="merged")
        with self.assertRaises(PlanError):
            record(data, "a", branch="t3/b")

    def test_cli_record_writes_the_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "plan.json"
            path.write_text(json.dumps(plan([unit("a", ["x"])])))
            with redirect_stdout(io.StringIO()):
                self.assertEqual(main(["record", str(path), "a", "--status", "implemented", "--head", "abc"]), 0)
            saved = json.loads(path.read_text())["units"][0]
            self.assertEqual((saved["status"], saved["head"]), ("implemented", "abc"))
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(main(["record", str(path), "a", "--status", "implemented", "--branch", "main"]), 2)
            self.assertIn("base branch", out.getvalue())
            self.assertEqual(json.loads(path.read_text())["units"][0].get("branch"), "t3/a")


if __name__ == "__main__":
    unittest.main()

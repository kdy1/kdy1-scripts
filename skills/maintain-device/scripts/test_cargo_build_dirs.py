"""Offline checks on temporary directories only; cargo is never run and no real build dir is touched."""

import argparse
import os
from pathlib import Path
import tempfile
import time
import unittest
from contextlib import contextmanager
from unittest.mock import patch

import cargo_build_dirs as cbd
import disk_cleanup as base


HOUR = base.HOUR
TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n"


@contextmanager
def hold_lock(path):
    with path.open("r+b") as handle:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
        yield


@contextmanager
def mock_cwds(paths):
    with patch.object(base, "process_cwds", return_value=paths), \
            patch.object(cbd.WindowsCwds, "get", return_value=paths):
        yield


def touch_tree(path, age):
    stamp = time.time() - age
    for directory, dirs, files in os.walk(path):
        for name in dirs + files:
            os.utime(os.path.join(directory, name), (stamp, stamp))
    os.utime(path, (stamp, stamp))


def args(**overrides):
    values = {"root": None, "dry_run": False, "search_root": [], "prune": [], "exclude": [],
              "orphan_idle_hours": cbd.ORPHAN_IDLE_HOURS, "agent_idle_hours": base.AGENT_IDLE_HOURS,
              "project_idle_hours": base.PROJECT_IDLE_HOURS, "skipped_limit": 50}
    values.update(overrides)
    return argparse.Namespace(**values)


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name).resolve()
        self.root = self.base / "ram" / "cargo"
        self.root.mkdir(parents=True)
        self.home = self.base / "home"
        self.home.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def build_dir(self, name, age, tag=True):
        path = self.root / name[:2] / name[2:]
        (path / "debug" / "build" / "anyhow" / "0123").mkdir(parents=True)
        (path / "debug" / "build" / "anyhow" / "0123" / "lib.rlib").write_bytes(b"x" * 4096)
        (path / "debug" / ".cargo-build-lock").write_text("")
        if tag:
            (path / "CACHEDIR.TAG").write_text(TAG)
        touch_tree(path, age)
        return path

    def workspace(self, relative):
        path = self.home / relative
        path.mkdir(parents=True, exist_ok=True)
        (path / "Cargo.toml").write_text("[workspace]\n")
        return path

    def metadata_for(self, table):
        """Fake `cargo metadata`: table maps workspace dir -> (build dir, member dirs)."""
        calls = []

        def metadata(directory):
            calls.append(directory)
            entry = table.get(directory)
            if entry is None:
                return None
            build, members = entry
            return {"build_directory": str(build), "workspace_root": str(directory),
                    "packages": [{"manifest_path": str(m / "Cargo.toml")} for m in members]}
        return metadata, calls


class ConfigTest(unittest.TestCase):
    def test_template_must_end_with_workspace_hash(self):
        root = Path.cwd() / "ram" / "cargo"
        self.assertEqual(cbd.root_from_template((root / cbd.PLACEHOLDER).as_posix()), root)
        self.assertEqual(cbd.root_from_template(str(root / cbd.PLACEHOLDER)), root)
        self.assertIsNone(cbd.root_from_template("/mnt/ram/cargo"))
        self.assertIsNone(cbd.root_from_template("{workspace-root}/x/{workspace-path-hash}"))
        self.assertIsNone(cbd.root_from_template("rel/{workspace-path-hash}"))
        self.assertIsNone(cbd.root_from_template(None))

    def test_reads_cargo_home_config_and_env_override(self):
        with tempfile.TemporaryDirectory() as home:
            root = Path(home) / "cargo"
            Path(home, "config.toml").write_text(
                f"[build]\nbuild-dir = '{root / cbd.PLACEHOLDER}'\n")
            self.assertEqual(cbd.configured_root({"CARGO_HOME": home}), root)
            other = Path(home) / "other"
            env = {"CARGO_HOME": home, "CARGO_BUILD_BUILD_DIR": str(other / cbd.PLACEHOLDER)}
            self.assertEqual(cbd.configured_root(env), other)
            Path(home, "config.toml").write_text('[build]\ntarget-dir = "/x"\n')
            self.assertIsNone(cbd.configured_root({"CARGO_HOME": home}))

    def test_expands_cargo_cache_home_to_cargo_home(self):
        with tempfile.TemporaryDirectory() as home:
            template = "{cargo-cache-home}/build/" + cbd.PLACEHOLDER
            self.assertEqual(cbd.root_from_template(template, Path(home)), Path(home) / "build")
            self.assertIsNone(cbd.root_from_template(template))
            self.assertIsNone(cbd.root_from_template("{unknown}/build/" + cbd.PLACEHOLDER, Path(home)))
            Path(home, "config.toml").write_text(f"[build]\nbuild-dir = '{template}'\n")
            self.assertEqual(cbd.configured_root({"CARGO_HOME": home}), Path(home) / "build")

    def test_cargo_cache_home_defaults_to_user_cargo_directory(self):
        with tempfile.TemporaryDirectory() as user, \
                patch.dict(os.environ, {"HOME": user, "USERPROFILE": user}):
            cargo = Path(user) / ".cargo"
            cargo.mkdir()
            (cargo / "config.toml").write_text(
                "[build]\nbuild-dir = '{cargo-cache-home}/build/{workspace-path-hash}'\n")
            self.assertEqual(cbd.configured_root({}), cargo / "build")

    def test_parse_handles_dotted_key(self):
        self.assertEqual(cbd.parse_build_dir('build.build-dir = "/a/{workspace-path-hash}"\n'),
                         "/a/{workspace-path-hash}")


class LayoutTest(Fixture):
    def test_only_hash_layout_with_tag_or_empty_skeleton(self):
        tagged = self.build_dir("aa0123456789abcd", 0)
        untagged = self.build_dir("bb0123456789abcd", 0, tag=False)
        skeleton = self.root / "cc" / "0123456789abcd" / "debug" / "build"
        skeleton.mkdir(parents=True)
        (self.root / "dd").mkdir()
        (self.root / "dd" / "not-a-hash").mkdir()
        (self.root / "ee").mkdir()
        link = self.root / "ee" / "0123456789abcd"
        if os.name == "nt":
            import subprocess
            subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(tagged)],
                           check=True, capture_output=True)
        else:
            link.symlink_to(tagged, target_is_directory=True)
        found = cbd.build_dirs(self.root)
        self.assertEqual(found, [tagged, skeleton.parent.parent])
        self.assertNotIn(untagged, found)

    def test_lock_held_by_running_cargo(self):
        path = self.build_dir("aa0123456789abcd", 0)
        self.assertIsNone(cbd.locked(path))
        with hold_lock(path / "debug" / ".cargo-build-lock"):
            self.assertEqual(cbd.locked(path), path / "debug" / ".cargo-build-lock")


class WalkTest(Fixture):
    def test_stops_at_manifest_but_enters_hidden_dirs(self):
        top = self.workspace("repo")
        (top / ".git").mkdir()
        self.workspace("repo/crates/member")
        nested = self.workspace("repo/.t3-tmp/review")
        self.workspace("repo/node_modules/pkg")
        found = cbd.find_manifest_dirs([self.home], [])
        self.assertEqual(found, [top, nested])

    def test_depth_limit_below_checkout(self):
        repo = self.home / "mono"
        (repo / ".git").mkdir(parents=True)
        shallow = self.workspace("mono/apps/app/src-tauri")
        self.workspace("mono/a/b/c/d/e")
        self.assertEqual(cbd.find_manifest_dirs([self.home], []), [shallow])

    def test_prune_paths(self):
        self.workspace("vendor/x")
        self.assertEqual(cbd.find_manifest_dirs([self.home], [self.home / "vendor"]), [])

    def test_members_are_not_run_again(self):
        top = self.workspace("repo")
        member = self.workspace("repo/sub")
        metadata, calls = self.metadata_for({top: (self.root / "aa" / "x", [top, member])})
        mapping, scan = cbd.workspace_map([top, member], metadata)
        self.assertEqual(calls, [top])
        self.assertEqual(mapping, {str(self.root / "aa" / "x"): str(top)})
        self.assertTrue(scan["buildDirectoryReported"])

    def test_old_cargo_without_build_directory(self):
        top = self.workspace("repo")
        mapping, scan = cbd.workspace_map([top], lambda d: {"packages": []})
        self.assertIsNone(mapping)
        self.assertFalse(scan["buildDirectoryReported"])
        mapping, scan = cbd.workspace_map([top], lambda d: None)
        self.assertIsNone(mapping)
        self.assertEqual(scan["metadataFailures"], 1)
        self.assertEqual(cbd.workspace_map([], lambda d: None)[0], {})


class CleanTest(Fixture):
    def run_clean(self, table, **overrides):
        metadata, _ = self.metadata_for(table)
        with mock_cwds([]), \
                patch.object(base, "AGENT_ROOTS", [str(self.home / "agent")]):
            return cbd.clean(args(root=str(self.root), search_root=[str(self.home)],
                                  **overrides), metadata)

    def test_orphans_and_idle_workspaces(self):
        old_orphan = self.build_dir("aa0123456789abcd", 2 * HOUR)
        new_orphan = self.build_dir("ab0123456789abcd", 0.5 * HOUR)
        agent = self.workspace("agent/wt")
        idle_agent = self.build_dir("ac0123456789abcd", 30 * HOUR)
        project = self.workspace("projects/p")
        idle_project = self.build_dir("ad0123456789abcd", 30 * HOUR)
        report = self.run_clean({agent: (idle_agent, []), project: (idle_project, [])})
        removed = {a["path"]: a["kind"] for a in report["actions"] if a["status"] == "removed"}
        self.assertEqual(removed, {str(old_orphan): "orphan", str(idle_agent): "agent-workspace"})
        self.assertFalse(old_orphan.exists())
        self.assertFalse(old_orphan.parent.exists())
        self.assertTrue(new_orphan.exists())
        self.assertTrue(idle_project.exists())
        self.assertEqual(report["skippedByReason"], {"active": 2})
        self.assertEqual(report["errors"], [])

    def test_dry_run_keeps_everything(self):
        orphan = self.build_dir("aa0123456789abcd", 2 * HOUR)
        report = self.run_clean({}, dry_run=True)
        self.assertEqual([a["status"] for a in report["actions"]], ["would-remove"])
        self.assertGreater(report["freedBytes"], 0)
        self.assertTrue(orphan.exists())

    def test_locked_build_dir_is_kept(self):
        orphan = self.build_dir("aa0123456789abcd", 2 * HOUR)
        with hold_lock(orphan / "debug" / ".cargo-build-lock"):
            report = self.run_clean({})
        self.assertTrue(orphan.exists())
        self.assertEqual(report["skippedByReason"], {"locked": 1})

    def test_process_in_workspace_and_exclude(self):
        busy = self.workspace("agent/busy")
        busy_dir = self.build_dir("aa0123456789abcd", 30 * HOUR)
        excluded = self.workspace("agent/excluded")
        excluded_dir = self.build_dir("ab0123456789abcd", 30 * HOUR)
        metadata, _ = self.metadata_for({busy: (busy_dir, []), excluded: (excluded_dir, [])})
        with mock_cwds([busy / "crates"]), \
                patch.object(base, "AGENT_ROOTS", [str(self.home / "agent")]):
            report = cbd.clean(args(root=str(self.root), search_root=[str(self.home)],
                                    exclude=[str(excluded)]), metadata)
        self.assertTrue(busy_dir.exists())
        self.assertTrue(excluded_dir.exists())
        self.assertEqual(report["skippedByReason"], {"process": 1, "excluded": 1})

    def test_unmapped_when_cargo_reports_no_build_directory(self):
        self.workspace("agent/wt")
        stale = self.build_dir("aa0123456789abcd", 30 * HOUR)
        with mock_cwds([]):
            report = cbd.clean(args(root=str(self.root), search_root=[str(self.home)]),
                               lambda d: {"packages": []})
        self.assertTrue(stale.exists())
        self.assertEqual(report["skipped"][0]["kind"], "unmapped")

    def test_missing_root_is_reported(self):
        report = cbd.clean(args(root=str(self.base / "missing")), lambda d: None)
        self.assertTrue(report["configured"])
        self.assertEqual(report["actions"], [])
        self.assertIn("does not exist", cbd.summary(report))

    @unittest.skipUnless(os.name == "nt", "Windows process enumeration")
    def test_keeps_mapped_workspace_without_process_cwds(self):
        workspace = self.workspace("agent/wt")
        stale = self.build_dir("aa0123456789abcd", 8 * 24 * HOUR)
        metadata, _ = self.metadata_for({workspace: (stale, [])})
        with mock_cwds(None):
            report = cbd.clean(args(root=str(self.root), search_root=[str(self.home)]), metadata)
        self.assertTrue(stale.exists())
        self.assertEqual(report["skippedByReason"], {"process": 1})


if __name__ == "__main__":
    unittest.main()

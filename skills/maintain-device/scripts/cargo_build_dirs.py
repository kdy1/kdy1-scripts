#!/usr/bin/env python3
"""Remove idle Cargo build directories from a shared build-dir root, such as a RAM disk.

Cargo's `build.build-dir = "<root>/{workspace-path-hash}"` gives each workspace its own directory
at `<root>/<2 hex>/<14 hex>`. Cargo never deletes one, so the root fills up with the build files of
workspaces that no longer exist. This helper maps every Cargo workspace it can find to its build
directory with `cargo metadata`, then removes:

- orphans: build directories of no existing workspace, idle for at least 1 hour;
- idle build directories of existing workspaces, after the same idle thresholds as `target/`
  directories in `disk_cleanup.py` (24 hours under agent roots, 7 days elsewhere).
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

if os.name == "nt":
    import msvcrt
else:
    import fcntl

import disk_cleanup as base


PLACEHOLDER = "{workspace-path-hash}"
ORPHAN_IDLE_HOURS = 1
SEARCH_ROOTS = ["~", tempfile.gettempdir()] if os.name == "nt" else [
    "~", "/tmp", "/private/tmp",
]
# Directories that hold no workspace of the user, or only vendored and test manifests.
PRUNE_NAMES = {".git", ".hg", ".svn", "target", "node_modules", ".cargo", ".rustup", ".cache",
               ".npm", ".Trash", "Library"}
LOCK_NAMES = (".cargo-build-lock", ".cargo-lock")
HASH_DIR = re.compile(r"^[0-9a-f]{2}$")
HASH_SUBDIR = re.compile(r"^[0-9a-f]{14}$")
METADATA_TIMEOUT = 120
# How far below a git checkout root to look for Cargo.toml, for example apps/<app>/src-tauri.
CHECKOUT_DEPTH = 4


def parse_build_dir(text):
    """Return the `build.build-dir` value of a Cargo config file, or None."""
    try:
        import tomllib
    except ImportError:  # Python < 3.11: read the two common spellings only.
        tomllib = None
    if tomllib is not None:
        try:
            value = tomllib.loads(text).get("build", {}).get("build-dir")
        except (tomllib.TOMLDecodeError, AttributeError):
            return None
        return value if isinstance(value, str) else None
    section = None
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if line.startswith("["):
            section = line.strip("[] ")
            continue
        match = re.match(r"""^(build\.)?build-dir\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')$""", line)
        if match and (match.group(1) or section == "build"):
            value = match.group(2)
            if value.startswith("'"):
                return value[1:-1]
            try:
                return json.loads(value)
            except ValueError:
                return None
    return None


CARGO_CACHE_HOME = "{cargo-cache-home}"


def root_from_template(template, cargo_home=None):
    """Return the directory that holds per-workspace build directories, or None.

    `{cargo-cache-home}` expands to `cargo_home`, which Cargo sets to `$CARGO_HOME`.
    """
    if not template:
        return None
    if os.altsep:
        template = template.replace(os.altsep, os.sep)
    suffix = os.sep + PLACEHOLDER
    if not template.endswith(suffix):
        return None
    prefix = template[:-len(PLACEHOLDER)]
    if CARGO_CACHE_HOME in prefix:
        if not cargo_home:
            return None
        prefix = prefix.replace(CARGO_CACHE_HOME, str(cargo_home))
    prefix = os.path.expanduser(prefix)
    if "{" in prefix or not os.path.isabs(prefix):
        return None
    return Path(prefix)


def configured_root(environ=None):
    """Read the user-level build-dir template from the environment or `$CARGO_HOME/config.toml`."""
    environ = os.environ if environ is None else environ
    cargo_home = Path(environ.get("CARGO_HOME") or os.path.expanduser("~/.cargo"))
    if environ.get("CARGO_BUILD_BUILD_DIR"):
        return root_from_template(environ["CARGO_BUILD_BUILD_DIR"], cargo_home)
    for name in ("config.toml", "config"):
        try:
            text = (cargo_home / name).read_text(encoding="utf-8")
        except OSError:
            continue
        return root_from_template(parse_build_dir(text), cargo_home)
    return None


def is_real_dir(path):
    """Reject directory links and Windows junctions without following them."""
    try:
        info = path.stat(follow_symlinks=False) if isinstance(path, os.DirEntry) else path.lstat()
    except OSError:
        return False
    return stat.S_ISDIR(info.st_mode) and not (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def build_dirs(root):
    """Real directories at <root>/<2 hex>/<14 hex> that carry Cargo's CACHEDIR.TAG.

    A directory without the tag counts too when it holds only empty directories: an earlier
    partial cleanup can leave such a skeleton behind.
    """
    found = []
    try:
        level1 = list(os.scandir(root))
    except OSError:
        return found
    for first in level1:
        if not HASH_DIR.match(first.name) or not is_real_dir(first):
            continue
        try:
            level2 = list(os.scandir(first.path))
        except OSError:
            continue
        for second in level2:
            path = Path(second.path)
            if (HASH_SUBDIR.match(second.name) and is_real_dir(second)
                    and is_build_dir(path)):
                found.append(path)
    return sorted(found)


def is_build_dir(path):
    if not is_real_dir(path):
        return False
    try:
        tag = (path / "CACHEDIR.TAG").read_text(errors="replace")
    except OSError:
        return only_directories(path)
    return "created by cargo" in tag


def only_directories(path):
    """True if path holds nothing but directories, at any depth."""
    stack = [path]
    while stack:
        try:
            entries = list(os.scandir(stack.pop()))
        except OSError:
            return False
        for entry in entries:
            if not is_real_dir(entry):
                return False
            stack.append(entry.path)
    return True


def activity(path, depth=3):
    """Newest mtime of the build directory's top `depth` levels.

    A compile adds entries to `<profile>/build/<package>` or `<profile>/incremental/<crate>`,
    which are at depth 3.
    """
    newest, level = base.mtime(path), [path]
    for _ in range(depth):
        following = []
        for directory in level:
            try:
                entries = list(os.scandir(directory))
            except OSError:
                continue
            for entry in entries:
                newest = max(newest, base.mtime(Path(entry.path)))
                if is_real_dir(entry):
                    following.append(Path(entry.path))
        level = following
    return newest


def measure_windows(records):
    """Estimate logical bytes without following directory links or junctions."""
    for record in records:
        size = 0
        for directory, dirs, files in os.walk(record["path"]):
            dirs[:] = [name for name in dirs if is_real_dir(Path(directory) / name)]
            for name in files:
                try:
                    size += (Path(directory) / name).lstat().st_size
                except OSError:
                    continue
        record["bytes"] = size


def remove_build_dir(path):
    if os.name != "nt":
        return base.remove_tree(path)
    try:
        shutil.rmtree(path)
    except OSError as error:
        return False, str(error)
    return True, None


class WindowsCwds(base.FreshCwds):
    """Read process working directories with psutil when it is available."""

    def get(self):
        try:
            import psutil
        except ImportError:
            return None
        if self.at is None or time.monotonic() - self.at > self.ttl:
            self.value = [
                Path(p.info["cwd"]) for p in psutil.process_iter(["cwd"]) if p.info["cwd"]
            ]
            self.at = time.monotonic()
        return self.value


def locked(path):
    """Return the lock file that a running cargo holds in the build directory, or None."""
    try:
        profiles = [Path(e.path) for e in os.scandir(path) if is_real_dir(e)]
    except OSError:
        return None
    for directory in [path, *profiles]:
        for name in LOCK_NAMES:
            lock = directory / name
            try:
                fd = os.open(lock, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            except FileNotFoundError:
                continue
            except OSError:
                return lock
            try:
                if os.name == "nt":
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                return lock
            finally:
                os.close(fd)
    return None


def find_manifest_dirs(roots, prune_paths, checkout_depth=CHECKOUT_DEPTH):
    """Top-most directories that contain a Cargo.toml, without following symlinks.

    The walk must stay cheap on machines with thousands of large checkouts, so it does not go
    below a directory with a Cargo.toml, and it goes at most `checkout_depth` levels below a git
    checkout root. It still enters the hidden directories of a directory with a Cargo.toml,
    such as `.t3-tmp`, where agents put review and scratch checkouts. A workspace that the walk
    does not reach is not found, and its build directory counts as an orphan.
    """
    found, seen, stack = [], set(), []
    for root in roots:
        try:
            root = base.expand(root).resolve()
        except OSError:
            continue
        if root not in seen and root.is_dir():
            seen.add(root)
            stack.append((str(root), None))
    prune = set(prune_paths)
    while stack:
        current, depth = stack.pop()
        if Path(current) in prune:
            continue
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        names = {e.name for e in entries}
        manifest = "Cargo.toml" in names and os.path.isfile(os.path.join(current, "Cargo.toml"))
        if manifest:
            found.append(Path(current))
        if ".git" in names:
            depth = 0
        if depth is not None:
            depth += 1
            if depth > checkout_depth:
                continue
        for entry in entries:
            if entry.name in PRUNE_NAMES or (manifest and not entry.name.startswith(".")):
                continue
            if is_real_dir(entry):
                stack.append((entry.path, depth))
    return sorted(set(found), key=lambda p: (len(p.parts), str(p)))


def run_metadata(directory):
    """Return parsed `cargo metadata --no-deps` output for directory, or None."""
    env = {**os.environ, "RUSTUP_AUTO_INSTALL": "0", "CARGO_NET_OFFLINE": "true"}
    try:
        result = subprocess.run(
            ["cargo", "metadata", "--offline", "--no-deps", "--format-version", "1"],
            cwd=directory, capture_output=True, encoding="utf-8", errors="replace", check=False,
            timeout=METADATA_TIMEOUT, env=env,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode:
        return None
    try:
        return json.loads(result.stdout)
    except ValueError:
        return None


def workspace_map(manifest_dirs, metadata=run_metadata, workers=16):
    """Map build directories to workspace roots.

    Runs `cargo metadata` once per workspace: directories are visited shallow first, and the
    members of a resolved workspace are not run again. Returns (map, scan report). The map is
    None when cargo ran but never reported `build_directory`.
    """
    mapping, covered, failures, runs, supported = {}, set(), [], 0, False
    levels = {}
    for directory in manifest_dirs:
        levels.setdefault(len(directory.parts), []).append(directory)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for depth in sorted(levels):
            pending = [d for d in levels[depth] if d not in covered]
            runs += len(pending)
            for directory, data in zip(pending, pool.map(metadata, pending)):
                if data is None:
                    failures.append(str(directory))
                    continue
                covered.add(directory)
                for package in data.get("packages", []):
                    covered.add(Path(package["manifest_path"]).parent)
                if data.get("build_directory"):
                    supported = True
                    build = Path(data["build_directory"]).resolve()
                    mapping[str(build)] = data.get("workspace_root", str(directory))
    scan = {"manifestDirs": len(manifest_dirs), "metadataRuns": runs,
            "workspaces": len(set(mapping.values())), "metadataFailures": len(failures),
            "failedDirs": failures[:20], "buildDirectoryReported": supported}
    # With no workspace at all, every build directory is an orphan. When cargo ran but never
    # reported build_directory (an old cargo, or every run failed), nothing can be matched.
    return (mapping if supported or runs == 0 else None), scan


def threshold(workspace, args, mapped=True):
    """Return (kind, idle threshold in hours) for a build directory."""
    if workspace is None:
        if not mapped:
            # Nothing tells an orphan from a live workspace, so wait as long as for any workspace.
            return "unmapped", args.project_idle_hours
        return "orphan", args.orphan_idle_hours
    path = Path(workspace)
    if any(base.is_within(path, base.expand(root)) for root in base.AGENT_ROOTS):
        return "agent-workspace", args.agent_idle_hours
    return "workspace", args.project_idle_hours


def skip_reason(path, workspace, kind, limit, cwds, excludes, now):
    """Return why the build directory must stay, or None; also the idle hours."""
    idle = (now - activity(path)) / base.HOUR
    if idle < limit:
        return f"active {idle:.1f}h ago (< {limit:g}h)", idle
    lock = locked(path)
    if lock:
        return f"locked {lock}", idle
    if workspace is not None:
        if cwds is None:
            return "process cwd unavailable (install psutil)", idle
        root = Path(workspace)
        for cwd in cwds:
            if base.is_within(cwd, root):
                return f"process cwd {cwd}", idle
        for excluded in excludes:
            if base.is_within(root, excluded) or base.is_within(excluded, root):
                return f"excluded {excluded}", idle
    return None, idle


def clean(args, metadata=run_metadata, now=None):
    root = base.expand(args.root) if args.root else configured_root()
    if root is None or not is_real_dir(root):
        return {"configured": root is not None, "root": str(root) if root else None,
                "actions": [], "skippedCount": 0, "skippedByReason": {}, "errors": []}
    root = root.resolve()
    now = time.time() if now is None else now
    dirs = build_dirs(root)
    prune = [root, *(Path(p).resolve() for p in args.prune)]
    gomodcache = os.environ.get("GOMODCACHE") or os.path.expanduser("~/go/pkg/mod")
    prune.append(Path(gomodcache).resolve())
    manifests = find_manifest_dirs(args.search_root or SEARCH_ROOTS, prune)
    mapping, scan = workspace_map(manifests, metadata)
    mapped = mapping is not None
    mapping = {Path(path): workspace for path, workspace in (mapping or {}).items()}
    excludes = [base.expand(p).resolve() for p in args.exclude] + [Path.cwd().resolve()]
    cwds = WindowsCwds() if os.name == "nt" else base.FreshCwds()
    usage = shutil.disk_usage(root)
    actions, skipped, errors = [], [], []
    candidates = []
    for path in dirs:
        workspace = mapping.get(path)
        kind, limit = threshold(workspace, args, mapped)
        reason, idle = skip_reason(path, workspace, kind, limit, cwds.get(), excludes, now)
        record = {"path": str(path), "kind": kind, "workspace": workspace, "idleHours": round(idle, 1)}
        if reason:
            skipped.append({**record, "reason": reason})
        else:
            candidates.append((record, limit))
    candidates.sort(key=lambda item: -item[0]["idleHours"])
    if args.dry_run:
        measure = measure_windows if os.name == "nt" else base.measure
        measure([record for record, _ in candidates])
    for record, limit in candidates:
        path = Path(record["path"])
        if args.dry_run:
            actions.append({**record, "status": "would-remove"})
            continue
        # A build can start between the scan and the deletion.
        if not is_real_dir(path.parent) or not is_build_dir(path) or path.resolve().parent.parent != root:
            skipped.append({**record, "reason": "failed safety re-check"})
            continue
        reason, _ = skip_reason(path, record["workspace"], record["kind"], limit, cwds.get(),
                                excludes, time.time())
        if reason:
            skipped.append({**record, "reason": f"became active: {reason}"})
            continue
        before = shutil.disk_usage(root).free
        ok, error = remove_build_dir(path)
        freed = max(shutil.disk_usage(root).free - before, 0)
        actions.append({**record, "status": "removed" if ok else "failed", "freedBytes": freed})
        if not ok:
            errors.append({"target": str(path), "error": error or "rm failed"})
        try:
            path.parent.rmdir()  # Drop the <2 hex> level once it is empty.
        except OSError:
            pass
    final = shutil.disk_usage(root)
    reasons = {}
    for item in skipped:
        key = item["reason"].split(" ", 1)[0]
        reasons[key] = reasons.get(key, 0) + 1
    return {
        "configured": True, "root": str(root), "dryRun": args.dry_run,
        "totalBytes": usage.total, "initialUsedBytes": usage.used, "finalUsedBytes": final.used,
        "freedBytes": max(final.free - usage.free, 0) if not args.dry_run else
        sum(a.get("bytes", 0) for a in actions),
        "buildDirCount": len(dirs), "scan": scan, "actions": actions,
        "skippedCount": len(skipped), "skippedByReason": reasons,
        "skipped": skipped[: args.skipped_limit], "errors": errors,
    }


def summary(report, top=10):
    if not report.get("root") or "totalBytes" not in report:
        return ("no Cargo build-dir root with {workspace-path-hash} is configured"
                if not report.get("configured") else f"build-dir root {report['root']} does not exist")
    gb = base.gb
    lines = [
        f"{'Dry run: ' if report['dryRun'] else ''}{report['root']}: used "
        f"{gb(report['initialUsedBytes'])} -> {gb(report['finalUsedBytes'])} of "
        f"{gb(report['totalBytes'])}, freed {gb(report['freedBytes'])}",
        f"  build dirs {report['buildDirCount']}, workspaces {report['scan']['workspaces']}, "
        f"cargo metadata runs {report['scan']['metadataRuns']} "
        f"({report['scan']['metadataFailures']} failed)",
    ]
    kinds = {}
    for action in report["actions"]:
        size = action.get("freedBytes", action.get("bytes")) or 0
        count, total = kinds.get((action["kind"], action["status"]), (0, 0))
        kinds[(action["kind"], action["status"])] = (count + 1, total + size)
    for (kind, status), (count, total) in sorted(kinds.items()):
        lines.append(f"  [{kind}] {status} {count} ({gb(total)})")
    largest = sorted(report["actions"], key=lambda a: -(a.get("freedBytes", a.get("bytes")) or 0))
    for action in largest[:top]:
        size = action.get("freedBytes", action.get("bytes")) or 0
        lines.append(f"    {gb(size)}  {action['path']}  {action['workspace'] or '(no workspace)'}")
    if report["skippedCount"]:
        lines.append(f"  skipped {report['skippedCount']}: {report['skippedByReason']}")
    for error in report["errors"]:
        lines.append(f"  error: {error['target']}: {error['error']}")
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["run"])
    parser.add_argument("--root", help="build-dir root; default: from the Cargo config")
    parser.add_argument("--dry-run", action="store_true", help="measure candidates without deleting")
    parser.add_argument("--search-root", action="append", default=[],
                        help=f"where to look for workspaces (default: {', '.join(SEARCH_ROOTS)})")
    parser.add_argument("--prune", action="append", default=[], help="do not look for workspaces here")
    parser.add_argument("--exclude", action="append", default=[],
                        help="never remove the build directory of a workspace at or in this path")
    parser.add_argument("--orphan-idle-hours", type=float, default=ORPHAN_IDLE_HOURS)
    parser.add_argument("--agent-idle-hours", type=float, default=base.AGENT_IDLE_HOURS)
    parser.add_argument("--project-idle-hours", type=float, default=base.PROJECT_IDLE_HOURS)
    parser.add_argument("--skipped-limit", type=int, default=50)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    report = clean(args)
    print(json.dumps(report, indent=2) if args.json else summary(report))
    return 1 if report["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())

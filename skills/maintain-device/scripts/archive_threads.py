#!/usr/bin/env python3
"""List T3 Code threads that are ready to archive.

Two kinds of top-level threads are candidates:

- automation: a thread that a scheduled task started, idle for at least
  `--idle-hours` (default 48). Its first run starts from a message whose id
  begins with `scheduled-task-message:`. A scheduled task that sends its prompt
  into an existing thread does not make that thread an automation thread,
  because the thread's first run came from a human.
- settled: any other thread that was settled at least `--settled-hours`
  (default 168, one week) ago and has had no activity in that time.

The helper opens the T3 Code state database read-only and changes nothing. The
agent archives each listed thread with the T3 tool `t3_thread_organize`, then
runs this helper again to confirm that no candidate is left.
"""

import argparse
import datetime as dt
import json
import os
from pathlib import Path
import sqlite3
import sys

HOUR = 3600
SCHEDULED_MESSAGE_PREFIX = "scheduled-task-message:"
ACTIVE_RUN_STATUSES = ("preparing", "queued", "starting", "running", "waiting")

# Automation threads are selected at every depth so that child threads appear
# as skipped. Settled threads are selected only at the top level, because
# subagent threads settle in large numbers and are not archived one by one.
QUERY = """
WITH first_runs AS (
  SELECT r.thread_id, r.payload_json
  FROM orchestration_v2_projection_runs r
  WHERE r.ordinal = (
    SELECT MIN(r2.ordinal) FROM orchestration_v2_projection_runs r2
    WHERE r2.thread_id = r.thread_id
  )
)
SELECT
  t.thread_id,
  t.title,
  t.created_at,
  t.payload_json,
  json_extract(f.payload_json, '$.userMessageId') AS first_message_id,
  (SELECT MAX(COALESCE(r.completed_at, r.requested_at))
     FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id) AS last_run_at,
  (SELECT MAX(m.updated_at)
     FROM orchestration_v2_projection_messages m WHERE m.thread_id = t.thread_id) AS last_message_at,
  (SELECT COUNT(*)
     FROM orchestration_v2_projection_runs r
     WHERE r.thread_id = t.thread_id AND r.status IN ({active})) AS active_runs
FROM orchestration_v2_projection_threads t
LEFT JOIN first_runs f ON f.thread_id = t.thread_id
WHERE t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND (
    json_extract(f.payload_json, '$.userMessageId') LIKE '{prefix}%'
    OR (
      json_extract(t.payload_json, '$.settledOverride') = 'settled'
      AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL
    )
  )
""".format(
    active=", ".join("'%s'" % status for status in ACTIVE_RUN_STATUSES),
    prefix=SCHEDULED_MESSAGE_PREFIX,
)


def default_db():
    home = os.environ.get("T3CODE_HOME")
    base = Path(home) if home else Path.home() / ".t3"
    return base / "userdata" / "statev2.sqlite"


def parse_time(value):
    if not value:
        return None
    try:
        return dt.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def iso(stamp):
    return dt.datetime.fromtimestamp(stamp, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def scheduled_task_id(message_id):
    """`scheduled-task-message:scheduled-task:<uuid>:<ms>:<trigger>` -> `scheduled-task:<uuid>`."""
    if not message_id or not message_id.startswith(SCHEDULED_MESSAGE_PREFIX):
        return None
    parts = message_id[len(SCHEDULED_MESSAGE_PREFIX):].split(":")
    return ":".join(parts[:2]) if len(parts) >= 2 else None


def settled_at(payload):
    """Return the settlement time of a settled thread, or None for an open thread."""
    if payload.get("settledOverride") != "settled":
        return None
    return parse_time(payload.get("settledAt"))


def connect(db):
    connection = sqlite3.connect("file:%s?mode=ro" % db, uri=True, timeout=10)
    connection.row_factory = sqlite3.Row
    return connection


def task_titles(connection):
    try:
        rows = connection.execute("SELECT task_id, title FROM scheduled_tasks").fetchall()
    except sqlite3.Error:
        return {}
    return {row["task_id"]: row["title"] for row in rows}


def classify(row, payload, last_activity, settled, idle_cutoff, settled_cutoff, exclude):
    """Return ("candidate", kind) or ("skipped", reason) for one thread."""
    lineage = payload.get("lineage") or {}
    automation = scheduled_task_id(row["first_message_id"]) is not None
    if row["thread_id"] in exclude:
        return "skipped", "excluded"
    if lineage.get("parentThreadId"):
        return "skipped", "not-top-level"
    if payload.get("pinnedAt"):
        return "skipped", "pinned"
    if row["active_runs"]:
        return "skipped", "active-run"
    if last_activity is None:
        return "skipped", "unknown-activity"
    if automation and last_activity <= idle_cutoff:
        return "candidate", "automation"
    if settled is not None and not automation:
        if settled > settled_cutoff:
            return "skipped", "recently-settled"
        if last_activity <= settled_cutoff:
            return "candidate", "settled"
    return "skipped", "recent-activity"


def collect(connection, idle_hours, settled_hours, exclude, now):
    """Return (candidates, skipped) for threads that are ready to archive."""
    titles = task_titles(connection)
    idle_cutoff = now - idle_hours * HOUR
    settled_cutoff = now - settled_hours * HOUR
    candidates, skipped = [], []
    for row in connection.execute(QUERY):
        payload = json.loads(row["payload_json"] or "{}")
        task_id = scheduled_task_id(row["first_message_id"])
        stamps = [
            parse_time(value)
            for value in (row["created_at"], row["last_run_at"], row["last_message_at"])
        ]
        stamps = [stamp for stamp in stamps if stamp is not None]
        last_activity = max(stamps) if stamps else None
        settled = settled_at(payload)
        item = {
            "threadId": row["thread_id"],
            "title": row["title"],
            "kind": "automation" if task_id else "settled",
            "scheduledTaskId": task_id,
            "scheduledTaskTitle": titles.get(task_id),
            "lastActivityAt": iso(last_activity) if last_activity else None,
            "settled": settled is not None,
            "settledAt": iso(settled) if settled is not None else None,
        }
        status, detail = classify(
            row, payload, last_activity, settled, idle_cutoff, settled_cutoff, exclude
        )
        if status == "candidate":
            candidates.append(item)
        else:
            skipped.append(dict(item, reason=detail))
    candidates.sort(key=lambda item: item["lastActivityAt"])
    return candidates, skipped


def count(items, key):
    counts = {}
    for item in items:
        counts[item[key]] = counts.get(item[key], 0) + 1
    return counts


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["list"])
    parser.add_argument("--idle-hours", type=float, default=48.0,
                        help="idle time before an automation thread is archived (default: 48)")
    parser.add_argument("--settled-hours", type=float, default=168.0,
                        help="time since settlement and last activity before a settled thread is archived (default: 168)")
    parser.add_argument("--exclude-thread", action="append", default=[], metavar="THREAD_ID")
    parser.add_argument("--db", type=Path, default=None, help="T3 Code state database (default: ~/.t3/userdata/statev2.sqlite)")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    db = args.db or default_db()
    if not db.is_file():
        print("T3 Code state database not found: %s" % db, file=sys.stderr)
        return 1
    try:
        with connect(db) as connection:
            candidates, skipped = collect(
                connection, args.idle_hours, args.settled_hours,
                set(args.exclude_thread), dt.datetime.now().timestamp(),
            )
    except sqlite3.Error as error:
        print("Cannot read %s: %s" % (db, error), file=sys.stderr)
        return 1

    reasons = count(skipped, "reason")
    report = {
        "idleHours": args.idle_hours,
        "settledHours": args.settled_hours,
        "candidateCount": len(candidates),
        "candidatesByKind": count(candidates, "kind"),
        "unsettledCandidateCount": sum(1 for item in candidates if not item["settled"]),
        "candidates": candidates,
        "skippedByReason": reasons,
    }
    if args.json:
        json.dump(report, sys.stdout, ensure_ascii=False, indent=2)
        print()
    else:
        for item in candidates:
            print("%s  %-10s  %s  %s" % (item["lastActivityAt"], item["kind"], item["threadId"], item["title"]))
        print("%d candidate(s); skipped: %s" % (len(candidates), reasons or "none"))
    return 0


if __name__ == "__main__":
    sys.exit(main())

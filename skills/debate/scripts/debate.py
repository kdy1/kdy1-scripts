#!/usr/bin/env python3
"""Deterministic helpers for Debate: participants, briefs, rounds, and checks."""

import argparse
import json
import random
import re
import shutil
import string
import sys
import tempfile
from pathlib import Path

# The fixed roster: slug, providerInstanceId, model. Every participant uses EFFORT.
ROSTER = (
    ("grok", "cursor", "grok-4.7"),
    ("neon", "antigravity", "gemini-4-neon"),
    ("carbon", "antigravity", "gemini-4-carbon"),
    ("helium", "antigravity", "gemini-helium"),
    ("astra", "codex", "gpt-6.3-astra"),
    ("sol", "codex", "gpt-6.2-sol"),
    ("sonnet", "claudeAgent", "claude-sonnet-5-6"),
    ("opus", "claudeAgent", "claude-opus-5-6"),
    ("opus-5-5", "claudeAgent", "claude-opus-5-5"),
)
EFFORT = "high"
# Providers use different option ids for the reasoning effort.
EFFORT_OPTIONS = ("reasoningEffort", "reasoning_effort", "effort", "thought_level")
MIN_PARTICIPANTS = 2
RUN_PREFIX = "debate-"
REFERENCES = Path(__file__).resolve().parent.parent / "references"
FIELDS = ("POSITION", "CONFIDENCE", "CHANGED", "ARGUMENTS", "RESPONSES", "OPEN QUESTIONS")
FIELD_LINE = re.compile(r"^[#*\s]*(" + "|".join(FIELDS) + r")\s*\**\s*:[ \t*]*(.*)$")


def option_values(option):
    """Return the allowed values of a catalog option in either catalog shape."""
    values = option.get("values")
    if not isinstance(values, list):
        values = option.get("options") or []
    return [value.get("id") if isinstance(value, dict) else value for value in values]


def select_participants(response):
    """Return (participants, skipped) for the roster. A skipped entry has a reason."""
    if response.get("isError"):
        raise ValueError("T3 capabilities returned an error")
    catalog = response.get("structuredContent", response)
    if not isinstance(catalog, dict) or not isinstance(catalog.get("providers"), list):
        raise ValueError("Expected a T3 capabilities object with providers")
    inherited = catalog.get("inheritedProviderInstanceId")
    providers = {p.get("providerInstanceId"): p for p in catalog["providers"]}
    participants, skipped = [], []
    for slug, provider_id, model_id in ROSTER:
        entry = {"slug": slug, "model": f"{provider_id}/{model_id}"}

        def skip(reason):
            skipped.append({**entry, "reason": reason})

        provider = providers.get(provider_id)
        if not provider or provider.get("canRunChildTask") is not True:
            skip(f"provider {provider_id} cannot run child tasks")
            continue
        if provider_id != inherited and provider.get("canRunCrossProviderChildTask") is not True:
            skip(f"provider {provider_id} cannot run cross-provider child tasks")
            continue
        model = next((m for m in provider.get("models") or [] if m.get("id") == model_id), None)
        if model is None:
            skip("model is not in the catalog")
            continue
        options = {option.get("id"): option for option in model.get("options") or []}
        effort = next((key for key in EFFORT_OPTIONS
                       if key in options and EFFORT in option_values(options[key])), None)
        if effort is None:
            skip(f"model does not support {EFFORT} effort")
            continue
        participants.append({**entry, "target": {
            "providerInstanceId": provider_id, "model": model_id, "options": {effort: EFFORT}}})
    return participants, skipped


def fill(template, values):
    """Replace {{NAME}} in one pass, so that inserted text is never expanded."""
    return re.sub(r"\{\{([A-Z_]+)\}\}", lambda match: values[match.group(1)], template)


def reference(name):
    return (REFERENCES / name).read_text(encoding="utf-8").strip()


def statement_path(manifest, participant, number):
    return Path(manifest["runDir"]) / participant["label"] / f"statement-{number}.md"


def write_round(manifest, number, participants, focus=""):
    """Write one brief per participant and return what the coordinator must send."""
    root = Path(manifest["runDir"])
    messages = []
    for participant in participants:
        label = participant["label"]
        home = root / label
        (home / "scratch").mkdir(parents=True, exist_ok=True)
        values = {
            "LABEL": label,
            "ROUND": str(number),
            "QUESTION": manifest["question"],
            "CONTEXT": manifest["context"] or "None.",
            "SCRATCH": str(home / "scratch"),
            "STATEMENT": str(statement_path(manifest, participant, number)),
        }
        if number == 1:
            instructions = reference("opening-round.md")
        else:
            values["PEERS"] = str(root / f"round-{number - 1}.md")
            instructions = reference("rebuttal-round.md")
            if focus.strip():
                values["FOCUS"] = focus.strip()
                instructions += "\n\n" + reference("focus.md")
        values["ROUND_INSTRUCTIONS"] = fill(instructions, values)
        brief = home / f"brief-{number}.md"
        brief.write_text(fill(reference("participant-brief.md"), values) + "\n", encoding="utf-8")
        messages.append({
            "slug": participant["slug"],
            "label": label,
            "target": participant["target"],
            "clientRequestId": f"{root.name}-{participant['slug']}-r{number}",
            "task": f"Read {brief} in full and do what it says. It is your complete brief "
                    f"for round {number} of a debate.",
        })
    manifest["rounds"].append([participant["slug"] for participant in participants])
    save(manifest)
    return messages


def save(manifest):
    path = Path(manifest["runDir"]) / "manifest.json"
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def start(response, question, context="", rng=random):
    """Create the run directory and the opening briefs."""
    if not question.strip():
        raise ValueError("The question is empty")
    participants, skipped = select_participants(response)
    if len(participants) < MIN_PARTICIPANTS:
        reasons = "; ".join(f"{entry['model']}: {entry['reason']}" for entry in skipped)
        raise ValueError(f"A debate needs {MIN_PARTICIPANTS} participants, "
                         f"{len(participants)} available ({reasons})")
    # Random labels hide which model wrote a statement.
    labels = list(string.ascii_uppercase[:len(participants)])
    rng.shuffle(labels)
    for participant, label in zip(participants, labels):
        participant["label"] = label
    root = Path(tempfile.mkdtemp(prefix=RUN_PREFIX)).resolve()
    manifest = {"runDir": str(root), "question": question.strip(), "context": context.strip(),
                "participants": participants, "skipped": skipped, "rounds": []}
    messages = write_round(manifest, 1, participants)
    return {"manifest": str(root / "manifest.json"), "round": 1, "skipped": skipped,
            "messages": messages}


def parse_statement(text):
    """Split a statement into its fields."""
    fields, current = {}, None
    for line in text.splitlines():
        match = FIELD_LINE.match(line)
        if match and match.group(1) not in fields:
            current = match.group(1)
            fields[current] = [match.group(2)]
        elif current:
            fields[current].append(line)
    return {name: "\n".join(lines).strip() for name, lines in fields.items()}


def collect(manifest, number=None):
    """Report the state of each statement in a round (default: the latest round)."""
    number = number or len(manifest["rounds"])
    if not 1 <= number <= len(manifest["rounds"]):
        raise ValueError(f"Round {number} did not start")
    required = ["POSITION", "CONFIDENCE", "ARGUMENTS"]
    if number > 1:
        required += ["CHANGED", "RESPONSES"]
    results = []
    for participant in manifest["participants"]:
        if participant["slug"] not in manifest["rounds"][number - 1]:
            continue
        path = statement_path(manifest, participant, number)
        fields = parse_statement(path.read_text(encoding="utf-8")) if path.is_file() else {}
        missing = [name for name in required if not fields.get(name)]
        status = "complete" if not missing else "incomplete" if path.is_file() else "missing"
        result = {"slug": participant["slug"], "label": participant["label"],
                  "model": participant["model"], "status": status, "statement": str(path)}
        if status == "incomplete":
            result["missingFields"] = missing
        for name in ("POSITION", "CONFIDENCE", "CHANGED"):
            if fields.get(name):
                result[name.lower()] = fields[name]
        results.append(result)
    return {"round": number, "statements": results}


def next_round(manifest, focus=""):
    """Share the statements of the latest round and write the briefs of the next one."""
    number = len(manifest["rounds"])
    statements = collect(manifest)["statements"]
    complete = {entry["slug"] for entry in statements if entry["status"] == "complete"}
    if len(complete) < MIN_PARTICIPANTS:
        raise ValueError(f"Round {number} has {len(complete)} complete statements; "
                         f"a debate needs {MIN_PARTICIPANTS}")
    participants = [p for p in manifest["participants"] if p["slug"] in complete]
    shared = []
    for participant in sorted(participants, key=lambda p: p["label"]):
        text = statement_path(manifest, participant, number).read_text(encoding="utf-8").strip()
        label = participant["label"]
        shared.append(f'<statement participant="{label}">\n{text}\n</statement>\n')
    path = Path(manifest["runDir"]) / f"round-{number}.md"
    path.write_text("\n".join(shared), encoding="utf-8")
    dropped = [entry["slug"] for entry in statements if entry["slug"] not in complete]
    return {"round": number + 1, "dropped": dropped,
            "messages": write_round(manifest, number + 1, participants, focus)}


def cleanup(manifest):
    root = Path(manifest["runDir"])
    if not (root / "manifest.json").is_file() or not root.name.startswith(RUN_PREFIX):
        raise ValueError(f"Refusing to delete {root}: not a Debate run directory")
    shutil.rmtree(root)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("roster", help="List the fixed participants")
    begin = sub.add_parser("start", help="Select the available participants and write the opening briefs")
    begin.add_argument("--capabilities", type=Path, required=True,
                       help="orchestrator_capabilities response as JSON")
    begin.add_argument("--question-file", type=Path, required=True)
    begin.add_argument("--context-file", type=Path)
    gather = sub.add_parser("collect", help="Check the statements of a round")
    gather.add_argument("manifest", type=Path)
    gather.add_argument("--round", type=int, help="Round number (default: latest)")
    following = sub.add_parser("next-round", help="Share the statements and write the next briefs")
    following.add_argument("manifest", type=Path)
    following.add_argument("--focus-file", type=Path,
                           help="The unresolved issue that the round must answer")
    clean = sub.add_parser("cleanup", help="Delete the run directory")
    clean.add_argument("manifest", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "roster":
            result = [{"slug": slug, "model": f"{provider}/{model}", "effort": EFFORT}
                      for slug, provider, model in ROSTER]
        elif args.command == "start":
            context = args.context_file.read_text(encoding="utf-8") if args.context_file else ""
            result = start(json.loads(args.capabilities.read_text(encoding="utf-8")),
                           args.question_file.read_text(encoding="utf-8"), context)
        else:
            manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
            if args.command == "collect":
                result = collect(manifest, args.round)
            elif args.command == "next-round":
                focus = args.focus_file.read_text(encoding="utf-8") if args.focus_file else ""
                result = next_round(manifest, focus)
            else:
                cleanup(manifest)
                result = {"removed": manifest["runDir"]}
        json.dump(result, sys.stdout, indent=2, ensure_ascii=False)
        print()
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"debate: {error}\n")


if __name__ == "__main__":
    main()

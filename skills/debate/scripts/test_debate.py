import random
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from debate import (ROSTER, cleanup, collect, next_round, parse_statement, select_participants,
                    start)

EFFORT_IDS = {"cursor": "reasoning_effort", "antigravity": "thought_level",
              "codex": "reasoningEffort", "claudeAgent": "effort"}


def catalog(drop=(), values=("low", "high")):
    providers = {}
    for _, provider_id, model_id in ROSTER:
        provider = providers.setdefault(provider_id, {
            "providerInstanceId": provider_id, "canRunChildTask": True,
            "canRunCrossProviderChildTask": True, "models": []})
        if model_id not in drop:
            provider["models"].append({"id": model_id, "options": [
                {"id": EFFORT_IDS[provider_id], "values": list(values)}]})
    return {"inheritedProviderInstanceId": "claudeAgent", "providers": list(providers.values())}


def statement(position="Use A", number=1):
    text = f"POSITION: {position}\nCONFIDENCE: high\n"
    if number > 1:
        text += "CHANGED: no\n"
    text += "ARGUMENTS:\n- because\n"
    if number > 1:
        text += "RESPONSES:\n- B: disagree\n"
    return text + "OPEN QUESTIONS:\n- none\n"


class SelectionTests(unittest.TestCase):
    def test_selects_the_full_roster_with_high_effort(self):
        participants, skipped = select_participants(catalog())
        self.assertEqual(len(participants), 9)
        self.assertEqual(skipped, [])
        options = {p["model"]: p["target"]["options"] for p in participants}
        self.assertEqual(options["cursor/grok-4.7"], {"reasoning_effort": "high"})
        self.assertEqual(options["antigravity/gemini-helium"], {"thought_level": "high"})
        self.assertEqual(options["codex/gpt-6.2-sol"], {"reasoningEffort": "high"})
        self.assertEqual(options["claudeAgent/claude-opus-5-5"], {"effort": "high"})

    def test_skips_a_missing_model_without_a_replacement(self):
        participants, skipped = select_participants(catalog(drop=("grok-4.7",)))
        self.assertEqual(len(participants), 8)
        self.assertEqual([entry["slug"] for entry in skipped], ["grok"])

    def test_skips_every_model_of_an_unusable_provider(self):
        data = catalog()
        data["providers"][1]["canRunChildTask"] = False
        data["providers"][2]["canRunCrossProviderChildTask"] = False
        _, skipped = select_participants(data)
        self.assertEqual([entry["slug"] for entry in skipped],
                         ["neon", "carbon", "helium", "astra", "sol"])

    def test_skips_a_model_without_high_effort(self):
        participants, skipped = select_participants(catalog(values=("low", "medium")))
        self.assertEqual(participants, [])
        self.assertIn("high effort", skipped[0]["reason"])

    def test_rejects_a_response_without_providers(self):
        with self.assertRaisesRegex(ValueError, "providers"):
            select_participants({})


class RoundTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        patcher = mock.patch.object(tempfile, "tempdir", directory.name)
        patcher.start()
        self.addCleanup(patcher.stop)

    def begin(self, question="Which one? {{LABEL}}", drop=()):
        import json
        result = start(catalog(drop), question, "See /repo", random.Random(1))
        return result, json.loads(Path(result["manifest"]).read_text())

    def answer(self, manifest, slug, text, number=1):
        entry = next(e for e in collect(manifest, number)["statements"] if e["slug"] == slug)
        Path(entry["statement"]).write_text(text)

    def test_opening_briefs_hide_models_and_keep_the_question_verbatim(self):
        result, manifest = self.begin()
        self.assertEqual(len({m["label"] for m in result["messages"]}), 9)
        self.assertEqual(len({m["clientRequestId"] for m in result["messages"]}), 9)
        for participant in manifest["participants"]:
            brief = Path(manifest["runDir"], participant["label"], "brief-1.md").read_text()
            self.assertIn("Which one? {{LABEL}}", brief)
            self.assertIn("See /repo", brief)
            self.assertEqual(brief.count("{{"), 1)
            for _, provider, model in ROSTER:
                self.assertNotIn(model, brief)

    def test_next_round_shares_complete_statements_and_drops_the_rest(self):
        _, manifest = self.begin()
        self.answer(manifest, "grok", statement("Use A"))
        self.answer(manifest, "sol", statement("Use B"))
        self.answer(manifest, "opus", "POSITION: Use C\n")
        status = {e["slug"]: e["status"] for e in collect(manifest)["statements"]}
        self.assertEqual((status["grok"], status["opus"], status["neon"]),
                         ("complete", "incomplete", "missing"))
        result = next_round(manifest)
        self.assertEqual([m["slug"] for m in result["messages"]], ["grok", "sol"])
        self.assertEqual(len(result["dropped"]), 7)
        shared = Path(manifest["runDir"], "round-1.md").read_text()
        self.assertIn("Use A", shared)
        self.assertIn("Use B", shared)
        self.assertNotIn("Use C", shared)
        label = result["messages"][0]["label"]
        brief = Path(manifest["runDir"], label, "brief-2.md").read_text()
        self.assertIn("round-1.md", brief)
        self.assertNotIn("{{SCRATCH}}", brief)

    def test_focus_appears_only_in_the_round_that_has_one(self):
        _, manifest = self.begin()
        for slug in ("grok", "sol"):
            self.answer(manifest, slug, statement())
        label = next_round(manifest)["messages"][0]["label"]
        for slug in ("grok", "sol"):
            self.answer(manifest, slug, statement(number=2), 2)
        next_round(manifest, "Does {{PEERS}} hold?")
        briefs = [Path(manifest["runDir"], label, f"brief-{n}.md").read_text() for n in (2, 3)]
        self.assertNotIn("<focus>", briefs[0])
        self.assertIn("Does {{PEERS}} hold?", briefs[1])
        self.assertIn("round-2.md", briefs[1])

    def test_rebuttals_need_changed_and_responses(self):
        _, manifest = self.begin()
        for slug in ("grok", "sol"):
            self.answer(manifest, slug, statement())
        next_round(manifest)
        self.answer(manifest, "grok", statement(number=1), 2)
        self.answer(manifest, "sol", statement(number=2), 2)
        entries = {e["slug"]: e for e in collect(manifest)["statements"]}
        self.assertEqual(entries["grok"]["missingFields"], ["CHANGED", "RESPONSES"])
        self.assertEqual(entries["sol"]["status"], "complete")
        self.assertEqual(entries["sol"]["changed"], "no")

    def test_next_round_needs_two_statements(self):
        _, manifest = self.begin()
        self.answer(manifest, "grok", statement())
        with self.assertRaisesRegex(ValueError, "1 complete"):
            next_round(manifest)

    def test_start_needs_two_participants_and_a_question(self):
        drop = [model for _, _, model in ROSTER[1:]]
        with self.assertRaisesRegex(ValueError, "needs 2 participants, 1 available"):
            self.begin(drop=drop)
        with self.assertRaisesRegex(ValueError, "empty"):
            self.begin(question=" \n")

    def test_cleanup_deletes_only_a_run_directory(self):
        _, manifest = self.begin()
        with tempfile.TemporaryDirectory() as other:
            with self.assertRaisesRegex(ValueError, "Refusing"):
                cleanup({"runDir": other})
        cleanup(manifest)
        self.assertFalse(Path(manifest["runDir"]).exists())


class StatementTests(unittest.TestCase):
    def test_accepts_markdown_headers_and_values_on_the_next_line(self):
        fields = parse_statement("**POSITION:** Use A\n## CONFIDENCE:\nlow\n**ARGUMENTS**:\n- x\n")
        self.assertEqual(fields, {"POSITION": "Use A", "CONFIDENCE": "low", "ARGUMENTS": "- x"})


if __name__ == "__main__":
    unittest.main()

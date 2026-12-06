"""Offline checks of select-target.py with synthetic capabilities responses."""

import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    "select_target", Path(__file__).with_name("select-target.py"))
select = importlib.util.module_from_spec(spec)
spec.loader.exec_module(select)


def catalog(inherited="claudeAgent", model="claude-opus-5-5", **changes):
    record = {
        "inheritedProviderInstanceId": inherited,
        "inheritedModel": model,
        "inheritedOptions": [{"id": "effort", "value": "max"}],
        "features": {"appOwnedSubagents": True},
        "providers": [
            {"providerInstanceId": "codex", "driverKind": "codex", "canRunChildTask": True,
             "canRunCrossProviderChildTask": True,
             "models": [{"id": "gpt-6.2-sol", "options": [
                 {"id": "reasoningEffort", "values": ["low", "high", "xhigh"]}]},
                        {"id": "gpt-6-luna", "options": [
                 {"id": "reasoningEffort", "values": ["low", "high", "xhigh"]},
                 {"id": "fastMode", "values": [False, True]}]}]},
            {"providerInstanceId": "claudeAgent", "driverKind": "claudeAgent",
             "canRunChildTask": True, "canRunCrossProviderChildTask": True,
             "models": [{"id": "claude-opus-5-5", "options": [
                 {"id": "effort", "values": ["low", "high", "xhigh", "max"]},
                 {"id": "fastMode", "values": [False, True]}]}]},
            {"providerInstanceId": "grok", "driverKind": "grok", "canRunChildTask": True,
             "models": [{"id": "grok-4.7"}]},
            {"providerInstanceId": "cursor", "driverKind": "cursor",
             "canRunChildTask": False, "models": []},
        ],
    }
    record.update(changes)
    return record


class SelectTargetTest(unittest.TestCase):
    def test_claude_session_uses_luna_xhigh(self):
        self.assertEqual(select.select_target(catalog()), {
            "providerInstanceId": "codex", "model": "gpt-6-luna",
            "options": {"reasoningEffort": "xhigh"}})

    def test_codex_session_uses_luna_xhigh(self):
        response = {"structuredContent": catalog("codex", "gpt-6.2-sol")}
        self.assertEqual(select.select_target(response), {
            "providerInstanceId": "codex", "model": "gpt-6-luna",
            "options": {"reasoningEffort": "xhigh"}})

    def test_default_ignores_missing_session_model(self):
        target = select.select_target(catalog(model=None))
        self.assertEqual(target["model"], "gpt-6-luna")

    def test_requested_effort_overrides_default_xhigh(self):
        target = select.select_target(catalog(), requested_options={"reasoningEffort": "high"})
        self.assertEqual(target["options"], {"reasoningEffort": "high"})

    def test_other_requested_option_keeps_default_xhigh(self):
        target = select.select_target(catalog(), requested_options={"fastMode": "true"})
        self.assertEqual(target["options"], {"reasoningEffort": "xhigh", "fastMode": True})

    def test_requested_model_gets_high_effort(self):
        target = select.select_target(catalog(), "claude-opus-5-5")
        self.assertEqual(target, {"providerInstanceId": "claudeAgent",
                                  "model": "claude-opus-5-5", "options": {"effort": "high"}})

    def test_requested_effort_overrides_high_for_requested_model(self):
        target = select.select_target(catalog(), "claude-opus-5-5",
                                      requested_options={"effort": "xhigh"})
        self.assertEqual(target["options"], {"effort": "xhigh"})

    def test_requested_cross_provider_model_gets_high_effort(self):
        target = select.select_target(catalog(), "gpt-6.2-sol")
        self.assertEqual(target, {"providerInstanceId": "codex", "model": "gpt-6.2-sol",
                                  "options": {"reasoningEffort": "high"}})

    def test_rejects_requested_model_without_effort_option(self):
        with self.assertRaisesRegex(ValueError, "no reasoning effort"):
            select.select_target(catalog("grok"), "grok-4.7")

    def test_rejects_default_without_codex_provider(self):
        response = catalog(providers=[p for p in catalog()["providers"]
                                      if p["providerInstanceId"] != "codex"])
        with self.assertRaisesRegex(ValueError, "No eligible codex provider"):
            select.select_target(response)

    def test_rejects_codex_without_cross_provider_child_tasks(self):
        response = catalog()
        response["providers"][0]["canRunCrossProviderChildTask"] = False
        with self.assertRaisesRegex(ValueError, "No eligible codex provider"):
            select.select_target(response)

    def test_rejects_unlisted_default_model(self):
        response = catalog()
        response["providers"][0]["models"] = response["providers"][0]["models"][:1]
        with self.assertRaisesRegex(ValueError, "search='gpt-6-luna'"):
            select.select_target(response)

    def test_rejects_unknown_option_value(self):
        with self.assertRaisesRegex(ValueError, "does not accept"):
            select.select_target(catalog(), requested_options={"reasoningEffort": "ultra"})

    def test_rejects_option_that_default_model_lacks(self):
        with self.assertRaisesRegex(ValueError, "no option effort"):
            select.select_target(catalog(), requested_options={"effort": "xhigh"})

    def test_default_model_on_requested_codex_provider(self):
        target = select.select_target(catalog(), provider_id="codex")
        self.assertEqual(target["model"], "gpt-6-luna")

    def test_rejects_non_codex_provider_without_model(self):
        with self.assertRaisesRegex(ValueError, "--model"):
            select.select_target(catalog(), provider_id="claudeAgent")

    def test_rejects_provider_without_child_tasks(self):
        with self.assertRaisesRegex(ValueError, "cannot run"):
            select.select_target(catalog("cursor"), "x", "cursor")

    def test_rejects_missing_app_owned_subagents(self):
        with self.assertRaisesRegex(ValueError, "app-owned"):
            select.select_target(catalog(features={}))

    def test_default_without_session_provider_uses_cross_provider_codex(self):
        target = select.select_target(catalog(None))
        self.assertEqual(target["providerInstanceId"], "codex")

    def test_parse_options_rejects_malformed_pair(self):
        with self.assertRaises(ValueError):
            select.parse_options(["effort"])


if __name__ == "__main__":
    unittest.main()

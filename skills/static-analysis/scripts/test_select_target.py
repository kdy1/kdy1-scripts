"""Offline checks of select-target.py with synthetic capabilities responses."""

import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    "select_target", Path(__file__).with_name("select-target.py"))
select = importlib.util.module_from_spec(spec)
spec.loader.exec_module(select)


def catalog(inherited="claudeAgent", model="claude-opus-5-6", **changes):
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
             "models": [{"id": "claude-opus-5-6", "options": [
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
    def test_claude_session_uses_session_model_and_options(self):
        self.assertEqual(select.select_target(catalog()), {
            "providerInstanceId": "claudeAgent", "model": "claude-opus-5-6",
            "options": {"effort": "max"}})

    def test_codex_session_uses_session_model_and_options(self):
        response = {"structuredContent": catalog(
            "codex", "gpt-6.2-sol",
            inheritedOptions=[{"id": "reasoningEffort", "value": "xhigh"}])}
        self.assertEqual(select.select_target(response), {
            "providerInstanceId": "codex", "model": "gpt-6.2-sol",
            "options": {"reasoningEffort": "xhigh"}})

    def test_session_without_options_uses_empty_options(self):
        target = select.select_target(catalog(inheritedOptions=[]))
        self.assertEqual(target["options"], {})

    def test_rejects_missing_session_model(self):
        with self.assertRaisesRegex(ValueError, "no session model"):
            select.select_target(catalog(model=None))

    def test_requested_effort_overrides_session_option(self):
        target = select.select_target(catalog(), requested_options={"effort": "high"})
        self.assertEqual(target["options"], {"effort": "high"})

    def test_other_requested_option_keeps_session_option(self):
        target = select.select_target(catalog(), requested_options={"fastMode": "true"})
        self.assertEqual(target["options"], {"effort": "max", "fastMode": True})

    def test_requested_model_gets_high_effort_and_not_session_options(self):
        target = select.select_target(catalog(), "claude-opus-5-6")
        self.assertEqual(target, {"providerInstanceId": "claudeAgent",
                                  "model": "claude-opus-5-6",
                                  "options": {"effort": "high"}})

    def test_requested_effort_overrides_high_for_requested_model(self):
        target = select.select_target(catalog(), "claude-opus-5-6",
                                      requested_options={"effort": "xhigh"})
        self.assertEqual(target["options"], {"effort": "xhigh"})

    def test_requested_cross_provider_model_gets_high_effort(self):
        target = select.select_target(catalog(), "gpt-6.2-sol")
        self.assertEqual(target, {"providerInstanceId": "codex", "model": "gpt-6.2-sol",
                                  "options": {"reasoningEffort": "high"}})

    def test_rejects_requested_model_without_effort_option(self):
        with self.assertRaisesRegex(ValueError, "no reasoning effort"):
            select.select_target(catalog("grok"), "grok-4.7")

    def test_rejects_option_that_session_model_lacks(self):
        with self.assertRaisesRegex(ValueError, "no option reasoningEffort"):
            select.select_target(catalog(), requested_options={"reasoningEffort": "high"})

    def test_rejects_unknown_option_value(self):
        with self.assertRaisesRegex(ValueError, "does not accept"):
            select.select_target(catalog(), requested_options={"effort": "ultra"})

    def test_rejects_invalid_inherited_option_value(self):
        response = catalog(inheritedOptions=[{"id": "effort", "value": "ultra"}])
        with self.assertRaisesRegex(ValueError, "does not accept"):
            select.select_target(response)

    def test_rejects_unlisted_session_model(self):
        response = catalog("claudeAgent", "missing-model")
        with self.assertRaisesRegex(ValueError, "No eligible provider lists"):
            select.select_target(response)

    def test_requested_provider_uses_session_model(self):
        target = select.select_target(catalog(), provider_id="claudeAgent")
        self.assertEqual(target["model"], "claude-opus-5-6")

    def test_missing_session_provider_uses_eligible_provider(self):
        response = catalog(None, "gpt-6.2-sol",
                           inheritedOptions=[{"id": "reasoningEffort", "value": "high"}])
        target = select.select_target(response)
        self.assertEqual(target["providerInstanceId"], "codex")
        self.assertEqual(target["model"], "gpt-6.2-sol")

    def test_rejects_provider_without_child_tasks(self):
        with self.assertRaisesRegex(ValueError, "cannot run"):
            select.select_target(catalog("cursor"), "x", "cursor")

    def test_rejects_missing_app_owned_subagents(self):
        with self.assertRaisesRegex(ValueError, "app-owned"):
            select.select_target(catalog(features={}))

    def test_parse_options_rejects_malformed_pair(self):
        with self.assertRaises(ValueError):
            select.parse_options(["effort"])


if __name__ == "__main__":
    unittest.main()

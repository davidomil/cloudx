"""Private unit fixtures. Popen, signals and descriptors are substituted; no candidate runs."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location("candidate_runner", Path(__file__).with_name("candidate-runner.py"))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class Selector:
    def __init__(self):
        self.active = False

    def register(self, stream, _events):
        self.active = True
        self.stream = stream

    def select(self, _timeout):
        return [(SimpleNamespace(fd=42, fileobj=self.stream), None)] if self.active else []

    def unregister(self, _stream):
        self.active = False

    def get_map(self):
        return {42: self.stream} if self.active else {}

    def close(self):
        pass


class RunnerTest(unittest.TestCase):
    def test_command_requires_exact_execution_and_nonce(self):
        with tempfile.TemporaryDirectory() as root:
            file = Path(root) / "permit.json"
            file.write_text(json.dumps({"nonce": "original", "executionId": "execution"}))
            self.assertTrue(runner.command(file, "original", {"executionId": "execution"}))
            self.assertFalse(runner.command(file, "foreign", {"executionId": "execution"}))
            self.assertFalse(runner.command(file, "original", {"executionId": "foreign"}))

    def test_live_descendant_keeps_tree_unsettled(self):
        with patch.object(runner.os, "waitpid", side_effect=[(123, 0), (0, 0)]):
            self.assertFalse(runner.reap())

    def test_echild_is_required_after_reaping_descendants(self):
        with patch.object(runner.os, "waitpid", side_effect=[(123, 0), ChildProcessError()]):
            self.assertTrue(runner.reap())

    def test_check_outcomes_and_namespace_cancellation(self):
        for status in ["passed", "failed", "timeout", "output-limit", "cancelled"]:
            with self.subTest(status=status):
                child = MagicMock()
                child.stdout.fileno.return_value = 42
                child.poll.return_value = 1 if status == "failed" else 0
                plan = {"nonce": "original", "execution": {"executionId": "execution"}, "profile": {"maxOutputBytes": 4096}}
                check = {"entrypoint": "contract", "argv": ["/components/contract/check"], "timeoutMs": 50, "maxOutputBytes": 10}
                with patch.object(runner.subprocess, "Popen", return_value=child) as spawn, \
                     patch.object(runner.selectors, "DefaultSelector", Selector), \
                     patch.object(runner.os, "set_blocking"), \
                     patch.object(runner.os, "read", side_effect=[b"x" * (20 if status == "output-limit" else 1), b""]), \
                     patch.object(runner.os, "kill", side_effect=ProcessLookupError()) as kill, \
                     patch.object(runner, "reap", return_value=True), \
                     patch.object(runner, "command", return_value=status == "cancelled"), \
                     patch.object(runner.time, "monotonic", side_effect=[0] + [1 if status == "timeout" else 0.001] * 5):
                    result = runner.check(check, plan)
                    self.assertEqual(result["status"], status)
                    self.assertLessEqual(len(result["tail"].encode()), 4096)
                    self.assertTrue(spawn.call_args.kwargs["close_fds"])
                    self.assertEqual(spawn.call_args.kwargs["env"]["HOME"], "/work")
                    self.assertNotIn("LD_PRELOAD", spawn.call_args.kwargs["env"])
                    if status in ["timeout", "output-limit", "cancelled"]:
                        kill.assert_called_with(-1, runner.signal.SIGKILL)
                    else:
                        kill.assert_not_called()


if __name__ == "__main__":
    unittest.main()

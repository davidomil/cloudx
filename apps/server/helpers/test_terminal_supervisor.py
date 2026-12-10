"""Exercise the original helper's owner binding without launching a process."""

from pathlib import Path
from types import ModuleType
import unittest
from unittest.mock import patch


source = Path(__file__).with_name("terminal-supervisor.py")
helper = ModuleType("terminal_supervisor_fixture")
exec(compile(source.read_text(), str(source), "exec"), helper.__dict__)
SERVICE_OWNER = {
    "kind": "service", "serviceId": "voice-context",
    "lifecycleInstanceId": "11111111-1111-4111-8111-111111111111",
    "lifecycleGeneration": "lifecycle-7",
    "taskId": "22222222-2222-4222-8222-222222222222",
    "voiceRequestId": "33333333-3333-4333-8333-333333333333",
}
FORGE_OWNER = {"workerId": "worker", "attemptId": "attempt", "tabId": "tab"}
BOOT_ID = "55555555-5555-4555-8555-555555555555"


class ExecutionOwnerTests(unittest.TestCase):
    def supervisor(self, owner):
        binding = {
            "executionId": "66666666-6666-4666-8666-666666666666",
            "directory": "/fixture/receipts", "bootId": BOOT_ID,
            "pidNamespace": "pid:[123]", "owner": owner,
        }
        return helper.TerminalSupervisor(binding["directory"], 123, binding, ["fixture-command"])

    def bind(self, supervisor):
        def read_text(path):
            if str(path) == "/proc/sys/kernel/random/boot_id":
                return BOOT_ID
            if str(path) == "/proc/self/stat":
                return "123 (fixture) " + " ".join(["0"] * 19 + ["987"])
            self.fail(f"Unexpected source-fixture read: {path}")

        with patch.object(helper.Path, "read_text", read_text), patch.object(helper.os, "readlink", return_value="pid:[123]"):
            supervisor.bind_execution()

    def test_original_service_owner_is_bound_without_forge_or_tab_identity(self):
        supervisor = self.supervisor(dict(SERVICE_OWNER))
        self.bind(supervisor)
        self.assertEqual(supervisor.identity["owner"], SERVICE_OWNER)
        self.assertEqual(supervisor.identity["started"], "987")
        supervisor.execution["owner"]["lifecycleGeneration"] = "changed-after-binding"
        self.assertEqual(supervisor.identity["owner"], SERVICE_OWNER)

    def test_genuine_forge_owner_and_unowned_tab_binding_are_unchanged(self):
        supervisor = self.supervisor(dict(FORGE_OWNER))
        self.bind(supervisor)
        self.assertEqual(supervisor.identity["owner"], FORGE_OWNER)
        del supervisor.execution["owner"]
        supervisor.identity = {"pid": 123}
        self.bind(supervisor)
        self.assertNotIn("owner", supervisor.identity)

    def test_service_owner_is_written_to_original_ready_and_complete_receipts(self):
        supervisor = self.supervisor(dict(SERVICE_OWNER))
        self.bind(supervisor)
        with patch.object(supervisor, "bind_execution"), \
                patch.object(supervisor, "own_orphaned_descendants"), \
                patch.object(supervisor, "launch_command"), \
                patch.object(supervisor, "reap_exited_children", return_value=False), \
                patch.object(supervisor, "retain_diagnostics"), \
                patch.object(supervisor, "write_receipt") as write, \
                patch.object(helper.Path, "read_text", return_value=""):
            self.assertEqual(supervisor.run(), 0)
        self.assertEqual([call.args[0] for call in write.call_args_list], ["ready", "complete"])
        for call in write.call_args_list:
            self.assertEqual(call.args[1]["owner"], SERVICE_OWNER)
            self.assertEqual(call.args[1]["executionId"], supervisor.execution["executionId"])

    def test_invalid_service_owner_is_rejected_before_signals_receipts_or_launch(self):
        invalid = [None, [], {}, {**SERVICE_OWNER, "serviceId": "other"},
                   {**SERVICE_OWNER, "kind": "installation"},
                   {**SERVICE_OWNER, "tabId": "fake-tab"},
                   {**SERVICE_OWNER, "lifecycleGeneration": ""},
                   {**SERVICE_OWNER, "lifecycleGeneration": "a" * 129},
                   {**SERVICE_OWNER, "lifecycleGeneration": "space is invalid"}]
        for key in SERVICE_OWNER:
            invalid.append({name: value for name, value in SERVICE_OWNER.items() if name != key})
        for key in ("lifecycleInstanceId", "taskId", "voiceRequestId"):
            invalid.append({**SERVICE_OWNER, key: "not-a-uuid"})
        for owner in invalid:
            with self.subTest(owner=owner):
                supervisor = self.supervisor(owner)
                with patch.object(supervisor, "own_orphaned_descendants") as own, \
                        patch.object(supervisor, "write_receipt") as write, \
                        patch.object(supervisor, "launch_command") as launch, \
                        patch.object(helper.Path, "read_text", return_value="123 (fixture) " + " ".join(["0"] * 19 + ["987"])):
                    with self.assertRaisesRegex(RuntimeError, "Terminal execution owner is invalid"):
                        supervisor.run()
                own.assert_not_called()
                write.assert_not_called()
                launch.assert_not_called()

    def test_helper_declares_strict_service_owner_protocol(self):
        self.assertEqual(helper.CLOUDX_TERMINAL_SUPERVISOR_CONTRACT, "execution-json-v3")


if __name__ == "__main__":
    unittest.main()

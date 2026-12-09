import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { createAgentExec } from "../agents/AgentExec.js";
import { VoiceController } from "./VoiceController.js";
import { CodexExecVoicePlanner } from "./VoicePlanner.js";

it("keeps the real ordinary voice chain closed when production account/source and settlement producers are absent", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-voice-authority-"));
  const accountsPath = path.join(root, "agent-accounts.json");
  const document = JSON.stringify({
    version: 1,
    accounts: [{
      id: "codex-a", providerId: "codex", label: "Account A", kind: "subscription",
      isDefault: false, createdAt: "2026-12-09T00:00:00.000Z"
    }],
    importedProviders: []
  });
  await fs.writeFile(accountsPath, document);
  const model = "gpt-5.1";
  const accounts = new AgentAccountStore(root, { HOME: root });
  const native = vi.fn(async () => "must not run without original authority");
  const executeVoiceAction = vi.fn();
  const originalAdmission = vi.spyOn(accounts, "runPlannerExecution");
  const voice = new VoiceController(
    { executeVoiceAction, createUnhandledVoiceAction: () => undefined } as never,
    new CodexExecVoicePlanner(model, undefined, {}, createAgentExec(accounts, native)),
    { context: async () => ({}) },
    undefined,
    {},
    { accounts, model: () => model, runtime: { identity: () => ({
      instanceId: "11111111-1111-1111-1111-111111111111", generation: "generation-1",
      bootId: "22222222-2222-2222-2222-222222222222", pidNamespace: "pid:[1234]", admission: "active"
    }) } as never }
  );
  onTestFinished(async () => {
    originalAdmission.mockRestore();
    await voice.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const view = await accounts.configuredPlannerAccounts(model);
  await expect(voice.handleTranscript("run tests", undefined, undefined, {
    plannerAccountId: "codex-a", plannerAccountRevision: view.revision
  })).rejects.toThrow("original managed credential/source/policy and approved-target producers");
  expect(originalAdmission).toHaveBeenCalledOnce();
  expect(originalAdmission.mock.calls[0]![0].execution.owner.serviceId).toBe("voice-planner");
  expect(native).not.toHaveBeenCalled();
  expect(executeVoiceAction).not.toHaveBeenCalled();
  expect(await fs.readFile(accountsPath, "utf8")).toBe(document);
  expect(await fs.readdir(root)).toEqual(["agent-accounts.json"]);
});

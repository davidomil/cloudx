import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { JsonStateFile } from "../jsonStateFile.js";
import * as cli from "./agentCli.js";

const account = (id: string, providerId = "codex") => ({
  id,
  providerId,
  label: id,
  kind: "subscription",
  isDefault: false,
  createdAt: "2026-12-04T00:00:00.000Z",
});
async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-account-planner-"),
  );
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "agent-accounts.json");
  const document = {
    version: 1,
    accounts: [
      account("codex-a"),
      account("codex-b"),
      account("claude-a", "claude"),
    ],
    importedProviders: [],
    credentialWriters: [],
  };
  await fs.writeFile(file, JSON.stringify(document));
  return { store: new AgentAccountStore(root, { HOME: root }), file, document };
}
it("keeps the fresh writer registry in the planner-selection fixture", async () => {
  const setup = await fixture();
  const document = JSON.parse(await fs.readFile(setup.file, "utf8"));
  expect(document.credentialWriters).toEqual([]);
  expect(document).not.toHaveProperty("credentialWriterOwner");
});
it("offers only configured compatible accounts without importing, writing or probing", async () => {
  const f = await fixture();
  const before = await fs.readFile(f.file, "utf8");
  const probe = vi
    .spyOn(cli, "readAgentProviderStatus")
    .mockRejectedValue(new Error("must not probe"));
  const write = vi
    .spyOn(JsonStateFile.prototype, "write")
    .mockRejectedValue(new Error("must not write"));
  try {
    const view = await f.store.configuredPlannerAccounts("gpt-5.1");
    expect(view.provider).toBe("codex");
    expect(view.accounts.map((a) => a.id)).toEqual(["codex-a", "codex-b"]);
    expect(view.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(await fs.readFile(f.file, "utf8")).toBe(before);
    expect(probe).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  } finally {
    probe.mockRestore();
    write.mockRestore();
  }
});
it("binds explicit A and never retargets it after default B", async () => {
  const f = await fixture();
  const view = await f.store.configuredPlannerAccounts("gpt-5.1");
  f.document.accounts[1]!.isDefault = true;
  await fs.writeFile(f.file, JSON.stringify(f.document));
  const selected = await f.store.resolvePlannerSelection(
    { plannerAccountId: "codex-a", plannerAccountRevision: view.revision },
    "gpt-5.1",
  );
  expect(selected.account.id).toBe("codex-a");
});
it.each([
  "missing",
  "stale",
  "removed",
  "wrong-provider",
  "model-changed",
  "canceled",
])("refuses %s selection before authority or launch effects", async (kind) => {
  const f = await fixture();
  const view = await f.store.configuredPlannerAccounts("gpt-5.1");
  const selection = {
    plannerAccountId: "codex-a",
    plannerAccountRevision: view.revision,
  };
  if (kind === "missing") selection.plannerAccountId = "";
  if (kind === "stale") selection.plannerAccountRevision = "0".repeat(64);
  if (kind === "removed") {
    f.document.accounts.shift();
    await fs.writeFile(f.file, JSON.stringify(f.document));
  }
  if (kind === "wrong-provider") selection.plannerAccountId = "claude-a";
  const controller = new AbortController();
  if (kind === "canceled") controller.abort(new Error("canceled"));
  await expect(
    f.store.resolvePlannerSelection(
      selection,
      kind === "model-changed" ? "claude-sonnet-4-5" : "gpt-5.1",
      controller.signal,
    ),
  ).rejects.toThrow();
});
it("ordinary account choice does not read or issue private-purpose consent", async () => {
  const f = await fixture();
  const permission = vi.spyOn(f.store, "conversationContextView");
  const view = await f.store.configuredPlannerAccounts("claude-sonnet-4-5");
  const selected = await f.store.resolvePlannerSelection(
    { plannerAccountId: "claude-a", plannerAccountRevision: view.revision },
    view.model,
  );
  expect(selected.account.providerId).toBe("claude");
  expect(permission).not.toHaveBeenCalled();
});

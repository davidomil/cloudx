import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readCodexVersion } from "../../../../scripts/codex-updater.mjs";
import { CodexSettingsService } from "./CodexSettingsService.js";
import { CodexStateSources } from "./CodexStateSources.js";

vi.mock("../../../../scripts/codex-updater.mjs", () => ({
  readCodexVersion: vi.fn(() => {
    throw new Error("B1 inspection must not launch a CLI.");
  }),
}));
const roots: string[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

it("B1 policy inspection uses the original source without launching or inferring native authority", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-b1-policy-"));
  roots.push(root);
  const home = path.join(root, "native-home");
  await fs.mkdir(home);
  const configuration =
    'model="synthetic"\n[model_providers.private]\napi_key="never-return-this-value"\n';
  await fs.writeFile(path.join(home, "config.toml"), configuration);
  const sources = new CodexStateSources(path.join(root, "data"), {
    CODEX_HOME: home,
  });
  const service = new CodexSettingsService(sources, {});
  const assertCurrent = vi.spyOn(sources, "assertCurrent");
  try {
    const snapshot = await service.inspectConversationContext({
      id: "selected-account",
      providerId: "codex",
      label: "Selected account",
      kind: "subscription",
      createdAt: "synthetic-created",
      isDefault: false,
    });
    expect(snapshot.summary).toContain(`Conversation source: ${home}`);
    expect(snapshot.blockedReason).toMatch(/credential.*native.policy/iu);
    expect(snapshot).not.toHaveProperty("principalId");
    expect(snapshot).not.toHaveProperty("credentialRevision");
    expect(JSON.stringify(snapshot)).not.toContain("never-return-this-value");
    expect(readCodexVersion).not.toHaveBeenCalled();
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(
      configuration,
    );
  } finally {
    await sources.dispose();
  }
});

it("B1 policy inspection retains the original cancellation and refuses other providers before source reads", async () => {
  const sources = new CodexStateSources("/synthetic/not-read", {
    CODEX_HOME: "/synthetic/not-read",
  });
  const service = new CodexSettingsService(sources, {});
  const resolve = vi.spyOn(sources, "resolve");
  const reason = { cancellation: "original" };
  const controller = new AbortController();
  controller.abort(reason);
  const account = {
    id: "explicit-account",
    providerId: "codex" as const,
    label: "Account",
    kind: "subscription" as const,
    createdAt: "synthetic",
    isDefault: true,
  };
  await expect(
    service.inspectConversationContext(account, controller.signal),
  ).rejects.toBe(reason);
  const snapshot = await service.inspectConversationContext({
    ...account,
    providerId: "claude",
  });
  expect(snapshot.blockedReason).toMatch(/Codex/);
  expect(resolve).not.toHaveBeenCalled();
  expect(readCodexVersion).not.toHaveBeenCalled();
  await sources.dispose();
});

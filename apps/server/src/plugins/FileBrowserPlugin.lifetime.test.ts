import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { WorkspacePlugin } from "@cloudx/plugin-api";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { TabContextService } from "../context/TabContextService.js";
import { DocumentationIngestQueue } from "../documentation/DocumentationIngestQueue.js";
import { WorktreeService } from "../git/WorktreeService.js";
import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import { SessionStateStore } from "../workspace/SessionStateStore.js";
import { AutomationPlugin } from "./AutomationPlugin.js";
import { CooperationPlugin } from "./CooperationPlugin.js";
import { DocumentationPlugin } from "./DocumentationPlugin.js";
import { FileBrowserPlugin } from "./FileBrowserPlugin.js";
import { ForgePlugin } from "./ForgePlugin.js";
import { HardwarePlugin } from "./HardwarePlugin.js";
import { JiraPlugin } from "./JiraPlugin.js";
import { RulesSkillsPlugin } from "./RulesSkillsPlugin.js";
import { WorktreeManagerPlugin } from "./WorktreeManagerPlugin.js";

function unavailableService(): never {
  throw new Error("Opening or closing a panel must not start or stop its shared service.");
}

const panels: { name: string; plugin: (policy: PathPolicy) => WorkspacePlugin }[] = [
  { name: "Files", plugin: policy => new FileBrowserPlugin(policy) },
  { name: "Worktrees", plugin: policy => new WorktreeManagerPlugin(new WorktreeService(policy)) },
  { name: "Cooperation", plugin: () => new CooperationPlugin() },
  { name: "Hardware", plugin: () => new HardwarePlugin([], unavailableService) },
  { name: "Automation", plugin: () => new AutomationPlugin(unavailableService) },
  { name: "Jira", plugin: () => new JiraPlugin(unavailableService, unavailableService) },
  { name: "Rules and Skills", plugin: () => new RulesSkillsPlugin({} as never) },
  { name: "Documentation", plugin: policy => new DocumentationPlugin({} as never, policy, new DocumentationIngestQueue()) },
  { name: "Forge", plugin: () => new ForgePlugin(unavailableService) }
];

async function fixture(createPlugin = panels[0]!.plugin) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-files-lifetime-"));
  const policy = new PathPolicy([root]);
  const plugin = createPlugin(policy);
  const plugins = new PluginRegistry();
  plugins.register(plugin);
  const context = new TabContextService(root);
  vi.spyOn(context, "create").mockResolvedValue(undefined);
  const saved = new SessionStateStore(root);
  vi.spyOn(saved, "save").mockResolvedValue();
  vi.spyOn(saved, "flush").mockResolvedValue();
  const store = new SessionStore(plugins, policy, context, undefined, undefined, undefined, vi.fn(), saved);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await store.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, plugin, context, saved, store, allocations: store["sessionAllocations"],
    create: () => store.createTab({ pluginId: plugin.id, cwd: root }) };
}

describe.each(panels)("$name process-free panel lifetime", ({ plugin }) => {
  it("admits session 513 after 512 completed create/close cycles", async () => {
    const context = await fixture(plugin);
    for (let cycle = 0; cycle < 512; cycle++) {
      const tab = await context.create();
      await context.store.closeTab(tab.id);
    }
    expect(context.store.listTabs()).toEqual([]);
    const next = await context.create();
    expect(context.allocations.size).toBe(1);
    await context.store.closeTab(next.id);
    expect(context.allocations.size).toBe(0);
  });

  it("retains lifecycle custody after local panel closure", async () => {
    const context = await fixture(plugin);
    const ownerInstanceId = randomUUID(), generation = "original";
    context.store.setLifecycleAdmission(new LifecycleDomainAdmission({ domainId: "sessions", ownerInstanceId, generation }),
      new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId, generation }));
    const tab = await context.create(), original = [...context.allocations.values()][0]!;
    await context.store.closeTab(tab.id);
    expect(context.store.listTabs()).toEqual([]);
    expect(context.allocations.get(original.allocationId)).toBe(original);
    expect(original.domains).toHaveLength(2);
  });
});

it("keeps active Files panels within the original 512-allocation limit", async () => {
  const context = await fixture();
  const tabs = [];
  for (let cycle = 0; cycle < 512; cycle++) tabs.push(await context.create());
  expect(context.store.listTabs()).toHaveLength(512);
  expect(context.allocations.size).toBe(512);
  await expect(context.create()).rejects.toThrow("Original session allocations reached their bounded admission limit.");
  for (const tab of tabs) await context.store.closeTab(tab.id);
  expect(context.store.listTabs()).toEqual([]);
  expect(context.allocations.size).toBe(0);
  const next = await context.create();
  expect(context.allocations.size).toBe(1);
  await context.store.closeTab(next.id);
  expect(context.allocations.size).toBe(0);
});

it("keeps Files actions usable without creating a resident session process", async () => {
  const context = await fixture(), tab = await context.create();
  const session = context.store.getSession(tab.id);
  expect(session.hasExited?.()).toBe(true);
  await context.store.executePluginAction(tab.id, "write_file", { relativePath: "note.txt", content: "retained file", create: true });
  expect(await fs.readFile(path.join(context.root, "note.txt"), "utf8")).toBe("retained file");
  expect(session.hasExited?.()).toBe(true);
  expect(context.allocations.size).toBe(1);
  await context.store.closeTab(tab.id);
  expect(context.allocations.size).toBe(0);
  expect(await fs.readFile(path.join(context.root, "note.txt"), "utf8")).toBe("retained file");
});

it("retains an actual Files allocation after failed removal cleanup", async () => {
  const context = await fixture(), tab = await context.create(), failure = new Error("removal cleanup unresolved");
  const original = [...context.allocations.values()][0]!;
  context.store.onTabRemoved(() => Promise.reject(failure));
  await expect(context.store.closeTab(tab.id)).rejects.toBe(failure);
  expect(context.store.listTabs()).toEqual([]);
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

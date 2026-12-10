import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  CreatePluginSessionInput,
  WorkspacePlugin,
} from "@cloudx/plugin-api";
import { descriptorFromPlugin } from "@cloudx/plugin-api";
import { afterEach, expect, it, vi } from "vitest";
import { HookRegistry } from "../hooks/HookRegistry.js";
import { registerCoreHooks } from "../hooks/coreHooks.js";
import { TabContextService } from "../context/TabContextService.js";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import { SessionStateStore } from "./SessionStateStore.js";
import { WorkspaceCommandService } from "./WorkspaceCommandService.js";
import { WorkspaceLayoutStore } from "./WorkspaceLayoutStore.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-admission-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const binding = { generation: "fixture-1", manifestDigest: "a".repeat(64) };
  const runtime = new LifecycleRuntime({
    ...binding,
    readSelection: () => ({ lifecycle: binding, web: binding }),
    settle: async () => {},
  });
  await runtime.openAdmission();
  const workspaceDomain = runtime.domain("workspace"),
    sessionDomain = runtime.domain("sessions");
  const policy = new PathPolicy([root]);
  const workspace = new WorkspaceLayoutStore(root, policy);
  let beforeCreate = async () => {};
  const plugin: WorkspacePlugin = {
    id: "synthetic",
    acronym: "SYN",
    displayName: "Synthetic",
    description: "No processes",
    panelKind: "terminal",
    creatable: true,
    requiresDirectory: true,
    actions: [],
    descriptor() {
      return descriptorFromPlugin(this);
    },
    createSession: vi.fn(async (input: CreatePluginSessionInput) => {
      await beforeCreate();
      return {
        tab: input.tab,
        snapshot: () => ({
          tabId: input.tab.id,
          pluginId: input.tab.pluginId,
          cwd: input.cwd,
          title: input.tab.title,
          status: "running" as const,
        }),
        write: vi.fn(),
        resize: vi.fn(),
        terminate: vi.fn(async () => {}),
        stop: vi.fn(),
        voiceContext: () => ({
          kind: "synthetic",
          cwd: input.cwd,
          summary: "Synthetic fixture",
        }),
        handleAction: async () => ({}),
      };
    }),
  };
  const registry = new PluginRegistry();
  registry.register(plugin);
  const saved = new SessionStateStore(root);
  const sessions = new SessionStore(
    registry,
    policy,
    new TabContextService(path.join(root, "context")),
    undefined,
    workspace,
    undefined,
    undefined,
    saved,
  );
  sessions.setLifecycleAdmission(sessionDomain, workspaceDomain);
  cleanup.push(() => sessions.dispose());
  const commands = new WorkspaceCommandService(sessions, workspace);
  commands.setLifecycleAdmission(runtime);
  workspace.setLifecycleAdmission(workspaceDomain);
  const window = workspace.getActiveWindow();
  await workspace.persistDurably();
  const create = (name: string) =>
    commands.createTab({
      pluginId: plugin.id,
      cwd: path.join(root, name),
      createDirectory: true,
      windowId: window.id,
      paneId: window.layout.activePaneId,
    });
  return {
    root,
    policy,
    registry,
    runtime,
    workspaceDomain,
    sessionDomain,
    workspace,
    sessions,
    commands,
    plugin,
    saved,
    window,
    create,
    pause: (next: () => Promise<void>) => {
      beforeCreate = next;
    },
  };
}

it("refuses an outer workspace command before directory, context, session or layout effects", async () => {
  const f = await fixture();
  const before = await fs.readFile(f.workspace.workspacePath);
  f.workspaceDomain.close();
  const action = f.create("refused-project");
  await expect(action).rejects.toMatchObject({ statusCode: 503 });
  await expect(
    fs.stat(path.join(f.root, "refused-project")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(f.plugin.createSession).not.toHaveBeenCalled();
  expect(f.sessions.listTabs()).toEqual([]);
  expect(await fs.readFile(f.workspace.workspacePath)).toEqual(before);
  expect(f.sessionDomain.snapshot().admission).toBe("open");
});

it("reserves sessions even for an empty template before changing workspace bytes", async () => {
  const f = await fixture();
  const template = await f.workspace.createTemplate(
    { windowId: f.window.id, name: "Empty template", basePath: f.root },
    [],
  );
  const before = await fs.readFile(f.workspace.workspacePath);
  f.sessionDomain.close();
  await expect(
    f.commands.applyLayoutTemplate(template.id, {
      projectPath: f.root,
      name: "Refused template",
    }),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(await fs.readFile(f.workspace.workspacePath)).toEqual(before);
  expect(f.plugin.createSession).not.toHaveBeenCalled();
  expect(f.workspaceDomain.snapshot().admission).toBe("open");
});

it("keeps queued accepted commands reserved through filesystem preparation and publication", async () => {
  const f = await fixture();
  const entered = deferred(),
    release = deferred();
  let first = true;
  f.pause(async () => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
  });
  const one = f.create("first"),
    two = f.create("second");
  try {
    await entered.promise;
    expect(f.workspaceDomain.snapshot().pending).toBeGreaterThanOrEqual(2);
    f.workspaceDomain.close();
    f.sessionDomain.close();
    await expect(f.create("third")).rejects.toMatchObject({ statusCode: 503 });
  } finally {
    release.resolve();
  }
  const results = await Promise.all([one, two]);
  expect(results.map((value) => value.tab.cwd)).toEqual([
    path.join(f.root, "first"),
    path.join(f.root, "second"),
  ]);
  expect(f.workspace.tabIdsForWindow(f.window.id)).toEqual(
    results.map((value) => value.tab.id),
  );
  expect(f.plugin.createSession).toHaveBeenCalledTimes(2);
  await expect(fs.stat(path.join(f.root, "third"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await Promise.all([f.workspaceDomain.drain(), f.sessionDomain.drain()]);
});

it("binds the command owner only once before its first command", async () => {
  const f = await fixture();
  await f.create("ordinary");
  expect(() => f.commands.setLifecycleAdmission(f.runtime)).toThrow("before");
  expect(f.workspace.getWindow(f.window.id).id).toBe(f.window.id);
  expect(f.workspace.snapshot().windows).toHaveLength(1);
});

it("reserves session effects before changing window metadata or retiring tabs", async () => {
  const f = await fixture();
  const before = await fs.readFile(f.workspace.workspacePath);
  f.sessionDomain.close();
  await expect(
    f.commands.updateWindow(f.window.id, {
      pluginMetadata: { synthetic: { marker: "late" } },
    }),
  ).rejects.toMatchObject({ statusCode: 503 });
  await expect(
    f.commands.updateWindowMetadata(f.window.id, {
      synthetic: { marker: "late" },
    }),
  ).rejects.toMatchObject({ statusCode: 503 });
  await expect(f.commands.deleteWindow(f.window.id)).rejects.toMatchObject({
    statusCode: 503,
  });
  expect(await fs.readFile(f.workspace.workspacePath)).toEqual(before);
  expect(f.workspace.getWindow(f.window.id)).toEqual(f.window);
});

it("uses the same atomic command owner for a real plugin metadata hook", async () => {
  const f = await fixture();
  const hooks = new HookRegistry();
  registerCoreHooks(hooks, {
    sessions: f.sessions,
    plugins: f.registry,
    pathPolicy: f.policy,
    workspace: f.workspace,
    workspaceCommands: f.commands,
  });
  const input = {
    windowId: f.window.id,
    pluginId: f.plugin.id,
    metadata: { marker: "ordinary" },
  };
  const ordinary = await hooks.call(
    "workspace.windows.setPluginMetadata",
    input,
    { caller: { kind: "ui" } },
  );
  expect(ordinary.window).toMatchObject({
    pluginMetadata: { synthetic: { marker: "ordinary" } },
  });
  const before = await fs.readFile(f.workspace.workspacePath);
  f.sessionDomain.close();
  await expect(
    hooks.call(
      "workspace.windows.setPluginMetadata",
      { ...input, metadata: { marker: "refused" } },
      {
        caller: {
          kind: "plugin",
          pluginId: f.plugin.id,
          tabId: "synthetic-caller",
        },
      },
    ),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(await fs.readFile(f.workspace.workspacePath)).toEqual(before);
});

it("keeps ordinary window updates and retirement usable", async () => {
  const f = await fixture();
  const created = await f.create("retired");
  await f.commands.updateWindow(f.window.id, {
    name: "Updated",
    pluginMetadata: { synthetic: { marker: "ordinary" } },
  });
  const extra = await f.workspace.createWindow({
    name: "Retained",
    defaultCwd: f.root,
  });
  await f.commands.deleteWindow(f.window.id);
  expect(f.sessions.listTabs()).toEqual([]);
  expect(f.workspace.snapshot().windows.map((window) => window.id)).toEqual([
    extra.id,
  ]);
  expect(f.workspace.snapshot().windows[0]!.id).not.toBe(created.window.id);
});

it("keeps an accepted metadata command reserved through reply-state reconciliation", async () => {
  const f = await fixture();
  const entered = deferred(),
    release = deferred();
  const state = f.workspace.state.bind(f.workspace);
  vi.spyOn(f.workspace, "state").mockImplementation(async (read) => {
    entered.resolve();
    await release.promise;
    return state(read);
  });
  const command = f.commands.updateWindowMetadata(f.window.id, {
    synthetic: { marker: "accepted" },
  });
  try {
    await entered.promise;
    f.workspaceDomain.close();
    f.sessionDomain.close();
  } finally {
    release.resolve();
  }
  await expect(command).resolves.toMatchObject({
    window: { pluginMetadata: { synthetic: { marker: "accepted" } } },
    workspace: { windows: [expect.objectContaining({ id: f.window.id })] },
  });
  expect(f.workspaceDomain.snapshot().pending).toBe(0);
  expect(f.sessionDomain.snapshot().pending).toBe(0);
});

it("allows a nested metadata command during accepted session preparation", async () => {
  const f = await fixture();
  f.pause(async () => {
    await f.commands.updateWindowMetadata(f.window.id, {
      synthetic: { marker: "nested" },
    });
  });
  const result = await f.create("nested");
  expect(result.window.pluginMetadata).toMatchObject({
    synthetic: { marker: "nested" },
  });
  expect(f.sessions.getTab(result.tab.id).cwd).toBe(
    path.join(f.root, "nested"),
  );
});

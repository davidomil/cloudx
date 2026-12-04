import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  CreatePluginSessionInput,
  PluginSession,
  WorkspacePlugin,
} from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { afterEach, expect, it, vi } from "vitest";

import { TabContextService } from "./context/TabContextService.js";
import { LifecycleDomainAdmission } from "./lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { SessionStore } from "./sessionStore.js";
import { WorkspaceLayoutStore } from "./workspace/WorkspaceLayoutStore.js";
import { SessionStateStore } from "./workspace/SessionStateStore.js";

class SyntheticSession implements PluginSession {
  readonly write = vi.fn<(data: string) => void>();
  readonly terminate = vi.fn(async () => {});
  readonly stop = vi.fn();
  handleAction = vi.fn(
    async (_action: string, input: Record<string, unknown>) => ({
      text: input.text,
    }),
  );

  constructor(readonly tab: WorkspaceTab) {}

  snapshot() {
    return {
      tabId: this.tab.id,
      pluginId: this.tab.pluginId,
      title: this.tab.title,
      cwd: this.tab.cwd,
      status: "running" as const,
    };
  }

  voiceContext() {
    return {
      kind: "synthetic",
      cwd: this.tab.cwd,
      status: "running" as const,
      summary: "Synthetic lifecycle fixture.",
    };
  }
}

class SyntheticPlugin implements WorkspacePlugin {
  readonly id = "synthetic-terminal";
  readonly acronym = "SYN";
  readonly displayName = "Synthetic terminal";
  readonly description = "A process-free lifecycle fixture.";
  readonly panelKind = "terminal" as const;
  readonly creatable = true;
  readonly requiresDirectory = true;
  readonly actions = [
    {
      name: "enter_text",
      description: "Submit synthetic text.",
      voiceExposed: true,
      defaultForVoice: true,
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
  ];
  beforeCreate: () => Promise<void> = async () => {};
  readonly createSession = vi.fn(async (input: CreatePluginSessionInput) => {
    await this.beforeCreate();
    return new SyntheticSession(input.tab);
  });
  readonly restoreSession = vi.fn(
    async (input: CreatePluginSessionInput) => new SyntheticSession(input.tab),
  );

  descriptor() {
    return {
      id: this.id,
      acronym: this.acronym,
      displayName: this.displayName,
      description: this.description,
      panelKind: this.panelKind,
      creatable: this.creatable,
      requiresDirectory: this.requiresDirectory,
      configFields: [],
      actions: this.actions,
    };
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function admission(domainId = "sessions") {
  return new LifecycleDomainAdmission({
    domainId,
    ownerInstanceId: randomUUID(),
    generation: "lifecycle-fixture",
  });
}

async function fixture(bind = true) {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-session-lifecycle-"),
  );
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const registry = new PluginRegistry();
  const plugin = new SyntheticPlugin();
  registry.register(plugin);
  const saved = new SessionStateStore(root);
  const reported = vi.fn();
  const store = new SessionStore(
    registry,
    new PathPolicy([root]),
    new TabContextService(path.join(root, "context")),
    undefined,
    undefined,
    undefined,
    reported,
    saved,
  );
  cleanups.push(() => store.dispose());
  const domain = admission();
  if (bind) store.setLifecycleAdmission(domain);
  return {
    root,
    plugin,
    saved,
    reported,
    store,
    domain,
    request: { pluginId: plugin.id, cwd: root },
  };
}

it("binds session admission once before restoration or preparation starts", async () => {
  const bound = await fixture();
  expect(() => bound.store.setLifecycleAdmission(bound.domain)).toThrow(
    "before",
  );
  const used = await fixture(false);
  await used.store.createTab(used.request);
  expect(() => used.store.setLifecycleAdmission(used.domain)).toThrow("before");
  const restored = await fixture(false);
  await restored.store.restore();
  expect(() => restored.store.setLifecycleAdmission(restored.domain)).toThrow(
    "before",
  );
});

it("refuses input bound to a replaced session instead of sending it to its successor", async () => {
  const f = await fixture();
  const tab = await f.store.createTab(f.request);
  const original = f.store.getSession(tab.id) as SyntheticSession;
  await f.store.restartTab(tab.id);
  const successor = f.store.getSession(tab.id) as SyntheticSession;
  expect(successor).not.toBe(original);
  expect(() => f.store.writeInput(tab.id, "stale", original)).toThrow(
    "target changed",
  );
  expect(original.write).not.toHaveBeenCalled();
  expect(successor.write).not.toHaveBeenCalled();
  f.store.writeInput(tab.id, "fresh", successor);
  expect(successor.write.mock.calls).toEqual([["fresh"]]);
});

it("binds only the sessions domain before it admits work", async () => {
  const f = await fixture(false);
  expect(() => f.store.setLifecycleAdmission(admission("hardware"))).toThrow(
    "sessions domain",
  );
  f.store.setLifecycleAdmission(f.domain);
  await f.store.createTab(f.request);
  expect(f.plugin.createSession).toHaveBeenCalledOnce();
});

it("rejects new direct input, actions, launches, recovery and restart before their effects", async () => {
  const f = await fixture();
  const tab = await f.store.createTab(f.request);
  const session = f.store.getSession(tab.id) as SyntheticSession;
  f.domain.close();

  expect(() => f.store.writeInput(tab.id, "new input", session)).toThrow(
    "admission is closed",
  );
  await expect(
    f.store.executePluginAction(tab.id, "enter_text", { text: "new action" }),
  ).rejects.toThrow("admission is closed");
  await expect(f.store.prepareTab(f.request)).rejects.toThrow(
    "admission is closed",
  );
  await expect(f.store.createTab(f.request)).rejects.toThrow(
    "admission is closed",
  );
  await expect(f.store.restartTab(tab.id)).rejects.toThrow(
    "admission is closed",
  );
  await expect(
    f.store.recoverTab(tab.id, { action: "new-shell" }),
  ).rejects.toThrow("admission is closed");
  await expect(
    f.store.switchAgent(tab.id, {
      providerId: "claude",
      accountId: "synthetic-account",
    }),
  ).rejects.toThrow("admission is closed");
  expect(f.store.acceptsInput(tab.id)).toBe(true);
  expect(session.write).not.toHaveBeenCalled();
  expect(session.handleAction).not.toHaveBeenCalled();
  expect(session.terminate).not.toHaveBeenCalled();
  expect(f.plugin.createSession).toHaveBeenCalledOnce();
  expect(f.plugin.restoreSession).not.toHaveBeenCalled();
});

it("rejects restoration before reading saved sessions when its domain is closed", async () => {
  const f = await fixture();
  const read = vi.spyOn(f.saved, "read");
  f.domain.close();
  await expect(f.store.restore()).rejects.toThrow("admission is closed");
  expect(read).not.toHaveBeenCalled();
});

it("shares the accepted recovery promise without admitting a second recovery", async () => {
  const f = await fixture();
  const tab = await f.store.createTab(f.request);
  const recovery = f.store.recoverTab(tab.id, { action: "reconnect" });
  expect(f.store.recoverTab(tab.id, { action: "reconnect" })).toBe(recovery);
  await expect(recovery).resolves.toEqual(tab);
  expect(f.plugin.createSession).toHaveBeenCalledOnce();
});

it.each(["prepareTab", "createTab"] as const)(
  "lets accepted %s finish once while drain waits for it",
  async (method) => {
    const f = await fixture();
    const entered = deferred();
    const release = deferred();
    f.plugin.beforeCreate = async () => {
      entered.resolve();
      await release.promise;
    };
    const preparing = f.store[method](f.request);
    await entered.promise;
    f.domain.close();
    let drained = false;
    const draining = f.domain.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    release.resolve();
    const tab = await preparing;
    await draining;
    expect(f.store.getSession(tab.id)).toBeInstanceOf(SyntheticSession);
    if (method === "createTab") expect(f.store.listTabs()).toContainEqual(tab);
    expect(f.plugin.createSession).toHaveBeenCalledOnce();
  },
);

it("lets an accepted action submit its nested input while refusing a new caller", async () => {
  const f = await fixture();
  const tab = await f.store.createTab(f.request);
  const session = f.store.getSession(tab.id) as SyntheticSession;
  const entered = deferred();
  const release = deferred();
  session.handleAction.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    f.store.writeInput(tab.id, "accepted input", session);
    return { text: "accepted" };
  });
  const action = f.store.executePluginAction(tab.id, "enter_text", {
    text: "accepted",
  });
  await entered.promise;
  f.domain.close();
  expect(() => f.store.writeInput(tab.id, "late input", session)).toThrow(
    "admission is closed",
  );
  release.resolve();
  await expect(action).resolves.toEqual({ text: "accepted" });
  await f.domain.drain();
  expect(session.write.mock.calls).toEqual([["accepted input"]]);
});

it("rejects plugin and voice hook producers after admission closes", async () => {
  const f = await fixture();
  const tab = await f.store.createTab(f.request);
  const session = f.store.getSession(tab.id) as SyntheticSession;
  f.domain.close();
  await expect(
    f.store.executePluginHook(
      f.plugin.id,
      "synthetic.hook",
      "enter_text",
      tab.id,
      { text: "hook" },
      { kind: "ui" },
    ),
  ).rejects.toThrow("admission is closed");
  await expect(
    f.store.executeVoiceAction({
      id: "voice",
      dependsOn: [],
      targetTabId: tab.id,
      pluginId: f.plugin.id,
      action: "enter_text",
      input: { text: "voice" },
      reason: "Synthetic lifecycle fixture.",
    }),
  ).rejects.toThrow("admission is closed");
  expect(session.handleAction).not.toHaveBeenCalled();
});

it("does not let a delayed callback reuse the admission of an action that ended", async () => {
  const f = await fixture();
  const tab = await f.store.createTab(f.request);
  const session = f.store.getSession(tab.id) as SyntheticSession;
  const later = deferred();
  let callback!: Promise<unknown>;
  session.handleAction.mockImplementation(async () => {
    callback = later.promise.then(() => {
      try {
        f.store.writeInput(tab.id, "late inherited input", session);
      } catch (error) {
        return error;
      }
      return undefined;
    });
    return { text: "accepted" };
  });
  await f.store.executePluginAction(tab.id, "enter_text", { text: "accepted" });
  f.domain.close();
  later.resolve();
  expect(await callback).toMatchObject({
    message: "Lifecycle sessions admission is closed.",
  });
  expect(session.write).not.toHaveBeenCalled();
});

it("refuses metadata changes before updating the tab or persisted session", async () => {
  const f = await fixture();
  const tab = await f.store.createTab(f.request);
  await f.saved.flush();
  const before = structuredClone(f.store.getTab(tab.id));
  const saved = await f.saved.read();
  f.domain.close();
  await expect(
    f.store.updateTabPluginMetadata(tab.id, f.plugin.id, { marker: "late" }),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(f.store.getTab(tab.id)).toEqual(before);
  await f.saved.flush();
  expect(await f.saved.read()).toEqual(saved);
});

it("refuses retained plugin controls and app hooks before their first effects", async () => {
  const f = await fixture();
  const tab = await f.store.createTab(f.request);
  const input = f.plugin.createSession.mock.calls[0]![0];
  const hook = vi.fn(async () => ({ marker: "called" }));
  const emit = vi.fn(async () => ({}));
  f.store.setHookRegistry({ call: hook } as never);
  f.store.setTriggerRegistry({ emit } as never);
  await f.saved.flush();
  const before = await f.saved.read();
  f.domain.close();
  await expect(
    input.controls!.setRestoreInput!({ marker: "late" }),
  ).rejects.toMatchObject({ statusCode: 503 });
  await expect(input.app!.callHook("synthetic.hook", {})).rejects.toMatchObject(
    { statusCode: 503 },
  );
  await expect(
    input.app!.callTabHook(tab.id, "synthetic.hook", {}),
  ).rejects.toMatchObject({ statusCode: 503 });
  await expect(
    input.app!.emitTrigger("synthetic.trigger", {}),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(() =>
    input.controls!.setTabIndicator({ color: "red", label: "Late" }),
  ).not.toThrow();
  expect(() =>
    input.controls!.closeTab("retained terminal exit"),
  ).not.toThrow();
  expect(f.reported.mock.calls).toEqual([
    [
      expect.objectContaining({ statusCode: 503 }),
      { operation: "update plugin indicator", tabId: tab.id },
    ],
    [
      expect.objectContaining({ statusCode: 503 }),
      { operation: "close plugin tab", tabId: tab.id },
    ],
  ]);
  expect(hook).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  await f.saved.flush();
  expect(await f.saved.read()).toEqual(before);
});

it("refuses direct cleanup and publication producers while preserving getters", async () => {
  const f = await fixture();
  const tab = await f.store.prepareTab(f.request);
  const session = f.store.getSession(tab.id) as SyntheticSession;
  const directoryAction = vi.fn(async () => {
    await fs.writeFile(path.join(f.root, "late-file"), "late");
  });
  f.domain.close();
  expect(() => f.store.publishPreparedTab(tab.id)).toThrow(
    "admission is closed",
  );
  expect(() => f.store.setActiveTab(tab.id)).toThrow("admission is closed");
  await expect(
    f.store.withInactiveDirectory(path.join(f.root, "unused"), directoryAction),
  ).rejects.toMatchObject({ statusCode: 503 });
  await expect(f.store.closeTab(tab.id)).rejects.toMatchObject({
    statusCode: 503,
  });
  expect(directoryAction).not.toHaveBeenCalled();
  expect(session.terminate).not.toHaveBeenCalled();
  expect(f.store.getTab(tab.id).id).toBe(tab.id);
  expect(f.store.getSession(tab.id).snapshot().tabId).toBe(tab.id);
});

it("requires its actual workspace dependency and refuses before directory creation", async () => {
  const f = await fixture(false);
  const registry = new PluginRegistry();
  registry.register(f.plugin);
  const policy = new PathPolicy([f.root]);
  const workspace = new WorkspaceLayoutStore(f.root, policy);
  const store = new SessionStore(
    registry,
    policy,
    new TabContextService(path.join(f.root, "other-context")),
    undefined,
    workspace,
    undefined,
    undefined,
    new SessionStateStore(path.join(f.root, "other-data")),
  );
  cleanups.push(() => store.dispose());
  expect(() => store.setLifecycleAdmission(f.domain)).toThrow(
    "workspace dependency",
  );
  const workspaceDomain = new LifecycleDomainAdmission({
    ...f.domain.snapshot(),
    domainId: "workspace",
  });
  store.setLifecycleAdmission(f.domain, workspaceDomain);
  workspaceDomain.close();
  await expect(
    store.prepareTab({
      ...f.request,
      cwd: path.join(f.root, "refused-dependency"),
      createDirectory: true,
    }),
  ).rejects.toMatchObject({ statusCode: 503 });
  await expect(
    fs.stat(path.join(f.root, "refused-dependency")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(f.plugin.createSession).not.toHaveBeenCalled();
  expect(f.domain.snapshot()).toMatchObject({ admission: "open", pending: 0 });
});

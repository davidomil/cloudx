import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  CreatePluginSessionInput,
  HookDefinition,
  PluginSession,
  WorkspacePlugin,
} from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { afterEach, expect, it, vi } from "vitest";

import { TabContextService } from "./context/TabContextService.js";
import { HookRegistry } from "./hooks/HookRegistry.js";
import { LifecycleDomainAdmission } from "./lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { SessionStore } from "./sessionStore.js";
import { AgentAccountStore } from "./agents/AgentAccountStore.js";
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

const hookApis = ["callHook", "callTabHook"] as const;
const hookBindings = hookApis.flatMap((api) =>
  [true, false].map((bound) => ({ api, bound })),
);

async function hookFixture(api: (typeof hookApis)[number], bound = true) {
  const f = await fixture(bound);
  const tab = await f.store.createTab(f.request);
  const app = f.plugin.createSession.mock.calls[0]![0].app!;
  const session = f.store.getSession(tab.id) as SyntheticSession;
  const hooks = new HookRegistry();
  const execute = vi.fn<HookDefinition["execute"]>(async () => ({
    text: "hook",
  }));
  hooks.register({
    id: "synthetic.wait",
    owner: { kind: "app" },
    title: "Synthetic wait",
    description: "Wait without starting an external process.",
    exposures: ["plugin"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute,
  });
  f.store.setHookRegistry(hooks);
  const callNestedHook = () =>
    api === "callHook"
      ? app.callHook<{ text: string }>("synthetic.wait")
      : app.callTabHook<{ text: string }>(tab.id, "synthetic.wait");
  return { ...f, tab, session, execute, callNestedHook };
}

it.each(hookBindings)(
  "$api preserves the outer caller's cancellation reason with bound=$bound",
  async ({ api, bound }) => {
    const f = await hookFixture(api, bound);
    const entered = deferred<AbortSignal>();
    const release = deferred();
    const caller = new AbortController();
    const reason = new Error("Cancel the outer plugin action.");
    f.execute.mockImplementation(async (_input, context) => {
      entered.resolve(context.signal!);
      await release.promise;
      return { text: "hook" };
    });
    f.session.handleAction.mockImplementation(() => f.callNestedHook());
    const action = f.store.executePluginAction(
      f.tab.id,
      "enter_text",
      { text: "outer" },
      caller.signal,
    );
    const nestedSignal = await entered.promise;
    try {
      caller.abort(reason);
      expect(nestedSignal.aborted).toBe(true);
      expect(nestedSignal.reason).toBe(reason);
    } finally {
      release.resolve();
      await action;
    }
  },
);

it.each(hookBindings)(
  "$api prevents a nested dispatch after caller cancellation with bound=$bound",
  async ({ api, bound }) => {
    const f = await hookFixture(api, bound);
    const caller = new AbortController();
    const reason = new Error("Cancel before the nested hook starts.");
    const dispatch = vi.fn();
    f.execute.mockImplementation(async (_input, context) => {
      context.signal!.throwIfAborted();
      dispatch();
      return { text: "hook" };
    });
    f.session.handleAction.mockImplementation(async () => {
      caller.abort(reason);
      return f.callNestedHook();
    });
    await expect(
      f.store.executePluginAction(
        f.tab.id,
        "enter_text",
        { text: "outer" },
        caller.signal,
      ),
    ).rejects.toBe(reason);
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it.each(hookApis)(
  "%s holds an unawaited child until settlement after caller cancellation and parent completion",
  async (api) => {
    const f = await hookFixture(api);
    const entered = deferred<AbortSignal>();
    const parentRelease = deferred();
    const childRelease = deferred();
    const caller = new AbortController();
    const reason = new Error("Cancel the caller, not ownership of the child.");
    let child!: Promise<Record<string, unknown>>;
    f.execute.mockImplementation(async (_input, context) => {
      entered.resolve(context.signal!);
      await childRelease.promise;
      return { text: "child settled" };
    });
    f.session.handleAction.mockImplementation(async () => {
      child = f.callNestedHook();
      await parentRelease.promise;
      return { text: "parent settled" };
    });
    const parent = f.store.executePluginAction(
      f.tab.id,
      "enter_text",
      { text: "outer" },
      caller.signal,
    );
    const nestedSignal = await entered.promise;
    caller.abort(reason);
    parentRelease.resolve();
    await parent;
    f.domain.close();
    const drained = vi.fn();
    const draining = f.domain.drain().then(drained);
    try {
      expect(f.domain.snapshot().pending).toBe(1);
      await Promise.resolve();
      expect(drained).not.toHaveBeenCalled();
      expect(nestedSignal.reason).toBe(reason);
    } finally {
      childRelease.resolve();
      await child;
      await draining;
    }
    expect(f.domain.snapshot().pending).toBe(0);
    expect(drained).toHaveBeenCalledOnce();
  },
);

it.each(hookBindings)(
  "$api supports a standalone retained hook and waits for it during shutdown with bound=$bound",
  async ({ api, bound }) => {
    const f = await hookFixture(api, bound);
    await expect(f.callNestedHook()).resolves.toEqual({ text: "hook" });
    const entered = deferred<AbortSignal>();
    const release = deferred();
    f.execute.mockImplementation(async (_input, context) => {
      entered.resolve(context.signal!);
      await release.promise;
      return { text: "settled" };
    });
    const child = f.callNestedHook();
    const nestedSignal = await entered.promise;
    const disposed = vi.fn();
    const disposal = f.store.dispose().then(disposed);
    try {
      expect(nestedSignal.aborted).toBe(true);
      expect(nestedSignal.reason).toEqual(
        new Error("Session store is disposed."),
      );
      await Promise.resolve();
      expect(disposed).not.toHaveBeenCalled();
      if (bound) expect(f.domain.snapshot().pending).toBe(1);
    } finally {
      release.resolve();
      await child;
      await disposal;
    }
    expect(disposed).toHaveBeenCalledOnce();
    expect(f.execute).toHaveBeenCalledTimes(2);
  },
);

it.each(hookApis)(
  "%s refuses standalone and expired-parent calls after admission closes",
  async (api) => {
    const f = await hookFixture(api);
    const later = deferred();
    let delayed!: Promise<Record<string, unknown>>;
    f.session.handleAction.mockImplementation(async () => {
      delayed = later.promise.then(() => f.callNestedHook());
      return { text: "parent settled" };
    });
    await f.store.executePluginAction(f.tab.id, "enter_text", {
      text: "outer",
    });
    f.domain.close();
    await expect(f.callNestedHook()).rejects.toMatchObject({ statusCode: 503 });
    const refusal = expect(delayed).rejects.toMatchObject({ statusCode: 503 });
    later.resolve();
    await refusal;
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.domain.snapshot().pending).toBe(0);
  },
);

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
  const closeReported = deferred();
  f.reported.mockImplementation((_error, context: { operation: string }) => {
    if (context.operation === "close plugin tab") closeReported.resolve();
  });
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
  await closeReported.promise;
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

it("tracks an AppServer child after its parent returns until original cleanup finishes", async () => {
  const f = await fixture();
  const started = deferred(),
    release = deferred();
  let child!: Promise<void>;
  let originalSignal: AbortSignal | undefined;
  await f.domain.run(async () => {
    child = f.store.withAppServerContext(undefined, async (owner) => {
      originalSignal = owner.signal;
      expect(
        (f.store as never as { producerActions: Set<unknown> }).producerActions
          .size,
      ).toBeGreaterThan(0);
      started.resolve();
      await release.promise;
    });
  });
  await started.promise;
  f.domain.close();
  let disposed = false;
  const disposal = f.store.dispose().then(() => {
    disposed = true;
  });
  await Promise.resolve();
  expect(originalSignal?.aborted).toBe(true);
  expect(disposed).toBe(false);
  expect(f.domain.snapshot().pending).toBeGreaterThan(0);
  release.resolve();
  await child;
  await disposal;
  expect(f.domain.snapshot().pending).toBe(0);
});

it("rejects an AppServer child before effects for closed admission and original pre-abort", async () => {
  const f = await fixture();
  const effect = vi.fn(async () => {});
  const controller = new AbortController();
  const reason = new Error("original context cancellation");
  controller.abort(reason);
  await expect(
    f.store.withAppServerContext(controller.signal, effect),
  ).rejects.toBe(reason);
  expect(effect).not.toHaveBeenCalled();
  f.domain.close();
  await expect(
    f.store.withAppServerContext(undefined, effect),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(effect).not.toHaveBeenCalled();
});

it("does not settle a returned AppServer transport before its original cleanup", async () => {
  const f = await fixture(),
    release = deferred(),
    disposing = deferred();
  const { AppServerClient } = await import("./appServer/AppServerClient.js");
  let retained!: InstanceType<typeof AppServerClient>;
  const transport = {
    send: vi.fn(),
    onMessage: vi.fn(),
    close: vi.fn(),
    dispose: vi.fn(async () => {
      disposing.resolve();
      await release.promise;
    }),
  };
  let settled = false;
  const child = f.store
    .withAppServerContext(undefined, async (owner) => {
      retained = new AppServerClient(owner, () => transport);
      return retained;
    })
    .then((value) => {
      settled = true;
      return value;
    });
  await disposing.promise;
  f.domain.close();
  await expect(retained.request("thread/list")).rejects.toThrow();
  expect(transport.send).not.toHaveBeenCalled();
  let disposed = false;
  const disposal = f.store.dispose().then(() => {
    disposed = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(disposed).toBe(false);
  expect(f.domain.snapshot().pending).toBeGreaterThan(0);
  release.resolve();
  await child;
  await disposal;
  expect(transport.dispose).toHaveBeenCalledOnce();
  expect(f.domain.snapshot().pending).toBe(0);
});

it("preserves the original operation and cleanup failure without repeating cleanup", async () => {
  const f = await fixture();
  const { AppServerClient } = await import("./appServer/AppServerClient.js");
  const { PluginSessionLaunchCleanupError } =
    await import("@cloudx/plugin-api");
  const original = new Error("original operation failed"),
    cleanupError = new Error("original cleanup failed");
  const transport = {
    send: vi.fn(),
    onMessage: vi.fn(),
    close: vi.fn(),
    dispose: vi.fn(async () => {
      throw cleanupError;
    }),
  };
  const result = f.store.withAppServerContext(undefined, async (owner) => {
    const client = new AppServerClient(owner, () => transport);
    try {
      throw original;
    } finally {
      try {
        await client.dispose();
      } catch (error) {
        throw new PluginSessionLaunchCleanupError(
          original,
          error,
          "Original cleanup failed.",
        );
      }
    }
  });
  await expect(result).rejects.toMatchObject({
    launchError: original,
    cleanupError,
  });
  expect(transport.dispose).toHaveBeenCalledOnce();
});

it("B1 refuses a copied conversation grant before client factory effects", async () => {
  const f = await fixture();
  const accounts = new AgentAccountStore(f.root, {});
  const effect = vi.fn();
  await f.store.withAppServerContext(undefined, async (owner) => {
    expect(() => {
      owner.bindConversationContext(accounts, {} as never);
      effect();
    }).toThrow("original account grant");
  });
  expect(effect).not.toHaveBeenCalled();
});

it("B1 closes the original child signal with the exact account revocation reason", async () => {
  const f = await fixture();
  const reason = { revocation: "original-account" };
  await f.store.withAppServerContext(undefined, async (owner) => {
    const signal = owner.signal;
    owner.closeConversationContext(reason);
    expect(owner.signal).toBe(signal);
    expect(signal.reason).toBe(reason);
    expect(() => owner.assertActive()).toThrow();
  });
});

it("B1 preserves an undefined original work rejection when no cancellation occurred", async () => {
  const f = await fixture();
  let child!: import("./sessionStore.js").AppServerContext;
  const original = f.store.withAppServerContext(undefined, async (owner) => {
    child = owner;
    throw undefined;
  });
  await expect(original).rejects.toBeUndefined();
  expect(child.signal.aborted).toBe(false);
  await expect(child.joinConversationContext()).rejects.toBeUndefined();
});

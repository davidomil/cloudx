import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { descriptorFromPlugin, type PluginSession, type PluginTabControls, type WorkspacePlugin } from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { afterEach, expect, it, vi } from "vitest";
import { TabContextService } from "./context/TabContextService.js";
import { JsonStateFile } from "./jsonStateFile.js";
import { ownedContextFiles } from "./fixtures/OwnedContextFiles.js";
import { ApplicationRequests } from "./lifecycle/ApplicationRequests.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { SessionStore } from "./sessionStore.js";
import { SessionStateStore, type SavedSessions } from "./workspace/SessionStateStore.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function directory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-session-application-"));
  directories.push(root);
  return root;
}

function originalRequest() {
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const binding = {
    requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: randomUUID(),
    hostInstanceId: "host", operationId: "update", generation: 2,
    manifestDigest: `sha256:${web.manifestDigest}`, webGeneration: 2, webManifestDigest: `sha256:${web.manifestDigest}`,
    launchRef: { operationId: "update", role: "web", allocationId: "original-web" },
    method: "GET", target: "/api/work", kind: "http",
  };
  const state = {
    leases: { [`ingress:${binding.requestId}`]: { kind: "ingress", consumer: { ...binding, application: structuredClone(binding) } } },
    operations: { update: { ingressSelection: { ...binding, instanceId: binding.ingressInstanceId, web: { launchRef: binding.launchRef, generation: binding.webGeneration, manifestDigest: binding.webManifestDigest } } } },
  };
  const journal = { readExisting: (read: (state: unknown) => unknown) => read(structuredClone(state)) };
  const request = Object.assign(new EventEmitter(), {
    method: binding.method, url: binding.target,
    rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url")],
  }) as IncomingMessage;
  const requests = new ApplicationRequests(journal as never);
  requests.accept(request, web);
  return { requests, request };
}

function tab(root: string): WorkspaceTab {
  return {
    id: "actual-tab", pluginId: "synthetic", title: "Original session", cwd: root, status: "running",
    indicator: { color: "green", label: "OK", updatedAt: "2026-09-11T00:00:00Z" },
    createdAt: "2026-09-11T00:00:00Z", updatedAt: "2026-09-11T00:00:00Z",
  };
}

function saved(root: string): SavedSessions {
  return { version: 1, activeTabId: "actual-tab", sessions: [{ tab: tab(root), initialInput: { url: "http://localhost:3000" } }] };
}

it("joins the actual nonempty saved-session write after its caller returns", async () => {
  const root = await directory(), state = new SessionStateStore(root), f = originalRequest();
  const started = deferred(), release = deferred();
  const write = JsonStateFile.prototype.write;
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementation(async function (this: JsonStateFile, value) {
    started.resolve();
    await release.promise;
    return write.call(this, value);
  });
  let saving!: Promise<void>;
  f.requests.enter(f.request, () => { saving = state.save(saved(root)); });
  await started.promise;
  let joined = false;
  const completion = f.requests.finish(f.request).then(() => { joined = true; });
  try {
    await new Promise(done => setImmediate(done));
    expect(joined).toBe(false);
  } finally { release.resolve(); }
  await Promise.all([saving, completion]);
  expect(await state.read()).toEqual(saved(root));
});

it.each([undefined, false, 0])("keeps the original saved-write failure %s after a later successful write", async reason => {
  const root = await directory(), state = new SessionStateStore(root), f = originalRequest();
  const write = JsonStateFile.prototype.write;
  vi.spyOn(JsonStateFile.prototype, "write").mockRejectedValueOnce(reason).mockImplementation(write);
  let failed!: Promise<void>;
  f.requests.enter(f.request, () => { failed = state.save(saved(root)); });
  await expect(failed).rejects.toBe(reason);
  await state.save(saved(root));
  await state.flush();
  expect(await state.read()).toEqual(saved(root));
  await expect(f.requests.finish(f.request)).rejects.toBe(reason);
});

it("joins one delayed real context batch while repeated records keep the same promise", async () => {
  const root = await directory(), started = deferred(), release = deferred(), f = originalRequest();
  const files = ownedContextFiles(root);
  const service = new TabContextService(root, {
    ...files,
    appendTextFileNoFollow: async (...args) => {
      started.resolve();
      await release.promise;
      await files.appendTextFileNoFollow(...args);
    },
  });
  const target = tab(root);
  target.contextPath = await service.create(target);
  let recording!: Promise<void>;
  f.requests.enter(f.request, () => {
    recording = service.record(target, "terminal-output", "original output");
    for (let index = 0; index < 2048; index++)
      expect(service.record(target, "terminal-output", `output-${index}`)).toBe(recording);
  });
  const flush = service.flush();
  await started.promise;
  let joined = false;
  const completion = f.requests.finish(f.request).then(() => { joined = true; });
  try {
    await new Promise(done => setImmediate(done));
    expect(joined).toBe(false);
  } finally { release.resolve(); }
  await Promise.all([recording, flush, completion]);
  expect(await fs.readFile(target.contextPath!, "utf8")).toContain("output-2047");
});

it.each([undefined, false, 0])("retains the raw context-batch failure %s when flush observes its settled queue", async reason => {
  const root = await directory(), f = originalRequest();
  const service = new TabContextService(root, {
    ...ownedContextFiles(root),
    appendTextFileNoFollow: async () => { throw reason; },
  });
  const target = tab(root);
  target.contextPath = await service.create(target);
  let recording!: Promise<void>;
  f.requests.enter(f.request, () => { recording = service.record(target, "plugin-action", "original action"); });
  await expect(recording).rejects.toBe(reason);
  await service.flush();
  await expect(f.requests.finish(f.request)).rejects.toBe(reason);
});

it("refuses a saved write before its first file effect when producer capacity is exhausted", async () => {
  const root = await directory(), state = new SessionStateStore(root), f = originalRequest(), release = deferred();
  const write = vi.spyOn(JsonStateFile.prototype, "write");
  const pending: Promise<void>[] = [];
  let refused!: Promise<void>;
  f.requests.enter(f.request, () => {
    for (let index = 0; index < 1024; index++) pending.push(ApplicationRequests.track(() => release.promise));
    refused = state.save(saved(root));
  });
  try {
    await expect(refused).rejects.toThrow("budget");
    expect(write).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(root, "sessions.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { release.resolve(); }
  await Promise.all(pending);
  await expect(f.requests.finish(f.request)).rejects.toThrow("budget");
});

async function sessionsFixture() {
  const root = await directory();
  const originalCallbacks: Array<(data: string) => void> = [];
  const created: PluginSession[] = [];
  const controls: PluginTabControls[] = [];
  const plugin: WorkspacePlugin = {
    id: "synthetic", acronym: "SYN", displayName: "Synthetic", description: "No processes",
    panelKind: "terminal", creatable: true, requiresDirectory: true, actions: [],
    descriptor() { return descriptorFromPlugin(this); },
    createSession: vi.fn(input => {
      controls.push(input.controls);
      const session: PluginSession = {
        tab: input.tab,
        snapshot: () => ({ tabId: input.tab.id, pluginId: "synthetic", title: input.tab.title, cwd: input.cwd, status: "running" }),
        voiceContext: () => ({ kind: "synthetic", cwd: input.cwd, summary: "Original session" }),
        handleAction: () => ({}),
        write: vi.fn(), resize: vi.fn(), stop: vi.fn(),
        onData: listener => { originalCallbacks.push(listener); return () => {}; },
        attachTerminal: async () => ({ screen: { data: "screen", cols: 80, rows: 24 }, dispose: () => {} }),
      };
      created.push(session);
      return session;
    }),
  };
  const registry = new PluginRegistry();
  registry.register(plugin);
  const context = new TabContextService(root, ownedContextFiles(root));
  const reports = vi.fn();
  const sessions = new SessionStore(registry, new PathPolicy([root]), context, undefined, undefined, undefined, reports);
  return { root, plugin, context, sessions, created, controls, originalCallbacks, reports };
}

it("ignores a synchronous tab listener result while joining actual returned promises", async () => {
  const f = await sessionsFixture(), request = originalRequest(), updates: string[] = [];
  const target = await f.sessions.createTab({ pluginId: f.plugin.id, cwd: f.root });
  const unsubscribe = f.sessions.onTabsChange(() => updates.push(target.id));
  try {
    request.requests.enter(request.request, () => f.sessions.setActiveTab(target.id));
    await request.requests.finish(request.request);
    expect(updates).toEqual([target.id]);
    expect(f.reports).not.toHaveBeenCalled();
  } finally { unsubscribe(); await f.sessions.dispose(); }
});

it("uses actual allocation and attachment identities and refuses controls for a replaced session", async () => {
  const f = await sessionsFixture();
  try {
    const target = await f.sessions.createTab({ pluginId: f.plugin.id, cwd: f.root });
    const original = f.sessions.getSession(target.id);
    const attachment = await f.sessions.attachTerminal(target.id, original, () => {});
    const observed = f.sessions.observeTerminalAttachments();
    expect(attachment).toMatchObject({ sessionAllocationId: observed.sessions[0]!.sessionId, attachmentId: observed.attachments[0]!.attachmentId });
    attachment.dispose();
    f.sessions.writeInput(target.id, "first input", original);
    f.sessions.resizeTerminal(target.id, 100, 40, original);
    expect(original.write).toHaveBeenCalledExactlyOnceWith("first input");
    expect(original.resize).toHaveBeenCalledExactlyOnceWith(100, 40);
    await f.sessions.restartTab(target.id);
    expect(() => f.sessions.writeInput(target.id, "stale input", original)).toThrow("changed");
    expect(() => f.sessions.resizeTerminal(target.id, 120, 50, original)).toThrow("changed");
    expect(f.created[1]!.write).not.toHaveBeenCalled();
    expect(f.created[1]!.resize).not.toHaveBeenCalled();
    expect(f.sessions.applicationReceiver(original)).toBeUndefined();
  } finally { await f.sessions.dispose(); }
});

it("ignores the original output callback after a session is replaced at the same tab ID", async () => {
  const f = await sessionsFixture();
  try {
    const target = await f.sessions.createTab({ pluginId: f.plugin.id, cwd: f.root });
    const originalOutput = f.originalCallbacks[0]!;
    await f.sessions.restartTab(target.id);
    const recording = vi.spyOn(f.context, "record");
    originalOutput("must not reach the replacement context");
    expect(recording).not.toHaveBeenCalled();
    await expect(f.controls[0]!.setRestoreInput!({ stale: true })).rejects.toThrow("changed");
    expect(await fs.readFile(target.contextPath!, "utf8")).not.toContain("must not reach");
  } finally { await f.sessions.dispose(); }
});

it("cancels never-dispatched local slots after path validation fails", async () => {
  const f = await sessionsFixture();
  try {
    const missing = path.join(f.root, "missing");
    for (let index = 0; index < 513; index++)
      await expect(f.sessions.createTab({ pluginId: f.plugin.id, cwd: missing })).rejects.toThrow();
    expect(f.created).toHaveLength(0);
    await expect(f.sessions.createTab({ pluginId: f.plugin.id, cwd: f.root })).resolves.toMatchObject({ cwd: f.root });
    expect(f.created).toHaveLength(1);
  } finally { await f.sessions.dispose(); }
});

it.each([undefined, false, 0])("joins a real tab-change consumer and retains its raw failure %s", async reason => {
  const f = await sessionsFixture(), request = originalRequest(), release = deferred();
  const target = await f.sessions.createTab({ pluginId: f.plugin.id, cwd: f.root });
  const consumer = release.promise.then(() => { throw reason; });
  const unsubscribe = f.sessions.onTabsChange(() => consumer);
  request.requests.enter(request.request, () => f.sessions.setActiveTab(target.id));
  let joined = false;
  const completion = request.requests.finish(request.request).then(() => { joined = true; }, error => { joined = true; throw error; });
  void completion.catch(() => {});
  try {
    await new Promise(done => setImmediate(done));
    expect(joined).toBe(false);
  } finally { release.resolve(); unsubscribe(); }
  await expect(completion).rejects.toBe(reason);
  await f.sessions.dispose();
});

it("refuses allocation 513 before creating its directory and retains closed uncertain allocations", async () => {
  const f = await sessionsFixture();
  try {
    const targets: WorkspaceTab[] = [];
    for (let index = 0; index < 512; index++) targets.push(await f.sessions.createTab({ pluginId: f.plugin.id, cwd: f.root }));
    const refusedDirectory = path.join(f.root, "must-not-exist");
    await expect(f.sessions.createTab({ pluginId: f.plugin.id, cwd: refusedDirectory, createDirectory: true })).rejects.toThrow("allocation");
    await expect(fs.stat(refusedDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await f.sessions.closeTab(targets[0]!.id);
    await expect(f.sessions.createTab({ pluginId: f.plugin.id, cwd: refusedDirectory, createDirectory: true })).rejects.toThrow("allocation");
    expect(f.created).toHaveLength(512);
    await expect(fs.stat(refusedDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await f.sessions.dispose(); }
});

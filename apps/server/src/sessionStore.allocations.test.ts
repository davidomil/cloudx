import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { descriptorFromPlugin, type CreatePluginSessionInput, type PluginSession, type PluginTabControls, type WorkspacePlugin } from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { TabContextService } from "./context/TabContextService.js";
import { ApplicationRequests } from "./lifecycle/ApplicationRequests.js";
import { LifecycleDomainAdmission } from "./lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { SessionStore } from "./sessionStore.js";
import { SessionStateStore } from "./workspace/SessionStateStore.js";

function deferred<Value = void>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>(done => { resolve = done; });
  return { promise, resolve };
}

class OrdinarySession implements PluginSession {
  readonly terminate = vi.fn(async () => {});
  readonly stop = vi.fn();
  readonly listenerDispose = vi.fn();
  readonly attachmentDispose = vi.fn();
  readonly output: Array<(data: string) => void> = [];
  readonly controls: PluginTabControls;

  constructor(readonly tab: WorkspaceTab, input: CreatePluginSessionInput) { this.controls = input.controls; }
  snapshot() { return { tabId: this.tab.id, pluginId: this.tab.pluginId, title: this.tab.title, cwd: this.tab.cwd, status: "running" as const }; }
  voiceContext() { return { kind: "ordinary", cwd: this.tab.cwd, summary: "Process-free allocation." }; }
  handleAction() { return {}; }
  onData(listener: (data: string) => void) { this.output.push(listener); return this.listenerDispose; }
  async attachTerminal(listener: (data: string) => void) {
    this.output.push(listener);
    return { screen: { data: "", cols: 80, rows: 24 }, dispose: this.attachmentDispose };
  }
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "session-allocations-"));
  onTestFinished(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });
  const created: OrdinarySession[] = [];
  const plugin: WorkspacePlugin = {
    id: "ordinary", acronym: "ORD", displayName: "Ordinary", description: "Process-free allocations.",
    panelKind: "terminal", creatable: true, requiresDirectory: true, actions: [],
    descriptor() { return descriptorFromPlugin(this); },
    createSession: vi.fn(input => { const session = new OrdinarySession(input.tab, input); created.push(session); return session; }),
  };
  const plugins = new PluginRegistry(); plugins.register(plugin);
  const context = new TabContextService(root);
  vi.spyOn(context, "create").mockResolvedValue(undefined);
  const saved = new SessionStateStore(root);
  vi.spyOn(saved, "save").mockResolvedValue();
  vi.spyOn(saved, "flush").mockResolvedValue();
  const reports = vi.fn();
  const store = new SessionStore(plugins, new PathPolicy([root]), context, undefined, undefined, undefined, reports, saved);
  const create = () => store.createTab({ pluginId: plugin.id, cwd: root });
  const allocations = store["sessionAllocations"];
  return { root, plugin, context, saved, reports, store, create, created, allocations };
}

function bindDomains(store: SessionStore) {
  const ownerInstanceId = randomUUID(), generation = "original";
  store.setLifecycleAdmission(new LifecycleDomainAdmission({ domainId: "sessions", ownerInstanceId, generation }),
    new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId, generation }));
}

function bindApplication(store: SessionStore) {
  bindDomains(store);
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: randomUUID(), hostInstanceId: "host", operationId: "update",
    generation: 2, manifestDigest: `sha256:${web.manifestDigest}`, webGeneration: 2, webManifestDigest: `sha256:${web.manifestDigest}`,
    launchRef: { operationId: "update", role: "web", allocationId: "original-web" }, method: "POST", target: "/api/tabs", kind: "http" };
  const state = { leases: { [`ingress:${binding.requestId}`]: { kind: "ingress", components: [`sha256:${"c".repeat(64)}`], consumer: { ...binding, application: binding } } },
    operations: { update: { ingressSelection: { ...binding, instanceId: binding.ingressInstanceId,
      web: { generation: binding.webGeneration, manifestDigest: binding.webManifestDigest, launchRef: binding.launchRef } } } } };
  const journal = {
    readExisting: (read: (value: typeof state) => unknown) => read(structuredClone(state)),
    withTransaction: async (reduce: (value: typeof state) => void) => { reduce(state); },
  };
  const requests = new ApplicationRequests(journal as never);
  store.setApplicationRequests(requests);
  const request = Object.assign(new EventEmitter(), { method: binding.method, url: binding.target,
    rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url")] }) as IncomingMessage;
  requests.accept(request, web);
  async function run<Value>(operation: () => Promise<Value>) {
    let pending!: Promise<Value>;
    requests.enter(request, () => { pending = operation(); });
    return pending;
  }
  return { state, requests, request, run };
}

it("returns capacity after more than 512 successful ordinary create/close cycles", async () => {
  const context = await fixture();
  for (let cycle = 0; cycle < 520; cycle++) {
    const tab = await context.create();
    await context.store.closeTab(tab.id);
  }
  expect(context.store.listTabs()).toEqual([]);
  expect(context.allocations.size).toBe(0);
  expect(context.created.every(session => session.terminate.mock.calls.length === 1)).toBe(true);
});

it("returns capacity after more than 512 successful ordinary restarts at one tab", async () => {
  const context = await fixture(), tab = await context.create();
  for (let cycle = 0; cycle < 520; cycle++) await context.store.restartTab(tab.id);
  expect(context.allocations.size).toBe(1);
  expect(context.store.getSession(tab.id)).toBe(context.created.at(-1));
  await context.store.closeTab(tab.id);
  expect(context.allocations.size).toBe(0);
});

it.each(["close", "restart"] as const)("waits for joined termination before retiring an ordinary %s", async operation => {
  const context = await fixture(), tab = await context.create(), release = deferred();
  const original = [...context.allocations.values()][0]!;
  context.created[0]!.terminate.mockImplementation(() => release.promise);
  const pending = operation === "close" ? context.store.closeTab(tab.id) : context.store.restartTab(tab.id);
  await vi.waitFor(() => expect(context.created[0]!.terminate).toHaveBeenCalledOnce());
  expect(context.allocations.get(original.allocationId)).toBe(original);
  release.resolve(); await pending;
  expect(context.allocations.has(original.allocationId)).toBe(false);
});

it.each(["close", "restart"] as const)("retains failed original termination during %s", async operation => {
  const context = await fixture(), tab = await context.create(), failure = new Error("termination unknown");
  const original = [...context.allocations.values()][0]!;
  context.created[0]!.terminate.mockRejectedValueOnce(failure);
  await expect(operation === "close" ? context.store.closeTab(tab.id) : context.store.restartTab(tab.id)).rejects.toBe(failure);
  if (operation === "close") await context.store.closeTab(tab.id);
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it.each(["close", "restart"] as const)("retains a failed original listener disposer during %s", async operation => {
  const context = await fixture(), tab = await context.create(), failure = new Error("listener still retained");
  const original = [...context.allocations.values()][0]!;
  context.created[0]!.listenerDispose.mockImplementationOnce(() => { throw failure; });
  await expect(operation === "close" ? context.store.closeTab(tab.id) : context.store.restartTab(tab.id)).rejects.toBe(failure);
  await context.store.closeTab(tab.id);
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it.each(["close", "restart"] as const)("waits for every original terminal subscription after %s", async operation => {
  const context = await fixture(), tab = await context.create(), session = context.created[0]!;
  const first = await context.store.attachTerminal(tab.id, session, () => {});
  const last = context.store.subscribeTerminalOutput(tab.id, session, () => {})!;
  await (operation === "close" ? context.store.closeTab(tab.id) : context.store.restartTab(tab.id));
  expect(context.allocations.has(first.sessionAllocationId)).toBe(true);
  first.dispose(); first.dispose();
  expect(context.allocations.has(first.sessionAllocationId)).toBe(true);
  last(); last();
  expect(context.allocations.has(first.sessionAllocationId)).toBe(false);
  expect(session.attachmentDispose).toHaveBeenCalledOnce();
});

it("retains failed terminal disposal after successful local close", async () => {
  const context = await fixture(), tab = await context.create(), session = context.created[0]!, failure = new Error("attachment still retained");
  const attachment = await context.store.attachTerminal(tab.id, session, () => {});
  await context.store.closeTab(tab.id);
  session.attachmentDispose.mockImplementation(() => { throw failure; });
  expect(() => attachment.dispose()).toThrow(failure);
  expect(() => attachment.dispose()).toThrow(failure);
  expect(context.allocations.has(attachment.sessionAllocationId)).toBe(true);
});

it.each([false, true])("joins a late preparing terminal attachment; cleanup failure=%s", async fails => {
  const context = await fixture(), tab = await context.create(), session = context.created[0]!;
  const attachment = deferred<Awaited<ReturnType<OrdinarySession["attachTerminal"]>>>();
  vi.spyOn(session, "attachTerminal").mockReturnValue(attachment.promise);
  const original = [...context.allocations.values()][0]!;
  const pending = context.store.attachTerminal(tab.id, session, () => {});
  const rejected = expect(pending).rejects.toThrow(fails ? "cleanup failed" : "original session");
  await vi.waitFor(() => expect(session.attachTerminal).toHaveBeenCalledOnce());
  await context.store.closeTab(tab.id);
  expect(context.allocations.has(original.allocationId)).toBe(true);
  if (fails) session.attachmentDispose.mockImplementation(() => { throw new Error("late cleanup failed"); });
  attachment.resolve({ screen: { data: "", cols: 80, rows: 24 }, dispose: session.attachmentDispose });
  await rejected;
  expect(context.allocations.has(original.allocationId)).toBe(fails);
});

it.each(["flush", "save", "removal", "listener", "async listener"] as const)("does not turn failed %s cleanup into local completion", async cleanup => {
  const context = await fixture(), tab = await context.create(), failure = new Error(`${cleanup} failed`);
  const original = [...context.allocations.values()][0]!;
  if (cleanup === "flush") vi.mocked(context.saved.flush).mockRejectedValue(failure);
  if (cleanup === "save") vi.mocked(context.saved.save).mockRejectedValue(failure);
  if (cleanup === "removal") context.store.onTabRemoved(async () => { throw failure; });
  if (cleanup === "listener") context.store.onTabsChange(() => { throw failure; });
  if (cleanup === "async listener") context.store.onTabsChange(async () => { throw failure; });
  const closing = context.store.closeTab(tab.id);
  if (cleanup === "flush" || cleanup === "removal") await expect(closing).rejects.toBe(failure);
  else await closing;
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it.each(["save", "listener"] as const)("retains a closed allocation until deferred %s cleanup joins", async cleanup => {
  const context = await fixture(), tab = await context.create(), release = deferred();
  const original = [...context.allocations.values()][0]!;
  if (cleanup === "save") vi.mocked(context.saved.save).mockReturnValue(release.promise);
  else context.store.onTabsChange(() => release.promise);
  await context.store.closeTab(tab.id);
  expect(context.allocations.has(original.allocationId)).toBe(true);
  release.resolve(); await release.promise;
  expect(context.allocations.has(original.allocationId)).toBe(false);
});

it.each(["save", "listener"] as const)("retains closed metadata until original creation %s work joins", async cleanup => {
  const context = await fixture(), release = deferred();
  if (cleanup === "save") vi.mocked(context.saved.save).mockReturnValueOnce(release.promise);
  else context.store.onTabsChange(vi.fn().mockReturnValueOnce(release.promise));
  const tab = await context.create(), original = [...context.allocations.values()][0]!;
  await context.store.closeTab(tab.id);
  expect(context.allocations.has(original.allocationId)).toBe(true);
  release.resolve(); await release.promise;
  expect(context.allocations.has(original.allocationId)).toBe(false);
});

it.each(["save", "listener"] as const)("retains the allocation when original creation %s work fails after close starts", async cleanup => {
  const context = await fixture(), release = deferred();
  const failing = release.promise.then(() => { throw undefined; });
  if (cleanup === "save") vi.mocked(context.saved.save).mockReturnValueOnce(failing);
  else context.store.onTabsChange(vi.fn().mockReturnValueOnce(failing));
  const tab = await context.create(), original = [...context.allocations.values()][0]!;
  await context.store.closeTab(tab.id);
  expect(context.allocations.has(original.allocationId)).toBe(true);
  release.resolve();
  await expect(failing).rejects.toBeUndefined();
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it.each([false, true])("close without stop retains unknown ownership unless already exited=%s", async exited => {
  const context = await fixture(), tab = await context.create(), session: PluginSession = context.created[0]!;
  delete session.terminate;
  session.hasExited = () => exited;
  await context.store.closeTab(tab.id, { stopSession: false });
  expect(session.stop).not.toHaveBeenCalled();
  expect(context.allocations.size).toBe(exited ? 0 : 1);
});

it("retains a stop-only allocation without exit proof", async () => {
  const context = await fixture(), tab = await context.create(), session: PluginSession = context.created[0]!;
  delete session.terminate;
  await context.store.closeTab(tab.id);
  expect(session.stop).toHaveBeenCalledOnce();
  expect(context.allocations.size).toBe(1);
});

it("does not mistake a newly installed terminate method for joined termination", async () => {
  const context = await fixture(), tab = await context.create(), session: PluginSession = context.created[0]!;
  delete session.terminate;
  const terminate = vi.fn(async () => {});
  vi.mocked(session.stop!).mockImplementation(() => { session.terminate = terminate; });
  await context.store.closeTab(tab.id);
  expect(terminate).not.toHaveBeenCalled();
  expect(context.allocations.size).toBe(1);
});

it("joins terminate even when close was requested without stop", async () => {
  const context = await fixture(), tab = await context.create();
  await context.store.closeTab(tab.id, { stopSession: false });
  expect(context.created[0]!.terminate).toHaveBeenCalledOnce();
  expect(context.allocations.size).toBe(0);
});

it("retains a stop-only predecessor across restart without exit proof", async () => {
  const context = await fixture(), tab = await context.create(), session: PluginSession = context.created[0]!;
  const original = [...context.allocations.values()][0]!;
  delete session.terminate;
  await context.store.restartTab(tab.id);
  await context.store.closeTab(tab.id);
  expect(context.allocations.size).toBe(1);
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it.each(["flush", "save", "listener", "context"] as const)("retains the predecessor when restart %s cleanup fails", async cleanup => {
  const context = await fixture(), tab = await context.create(), failure = new Error(`${cleanup} failed`);
  const original = [...context.allocations.values()][0]!;
  if (cleanup === "flush") vi.mocked(context.saved.flush).mockRejectedValue(failure);
  if (cleanup === "save") vi.mocked(context.saved.save).mockRejectedValue(failure);
  if (cleanup === "listener") context.store.onTabsChange(async () => { throw failure; });
  if (cleanup === "context") vi.spyOn(context.context, "flush").mockRejectedValue(failure);
  const restarting = context.store.restartTab(tab.id);
  if (cleanup === "flush" || cleanup === "context") await expect(restarting).rejects.toBe(failure);
  else await restarting;
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it.each(["save", "listener", "context"] as const)("joins deferred restart %s cleanup before retiring the predecessor", async cleanup => {
  const context = await fixture(), tab = await context.create(), release = deferred();
  const original = [...context.allocations.values()][0]!;
  if (cleanup === "save") vi.mocked(context.saved.save).mockReturnValue(release.promise);
  if (cleanup === "listener") context.store.onTabsChange(() => release.promise);
  if (cleanup === "context") vi.spyOn(context.context, "flush").mockReturnValue(release.promise);
  const restarting = context.store.restartTab(tab.id);
  await vi.waitFor(() => expect(context.created).toHaveLength(2));
  expect(context.allocations.has(original.allocationId)).toBe(true);
  release.resolve(); await restarting; await release.promise;
  expect(context.allocations.has(original.allocationId)).toBe(false);
});

it("keeps one retained predecessor across more than 512 joined restart cycles", async () => {
  const context = await fixture(), tab = await context.create(), session = context.created[0]!;
  const attachment = await context.store.attachTerminal(tab.id, session, () => {});
  for (let cycle = 0; cycle < 520; cycle++) await context.store.restartTab(tab.id);
  expect(context.allocations.size).toBe(2);
  attachment.dispose();
  expect(context.allocations.has(attachment.sessionAllocationId)).toBe(false);
  expect(context.allocations.size).toBe(1);
  await context.store.closeTab(tab.id);
});

it.each(["attach", "subscribe"] as const)("retains an unknown original %s setup outcome after close", async setup => {
  const context = await fixture(), tab = await context.create(), session = context.created[0]!;
  if (setup === "attach") {
    vi.spyOn(session, "attachTerminal").mockRejectedValueOnce(undefined);
    await expect(context.store.attachTerminal(tab.id, session, () => {})).rejects.toBeUndefined();
  } else {
    vi.spyOn(session, "onData").mockImplementationOnce(() => { throw undefined; });
    expect(() => context.store.subscribeTerminalOutput(tab.id, session, () => {})).toThrow();
  }
  await context.store.closeTab(tab.id);
  expect(context.allocations.size).toBe(1);
});

it("keeps original lifecycle allocations after ordinary local close", async () => {
  const context = await fixture(); bindDomains(context.store);
  const tab = await context.create(), original = [...context.allocations.values()][0]!;
  await context.store.closeTab(tab.id);
  expect(context.allocations.get(original.allocationId)).toBe(original);
  expect(original.domains).toHaveLength(2);
});

it("keeps application-bound allocations even when no request supplied a lease", async () => {
  const context = await fixture(), app = bindApplication(context.store);
  const tab = await context.create(), original = [...context.allocations.values()][0]!;
  expect(original.lease).toBeUndefined();
  await context.store.closeTab(tab.id);
  expect(context.allocations.get(original.allocationId)).toBe(original);
  await app.requests.finish(app.request);
});

it("keeps the actual application receiving lease and allocation after local close", async () => {
  const context = await fixture(), app = bindApplication(context.store);
  const tab = await app.run(context.create), original = [...context.allocations.values()][0]!;
  expect(original.lease).toBeDefined();
  const leases = structuredClone(app.state.leases);
  await app.run(() => context.store.closeTab(tab.id));
  await app.requests.finish(app.request);
  expect(context.allocations.get(original.allocationId)).toBe(original);
  expect(app.state.leases).toEqual(leases);
});

it("retains an original allocation when creation fails after its session binds", async () => {
  const context = await fixture();
  vi.mocked(context.plugin.createSession).mockImplementationOnce(input => {
    const session = new OrdinarySession(input.tab, input);
    session.snapshot = () => { throw new Error("partial preparation"); };
    context.created.push(session);
    return session;
  });
  await expect(context.create()).rejects.toThrow("partial preparation");
  expect(context.allocations.size).toBe(1);
});

it("retains dispatched creation failures without an original session", async () => {
  const context = await fixture(), failure = new Error("factory outcome unknown");
  vi.mocked(context.plugin.createSession).mockRejectedValueOnce(failure);
  await expect(context.create()).rejects.toBe(failure);
  expect(context.allocations.size).toBe(1);
  const original = [...context.allocations.values()][0]!;
  expect(original.dispatched).toBe(true);
  expect(original.session).toBeUndefined();
});

it("retains a never-published prepared session after local close", async () => {
  const context = await fixture();
  const tab = await context.store.prepareTab({ pluginId: context.plugin.id, cwd: context.root });
  await context.store.closeTab(tab.id);
  expect(context.created[0]!.terminate).toHaveBeenCalledOnce();
  expect(context.allocations.size).toBe(1);
});

it.each([false, true])("restored allocation retirement requires completed listener binding; partial=%s", async partial => {
  const context = await fixture(), tab = await context.create();
  await context.store.closeTab(tab.id);
  vi.spyOn(context.saved, "read").mockResolvedValue({ version: 1, sessions: [{ tab }] });
  context.plugin.restoreSession = input => {
    const session = new OrdinarySession(input.tab, input);
    if (partial) session.snapshot = () => { throw new Error("restore binding incomplete"); };
    return session;
  };
  await context.store.restore();
  const restored = [...context.allocations.values()][0]!;
  await context.store.closeTab(tab.id);
  expect(context.allocations.has(restored.allocationId)).toBe(partial);
});

it("cannot reuse a retired session through late callbacks, controls, or a new factory", async () => {
  const context = await fixture(), tab = await context.create(), session = context.created[0]!;
  const original = [...context.allocations.values()][0]!;
  await context.store.restartTab(tab.id);
  expect(context.allocations.has(original.allocationId)).toBe(false);
  const recording = vi.spyOn(context.context, "record");
  session.output[0]!("late output");
  expect(recording).not.toHaveBeenCalled();
  await expect(session.controls.setRestoreInput!({ stale: true })).rejects.toThrow("changed");
  expect(context.allocations.has(original.allocationId)).toBe(false);
  vi.mocked(context.plugin.createSession).mockReturnValueOnce(session);
  await expect(context.create()).rejects.toThrow("already-owned");
});

it("does not deadlock an original tab listener that closes its created tab", async () => {
  const context = await fixture();
  let closing: Promise<void> | undefined;
  context.store.onTabsChange(update => {
    if (update.tabs.length && !closing) closing = context.store.closeTab(update.tabs[0]!.id);
    return closing;
  });
  await context.create();
  await closing;
  expect(context.store.listTabs()).toEqual([]);
  expect(context.allocations.size).toBe(0);
}, 1000);

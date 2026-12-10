import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { TabContextService } from "./context/TabContextService.js";
import { ApplicationRequests } from "./lifecycle/ApplicationRequests.js";
import { LifecycleDomainAdmission } from "./lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { LocalWebPlugin } from "./plugins/LocalWebPlugin.js";
import { StandardTerminalPlugin } from "./plugins/StandardTerminalPlugin.js";
import { SessionStore } from "./sessionStore.js";
import type { TerminalProcess } from "./terminal/TerminalProcess.js";
import { SessionStateStore } from "./workspace/SessionStateStore.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

class FixtureTerminal implements TerminalProcess {
  readonly onData = vi.fn(() => () => {});
  readonly onExit = vi.fn(() => () => {});
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly kill = vi.fn();
  readonly detach = vi.fn();
  readonly terminate = vi.fn(async () => {});
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-web-lifetime-"));
  const plugin = new LocalWebPlugin(), terminal = new FixtureTerminal();
  const plugins = new PluginRegistry();
  plugins.register(plugin);
  plugins.register(new StandardTerminalPlugin({ spawn: async () => terminal }));
  const context = new TabContextService(root);
  vi.spyOn(context, "create").mockResolvedValue(undefined);
  const saved = new SessionStateStore(root);
  vi.spyOn(saved, "save").mockResolvedValue();
  vi.spyOn(saved, "flush").mockResolvedValue();
  const store = new SessionStore(plugins, new PathPolicy([root]), context, undefined, undefined, undefined, vi.fn(), saved);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await store.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const create = (pluginId = plugin.id) => store.createTab({ pluginId, cwd: root });
  return { plugin, terminal, context, saved, store, create, allocations: store["sessionAllocations"] };
}

function bindDomains(store: SessionStore) {
  const ownerInstanceId = randomUUID(), generation = "original";
  store.setLifecycleAdmission(new LifecycleDomainAdmission({ domainId: "sessions", ownerInstanceId, generation }),
    new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId, generation }));
}

it("creates a new actual Local Web session after 512 create/close cycles with zero tabs", async () => {
  const context = await fixture();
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

it.each(["save", "listener", "context"] as const)("retains a closed Local Web allocation until pending %s cleanup joins", async cleanup => {
  const context = await fixture(), tab = await context.create(), release = deferred();
  const original = [...context.allocations.values()][0]!;
  if (cleanup === "save") vi.mocked(context.saved.save).mockReturnValue(release.promise);
  if (cleanup === "listener") context.store.onTabsChange(() => release.promise);
  if (cleanup === "context") vi.spyOn(context.context, "flush").mockReturnValue(release.promise);
  const closing = context.store.closeTab(tab.id);
  await vi.waitFor(() => expect(context.store.listTabs()).toEqual([]));
  expect(context.allocations.get(original.allocationId)).toBe(original);
  release.resolve();
  await closing;
  await vi.waitFor(() => expect(context.allocations.size).toBe(0));
});

it.each(["save", "flush", "listener", "context", "removal"] as const)("retains a closed Local Web allocation after failed %s cleanup", async cleanup => {
  const context = await fixture(), tab = await context.create(), failure = new Error(`${cleanup} unresolved`);
  const original = [...context.allocations.values()][0]!;
  if (cleanup === "save") vi.mocked(context.saved.save).mockRejectedValue(failure);
  if (cleanup === "flush") vi.mocked(context.saved.flush).mockRejectedValue(failure);
  if (cleanup === "listener") context.store.onTabsChange(() => Promise.reject(failure));
  if (cleanup === "context") vi.spyOn(context.context, "flush").mockRejectedValue(failure);
  if (cleanup === "removal") context.store.onTabRemoved(() => Promise.reject(failure));
  const closing = context.store.closeTab(tab.id);
  if (cleanup === "flush" || cleanup === "context" || cleanup === "removal") await expect(closing).rejects.toBe(failure);
  else await closing;
  expect(context.store.listTabs()).toEqual([]);
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it("retains Local Web lifecycle custody after local closure", async () => {
  const context = await fixture();
  bindDomains(context.store);
  const tab = await context.create(), original = [...context.allocations.values()][0]!;
  await context.store.closeTab(tab.id);
  expect(context.store.listTabs()).toEqual([]);
  expect(context.allocations.get(original.allocationId)).toBe(original);
  expect(original.domains).toHaveLength(2);
});

it("retains the actual Local Web application receiving lease after local closure", async () => {
  const context = await fixture();
  bindDomains(context.store);
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: randomUUID(), hostInstanceId: "host", operationId: "update",
    generation: 2, manifestDigest: `sha256:${web.manifestDigest}`, webGeneration: 2, webManifestDigest: `sha256:${web.manifestDigest}`,
    launchRef: { operationId: "update", role: "web", allocationId: "original-web" }, method: "POST", target: "/api/tabs", kind: "http" };
  const state = { leases: { [`ingress:${binding.requestId}`]: { kind: "ingress", components: [`sha256:${"c".repeat(64)}`], consumer: { ...binding, application: binding } } },
    operations: { update: { ingressSelection: { ...binding, instanceId: binding.ingressInstanceId,
      web: { generation: binding.webGeneration, manifestDigest: binding.webManifestDigest, launchRef: binding.launchRef } } } } };
  const requests = new ApplicationRequests({
    readExisting: (read: (value: typeof state) => unknown) => read(structuredClone(state)),
    withTransaction: async (reduce: (value: typeof state) => void) => { reduce(state); },
  } as never);
  context.store.setApplicationRequests(requests);
  const request = Object.assign(new EventEmitter(), { method: binding.method, url: binding.target,
    rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url")] }) as IncomingMessage;
  requests.accept(request, web);
  let creating!: ReturnType<typeof context.create>;
  requests.enter(request, () => { creating = context.create(); });
  const tab = await creating, original = [...context.allocations.values()][0]!;
  expect(original.lease).toBeDefined();
  expect(original.receiver?.session).toBe(context.store.getSession(tab.id));
  const leases = structuredClone(state.leases);
  let closing!: Promise<void>;
  requests.enter(request, () => { closing = context.store.closeTab(tab.id); });
  await closing;
  await requests.finish(request);
  expect(context.store.listTabs()).toEqual([]);
  expect(context.allocations.get(original.allocationId)).toBe(original);
  expect(state.leases).toEqual(leases);
});

it("does not infer a stateless disposition for an unknown session without a lifecycle contract", async () => {
  const context = await fixture();
  const createSession = context.plugin.createSession.bind(context.plugin);
  vi.spyOn(context.plugin, "createSession").mockImplementation(input => {
    const session = createSession(input);
    return { tab: session.tab, snapshot: () => session.snapshot(), voiceContext: () => session.voiceContext(),
      handleAction: (action, input) => session.handleAction(action, input) };
  });
  const tab = await context.create(), original = [...context.allocations.values()][0]!;
  await context.store.closeTab(tab.id);
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it("joins actual Standard Terminal termination before releasing its ordinary allocation", async () => {
  const context = await fixture(), tab = await context.create("standard-terminal"), release = deferred();
  const session = context.store.getSession(tab.id), original = [...context.allocations.values()][0]!;
  context.terminal.terminate.mockReturnValue(release.promise);
  const closing = context.store.closeTab(tab.id);
  await vi.waitFor(() => expect(context.terminal.terminate).toHaveBeenCalledOnce());
  expect(session.hasExited?.()).toBe(false);
  expect(context.store.getSession(tab.id)).toBe(session);
  expect(context.allocations.get(original.allocationId)).toBe(original);
  release.resolve();
  await closing;
  expect(session.hasExited?.()).toBe(true);
  expect(context.allocations.size).toBe(0);
});

it("retains a throwing actual Standard Terminal termination even after a later successful close", async () => {
  const context = await fixture(), tab = await context.create("standard-terminal"), failure = new Error("terminal descendants unresolved");
  const session = context.store.getSession(tab.id), original = [...context.allocations.values()][0]!;
  context.terminal.terminate.mockRejectedValueOnce(failure);
  await expect(context.store.closeTab(tab.id)).rejects.toBe(failure);
  expect(session.hasExited?.()).toBe(false);
  expect(context.store.getSession(tab.id)).toBe(session);
  expect(context.allocations.get(original.allocationId)).toBe(original);
  await context.store.closeTab(tab.id);
  expect(context.allocations.get(original.allocationId)).toBe(original);
});

it("retains an actual Standard Terminal output receiver after joined termination until disposal", async () => {
  const context = await fixture(), tab = await context.create("standard-terminal");
  const session = context.store.getSession(tab.id);
  const attachment = await context.store.attachTerminal(tab.id, session, () => {});
  await context.store.closeTab(tab.id);
  expect(session.hasExited?.()).toBe(true);
  expect(context.allocations.has(attachment.sessionAllocationId)).toBe(true);
  attachment.dispose();
  expect(context.allocations.size).toBe(0);
});

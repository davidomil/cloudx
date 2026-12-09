import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { descriptorFromPlugin, type PluginSession, type WorkspacePlugin } from "@cloudx/plugin-api";
import { ApplicationDependencies } from "../../../../scripts/release/application-dependencies.mjs";
import { OriginalApplicationDependencyClient } from "../../../../scripts/release/application-dependency-channel.mjs";
import { ReleaseJournal, type DependencyLease, type ReleaseOperation } from "../../../../scripts/release/journal.mjs";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { ApplicationWebSocket } from "./ApplicationWebSocket.js";
import { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";
import { SessionStore } from "../sessionStore.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { PathPolicy } from "../pathPolicy.js";
import { TabContextService } from "../context/TabContextService.js";
import { ownedContextFiles } from "../fixtures/OwnedContextFiles.js";

const cleanup: Array<() => Promise<void>> = [];
const digest = (value: string) => `sha256:${value.repeat(64)}`;
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "application-dependency-owner-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const journal = new ReleaseJournal(root), ingressInstanceId = randomUUID();
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const launchRef = { operationId: "update", role: "web" as const, allocationId: "original-web" };
  const selection = { hostInstanceId: "host", instanceId: ingressInstanceId, operationId: "update", generation: 2,
    manifestDigest: digest("b"), web: { generation: 2, manifestDigest: digest("b"), launchRef } };
  await journal.withTransaction(state => {
    state.operations.update = { id: "update", stage: "active", manifestDigest: selection.manifestDigest,
      manifest: { components: [{ digest: selection.manifestDigest }] }, ingressSelection: selection } as unknown as ReleaseOperation;
  });
  const requests = new ApplicationRequests(journal);
  const plugins = new PluginRegistry();
  const sessions = new SessionStore(plugins, new PathPolicy([root]), new TabContextService(root, ownedContextFiles(root)));
  const ownerInstanceId = randomUUID();
  sessions.setLifecycleAdmission(new LifecycleDomainAdmission({ domainId: "sessions", ownerInstanceId, generation: "1" }),
    new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId, generation: "1" }));
  sessions.setApplicationRequests(requests);
  cleanup.push(() => sessions.dispose());
  async function original(kind: "http" | "websocket" = "http", components = [digest("c"), digest("d")], invocation?: { method: string; target: string }) {
    const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId, hostInstanceId: "host", operationId: "update",
      generation: 2, manifestDigest: digest("b"), webGeneration: 2, webManifestDigest: digest("b"), launchRef,
      method: invocation?.method ?? (kind === "websocket" ? "GET" : "POST"), target: invocation?.target ?? (kind === "websocket" ? "/ws/workspace" : "/api/tabs"), kind };
    await journal.withTransaction(state => {
      state.leases[`ingress:${binding.requestId}`] = { kind: "ingress", components, consumer: { ...binding, application: binding } } as unknown as DependencyLease;
    });
    const request = Object.assign(new EventEmitter(), { method: binding.method, url: binding.target,
      rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url"), ...(kind === "websocket" ? ["Upgrade", "websocket"] : [])] }) as IncomingMessage;
    requests.accept(request, web);
    return { binding, request, components };
  }
  function enter<T>(source: Awaited<ReturnType<typeof original>>, operation: () => Promise<T>): Promise<T> {
    let work!: Promise<T>; requests.enter(source.request, () => { work = operation(); }); return work;
  }
  return { journal, requests, sessions, plugins, original, enter, root };
}

it("defaults to the concrete closed engine and sends the complete current roots and actual session owner snapshot", async () => {
  const original = await fixture(), source = await original.original(), allocationId = randomUUID();
  await original.journal.withTransaction(state => { state.leases[`ingress:${source.binding.requestId}`]!.components.push(digest("e")); });
  const result = await original.enter(source, () => original.requests.reserveSession(original.sessions, "original_tab", allocationId));
  expect(result).toEqual({ leaseId: `application-session:${allocationId}`, components: [digest("c"), digest("d"), digest("e")] });
  const consumer = original.journal.readExisting(state => state.leases[result!.leaseId]!.consumer);
  expect(consumer).toEqual({ kind: "session", allocationId, tabId: "original_tab",
    ownerInstanceId: original.sessions.applicationOwnerId(), domains: expect.arrayContaining([
      expect.objectContaining({ domainId: "workspace", generation: "1" }), expect.objectContaining({ domainId: "sessions", generation: "1" }),
    ]) });
  expect(JSON.parse(JSON.stringify(consumer))).toEqual(consumer);
});

it("binds an explicitly supplied exact local engine only to its original journal", async () => {
  const original = await fixture(), engine = new ApplicationDependencies(original.journal);
  expect(() => new ApplicationRequests(original.journal, engine)).not.toThrow();
  const other = new ReleaseJournal(path.join(original.root, "different-installation"));
  expect(() => new ApplicationRequests(original.journal, new ApplicationDependencies(other))).toThrow(/original.*journal/);
});

it("allows original overlapping reservations without treating pending work as an unknown outcome", async () => {
  const original = await fixture(), first = await original.original(), second = await original.original("http", [digest("e")]);
  const allocationId = randomUUID();
  const results = await Promise.all([
    original.enter(first, () => original.requests.reserveSession(original.sessions, "original_tab", allocationId)),
    original.enter(second, () => original.requests.reserveSession(original.sessions, "original_tab", allocationId)),
  ]);
  expect(results.every(result => result?.leaseId === `application-session:${allocationId}`)).toBe(true);
  expect(original.journal.readExisting(state => state.leases[`application-session:${allocationId}`]!.components))
    .toEqual([digest("c"), digest("d"), digest("e")]);
});

it.each(["apply object", "subclass", "forged prototype", "replaced method"])("rejects a caller-selected dependency authority: %s", async kind => {
  const original = await fixture();
  class DerivedDependencies extends ApplicationDependencies {}
  let candidate: unknown;
  if (kind === "apply object") candidate = { apply: async () => ({ leaseId: "invented", components: [] }) };
  if (kind === "subclass") candidate = new DerivedDependencies(original.journal);
  if (kind === "forged prototype") candidate = Object.create(ApplicationDependencies.prototype);
  if (kind === "replaced method") {
    const engine = new ApplicationDependencies(original.journal);
    engine.apply = vi.fn() as typeof engine.apply;
    candidate = engine;
  }
  expect(() => new ApplicationRequests(original.journal, candidate as never)).toThrow();
});

it.each(["engine", "client"])("rejects %s apply prototype drift instead of accepting the current replacement", async kind => {
  const original = await fixture();
  const prototype = kind === "engine" ? ApplicationDependencies.prototype : OriginalApplicationDependencyClient.prototype;
  const replacement = vi.spyOn(prototype, "apply").mockResolvedValue(undefined);
  expect(() => new ApplicationRequests(original.journal, Object.create(prototype))).toThrow(/original concrete/);
  expect(replacement).not.toHaveBeenCalled();
});

it("refuses prototype drift across a pending original commit and retains both durable dependency allocations", async () => {
  const original = await fixture(), source = await original.original(), allocationId = randomUUID();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const blocking = original.journal.withTransaction(async () => { entered(); await held; });
  await started;
  const writing = vi.spyOn(original.journal, "withTransaction");
  const reservation = original.enter(source, () => original.requests.reserveSession(original.sessions, "original_tab", allocationId));
  void reservation.catch(() => {});
  try {
    await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
    const replacement = vi.spyOn(ApplicationDependencies.prototype, "apply").mockResolvedValue(undefined);
    release(); await blocking;
    await expect(reservation).rejects.toThrow(/original concrete/);
    expect(replacement).not.toHaveBeenCalled();
    const state = await original.journal.read();
    expect(state.leases[`application-session:${allocationId}`]!.components).toEqual(source.components);
    expect(state.leases[`ingress:${source.binding.requestId}`]!.components).toEqual(source.components);
  } finally { release(); await Promise.allSettled([blocking, reservation]); }
});

it("passes the exact registered handler arguments without replacing the original request", async () => {
  const original = await fixture(), source = await original.original("http", [digest("c")], { method: "GET", target: "/api/health" });
  const request = { params: { tabId: "original_tab" }, raw: source.request };
  const handler = vi.fn(async (received: typeof request, index: number) => ({ received, index }));
  const read = original.requests.routineRead("/api/health", handler);
  const result = await original.enter(source, () => read(request, 7));
  expect(result).toEqual({ received: request, index: 7 });
  expect(result.received).toBe(request);
  expect(handler).toHaveBeenCalledExactlyOnceWith(request, 7);
  expect(await original.requests.prepareCompletion(source.binding, randomUUID())).toMatchObject({ producer: "routine-read" });
});

it("retains an ownership template handler that never invokes the actual bound SessionStore read", async () => {
  const original = await fixture(), source = await original.original("http", [digest("c")], { method: "GET", target: "/api/tabs/original_tab/ownership" });
  const read = original.requests.routineRead("/api/tabs/:tabId/ownership", async (request: { params: { tabId: string } }) => ({ tabId: request.params.tabId }));
  expect(await original.enter(source, () => read({ params: { tabId: "original_tab" } }))).toEqual({ tabId: "original_tab" });
  expect(await original.requests.prepareCompletion(source.binding, randomUUID())).toBeNull();
  expect(original.journal.readExisting(state => state.leases[`ingress:${source.binding.requestId}`]!.components)).toEqual(source.components);
});

it("keeps local cancellation's actual unstarted-owner check inside the journal transaction", async () => {
  let insideTransaction = false;
  const checks: boolean[] = [], assertUnstarted = SessionStore.prototype.assertUnstartedApplicationReceiver;
  vi.spyOn(SessionStore.prototype, "assertUnstartedApplicationReceiver").mockImplementation(function (this: SessionStore, allocationId) {
    checks.push(insideTransaction);
    return assertUnstarted.call(this, allocationId);
  });
  const original = await fixture(), source = await original.original();
  const transact = original.journal.withTransaction.bind(original.journal);
  const observe: ReleaseJournal["withTransaction"] = change => transact(state => {
    insideTransaction = true;
    try { return change(state); }
    finally { insideTransaction = false; }
  });
  const writing = vi.spyOn(original.journal, "withTransaction").mockImplementation(observe);
  await expect(original.enter(source, () => original.sessions.prepareTab({ pluginId: "missing-original-plugin", cwd: original.root })))
    .rejects.toThrow();
  expect(writing).toHaveBeenCalledTimes(2);
  expect(checks).toContain(true);
  const state = await original.journal.read();
  expect(Object.keys(state.leases)).toEqual([`ingress:${source.binding.requestId}`]);
  expect(state.leases[`ingress:${source.binding.requestId}`]!.components).toEqual(source.components);
});

it("retains an unknown committed reservation instead of canceling roots or dispatching a session", async () => {
  const original = await fixture(), source = await original.original();
  const transact = original.journal.withTransaction.bind(original.journal);
  const unknown = new Error("The original durable commit acknowledgement was lost.");
  const writing = vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => {
    await transact(change); throw unknown;
  });
  await expect(original.enter(source, () => original.sessions.prepareTab({ pluginId: "missing-original-plugin", cwd: original.root })))
    .rejects.toThrow(/reservation failed.*unresolved/i);
  expect(writing).toHaveBeenCalledOnce();
  const state = await original.journal.read();
  const receiving = Object.values(state.leases).filter(lease => lease.kind === "application-consumer");
  expect(receiving).toHaveLength(1);
  expect(receiving[0]!.components).toEqual(source.components);
  expect(state.leases[`ingress:${source.binding.requestId}`]!.components).toEqual(source.components);
  expect(original.sessions.listTabs()).toEqual([]);
});

it("holds both durable allocations and does not deliver after the actual socket closes during the commit wait", async () => {
  const original = await fixture(), source = await original.original(), target = await original.original("websocket", [digest("e")]);
  const socket = new ApplicationWebSocket(original.requests, target.request, new EventEmitter()), effect = vi.fn();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const blocking = original.journal.withTransaction(async () => { entered(); await held; });
  await started;
  const writing = vi.spyOn(original.journal, "withTransaction");
  let closing: Promise<void> | undefined;
  const sending = original.enter(source, () => socket.run(async () => { effect(); }));
  void sending.catch(() => {});
  try {
    await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
    closing = socket.close();
    void closing.catch(() => {});
    release(); await blocking;
    await expect(sending).rejects.toThrow(/closed|expired/);
    expect(effect).not.toHaveBeenCalled();
    const state = await original.journal.read();
    expect(state.leases[`ingress:${source.binding.requestId}`]!.components).toEqual(source.components);
    expect(state.leases[`ingress:${target.binding.requestId}`]!.components).toEqual([digest("c"), digest("d"), digest("e")]);
  } finally {
    release();
    await Promise.allSettled([blocking, sending, closing]);
  }
});

it("does not deliver or retry a socket notification after its committed receiving roots lose their acknowledgement", async () => {
  const original = await fixture(), source = await original.original(), target = await original.original("websocket", [digest("e")]);
  const socket = new ApplicationWebSocket(original.requests, target.request, new EventEmitter()), effect = vi.fn();
  const transact = original.journal.withTransaction.bind(original.journal), unknown = new Error("Original socket commit acknowledgement was lost.");
  const writing = vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => { await transact(change); throw unknown; });
  await expect(original.enter(source, () => socket.run(async () => { effect(); }))).rejects.toBe(unknown);
  expect(effect).not.toHaveBeenCalled();
  expect(writing).toHaveBeenCalledOnce();
  const state = await original.journal.read();
  expect(state.leases[`ingress:${source.binding.requestId}`]!.components).toEqual(source.components);
  expect(state.leases[`ingress:${target.binding.requestId}`]!.components).toEqual([digest("c"), digest("d"), digest("e")]);
  await socket.close().catch(() => {});
});

it("reserves concurrent original senders against the socket's latest receiving roots", async () => {
  const original = await fixture();
  const target = await original.original("websocket", [digest("e")]);
  const first = await original.original("http", [digest("c")]);
  const second = await original.original("http", [digest("d")]);
  const socket = new ApplicationWebSocket(original.requests, target.request, new EventEmitter() as never);
  const delivered = vi.fn();
  try {
    const outcomes = await Promise.allSettled([first, second].map((sender, index) => original.enter(sender,
      () => socket.run(async assertCurrent => { assertCurrent(); delivered(index); }))));
    expect(outcomes.map(outcome => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(delivered).toHaveBeenCalledTimes(2);
    const state = await original.journal.read();
    expect(state.leases[`ingress:${target.binding.requestId}`]!.components).toEqual([digest("c"), digest("d"), digest("e")]);
    expect(state.leases[`ingress:${first.binding.requestId}`]).toBeDefined();
    expect(state.leases[`ingress:${second.binding.requestId}`]).toBeDefined();
  } finally { await socket.close().catch(() => {}); }
});

it("holds queued notifications after the preceding receiving commit loses its acknowledgement", async () => {
  const original = await fixture();
  const target = await original.original("websocket", [digest("e")]);
  const first = await original.original("http", [digest("c")]);
  const second = await original.original("http", [digest("d")]);
  const socket = new ApplicationWebSocket(original.requests, target.request, new EventEmitter() as never);
  const delivered = vi.fn(), unknown = new Error("Original receiving commit acknowledgement was lost.");
  const transact = original.journal.withTransaction.bind(original.journal);
  const writes = vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => {
    await transact(change);
    throw unknown;
  });
  try {
    const outcomes = await Promise.allSettled([first, second].map(sender => original.enter(sender,
      () => socket.run(async assertCurrent => { assertCurrent(); delivered(); }))));
    expect(outcomes).toEqual([{ status: "rejected", reason: unknown }, { status: "rejected", reason: unknown }]);
    expect(delivered).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledOnce();
    const state = await original.journal.read();
    expect(state.leases[`ingress:${target.binding.requestId}`]!.components).toEqual([digest("c"), digest("e")]);
    expect(state.leases[`ingress:${first.binding.requestId}`]).toBeDefined();
    expect(state.leases[`ingress:${second.binding.requestId}`]).toBeDefined();
  } finally { await socket.close().catch(() => {}); }
});

it("snapshots current socket roots for successive original senders and retains their complete union after both completion ACKs", async () => {
  const original = await fixture(), first = await original.original(), second = await original.original("http", [digest("f")]);
  const target = await original.original("websocket", [digest("e")]);
  const socket = new ApplicationWebSocket(original.requests, target.request, new EventEmitter()), delivered = vi.fn();
  const plugin: WorkspacePlugin = {
    id: "original-notification", acronym: "NOT", displayName: "Original notification", description: "An inert original session", panelKind: "terminal",
    creatable: true, requiresDirectory: true,
    actions: [{ name: "notify", description: "Deliver the original notification", voiceExposed: false, inputSchema: { type: "object" } }],
    descriptor() { return descriptorFromPlugin(this); },
    createSession: input => ({ tab: input.tab,
      snapshot: () => ({ tabId: input.tab.id, pluginId: plugin.id, title: input.tab.title, cwd: input.cwd, status: "running" }),
      voiceContext: () => ({ kind: plugin.id, cwd: input.cwd, summary: "An inert original session" }),
      handleAction: () => socket.run(async assertCurrent => { assertCurrent(); delivered(); return {}; }), stop: () => {},
    } satisfies PluginSession),
  };
  original.plugins.register(plugin);
  try {
    const tab = await original.enter(first, () => original.sessions.createTab({ pluginId: plugin.id, cwd: original.root }));
    await original.enter(first, () => original.sessions.executePluginAction(tab.id, "notify", {}));
    expect(original.journal.readExisting(state => state.leases[`ingress:${target.binding.requestId}`]!.components))
      .toEqual([digest("c"), digest("d"), digest("e")]);
    await original.enter(second, () => original.sessions.executePluginAction(tab.id, "notify", {}));
    expect(delivered).toHaveBeenCalledTimes(2);
    const firstCompletion = await original.requests.prepareCompletion(first.binding, randomUUID());
    const secondCompletion = await original.requests.prepareCompletion(second.binding, randomUUID());
    if (firstCompletion?.producer !== "ordinary-application" || secondCompletion?.producer !== "ordinary-application")
      throw new Error("Both original application completions are required.");
    for (const completion of [firstCompletion, secondCompletion]) {
      expect(completion.consumers).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "socket", ownerInstanceId: socket.connectionId })]));
      await original.journal.withTransaction(state => { state.leases[`ingress:${completion.binding.requestId}`]!.applicationCompletion = completion; });
      expect(original.requests.acknowledgeCompletion(completion)).toEqual(completion);
    }
    const state = await original.journal.read();
    expect(state.leases[`ingress:${target.binding.requestId}`]!.components).toEqual([digest("c"), digest("d"), digest("e"), digest("f")]);
    const session = Object.values(state.leases).find(lease => lease.kind === "application-consumer")!;
    expect(session.components).toEqual([digest("c"), digest("d"), digest("f")]);
    expect(original.requests.observe().map(request => request.requestId)).toEqual([target.binding.requestId]);
  } finally { await socket.close().catch(() => {}); }
});

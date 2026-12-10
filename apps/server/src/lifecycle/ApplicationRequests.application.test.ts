import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { descriptorFromPlugin, type CloudxAppContext, type PluginSession, type WorkspacePlugin } from "@cloudx/plugin-api";
import { expect, it, vi } from "vitest";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { ApplicationWebSocket } from "./ApplicationWebSocket.js";
import { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";
import { SessionStore } from "../sessionStore.js";
import { SessionStateStore } from "../workspace/SessionStateStore.js";
import { TabContextService } from "../context/TabContextService.js";
import { ownedContextFiles } from "../fixtures/OwnedContextFiles.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { readApplicationCompletion, type ApplicationCompletion } from "../../../../scripts/release/application-request.mjs";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "application-receiving-"));
  const web = { generation: "2", manifestDigest: "b".repeat(64) }, ingressInstanceId = randomUUID();
  const launchRef = { operationId: "update", role: "web", allocationId: "original-web" };
  const selection = { instanceId: ingressInstanceId, hostInstanceId: "host", operationId: "update", generation: 2,
    manifestDigest: `sha256:${web.manifestDigest}`, web: { generation: 2, manifestDigest: `sha256:${web.manifestDigest}`, launchRef } };
  const state = { leases: {} as Record<string, any>, operations: { update: { ingressSelection: selection } } };
  let beforeTransaction: (() => Promise<void>) | undefined, tail = Promise.resolve();
  const journal = {
    readExisting: <T>(read: (value: typeof state) => T): T => read(structuredClone(state)),
    withTransaction(reduce: (value: typeof state) => void) {
      const work = tail.then(async () => {
        const before = beforeTransaction; beforeTransaction = undefined; await before?.();
        const draft = structuredClone(state); reduce(draft); Object.assign(state, draft);
      });
      tail = work.catch(() => {});
      return work;
    },
  };
  const requests = new ApplicationRequests(journal as never), created: PluginSession[] = [], applications: CloudxAppContext[] = [];
  const plugin: WorkspacePlugin = {
    id: "recording", acronym: "REC", displayName: "Recording", description: "No native actor", panelKind: "terminal",
    creatable: true, requiresDirectory: true,
    actions: [{ name: "record", description: "Record an original action", voiceExposed: false, inputSchema: { type: "object" } }],
    descriptor() { return descriptorFromPlugin(this); },
    createSession: input => {
      applications.push(input.app!);
      const session: PluginSession = { tab: input.tab,
        snapshot: () => ({ tabId: input.tab.id, pluginId: "recording", title: input.tab.title, cwd: input.cwd, status: "running" }),
        voiceContext: () => ({ kind: "recording", cwd: input.cwd, summary: "Original source collaborator" }),
        handleAction: vi.fn((_action, value) => ({ recorded: value.index })), stop: vi.fn() };
      created.push(session); return session;
    },
  };
  const registry = new PluginRegistry(); registry.register(plugin);
  const context = new TabContextService(root, ownedContextFiles(root)), saved = new SessionStateStore(root);
  const sessions = new SessionStore(registry, new PathPolicy([root]), context, undefined, undefined, undefined, undefined, saved);
  const ownerInstanceId = randomUUID();
  sessions.setLifecycleAdmission(new LifecycleDomainAdmission({ domainId: "sessions", ownerInstanceId, generation: "1" }),
    new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId, generation: "1" }));
  sessions.setApplicationRequests(requests);
  function original(kind = "http", components = [`sha256:${"c".repeat(64)}`, `sha256:${"d".repeat(64)}`], target?: string) {
    const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId, hostInstanceId: "host", operationId: "update",
      generation: 2, manifestDigest: selection.manifestDigest, webGeneration: 2, webManifestDigest: selection.web.manifestDigest,
      launchRef, method: kind === "websocket" ? "GET" : "POST", target: target ?? (kind === "websocket" ? "/ws/workspace" : "/api/tabs"), kind };
    state.leases[`ingress:${binding.requestId}`] = { kind: "ingress", components: [...components], consumer: { ...binding, application: binding } };
    const request = Object.assign(new EventEmitter(), { method: binding.method, url: binding.target,
      rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url"), ...(kind === "websocket" ? ["Upgrade", "websocket"] : [])] }) as IncomingMessage;
    requests.accept(request, web);
    return { binding, request, components };
  }
  function enter<T>(source: ReturnType<typeof original>, operation: () => Promise<T>): Promise<T> {
    let work!: Promise<T>; requests.enter(source.request, () => { work = operation(); }); return work;
  }
  async function checkpoint(source: ReturnType<typeof original>, completion: ApplicationCompletion) {
    await journal.withTransaction(value => { value.leases[`ingress:${source.binding.requestId}`].applicationCompletion = completion; });
  }
  return { root, state, journal, requests, sessions, created, applications, original, enter, checkpoint,
    holdTransaction() {
      const started = deferred(), release = deferred();
      beforeTransaction = async () => { started.resolve(); await release.promise; };
      return { started: started.promise, release: release.resolve };
    },
    async close() { await sessions.dispose(); await fs.rm(root, { recursive: true }); },
  };
}

it("drains the original admitted action and receiving callback without admitting new work during disposal", async () => {
  const receiving = await fixture(), source = receiving.original();
  const started = deferred(), releaseAction = deferred(), triggered = deferred(), releaseTrigger = deferred();
  let action: Promise<unknown> | undefined, closing: Promise<void> | undefined;
  try {
    const tab = await receiving.enter(source, () => receiving.sessions.createTab({ pluginId: "recording", cwd: receiving.root }));
    const session = receiving.created[0]!, receiver = receiving.sessions.applicationReceiver(session)!;
    const emit = vi.fn(async () => { triggered.resolve(); await releaseTrigger.promise; return { id: "finished" }; });
    receiving.sessions.setTriggerRegistry({ emit } as never);
    vi.spyOn(session, "handleAction").mockImplementation(async () => {
      started.resolve();
      await releaseAction.promise;
      receiving.sessions.assertApplicationReceiver(receiver);
      await receiving.applications[0]!.emitTrigger("recording.finished", {});
      return { recorded: "finished" };
    });
    action = receiving.enter(receiving.original(), () => receiving.sessions.executePluginAction(tab.id, "record", {}));
    await started.promise;
    closing = receiving.sessions.dispose();
    await expect(receiving.applications[0]!.emitTrigger("recording.unscoped", {})).rejects.toThrow("Session store is disposed.");
    expect(emit).not.toHaveBeenCalled();
    releaseAction.resolve();
    await triggered.promise;
    expect(session.stop).not.toHaveBeenCalled();
    releaseTrigger.resolve();
    await expect(action).resolves.toEqual({ recorded: "finished" });
    await closing;
    expect(session.stop).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledOnce();
    expect(receiving.state.leases[receiver.leaseId].components).toEqual(source.components);
    expect(() => receiving.sessions.assertApplicationReceiver(receiver)).toThrow("Session store is disposed.");
  } finally {
    releaseAction.resolve();
    releaseTrigger.resolve();
    await Promise.allSettled([action, closing]);
    await receiving.close();
  }
});

it("retains complete roots in the actual SessionStore allocation before offering ordinary completion", async () => {
  const f = await fixture(), source = f.original();
  try {
    const tab = await f.enter(source, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    const completion = await f.requests.prepareCompletion(source.binding as any, randomUUID());
    expect(completion).toMatchObject({ producer: "ordinary-application", consumers: [{ kind: "session", allocationId: f.sessions.observeTerminalAttachments().sessions[0].sessionId }] });
    expect(completion!.producer).toBe("ordinary-application");
    const receiver = (completion as any).consumers[0];
    expect(f.state.leases[receiver.leaseId].components).toEqual(source.components);
    expect(await fs.readFile(path.join(f.root, "sessions.json"), "utf8")).toContain(tab.id);
    await f.checkpoint(source, completion!);
    expect(f.requests.acknowledgeCompletion(completion!)).toEqual(completion);
    expect(f.requests.observe()).toEqual([]);
    expect(f.state.leases[receiver.leaseId].components).toEqual(source.components);
  } finally { await f.close(); }
});

it("requires the actual immutable tab and both domain identities on the same-version completion wire", async () => {
  const f = await fixture(), source = f.original();
  try {
    await f.enter(source, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    const completion = await f.requests.prepareCompletion(source.binding as any, randomUUID());
    expect(completion?.producer).toBe("ordinary-application");
    if (completion?.producer !== "ordinary-application") throw new Error("The actual session completion is required.");
    const receiver = completion.consumers[0]!;
    expect(receiver).toEqual({ leaseId: receiver.leaseId, ...f.state.leases[receiver.leaseId].consumer });
    if (receiver.kind !== "session") throw new Error("The actual session receiver is required.");
    expect(Object.isFrozen(receiver.domains)).toBe(true);
    expect(receiver.domains.every(Object.isFrozen)).toBe(true);
    expect(readApplicationCompletion(JSON.parse(JSON.stringify(completion)), "ack")).toEqual(completion);
    const malformed: Record<string, (consumer: any) => void> = {
      "missing tab": consumer => { delete consumer.tabId; },
      "invalid tab": consumer => { consumer.tabId = "../changed"; },
      "oversized tab": consumer => { consumer.tabId = "a".repeat(4097); },
      "missing domains": consumer => { delete consumer.domains; },
      "empty domains": consumer => { consumer.domains = []; },
      "extra domain": consumer => { consumer.domains.push({ ...consumer.domains[0] }); },
      "duplicate domain": consumer => { consumer.domains[1] = { ...consumer.domains[0] }; },
      "unknown domain": consumer => { consumer.domains[0].domainId = "changed-domain"; },
      "invalid owner": consumer => { consumer.domains[0].ownerInstanceId = ""; },
      "invalid generation": consumer => { consumer.domains[0].generation = "?"; },
      "mixed owners": consumer => { consumer.domains[0].ownerInstanceId = randomUUID(); },
      "mixed generations": consumer => { consumer.domains[0].generation = "changed"; },
      "extra domain field": consumer => { consumer.domains[0].extra = true; },
      "old session reference": consumer => { delete consumer.tabId; delete consumer.domains; },
      "socket with session identity": consumer => { consumer.kind = "socket"; },
    };
    for (const [name, change] of Object.entries(malformed)) {
      const value = JSON.parse(JSON.stringify(completion));
      change(value.consumers[0]);
      expect(() => readApplicationCompletion(value, "ack"), name).toThrow(/receiving allocations/);
    }
  } finally { await f.close(); }
});

it.each(["domainId", "ownerInstanceId", "generation"] as const)(
  "refuses an actual session callback after its durable %s changes", async field => {
    const f = await fixture(), source = f.original(), callback = vi.fn();
    try {
      await f.enter(source, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
      const session = f.created[0]!, receiver = f.sessions.applicationReceiver(session)!;
      await f.journal.withTransaction(state => { state.leases[receiver.leaseId].consumer.domains[0][field] = "changed"; });
      expect(() => f.requests.runSessionCallback(f.sessions, session, callback)).toThrow(/consumer identity/);
      expect(callback).not.toHaveBeenCalled();
      expect(f.sessions.applicationReceiver(session)).toBe(receiver);
      expect(f.state.leases[receiver.leaseId].components).toEqual(source.components);
      expect(f.state.leases[`ingress:${source.binding.requestId}`].components).toEqual(source.components);
      expect(f.requests.observe()).toHaveLength(1);
    } finally { await f.close(); }
  },
);

it("keeps both original allocations when a receiving checkpoint loses a dependency", async () => {
  const f = await fixture(), source = f.original();
  try {
    await f.enter(source, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    const completion = await f.requests.prepareCompletion(source.binding as any, randomUUID());
    await f.checkpoint(source, completion!);
    const receiver = (completion as any).consumers[0];
    f.state.leases[receiver.leaseId].components.pop();
    expect(() => f.requests.acknowledgeCompletion(completion!)).toThrow(/custody|roots|dependencies/i);
    expect(f.requests.observe()).toHaveLength(1);
    expect(f.state.leases[`ingress:${source.binding.requestId}`].components).toEqual(source.components);
    expect(f.created).toHaveLength(1);
  } finally { await f.close(); }
});

it("refuses a real session receiver retired after prepare and retains the original request", async () => {
  const f = await fixture(), source = f.original();
  try {
    const tab = await f.enter(source, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    const completion = await f.requests.prepareCompletion(source.binding as any, randomUUID());
    await f.checkpoint(source, completion!);
    await f.sessions.closeTab(tab.id);
    expect(() => f.requests.acknowledgeCompletion(completion!)).toThrow(/current|changed/i);
    expect(f.requests.observe()).toHaveLength(1);
    expect(f.state.leases[(completion as any).consumers[0].leaseId].components).toEqual(source.components);
  } finally { await f.close(); }
});

it("retains a lost ACK without replaying the session factory or accepting a duplicate ACK", async () => {
  const f = await fixture(), source = f.original();
  try {
    await f.enter(source, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    const completion = await f.requests.prepareCompletion(source.binding as any, randomUUID());
    await f.checkpoint(source, completion!);
    expect(f.requests.observe()).toHaveLength(1);
    expect(f.created).toHaveLength(1);
    expect(() => f.requests.accept(Object.assign(new EventEmitter(), source.request), { generation: "2", manifestDigest: "b".repeat(64) })).toThrow(/checkpointed/);
    f.requests.acknowledgeCompletion(completion!);
    expect(() => f.requests.acknowledgeCompletion(completion!)).toThrow(/original.*allocation/i);
    expect(f.created).toHaveLength(1);
  } finally { await f.close(); }
});

it("refuses changed original producer methods before preparing an otherwise real receiver", async () => {
  const f = await fixture(), source = f.original();
  try {
    await f.enter(source, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    const owner = vi.spyOn(f.sessions, "applicationOwnerId").mockReturnValue(randomUUID());
    try { await expect(f.requests.prepareCompletion(source.binding as any, randomUUID())).rejects.toThrow(/owner changed/i); }
    finally { owner.mockRestore(); }
    expect(f.requests.observe()).toHaveLength(1);
    expect(f.created).toHaveLength(1);
  } finally { await f.close(); }
});

it("refuses ingress selection drift during real socket custody reservation before its effect", async () => {
  const f = await fixture(), source = f.original(), socketSource = f.original("websocket", [`sha256:${"e".repeat(64)}`]);
  const socket = new ApplicationWebSocket(f.requests, socketSource.request, new EventEmitter());
  const effect = vi.fn();
  let held: ReturnType<typeof f.holdTransaction> | undefined;
  try {
    await f.enter(source, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    held = f.holdTransaction();
    const sending = f.enter(source, () => socket.run(async () => { effect(); }));
    void sending.catch(() => {});
    await held.started;
    f.state.operations.update.ingressSelection.web.generation = 3;
    held.release();
    await expect(sending).rejects.toThrow(/changed|allocation|selection/i);
    expect(effect).not.toHaveBeenCalled();
    expect(f.state.leases[`ingress:${source.binding.requestId}`].components).toEqual(source.components);
  } finally { held?.release(); await socket.close().catch(() => {}); await f.close(); }
});

it("keeps the actual receiver identity current when another original request adds complete roots", async () => {
  const f = await fixture(), first = f.original();
  try {
    const tab = await f.enter(first, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    const receiver = f.sessions.applicationReceiver(f.created[0]!);
    const second = f.original("http", [`sha256:${"e".repeat(64)}`], `/api/tabs/${tab.id}/actions`);
    await f.enter(second, () => f.sessions.executePluginAction(tab.id, "record", { index: 1 }));
    expect(f.sessions.applicationReceiver(f.created[0]!)).toBe(receiver);
    expect(receiver!.components).toEqual([...first.components, ...second.components]);
    const original = await f.requests.prepareCompletion(first.binding as any, randomUUID());
    const added = await f.requests.prepareCompletion(second.binding as any, randomUUID());
    expect(original).toMatchObject({ producer: "ordinary-application", consumers: [{ allocationId: receiver!.allocationId }] });
    expect(added).toMatchObject({ producer: "ordinary-application", consumers: [{ allocationId: receiver!.allocationId }] });
    await f.checkpoint(first, original!); await f.checkpoint(second, added!);
    f.requests.acknowledgeCompletion(original!); f.requests.acknowledgeCompletion(added!);
    expect(f.requests.observe()).toEqual([]);
    expect(f.state.leases[receiver!.leaseId].components).toEqual([...first.components, ...second.components]);
    expect(await fs.readFile(tab.contextPath!, "utf8")).toContain('"index": 1');
  } finally { await f.close(); }
});

it("does not dispatch an action after its actual receiver retires during root extension", async () => {
  const f = await fixture(), first = f.original();
  let held: ReturnType<typeof f.holdTransaction> | undefined;
  try {
    const tab = await f.enter(first, () => f.sessions.createTab({ pluginId: "recording", cwd: f.root }));
    const second = f.original("http", [`sha256:${"e".repeat(64)}`], `/api/tabs/${tab.id}/actions`);
    held = f.holdTransaction();
    const action = f.enter(second, () => f.sessions.executePluginAction(tab.id, "record", { index: 2 }));
    void action.catch(() => {});
    await held.started;
    await f.sessions.closeTab(tab.id);
    held.release();
    await expect(action).rejects.toThrow(/current|changed|active session/i);
    expect(f.created[0]!.handleAction).not.toHaveBeenCalled();
    expect(f.state.leases[`ingress:${second.binding.requestId}`].components).toEqual(second.components);
    expect(f.requests.observe()).toHaveLength(2);
  } finally { held?.release(); await f.close(); }
});

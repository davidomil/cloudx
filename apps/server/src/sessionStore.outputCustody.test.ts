import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { descriptorFromPlugin, type PluginSession, type WorkspacePlugin } from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ApplicationCompletion, ApplicationRequestBinding } from "../../../scripts/release/application-request.mjs";
import { TabContextService } from "./context/TabContextService.js";
import { ownedContextFiles } from "./fixtures/OwnedContextFiles.js";
import { ApplicationRequests } from "./lifecycle/ApplicationRequests.js";
import { ApplicationWebSocket } from "./lifecycle/ApplicationWebSocket.js";
import { LifecycleDomainAdmission } from "./lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { SessionStore, type SessionTerminalSubscription } from "./sessionStore.js";
import { SessionStateStore } from "./workspace/SessionStateStore.js";

const outputPaths = ["attachTerminal", "subscribeTerminalOutput"] as const;

class FactoryOutputSession implements PluginSession {
  readonly source = new AsyncResource("factory-terminal-output");
  readonly stop = vi.fn(() => { this.source.emitDestroy(); });
  readonly callbackResults: unknown[] = [];
  private readonly output = new EventEmitter();

  constructor(readonly tab: WorkspaceTab) {}

  snapshot() {
    return { tabId: this.tab.id, pluginId: this.tab.pluginId, title: this.tab.title, cwd: this.tab.cwd, status: "running" as const };
  }

  voiceContext() { return { kind: "output", cwd: this.tab.cwd, summary: "Process-free original output." }; }
  handleAction() { return {}; }

  onData(listener: (data: string) => void) {
    const receive = (data: string) => { this.callbackResults.push(listener(data)); };
    this.output.on("data", receive);
    return () => { this.output.off("data", receive); };
  }

  async attachTerminal(listener: (data: string) => void) {
    return { screen: { data: "screen", cols: 80, rows: 24 }, dispose: this.onData(listener) };
  }

  emitOutput(data: string) {
    return this.source.runInAsyncScope(() => this.output.emit("data", data));
  }
}

async function fixture(outputPath: typeof outputPaths[number]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "session-output-custody-"));
  let sessions: SessionStore | undefined, socket: ApplicationWebSocket | undefined;
  let dispose: SessionTerminalSubscription | undefined;
  onTestFinished(async () => {
    try {
      dispose?.();
      await socket?.close().catch(() => {});
      await sessions?.dispose();
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const launchRef = { operationId: "update", role: "web" as const, allocationId: "original-web" };
  const selection = { instanceId: randomUUID(), hostInstanceId: "host", operationId: "update", generation: 2,
    manifestDigest: `sha256:${web.manifestDigest}`, web: { generation: 2, manifestDigest: `sha256:${web.manifestDigest}`, launchRef } };
  const state = { leases: {} as Record<string, {
    kind: string; components: string[]; consumer: Record<string, unknown>; applicationCompletion?: ApplicationCompletion;
  }>, operations: { update: { ingressSelection: selection } } };
  let tail = Promise.resolve();
  const journal = {
    readExisting<T>(read: (value: typeof state) => T): T { return read(structuredClone(state)); },
    withTransaction(reduce: (value: typeof state) => void) {
      const work = tail.then(() => { const draft = structuredClone(state); reduce(draft); Object.assign(state, draft); });
      tail = work.catch(() => {});
      return work;
    },
  };
  const requests = new ApplicationRequests(journal as never);
  const created: FactoryOutputSession[] = [];
  const plugin: WorkspacePlugin = {
    id: "output", acronym: "OUT", displayName: "Output", description: "Process-free original output.",
    panelKind: "terminal", creatable: true, requiresDirectory: true, actions: [],
    descriptor() { return descriptorFromPlugin(this); },
    createSession(input) { const session = new FactoryOutputSession(input.tab); created.push(session); return session; },
  };
  const registry = new PluginRegistry(); registry.register(plugin);
  const context = new TabContextService(root, ownedContextFiles(root));
  const errors = vi.fn();
  const store = sessions = new SessionStore(registry, new PathPolicy([root]), context, undefined, undefined, undefined, errors, new SessionStateStore(root));
  const ownerInstanceId = randomUUID();
  store.setLifecycleAdmission(new LifecycleDomainAdmission({ domainId: "sessions", ownerInstanceId, generation: "1" }),
    new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId, generation: "1" }));
  store.setApplicationRequests(requests);

  function original(kind: "http" | "websocket", target: string, components: string[]) {
    const binding: ApplicationRequestBinding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: selection.instanceId,
      hostInstanceId: "host", operationId: "update", generation: 2, manifestDigest: selection.manifestDigest,
      webGeneration: 2, webManifestDigest: selection.web.manifestDigest, launchRef, method: kind === "http" ? "POST" : "GET", target, kind };
    state.leases[`ingress:${binding.requestId}`] = { kind: "ingress", components, consumer: { ...binding, application: binding } };
    const request = Object.assign(new EventEmitter(), { method: binding.method, url: target,
      rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url"), ...(kind === "websocket" ? ["Upgrade", "websocket"] : [])] }) as IncomingMessage;
    requests.accept(request, web);
    return { request, binding, components };
  }

  const creation = original("http", "/api/tabs", [`sha256:${"c".repeat(64)}`]);
  let creating!: ReturnType<SessionStore["createTab"]>;
  requests.enter(creation.request, () => { creating = store.createTab({ pluginId: plugin.id, cwd: root }); });
  const tab = await creating, session = created[0]!;
  await requests.finish(creation.request);
  const completion = await requests.prepareCompletion(creation.binding, randomUUID());
  if (!completion) throw new Error("The actual creation completion is required.");
  await journal.withTransaction(draft => { draft.leases[`ingress:${creation.binding.requestId}`]!.applicationCompletion = completion; });
  expect(requests.acknowledgeCompletion(completion)).toEqual(completion);
  expect(requests.observe()).toEqual([]);

  const receiving = original("websocket", `/ws/terminal/${tab.id}`, [`sha256:${"d".repeat(64)}`]);
  const connection = socket = new ApplicationWebSocket(requests, receiving.request, new EventEmitter());
  const received = vi.fn(), sends: Array<Promise<void>> = [];
  const listener = vi.fn((data: string) => {
    const work = connection.run(async assertCurrent => { assertCurrent(); received(data); });
    sends.push(work);
    void work.catch(() => {});
  });
  await connection.run(async () => {
    expect(await store.prepareApplicationSession(tab.id)).toBe(session);
    dispose = outputPath === "attachTerminal" ? (await store.attachTerminal(tab.id, session, listener)).dispose
      : store.subscribeTerminalOutput(tab.id, session, listener);
  });
  return { store, session, tab, requests, state, context, errors, creation, receiving, connection, listener, received, sends };
}

it.each(outputPaths)("%s delivers factory output through the real receiver after creation acknowledgement", async outputPath => {
  const original = await fixture(outputPath);
  const receiver = original.store.applicationReceiver(original.session)!;
  original.session.emitOutput("original output");
  expect(original.listener).toHaveBeenCalledExactlyOnceWith("original output");
  expect(original.listener.mock.results[0]!.value).toBeUndefined();
  expect(original.session.callbackResults).toEqual([undefined, undefined]);
  await expect(Promise.all(original.sends)).resolves.toEqual([undefined]);
  expect(original.received).toHaveBeenCalledExactlyOnceWith("original output");
  expect(original.store.applicationReceiver(original.session)).toBe(receiver);
  expect(original.state.leases[receiver.leaseId]!.components).toEqual([...original.creation.components, ...original.receiving.components]);
  expect(original.state.leases[`ingress:${original.receiving.binding.requestId}`]!.components).toEqual(receiver.components);
  expect(original.requests.observe().map(request => request.requestId)).toEqual([original.receiving.binding.requestId]);
  expect(original.errors).not.toHaveBeenCalled();
});

it.each(outputPaths)("%s keeps the original callback payload and synchronous return shape", async outputPath => {
  const original = await fixture(outputPath);
  vi.spyOn(original.context, "record").mockResolvedValue();
  const payload = Object.freeze({ data: "original output", binding: Object.freeze({ attachmentId: "original" }) });
  original.session.emitOutput(payload as unknown as string);
  expect(original.listener.mock.calls[0]![0]).toBe(payload);
  expect(original.listener.mock.results[0]!.value).toBeUndefined();
  expect(original.session.callbackResults).toEqual([undefined, undefined]);
  await expect(Promise.all(original.sends)).resolves.toEqual([undefined]);
  expect(original.received.mock.calls[0]![0]).toBe(payload);
  expect(original.errors).not.toHaveBeenCalled();
});

it.each(outputPaths)("%s does not deliver retained output from a closed original session", async outputPath => {
  const original = await fixture(outputPath);
  await original.store.closeTab(original.tab.id);
  original.session.emitOutput("late output");
  expect(original.listener).not.toHaveBeenCalled();
  expect(original.received).not.toHaveBeenCalled();
  expect(original.sends).toEqual([]);
});

it.each(outputPaths.flatMap(outputPath => ["allocationId", "domainId", "ownerInstanceId", "generation", "components"].map(fault => ({ outputPath, fault }))))(
  "$outputPath refuses queued output when original $fault changes", async ({ outputPath, fault }) => {
    const original = await fixture(outputPath);
    const receiver = original.store.applicationReceiver(original.session)!;
    const lease = original.state.leases[receiver.leaseId]!;
    const retained = structuredClone(lease);
    try {
      original.session.emitOutput("queued original output");
      expect(original.listener).toHaveBeenCalledOnce();
      if (fault === "components") lease.components.pop();
      else if (fault === "allocationId") lease.consumer.allocationId = "changed";
      else lease.consumer.domains = (lease.consumer.domains as Array<Record<string, string>>)
        .map((domain, index) => index === 0 ? { ...domain, [fault]: "changed" } : domain);

      await expect(Promise.all(original.sends)).rejects.toThrow(/consumer identity|dependencies/);
      expect(original.received).not.toHaveBeenCalled();
      expect(original.state.leases[receiver.leaseId]).toBe(lease);
      expect(original.state.leases[`ingress:${original.creation.binding.requestId}`]!.components).toEqual(original.creation.components);
    } finally { original.state.leases[receiver.leaseId] = retained; }
  },
);

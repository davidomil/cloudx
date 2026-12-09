import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { descriptorFromPlugin, type PluginSession, type WorkspacePlugin } from "@cloudx/plugin-api";
import { afterEach, expect, it, vi } from "vitest";
import { ReleaseJournal, type DependencyLease, type ReleaseOperation } from "../../../../scripts/release/journal.mjs";
import { ownedContextFiles } from "../fixtures/OwnedContextFiles.js";
import { TabContextService } from "../context/TabContextService.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";

const digest = (value: string) => `sha256:${value.repeat(64)}`;
const cleanup: Array<() => Promise<void>> = [];
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "application-reservation-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const journal = new ReleaseJournal(root);
  const selections = ([1, 2] as const).map(generation => {
    const operationId = `release-${generation}`;
    const manifestDigest = digest(generation === 1 ? "a" : "b");
    return { hostInstanceId: "original-host", instanceId: randomUUID(), operationId, generation, manifestDigest,
      web: { generation, manifestDigest, launchRef: { operationId, role: "web" as const, allocationId: `original-web-${generation}` } } };
  });
  await journal.withTransaction(state => {
    for (const selection of selections) state.operations[selection.operationId] = {
      id: selection.operationId, stage: "active", manifestDigest: selection.manifestDigest,
      manifest: { components: [{ digest: selection.manifestDigest }] }, ingressSelection: selection,
    } as unknown as ReleaseOperation;
  });
  const requests = new ApplicationRequests(journal), plugins = new PluginRegistry(), created: PluginSession[] = [];
  const statusChanges = new Map<string, EventEmitter>(), errors = vi.fn();
  const delivered = vi.fn(async (index: unknown) => ({ recorded: index }));
  const plugin: WorkspacePlugin = {
    id: "recording", acronym: "REC", displayName: "Recording", description: "An inert original session", panelKind: "terminal",
    creatable: true, requiresDirectory: true,
    actions: [{ name: "record", description: "Record an original action", voiceExposed: false, inputSchema: { type: "object" } }],
    descriptor() { return descriptorFromPlugin(this); },
    createSession: input => {
      const events = new EventEmitter();
      statusChanges.set(input.tab.id, events);
      const session: PluginSession = { tab: input.tab,
        snapshot: () => ({ tabId: input.tab.id, pluginId: plugin.id, title: input.tab.title, cwd: input.cwd, status: "running" }),
        voiceContext: () => ({ kind: plugin.id, cwd: input.cwd, summary: "An inert original session" }),
        handleAction: (_action, value) => delivered(value.index), stop: () => {},
        onStatusChange: listener => {
          events.on("status", listener);
          return () => { events.off("status", listener); };
        },
      };
      created.push(session);
      return session;
    },
  };
  plugins.register(plugin);
  const sessions = new SessionStore(plugins, new PathPolicy([root]), new TabContextService(root, ownedContextFiles(root)), undefined, undefined, undefined, errors);
  const ownerInstanceId = randomUUID();
  sessions.setLifecycleAdmission(new LifecycleDomainAdmission({ domainId: "sessions", ownerInstanceId, generation: "1" }),
    new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId, generation: "1" }));
  sessions.setApplicationRequests(requests);
  cleanup.push(() => sessions.dispose());
  async function original(generation: 1 | 2 = 1) {
    const selection = selections[generation - 1]!;
    const components = [digest("c"), digest(generation === 1 ? "d" : "e")];
    const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: selection.instanceId,
      hostInstanceId: selection.hostInstanceId, operationId: selection.operationId, generation,
      manifestDigest: selection.manifestDigest, webGeneration: generation, webManifestDigest: selection.web.manifestDigest,
      launchRef: selection.web.launchRef, method: "POST", target: "/api/tabs", kind: "http" as const };
    await journal.withTransaction(state => {
      state.leases[`ingress:${binding.requestId}`] = { kind: "ingress", components,
        consumer: { ...binding, application: binding } } as unknown as DependencyLease;
    });
    const request = Object.assign(new EventEmitter(), { method: binding.method, url: binding.target,
      rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url")] }) as IncomingMessage;
    requests.accept(request, { generation: String(generation), manifestDigest: selection.web.manifestDigest.slice(7) });
    return { binding, request, components };
  }
  function enter<T>(source: Awaited<ReturnType<typeof original>>, operation: () => Promise<T>): Promise<T> {
    let work!: Promise<T>;
    requests.enter(source.request, () => { work = operation(); });
    return work;
  }
  const creation = await original();
  const tab = await enter(creation, () => sessions.createTab({ pluginId: plugin.id, cwd: root }));
  const otherTab = await enter(creation, () => sessions.createTab({ pluginId: plugin.id, cwd: root }));
  const receiver = sessions.applicationReceiver(created[0]!)!;
  return { journal, requests, sessions, original, enter, tab, otherTab, receiver, delivered, created, statusChanges, errors };
}

it.each([
  ["action", "action"], ["prepare", "action"], ["action", "prepare"], ["prepare", "prepare"],
])("joins %s then %s reservations across retained ingress selections before extending one session", async (firstKind, secondKind) => {
  const original = await fixture();
  const first = await original.original(1), second = await original.original(2), independent = await original.original(1), later = await original.original(2);
  expect(first.binding.ingressInstanceId).not.toBe(second.binding.ingressInstanceId);
  expect(first.binding.webGeneration).not.toBe(second.binding.webGeneration);
  const committed = deferred(), acknowledge = deferred();
  const transact = original.journal.withTransaction.bind(original.journal);
  vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => {
    const result = await transact(change);
    committed.resolve();
    await acknowledge.promise;
    return result;
  });
  const invoke = (source: typeof first, kind: string, index: number) => original.enter<unknown>(source, () => kind === "prepare"
    ? original.sessions.prepareApplicationSession(original.tab.id)
    : original.sessions.executePluginAction(original.tab.id, "record", { index }));
  const firstAction = invoke(first, firstKind, 1);
  void firstAction.catch(() => {});
  let secondAction: Promise<unknown> | undefined;
  try {
    await committed.promise;
    secondAction = invoke(second, secondKind, 2);
    void secondAction.catch(() => {});
    await original.enter(independent, () => original.sessions.executePluginAction(original.otherTab.id, "record", { index: "independent" }));
    acknowledge.resolve();
    const outcomes = await Promise.allSettled([firstAction, secondAction]);
    expect(outcomes.map(outcome => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(original.journal.readExisting(state => state.leases[original.receiver.leaseId]!.components))
      .toEqual([digest("c"), digest("d"), digest("e")]);
    expect(original.receiver.components).toEqual([digest("c"), digest("d"), digest("e")]);
    original.sessions.assertApplicationReceiver(original.receiver);
    await expect(original.enter(later, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "later" })))
      .resolves.toEqual({ recorded: "later" });
    for (const source of [first, second]) {
      const completion = await original.requests.prepareCompletion(source.binding, randomUUID());
      expect(completion).toMatchObject({ producer: "ordinary-application", consumers: [expect.objectContaining({
        kind: "session", leaseId: original.receiver.leaseId, allocationId: original.receiver.allocationId,
      })] });
      await original.journal.withTransaction(state => { state.leases[`ingress:${source.binding.requestId}`]!.applicationCompletion = completion!; });
      expect(original.requests.acknowledgeCompletion(completion!)).toEqual(completion);
    }
  } finally {
    acknowledge.resolve();
    await Promise.allSettled([firstAction, secondAction]);
  }
});

it("keeps the same allocation queued until a validated receipt reaches its actual receiver", async () => {
  const original = await fixture(), first = await original.original(1), second = await original.original(2), independent = await original.original(1);
  const validated = deferred(), receive = deferred();
  const reserve = original.requests.reserveSession.bind(original.requests);
  const reservations = vi.spyOn(original.requests, "reserveSession").mockImplementationOnce(async (...args) => {
    const result = await reserve(...args);
    validated.resolve();
    await receive.promise;
    return result;
  });
  const firstAction = original.enter(first, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 1 }));
  void firstAction.catch(() => {});
  let secondAction: Promise<unknown> | undefined;
  try {
    await validated.promise;
    secondAction = original.enter(second, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 2 }));
    void secondAction.catch(() => {});
    await original.enter(independent, () => original.sessions.executePluginAction(original.otherTab.id, "record", { index: "independent" }));
    expect(reservations.mock.calls.filter(([, , allocationId]) => allocationId === original.receiver.allocationId)).toHaveLength(1);
    expect(original.receiver.components).toEqual(first.components);
    receive.resolve();
    const outcomes = await Promise.allSettled([firstAction, secondAction]);
    expect(outcomes.map(outcome => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(original.receiver.components).toEqual([digest("c"), digest("d"), digest("e")]);
  } finally { receive.resolve(); await Promise.allSettled([firstAction, secondAction]); }
});

it("rechecks a queued ingress identity before reserving and does not poison its healthy session", async () => {
  const original = await fixture(), first = await original.original(1), second = await original.original(2), later = await original.original(2);
  const committed = deferred(), acknowledge = deferred();
  const transact = original.journal.withTransaction.bind(original.journal);
  const writing = vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => {
    const result = await transact(change);
    committed.resolve();
    await acknowledge.promise;
    return result;
  });
  const firstAction = original.enter(first, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 1 }));
  void firstAction.catch(() => {});
  let secondAction: Promise<unknown> | undefined;
  try {
    await committed.promise;
    secondAction = original.enter(second, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 2 }));
    void secondAction.catch(() => {});
    await transact(state => {
      const lease = state.leases[`ingress:${second.binding.requestId}`]!;
      lease.consumer = { ...lease.consumer, application: { ...second.binding, nonce: randomUUID() } };
    });
    acknowledge.resolve();
    await expect(firstAction).resolves.toEqual({ recorded: 1 });
    await expect(secondAction).rejects.toThrow(/allocation.*changed/);
    expect(writing).toHaveBeenCalledOnce();
    expect(original.delivered.mock.calls).toEqual([[1]]);
    await expect(original.enter(later, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "later" })))
      .resolves.toEqual({ recorded: "later" });
  } finally { acknowledge.resolve(); await Promise.allSettled([firstAction, secondAction]); }
});

it("releases the allocation reservation before action effects finish", async () => {
  const original = await fixture(), first = await original.original(1), second = await original.original(2);
  const started = deferred(), finish = deferred();
  original.delivered.mockImplementation(async index => {
    if (index === 1) { started.resolve(); await finish.promise; }
    return { recorded: index };
  });
  const firstAction = original.enter(first, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 1 }));
  void firstAction.catch(() => {});
  let secondAction: Promise<unknown> | undefined;
  try {
    await started.promise;
    secondAction = original.enter(second, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 2 }));
    void secondAction.catch(() => {});
    await vi.waitFor(() => expect(original.delivered).toHaveBeenCalledWith(2));
    await expect(secondAction).resolves.toEqual({ recorded: 2 });
    finish.resolve();
    await expect(firstAction).resolves.toEqual({ recorded: 1 });
  } finally { finish.resolve(); await Promise.allSettled([firstAction, secondAction]); }
});

it("holds an unknown acknowledgement and queued actions without replaying or dispatching them", async () => {
  const original = await fixture(), first = await original.original(1), second = await original.original(2);
  const independent = await original.original(1), later = await original.original(2);
  const committed = deferred(), acknowledge = deferred(), unknown = new Error("The original reservation acknowledgement was lost.");
  const transact = original.journal.withTransaction.bind(original.journal);
  const writing = vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => {
    await transact(change);
    committed.resolve();
    await acknowledge.promise;
    throw unknown;
  });
  const firstAction = original.enter(first, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 1 }));
  void firstAction.catch(() => {});
  let secondAction: Promise<unknown> | undefined;
  try {
    await committed.promise;
    secondAction = original.enter(second, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 2 }));
    void secondAction.catch(() => {});
    await original.enter(independent, () => original.sessions.executePluginAction(original.otherTab.id, "record", { index: "independent" }));
    acknowledge.resolve();
    expect(await Promise.allSettled([firstAction, secondAction]))
      .toEqual([{ status: "rejected", reason: unknown }, { status: "rejected", reason: unknown }]);
    expect(writing).toHaveBeenCalledTimes(2);
    expect(original.delivered.mock.calls).toEqual([["independent"]]);
    await expect(original.enter(later, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "later" })))
      .rejects.toThrow(/reservation is unresolved/);
    expect(original.journal.readExisting(state => state.leases[original.receiver.leaseId]!.components)).toEqual(first.components);
    for (const source of [first, second]) expect(original.journal.readExisting(state => state.leases[`ingress:${source.binding.requestId}`])).toBeDefined();
  } finally { acknowledge.resolve(); await Promise.allSettled([firstAction, secondAction]); }
});

it.each(["components", "consumer"])("still refuses genuine %s drift before accepting a successful reservation receipt", async changed => {
  const original = await fixture(), source = await original.original(2), later = await original.original(2);
  const committed = deferred(), acknowledge = deferred();
  const transact = original.journal.withTransaction.bind(original.journal);
  vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => {
    const result = await transact(change);
    committed.resolve();
    await acknowledge.promise;
    return result;
  });
  const action = original.enter(source, () => original.sessions.executePluginAction(original.tab.id, "record", { index: 1 }));
  void action.catch(() => {});
  try {
    await committed.promise;
    await transact(state => {
      const lease = state.leases[original.receiver.leaseId]!;
      if (changed === "components") lease.components = [digest("f")];
      else lease.consumer = { ...lease.consumer, tabId: "different_tab" };
    });
    acknowledge.resolve();
    await expect(action).rejects.toThrow(/consumer identity|dependencies changed/);
    expect(original.delivered).not.toHaveBeenCalled();
    await expect(original.enter(later, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "later" })))
      .rejects.toThrow(/reservation is unresolved/);
    expect(original.journal.readExisting(state => state.leases[original.receiver.leaseId])).toBeDefined();
  } finally { acknowledge.resolve(); await Promise.allSettled([action]); }
});

it.each(["committed", "validated"])("waits for a %s reservation receipt and receiver publication before session callbacks", async stage => {
  const original = await fixture(), source = await original.original(2), later = await original.original(2), independent = await original.original();
  const ready = deferred(), receive = deferred(), session = original.created[0]!;
  if (stage === "committed") {
    const transact = original.journal.withTransaction.bind(original.journal);
    vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => {
      const result = await transact(change);
      ready.resolve();
      await receive.promise;
      return result;
    });
  } else {
    const reserve = original.requests.reserveSession.bind(original.requests);
    vi.spyOn(original.requests, "reserveSession").mockImplementationOnce(async (...args) => {
      const result = await reserve(...args);
      ready.resolve();
      await receive.promise;
      return result;
    });
  }
  const action = original.enter(source, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "extending" }));
  void action.catch(() => {});
  const callback = vi.fn(() => [...original.receiver.components]);
  let callbackWork: Promise<string[]> | undefined;
  try {
    await ready.promise;
    expect(original.journal.readExisting(state => state.leases[original.receiver.leaseId]!.components))
      .toEqual([digest("c"), digest("d"), digest("e")]);
    expect(original.receiver.components).toEqual([digest("c"), digest("d")]);
    original.statusChanges.get(original.tab.id)!.emit("status", "running", "Receipt callback delivered.");
    callbackWork = Promise.resolve().then(() => original.requests.runSessionCallback(original.sessions, session, callback));
    void callbackWork.catch(() => {});
    await original.enter(independent, () => original.sessions.executePluginAction(original.otherTab.id, "record", { index: "independent" }));
    expect(original.errors).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(original.sessions.listTabs().find(tab => tab.id === original.tab.id)?.statusMessage).toBeUndefined();
    receive.resolve();
    await expect(action).resolves.toEqual({ recorded: "extending" });
    await expect(callbackWork).resolves.toEqual([digest("c"), digest("d"), digest("e")]);
    await vi.waitFor(() => expect(original.sessions.listTabs().find(tab => tab.id === original.tab.id)?.statusMessage)
      .toBe("Receipt callback delivered."));
    expect(original.sessions.applicationReceiver(session)).toBe(original.receiver);
    expect(original.errors).not.toHaveBeenCalled();
    await expect(original.enter(later, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "later" })))
      .resolves.toEqual({ recorded: "later" });
  } finally { receive.resolve(); await Promise.allSettled([action, callbackWork]); }
});

it.each(["acknowledgement", "missing receipt", "receipt lease", "receipt roots", "components", "consumer"])(
  "rejects waiting callbacks and actions without replay after %s failure", async fault => {
    const original = await fixture(), source = await original.original(2), queued = await original.original(2), independent = await original.original();
    const ready = deferred(), receive = deferred(), unknown = new Error("The reservation acknowledgement was lost.");
    const transact = original.journal.withTransaction.bind(original.journal);
    const reserve = original.requests.reserveSession.bind(original.requests);
    const reservations = vi.spyOn(original.requests, "reserveSession");
    if (fault === "missing receipt" || fault.startsWith("receipt ")) {
      reservations.mockImplementationOnce(async (...args) => {
        const result = await reserve(...args);
        ready.resolve();
        await receive.promise;
        if (fault === "missing receipt") return undefined;
        return fault === "receipt lease" ? { ...result!, leaseId: "application-session:changed" }
          : { ...result!, components: [digest("f")] };
      });
    } else {
      vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => {
        const result = await transact(change);
        ready.resolve();
        await receive.promise;
        if (fault === "acknowledgement") throw unknown;
        return result;
      });
    }
    const action = original.enter(source, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "extending" }));
    void action.catch(() => {});
    const callback = vi.fn();
    let callbackWork: Promise<unknown> | undefined, queuedAction: Promise<unknown> | undefined;
    try {
      await ready.promise;
      original.statusChanges.get(original.tab.id)!.emit("status", "running", "Must not be delivered.");
      callbackWork = Promise.resolve().then(() => original.requests.runSessionCallback(original.sessions, original.created[0]!, callback));
      void callbackWork.catch(() => {});
      queuedAction = original.enter(queued, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "queued" }));
      void queuedAction.catch(() => {});
      if (fault === "components" || fault === "consumer") await transact(state => {
        const lease = state.leases[original.receiver.leaseId]!;
        if (fault === "components") lease.components = [digest("f")];
        else lease.consumer = { ...lease.consumer, tabId: "different_tab" };
      });
      await original.enter(independent, () => original.sessions.executePluginAction(original.otherTab.id, "record", { index: "independent" }));
      expect(callback).not.toHaveBeenCalled();
      expect(original.errors).not.toHaveBeenCalled();
      receive.resolve();
      const outcomes = await Promise.allSettled([action, callbackWork, queuedAction]);
      expect(outcomes.map(outcome => outcome.status)).toEqual(["rejected", "rejected", "rejected"]);
      if (outcomes[0]!.status !== "rejected") throw new Error("The failed reservation must reject.");
      const reason = outcomes[0]!.reason;
      expect(outcomes.slice(1)).toEqual([{ status: "rejected", reason }, { status: "rejected", reason }]);
      if (fault === "acknowledgement") expect(reason).toBe(unknown);
      else expect(reason.message).toMatch(/consumer identity|dependencies changed|dependency allocation changed/);
      expect(callback).not.toHaveBeenCalled();
      expect(original.delivered.mock.calls).toEqual([["independent"]]);
      expect(reservations.mock.calls.filter(([, , allocationId]) => allocationId === original.receiver.allocationId)).toHaveLength(1);
      await vi.waitFor(() => expect(original.errors).toHaveBeenCalledOnce());
      expect(original.sessions.listTabs().find(tab => tab.id === original.tab.id)?.statusMessage).not.toBe("Must not be delivered.");
      expect(original.journal.readExisting(state => state.leases[original.receiver.leaseId])).toBeDefined();
      for (const request of [source, queued]) expect(original.journal.readExisting(state => state.leases[`ingress:${request.binding.requestId}`])).toBeDefined();
    } finally { receive.resolve(); await Promise.allSettled([action, callbackWork, queuedAction]); }
  },
);

it.each(["resolve", "reject"])("does not hold session preparation for a waiting callback's %s effect", async outcome => {
  const original = await fixture(), source = await original.original(2), later = await original.original(2), independent = await original.original();
  const ready = deferred(), receive = deferred(), started = deferred(), finish = deferred();
  const failure = new Error("Original callback effect failed.");
  const reserve = original.requests.reserveSession.bind(original.requests);
  vi.spyOn(original.requests, "reserveSession").mockImplementationOnce(async (...args) => {
    const result = await reserve(...args);
    ready.resolve();
    await receive.promise;
    return result;
  });
  const action = original.enter(source, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "extending" }));
  void action.catch(() => {});
  let callbackWork: Promise<string> | undefined, laterAction: Promise<unknown> | undefined;
  try {
    await ready.promise;
    callbackWork = Promise.resolve().then(() => original.requests.runSessionCallback(original.sessions, original.created[0]!, async () => {
      started.resolve();
      await finish.promise;
      if (outcome === "reject") throw failure;
      return "Original callback result.";
    }));
    void callbackWork.catch(() => {});
    receive.resolve();
    await started.promise;
    await expect(action).resolves.toEqual({ recorded: "extending" });
    laterAction = original.enter(later, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "later" }));
    void laterAction.catch(() => {});
    await vi.waitFor(() => expect(original.delivered).toHaveBeenCalledWith("later"));
    await expect(laterAction).resolves.toEqual({ recorded: "later" });
    await expect(original.requests.runSessionCallback(original.sessions, original.created[0]!, () => "Another callback."))
      .resolves.toBe("Another callback.");
    await original.enter(independent, () => original.sessions.executePluginAction(original.otherTab.id, "record", { index: "independent" }));
    finish.resolve();
    if (outcome === "reject") await expect(callbackWork).rejects.toBe(failure);
    else await expect(callbackWork).resolves.toBe("Original callback result.");
    const after = await original.original(2);
    await expect(original.enter(after, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "after callback" })))
      .resolves.toEqual({ recorded: "after callback" });
    expect(original.sessions.applicationReceiver(original.created[0]!)).toBe(original.receiver);
    expect(original.errors).not.toHaveBeenCalled();
  } finally { receive.resolve(); finish.resolve(); await Promise.allSettled([action, callbackWork, laterAction]); }
});

it("does not poison a queued reservation when a waiting callback throws synchronously", async () => {
  const original = await fixture(), source = await original.original(2), later = await original.original(2);
  const ready = deferred(), receive = deferred(), failure = new Error("The original callback threw.");
  const reserve = original.requests.reserveSession.bind(original.requests);
  vi.spyOn(original.requests, "reserveSession").mockImplementationOnce(async (...args) => {
    const result = await reserve(...args);
    ready.resolve();
    await receive.promise;
    return result;
  });
  const action = original.enter(source, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "extending" }));
  void action.catch(() => {});
  let callbackWork: Promise<unknown> | undefined, queuedAction: Promise<unknown> | undefined;
  try {
    await ready.promise;
    callbackWork = original.requests.runSessionCallback(original.sessions, original.created[0]!, () => { throw failure; });
    void callbackWork.catch(() => {});
    queuedAction = original.enter(later, () => original.sessions.executePluginAction(original.tab.id, "record", { index: "queued" }));
    void queuedAction.catch(() => {});
    receive.resolve();
    expect(await Promise.allSettled([action, callbackWork, queuedAction])).toEqual([
      { status: "fulfilled", value: { recorded: "extending" } },
      { status: "rejected", reason: failure },
      { status: "fulfilled", value: { recorded: "queued" } },
    ]);
    expect(original.sessions.applicationReceiver(original.created[0]!)).toBe(original.receiver);
    expect(original.errors).not.toHaveBeenCalled();
  } finally { receive.resolve(); await Promise.allSettled([action, callbackWork, queuedAction]); }
});

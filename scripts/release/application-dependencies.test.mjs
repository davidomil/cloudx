import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ApplicationDependencies, assertApplicationDependencyRequest, assertApplicationSessionDependency, readApplicationDependencyCommand } from "./application-dependencies.mjs";
import { ReleaseJournal, dependencyRoots } from "./journal.mjs";

const roots = [];
const digest = value => `sha256:${value.toString(16).padStart(64, "0")}`;
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "application-dependencies-"));
  roots.push(root);
  const journal = new ReleaseJournal(root);
  const ingressInstanceId = randomUUID(), ownerInstanceId = randomUUID();
  const launchRef = { operationId: "update", role: "web", allocationId: "original-web" };
  const selection = { hostInstanceId: "host", instanceId: ingressInstanceId, operationId: "update", generation: 2,
    manifestDigest: digest(1), web: { generation: 2, manifestDigest: digest(2), launchRef } };
  await journal.withTransaction(state => {
    state.operations.update = { id: "update", stage: "active", manifestDigest: selection.manifestDigest,
      manifest: { components: [{ digest: selection.manifestDigest }] }, ingressSelection: selection };
    state.bindings.unrelated = { retained: "original" };
  });
  async function request(kind = "http", components = [digest(3), digest(4)]) {
    const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId, hostInstanceId: "host",
      operationId: "update", generation: 2, manifestDigest: selection.manifestDigest,
      webGeneration: 2, webManifestDigest: selection.web.manifestDigest, launchRef,
      method: kind === "websocket" ? "GET" : "POST", target: kind === "websocket" ? "/ws/workspace" : "/api/tabs", kind };
    await journal.withTransaction(state => {
      state.leases[`ingress:${binding.requestId}`] = { kind: "ingress", components: [...components],
        consumer: { hostInstanceId: binding.hostInstanceId, ingressInstanceId, requestId: binding.requestId,
          operationId: binding.operationId, kind, launchRef, application: binding },
        retained: "source-metadata" };
    });
    return { binding, components: [...components] };
  }
  function session() {
    const allocationId = randomUUID();
    return { kind: "session", leaseId: `application-session:${allocationId}`, allocationId, ownerInstanceId,
      tabId: "original_tab", domains: ["sessions", "workspace"].map(domainId => ({ domainId, ownerInstanceId, generation: "1" })) };
  }
  function socket(receiver) {
    return { kind: "socket", leaseId: `ingress:${receiver.binding.requestId}`, ownerInstanceId: randomUUID(), allocationId: receiver.binding.requestId };
  }
  const engine = new ApplicationDependencies(journal);
  async function reserve(source, consumer = session()) {
    const lease = await engine.apply({ kind: "reserve-session", request: source, receiver: consumer });
    return { consumer, components: lease.components };
  }
  return { journal, engine, request, session, socket, reserve };
}

it("reserves and extends complete durable session roots without altering source allocations or unrelated records", async () => {
  const original = await fixture(), source = await original.request(), receiver = original.session();
  const result = await original.engine.apply(JSON.parse(JSON.stringify({ kind: "reserve-session", request: source, receiver })));
  expect(result).toEqual({ leaseId: receiver.leaseId, components: source.components });
  result.components.pop();
  expect(original.journal.readExisting(state => state.leases[receiver.leaseId].components)).toEqual(source.components);
  await original.journal.withTransaction(state => { state.leases[receiver.leaseId].retained = "receiver-metadata"; });
  const second = await original.request("http", [digest(5)]);
  await expect(original.engine.apply({ kind: "reserve-session", request: second, receiver })).resolves.toEqual({
    leaseId: receiver.leaseId, components: [digest(3), digest(4), digest(5)],
  });
  const reopened = new ReleaseJournal(original.journal.root);
  const state = await reopened.read();
  const { leaseId, ...consumer } = receiver;
  expect(state.leases[leaseId]).toMatchObject({ kind: "application-consumer", consumer, retained: "receiver-metadata" });
  expect(state.leases[`ingress:${source.binding.requestId}`].components).toEqual(source.components);
  expect(state.leases[`ingress:${second.binding.requestId}`].components).toEqual(second.components);
  expect(state.bindings.unrelated).toEqual({ retained: "original" });
  expect(dependencyRoots(state)).toEqual(new Set([digest(3), digest(4), digest(5)]));
});

it("refuses metadata-only cancellation before any transaction and keeps both original dependency leases held", async () => {
  const original = await fixture(), source = await original.request(), receiver = await original.reserve(source);
  const before = await original.journal.read(), writing = vi.spyOn(original.journal, "withTransaction");
  await expect(original.engine.apply({ kind: "cancel-unstarted-session", request: source, receiver })).rejects.toThrow(/local owner effect-exclusion/);
  expect(writing).not.toHaveBeenCalled();
  const state = await original.journal.read();
  expect(state).toEqual(before);
  expect(state.leases[receiver.consumer.leaseId].components).toEqual(source.components);
  expect(state.leases[`ingress:${source.binding.requestId}`].components).toEqual(source.components);
});

it.each(["request", "session", "both"])("receives socket roots from the complete %s source with fixed durable identities", async sending => {
  const original = await fixture(), source = await original.request(), receiver = await original.request("websocket", [digest(5)]);
  const session = await original.reserve(source), consumer = original.socket(receiver);
  const command = { kind: "receive-socket", receiver, consumer,
    sender: sending === "session" ? null : source, session: sending === "request" ? null : session };
  await expect(original.engine.apply(JSON.parse(JSON.stringify(command)))).resolves.toBeUndefined();
  const state = await original.journal.read();
  const { leaseId, ...identity } = consumer;
  expect(state.leases[leaseId]).toMatchObject({ components: [digest(3), digest(4), digest(5)], applicationReceiver: identity,
    retained: "source-metadata" });
  expect(state.leases[session.consumer.leaseId].components).toEqual(source.components);
  expect(state.leases[`ingress:${source.binding.requestId}`].components).toEqual(source.components);
});

it("uses the request roots when both sources exist but still validates the callback's complete identity", async () => {
  const original = await fixture(), source = await original.request(), callbackSource = await original.request("http", [digest(6)]);
  const session = await original.reserve(callbackSource), receiver = await original.request("websocket", [digest(5)]);
  await original.engine.apply({ kind: "receive-socket", receiver, consumer: original.socket(receiver), sender: source, session });
  expect(original.journal.readExisting(state => state.leases[`ingress:${receiver.binding.requestId}`].components))
    .toEqual([digest(3), digest(4), digest(5)]);
});

const requestChanges = {
  "missing source": (state, source) => { delete state.leases[`ingress:${source.binding.requestId}`]; },
  "wrong source kind": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].kind = "application-consumer"; },
  "changed nonce": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].consumer.application.nonce = randomUUID(); },
  "changed consumer host": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].consumer.hostInstanceId = "other"; },
  "changed consumer ingress": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].consumer.ingressInstanceId = randomUUID(); },
  "changed consumer request": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].consumer.requestId = randomUUID(); },
  "changed consumer operation": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].consumer.operationId = "other"; },
  "changed consumer kind": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].consumer.kind = "websocket"; },
  "changed consumer launch": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].consumer.launchRef.allocationId = "other"; },
  "lost component": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].components.pop(); },
  "unobserved added component": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].components.push(digest(8)); },
  "completion checkpoint": (state, source) => { state.leases[`ingress:${source.binding.requestId}`].applicationCompletion = { retained: true }; },
  "missing selection": state => { delete state.operations.update.ingressSelection; },
  ...Object.fromEntries(["hostInstanceId", "instanceId", "operationId", "generation", "manifestDigest"].map(field => [
    `changed selection ${field}`, state => { state.operations.update.ingressSelection[field] = field === "generation" ? 3 : "changed"; },
  ])),
  ...Object.fromEntries(["generation", "manifestDigest", "launchRef"].map(field => [
    `changed selected web ${field}`, state => { state.operations.update.ingressSelection.web[field] = field === "generation" ? 3 : "changed"; },
  ])),
};

it.each(Object.entries(requestChanges))("refuses %s in the actual transaction without allocating a receiver", async (_name, change) => {
  const original = await fixture(), source = await original.request(), receiver = original.session();
  await original.journal.withTransaction(state => change(state, source));
  const before = await original.journal.read();
  await expect(original.engine.apply({ kind: "reserve-session", request: source, receiver })).rejects.toThrow(/allocation|checkpointed/);
  expect(await original.journal.read()).toEqual(before);
});

it.each(["kind", "ownerInstanceId", "allocationId", "tabId", "domains", "components"])(
  "does not receive from a session after its durable %s changes", async field => {
    const original = await fixture(), source = await original.request(), receiver = await original.reserve(source);
    const socket = await original.request("websocket", [digest(5)]);
    await original.journal.withTransaction(state => {
      const lease = state.leases[receiver.consumer.leaseId];
      if (field === "kind") lease.kind = "ingress";
      else if (field === "components") lease.components.push(digest(5));
      else if (field === "domains") lease.consumer.domains[0].ownerInstanceId = randomUUID();
      else lease.consumer[field] = "changed";
    });
    const before = await original.journal.read();
    await expect(original.engine.apply({ kind: "receive-socket", receiver: socket, consumer: original.socket(socket), sender: null, session: receiver }))
      .rejects.toThrow(/custody|identity|dependencies/);
    expect(await original.journal.read()).toEqual(before);
  },
);

it("refuses an existing session allocation with a different complete identity", async () => {
  const original = await fixture(), source = await original.request(), receiver = await original.reserve(source);
  const changed = { ...receiver.consumer, tabId: "other_tab" };
  const before = await original.journal.read();
  await expect(original.engine.apply({ kind: "reserve-session", request: source, receiver: changed })).rejects.toThrow(/allocation changed/);
  expect(await original.journal.read()).toEqual(before);
});

it("refuses a changed socket owner without replacing its existing receiving identity", async () => {
  const original = await fixture(), source = await original.request(), receiver = await original.request("websocket");
  const consumer = original.socket(receiver);
  await original.engine.apply({ kind: "receive-socket", receiver, consumer, sender: source, session: null });
  const before = await original.journal.read();
  await expect(original.engine.apply({ kind: "receive-socket", receiver, consumer: { ...consumer, ownerInstanceId: randomUUID() },
    sender: source, session: null })).rejects.toThrow(/socket receiving allocation/);
  expect(await original.journal.read()).toEqual(before);
});

it("validates both callback and sender even when the sender supplies the roots", async () => {
  const original = await fixture(), source = await original.request(), receiver = await original.request("websocket");
  const session = await original.reserve(source);
  await original.journal.withTransaction(state => { state.leases[session.consumer.leaseId].consumer.tabId = "other_tab"; });
  const before = await original.journal.read();
  await expect(original.engine.apply({ kind: "receive-socket", receiver, consumer: original.socket(receiver), sender: source, session }))
    .rejects.toThrow(/custody/);
  expect(await original.journal.read()).toEqual(before);
});

it.each(["reserve-session", "receive-socket"])("rolls back %s when the complete union exceeds 256 components", async kind => {
  const original = await fixture(), source = await original.request("http", Array.from({ length: 256 }, (_value, index) => digest(index + 10)));
  const other = await original.request("websocket", [digest(9)]), receiver = original.session();
  let command;
  if (kind === "reserve-session") {
    await original.reserve(other, receiver);
    command = { kind, request: source, receiver };
  } else command = { kind, receiver: other, consumer: original.socket(other), sender: source, session: null };
  const before = await original.journal.read();
  await expect(original.engine.apply(command)).rejects.toThrow(/bounded.*roots/);
  expect(await original.journal.read()).toEqual(before);
});

it("reads current source selection after a queued durable journal transaction, not a saved state", async () => {
  const original = await fixture(), source = await original.request(), receiver = original.session();
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const changing = original.journal.withTransaction(async state => {
    entered(); await held; state.operations.update.ingressSelection.instanceId = randomUUID();
  });
  await started;
  const applying = original.engine.apply({ kind: "reserve-session", request: source, receiver });
  release();
  await changing;
  await expect(applying).rejects.toThrow(/allocation changed/);
  expect(original.journal.readExisting(state => state.leases[receiver.leaseId])).toBeUndefined();
});

it("refuses a stale concurrent socket snapshot without trimming or retrying the first sender's receiving roots", async () => {
  const original = await fixture(), first = await original.request(), second = await original.request("http", [digest(6)]);
  const receiver = await original.request("websocket", [digest(5)]), consumer = original.socket(receiver);
  const writing = vi.spyOn(original.journal, "withTransaction");
  await original.engine.apply({ kind: "receive-socket", receiver, consumer, sender: first, session: null });
  const before = await original.journal.read();
  await expect(original.engine.apply({ kind: "receive-socket", receiver, consumer, sender: second, session: null }))
    .rejects.toThrow(/allocation changed/);
  expect(writing).toHaveBeenCalledTimes(2);
  expect(await original.journal.read()).toEqual(before);
  expect(before.leases[consumer.leaseId].components).toEqual([digest(3), digest(4), digest(5)]);
  expect(before.leases[`ingress:${second.binding.requestId}`].components).toEqual(second.components);
});

it("detaches command data before waiting and never exposes mutable journal roots in its result", async () => {
  const original = await fixture(), source = await original.request(), receiver = original.session();
  const expected = structuredClone(receiver), command = { kind: "reserve-session", request: source, receiver };
  const applying = original.engine.apply(command);
  command.receiver.tabId = "changed_after_submission";
  command.request.components.pop();
  const result = await applying;
  expect(result.components).toHaveLength(2);
  expect(original.journal.readExisting(state => state.leases[expected.leaseId].consumer.tabId)).toBe(expected.tabId);
});

it("propagates an unknown committed reservation outcome without retrying or clearing either lease", async () => {
  const original = await fixture(), source = await original.request(), receiver = original.session();
  const apply = original.journal.withTransaction.bind(original.journal), unknown = new Error("Original commit acknowledgement was lost.");
  const writing = vi.spyOn(original.journal, "withTransaction").mockImplementationOnce(async change => { await apply(change); throw unknown; });
  await expect(original.engine.apply({ kind: "reserve-session", request: source, receiver })).rejects.toBe(unknown);
  expect(writing).toHaveBeenCalledOnce();
  expect(original.journal.readExisting(state => state.leases[receiver.leaseId].components)).toEqual(source.components);
  expect(original.journal.readExisting(state => state.leases[`ingress:${source.binding.requestId}`].components)).toEqual(source.components);
});

it("requires a real transaction writer instead of accepting a success callback", () => {
  expect(() => new ApplicationDependencies({ apply: () => ({ leaseId: "invented", components: [] }) })).toThrow(/writer is unavailable/);
});

it("exports fixed pure assertions that validate snapshots without changing state", async () => {
  const original = await fixture(), source = await original.request(), receiver = await original.reserve(source);
  const state = await original.journal.read(), before = JSON.parse(JSON.stringify(state));
  expect(assertApplicationDependencyRequest(state, source)).toBe(state.leases[`ingress:${source.binding.requestId}`]);
  expect(assertApplicationSessionDependency(state, receiver)).toBe(state.leases[receiver.consumer.leaseId]);
  expect(state).toEqual(before);
});

it("checks current prevalidated bindings without wire re-encoding while command inputs still validate their wire binding", async () => {
  const original = await fixture(), source = await original.request(), receiver = original.session();
  const state = await original.journal.read(), encoding = vi.spyOn(Buffer, "from");
  expect(assertApplicationDependencyRequest(state, source)).toBe(state.leases[`ingress:${source.binding.requestId}`]);
  expect(encoding).not.toHaveBeenCalled();
  readApplicationDependencyCommand({ kind: "reserve-session", request: source, receiver });
  expect(encoding).toHaveBeenCalled();
});

it.each(["application-root", "original-root", `sha256:${"g".repeat(64)}`])(
  "rejects the non-manifest root %s even when lease data and the request snapshot agree", async component => {
    const original = await fixture(), source = await original.request();
    const before = await original.journal.read(), state = JSON.parse(JSON.stringify(before));
    const invalid = { ...source, components: [component] };
    state.leases[`ingress:${source.binding.requestId}`].components = invalid.components;
    const writing = vi.spyOn(original.journal, "withTransaction");
    expect(() => assertApplicationDependencyRequest(state, invalid)).toThrow(/bounded.*roots/);
    await expect(original.engine.apply({ kind: "reserve-session", request: invalid, receiver: original.session() })).rejects.toThrow(/bounded.*roots/);
    expect(writing).not.toHaveBeenCalled();
    expect(await original.journal.read()).toEqual(before);
  },
);

const malformedCommands = {
  "unknown operation": command => { command.kind = "edit-state"; },
  "caller reducer": command => { command.reduce = () => {}; },
  "caller state edits": command => { command.edits = { leases: {} }; },
  "undefined field": command => { command.extra = undefined; },
  "missing binding": command => { delete command.request.binding; },
  "extra binding field": command => { command.request.binding.extra = true; },
  "missing roots": command => { delete command.request.components; },
  "empty roots": command => { command.request.components = []; },
  "duplicate roots": command => { command.request.components.push(command.request.components[0]); },
  "invalid root": command => { command.request.components[0] = "not-a-component-digest"; },
  "too many roots": command => { command.request.components = Array.from({ length: 257 }, (_value, index) => digest(index)); },
  "wrong lease prefix": command => { command.receiver.leaseId = `ingress:${command.receiver.allocationId}`; },
  "wrong receiver kind": command => { command.receiver.kind = "socket"; },
  "missing tab": command => { delete command.receiver.tabId; },
  "invalid tab": command => { command.receiver.tabId = "../changed"; },
  "missing domains": command => { delete command.receiver.domains; },
  "duplicate domain": command => { command.receiver.domains[1] = { ...command.receiver.domains[0] }; },
  "unknown domain": command => { command.receiver.domains[0].domainId = "invented"; },
  "mixed domain owners": command => { command.receiver.domains[0].ownerInstanceId = "changed"; },
  "mixed domain generations": command => { command.receiver.domains[0].generation = "changed"; },
  "extra domain field": command => { command.receiver.domains[0].extra = true; },
  "unbounded command": command => { command.extra = "x".repeat(64 * 1024); },
};

it.each(Object.entries(malformedCommands))("rejects %s before entering the original journal writer", async (_name, change) => {
  const original = await fixture(), source = await original.request(), receiver = original.session();
  const command = { kind: "reserve-session", request: source, receiver };
  change(command);
  const writing = vi.spyOn(original.journal, "withTransaction");
  await expect(original.engine.apply(command)).rejects.toThrow();
  expect(writing).not.toHaveBeenCalled();
});

it.each([null, undefined, () => {}, [], "reserve-session", { kind: "receive-socket" }, { kind: "cancel-unstarted-session" }])(
  "rejects an incomplete or non-data command %j", value => { expect(() => readApplicationDependencyCommand(value)).toThrow(); },
);

it.each(["no source", "non-socket request", "wrong allocation", "missing sender", "missing session"])(
  "refuses socket command with %s before any durable write", async change => {
    const original = await fixture(), source = await original.request(), receiver = await original.request("websocket");
    const command = { kind: "receive-socket", receiver, consumer: original.socket(receiver), sender: source, session: null };
    if (change === "no source") command.sender = null;
    if (change === "non-socket request") command.receiver = source;
    if (change === "wrong allocation") command.consumer.allocationId = randomUUID();
    if (change === "missing sender") delete command.sender;
    if (change === "missing session") delete command.session;
    const writing = vi.spyOn(original.journal, "withTransaction");
    await expect(original.engine.apply(command)).rejects.toThrow();
    expect(writing).not.toHaveBeenCalled();
  },
);

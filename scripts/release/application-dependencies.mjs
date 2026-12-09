import { isDeepStrictEqual } from "node:util";
import { assert, digestPattern } from "./manifest.mjs";
import { applicationRequestHeader, assertApplicationConsumers, readApplicationRequest } from "./application-request.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const bounded = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const closed = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join() === [...keys].sort().join();

function assertComponents(components) {
  assert(Array.isArray(components) && components.length > 0 && components.length <= 256 &&
    components.every(root => typeof root === "string" && digestPattern.test(root)) &&
    new Set(components).size === components.length,
  "Complete bounded original application dependency roots are required.");
}

function assertRequestSnapshot(request) {
  assert(closed(request, ["binding", "components"]), "The original application dependency request snapshot is required.");
  assertComponents(request.components);
}

function assertRequest(request) {
  assertRequestSnapshot(request);
  readApplicationRequest([applicationRequestHeader, Buffer.from(JSON.stringify(request.binding)).toString("base64url")]);
}

function assertConsumer(consumer, kind) {
  assert(closed(consumer, kind === "session"
    ? ["kind", "leaseId", "ownerInstanceId", "allocationId", "tabId", "domains"]
    : ["kind", "leaseId", "ownerInstanceId", "allocationId"]) &&
    consumer.kind === kind && [consumer.ownerInstanceId, consumer.allocationId].every(value => typeof value === "string" && uuid.test(value)) &&
    consumer.leaseId === `${kind === "session" ? "application-session" : "ingress"}:${consumer.allocationId}`,
  "The complete original application receiving consumer identity is required.");
  if (kind === "socket") return;
  assert(typeof consumer.tabId === "string" && consumer.tabId.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(consumer.tabId) &&
    Array.isArray(consumer.domains) && consumer.domains.length === 2 && consumer.domains.every(domain =>
      closed(domain, ["domainId", "ownerInstanceId", "generation"]) && ["workspace", "sessions"].includes(domain.domainId) &&
      bounded(domain.ownerInstanceId) && bounded(domain.generation)) &&
    new Set(consumer.domains.map(domain => domain.domainId)).size === 2 &&
    consumer.domains.every(domain => domain.ownerInstanceId === consumer.domains[0].ownerInstanceId && domain.generation === consumer.domains[0].generation),
  "The original session tab and both current domain identities are required.");
}

function assertSession(receiver) {
  assert(closed(receiver, ["consumer", "components"]), "The original session dependency snapshot is required.");
  assertConsumer(receiver.consumer, "session");
  assertComponents(receiver.components);
}

export function readApplicationDependencyCommand(value) {
  const encoded = JSON.stringify(value);
  assert(typeof encoded === "string" && Buffer.byteLength(encoded) <= 64 * 1024,
    "A bounded serializable original application dependency command is required.");
  const command = JSON.parse(encoded);
  assert(isDeepStrictEqual(command, value), "Only serializable original application dependency command data is accepted.");
  if (["begin-account-deletion", "settle-account-deletion"].includes(command?.kind)) {
    assert(closed(command, ["kind", "mutation", "before", ...(command.kind === "settle-account-deletion" ? ["checkpoint"] : [])]) &&
      closed(command.mutation, ["mutationId", "accountId", "storeId", "lifecycleInstanceId"]) &&
      [command.mutation.mutationId, command.mutation.storeId, command.mutation.lifecycleInstanceId].every(value => typeof value === "string" && uuid.test(value)) &&
      typeof command.mutation.accountId === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(command.mutation.accountId) &&
      typeof command.before === "string" && digestPattern.test(command.before),
    "A closed original owned-account deletion scope is required.");
    if (command.kind === "settle-account-deletion")
      assert(closed(command.checkpoint, ["documentDigest", "effectDigest"]) &&
        Object.values(command.checkpoint).every(value => typeof value === "string" && digestPattern.test(value)),
      "The original deletion effect and account document checkpoints are required.");
  } else if (command?.kind === "reserve-session") {
    assert(closed(command, ["kind", "request", "receiver"]), "A closed reserve-session command is required.");
    assertRequest(command.request);
    assertConsumer(command.receiver, "session");
  } else if (command?.kind === "cancel-unstarted-session") {
    assert(closed(command, ["kind", "request", "receiver"]), "A closed cancel-unstarted-session command is required.");
    assertRequest(command.request);
    assertSession(command.receiver);
  } else {
    assert(command?.kind === "receive-socket" && closed(command, ["kind", "receiver", "consumer", "sender", "session"]),
      "A closed original application dependency command is required.");
    assertRequest(command.receiver);
    assertConsumer(command.consumer, "socket");
    assert(command.receiver.binding.kind === "websocket" && command.consumer.allocationId === command.receiver.binding.requestId &&
      (command.sender !== null || command.session !== null), "The original socket request and sending allocation are required.");
    if (command.sender !== null) assertRequest(command.sender);
    if (command.session !== null) assertSession(command.session);
  }
  return command;
}

export function assertApplicationDependencyRequest(state, validatedRequest) {
  assertRequestSnapshot(validatedRequest);
  const { binding, components } = validatedRequest;
  const selected = state.operations[binding.operationId]?.ingressSelection;
  const lease = state.leases[`ingress:${binding.requestId}`];
  assert(lease?.kind === "ingress" && isDeepStrictEqual(lease.consumer?.application, binding) &&
    lease.consumer.hostInstanceId === binding.hostInstanceId && lease.consumer.ingressInstanceId === binding.ingressInstanceId &&
    lease.consumer.requestId === binding.requestId && lease.consumer.operationId === binding.operationId &&
    lease.consumer.kind === binding.kind && isDeepStrictEqual(lease.consumer.launchRef, binding.launchRef) &&
    selected?.hostInstanceId === binding.hostInstanceId && selected.instanceId === binding.ingressInstanceId &&
    selected.operationId === binding.operationId && selected.generation === binding.generation && selected.manifestDigest === binding.manifestDigest &&
    selected.web?.generation === binding.webGeneration && selected.web.manifestDigest === binding.webManifestDigest &&
    isDeepStrictEqual(selected.web.launchRef, binding.launchRef) && isDeepStrictEqual(lease.components, components),
  "Original application dependency allocation changed or its complete roots are unavailable.");
  return lease;
}

export function assertApplicationSessionDependency(state, receiver) {
  assertSession(receiver);
  const { leaseId, ...consumer } = receiver.consumer;
  const lease = state.leases[leaseId];
  assert(lease?.kind === "application-consumer" && isDeepStrictEqual(lease.consumer, consumer) &&
    isDeepStrictEqual(lease.components, receiver.components),
  "Original session consumer identity or receiving custody dependencies changed or are incomplete.");
  assertApplicationConsumers(state, [receiver.consumer], receiver.components);
  return lease;
}

function combinedComponents(...groups) {
  const components = [...new Set(groups.flat())].sort();
  assertComponents(components);
  return components;
}

function writableRequest(state, request) {
  const lease = assertApplicationDependencyRequest(state, request);
  assert(!lease.applicationCompletion, "Original application completion has already been checkpointed.");
  return lease;
}

export class ApplicationDependencies {
  #journal;

  constructor(journal) {
    assert(typeof journal?.withTransaction === "function", "Original application receiving writer is unavailable.");
    this.#journal = journal;
  }

  assertJournal(journal) {
    assert(this.#journal === journal, "The original application dependency journal is required.");
  }

  async apply(value) {
    const command = readApplicationDependencyCommand(value);
    assert(!command.kind.endsWith("account-deletion"), "Account deletion requires the original installation credential dispatcher.");
    assert(command.kind !== "cancel-unstarted-session",
      "Original unstarted-session cancellation requires actual local owner effect-exclusion; retain all receiving roots.");
    let reservation;
    await this.#journal.withTransaction(state => {
      if (command.kind === "reserve-session") {
        const source = writableRequest(state, command.request);
        const { leaseId, ...consumer } = command.receiver;
        const existing = state.leases[leaseId];
        assert(!existing || existing.kind === "application-consumer" && isDeepStrictEqual(existing.consumer, consumer),
          "Original session receiving allocation changed.");
        if (existing) assertComponents(existing.components);
        const components = combinedComponents(existing?.components ?? [], source.components);
        state.leases[leaseId] = { ...existing, kind: "application-consumer", components, consumer };
        reservation = { leaseId, components: [...components] };
        return;
      }
      const target = writableRequest(state, command.receiver);
      const sender = command.sender && writableRequest(state, command.sender);
      const session = command.session && assertApplicationSessionDependency(state, command.session);
      const { leaseId, ...consumer } = command.consumer;
      assert(!target.applicationReceiver || isDeepStrictEqual(target.applicationReceiver, consumer),
        "Original socket receiving allocation changed.");
      const components = combinedComponents(target.components, (sender || session).components);
      target.components = components;
      target.applicationReceiver = consumer;
      return undefined;
    });
    return reservation;
  }
}

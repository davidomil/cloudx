import { assert, canonicalJson } from "./manifest.mjs";

export const applicationRequestHeader = "x-cloudx-ingress-request";

const ownershipReadTarget = "/api/tabs/:tabId/ownership";
const routineReadTargets = new Set(["/api/health", "/api/config", "/api/workspace", ownershipReadTarget]);

export function isRoutineApplicationReadTarget(target) {
  return routineReadTargets.has(target);
}

export function routineApplicationReadTarget({ method, target, kind }) {
  if (kind !== "http" || method !== "GET" || typeof target !== "string" || target.length > 4096) return;
  if (target !== ownershipReadTarget && isRoutineApplicationReadTarget(target)) return target;
  if (target.match(/^\/api\/tabs\/[A-Za-z0-9_-]+\/ownership$/)?.[0] === target) return ownershipReadTarget;
}

export function isRoutineApplicationRead(binding) {
  return routineApplicationReadTarget(binding) !== undefined;
}

export function readApplicationCompletion(value, action) {
  const receiving = ["ordinary-application", "routine-read"].includes(value?.producer);
  assert(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join() === (action === "prepare" ? "binding,challenge" : receiving ? "binding,challenge,consumers,offerId,producer" : "binding,challenge,offerId,producer") &&
    typeof value.challenge === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.challenge),
  "A bounded original application completion challenge is required.");
  readApplicationRequest([applicationRequestHeader, Buffer.from(canonicalJson(value.binding)).toString("base64url")]);
  if (action === "ack") assert(["workspace-persist", "ordinary-application", "routine-read"].includes(value.producer) &&
    typeof value.offerId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.offerId),
  "The original application completion offer is required.");
  if (action === "ack" && receiving) readConsumers(value.consumers);
  if (action === "ack" && value.producer === "routine-read") assert(isRoutineApplicationRead(value.binding),
    "The original routine read invocation is required.");
  return value;
}

function readConsumers(consumers) {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  assert(Array.isArray(consumers) && consumers.length <= 64 && consumers.every(consumer =>
    consumer && Object.keys(consumer).sort().join() === (consumer.kind === "session"
      ? "allocationId,domains,kind,leaseId,ownerInstanceId,tabId" : "allocationId,kind,leaseId,ownerInstanceId") &&
    ["session", "socket"].includes(consumer.kind) &&
    [consumer.ownerInstanceId, consumer.allocationId].every(id => typeof id === "string" && uuid.test(id)) &&
    consumer.leaseId === `${consumer.kind === "session" ? "application-session" : "ingress"}:${consumer.allocationId}` &&
    (consumer.kind === "socket" || hasSessionIdentity(consumer))) &&
    new Set(consumers.map(consumer => consumer.leaseId)).size === consumers.length,
  "Bounded original application receiving allocations are required.");
}

function hasSessionIdentity(consumer) {
  const bounded = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
  const domains = consumer.domains;
  return typeof consumer.tabId === "string" && consumer.tabId.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(consumer.tabId) &&
    Array.isArray(domains) && domains.length === 2 && domains.every(domain =>
      domain && Object.keys(domain).sort().join() === "domainId,generation,ownerInstanceId" &&
      ["sessions", "workspace"].includes(domain.domainId) && bounded(domain.ownerInstanceId) && bounded(domain.generation)) &&
    new Set(domains.map(domain => domain.domainId)).size === 2 &&
    domains.every(domain => domain.ownerInstanceId === domains[0].ownerInstanceId && domain.generation === domains[0].generation);
}

/** Receiving roots must already exist in the same writer transaction as retirement. */
export function assertApplicationConsumers(state, consumers, components) {
  readConsumers(consumers);
  assert(Array.isArray(components) && components.length > 0 && components.length <= 256,
    "The original application dependency roots are required.");
  for (const consumer of consumers) {
    const lease = state.leases[consumer.leaseId];
    const identity = consumer.kind === "session" ? lease?.consumer : lease?.applicationReceiver;
    const { leaseId: _leaseId, ...expectedIdentity } = consumer;
    assert(lease?.kind === (consumer.kind === "session" ? "application-consumer" : "ingress") &&
      identity?.kind === consumer.kind &&
      canonicalJson(identity) === canonicalJson(expectedIdentity) &&
      Array.isArray(lease.components) && components.every(root => lease.components.includes(root)),
    "Original application receiving custody changed or has incomplete dependency roots.");
  }
}

/** Correlation on the trusted private transport, never an application settlement receipt. */
export function readApplicationRequest(raw) {
  const values = raw.filter((_value, i) => i % 2 && raw[i - 1].toLowerCase() === applicationRequestHeader);
  assert(values.length === 1 && values[0].length <= 16384, "One bounded original ingress request is required.");
  assert(Buffer.from(values[0], "base64url").toString("base64url") === values[0],
    "Original ingress request encoding changed.");
  const value = JSON.parse(Buffer.from(values[0], "base64url").toString("utf8"));
  assert(value && Object.keys(value).sort().join() ===
    "generation,hostInstanceId,ingressInstanceId,kind,launchRef,manifestDigest,method,nonce,operationId,requestId,target,webGeneration,webManifestDigest" &&
    [value.requestId, value.nonce, value.ingressInstanceId].every(id => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) &&
    [value.hostInstanceId, value.operationId].every(id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) &&
    Number.isSafeInteger(value.generation) && value.generation > 0 &&
    typeof value.manifestDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(value.manifestDigest) &&
    Number.isSafeInteger(value.webGeneration) && value.webGeneration > 0 &&
    typeof value.webManifestDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(value.webManifestDigest) &&
    typeof value.method === "string" && /^[A-Z]{1,20}$/.test(value.method) &&
    typeof value.target === "string" && value.target.startsWith("/") && value.target.length <= 4096 &&
    ["http", "websocket"].includes(value.kind) && value.launchRef?.role === "web" &&
    Object.keys(value.launchRef).sort().join() === "allocationId,operationId,role" &&
    [value.launchRef.operationId, value.launchRef.allocationId].every(id => typeof id === "string" && id.length > 0 && id.length <= 128),
  "Invalid original ingress application allocation.");
  return value;
}

export function assertApplicationRequest(journal, request, web) {
  const binding = readApplicationRequest(request.rawHeaders);
  assert(binding.method === request.method && binding.target === request.url &&
    String(binding.webGeneration) === web.generation &&
    binding.webManifestDigest.replace(/^sha256:/, "") === web.manifestDigest &&
    binding.kind === (request.rawHeaders.some((v, i) => !(i % 2) && v.toLowerCase() === "upgrade") ? "websocket" : "http"),
  "Original ingress request does not match this application invocation.");
  journal.readExisting(state => {
    const lease = state.leases[`ingress:${binding.requestId}`];
    const selected = state.operations[binding.operationId]?.ingressSelection;
    assert(lease?.kind === "ingress" &&
      canonicalJson(lease.consumer.application) === canonicalJson(binding) &&
      lease.consumer.hostInstanceId === binding.hostInstanceId &&
      lease.consumer.ingressInstanceId === binding.ingressInstanceId &&
      lease.consumer.requestId === binding.requestId &&
      selected?.hostInstanceId === binding.hostInstanceId && selected.instanceId === binding.ingressInstanceId &&
      selected.operationId === binding.operationId && selected.generation === binding.generation &&
      selected.manifestDigest === binding.manifestDigest &&
      selected.web.generation === binding.webGeneration && selected.web.manifestDigest === binding.webManifestDigest &&
      canonicalJson(selected.web.launchRef) === canonicalJson(binding.launchRef),
    "Original ingress application allocation is missing or changed.");
  });
  Object.freeze(binding.launchRef);
  return Object.freeze(binding);
}

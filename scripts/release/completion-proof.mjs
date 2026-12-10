import { assert, canonicalJson, digestPattern } from "./manifest.mjs";

const verified = new WeakSet();
const uuid = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const identifier = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(value) &&
  !["__proto__", "constructor", "prototype"].includes(value);
const record = (value) =>
  value !== null &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype;

export function validateExecutionIdentity(execution) {
  const owner = execution?.owner;
  const ownerKeys =
    owner?.kind === "forge"
      ? ["kind", "workerId", "attemptId", "tabId"]
      : owner?.kind === "installation"
        ? ["kind", "hostInstanceId", "operationId", "attemptId"]
        : owner?.kind === "service"
          ? [
              "kind",
              "serviceId",
              "lifecycleInstanceId",
              "lifecycleGeneration",
              "taskId",
              "voiceRequestId",
              ...(owner.serviceId === "voice-planner" ? ["attemptId"] : []),
            ]
          : [];
  assert(
    record(execution) &&
      uuid(execution.executionId) &&
      uuid(execution.bootId) &&
      typeof execution.pidNamespace === "string" &&
      /^pid:\[\d+\]$/.test(execution.pidNamespace) &&
      Object.keys(execution).sort().join() ===
        ["bootId", "executionId", "owner", "pidNamespace"].sort().join() &&
      record(owner) &&
      ownerKeys.length > 0 &&
      Object.keys(owner).sort().join() === [...ownerKeys].sort().join() &&
      ownerKeys.every((key) => identifier(owner[key])) &&
      (owner.kind !== "installation" ||
        (uuid(owner.hostInstanceId) && uuid(owner.attemptId))) &&
      (owner.kind !== "service" ||
        ((owner.serviceId === "voice-context" ||
          (owner.serviceId === "voice-planner" && uuid(owner.attemptId))) &&
          uuid(owner.lifecycleInstanceId) &&
          uuid(owner.taskId) &&
          uuid(owner.voiceRequestId) &&
          /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(
            owner.lifecycleGeneration,
          ))),
    "A complete exact execution binding is required for settlement.",
  );
  assert(
    Buffer.byteLength(canonicalJson(execution)) <= 3072,
    "Execution identity exceeds its metadata budget.",
  );
  return structuredClone(execution);
}

function validateScope(scope) {
  assert(
    record(scope) &&
      ["execution", "preparation", "writer-handoff"].includes(scope.purpose) &&
      identifier(scope.resourceId) &&
      Number.isSafeInteger(scope.revision) &&
      scope.revision >= 0 &&
      (scope.attempt === undefined || uuid(scope.attempt)) &&
      (scope.manifestDigest === undefined ||
        (typeof scope.manifestDigest === "string" &&
          digestPattern.test(scope.manifestDigest))),
    "A complete exact execution binding is required for settlement.",
  );
  validateExecutionIdentity(scope.execution);
  assert(
    Buffer.byteLength(canonicalJson(scope)) <= 4096,
    "Settlement scope exceeds its metadata budget.",
  );
}

function freeze(value) {
  for (const child of Object.values(value))
    if (child && typeof child === "object") freeze(child);
  return Object.freeze(value);
}

/** The installed authority must verify manager-owned supervision and writer evidence. */
export async function verifySettlement(authority, expected, receiptRef) {
  assert(
    typeof authority?.verifySettlement === "function",
    "A trusted completion authority is required; parent exit is not descendant completion.",
  );
  validateScope(expected);
  assert(
    identifier(receiptRef),
    "A bounded settlement receipt reference is required.",
  );
  const requested = structuredClone(expected);
  const proof = await authority.verifySettlement({
    scope: structuredClone(requested),
    receiptRef,
  });
  assert(
    record(proof) &&
      record(proof.scope) &&
      proof.receiptId === receiptRef &&
      canonicalJson(proof.scope) === canonicalJson(requested),
    "The authoritative settlement receipt does not match the requested owner and revision.",
  );
  assert(
    ["completed", "not-dispatched", "tree-fenced"].includes(proof.outcome),
    "The authority has not confirmed descendant completion or a tree fence.",
  );
  if (requested.purpose === "writer-handoff")
    assert(
      proof.outcome === "tree-fenced" &&
        proof.admissionClosed === true &&
        proof.effectsSettled === true &&
        proof.writerLeaseReleased === true,
      "The authority has not confirmed writer admission, settled effects and lease release.",
    );
  const serviceExecution =
    requested.purpose === "execution" &&
    requested.execution.owner.kind === "service";
  if (serviceExecution)
    assert(
      proof.admissionClosed === true &&
        proof.effectsSettled === true &&
        proof.writerLeaseReleased === true,
      "The authority has not confirmed service effects and writer lease release.",
    );
  const result = freeze({
    receiptId: proof.receiptId,
    scope: requested,
    outcome: proof.outcome,
    ...(requested.purpose === "writer-handoff"
      ? {
          admissionClosed: true,
          effectsSettled: true,
          writerLeaseReleased: true,
        }
      : {}),
    ...(serviceExecution
      ? {
          admissionClosed: true,
          effectsSettled: true,
          writerLeaseReleased: true,
        }
      : {}),
  });
  verified.add(result);
  return result;
}

export const isVerifiedSettlement = (value) => verified.has(value);

export function requireVerifiedSettlement(proof, expected) {
  assert(
    isVerifiedSettlement(proof),
    "A trusted verified settlement is required; caller completion flags are not evidence.",
  );
  validateScope(expected);
  assert(
    canonicalJson(proof.scope) === canonicalJson(expected),
    "The verified settlement does not match the current owner and revision.",
  );
  return proof.receiptId;
}

/** Call inside the same owner transaction that releases the protected resource. */
export function consumeSettlement(state, proof, expected) {
  const receiptId = requireVerifiedSettlement(proof, expected);
  assert(
    record(state.consumedSettlements) &&
      !Object.hasOwn(state.consumedSettlements, receiptId),
    "The settlement receipt was already consumed or its durable ledger is unavailable.",
  );
  state.consumedSettlements[receiptId] = structuredClone(expected);
  return receiptId;
}

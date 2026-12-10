import { isDeepStrictEqual } from "node:util";
import { assert, canonicalJson, digestPattern } from "./manifest.mjs";
import { validateExecutionIdentity } from "./completion-proof.mjs";
import { readCredentialMutationCommand } from "./credential-mutations.mjs";

export const plannerLimits = Object.freeze({ children: 128, allocationBytes: 2 * 1024 * 1024, custodyBytes: 16 * 1024 * 1024, allocations: 1024 });
export const plannerCommandKinds = Object.freeze(["reserve-planner-source", "publish-planner-source", "begin-planner-preparation"]);
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const closed = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).sort().join() === [...keys].sort().join();
const bytes = value => Buffer.byteLength(canonicalJson(value));

export function readPlannerSource(source) {
  assert(closed(source, ["kind", "providerId", "accountId", "sourceId", "principalId", "credentialRevision", "sourceRevision", "storeId", "lifecycleInstanceId", "lifecycleGeneration", "manifestDigest"]) &&
    source.kind === "owned-api-key-generation" && source.providerId === "claude" &&
    typeof source.accountId === "string" && /^claude-[a-z0-9-]{1,56}$/.test(source.accountId) &&
    [source.credentialRevision, source.storeId, source.lifecycleInstanceId].every(uuid) &&
    source.sourceId === `api-key-source:${source.credentialRevision}` && source.principalId === `api-key-generation:${source.credentialRevision}` &&
    typeof source.lifecycleGeneration === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(source.lifecycleGeneration) &&
    [source.sourceRevision, source.manifestDigest].every(value => typeof value === "string" && digestPattern.test(value)),
  "The exact originally owned API-key-generation source is required; it is not provider or history authority.");
  return structuredClone(source);
}

function operation(value) {
  assert(closed(value, ["kind", "model", "promptDigest", "schemaDigest"]) && value.kind === "voice-plan" &&
    typeof value.model === "string" && value.model.length > 0 && value.model.length <= 128 && !/[\0-\x1f]/u.test(value.model) &&
    [value.promptDigest, value.schemaDigest].every(value => typeof value === "string" && digestPattern.test(value)),
  "An exact immutable ordinary planner operation is required.");
}

export function readPlannerCommand(value) {
  const encoded = JSON.stringify(value);
  assert(typeof encoded === "string" && Buffer.byteLength(encoded) <= 65536, "Planner command exceeds its metadata capacity.");
  const command = JSON.parse(encoded);
  assert(isDeepStrictEqual(value, command) && plannerCommandKinds.includes(command?.kind), "A dedicated original planner command is required.");
  if (command.kind === "reserve-planner-source") {
    assert(closed(command, ["kind", "mutation", "before"]), "The exact original fresh source reservation is required.");
    const intent = readCredentialMutationCommand({ ...command, kind: "begin-credential-mutation" });
    assert(intent.mutation.purpose === "create-api-key" && intent.mutation.providerId === "claude", "Reserve only an originally owned fresh Claude key source.");
  } else if (command.kind === "publish-planner-source") {
    assert(closed(command, ["kind", "mutationId", "documentDigest"]) && uuid(command.mutationId) &&
      typeof command.documentDigest === "string" && digestPattern.test(command.documentDigest), "Original source publication requires its creation and document checkpoint.");
  } else {
    assert(closed(command, ["kind", "preparationId", "source", "execution", "operation"]) && uuid(command.preparationId), "Original planner preparation requires an exact allocation.");
    const source = readPlannerSource(command.source);
    const execution = validateExecutionIdentity(command.execution);
    assert(execution.owner.kind === "service" && execution.owner.serviceId === "voice-planner" &&
      execution.owner.lifecycleInstanceId === source.lifecycleInstanceId && execution.owner.lifecycleGeneration === source.lifecycleGeneration,
    "The original planner request and credential source must belong to the same lifecycle.");
    operation(command.operation);
  }
  return command;
}

export function readPlannerResult(value, command) {
  if (command.kind === "reserve-planner-source") {
    assert(closed(value, ["stage", "mutationId"]) && value.stage === "source-reserved" && value.mutationId === command.mutation.mutationId,
      "The exact original pre-effect source reservation is required.");
    return value;
  }
  assert(command.kind === "publish-planner-source"
    ? closed(value, ["stage", "source"]) && value.stage === "source-retained"
    : closed(value, ["stage", "preparationId", "source", "execution", "operation"]) && value.stage === "preparation-begun" &&
      value.preparationId === command.preparationId && isDeepStrictEqual(value.execution, command.execution) && isDeepStrictEqual(value.operation, command.operation),
  "The exact original planner stage acknowledgement is required.");
  const source = readPlannerSource(value.source);
  assert(command.kind === "publish-planner-source" ? source.credentialRevision === command.mutationId : isDeepStrictEqual(source, command.source),
    "The original planner source acknowledgement changed its generation or principal.");
  return value;
}

export function assertPlannerLedger(ledger, custody) {
  assert(closed(ledger, ["schema", "kind", "custody", "allocations"]) && ledger.schema === 1 && ledger.kind === "planner-enrollments" &&
    ledger.custody === custody && Array.isArray(ledger.allocations) && ledger.allocations.length <= plannerLimits.allocations &&
    new Set(ledger.allocations.map(entry => entry.id)).size === ledger.allocations.length &&
    ledger.allocations.every(entry => closed(entry, ["id", "kind", "stage", "proof", "reservedBytes"]) && uuid(entry.id) &&
      ["source", "preparation"].includes(entry.kind) && ["reserved", "source-retained", "preparation-begun"].includes(entry.stage) &&
      (entry.kind === "source" ? entry.stage !== "preparation-begun" : entry.stage !== "source-retained") &&
      entry.proof && Object.getPrototypeOf(entry.proof) === Object.prototype && Number.isSafeInteger(entry.reservedBytes) &&
      bytes(entry) <= entry.reservedBytes && entry.reservedBytes <= plannerLimits.allocationBytes), "Original planner metadata capacity or custody is invalid.");
  assert(bytes(ledger) + ledger.allocations.reduce((total, entry) => total + entry.reservedBytes - bytes(entry), 0) <= plannerLimits.custodyBytes,
    "Original planner retained metadata capacity is exhausted; no effect is permitted.");
}

export function reservePlannerAllocation(ledger, record) {
  assertPlannerLedger(ledger, ledger.custody);
  assert(ledger.allocations.length < plannerLimits.allocations && !ledger.allocations.some(entry => entry.id === record.id),
    "Original planner monotonic allocation capacity is exhausted or replayed.");
  const next = structuredClone(ledger);
  next.allocations.push({ ...structuredClone(record), reservedBytes: plannerLimits.allocationBytes });
  assertPlannerLedger(next, ledger.custody);
  ledger.allocations = next.allocations;
}

export function sealPlannerAllocation(ledger, id, stage, proof) {
  assertPlannerLedger(ledger, ledger.custody);
  const next = structuredClone(ledger);
  const record = next.allocations.find(entry => entry.id === id);
  assert(record?.stage === "reserved", "Only the exact original reserved planner allocation can seal its proof.");
  Object.assign(record, { stage, proof: structuredClone(proof), reservedBytes: 0 });
  record.reservedBytes = bytes(record) + 16;
  assertPlannerLedger(next, ledger.custody);
  ledger.allocations = next.allocations;
}

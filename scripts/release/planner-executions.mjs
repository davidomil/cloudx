import { isDeepStrictEqual } from "node:util";
import { assert, digestPattern } from "./manifest.mjs";
import { validateExecutionIdentity } from "./completion-proof.mjs";
import { mutationLimits } from "./mutation-allocation-ledger.mjs";

export const plannerLimits = mutationLimits;
export const plannerCommandKinds = Object.freeze(["publish-planner-source", "begin-planner-preparation"]);
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const closed = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).sort().join() === [...keys].sort().join();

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
  if (command.kind === "publish-planner-source") {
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

import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import path from "node:path";
import { assert, canonicalJson, digestPattern } from "./manifest.mjs";
import { mutationLimits, readMutationAllocation } from "./mutation-allocation-ledger.mjs";
import { isOriginalTerminalAttachment } from "./attachment-custody.mjs";

const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const credentialMutationKinds = ["reserve-credential-mutation", "begin-credential-mutation", "reserve-credential-execution", "complete-credential-execution", "settle-credential-mutation", "retire-credential-mutation"];
const closed = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join() === [...keys].sort().join();
const decimal = value => typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value);
const reference = value => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
const absolute = value => typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value && value.length <= 4096 && !value.includes("\0");

export function readCredentialEnvironmentFile(value) {
  assert(closed(value, ["kind", "basename", "identity"]) && value.kind === "owned-launch-environment-v1" && value.basename === "launch-environment.json" &&
    closed(value.identity, ["device", "inode", "uid", "mode", "size", "mtimeNs", "ctimeNs"]) &&
    ["device", "inode", "size", "mtimeNs", "ctimeNs"].every(key => decimal(value.identity[key]) && value.identity[key].length <= 32) &&
    Number.isSafeInteger(value.identity.uid) && value.identity.uid >= 0 && value.identity.mode === 0o600 &&
    BigInt(value.identity.size) <= BigInt(mutationLimits.allocationBytes), "An exact bounded original private launch-environment file observation is required.");
  return structuredClone(value);
}

export function credentialEnvironmentDigest(value) {
  return `sha256:${createHash("sha256").update(canonicalJson(readCredentialEnvironmentFile(value))).digest("hex")}`;
}

export function readCredentialProgramDescription(program, providerId) {
  assert(closed(program, ["providerId", "manifestDigest", "command", "commandDigest", "supervisor", "components", "pythonRuntimeDigest", "hostAbiDigest"]) &&
    program.providerId === providerId && ["claude", "codex"].includes(providerId) &&
    closed(program.supervisor, ["command", "commandDigest", "helper", "helperDigest", "args", "contract"]) &&
    program.supervisor.contract === "execution-json-v3" && isDeepStrictEqual(program.supervisor.args, ["-I", "-S", "-B"]) &&
    [program.command, program.supervisor.command, program.supervisor.helper].every(absolute) &&
    [program.manifestDigest, program.commandDigest, program.supervisor.commandDigest, program.supervisor.helperDigest, program.pythonRuntimeDigest, program.hostAbiDigest]
      .every(value => typeof value === "string" && digestPattern.test(value)) &&
    Array.isArray(program.components) && program.components.length > 0 && program.components.length <= 256 &&
    program.components.every(value => typeof value === "string" && digestPattern.test(value)) && new Set(program.components).size === program.components.length,
  "An original verified program description is required for credential children.");
  return structuredClone(program);
}

export function readCredentialTerminalDispatch(value) {
  assert(closed(value, ["schema", "sessionId", "broker", "program", "args", "cwd", "environmentFile", "environmentDigest", "directoryIdentity"]) &&
    value.schema === 1 && uuid(value.sessionId) && closed(value.broker, ["reference", "allocationDigest", "instanceId"]) &&
    closed(value.broker.reference, ["operationId", "role", "allocationId"]) &&
    [value.broker.reference.operationId, value.broker.reference.allocationId].every(reference) && value.broker.reference.role === "broker" &&
    typeof value.broker.allocationDigest === "string" && digestPattern.test(value.broker.allocationDigest) && uuid(value.broker.instanceId) &&
    Array.isArray(value.args) && value.args.length === 4 && value.args[0] === "--settings" && absolute(value.args[1]) &&
    value.args[2] === "auth" && value.args[3] === "login" && absolute(value.cwd) &&
    closed(value.directoryIdentity, ["device", "inode", "uid", "mode"]) && [value.directoryIdentity.device, value.directoryIdentity.inode].every(decimal) &&
    Number.isSafeInteger(value.directoryIdentity.uid) && value.directoryIdentity.uid >= 0 && value.directoryIdentity.mode === 0o700,
  "The exact original C-enrolled credential terminal dispatch is required.");
  readCredentialProgramDescription(value.program, "claude");
  assert(value.environmentDigest === credentialEnvironmentDigest(value.environmentFile), "Original launch-environment metadata correlation changed.");
  return structuredClone(value);
}

export function readCredentialMutationCommand(value) {
  const encoded = JSON.stringify(value);
  assert(typeof encoded === "string" && Buffer.byteLength(encoded) <= 65536, "Credential mutation command exceeds its metadata budget.");
  const command = JSON.parse(encoded);
  assert(isDeepStrictEqual(command, value) && credentialMutationKinds.includes(command?.kind), "A closed credential mutation command is required.");
  const extra = command.kind === "reserve-credential-execution" ? ["step"] : command.kind === "complete-credential-execution" ? ["executionId"]
    : command.kind === "settle-credential-mutation" ? ["checkpoint"] : command.kind === "retire-credential-mutation" ? ["documentDigest"] : [];
  assert(closed(command, ["kind", "mutation", "before", ...(command.kind === "reserve-credential-mutation" ? [] : ["allocation"]), ...extra]) &&
    closed(command.mutation, ["mutationId", "accountId", "storeId", "lifecycleInstanceId", "providerId", "purpose"]) &&
    [command.mutation.mutationId, command.mutation.storeId, command.mutation.lifecycleInstanceId].every(uuid) &&
    ["codex", "claude"].includes(command.mutation.providerId) &&
    typeof command.mutation.accountId === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(command.mutation.accountId) &&
    command.mutation.accountId.startsWith(`${command.mutation.providerId}-`) &&
    ["create-api-key", "delete-owned-unlaunched"].includes(command.mutation.purpose) &&
    (command.mutation.purpose !== "create-api-key" || command.mutation.providerId === "claude") &&
    typeof command.before === "string" && digestPattern.test(command.before), "The complete original purpose-tagged credential mutation is required.");
  if (command.kind !== "reserve-credential-mutation") readMutationAllocation(command.allocation);
  if (command.kind === "retire-credential-mutation")
    assert(typeof command.documentDigest === "string" && digestPattern.test(command.documentDigest), "The original durable client retirement document checkpoint is required.");
  if (command.kind === "reserve-credential-execution")
    assert(command.mutation.purpose === "create-api-key" && ["policy-version", "authentication-status"].includes(command.step), "Only fixed credential inspection steps can enroll.");
  if (command.kind === "complete-credential-execution")
    assert(command.mutation.purpose === "create-api-key" && uuid(command.executionId), "Complete only the exact enrolled credential execution.");
  if (command.kind === "settle-credential-mutation")
    assert(closed(command.checkpoint, ["documentDigest", "effectDigest"]) &&
      Object.values(command.checkpoint).every(value => typeof value === "string" && digestPattern.test(value)),
    "Original credential file-effect and account-document checkpoints are required.");
  return command;
}

export function readCredentialMutationResult(result, command) {
  if (command.kind === "reserve-credential-mutation" && result?.stage === "capacity-refused") {
    assert(closed(result, ["mutationId", "stage", "reason"]) && result.mutationId === command.mutation.mutationId &&
      ["outstanding-capacity", "proof-capacity"].includes(result.reason), "Only an exact original pre-effect capacity refusal is valid.");
    return result;
  }
  const stage = ({ "reserve-credential-mutation": "reserved", "begin-credential-mutation": "begun", "reserve-credential-execution": "execution-reserved",
    "complete-credential-execution": "execution-completed", "settle-credential-mutation": "settled", "retire-credential-mutation": "retired" })[command.kind];
  const extra = stage === "reserved" ? ["allocation"] : stage === "begun" ? ["program"] : stage === "execution-reserved" ? ["execution"] : stage === "execution-completed" ? ["executionId"] : [];
  assert(closed(result, ["mutationId", "stage", ...extra]) && result.mutationId === command.mutation.mutationId && result.stage === stage,
    "The exact committed original credential mutation result is required.");
  if (stage === "reserved") readMutationAllocation(result.allocation);
  if (stage === "begun") {
    const program = result.program;
    assert(command.mutation.purpose === "delete-owned-unlaunched" ? program === null :
      closed(program, ["providerId", "manifestDigest", "command", "commandDigest", "supervisor", "components", "pythonRuntimeDigest", "hostAbiDigest"]) &&
      program.providerId === command.mutation.providerId &&
      closed(program.supervisor, ["command", "commandDigest", "helper", "helperDigest", "args", "contract"]) &&
      program.supervisor.contract === "execution-json-v3" && isDeepStrictEqual(program.supervisor.args, ["-I", "-S", "-B"]) &&
      [program.command, program.supervisor.command, program.supervisor.helper].every(value => typeof value === "string" && value.startsWith("/") && value.length <= 4096) &&
      [program.manifestDigest, program.commandDigest, program.supervisor.commandDigest, program.supervisor.helperDigest, program.pythonRuntimeDigest, program.hostAbiDigest]
        .every(value => typeof value === "string" && digestPattern.test(value)) &&
      Array.isArray(program.components) && program.components.length > 0 && program.components.length <= 256 &&
      program.components.every(value => typeof value === "string" && digestPattern.test(value)) && new Set(program.components).size === program.components.length,
    "An original verified program closure is required for credential children.");
  }
  if (stage === "execution-reserved") {
    const execution = result.execution;
    assert(closed(execution, ["executionId", "directory", "bootId", "pidNamespace"]) && uuid(execution.executionId) && uuid(execution.bootId) &&
      typeof execution.directory === "string" && execution.directory.startsWith("/") && execution.directory.length <= 4096 &&
      typeof execution.pidNamespace === "string" && /^pid:\[\d+\]$/.test(execution.pidNamespace), "The exact original credential execution binding is required.");
  }
  if (stage === "execution-completed") assert(result.executionId === command.executionId, "The original completed credential execution changed.");
  return result;
}

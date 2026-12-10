import { isDeepStrictEqual } from "node:util";
import { assert, digestPattern } from "./manifest.mjs";
import { readMutationAllocation } from "./mutation-allocation-ledger.mjs";

const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const credentialMutationKinds = ["reserve-credential-mutation", "begin-credential-mutation", "reserve-credential-execution", "complete-credential-execution", "settle-credential-mutation", "retire-credential-mutation"];
const closed = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join() === [...keys].sort().join();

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

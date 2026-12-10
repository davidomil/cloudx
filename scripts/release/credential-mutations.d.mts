import type { CredentialProgramDescription } from "./original-credential-program.mjs";
import type { MutationAllocation } from "./mutation-allocation-ledger.mjs";
import type { TerminalBrokerAttachment } from "@cloudx/plugin-api";
import type { RoleLaunchReference } from "./role-launches.mjs";
import type { CredentialExecutionDirectory } from "./original-credential-execution.mjs";
export interface CredentialMutation {
  mutationId: string;
  accountId: string;
  storeId: string;
  lifecycleInstanceId: string;
  providerId: "claude" | "codex";
  purpose: "create-api-key" | "delete-owned-unlaunched";
}
export interface CredentialExecution {
  executionId: string;
  directory: string;
  bootId: string;
  pidNamespace: string;
}
export interface CredentialEnvironmentFile {
  kind: "owned-launch-environment-v1";
  basename: "launch-environment.json";
  identity: { device: string; inode: string; uid: number; mode: 0o600; size: string; mtimeNs: string; ctimeNs: string };
}
export interface CredentialTerminalDispatch {
  schema: 1;
  sessionId: string;
  broker: { reference: RoleLaunchReference; allocationDigest: string; instanceId: string };
  program: CredentialProgramDescription;
  args: ["--settings", string, "auth", "login"];
  cwd: string;
  environmentFile: CredentialEnvironmentFile;
  environmentDigest: string;
  directoryIdentity: CredentialExecutionDirectory;
}
export type CredentialStep = "policy-version" | "authentication-status";
interface CredentialMutationScope { mutation: CredentialMutation; before: string; allocation: MutationAllocation }
export type CredentialMutationCommand =
  | { kind: "reserve-credential-mutation"; mutation: CredentialMutation; before: string }
  | ({ kind: "begin-credential-mutation" } & CredentialMutationScope)
  | ({ kind: "reserve-credential-execution"; step: CredentialStep } & CredentialMutationScope)
  | ({ kind: "complete-credential-execution"; executionId: string } & CredentialMutationScope)
  | ({ kind: "settle-credential-mutation"; checkpoint: { documentDigest: string; effectDigest: string } } & CredentialMutationScope)
  | ({ kind: "retire-credential-mutation"; documentDigest: string } & CredentialMutationScope);
export type CredentialMutationResult =
  | { mutationId: string; stage: "capacity-refused"; reason: "outstanding-capacity" | "proof-capacity" }
  | { mutationId: string; stage: "reserved"; allocation: MutationAllocation }
  | { mutationId: string; stage: "begun"; program: CredentialProgramDescription | null }
  | { mutationId: string; stage: "execution-reserved"; execution: CredentialExecution }
  | { mutationId: string; stage: "execution-completed"; executionId: string }
  | { mutationId: string; stage: "settled" }
  | { mutationId: string; stage: "retired" };
export const credentialMutationKinds: readonly string[];
export function readCredentialEnvironmentFile(value: unknown): CredentialEnvironmentFile;
export function credentialEnvironmentDigest(value: unknown): string;
export function readCredentialProgramDescription(value: unknown, providerId: "claude" | "codex"): CredentialProgramDescription;
export function readCredentialTerminalDispatch(value: unknown): CredentialTerminalDispatch;
export function readCredentialMutationCommand(value: unknown): CredentialMutationCommand;
export function readCredentialMutationResult(value: unknown, command: CredentialMutationCommand): CredentialMutationResult;

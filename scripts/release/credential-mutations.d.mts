import type { CredentialProgramDescription } from "./original-credential-program.mjs";
import type { MutationAllocation } from "./mutation-allocation-ledger.mjs";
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
export function readCredentialMutationCommand(value: unknown): CredentialMutationCommand;
export function readCredentialMutationResult(value: unknown, command: CredentialMutationCommand): CredentialMutationResult;

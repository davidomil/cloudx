import type { CredentialProgramDescription } from "./original-credential-program.mjs";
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
export type CredentialMutationCommand =
  | { kind: "begin-credential-mutation"; mutation: CredentialMutation; before: string }
  | { kind: "reserve-credential-execution"; mutation: CredentialMutation; before: string; step: CredentialStep }
  | { kind: "complete-credential-execution"; mutation: CredentialMutation; before: string; executionId: string }
  | { kind: "settle-credential-mutation"; mutation: CredentialMutation; before: string; checkpoint: { documentDigest: string; effectDigest: string } };
export type CredentialMutationResult =
  | { mutationId: string; stage: "begun"; program: CredentialProgramDescription | null }
  | { mutationId: string; stage: "execution-reserved"; execution: CredentialExecution }
  | { mutationId: string; stage: "execution-completed"; executionId: string }
  | { mutationId: string; stage: "settled" };
export const credentialMutationKinds: readonly string[];
export function readCredentialMutationCommand(value: unknown): CredentialMutationCommand;
export function readCredentialMutationResult(value: unknown, command: CredentialMutationCommand): CredentialMutationResult;

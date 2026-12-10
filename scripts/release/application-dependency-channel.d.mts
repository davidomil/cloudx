import type { RoleAllocation } from "./role-launches.mjs";
import type { ApplicationDependencyCommand, ApplicationDependencyReservation, ApplicationDependencyResult } from "./application-dependencies.mjs";
import type { CredentialMutationCommand, CredentialMutationResult } from "./credential-mutations.mjs";

export interface AccountCredentialMutationChannel {
  begin(command: Extract<CredentialMutationCommand, { kind: "begin-credential-mutation" }>): Promise<Extract<CredentialMutationResult, { stage: "begun" }>>;
  reserveExecution(command: Extract<CredentialMutationCommand, { kind: "reserve-credential-execution" }>): Promise<Extract<CredentialMutationResult, { stage: "execution-reserved" }>>;
  completeExecution(command: Extract<CredentialMutationCommand, { kind: "complete-credential-execution" }>): Promise<Extract<CredentialMutationResult, { stage: "execution-completed" }>>;
  settle(command: Extract<CredentialMutationCommand, { kind: "settle-credential-mutation" }>): Promise<Extract<CredentialMutationResult, { stage: "settled" }>>;
}

export class OriginalApplicationDependencyClient {
  #private;
  private constructor();
  static receive(allocation: RoleAllocation): OriginalApplicationDependencyClient;
  assertCurrent(): void;
  reserveAccountCredentialMutations(): { claim(): AccountCredentialMutationChannel };
  apply(command: Extract<ApplicationDependencyCommand, { kind: "reserve-session" }>): Promise<ApplicationDependencyReservation>;
  apply(command: ApplicationDependencyCommand): Promise<ApplicationDependencyResult>;
}

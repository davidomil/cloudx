import type { RoleAllocation } from "./role-launches.mjs";
import type { AccountDeletionCommand, AccountDeletionResult, ApplicationDependencyCommand, ApplicationDependencyReservation, ApplicationDependencyResult } from "./application-dependencies.mjs";

export interface AccountCredentialMutationChannel {
  begin(command: Extract<AccountDeletionCommand, { kind: "begin-account-deletion" }>): Promise<AccountDeletionResult>;
  settle(command: Extract<AccountDeletionCommand, { kind: "settle-account-deletion" }>): Promise<AccountDeletionResult>;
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

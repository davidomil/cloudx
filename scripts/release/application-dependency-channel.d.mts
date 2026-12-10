import type { RoleAllocation } from "./role-launches.mjs";
import type { ApplicationDependencyCommand, ApplicationDependencyReservation, ApplicationDependencyResult } from "./application-dependencies.mjs";
import type { CredentialMutationCommand, CredentialMutationResult } from "./credential-mutations.mjs";
import type { PlannerCommand, PlannerResult } from "./planner-executions.mjs";

export interface PlannerExecutionChannel {
  publishSource(command: Extract<PlannerCommand, { kind: "publish-planner-source" }>): Promise<Extract<PlannerResult, { stage: "source-retained" }>>;
  beginPreparation(command: Extract<PlannerCommand, { kind: "begin-planner-preparation" }>): Promise<Extract<PlannerResult, { stage: "preparation-begun" }>>;
}

export interface AccountCredentialMutationChannel {
  reserve(command: Extract<CredentialMutationCommand, { kind: "reserve-credential-mutation" }>): Promise<Extract<CredentialMutationResult, { stage: "reserved" | "capacity-refused" }>>;
  begin(command: Extract<CredentialMutationCommand, { kind: "begin-credential-mutation" }>): Promise<Extract<CredentialMutationResult, { stage: "begun" }>>;
  reserveExecution(command: Extract<CredentialMutationCommand, { kind: "reserve-credential-execution" }>): Promise<Extract<CredentialMutationResult, { stage: "execution-reserved" }>>;
  completeExecution(command: Extract<CredentialMutationCommand, { kind: "complete-credential-execution" }>): Promise<Extract<CredentialMutationResult, { stage: "execution-completed" }>>;
  settle(command: Extract<CredentialMutationCommand, { kind: "settle-credential-mutation" }>): Promise<Extract<CredentialMutationResult, { stage: "settled" }>>;
  retire(command: Extract<CredentialMutationCommand, { kind: "retire-credential-mutation" }>): Promise<Extract<CredentialMutationResult, { stage: "retired" }>>;
}

export class OriginalApplicationDependencyClient {
  #private;
  private constructor();
  static receive(allocation: RoleAllocation): OriginalApplicationDependencyClient;
  assertCurrent(): void;
  reserveAccountCredentialMutations(): { claim(): AccountCredentialMutationChannel };
  reservePlannerExecutions(): { claim(): PlannerExecutionChannel };
  apply(command: Extract<ApplicationDependencyCommand, { kind: "reserve-session" }>): Promise<ApplicationDependencyReservation>;
  apply(command: ApplicationDependencyCommand): Promise<ApplicationDependencyResult>;
}

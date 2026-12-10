import type { InstallationOwner } from "./release-owner.mjs";
import type { InstallationState } from "./journal.mjs";
import type { RoleAllocation } from "./role-launches.mjs";
import type { CredentialMutation } from "./credential-mutations.mjs";
import type { OriginalCredentialProgram, CredentialProgramDescription } from "./original-credential-program.mjs";
import type { PlannerPreparationDescription, PlannerCommand, PlannerResult } from "./planner-executions.mjs";
import type { OriginalMutationAllocations, OriginalMutationAllocation } from "./original-mutation-allocations.mjs";
import type { MutationAllocation } from "./mutation-allocation-ledger.mjs";

export interface OriginalPlannerCredentialWriter {
  kind: "owned-credential-mutation";
  mutation: CredentialMutation;
  before: string;
  allocationDigest: string;
  role: { operationId: string; role: string; allocationId: string };
  execution: unknown;
}
export interface PlannerQualificationInputs extends PlannerPreparationDescription {
  program: CredentialProgramDescription;
  policyInputs: null;
  probe: "not-enrolled";
}
export class OriginalPlannerPreparation {
  #private;
  private constructor();
  static assertOriginal(value: unknown): asserts value is OriginalPlannerPreparation;
  qualificationInputs(): Promise<Readonly<PlannerQualificationInputs>>;
}
export class OriginalPlannerEnrollments {
  #private;
  constructor(owner: InstallationOwner, allocations: OriginalMutationAllocations);
  reserveSource(state: InstallationState, allocation: RoleAllocation, writer: OriginalPlannerCredentialWriter, program: OriginalCredentialProgram, sourceAllocation: OriginalMutationAllocation): void;
  commitSourceReservation(state: InstallationState, allocation: RoleAllocation, writer: OriginalPlannerCredentialWriter): void;
  retainSource(state: InstallationState, allocation: RoleAllocation, writer: OriginalPlannerCredentialWriter, proof: Record<string, unknown>): MutationAllocation;
  assertContinuation(state: InstallationState, allocation: RoleAllocation, proof: Record<string, unknown>): Promise<void>;
  dispatch(allocation: RoleAllocation, command: PlannerCommand): Promise<PlannerResult>;
  readPreparationInputs(preparation: OriginalPlannerPreparation, id: string): Promise<Readonly<PlannerQualificationInputs>>;
}

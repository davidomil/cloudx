import type { InstallationOwner } from "./release-owner.mjs";
import type { InstallationState } from "./journal.mjs";
import type { RoleAllocation } from "./role-launches.mjs";
import type { CredentialMutation } from "./credential-mutations.mjs";
import type { OriginalCredentialProgram, CredentialProgramDescription } from "./original-credential-program.mjs";
import type { PlannerPreparationDescription, PlannerCommand, PlannerResult } from "./planner-executions.mjs";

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
  constructor(owner: InstallationOwner);
  reserveSource(state: InstallationState, allocation: RoleAllocation, writer: OriginalPlannerCredentialWriter, program: OriginalCredentialProgram): void;
  programFor(state: InstallationState, allocation: RoleAllocation, writer: OriginalPlannerCredentialWriter): Promise<OriginalCredentialProgram>;
  commitSourceReservation(state: InstallationState, allocation: RoleAllocation, writer: OriginalPlannerCredentialWriter): void;
  rememberSource(allocation: RoleAllocation, writer: OriginalPlannerCredentialWriter, program: OriginalCredentialProgram): void;
  retainSource(state: InstallationState, allocation: RoleAllocation, writer: OriginalPlannerCredentialWriter,
    checkpoint: { documentDigest: string; effectDigest: string }, account: unknown, components: string[]): void;
  dispatch(allocation: RoleAllocation, command: PlannerCommand): Promise<PlannerResult>;
  readPreparationInputs(preparation: OriginalPlannerPreparation, id: string): Promise<Readonly<PlannerQualificationInputs>>;
}

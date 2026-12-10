import type { InstallationOwner } from "./release-owner.mjs";
import type { InstallationState } from "./journal.mjs";
import type { RoleAllocation } from "./role-launches.mjs";
import type { MutationAllocation, MutationAllocationRecord, MutationLedger, MutationPurpose, MutationStage } from "./mutation-allocation-ledger.mjs";
export class OriginalMutationAllocation {
  #private;
  private constructor();
  describe(): MutationAllocation;
  assertRegistry(registry: OriginalMutationAllocations): void;
}
export class OriginalMutationAllocations {
  #private;
  constructor(owner: InstallationOwner);
  read(state: InstallationState, role: RoleAllocation): MutationLedger;
  reserve(state: InstallationState, role: RoleAllocation, purpose: MutationPurpose, proof: Record<string, unknown>): OriginalMutationAllocation;
  reserveAll(state: InstallationState, role: RoleAllocation, requests: { purpose: MutationPurpose; proof: Record<string, unknown> }[]): OriginalMutationAllocation[];
  record(state: InstallationState, role: RoleAllocation, allocation: OriginalMutationAllocation): MutationAllocationRecord;
  update(state: InstallationState, role: RoleAllocation, allocation: OriginalMutationAllocation, stage: MutationStage, proof: Record<string, unknown>, seal?: boolean, externalBytes?: number): void;
  retire(role: RoleAllocation, allocation: OriginalMutationAllocation, documentDigest: string): Promise<void>;
}

export interface MutationAllocation { custodyId: string; sequence: string; nonce: string }
export type MutationPurpose = "credential-mutation" | "planner-source" | "planner-preparation";
export type MutationStage = "reserved" | "active" | "effect-settled" | "source-retained" | "preparation-begun";
export interface MutationAllocationRecord {
  allocation: MutationAllocation;
  purpose: MutationPurpose;
  stage: MutationStage;
  proof: Record<string, unknown>;
  reservedBytes: number;
}
export interface MutationLedger {
  schema: 1;
  kind: "original-mutation-allocations";
  custodyId: string;
  issuedThrough: string;
  outstanding: MutationAllocationRecord[];
}
export const mutationLimits: Readonly<{ children: 128; allocationBytes: number; custodyBytes: number; allocations: 1024 }>;
export class MutationCapacityError extends Error {
  readonly reason: "outstanding-capacity" | "proof-capacity";
  constructor(reason: "outstanding-capacity" | "proof-capacity");
}
export function mutationMetadataBytes(value: unknown): number;
export function readMutationAllocation(value: unknown): MutationAllocation;
export function assertMutationLedger(value: unknown, custodyId: string): asserts value is MutationLedger;
export function reserveMutationAllocation(ledger: MutationLedger, purpose: MutationPurpose, proof: Record<string, unknown>, nonce: string): MutationAllocation;
export function updateMutationAllocation(ledger: MutationLedger, allocation: MutationAllocation, stage: MutationStage, proof: Record<string, unknown>, seal?: boolean, externalBytes?: number): void;
export function removeMutationAllocation(ledger: MutationLedger, allocation: MutationAllocation): void;

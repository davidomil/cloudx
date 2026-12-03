import type {
  SettlementExecution,
  SettlementReceipt,
  SettlementScope,
} from "./completion-proof.mjs";
export interface PreparationOperation {
  id: string;
  attempt: string;
  manifestDigest: string;
  settlementRevision: number;
  preparationExecution?: SettlementExecution | null;
  preparationAllocationDigest?: string | null;
}
export interface CandidateReceipt {
  operationId: string;
  attempt: string;
  manifestDigest: string;
  receiptRef: string;
  passed: boolean;
  checks: {
    entrypoint: string;
    status: string;
    outputBytes: number;
    tail: string;
  }[];
}
export interface PreparationAuthority {
  allocate(
    operation: PreparationOperation,
  ): Promise<{ execution: SettlementExecution; allocationDigest: string }>;
  settlementFor(operation: PreparationOperation): Promise<{
    scope: SettlementScope;
    receiptRef: string;
    receipt?: CandidateReceipt;
  }>;
}
export function preparationScope(
  operation: PreparationOperation,
): SettlementScope;
export class CandidateSupervisor implements PreparationAuthority {
  constructor(options: {
    root: string;
    hostInstanceId: string;
    manager: import("./systemd-candidate-manager.mjs").SystemdCandidateManager;
  });
  allocate: PreparationAuthority["allocate"];
  execute(
    operation: PreparationOperation,
    plan: import("./validation.mjs").CandidatePlan,
  ): Promise<CandidateReceipt>;
  settlementFor: PreparationAuthority["settlementFor"];
  verifySettlement(input: {
    scope: SettlementScope;
    receiptRef: string;
  }): Promise<SettlementReceipt>;
}

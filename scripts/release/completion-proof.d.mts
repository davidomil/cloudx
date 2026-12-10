export type ServiceExecutionOwner =
  | {
      kind: "service";
      serviceId: "voice-context";
      lifecycleInstanceId: string;
      lifecycleGeneration: string;
      taskId: string;
      voiceRequestId: string;
    }
  | {
      kind: "service";
      serviceId: "voice-planner";
      lifecycleInstanceId: string;
      lifecycleGeneration: string;
      taskId: string;
      voiceRequestId: string;
      attemptId: string;
    };
export interface SettlementExecution {
  executionId: string;
  bootId: string;
  pidNamespace: string;
  owner:
    | { kind: "forge"; workerId: string; attemptId: string; tabId: string }
    | {
        kind: "installation";
        hostInstanceId: string;
        operationId: string;
        attemptId: string;
      }
    | ServiceExecutionOwner;
}
export interface SettlementScope {
  purpose: "execution" | "preparation" | "writer-handoff";
  resourceId: string;
  revision: number;
  execution: SettlementExecution;
  attempt?: string;
  manifestDigest?: string;
}
export interface SettlementReceipt {
  receiptId: string;
  scope: SettlementScope;
  outcome: "completed" | "not-dispatched" | "tree-fenced";
  admissionClosed?: true;
  effectsSettled?: true;
  writerLeaseReleased?: true;
}
export interface SettlementAuthority {
  /** Read the domain owner's original supervision and writer receipts. */
  verifySettlement(input: {
    scope: SettlementScope;
    receiptRef: string;
  }): Promise<SettlementReceipt>;
}
export function validateExecutionIdentity(value: unknown): SettlementExecution;
export function verifySettlement(
  authority: SettlementAuthority | undefined,
  expected: SettlementScope,
  receiptRef: string,
): Promise<SettlementReceipt>;
export function isVerifiedSettlement(
  value: unknown,
): value is SettlementReceipt;
export function requireVerifiedSettlement(
  proof: unknown,
  expected: SettlementScope,
): string;
export function consumeSettlement(
  state: { consumedSettlements: Record<string, SettlementScope> },
  proof: unknown,
  expected: SettlementScope,
): string;

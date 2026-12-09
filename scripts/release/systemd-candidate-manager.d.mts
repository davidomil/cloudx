import type { SettlementExecution } from "./completion-proof.mjs";
import type { CandidatePlan } from "./validation.mjs";
import type { CandidateReceipt } from "./candidate-supervisor.mjs";
import type { SystemdManagerIO } from "./systemd-manager-io.mjs";
export interface CandidateManagerIO extends SystemdManagerIO {}
export interface CandidateInvocation {
  plan: CandidatePlan;
  unit: string;
  nonce: string;
  control: string;
  events: string;
  dispatchedAt: number;
  execution: SettlementExecution;
  binding?: Record<string, unknown>;
  snapshot?: Record<string, unknown>;
}
export class SystemdCandidateManager {
  constructor(options?: { io?: CandidateManagerIO });
  identity(): Promise<{ bootId: string; pidNamespace: string }>;
  preflight(plan: CandidatePlan): Promise<void>;
  start(input: Omit<CandidateInvocation, "execution">): Promise<void>;
  wait(
    input: CandidateInvocation,
    bind: (binding: Record<string, unknown>) => Promise<void>,
    checkpoint: (snapshot: Record<string, unknown>) => Promise<void>,
  ): Promise<{
    settled: true;
    binding: Record<string, unknown>;
    passed: boolean;
    checks: CandidateReceipt["checks"];
  }>;
}

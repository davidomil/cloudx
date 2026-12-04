import type { SettlementExecution } from "./completion-proof.mjs";
import type { CandidatePlan } from "./validation.mjs";
import type { CandidateReceipt } from "./candidate-supervisor.mjs";
export interface CandidateManagerIO {
  exec(file: string, args: string[]): Promise<string>;
  readFile(file: string): Promise<string>;
  readlink(file: string): Promise<string>;
  writeFile(file: string, bytes: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  uid(): number;
}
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
export interface OriginalManagerScope {
  readonly unit: string;
  readonly invocationId: string;
  readonly controlGroup: string;
  readonly execution: {
    pid: number;
    processIdentity: string;
    pidNamespace: string;
    controlGroup: string;
  };
}
export interface OriginalBootstrapInvocation {
  child: import("node:child_process").ChildProcess;
  transferId: string;
  unit: string;
  execution: OriginalManagerScope["execution"];
  binding: { invocationId: string; controlGroup: string };
  failure: Error | null;
}
export class SystemdCandidateManager {
  constructor(options?: { io?: CandidateManagerIO });
  identity(): Promise<{ bootId: string; pidNamespace: string }>;
  captureOriginalScope(
    actor?: NodeJS.Process | import("node:child_process").ChildProcess,
  ): Promise<OriginalManagerScope>;
  assertOriginalScope(scope: OriginalManagerScope): Promise<void>;
  launchBootstrap(input: {
    allocation: {
      root: string;
      transferId: string;
      command: string;
      args: [string] | string[];
      entry: string;
      stopOwners: {
        old: { pid: number; processIdentity: string; pidNamespace: string };
        next: { pid: number; processIdentity: string; pidNamespace: string };
      };
    };
    stopScopes: [OriginalManagerScope, OriginalManagerScope];
    signal: AbortSignal;
  }): Promise<OriginalBootstrapInvocation>;
  assertBootstrapInvocation(
    invocation: OriginalBootstrapInvocation,
  ): Promise<void>;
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

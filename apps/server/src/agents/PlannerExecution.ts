import type { AgentAccount, PlannerAccountSelection } from "@cloudx/shared";
import type {
  ServiceExecutionInput,
  ServiceExecutionScope,
  ServiceOperation,
} from "../../../../scripts/release/provider-state.mjs";

/** The original VoiceController allocation. The account owner verifies its identity. */
export interface PlannerRequest {
  readonly execution: ServiceExecutionInput["execution"];
  readonly selection: Readonly<PlannerAccountSelection>;
  readonly model: string;
  readonly signal: AbortSignal;
}

/** An original managed credential/policy owner must supply this; a menu view cannot. */
export interface PlannerExecutionSnapshot {
  readonly binding: Omit<
    ServiceExecutionInput,
    "leaseId" | "execution" | "operation"
  >;
  readonly command: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly accountEnvironment: Readonly<Record<string, string>>;
  readonly accountHome: string;
  readonly nativeHome?: string;
  readonly providerHome: string;
  readonly userStatePath?: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}
export interface PlannerExecutionAuthority {
  inspect(
    account: AgentAccount,
    request: PlannerRequest,
  ): Promise<PlannerExecutionSnapshot>;
}
export interface PreparedPlannerExecution {
  readonly scope: ServiceExecutionScope;
  readonly account: Readonly<AgentAccount>;
  readonly command: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly accountEnvironment: Readonly<Record<string, string>>;
  readonly accountHome: string;
  readonly nativeHome?: string;
  readonly providerHome: string;
  readonly userStatePath?: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  dispatch(): Promise<void>;
}
export type PlannerOperation = ServiceOperation;

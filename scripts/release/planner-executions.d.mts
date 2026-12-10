import type { CredentialMutation } from "./credential-mutations.mjs";
import type { ServiceExecutionInput, ServiceOperation } from "./provider-state.mjs";

export interface OwnedApiKeyGenerationSource {
  kind: "owned-api-key-generation";
  providerId: "claude";
  accountId: string;
  sourceId: string;
  principalId: string;
  credentialRevision: string;
  sourceRevision: string;
  storeId: string;
  lifecycleInstanceId: string;
  lifecycleGeneration: string;
  manifestDigest: string;
}
export interface PlannerPreparationDescription {
  preparationId: string;
  source: OwnedApiKeyGenerationSource;
  execution: ServiceExecutionInput["execution"];
  operation: ServiceOperation;
}
export type PlannerCommand =
  | { kind: "reserve-planner-source"; mutation: CredentialMutation; before: string }
  | { kind: "publish-planner-source"; mutationId: CredentialMutation["mutationId"]; documentDigest: string }
  | ({ kind: "begin-planner-preparation" } & PlannerPreparationDescription);
export type PlannerResult =
  | { stage: "source-reserved"; mutationId: string }
  | { stage: "source-retained"; source: OwnedApiKeyGenerationSource }
  | ({ stage: "preparation-begun" } & PlannerPreparationDescription);
export interface PlannerAllocation {
  id: string;
  kind: "source" | "preparation";
  stage: "reserved" | "source-retained" | "preparation-begun";
  proof: Record<string, unknown>;
  reservedBytes: number;
}
export interface PlannerLedger {
  schema: 1;
  kind: "planner-enrollments";
  custody: string;
  allocations: PlannerAllocation[];
}
export const plannerLimits: Readonly<{ children: 128; allocationBytes: number; custodyBytes: number; allocations: 1024 }>;
export const plannerCommandKinds: readonly string[];
export function readPlannerSource(value: unknown): OwnedApiKeyGenerationSource;
export function readPlannerCommand(value: unknown): PlannerCommand;
export function readPlannerResult(value: unknown, command: PlannerCommand): PlannerResult;
export function assertPlannerLedger(value: unknown, custody: string): asserts value is PlannerLedger;
export function reservePlannerAllocation(ledger: PlannerLedger, record: Omit<PlannerAllocation, "reservedBytes">): void;
export function sealPlannerAllocation(ledger: PlannerLedger, id: string, stage: PlannerAllocation["stage"], proof: Record<string, unknown>): void;

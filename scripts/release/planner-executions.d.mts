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
  | { kind: "publish-planner-source"; mutationId: CredentialMutation["mutationId"]; documentDigest: string }
  | ({ kind: "begin-planner-preparation" } & PlannerPreparationDescription);
export type PlannerResult =
  | { stage: "source-retained"; source: OwnedApiKeyGenerationSource }
  | ({ stage: "preparation-begun" } & PlannerPreparationDescription);
export const plannerLimits: Readonly<{ children: 128; allocationBytes: number; custodyBytes: number; allocations: 1024 }>;
export const plannerCommandKinds: readonly string[];
export function readPlannerSource(value: unknown): OwnedApiKeyGenerationSource;
export function readPlannerCommand(value: unknown): PlannerCommand;
export function readPlannerResult(value: unknown, command: PlannerCommand): PlannerResult;

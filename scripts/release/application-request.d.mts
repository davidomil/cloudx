import type { ReleaseJournal, InstallationState } from "./journal.mjs";
export const applicationRequestHeader: string;
export type RoutineApplicationRead = "/api/health" | "/api/config" | "/api/workspace" | "/api/tabs/:tabId/ownership";
export function isRoutineApplicationReadTarget(target: unknown): target is RoutineApplicationRead;
export function routineApplicationReadTarget(binding: Pick<ApplicationRequestBinding, "method" | "target" | "kind">): RoutineApplicationRead | undefined;
export function isRoutineApplicationRead(binding: Pick<ApplicationRequestBinding, "method" | "target" | "kind">): boolean;
interface ApplicationConsumerAllocation { leaseId: string; ownerInstanceId: string; allocationId: string }
export interface ApplicationDomainReference { domainId: string; ownerInstanceId: string; generation: string }
export type ApplicationConsumerReference = ApplicationConsumerAllocation & (
  { kind: "socket" } | { kind: "session"; tabId: string; domains: readonly Readonly<ApplicationDomainReference>[] }
);
export type ApplicationCompletion = { binding: Readonly<ApplicationRequestBinding>; challenge: string; offerId: string } & (
  { producer: "workspace-persist" } | { producer: "ordinary-application" | "routine-read"; consumers: readonly ApplicationConsumerReference[] }
);
export function assertApplicationConsumers(state: InstallationState, consumers: readonly ApplicationConsumerReference[], components: readonly string[]): void;
export function readApplicationCompletion(value: unknown, action: "prepare" | "ack"): ApplicationCompletion;
export interface ApplicationRequestBinding {
  requestId: string; nonce: string; ingressInstanceId: string; hostInstanceId: string;
  operationId: string; generation: number; manifestDigest: string;
  webGeneration: number; webManifestDigest: string;
  method: string; target: string; kind: "http" | "websocket";
  launchRef: Readonly<{ operationId: string; role: "web"; allocationId: string }>;
}
export function readApplicationRequest(raw: string[]): ApplicationRequestBinding;
export function assertApplicationRequest(
  journal: Pick<ReleaseJournal, "readExisting">,
  request: { rawHeaders: string[]; method?: string; url?: string },
  web: { generation: string; manifestDigest: string },
): Readonly<ApplicationRequestBinding>;

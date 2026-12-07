import type { ReleaseJournal, InstallationState } from "./journal.mjs";
export const applicationRequestHeader: string;
export interface ApplicationConsumerReference { kind: "session" | "socket"; leaseId: string; ownerInstanceId: string; allocationId: string }
export type ApplicationCompletion = { binding: Readonly<ApplicationRequestBinding>; challenge: string; offerId: string } & (
  { producer: "workspace-persist" } | { producer: "ordinary-application"; consumers: readonly ApplicationConsumerReference[] }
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

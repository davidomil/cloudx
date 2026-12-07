import type { ReleaseJournal } from "./journal.mjs";
export const applicationRequestHeader: string;
export interface ApplicationCompletion { binding: Readonly<ApplicationRequestBinding>; challenge: string; offerId: string; producer: "workspace-persist" }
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

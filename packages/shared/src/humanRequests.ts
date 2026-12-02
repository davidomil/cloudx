/** Maximum decoded request ID length in UTF-16 code units, for storage and HTTP routing. */
export const HUMAN_REQUEST_ID_MAX_LENGTH = 512;

/** One scoped human decision, owned by a workflow rather than a terminal modal. */
export interface HumanRequestOwner { kind: "forge" | "hardware"; id: string; label: string }
export interface HumanRequestScope {
  key: string;
  tabId?: string;
  executionId?: string;
  attemptId?: string;
  issueNumbers: number[];
  headSha?: string;
  action: string;
  artifact?: { path: string; revision?: string };
}
export interface HumanRequestQuestion {
  id: string;
  header: string;
  question: string;
  options?: { label: string; description?: string }[];
  allowFreeform?: boolean;
}
export interface HumanRequestDelivery {
  state: "pending" | "delivering" | "delivered" | "unknown" | "unavailable";
  reason?: string;
  continuationId?: string;
}
export interface HumanRequestAnswerInput {
  revision: number;
  scopeKey: string;
  submissionId: string;
  answers: Record<string, string>;
  decision?: "approve" | "decline" | "request_changes";
}
export interface HumanRequestRecoveryInput {
  revision: number;
  scopeKey: string;
  submissionId: string;
}
export interface HumanRequest {
  id: string;
  revision: number;
  owner: HumanRequestOwner;
  scope: HumanRequestScope;
  kind: "question" | "approval" | "setup" | "review";
  title: string;
  question: string;
  reason: string;
  questions: HumanRequestQuestion[];
  status: "waiting" | "answered" | "cancelled" | "superseded";
  createdAt: string;
  updatedAt: string;
  answer?: HumanRequestAnswerInput & { answeredAt: string; provenance: "cloudx" | "native" };
  recovery?: { kind: "reissue_secure_input"; submissionId: string; requestedAt: string };
  delivery: HumanRequestDelivery;
  native?: {
    providerId: "codex" | "claude";
    requestId: string | number;
    method: string;
    params?: Record<string, unknown>;
    requiresSecureInput?: boolean;
    response?: Record<string, unknown>;
    threadId?: string;
    turnId?: string;
    resolution: "pending" | "answered" | "cleared" | "cancelled" | "denied";
  };
  transitions: { at: string; action: string; attemptId?: string; executionId?: string; reason?: string }[];
}
export type HumanRequestCreate = Pick<HumanRequest, "owner" | "scope" | "kind" | "title" | "question" | "reason"> & {
  id?: string;
  questions?: HumanRequestQuestion[];
  native?: HumanRequest["native"];
};

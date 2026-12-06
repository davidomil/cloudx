import { isRecord } from "./index.js";

export interface CodexNativeError {
  message: string;
  kind: "retry" | "terminal";
  code?: string;
  requestId?: string;
  incidentId?: string;
  httpStatusCode?: number;
  classification?: "policy" | "access" | "capacity" | "unclassified" | "other";
  observedAt?: string;
  model?: string;
  executionId?: string;
  threadId?: string;
  turnId?: string;
  workerId?: string;
  attemptId?: string;
}

/** Native observations are independent of terminal process liveness. */
export interface CodexNativeWork {
  version: 1;
  tabId: string;
  executionId: string;
  threadId: string;
  updatedAt: string;
  turnId?: string;
  turnStatus?: "running" | "completed" | "interrupted" | "failed";
  goalStatus?: "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";
  lastError?: CodexNativeError;
  attachmentRejection?: { id: string; encodedBytes: number; maxEncodedBytes: number };
  recoveryStatus?: "awaiting_goal_resume" | "awaiting_turn" | "running" | "succeeded" | "failed";
  /** A clean observed native turn resolved the incident; diagnostics and attempt outcomes remain history. */
  incidentResolvedByTurnId?: string;
}

const identity = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(value);
const member = (value: unknown, choices: string[]) => value === undefined || choices.includes(value as string);

export function isCodexNativeWork(value: unknown): value is CodexNativeWork {
  if (!isRecord(value) || value.version !== 1 || !identity(value.tabId) || !identity(value.executionId) || !identity(value.threadId) ||
      typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt)) ||
      value.turnId !== undefined && !identity(value.turnId) ||
      value.incidentResolvedByTurnId !== undefined && !identity(value.incidentResolvedByTurnId) ||
      !member(value.turnStatus, ["running", "completed", "interrupted", "failed"]) ||
      !member(value.goalStatus, ["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]) ||
      !member(value.recoveryStatus, ["awaiting_goal_resume", "awaiting_turn", "running", "succeeded", "failed"])) return false;
  const rejection = value.attachmentRejection;
  if (rejection !== undefined && (!isRecord(rejection) || !identity(rejection.id) ||
      !Number.isSafeInteger(rejection.encodedBytes) || !Number.isSafeInteger(rejection.maxEncodedBytes) ||
      (rejection.maxEncodedBytes as number) <= 0 || (rejection.encodedBytes as number) <= (rejection.maxEncodedBytes as number))) return false;
  return value.lastError === undefined || isCodexNativeError(value.lastError);
}

export function isCodexNativeError(error: unknown): error is CodexNativeError {
  return isRecord(error) && typeof error.message === "string" && error.message.length > 0 && error.message.length <= 1024 &&
    (error.kind === "retry" || error.kind === "terminal") &&
    (error.code === undefined || identity(error.code)) && (error.requestId === undefined || identity(error.requestId)) &&
    (error.incidentId === undefined || identity(error.incidentId)) &&
    member(error.classification, ["policy", "access", "capacity", "unclassified", "other"]) &&
    (error.observedAt === undefined || typeof error.observedAt === "string" && error.observedAt.length <= 64 && Number.isFinite(Date.parse(error.observedAt))) &&
    (error.model === undefined || typeof error.model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/u.test(error.model)) &&
    ["executionId", "threadId", "turnId", "workerId", "attemptId"].every(key => error[key] === undefined || identity(error[key])) &&
    (error.httpStatusCode === undefined || typeof error.httpStatusCode === "number" && Number.isInteger(error.httpStatusCode) && error.httpStatusCode >= 100 && error.httpStatusCode <= 599);
}

/** Project only supported diagnostics; never pass through native content. */
export function parseCodexNativeWork(value: unknown): CodexNativeWork {
  if (!isCodexNativeWork(value)) throw new Error("Invalid Codex native work observation.");
  return {
    version: 1, tabId: value.tabId, executionId: value.executionId, threadId: value.threadId, updatedAt: value.updatedAt,
    ...(value.turnId === undefined ? {} : { turnId: value.turnId }),
    ...(value.turnStatus === undefined ? {} : { turnStatus: value.turnStatus }),
    ...(value.goalStatus === undefined ? {} : { goalStatus: value.goalStatus }),
    ...(value.recoveryStatus === undefined ? {} : { recoveryStatus: value.recoveryStatus }),
    ...(value.incidentResolvedByTurnId === undefined ? {} : { incidentResolvedByTurnId: value.incidentResolvedByTurnId }),
    ...(value.attachmentRejection === undefined ? {} : { attachmentRejection: {
      id: value.attachmentRejection.id, encodedBytes: value.attachmentRejection.encodedBytes, maxEncodedBytes: value.attachmentRejection.maxEncodedBytes
    } }),
    ...(value.lastError === undefined ? {} : { lastError: parseCodexNativeError(value.lastError) })
  };
}

export function parseCodexNativeError(value: unknown): CodexNativeError {
  if (!isCodexNativeError(value)) throw new Error("Invalid Codex native error.");
  return {
    message: value.message, kind: value.kind,
    ...(value.code === undefined ? {} : { code: value.code }),
    ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
    ...(value.incidentId === undefined ? {} : { incidentId: value.incidentId }),
    ...(value.httpStatusCode === undefined ? {} : { httpStatusCode: value.httpStatusCode }),
    ...(value.classification === undefined ? {} : { classification: value.classification }),
    ...(value.observedAt === undefined ? {} : { observedAt: value.observedAt }),
    ...(value.model === undefined ? {} : { model: value.model }),
    ...(value.executionId === undefined ? {} : { executionId: value.executionId }),
    ...(value.threadId === undefined ? {} : { threadId: value.threadId }),
    ...(value.turnId === undefined ? {} : { turnId: value.turnId }),
    ...(value.workerId === undefined ? {} : { workerId: value.workerId }),
    ...(value.attemptId === undefined ? {} : { attemptId: value.attemptId })
  };
}

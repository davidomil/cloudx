import { PluginSessionPreconditionError } from "@cloudx/plugin-api";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FORGE_EXECUTION_PRECONDITION_REASONS, FORGE_EXECUTION_ERROR_CODES, FORGE_EXECUTION_ERROR_TYPES, MAX_FORGE_EXECUTION_FAILURE_CAUSES, MAX_FORGE_EXECUTION_FAILURE_FRAMES } from "@cloudx/shared";
import type { ForgeExecutionFailure, ForgeWorker } from "@cloudx/shared";
import { ForgeExecutionOwnershipError } from "./ForgeExecution.js";
import { ForgeMutationUncertainError, ForgeMergeNotStartedError, ForgeProviderError, ForgeProviderUnavailableError } from "./providers/ForgeProvider.js";

export interface ForgeLogger {
  info(fields: Record<string, unknown>, message?: string): void;
  warn(fields: Record<string, unknown>, message?: string): void;
  error(fields: Record<string, unknown>, message?: string): void;
  debug?(fields: Record<string, unknown>, message?: string): void;
}

export function forgeLog(logger: ForgeLogger | undefined, level: keyof ForgeLogger, event: string, fields: Record<string, unknown>): void {
  try {
    logger?.[level]?.({ ...fields, event }, `Forge ${event}`);
  } catch {
    // Logging must not interrupt worker control or cleanup.
  }
}

export function forgeWorkerContext(worker: ForgeWorker) {
  return {
    workerId: worker.id,
    attemptId: worker.attemptId,
    tabId: worker.tabId,
    workerKind: worker.kind,
    provider: worker.repository.provider,
    number: worker.number,
    changeNumber: worker.changeNumber,
    status: worker.status,
    autoReviewPhase: worker.autoReview?.phase,
  };
}

export type ForgeWorkerLogContext = ReturnType<typeof forgeWorkerContext>;

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const errorTypes = new Set<string>(FORGE_EXECUTION_ERROR_TYPES);
const errorCodes = new Set<string>(FORGE_EXECUTION_ERROR_CODES);
const nativeStackGetter = Object.getOwnPropertyDescriptor(new Error(), "stack")?.get;

export function forgeExecutionFailure(error: unknown, attemptId?: string): ForgeExecutionFailure {
  const result: ForgeExecutionFailure = { ...(attemptId ? { attemptId } : {}), occurredAt: new Date().toISOString(), causes: [], truncated: false };
  const pending: Array<{ value: unknown; parent?: number; relation?: "cause" | "aggregate" }> = [{ value: error }];
  const seen = new Set<object>();
  try {
    while (pending.length && result.causes.length < MAX_FORGE_EXECUTION_FAILURE_CAUSES) {
      const { value, ...link } = pending.shift()!;
      if (value && typeof value === "object") {
        if (seen.has(value)) { result.truncated = true; continue; }
        seen.add(value);
      }
      const constructor = value && typeof value === "object" ? ownValue(Object.getPrototypeOf(value), "constructor") : undefined;
      const name = typeof constructor === "function" ? ownValue(constructor, "name") : undefined;
      const code = ownValue(value, "code");
      const frames = sourceFrames(errorStack(value));
      const parent = result.causes.length;
      result.causes.push({ ...link, type: typeof name === "string" && errorTypes.has(name) ? name as ForgeExecutionFailure["causes"][number]["type"] : "unknown",
        ...(typeof code === "string" && errorCodes.has(code) ? { code: code as ForgeExecutionFailure["causes"][number]["code"] } : {}),
        ...(frames.length ? { frames } : {}) });
      const recovery = value instanceof ForgeExecutionOwnershipError ? ownValue(value, "recovery") : undefined;
      if (recovery === "wait" || recovery === "restore_evidence" || recovery === "host_reboot" || recovery === "repository_settings") result.recovery ??= recovery;
      const precondition = value instanceof PluginSessionPreconditionError ? ownValue(value, "reason") : undefined;
      if (FORGE_EXECUTION_PRECONDITION_REASONS.includes(precondition as NonNullable<ForgeExecutionFailure["precondition"]>))
        result.precondition ??= precondition as ForgeExecutionFailure["precondition"];
      const cause = ownValue(value, "cause");
      if (cause !== undefined) pending.push({ value: cause, parent, relation: "cause" });
      const errors = ownValue(value, "errors");
      if (Array.isArray(errors)) {
        for (let index = 0; index < Math.min(errors.length, MAX_FORGE_EXECUTION_FAILURE_CAUSES); index++)
          pending.push({ value: ownValue(errors, String(index)), parent, relation: "aggregate" });
        if (errors.length > MAX_FORGE_EXECUTION_FAILURE_CAUSES) result.truncated = true;
      }
    }
  } catch {
    // Malformed third-party error objects must not interrupt ownership recovery.
    result.truncated = true;
  }
  result.truncated ||= pending.length > 0;
  if (!result.causes.length) result.causes.push({ type: "unknown" });
  return result;
}

/** Combines only bounded, sanitized diagnostics from the same attempt. */
export function appendForgeCleanupFailure(first: ForgeExecutionFailure, next: ForgeExecutionFailure): ForgeExecutionFailure {
  if (first.attemptId !== next.attemptId) return first;
  const signature = (causes: ForgeExecutionFailure["causes"], index: number): unknown => {
    const { parent: _parent, relation: _relation, ...cause } = causes[index];
    return { ...cause, children: causes.flatMap((child, childIndex) => child.parent === index && child.relation !== "cleanup"
      ? [{ relation: child.relation, cause: signature(causes, childIndex) }] : []) };
  };
  const key = JSON.stringify(signature(next.causes, 0));
  const recorded = first.causes.some((cause, index) => (index === 0 || cause.relation === "cleanup") && JSON.stringify(signature(first.causes, index)) === key);
  const available = MAX_FORGE_EXECUTION_FAILURE_CAUSES - first.causes.length;
  const truncated = first.truncated || next.truncated;
  if (recorded) return { ...first, truncated };
  if (available < 1) return { ...first, truncated: true };
  const additional = next.causes.slice(0, available).map((cause, index) => ({
    ...cause, parent: index === 0 ? 0 : cause.parent! + first.causes.length,
    relation: index === 0 ? "cleanup" as const : cause.relation,
  }));
  return { ...first, truncated: truncated || next.causes.length > available, causes: [...first.causes, ...additional] };
}

export function forgeExecutionRecoveryMessage(failure: ForgeExecutionFailure): string {
  if (!failure.recovery && failure.precondition === "claude_bypass_consent")
    return "Accept Claude Code’s bypass-permissions warning in Settings → Claude, then Resume the worker.";
  if (!failure.recovery && failure.precondition === "claude_bypass_disabled")
    return "Your native Claude policy disables bypass permissions. Ask its owner to change permissions.disableBypassPermissionsMode in Claude Code’s settings.json, then Resume the worker.";
  if (!failure.recovery && failure.precondition === "personality_template_missing")
    return "Restore the worker’s missing personality template in Rules / Skills, then Resume.";
  if (failure.recovery === "repository_settings")
    return "The worker repository must match the current Forge settings. Restore its repository settings, then Resume the retained worker.";
  if (failure.recovery === "wait")
    return "The original execution is still active. Wait for it to finish, then Resume to verify matching completion evidence. Restarting only CloudX does not stop its process tree.";
  if (failure.recovery === "host_reboot")
    return "The legacy execution has no durable ownership evidence. Reboot the host, then Resume to verify the boot change. Restarting only CloudX is insufficient. Local resources were preserved.";
  return "Resume to verify matching process-tree completion evidence. If evidence is missing, restore the original evidence or reboot the host before resuming. Restarting only CloudX cannot prove termination. Local resources were preserved.";
}

function ownValue(value: unknown, key: string): unknown {
  return value && (typeof value === "object" || typeof value === "function") ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

function errorStack(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, "stack");
  if (descriptor?.get && descriptor.get === nativeStackGetter && value instanceof Error)
    return descriptor.get.call(value);
  return descriptor?.value;
}

function sourceFrames(stack: unknown): NonNullable<ForgeExecutionFailure["causes"][number]["frames"]> {
  if (typeof stack !== "string") return [];
  const frames: NonNullable<ForgeExecutionFailure["causes"][number]["frames"]> = [];
  for (const line of stack.slice(0, 16_000).split("\n").slice(1, 65)) {
    const match = line.match(/(?:\(|\s)(?:file:\/\/)?([^\s()]+):(\d{1,7}):(\d{1,7})\)?$/);
    if (!match) continue;
    const relative = path.relative(sourceRoot, match[1]);
    if (relative.length > 512 || !/^(apps|packages)\/[a-zA-Z0-9_-]+\/(src|dist)\/[a-zA-Z0-9_./-]+\.[cm]?[jt]sx?$/.test(relative) || relative.split("/").includes("..") || Number(match[2]) < 1 || Number(match[3]) < 1 || !existsSync(match[1])) continue;
    frames.push({ path: relative, line: Number(match[2]), column: Number(match[3]) });
    if (frames.length === MAX_FORGE_EXECUTION_FAILURE_FRAMES) break;
  }
  return frames;
}

export function forgeErrorFields(error: unknown): Record<string, unknown> {
  const failure = error instanceof ForgeMergeNotStartedError ? error.cause : error;
  if (failure instanceof ForgeMutationUncertainError)
    return { failure: "mutation_uncertain", statusCode: failure.statusCode, dispatch: "unknown",
      ...(failure.diagnostic ? { providerFailure: failure.diagnostic.failure, causeCodes: failure.diagnostic.causeCodes, phase: failure.diagnostic.phase,
        ...(failure.diagnostic.httpStatus === undefined ? {} : { httpStatus: failure.diagnostic.httpStatus }) } : {}) };
  if (failure instanceof ForgeProviderError && failure.diagnostic?.dispatch === "not_started")
    return { failure: "request_not_started", statusCode: failure.statusCode, dispatch: "not_started", phase: failure.diagnostic.phase,
      providerFailure: failure.diagnostic.failure, causeCodes: failure.diagnostic.causeCodes };
  if (failure instanceof ForgeProviderUnavailableError)
    return { failure: failure.failure, statusCode: failure.statusCode, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs };
  if (failure instanceof ForgeProviderError)
    return { failure: "provider_rejected", statusCode: failure.statusCode };
  return { failure: "unknown" };
}

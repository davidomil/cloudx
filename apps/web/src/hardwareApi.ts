import {
  isRecord,
  parseHardwareConnectionObservation,
  parseHardwareItem,
  parseHardwareOwner,
  type HardwareDiagnostics,
  type HardwareMutationResult,
  type HardwareStateView,
  type OperationReceipt,
} from "@cloudx/shared";

export class HardwareApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly requestId?: string,
  ) {
    super(message);
  }
}

async function request(
  path: string,
  options: RequestInit,
  requestId?: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`/api/hardware${path}`, options);
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    throw new HardwareApiError(
      requestId
        ? "The response was lost. Inspect the original receipt before starting new work."
        : "Hardware service disconnected. Reconnect to read current state.",
      requestId ? "OUTCOME_UNKNOWN" : "DISCONNECTED",
      requestId,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HardwareApiError(
      "Hardware service returned an unreadable response.",
      requestId ? "OUTCOME_UNKNOWN" : "INVALID_RESPONSE",
      requestId,
    );
  }
  if (!response.ok) {
    const error = isRecord(body) && isRecord(body.error) ? body.error : body;
    throw new HardwareApiError(
      isRecord(error) && typeof error.message === "string"
        ? error.message
        : isRecord(body) && typeof body.error === "string"
          ? body.error
          : `Hardware request failed (${response.status}).`,
      isRecord(error) && typeof error.code === "string"
        ? error.code
        : "REQUEST_FAILED",
      requestId,
    );
  }
  return body;
}

export async function getHardwareState(
  signal?: AbortSignal,
): Promise<HardwareStateView> {
  const value = await request("/state", { signal, cache: "no-store" });
  return parseHardwareState(value);
}

function validReadiness(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !["ready", "unavailable"].includes(String(value.state)) ||
    (value.reason !== undefined && typeof value.reason !== "string")
  )
    return false;
  if (value.recovery === undefined) return true;
  const recovery = value.recovery;
  return (
    isRecord(recovery) &&
    typeof recovery.phase === "string" &&
    (recovery.errno === undefined || typeof recovery.errno === "string") &&
    ["unchanged", "unconfirmed", "confirmed"].includes(
      String(recovery.durability),
    ) &&
    typeof recovery.authorityReplaced === "boolean" &&
    typeof recovery.nextAction === "string"
  );
}

function validNodeRecovery(value: unknown): boolean {
  if (value === undefined) return true;
  const timestamp = (value: unknown) =>
    typeof value === "string" && Number.isFinite(Date.parse(value));
  return (
    isRecord(value) &&
    ["waiting", "checking", "reconciling", "continued", "decision"].includes(
      String(value.phase),
    ) &&
    typeof value.originalRunId === "string" &&
    Boolean(value.originalRunId) &&
    (value.blockedRunId === undefined ||
      (typeof value.blockedRunId === "string" &&
        value.blockedRunId.length > 0)) &&
    (value.waitingRunIds === undefined ||
      (Array.isArray(value.waitingRunIds) &&
        value.waitingRunIds.length <= 32 &&
        value.waitingRunIds.every(
          (id) => typeof id === "string" && id.length > 0,
        ) &&
        new Set(value.waitingRunIds).size === value.waitingRunIds.length)) &&
    typeof value.reason === "string" &&
    Number.isSafeInteger(value.attempts) &&
    Number(value.attempts) >= 0 &&
    timestamp(value.updatedAt) &&
    (value.lastContactAt === undefined || timestamp(value.lastContactAt)) &&
    (value.nextCheckAt === undefined || timestamp(value.nextCheckAt)) &&
    (value.evidence === undefined || isRecord(value.evidence))
  );
}

function parseHardwareState(value: unknown): HardwareStateView {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.revision) ||
    ![
      "items",
      "tags",
      "groups",
      "types",
      "statusDefinitions",
      "reservations",
      "checkHolds",
      "receipts",
      "history",
    ].every((key) => Array.isArray(value[key])) ||
    !isRecord(value.currentOwner) ||
    !isRecord(value.readiness)
  )
    throw new HardwareApiError(
      "Hardware state is invalid. No empty inventory was substituted.",
      "INVALID_RESPONSE",
    );
  try {
    parseHardwareOwner(value.currentOwner);
    if (
      value.agentReadiness !== undefined &&
      (!Array.isArray(value.agentReadiness) ||
        !value.agentReadiness.every(
          (execution) =>
            isRecord(execution) &&
            typeof execution.tabId === "string" &&
            ["codex", "claude"].includes(String(execution.providerId)) &&
            ["ready", "relaunch_required", "unavailable"].includes(
              String(execution.state),
            ),
        ))
    )
      throw new Error("Invalid execution readiness");
    if (!validReadiness(value.readiness)) throw new Error("Invalid readiness");
    if (
      !(value.reservations as unknown[]).every(
        (reservation) =>
          isRecord(reservation) && validNodeRecovery(reservation.recovery),
      )
    )
      throw new Error("Invalid node recovery");
    for (const summary of value.items as unknown[]) {
      if (
        !isRecord(summary) ||
        !Array.isArray(summary.observations) ||
        !Array.isArray(summary.blockers) ||
        !["available", "held", "ineligible"].includes(
          String(summary.availability),
        )
      )
        throw new Error("Invalid item summary");
      parseHardwareItem(summary.item);
      if (
        summary.reservation !== null &&
        (!isRecord(summary.reservation) ||
          !validNodeRecovery(summary.reservation.recovery))
      )
        throw new Error("Invalid node recovery");
      if (summary.connectionCheck !== undefined)
        parseHardwareConnectionObservation(summary.connectionCheck);
    }
  } catch {
    throw new HardwareApiError(
      "Hardware state is invalid. No empty inventory was substituted.",
      "INVALID_RESPONSE",
    );
  }
  return value as unknown as HardwareStateView;
}

export async function getHardwareDiagnostics(
  signal?: AbortSignal,
): Promise<HardwareDiagnostics> {
  const body = await request("/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "hardware.diagnostics", input: {} }),
    signal,
  });
  const result = isRecord(body) ? body.result : undefined;
  const state = isRecord(result) ? result.state : undefined;
  if (
    !isRecord(result) ||
    !validReadiness(result.readiness) ||
    typeof result.lastConfirmedState !== "boolean" ||
    !isRecord(state) ||
    state.schemaVersion !== 1 ||
    !Number.isSafeInteger(state.revision) ||
    !Number.isSafeInteger(state.nextGeneration) ||
    ![
      "items",
      "tags",
      "groups",
      "statusDefinitions",
      "reservations",
      "checkHolds",
      "receipts",
      "history",
    ].every((key) => Array.isArray(state[key]))
  )
    throw new HardwareApiError(
      "Hardware diagnostics are invalid. No evidence was exported.",
      "INVALID_RESPONSE",
    );
  return result as unknown as HardwareDiagnostics;
}

export async function reconcileHardwareStorage(
  requestId: string,
  signal?: AbortSignal,
): Promise<HardwareStateView> {
  const body = await request(
    "/actions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "hardware.reconcile",
        input: { requestId },
      }),
      signal,
    },
    requestId,
  );
  try {
    return parseHardwareState(isRecord(body) ? body.result : undefined);
  } catch {
    throw new HardwareApiError(
      "The reconciliation response is invalid. Refresh diagnostics before continuing.",
      "OUTCOME_UNKNOWN",
      requestId,
    );
  }
}

export async function callHardwareAction<T = HardwareMutationResult>(
  action: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const body = await request(
    "/actions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, input }),
      signal,
    },
    typeof input.requestId === "string" && action !== "hardware.receipt.get"
      ? input.requestId
      : undefined,
  );
  if (
    !isRecord(body) ||
    !isRecord(body.result) ||
    !(
      (body.result.receipt === null && action === "hardware.receipt.get") ||
      (validReceipt(body.result.receipt) &&
        body.result.receipt.requestId === input.requestId)
    )
  )
    throw new HardwareApiError(
      "Hardware action response is invalid. Inspect its receipt before continuing.",
      action === "hardware.receipt.get"
        ? "INVALID_RESPONSE"
        : "OUTCOME_UNKNOWN",
      typeof input.requestId === "string" ? input.requestId : undefined,
    );
  return body.result as T;
}

export async function stageHardwareSshPassword(
  credentialRefId: string,
  password: string,
  signal?: AbortSignal,
): Promise<{ credentialRefId: string }> {
  if (
    !/^ssh-registration-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      credentialRefId,
    )
  )
    throw new HardwareApiError(
      "Choose a one-time SSH credential reference.",
      "INVALID_INPUT",
    );
  let body: unknown;
  try {
    body = await request(
      `/ssh-passwords/${encodeURIComponent(credentialRefId)}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
        signal,
      },
      credentialRefId,
    );
  } catch (cause) {
    if (cause instanceof HardwareApiError && cause.code === "OUTCOME_UNKNOWN")
      throw new HardwareApiError(
        "The one-time password response was lost. Explicitly retry this same password before continuing.",
        "OUTCOME_UNKNOWN",
        credentialRefId,
      );
    throw cause;
  }
  if (!isRecord(body) || body.credentialRefId !== credentialRefId)
    throw new HardwareApiError(
      "The one-time password response is invalid. Explicitly retry this same password before continuing.",
      "OUTCOME_UNKNOWN",
      credentialRefId,
    );
  return { credentialRefId };
}

function validReceipt(value: unknown): value is OperationReceipt {
  return (
    isRecord(value) &&
    typeof value.requestId === "string" &&
    typeof value.runId === "string" &&
    typeof value.startedAt === "string" &&
    ["running", "succeeded", "failed", "unknown"].includes(
      String(value.state),
    ) &&
    (value.result === undefined || isRecord(value.result)) &&
    (value.error === undefined ||
      (isRecord(value.error) &&
        typeof value.error.code === "string" &&
        typeof value.error.message === "string"))
  );
}

export function getHardwareReceipt(
  requestId: string,
): Promise<{ receipt: OperationReceipt | null }> {
  return callHardwareAction("hardware.receipt.get", { requestId });
}

export function hardwareRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = [...bytes]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

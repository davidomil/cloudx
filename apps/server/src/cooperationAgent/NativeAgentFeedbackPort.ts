import { constants, watch, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import type { CooperationProvider } from "@cloudx/shared";

import { nativeReceiptPath, type AgentCooperationContext } from "./AgentCooperationContext.js";

export interface AgentFeedbackEnvelope {
  recipientTabId: string;
  assignmentGeneration: number;
  boardId: string;
  boardRevision: number;
  eventIds: string[];
  text: string;
  immediate?: boolean;
  executionId?: string;
}
export interface AgentFeedbackDelivery {
  state: "queued" | "nativeAccepted" | "unknown" | "unavailable";
  reason?: string;
  providerTurnId?: string;
}
export interface NativeFeedbackObservation extends AgentFeedbackDelivery {
  tabId: string;
  providerId: CooperationProvider;
  executionId: string;
  boardId: string;
  assignmentGeneration: number;
  eventIds: string[];
  humanRequestId?: string | number;
  responseFingerprint?: string;
}
export interface NativeCooperationTurn {
  tabId: string; providerId: CooperationProvider; executionId: string; providerTurnId: string;
  boardId: string | null; assignmentGeneration: number; status: "running" | "completed" | "failed" | "interrupted";
  startedAt: string; completedAt?: string;
}
export interface NativeHumanRequestObservation {
  tabId: string;
  providerId: "codex" | "claude";
  executionId: string;
  requestId: string | number;
  method: string;
  requestedAt?: string;
  requiresSecureInput?: boolean;
  params: Record<string, unknown>;
  threadId?: string;
  turnId?: string;
  resolution: "pending" | "answered" | "cleared" | "cancelled" | "denied";
  response?: Record<string, unknown>;
}
interface NativeControlLocator {
  version: 1; providerId: CooperationProvider; tabId: string; executionId: string;
  socketPath: string; status: "ready" | "closed"; boundaryEpoch?: number; deliveries: NativeFeedbackObservation[];
  currentTurn?: NativeCooperationTurn;
  humanRequests?: NativeHumanRequestObservation[];
}
interface NativeObservation {
  watcher: FSWatcher;
  pending: Promise<void>;
}

/** Talks only to the native owner already attached to the addressed tab. */
export class NativeAgentFeedbackPort {
  private readonly watchers = new Map<string, NativeObservation>();
  private readonly listeners = new Set<(value: NativeFeedbackObservation) => void>();
  private readonly observed = new Map<string, string>();
  private readonly boundaries = new Map<string, string>();
  private readonly boundaryListeners = new Set<(tabId: string) => void>();
  private readonly turnListeners = new Set<(turn: NativeCooperationTurn) => void>();
  private readonly turns = new Map<string, string>();
  private readonly requestListeners = new Set<(request: NativeHumanRequestObservation) => void>();
  private readonly humanRequests = new Map<string, string>();
  private closed = false;

  constructor(private readonly options: { contexts: AgentCooperationContext }) {}

  onDelivery(listener: (value: NativeFeedbackObservation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onBoundary(listener: (tabId: string) => void): () => void {
    this.boundaryListeners.add(listener);
    return () => this.boundaryListeners.delete(listener);
  }

  onTurn(listener: (turn: NativeCooperationTurn) => void): () => void {
    this.turnListeners.add(listener);
    return () => this.turnListeners.delete(listener);
  }

  onHumanRequest(listener: (request: NativeHumanRequestObservation) => void): () => void {
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  }

  async refresh(tabId?: string): Promise<void> {
    if (tabId) await this.observe(tabId);
    await Promise.all([...this.watchers].filter(([id]) => !tabId || tabId === id).map(([id, observation]) => this.enqueueObservation(id, observation)));
  }

  async answerHumanRequest(input: { tabId: string; executionId: string; requestId: string | number; submissionId: string; response: Record<string, unknown> }): Promise<AgentFeedbackDelivery> {
    const receipt = await this.humanAnswerReceipt(input);
    if (receipt) return receipt;
    let locator: NativeControlLocator;
    try { locator = await this.readCurrentLocator(input.tabId); }
    catch { return { state: "queued", reason: "ownerContinuationRequired" }; }
    if (locator.status !== "ready" || locator.executionId !== input.executionId) return { state: "queued", reason: "ownerContinuationRequired" };
    const context = await this.options.contexts.prepare(input.tabId);
    if (context.executionId !== input.executionId) return { state: "unavailable", reason: "The owning native execution changed." };
    return requestNativeControl(locator.socketPath, { recipientTabId: input.tabId, executionId: input.executionId,
      boardId: context.boardId, assignmentGeneration: context.assignmentGeneration, capability: context.capability,
      eventIds: [`human:${input.submissionId}`], text: "Scoped CloudX human answer",
      humanRequest: { requestId: input.requestId, response: input.response } });
  }

  async humanAnswerReceipt(input: { tabId: string; executionId: string; requestId: string | number; submissionId: string; response: Record<string, unknown> }): Promise<AgentFeedbackDelivery | undefined> {
    let locator: NativeControlLocator;
    try { locator = await this.readCurrentLocator(input.tabId); } catch { return undefined; }
    if (locator.executionId !== input.executionId) return undefined;
    const receipt = locator.deliveries.find(entry => entry.eventIds?.includes(`human:${input.submissionId}`));
    if (!receipt) return undefined;
    if (receipt.humanRequestId !== input.requestId || receipt.responseFingerprint !== createHash("sha256").update(JSON.stringify(input.response)).digest("hex"))
      return { state: "unknown", reason: "The native answer receipt does not match this request and answer." };
    return receipt.state === "nativeAccepted" ? receipt : { state: "unknown", reason: receipt.reason ?? "The native answer has no matching acceptance receipt yet." };
  }

  async deliver(envelope: AgentFeedbackEnvelope): Promise<AgentFeedbackDelivery> {
    if (this.closed) return { state: "unavailable", reason: "Native feedback observation has closed." };
    await this.observe(envelope.recipientTabId);
    let locator: NativeControlLocator;
    try { locator = await this.readCurrentLocator(envelope.recipientTabId); }
    catch (error) {
      return { state: "unavailable", reason: (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "The original AI session has not advertised a cooperation control channel." : "The original AI session control receipt is unreadable." };
    }
    if (locator.version !== 1 || locator.tabId !== envelope.recipientTabId || locator.status !== "ready" ||
      envelope.executionId && envelope.executionId !== locator.executionId ||
      typeof locator.socketPath !== "string" || !path.isAbsolute(locator.socketPath))
      return { state: "unavailable", reason: "The original AI session control channel is not ready." };
    const context = await this.options.contexts.prepare(envelope.recipientTabId);
    if (context.assignmentGeneration !== envelope.assignmentGeneration || context.boardId !== envelope.boardId)
      return { state: "unavailable", reason: "The blackboard assignment changed before native delivery." };
    if (context.providerId && context.providerId !== locator.providerId || context.executionId && context.executionId !== locator.executionId)
      return { state: "unavailable", reason: "The original native execution changed before delivery." };
    return requestNativeControl(locator.socketPath, { ...envelope, capability: context.capability });
  }

  async observe(tabId: string): Promise<void> {
    if (this.closed) return;
    const current = this.watchers.get(tabId);
    if (current) return current.pending;
    const contextPath = this.options.contexts.contextPath(tabId);
    let watcher: FSWatcher;
    try {
      watcher = watch(`${contextPath}.native`, (_event, name) => {
        if (name?.toString().endsWith(".json")) void this.enqueueObservation(tabId, observation);
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const observation = { watcher, pending: Promise.resolve() };
    watcher.on("error", () => { if (this.watchers.get(tabId) === observation) this.forget(tabId); });
    this.watchers.set(tabId, observation);
    await this.enqueueObservation(tabId, observation);
  }

  forget(tabId: string): void {
    this.watchers.get(tabId)?.watcher.close();
    this.watchers.delete(tabId);
    this.boundaries.delete(tabId);
    this.turns.delete(tabId);
    for (const key of this.humanRequests.keys()) if (key.startsWith(`[${JSON.stringify(tabId)},`)) this.humanRequests.delete(key);
    for (const key of this.observed.keys()) if (key.startsWith(`[${JSON.stringify(tabId)},`)) this.observed.delete(key);
  }

  close(): void {
    this.closed = true;
    for (const observation of this.watchers.values()) observation.watcher.close();
    this.watchers.clear();
    this.listeners.clear();
    this.boundaryListeners.clear();
    this.turnListeners.clear();
    this.turns.clear();
    this.requestListeners.clear();
    this.humanRequests.clear();
    this.observed.clear();
    this.boundaries.clear();
  }

  private enqueueObservation(tabId: string, observation: NativeObservation): Promise<void> {
    observation.pending = observation.pending.catch(() => undefined).then(async () => {
      if (this.watchers.get(tabId) === observation) await this.readObservation(tabId, observation);
    });
    return observation.pending;
  }

  private async readCurrentLocator(tabId: string): Promise<NativeControlLocator> {
    const receiptPath = await this.options.contexts.nativeReceiptPath(tabId);
    const locator = await readJson(receiptPath) as NativeControlLocator;
    if (locator.version !== 1 || locator.tabId !== tabId ||
      nativeReceiptPath(this.options.contexts.contextPath(tabId), locator) !== receiptPath ||
      await this.options.contexts.nativeReceiptPath(tabId) !== receiptPath)
      throw new Error("The original native execution changed during observation.");
    return locator;
  }

  private async readObservation(tabId: string, observation: NativeObservation): Promise<void> {
    let locator: NativeControlLocator;
    try { locator = await this.readCurrentLocator(tabId); }
    catch { return; }
    if (this.watchers.get(tabId) !== observation) return;
    if (locator.version !== 1 || locator.tabId !== tabId || !Array.isArray(locator.deliveries)) return;
    for (const request of locator.humanRequests ?? []) {
      if (!["codex", "claude"].includes(locator.providerId) || !["pending", "answered", "cleared", "cancelled", "denied"].includes(request.resolution) ||
        !["string", "number"].includes(typeof request.requestId) || typeof request.method !== "string" || !request.params || typeof request.params !== "object" || request.requestedAt !== undefined && (typeof request.requestedAt !== "string" || !Number.isFinite(Date.parse(request.requestedAt)))) continue;
      const identity = JSON.stringify([tabId, locator.executionId, request.requestId]);
      const fingerprint = JSON.stringify(request);
      if (this.humanRequests.get(identity) === fingerprint) continue;
      this.humanRequests.set(identity, fingerprint);
      for (const listener of this.requestListeners) listener({ ...request, tabId, providerId: locator.providerId, executionId: locator.executionId });
    }
    const boundary = JSON.stringify([locator.providerId, locator.executionId, locator.boundaryEpoch ?? 0]);
    if (this.boundaries.get(tabId) !== boundary && locator.status === "ready") {
      this.boundaries.set(tabId, boundary);
      for (const listener of this.boundaryListeners) listener(tabId);
    }
    if (this.watchers.get(tabId) !== observation) return;
    if (locator.currentTurn?.providerTurnId) {
      const currentTurn = { ...locator.currentTurn, tabId, providerId: locator.providerId, executionId: locator.executionId };
      const fingerprint = JSON.stringify(currentTurn);
      if (this.turns.get(tabId) !== fingerprint) {
        this.turns.set(tabId, fingerprint);
        for (const listener of this.turnListeners) listener(currentTurn);
      }
    }
    for (const delivery of locator.deliveries) {
      if (this.watchers.get(tabId) !== observation) return;
      if (!Array.isArray(delivery.eventIds) || !["nativeAccepted", "unknown"].includes(delivery.state)) continue;
      const identity = JSON.stringify([tabId, locator.executionId, delivery.eventIds]);
      const fingerprint = JSON.stringify(delivery);
      if (this.observed.get(identity) === fingerprint) continue;
      this.observed.set(identity, fingerprint);
      const value = { ...delivery, tabId, providerId: locator.providerId, executionId: locator.executionId };
      for (const listener of this.listeners) listener(value);
    }
  }
}

function requestNativeControl(socketPath: string, request: Record<string, unknown>): Promise<AgentFeedbackDelivery> {
  return new Promise(resolve => {
    const socket = net.connect(socketPath);
    let sent = false;
    let input = "";
    let settled = false;
    const finish = (result: AgentFeedbackDelivery) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(10000, () => finish({ state: sent ? "unknown" : "unavailable", reason: "The original native control channel did not acknowledge delivery." }));
    socket.on("error", () => finish({ state: sent ? "unknown" : "unavailable", reason: "The original native control channel disconnected." }));
    socket.on("connect", () => { sent = true; socket.write(`${JSON.stringify(request)}\n`); });
    socket.on("data", chunk => {
      input += chunk;
      if (Buffer.byteLength(input) > 128 * 1024) { finish({ state: "unknown", reason: "The native control receipt exceeds its bound." }); return; }
      if (!input.includes("\n")) return;
      try {
        const result = JSON.parse(input.slice(0, input.indexOf("\n")));
        if (!["queued", "nativeAccepted", "unknown", "unavailable"].includes(result.state)) throw new Error("invalid receipt");
        finish(result);
      } catch { finish({ state: "unknown", reason: "The native control receipt is invalid." }); }
    });
    socket.on("close", () => finish({ state: sent ? "unknown" : "unavailable", reason: "The native control channel closed before acknowledgment." }));
  });
}

async function readJson(filePath: string): Promise<unknown> {
  const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("Invalid native cooperation state.");
    return JSON.parse(await handle.readFile("utf8"));
  } finally { await handle.close(); }
}

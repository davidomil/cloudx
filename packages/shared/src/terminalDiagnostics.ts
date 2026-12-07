import { isRecord } from "./index.js";

export interface TerminalScreenDiagnostics {
  pendingBytes: number;
  pendingChunks: number;
  pendingOperations: number;
  oldestPendingMs: number;
  incompleteSequenceBytes: number;
  activeParseBytes: number;
  parsedBytes: number;
  parsedBatches: number;
  lastProgressAt: number | null;
  lastParseMs: number;
  maxParseMs: number;
  lastAttachMs: number | null;
  maxAttachMs: number;
  attachTimeouts: number;
  failure?: string;
}

export interface TerminalMirrorDiagnostics {
  tabId: string;
  recoverable: boolean;
  recovering: boolean;
  rebuilds: number;
  screen: TerminalScreenDiagnostics;
  native: {
    turnStatus: string | null;
    goalStatus: string | null;
    errorState: "none" | "retrying" | "unresolved" | "historical" | "resolved";
    errorCode: string | null;
    errorKind: "retry" | "terminal" | null;
  };
}

export interface TerminalResourceSample {
  scope: "web-process-cgroup";
  sampledAt: number;
  intervalMs: number | null;
  eventLoopUtilization: number | null;
  memoryPressure: { someAvg10: number | null; fullAvg10: number | null };
  totals: TerminalResourceCounters;
  deltas: TerminalResourceCounters;
}

export interface TerminalResourceCounters {
  memoryHigh: number | null;
  socketThrottled: number | null;
  oom: number | null;
  oomKill: number | null;
  cpuThrottled: number | null;
}

export function parseTerminalResourceSample(value: unknown): TerminalResourceSample {
  const invalid = (): never => { throw new Error("Invalid terminal resource sample."); };
  const number = (input: unknown): number => typeof input === "number" && Number.isFinite(input) && input >= 0 ? input : invalid();
  const nullable = (input: unknown) => input === null ? null : number(input);
  const counters = (input: unknown): TerminalResourceCounters => {
    if (!isRecord(input)) return invalid();
    return { memoryHigh: nullable(input.memoryHigh), socketThrottled: nullable(input.socketThrottled), oom: nullable(input.oom), oomKill: nullable(input.oomKill), cpuThrottled: nullable(input.cpuThrottled) };
  };
  if (!isRecord(value) || value.scope !== "web-process-cgroup" || !isRecord(value.memoryPressure)) return invalid();
  const utilization = nullable(value.eventLoopUtilization);
  if (utilization !== null && utilization > 1) return invalid();
  return { scope: value.scope, sampledAt: number(value.sampledAt), intervalMs: nullable(value.intervalMs), eventLoopUtilization: utilization,
    memoryPressure: { someAvg10: nullable(value.memoryPressure.someAvg10), fullAvg10: nullable(value.memoryPressure.fullAvg10) }, totals: counters(value.totals), deltas: counters(value.deltas) };
}

/** Project diagnostic scalars only. Never transport terminal or provider bodies. */
export function parseTerminalMirrorDiagnostics(value: unknown): TerminalMirrorDiagnostics {
  const invalid = (): never => { throw new Error("Invalid terminal mirror diagnostics."); };
  if (!isRecord(value) || typeof value.tabId !== "string" || !value.tabId || typeof value.recoverable !== "boolean" || typeof value.recovering !== "boolean" || !isRecord(value.screen) || !isRecord(value.native)) return invalid();
  const number = (input: unknown): number => typeof input === "number" && Number.isFinite(input) && input >= 0 ? input : invalid();
  const nullableNumber = (input: unknown) => input === null ? null : number(input);
  const nullableText = (input: unknown): string | null => input === null ? null : typeof input === "string" && input.length <= 128 ? input : invalid();
  const source = value.screen;
  const screen: TerminalScreenDiagnostics = {
    pendingBytes: number(source.pendingBytes), pendingChunks: number(source.pendingChunks), pendingOperations: number(source.pendingOperations),
    oldestPendingMs: number(source.oldestPendingMs), incompleteSequenceBytes: number(source.incompleteSequenceBytes), activeParseBytes: number(source.activeParseBytes),
    parsedBytes: number(source.parsedBytes), parsedBatches: number(source.parsedBatches), lastProgressAt: nullableNumber(source.lastProgressAt),
    lastParseMs: number(source.lastParseMs), maxParseMs: number(source.maxParseMs), lastAttachMs: nullableNumber(source.lastAttachMs),
    maxAttachMs: number(source.maxAttachMs), attachTimeouts: number(source.attachTimeouts),
    ...(source.failure === undefined ? {} : { failure: typeof source.failure === "string" && source.failure.length <= 512 ? source.failure : invalid() })
  };
  const native = value.native;
  if (!["none", "retrying", "unresolved", "historical", "resolved"].includes(native.errorState as string) || ![null, "retry", "terminal"].includes(native.errorKind as string | null)) return invalid();
  return { tabId: value.tabId, recoverable: value.recoverable, recovering: value.recovering, rebuilds: number(value.rebuilds), screen,
    native: { turnStatus: nullableText(native.turnStatus), goalStatus: nullableText(native.goalStatus), errorState: native.errorState as TerminalMirrorDiagnostics["native"]["errorState"], errorCode: nullableText(native.errorCode), errorKind: native.errorKind as "retry" | "terminal" | null } };
}

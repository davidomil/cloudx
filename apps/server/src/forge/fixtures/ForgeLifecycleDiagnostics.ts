import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { ForgeWorker } from "@cloudx/shared";

interface Identity {
  workerId?: string;
  attemptId?: string;
}

interface Phase extends Identity {
  name: string;
  startedMs: number;
  durationMs: number;
  state: "running" | "passed" | "failed";
}

interface TestOutcome {
  name: string;
  failed: boolean;
  signal: AbortSignal;
}

// Keep only structural error information. Assertion messages and stacks can
// contain prompts, terminal output, credentials, and complete conversations.
function failure(error: unknown) {
  return {
    kind: error instanceof Error && error.name === "AssertionError" ? "assertion" : "error",
    code: error instanceof Error && "code" in error && typeof error.code === "string"
      && /^[A-Z_]{1,32}$/.test(error.code) ? error.code : undefined,
  };
}

export class ForgeLifecycleDiagnostics {
  readonly file: string;
  private readonly started = performance.now();
  private readonly active = new Set<Phase>();
  private readonly completed: Phase[] = [];
  private omittedPhases = 0;
  private closing = false;
  private lastRejection?: { error: unknown; phase: Phase };
  private checkpoint?: () => void;

  constructor(directory = "test-results/fixtures") {
    this.file = path.resolve(directory, `${randomUUID()}.json`);
  }

  async phase<T>(name: string, action: () => Promise<T>, identity: Identity = {}): Promise<T> {
    if (this.closing && !name.startsWith("teardown."))
      throw new Error("Forge lifecycle fixture is closing.");
    const started = performance.now();
    const phase: Phase = {
      name: token(name),
      workerId: uuid(identity.workerId),
      attemptId: uuid(identity.attemptId),
      startedMs: Math.round(started - this.started),
      durationMs: 0,
      state: "running",
    };
    this.active.add(phase);
    if (this.closing) this.checkpoint?.();
    try {
      const result = await action();
      phase.state = "passed";
      return result;
    } catch (error) {
      phase.state = "failed";
      if (!this.lastRejection || this.lastRejection.error !== error) this.lastRejection = { error, phase };
      throw error;
    } finally {
      phase.durationMs = Math.round(performance.now() - started);
      this.active.delete(phase);
      this.completed.push(phase);
      if (this.completed.length > 64) {
        this.completed.shift();
        this.omittedPhases++;
      }
    }
  }

  async teardown(outcome: TestOutcome, context: { workers: ForgeWorker[]; terminalCount: number }, cleanup: () => Promise<void>): Promise<void> {
    this.closing = true;
    const now = performance.now() - this.started;
    // Copy before cleanup can settle or reject any of the running operations.
    const phases = [...this.completed, ...this.active].slice(-80).map(phase => ({
      ...phase,
      durationMs: phase.state === "running" ? Math.max(0, Math.round(now - phase.startedMs)) : phase.durationMs,
    }));
    const report = {
      kind: "forge-lifecycle-failure",
      trust: "untrusted-candidate-output",
      test: outcome.name.slice(0, 256),
      primaryFailure: outcome.failed || outcome.signal.aborted ? {
        kind: outcome.signal.aborted ? "timeout-or-cancellation" : "test-failure",
        lastRejectedPhase: this.lastRejection ? { ...this.lastRejection.phase } : undefined,
        activePhases: phases.filter(phase => phase.state === "running").slice(-16),
      } : undefined,
      phases,
      omittedPhases: this.omittedPhases + Math.max(0, this.completed.length + this.active.size - 80),
      context: {
        terminalCount: context.terminalCount,
        omittedWorkers: Math.max(0, context.workers.length - 8),
        workers: context.workers.slice(-8).map(worker => ({
          workerId: uuid(worker.id),
          attemptId: uuid(worker.attemptId),
          tabId: uuid(worker.tabId),
          kind: token(worker.kind),
          status: token(worker.status),
          headSha: worker.headSha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(worker.headSha) ? worker.headSha : undefined,
          completionReportAttached: Boolean(worker.completion?.report),
          nativeTurn: worker.completion?.turn ? token(worker.completion.turn.status) : undefined,
          rebasePhase: worker.rebaseRecovery ? token(worker.rebaseRecovery.phase) : undefined,
          rebaseLaunch: worker.rebaseRecovery?.launch ? token(worker.rebaseRecovery.launch.state) : undefined,
        })),
      },
      cleanup: { state: "running", durationMs: 0, failure: undefined as ReturnType<typeof failure> | undefined },
      cleanupPhases: [] as Phase[],
      cleanupInterruption: undefined as { durationMs: number; phases: Phase[] } | undefined,
    };
    let exportError: unknown;
    const save = () => {
      try {
        const data = JSON.stringify(report);
        if (Buffer.byteLength(data) > 64 * 1024) throw new Error("Forge lifecycle diagnostic exceeds the fixture report limit.");
        mkdirSync(path.dirname(this.file), { recursive: true });
        writeFileSync(`${this.file}.tmp`, data);
        renameSync(`${this.file}.tmp`, this.file);
      } catch (error) {
        exportError = error;
      }
    };
    if (report.primaryFailure) save();
    const started = performance.now();
    const cleanupPhases = () => [...this.completed, ...this.active].filter(phase => phase.name.startsWith("teardown.")).slice(-16).map(phase => ({
      ...phase,
      durationMs: phase.state === "running" ? Math.max(0, Math.round(performance.now() - this.started - phase.startedMs)) : phase.durationMs,
    }));
    this.checkpoint = () => {
      if (!report.primaryFailure) return;
      report.cleanup.durationMs = Math.round(performance.now() - started);
      report.cleanupPhases = cleanupPhases();
      save();
    };
    const interrupted = () => {
      report.cleanup.state = "interrupted";
      report.cleanup.failure = { kind: "timeout-or-cancellation", code: undefined };
      report.cleanup.durationMs = Math.round(performance.now() - started);
      report.cleanupPhases = cleanupPhases();
      report.cleanupInterruption = { durationMs: report.cleanup.durationMs, phases: report.cleanupPhases };
      save();
    };
    outcome.signal.addEventListener("abort", interrupted, { once: true });
    try {
      await cleanup();
      report.cleanup.state = report.cleanupInterruption ? "interrupted" : "passed";
    } catch (error) {
      report.cleanup.state = "failed";
      report.cleanup.failure = failure(error);
      throw error;
    } finally {
      outcome.signal.removeEventListener("abort", interrupted);
      this.checkpoint = undefined;
      report.cleanup.durationMs = Math.round(performance.now() - started);
      report.cleanupPhases = cleanupPhases();
      if (report.primaryFailure || report.cleanup.failure) save();
    }
    if (exportError) throw exportError;
  }
}

function uuid(value: string | undefined): string | undefined {
  return value && /^[a-f0-9-]{36}$/.test(value) ? value : undefined;
}

function token(value: string): string {
  return /^[a-zA-Z_.-]{1,64}$/.test(value) ? value : "omitted";
}

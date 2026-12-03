import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

interface DisposableService {
  dispose(): Promise<void>;
}

interface Phase {
  name: string;
  state: "running" | "passed" | "failed";
  durationMs?: number;
}

// Test-only ownership for the real snapshot integration workload. A runner
// timeout rejects its wait; it does not stop the async body or filesystem IO.
export class RetainedSnapshotFixture {
  private readonly cancellation = new AbortController();
  private readonly services = new Set<DisposableService>();
  private readonly phases: Phase[] = [];
  private body?: Promise<unknown>;
  private bodyFailure?: unknown;
  private closing?: Promise<void>;
  readonly signal: AbortSignal;
  readonly diagnosticFile: string;

  constructor(
    readonly root: string,
    private readonly testSignal: AbortSignal,
    private readonly options: {
      drainMs?: number;
      diagnostics?: string;
      name?: string;
    } = {},
  ) {
    this.signal = AbortSignal.any([testSignal, this.cancellation.signal]);
    this.diagnosticFile = path.resolve(
      options.diagnostics ?? "test-results/fixtures",
      `${randomUUID()}.json`,
    );
  }

  run(body: () => Promise<void>): Promise<void> {
    if (this.body) throw new Error("Fixture body is already owned.");
    this.signal.throwIfAborted();
    const pending = Promise.resolve().then(() => {
      this.signal.throwIfAborted();
      return body();
    });
    this.body = pending;
    void pending.catch((error) => {
      this.bodyFailure = error;
    });
    return pending;
  }

  async phase<T>(name: string, action: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    const phase: Phase = { name, state: "running" };
    this.phases.push(phase);
    const started = performance.now();
    try {
      const value = await action();
      phase.state = "passed";
      this.signal.throwIfAborted();
      return value;
    } catch (error) {
      phase.state = "failed";
      throw error;
    } finally {
      phase.durationMs = Math.round(performance.now() - started);
    }
  }

  service<T extends DisposableService>(create: () => T): T {
    this.signal.throwIfAborted();
    const service = create();
    this.services.add(service);
    return service;
  }

  close(bodyState = "unknown"): Promise<void> {
    return (this.closing ??= this.removeAfterDrain(bodyState));
  }

  private async removeAfterDrain(bodyState: string): Promise<void> {
    this.cancellation.abort(new Error("Retained snapshot fixture is closing."));
    const cleanup: {
      state: string;
      durationMs?: number;
      directoryRemoved: boolean;
      error?: ReturnType<typeof failure>;
    } = {
      state: "draining",
      directoryRemoved: false,
    };
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let bodySettled = !this.body;
    const disposals = [...this.services].map(async (service) =>
      service.dispose(),
    );
    const disposalStates: string[] = disposals.map(() => "pending");
    disposals.forEach((disposal, index) => {
      void disposal.then(
        () => {
          disposalStates[index] = "fulfilled";
        },
        () => {
          disposalStates[index] = "rejected";
        },
      );
    });
    const body = this.body?.then(
      () => {
        bodySettled = true;
      },
      () => {
        bodySettled = true;
      },
    );
    try {
      const results = await Promise.race([
        Promise.allSettled([body, ...disposals]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Fixture drain deadline exceeded.")),
            this.options.drainMs ?? 5_000,
          );
        }),
      ]);
      const failed = results.filter((result) => result.status === "rejected");
      if (failed.length)
        throw new AggregateError(
          failed.map((result) => result.reason),
          "Owned service disposal failed.",
        );
      cleanup.state = "removing";
      await fs.rm(this.root, { recursive: true, force: true });
      cleanup.directoryRemoved = true;
      cleanup.state = "passed";
    } catch (error) {
      cleanup.state = "incomplete";
      cleanup.error = failure(error);
      throw new Error(
        `Retained snapshot fixture cleanup incomplete; inspect ${this.diagnosticFile}. Fixture root: ${this.root}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
      cleanup.durationMs = Math.round(performance.now() - started);
      const report = {
        name: this.options.name ?? "Retained snapshot fixture",
        root: this.root,
        bodyState,
        primaryFailure: failure(
          this.testSignal.aborted ? this.testSignal.reason : this.bodyFailure,
        ),
        phases: this.phases,
        cleanup,
        ownedWork: {
          bodySettled,
          disposalStates,
          activePhases: this.phases
            .filter((phase) => phase.state === "running")
            .map((phase) => phase.name),
        },
      };
      await fs.mkdir(path.dirname(this.diagnosticFile), { recursive: true });
      await fs.writeFile(this.diagnosticFile, JSON.stringify(report, null, 2));
    }
  }
}

interface Failure {
  name?: string;
  message: string;
  stack?: string;
  code?: string;
  causes?: (Failure | undefined)[];
  truncated?: boolean;
}

function failure(error: unknown, depth = 0): Failure | undefined {
  if (error === undefined) return undefined;
  if (!(error instanceof Error))
    return {
      message: String(error).slice(0, 256),
      truncated: String(error).length > 256,
    };
  const code =
    "code" in error && typeof error.code === "string" ? error.code : undefined;
  const causes =
    error instanceof AggregateError
      ? error.errors
      : error.cause
        ? [error.cause]
        : [];
  // Two error trees (body and cleanup) must fit the verifier's 64 KiB report.
  // Limit width, depth and strings, including JSON's six-byte control escapes.
  return {
    name: error.name.slice(0, 64),
    message: error.message.slice(0, 256),
    stack: error.stack?.slice(0, 512),
    code: code?.slice(0, 64),
    causes:
      depth < 1
        ? causes.slice(0, 3).map((cause) => failure(cause, depth + 1))
        : undefined,
    truncated:
      error.name.length > 64 ||
      error.message.length > 256 ||
      (error.stack?.length ?? 0) > 512 ||
      (code?.length ?? 0) > 64 ||
      causes.length > (depth < 1 ? 3 : 0),
  };
}

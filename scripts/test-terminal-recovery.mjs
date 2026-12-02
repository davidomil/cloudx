import fs from "node:fs/promises";
import { stopTestProcess } from "./test-terminal-broker.mjs";

export async function cleanupTerminalRecovery({
  server,
  broker,
  root,
  attachLogs,
  onStep = (_step, _state) => {},
}) {
  const failures = [];
  for (const [step, cleanup] of [
    ["Stop web server", () => stopTestProcess(server)],
    ["Stop terminal broker", () => stopTestProcess(broker)],
    ["Attach diagnostic logs", attachLogs],
    [
      "Remove fixture directory",
      () => root && fs.rm(root, { recursive: true, force: true }),
    ],
  ]) {
    try {
      onStep(step, "started");
      await cleanup();
      onStep(step, "passed");
    } catch (error) {
      onStep(step, "failed");
      failures.push({ step, error });
    }
  }
  if (failures.length) {
    throw new AggregateError(
      failures.map(({ error }) => error),
      `Terminal recovery cleanup failed:\n${failures.map(({ step, error }) => `${step}: ${error}`).join("\n")}`,
    );
  }
}

// Playwright races callbacks against deadlines. Own the original promises so
// resource cleanup cannot race a callback which lost that race.
export class TerminalRecoveryOperations {
  controller = new AbortController();
  pending = new Set();
  events = [];
  started = performance.now();

  get signal() {
    return this.controller.signal;
  }

  /** @param {string} phase @param {Record<string, unknown>} details */
  record(phase, details = {}) {
    this.events.push({
      phase,
      elapsedMs: Math.round(performance.now() - this.started),
      ...details,
    });
    this.events = this.events.slice(-64);
  }

  /**
   * @template T
   * @param {string} phase
   * @param {(signal: AbortSignal) => Promise<T>} operation
   * @returns {Promise<T>}
   */
  run(phase, operation) {
    this.signal.throwIfAborted();
    const started = performance.now();
    this.record(phase, { state: "started" });
    const task = Promise.resolve().then(() => {
      this.signal.throwIfAborted();
      return operation(this.signal);
    });
    this.pending.add(task);
    const settled = (state, error) => {
      this.pending.delete(task);
      this.record(phase, {
        state,
        durationMs: Math.round(performance.now() - started),
        ...(error ? { error: String(error).slice(0, 2048) } : {}),
      });
    };
    task.then(
      () => settled("passed"),
      (error) => settled("failed", error),
    );
    return task;
  }

  async cancelAndDrain(closeBrowser) {
    this.record("cancel operations", { pending: this.pending.size });
    this.controller.abort(new Error("Terminal recovery fixture is closing."));
    try {
      await closeBrowser();
    } finally {
      while (this.pending.size) await Promise.allSettled([...this.pending]);
      this.record("operations settled", { pending: this.pending.size });
    }
  }
}

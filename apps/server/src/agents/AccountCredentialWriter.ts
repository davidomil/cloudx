import { fileURLToPath } from "node:url";
import type { TerminalExecutionBinding } from "@cloudx/plugin-api";
import { isConfirmedAgentCliFailure, runSupervisedAgentCli, type AgentCliRunner, type SupervisedAgentCliRuntime } from "./agentCli.js";

export class AccountCredentialWriter {
  #accepting = true;
  #work: Promise<unknown>[] = [];
  #failure?: { error: unknown };
  #cleanup: Array<() => Promise<void>> = [];
  #joined?: Promise<void>;

  constructor(
    private readonly reserveExecution: () => Promise<{ execution: TerminalExecutionBinding; cleanup: () => Promise<void>; complete?: () => Promise<void> }>,
    private readonly assertOwnerCurrent: () => void,
    private readonly signal?: AbortSignal,
    private readonly supervision?: SupervisedAgentCliRuntime & { helper: string },
  ) {}

  assertCurrent(): void {
    if (!this.#accepting) throw new Error("Account credential writer enrollment is closed.");
    if (this.#failure) throw this.#failure.error;
    this.assertOwnerCurrent();
  }

  retainCleanup(operation: () => Promise<void>): void {
    this.assertCurrent();
    if (this.#cleanup.length >= 128) {
      this.#failure ??= { error: new Error("Account credential writer cleanup budget is exhausted.") };
      throw this.#failure.error;
    }
    this.#cleanup.push(operation);
  }

  readonly runCli: AgentCliRunner = (command, args, options = {}) => {
    if (!this.#accepting) return Promise.reject(new Error("Account credential writer enrollment is closed."));
    if (this.#work.length >= 128) return Promise.reject(new Error("Account credential writer child budget is exhausted."));
    options = { ...options, signal: AbortSignal.any([...(this.signal ? [this.signal] : []), ...(options.signal ? [options.signal] : [])]) };
    const operation = (async () => {
      this.assertCurrent();
      options.signal?.throwIfAborted();
      const { execution, cleanup, complete } = await this.reserveExecution();
      this.#cleanup.push(cleanup);
      this.assertOwnerCurrent();
      const helper = this.supervision?.helper ?? fileURLToPath(new URL("../../helpers/terminal-supervisor.py", import.meta.url));
      try {
        const result = await runSupervisedAgentCli(command, args, options, helper, execution, undefined, this.supervision);
        await complete?.();
        this.assertOwnerCurrent();
        return { result };
      } catch (error) {
        this.assertOwnerCurrent();
        if (!isConfirmedAgentCliFailure(error, execution)) throw error;
        await complete?.();
        return { error };
      }
    })();
    this.#work.push(operation);
    void operation.catch(error => { this.#failure ??= { error }; });
    return operation.then(outcome => {
      if ("error" in outcome) throw outcome.error;
      return outcome.result;
    });
  };

  join(): Promise<void> {
    this.#accepting = false;
    this.#joined ??= this.joinAndClean();
    return this.#joined;
  }

  private async joinAndClean(): Promise<void> {
    const results = await Promise.allSettled(this.#work);
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map(result => result.reason);
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "Original account credential children remain unresolved.");
    if (this.#failure) throw this.#failure.error;
    this.assertOwnerCurrent();
    for (const cleanup of [...this.#cleanup].reverse()) {
      await cleanup();
      this.assertOwnerCurrent();
    }
  }
}

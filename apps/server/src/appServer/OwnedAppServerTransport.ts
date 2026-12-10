import { spawn, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError, type PreparedAgentLaunch, type TerminalExecutionBinding } from "@cloudx/plugin-api";

import { AppServerContext } from "../sessionStore.js";
import { TerminalSupervisor } from "../terminal/TerminalSupervisor.js";
import { StdioAppServerTransport } from "./AppServerClient.js";

export class AppServerOwnershipError extends PluginSessionOwnershipError {}

/** Owns preparatory Codex RPCs and every descendant until the TUI can take over. */
export class OwnedAppServerTransport extends StdioAppServerTransport {
  private termination?: Promise<void>;
  private constructor(owner: AppServerContext, reservation: symbol, private readonly nativeProcess: ChildProcessByStdio<Writable, Readable, null>, private readonly supervisor: TerminalSupervisor) {
    super(owner, { process: nativeProcess, stop: () => supervisor.kill(), reservation });
  }

  async finish(): Promise<void> {
    this.nativeProcess.stdin.end();
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        this.supervisor.completion,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Codex conversation writer did not close before the shutdown deadline.")), 5_000);
        }),
      ]);
      if (result.error) {
        if (this.supervisor.isConfirmedCleanupDiagnostic(result.error)) throw result.error;
        throw new AppServerOwnershipError("Codex conversation shutdown did not confirm descendant ownership.", { cause: result.error });
      }
      if (result.event.exitCode !== 0 || result.event.signal)
        throw new Error("Codex conversation writer did not exit cleanly.");
    } finally { clearTimeout(timer); }
  }

  static async create(owner: AppServerContext, launch: PreparedAgentLaunch, signal?: AbortSignal): Promise<OwnedAppServerTransport> {
    if (!(owner instanceof AppServerContext)) throw new Error("Owned app-server work requires its original SessionStore child.");
    const operationSignal = signal ? AbortSignal.any([owner.signal, signal]) : owner.signal;
    const assertActive = () => {
      operationSignal.throwIfAborted();
      owner.assertActive();
    };
    assertActive();
    const reservation = owner.reserveTransport();
    let execution: TerminalExecutionBinding | undefined;
    let directory: string | undefined;
    let supervisor: TerminalSupervisor | undefined;
    let transport: OwnedAppServerTransport | undefined;
    let notDispatched = true;
    try {
      if (process.platform !== "linux") throw new Error("Owned Codex sessions require Linux subreaper support.");
      const helper = fileURLToPath(new URL("../../helpers/terminal-supervisor.py", import.meta.url));
      await fs.access(helper);
      assertActive();
      execution = await launch.prepareExecution?.();
      directory = execution?.directory;
      assertActive();
      directory ??= await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-"));
      assertActive();
      if (execution && (await fs.readdir(directory)).length) throw new Error("App-server execution receipt directory must be empty before launch.");
      assertActive();
      notDispatched = false;
      const native = spawn("python3", ["-I", "-S", helper, directory, String(process.pid), JSON.stringify(execution ?? null), launch.command, ...launch.configurationArgs, "app-server", "--listen", "stdio://"], {
        cwd: launch.cwd, env: launch.env, stdio: ["pipe", "pipe", "ignore"],
      });
      if (!native.pid) {
        const cause = await new Promise<Error | undefined>((resolve) => {
          let failure: Error | undefined;
          native.on("error", error => { failure = error; });
          native.once("close", () => resolve(failure));
        });
        notDispatched = cause !== undefined;
        throw new Error("Owned Codex sessions require Python 3.9 or newer on PATH.", { cause });
      }
      supervisor = new TerminalSupervisor({
        pid: native.pid,
        kill: signal => { native.kill(signal as NodeJS.Signals); },
        onExit: listener => {
          const exit = (code: number | null) => listener({ exitCode: code ?? 125 });
          native.once("close", exit);
          return { dispose: () => native.off("close", exit) };
        },
      }, directory, execution);
      transport = new OwnedAppServerTransport(owner, reservation, native, supervisor);
      // Cancellation must wait until Python has installed its shutdown handlers.
      await supervisor.ready();
      assertActive();
      return transport;
    } catch (error) {
      if (supervisor) {
        try { await (transport ? transport.terminate() : supervisor.terminate()); } catch (cleanupError) {
          throw new PluginSessionLaunchCleanupError(error, cleanupError, "Codex conversation preparation failed and process ownership is unresolved.");
        }
      } else if (execution && notDispatched && launch.recordExecutionNotDispatched) {
        try { await launch.recordExecutionNotDispatched(execution.executionId); } catch (cleanupError) {
          throw new PluginSessionLaunchCleanupError(error, cleanupError, "Codex conversation was not dispatched, but its durable ownership proof could not be saved.");
        }
      } else if (!execution && directory) await fs.rm(directory, { recursive: true, force: true });
      throw error;
    } finally { owner.cancelTransportReservation(reservation); }
  }

  override async dispose(): Promise<void> {
    await this.terminate();
  }

  terminate(): Promise<void> {
    this.termination ??= (async () => {
      this.close();
      try { await this.supervisor.terminate(); } catch (error) {
        if (!this.supervisor.isConfirmedCleanupDiagnostic(error))
          throw new AppServerOwnershipError("Codex conversation process ownership is unresolved. Local resources were preserved.", { cause: error });
      }
    })();
    return this.termination;
  }
}

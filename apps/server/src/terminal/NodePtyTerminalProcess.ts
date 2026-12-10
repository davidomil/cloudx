import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { IPty } from "node-pty";

import type { TerminalProducer, TerminalProducerFactory, TerminalSpawnOptions } from "./TerminalProcess.js";
import { TerminalSupervisor, type TerminalExit } from "./TerminalSupervisor.js";
import { terminalSupervisorSource } from "./TerminalSupervisorRuntime.js";
import { OriginalBrokerCredentialPrograms, isManagedCredentialSpawnOptions } from "../../../../scripts/release/original-broker-credential-programs.mjs";
import { isManagedProgramEnvironment } from "./ManagedProgramEnvironment.js";

export class NodePtyTerminalProcess implements TerminalProducer {
  private exited = false;
  private exitEvent: TerminalExit | undefined;
  private readonly exitListeners = new Set<(event: TerminalExit) => void>();
  private readonly dataListeners = new Set<(data: string) => void>();
  private initialOutput = "";
  private outputAttached = false;

  constructor(private readonly process: IPty, private readonly supervisor: Pick<TerminalSupervisor, "completion" | "kill" | "terminate">) {
    process.onExit(() => { this.exited = true; });
    process.onData((data) => {
      if (!this.outputAttached) this.initialOutput = (this.initialOutput + data).slice(-256 * 1024);
      for (const listener of this.dataListeners) listener(data);
    });
    void supervisor.completion.then(({ event }) => {
      this.exitEvent = event;
      for (const listener of this.exitListeners) listener(event);
      this.exitListeners.clear();
    });
  }

  onData(listener: (data: string) => void): () => void {
    this.dataListeners.add(listener);
    if (!this.outputAttached) {
      this.outputAttached = true;
      if (this.initialOutput) listener(this.initialOutput);
      this.initialOutput = "";
    }
    return () => { this.dataListeners.delete(listener); };
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): () => void {
    this.exitListeners.add(listener);
    if (this.exitEvent) queueMicrotask(() => { if (this.exitListeners.delete(listener)) listener(this.exitEvent!); });
    return () => { this.exitListeners.delete(listener); };
  }

  write(data: string): void {
    this.process.write(data);
  }

  pauseOutput(): void {
    if (!this.exited) this.process.pause();
  }

  resumeOutput(): void {
    if (!this.exited) this.process.resume();
  }

  resize(cols: number, rows: number): void {
    if (this.exited) return;
    try {
      this.process.resize(cols, rows);
    } catch (error) {
      // The native descriptor can close before node-pty delivers its exit event.
      // A closed descriptor does not establish that the process tree has stopped.
      if (error instanceof Error && (error.message === "ioctl(2) failed, ENOTTY" || error.message === "ioctl(2) failed, EBADF")) return;
      throw error;
    }
  }

  kill(): void {
    this.supervisor.kill();
  }

  terminate(): Promise<void> {
    return this.supervisor.terminate().then(() => { this.exited = true; });
  }
}

export class NodePtyTerminalProcessFactory implements TerminalProducerFactory {
  #programs?: OriginalBrokerCredentialPrograms;

  static managed(programs: OriginalBrokerCredentialPrograms): NodePtyTerminalProcessFactory {
    if (Object.getPrototypeOf(programs) !== OriginalBrokerCredentialPrograms.prototype)
      throw new Error("The exact original broker program source is required.");
    OriginalBrokerCredentialPrograms.prototype.assertOriginal.call(programs);
    const factory = new NodePtyTerminalProcessFactory();
    factory.#programs = programs;
    return factory;
  }

  async spawn(command: string, args: string[], options: TerminalSpawnOptions, brokerInstanceId?: string): Promise<TerminalProducer> {
    if (process.platform !== "linux") throw new Error("Owned terminal processes currently require Linux subreaper support.");
    const managed = "managedCredential" in options;
    if (managed && (!this.#programs || !brokerInstanceId || !isManagedCredentialSpawnOptions(options)))
      throw new Error("Managed credential terminals require the original broker source and closed descriptor; direct fallback is forbidden.");
    if (managed) {
      options = structuredClone(options);
      args = [...args];
    }
    if (!managed) this.#programs?.assertUnmanaged(options);
    const program = managed ? await this.#programs!.prepare(brokerInstanceId!, command, args, options as import("../../../../scripts/release/original-broker-credential-programs.mjs").ManagedCredentialSpawnOptions) : undefined;
    const environment = program ? await this.#programs!.launchEnvironment(program) : options.env;
    if (program && !isManagedProgramEnvironment(environment)) throw new Error("The managed launch environment must stay sealed.");
    let pty: typeof import("node-pty");
    try {
      pty = await import("node-pty");
    } catch (error) {
      throw new Error("node-pty is required for interactive terminal tabs. Install it for the active Node.js version before starting Codex terminal sessions.");
    }

    const directory = options.execution?.directory ?? await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-"));
    if (options.execution) {
      const entries = (await fs.readdir(directory)).sort();
      if (JSON.stringify(entries) !== JSON.stringify(program ? ["launch-environment.json"] : []))
        throw new Error(program ? "Managed terminal receipt directory must contain only its original launch inputs before dispatch."
          : "Terminal execution receipt directory must be empty before launch.");
    }
    let supervisor: TerminalSupervisor | undefined;
    try {
      if (program) await this.#programs!.assertCurrent(program);
      const invocation = managed ? { command: program!.describe().supervisor.command,
        args: [...program!.describe().supervisor.args, program!.describe().supervisor.helper] }
        : { command: "python3", args: ["-I", "-S", "-c", terminalSupervisorSource] };
      const native = pty.spawn(invocation.command, [
        ...invocation.args,
        directory, String(process.pid), JSON.stringify(options.execution ?? null), command, ...args], {
        name: "xterm-256color",
        cwd: options.cwd,
        env: environment,
        cols: options.cols,
        rows: options.rows
      });
      supervisor = new TerminalSupervisor(native, directory, options.execution);
      const terminal = new NodePtyTerminalProcess(native, supervisor);
      await supervisor.ready();
      if (program) await this.#programs!.assertCurrent(program);
      return terminal;
    } catch (error) {
      if (supervisor) {
        try { await supervisor.terminate(); } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], `${error instanceof Error ? error.message : "Terminal supervisor startup failed."} Terminal ownership could not be confirmed.`);
        }
      } else if (!options.execution) await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
}

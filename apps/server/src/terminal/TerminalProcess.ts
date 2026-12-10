import type { TerminalBrokerAttachment, TerminalExecutionBinding } from "@cloudx/plugin-api";
import type { TerminalScreenSnapshot } from "./TerminalScreen.js";
import type { TerminalExit } from "./TerminalSupervisor.js";
import type { ManagedCredentialSpawnOptions } from "../../../../scripts/release/original-broker-credential-programs.mjs";

export type { TerminalExecutionBinding } from "@cloudx/plugin-api";

export interface TerminalProcess {
  onData(listener: (data: string) => void): () => void;
  onExit(listener: (event: TerminalExit) => void): () => void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  terminate(): Promise<void>;
  detach?(): void;
  observeAttachment?(): TerminalBrokerAttachment;
  onDisconnect?(listener: (error: Error) => void): () => void;
  /** Synchronously supplies the initial screen, including all output delivered before this subscription. */
  onScreen?(listener: (screen: TerminalScreenSnapshot) => void): () => void;
}

export interface OrdinaryTerminalSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
  sessionId?: string;
  execution?: TerminalExecutionBinding;
  managedCredential?: never;
}

export type TerminalSpawnOptions = OrdinaryTerminalSpawnOptions | ManagedCredentialSpawnOptions;

export interface TerminalProcessFactory {
  spawn(command: string, args: string[], options: TerminalSpawnOptions): Promise<TerminalProcess>;
  attach?(sessionId: string): Promise<TerminalProcess>;
}

export interface TerminalProducer extends TerminalProcess {
  pauseOutput(): void;
  resumeOutput(): void;
}

export interface TerminalProducerFactory extends TerminalProcessFactory {
  spawn(command: string, args: string[], options: TerminalSpawnOptions, brokerInstanceId?: string): Promise<TerminalProducer>;
}

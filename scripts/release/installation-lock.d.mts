import type { Server } from "node:net";
import type { ChildProcess } from "node:child_process";
import type { OriginalLockIdentity } from "./journal.mjs";
export interface BootstrapReference {
  operationId: string;
  attempt: string;
  transferId: string;
}
export interface InstallationLockOffer {
  type: "cloudx-bootstrap-lock-offer";
  root: string;
  transfer: BootstrapReference;
  nonce: string;
  source: OriginalLockIdentity;
  target: OriginalLockIdentity;
}
export interface InstallationLockReceipt {
  type: "cloudx-bootstrap-lock-ack";
  transfer: BootstrapReference;
  nonce: string;
  identity: OriginalLockIdentity;
}
export function installationLockAddress(root: string, uid?: number): string;
export function assertOriginalLockReceipt(
  receipt: InstallationLockReceipt,
  input: {
    custody: OriginalInstallationLock;
    transfer: BootstrapReference;
    target: OriginalLockIdentity;
  },
): Promise<void>;
export function assertReceivedInstallationLock(
  custody: OriginalInstallationLock,
): void;
export class OriginalInstallationLock {
  private constructor();
  static acquire(input: {
    root: string;
    hostInstanceId: string;
  }): Promise<OriginalInstallationLock>;
  static receive(input: {
    message: InstallationLockOffer;
    handle: Server;
    parent?: NodeJS.Process;
  }): Promise<OriginalInstallationLock>;
  readonly root: string;
  readonly identity: OriginalLockIdentity;
  assertHeld(): void;
  assertCurrent(): Promise<void>;
  acknowledge(
    parent: NodeJS.Process,
    message: InstallationLockOffer,
  ): Promise<void>;
  confirmDelegation(
    journal: import("./journal.mjs").ReleaseJournal,
    mutator: import("./journal.mjs").OriginalJournalMutator,
  ): Promise<void>;
  offer(input: {
    manager: import("./systemd-candidate-manager.mjs").SystemdCandidateManager;
    invocation: import("./systemd-candidate-manager.mjs").OriginalBootstrapInvocation;
    transfer: BootstrapReference;
    target: OriginalLockIdentity;
    signal: AbortSignal;
    timeoutMs?: number;
  }): Promise<InstallationLockReceipt>;
  revokeAfterDelegation(): void;
  closeDelegatedCopy(): Promise<void>;
}
/** @internal */
export function originalMutatorBinding(custody: OriginalInstallationLock): {
  root: string;
  identity: OriginalLockIdentity;
  assertHeld(): void;
};

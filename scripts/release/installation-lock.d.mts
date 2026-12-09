import type { OriginalLockIdentity } from "./journal.mjs";
export interface BootstrapReference {
  readonly operationId: string;
  readonly attempt: string;
  readonly transferId: string;
}
export interface InstallationLockOffer {
  readonly type: "cloudx-bootstrap-lock-offer";
  readonly root: string;
  readonly transfer: BootstrapReference;
  readonly nonce: string;
  readonly source: Readonly<OriginalLockIdentity>;
  readonly target: Readonly<OriginalLockIdentity>;
}
export interface InstallationLockReceipt {
  readonly type: "cloudx-bootstrap-lock-ack";
  readonly transfer: BootstrapReference;
  readonly nonce: string;
  readonly identity: Readonly<OriginalLockIdentity>;
}
export interface ReceivedInstallationLock {
  readonly custody: OriginalInstallationLock;
  readonly offer: InstallationLockOffer;
  readonly reservation: {
    readonly deadlineMs: number;
    readonly mutator: {
      readonly epoch: number;
      readonly transferId: string;
      readonly identity: Readonly<OriginalLockIdentity>;
    };
  };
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
export function takeReceivedInstallationJournal(
  custody: OriginalInstallationLock,
): import("./journal.mjs").ReleaseJournal;
export function assertReceivedInstallationJournal(
  custody: OriginalInstallationLock,
  journal: import("./journal.mjs").ReleaseJournal,
): void;
export class OriginalInstallationLock {
  private constructor();
  static acquire(input: {
    root: string;
    hostInstanceId: string;
  }): Promise<OriginalInstallationLock>;
  static receive(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<ReceivedInstallationLock>;
  readonly root: string;
  readonly identity: OriginalLockIdentity;
  assertHeld(): void;
  assertCurrent(): Promise<void>;
  acknowledge(): Promise<void>;
  confirmDelegation(
    journal: import("./journal.mjs").ReleaseJournal,
    mutator: import("./journal.mjs").OriginalJournalMutator,
  ): Promise<void>;
  offer(input: {
    placement: import("./systemd-original-placement.mjs").SystemdOriginalPlacement;
    invocation: import("./systemd-original-placement.mjs").OriginalBootstrapInvocation;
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

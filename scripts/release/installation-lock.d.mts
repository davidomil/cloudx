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
export interface ManagedHostServiceBinding {
  readonly unit: string;
  readonly invocationId: string;
  readonly controlGroup: string;
  readonly pid: number;
  readonly uid: number;
  readonly uniqueName: string;
  readonly version: string;
  readonly startTime: string;
  readonly executable: string;
}
export interface ManagedInstallationLockOffer {
  readonly type: "cloudx-managed-host-lock-offer";
  readonly root: string;
  readonly transfer: BootstrapReference;
  readonly nonce: string;
  readonly source: Readonly<OriginalLockIdentity>;
  readonly target: Readonly<OriginalLockIdentity>;
  readonly service: Readonly<ManagedHostServiceBinding>;
  readonly bootTargetDigest: string;
}
export interface ManagedInstallationLockReceipt {
  readonly type: "cloudx-managed-host-lock-ack";
  readonly transfer: BootstrapReference;
  readonly nonce: string;
  readonly identity: Readonly<OriginalLockIdentity>;
}
export interface ReceivedInstallationLock {
  readonly custody: OriginalInstallationLock;
  readonly offer: InstallationLockOffer | ManagedInstallationLockOffer;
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
  receipt: InstallationLockReceipt | ManagedInstallationLockReceipt,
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
export function readOriginalManagedParent(
  custody: OriginalInstallationLock,
  journal: import("./journal.mjs").ReleaseJournal,
): Promise<Readonly<OriginalLockIdentity>>;
export function assertOriginalManagedParent(
  custody: OriginalInstallationLock,
  journal: import("./journal.mjs").ReleaseJournal,
  parent: Readonly<OriginalLockIdentity>,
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
  offerManagedHost(input: {
    placement: import("./systemd-managed-host-placement.mjs").SystemdManagedHostPlacement;
    invocation: import("./systemd-managed-host-placement.mjs").ManagedHostChildInvocation;
    transfer: BootstrapReference;
    target: OriginalLockIdentity;
    signal: AbortSignal;
    timeoutMs?: number;
  }): Promise<ManagedInstallationLockReceipt>;
  revokeAfterDelegation(): void;
  closeDelegatedCopy(): Promise<void>;
}
/** @internal */
export function originalMutatorBinding(custody: OriginalInstallationLock): {
  root: string;
  identity: OriginalLockIdentity;
  assertHeld(): void;
};

import type { OriginalInstallationLock } from "./installation-lock.mjs";
import type { InstallationState, OriginalJournalMutator } from "./journal.mjs";
import type { ManagedCoordinatorInvocation, SystemdManagedHostPlacement } from "./systemd-managed-host-placement.mjs";
import type { ManagedHostKernelIO } from "./managed-host-kernel-io.mjs";
declare const restartBrand: unique symbol;
export interface ManagedRestartGrant {
  readonly [restartBrand]: true;
  readonly reconciliationId: string;
  readonly root: string;
}
export interface ManagedHostCheckpoint {
  schema: 1;
  installationId: string;
  machineId: string;
  bootId: string;
  bootTargetDigest: string;
  epoch: number;
  host: OriginalJournalMutator["identity"];
  unit: { id: string; invocationId: string; controlGroup: string };
  localTrees: Array<{ controlGroup: string; device: string; inode: string }>;
  seal: null | { epoch: number; hostInstanceId: string; invocationId: string; localTrees: ManagedHostCheckpoint["localTrees"] };
}
export class InstallationRestartReconciler {
  #private;
  constructor(options?: { io?: ManagedHostKernelIO });
  acquire(input: {
    root: string;
    hostInstanceId: string;
    placement: SystemdManagedHostPlacement;
    invocation: ManagedCoordinatorInvocation;
    bootTargetDigest: string;
  }): Promise<Readonly<{ grant: ManagedRestartGrant; custody: OriginalInstallationLock }>>;
}
export function assertManagedRestartGrant(grant: ManagedRestartGrant,
  input: { custody: OriginalInstallationLock }): Promise<void>;
export function consumeManagedRestartGrant(grant: ManagedRestartGrant, input: {
  custody: OriginalInstallationLock;
  state: InstallationState;
  storageDigest: string;
}): Readonly<{ mode: "cold-boot" | "sealed-restart"; previous: Readonly<OriginalJournalMutator>; next: Readonly<OriginalJournalMutator> }>;

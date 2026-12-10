import type { BootstrapReference, OriginalInstallationLock } from "./installation-lock.mjs";
import type { ReleaseJournal, OriginalLockIdentity } from "./journal.mjs";
import type { InstallationOwner } from "./release-owner.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
import type { ManagedStartupConfig } from "./managed-startup-config.mjs";
import type { SystemdManagedHostPlacement, ManagedCoordinatorInvocation } from "./systemd-managed-host-placement.mjs";

export class ManagedBootstrapTransfer {
  #private;
  constructor(source: { journal: ReleaseJournal; owner: InstallationOwner; store: ArtifactStore;
    placement: SystemdManagedHostPlacement; custody: OriginalInstallationLock;
    startup: ManagedStartupConfig; coordinator: ManagedCoordinatorInvocation });
  start(reference: BootstrapReference, input: { signal: AbortSignal }): Promise<Readonly<OriginalLockIdentity>>;
  delegate(reference: BootstrapReference): Promise<Readonly<{ transfer: Readonly<BootstrapReference>; phase: "prepared" }>>;
}

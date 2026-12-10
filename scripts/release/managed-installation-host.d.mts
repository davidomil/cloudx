import type { OriginalInstallationLock } from "./installation-lock.mjs";
import type { ReleaseJournal, ActiveGeneration, InstallationState } from "./journal.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
import type { ManagedHostRuntime } from "./managed-host-runtime.mjs";
import type { ManagedStartupConfig } from "./managed-startup-config.mjs";
import type { InstallationHostObservation } from "./installation-host.mjs";
import type { ManagedHostCheckpoint } from "./installation-restart-reconciler.mjs";
import type { OriginalRoleLaunches } from "./role-launches.mjs";

declare const managedHostPreparedObservation: unique symbol;
export interface ManagedHostPreparedObservation {
  readonly [managedHostPreparedObservation]: true;
}
declare const managedHostCheckpointObservation: unique symbol;
export interface ManagedHostCheckpointObservation {
  readonly [managedHostCheckpointObservation]: true;
}

export class ManagedInstallationHost {
  #private;
  constructor(options: { custody: OriginalInstallationLock; journal: ReleaseJournal; store: ArtifactStore;
    runtime: ManagedHostRuntime; startup: ManagedStartupConfig });
  assertOwner(custody: OriginalInstallationLock, journal: ReleaseJournal): void;
  observe(active: ActiveGeneration): Promise<InstallationHostObservation>;
  assertObservation(state: InstallationState, observation: InstallationHostObservation): void;
  observePrepared(active: ActiveGeneration): Promise<ManagedHostPreparedObservation>;
  assertPreparedObservation(state: InstallationState, proof: ManagedHostPreparedObservation): void;
  observeCheckpoint(observation: InstallationHostObservation, launches: OriginalRoleLaunches): Promise<ManagedHostCheckpointObservation>;
  assertCheckpoint(state: InstallationState, observation: InstallationHostObservation, proof: ManagedHostCheckpointObservation): ManagedHostCheckpoint;
}

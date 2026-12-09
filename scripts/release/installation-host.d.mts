import type { RoleObservation } from "./role-launches.mjs";
export type InstallationHostObservation = Omit<RoleObservation, "launchRef">;
export class OriginalInstallationHost {
  #private;
  constructor(options: {
    custody: import("./installation-lock.mjs").OriginalInstallationLock;
    journal: import("./journal.mjs").ReleaseJournal;
    store: import("./artifact-store.mjs").ArtifactStore;
    placement: import("./systemd-original-placement.mjs").SystemdOriginalPlacement;
    endpoint: string;
  });
  assertOwner(
    custody: import("./installation-lock.mjs").OriginalInstallationLock,
    journal: import("./journal.mjs").ReleaseJournal,
  ): void;
  observe(active: import("./journal.mjs").ActiveGeneration): Promise<InstallationHostObservation>;
  assertObservation(state: import("./journal.mjs").InstallationState, observation: InstallationHostObservation): void;
}

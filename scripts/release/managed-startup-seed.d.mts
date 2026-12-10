import type { ApprovedReleaseCatalog } from "./catalog.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
import type { ReleaseComponent } from "./manifest.mjs";
import type { OriginalInstallationLock } from "./installation-lock.mjs";
import type { ManagedInstallationAllocation } from "./managed-host-installer.mjs";
import type { CandidateExecutionProfile } from "./validation.mjs";

export interface ManagedCandidateProfileTemplate {
  schema: 1;
  kind: "managed-candidate-profile";
  profile: Omit<CandidateExecutionProfile, "ioDevices">;
}
export class ManagedStartupSeed {
  #private;
  private constructor();
  static publish(input: {
    catalog: ApprovedReleaseCatalog;
    distributionDirectory: string;
    destinationDirectory: string;
    selection: { digest: string };
  }): Promise<Readonly<{ seedDirectory: string; approvedDigest: string }>>;
  static open(input: {
    catalog: ApprovedReleaseCatalog;
    seedDirectory: string;
    selection: { digest: string };
  }): Promise<ManagedStartupSeed>;
  readonly directory: string;
  readonly approvedDigest: string;
  readonly catalog: ApprovedReleaseCatalog;
  readonly store: ArtifactStore;
  readonly runtime: import("./managed-host-runtime.mjs").ManagedHostRuntime;
  assertCurrent(): Promise<void>;
  profileTemplate(): Promise<ManagedCandidateProfileTemplate>;
  executionProfile(allocation: ManagedInstallationAllocation): Promise<CandidateExecutionProfile>;
  install(component: ReleaseComponent, input: { target: ArtifactStore; custody: OriginalInstallationLock; attempt: string }): Promise<string>;
}

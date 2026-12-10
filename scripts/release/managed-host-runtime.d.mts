import type { ApprovedReleaseCatalog } from "./catalog.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
import type { ReleaseComponent, ReleaseManifest } from "./manifest.mjs";
import type { ManagedHostNativeBridge } from "./managed-host-bridge.mjs";

export function managedBootstrapComponents(manifest: ReleaseManifest): ReleaseComponent[];
export function assertOriginalArtifactStore(store: ArtifactStore): void;
export class ManagedReleaseSelection {
  #private;
  private constructor();
  static fromCatalog(catalog: ApprovedReleaseCatalog, selection: { digest: string }): Promise<ManagedReleaseSelection>;
  readonly manifest: ReleaseManifest;
  readonly approvedDigest: string;
  readonly approvalFile: string;
  catalogAt(directory: string): ApprovedReleaseCatalog;
  assertCurrent(): Promise<void>;
}
export class ManagedHostRuntime {
  #private;
  private constructor();
  static fromCatalog(catalog: ApprovedReleaseCatalog, store: ArtifactStore, selection: { digest: string }): Promise<ManagedHostRuntime>;
  bridge(): ManagedHostNativeBridge;
  assertSelection(store: ArtifactStore, selection: { digest: string }): Promise<void>;
  assertCurrent(): Promise<void>;
  executionProfileForHost(input: {
    custody: import("./installation-lock.mjs").OriginalInstallationLock;
    journal: import("./journal.mjs").ReleaseJournal;
  }): Promise<import("./validation.mjs").CandidateExecutionProfile>;
}

import type { ReleaseManifest } from "./manifest.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
export function runCandidateChecks(
  manifest: ReleaseManifest,
  context: { store: ArtifactStore; operationId: string; attempt: string },
): Promise<never>;
/** True only for this process's own pre-dispatch validation rejection. */
export function candidateWasNotDispatched(error: unknown): boolean;

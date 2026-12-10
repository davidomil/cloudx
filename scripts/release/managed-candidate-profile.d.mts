import type { ReleaseManifest } from "./manifest.mjs";
import type { CandidateExecutionProfile } from "./validation.mjs";

export interface ManagedCandidateProfile {
  schema: 1;
  kind: "managed-candidate-profile";
  profile: Omit<CandidateExecutionProfile, "ioDevices">;
}

export function readManagedCandidateProfile(
  bytes: Uint8Array,
  manifest: Pick<ReleaseManifest, "components">,
): ManagedCandidateProfile;

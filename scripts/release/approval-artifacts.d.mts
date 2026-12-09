import type { ReleaseManifest } from "./manifest.mjs";

export function verifyReleaseArtifacts(options: {
  manifest: ReleaseManifest;
  artifactDirectory: string;
}): Promise<void>;

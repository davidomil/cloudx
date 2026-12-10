import type { ReleaseManifest } from "./manifest.mjs";
export class ApprovedReleaseCatalog {
  constructor(options: {
    directory: string;
    trustedKeys: Record<string, string>;
    platform?: string;
  });
  resolve(
    selection: { channel: string } | { digest: string },
  ): Promise<{ approvedDigest: string; manifest: ReleaseManifest }>;
}

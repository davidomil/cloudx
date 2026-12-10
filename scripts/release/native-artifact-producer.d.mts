import type { ReleaseComponent } from "./manifest.mjs";

export interface NativeArtifactPin {
  digest: string;
  size: number;
  url: string;
  provenance: string;
}

export class NativeArtifactProducer {
  constructor(options: { artifactDirectory: string });
  produceSingleFile(options: {
    id: string;
    version: string;
    pin: NativeArtifactPin;
    path: string;
    mode: 0o444 | 0o555;
    dependencies?: string[];
  }): Promise<ReleaseComponent>;
}

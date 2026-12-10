import type { ReleaseComponent, Entrypoint } from "./manifest.mjs";

export interface AssembledRelease {
  schema: 3;
  kind: "unqualified-assembly";
  platform: "linux-x64";
  components: ReleaseComponent[];
  entrypoints: Record<string, Entrypoint>;
  assets: { componentId: string; path: string };
  dependencies: Record<string, unknown>;
  nativeRequirements: Array<{ module: "scripts/release/managed-host-bridge.mjs"; expression: "file";
    entrypoint: "managed-host-bridge"; contract: "cloudx-managed-host-bridge-v2" }>;
}

export class ReleaseAssembler {
  constructor(options: { repositoryRoot: string });
  assemble(options: {
    version: string;
    provenance: string;
    sourceBaseUrl: string;
    workDirectory: string;
    outputDirectory: string;
    nodeExecutable: string;
  }): Promise<AssembledRelease>;
}

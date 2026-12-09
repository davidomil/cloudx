import type { ReleaseComponent } from "./manifest.mjs";

export interface AssembledRelease {
  schema: 1;
  kind: "unqualified-assembly";
  platform: "linux-x64";
  components: ReleaseComponent[];
  entrypoints: Record<string, { componentId: string; path: string }>;
  assets: { componentId: string; path: string };
  dependencies: Record<string, unknown>;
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

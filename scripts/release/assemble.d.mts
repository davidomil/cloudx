import type { ReleaseComponent, Entrypoint } from "./manifest.mjs";

export interface AssembledRelease {
  schema: 2;
  kind: "unqualified-assembly";
  platform: "linux-x64";
  components: ReleaseComponent[];
  entrypoints: Record<string, Entrypoint>;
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

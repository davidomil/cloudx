export interface DependencyPackageSeed {
  directory: string;
  output: string;
}

export interface MaterializedDependencyFile {
  path: string;
  size: number;
  mode: number;
  digest: string;
}

export interface MaterializedDependencyPackage extends DependencyPackageSeed {
  name: string;
  version: string;
  files: number;
  bytes: number;
}

export interface AbsentOptionalDependency {
  parent: string;
  name: string;
  specifier: string;
  status: "absent";
  kind: "dependency" | "peer";
}

export interface MaterializedDependencies {
  files: MaterializedDependencyFile[];
  packages: MaterializedDependencyPackage[];
  absentOptional: AbsentOptionalDependency[];
  totalBytes: number;
  totalFiles: number;
}

export class DependencyMaterializer {
  constructor(options: {
    dependencyDirectory: string;
    lockFile: string;
    maxBytes?: number;
    maxFiles?: number;
  });
  materialize(options: {
    packages: readonly DependencyPackageSeed[];
    directory: string;
  }): Promise<MaterializedDependencies>;
}

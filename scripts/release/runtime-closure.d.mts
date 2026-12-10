export interface RuntimeFile {
  readonly file: string;
  readonly output: string;
  readonly kind: "module" | "resource";
  readonly source: string;
  readonly size: number;
  readonly digest: string;
  readonly mode: number;
}

export interface RuntimePackage {
  readonly directory: string;
  readonly output: string;
}

export interface RuntimeEdge {
  readonly importer: string;
  readonly specifier: string;
  readonly kind: string;
  readonly target: string;
  readonly shared: boolean;
}

export interface RuntimeResource extends RuntimeEdge {
  readonly kind: "import-meta-url";
  readonly start: number;
  readonly end: number;
  readonly loadsModule: boolean;
}

export interface RuntimeClosureResult {
  readonly files: readonly RuntimeFile[];
  readonly packages: readonly RuntimePackage[];
  readonly edges: readonly RuntimeEdge[];
  readonly resources: readonly RuntimeResource[];
  readonly dynamicImports: readonly {
    readonly file: string;
    readonly expression: string;
  }[];
  readonly totalBytes: number;
  readonly nativeImports: readonly SelectedNativeImport[];
}

export interface SelectedNativeImport {
  readonly file: string;
  readonly expression: "file";
  readonly entrypoint: "managed-host-bridge";
  readonly contract: "cloudx-managed-host-bridge-v2";
}

export class RuntimeClosure {
  constructor(options: {
    repositoryRoot: string;
    coreDirectory: string;
    moduleDirectories: readonly RuntimePackage[];
    dependencyDirectory: string;
    dynamicImports?: readonly {
      readonly file: string;
      readonly expression: string;
    }[];
    nativeImports?: readonly SelectedNativeImport[];
  });
  inspect(options: {
    entrypoints: readonly string[];
    includeCore?: boolean;
  }): Promise<RuntimeClosureResult>;
}

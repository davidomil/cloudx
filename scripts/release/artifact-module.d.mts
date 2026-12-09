export type ArtifactImportKind =
  "import-statement" | "dynamic-import" | "require-call" | "require-resolve";

export interface ArtifactImport {
  readonly kind: ArtifactImportKind;
  readonly specifier: string;
  readonly start: number;
  readonly end: number;
}

export interface UnresolvedArtifactImport {
  readonly kind: ArtifactImportKind;
  readonly expression: string;
  readonly start: number;
  readonly end: number;
}

export interface ArtifactResource {
  readonly kind: "import-meta-url";
  readonly specifier: string;
  readonly start: number;
  readonly end: number;
  readonly loadsModule: boolean;
}

export interface UnresolvedArtifactResource {
  readonly expression: string;
  readonly start: number;
  readonly end: number;
}

export class ArtifactModule {
  constructor(options: { file: string; source: string });
  readonly imports: readonly ArtifactImport[];
  readonly unresolvedImports: readonly UnresolvedArtifactImport[];
  readonly resources: readonly ArtifactResource[];
  readonly unresolvedResources: readonly UnresolvedArtifactResource[];
  rewrite(replacements: Map<number, string>): string;
}

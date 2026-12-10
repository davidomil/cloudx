export interface ComponentFile {
  path: string;
  digest: string;
  size: number;
  mode: 0o444 | 0o555;
}
export interface ReleaseComponent {
  id: string;
  version: string;
  digest: string;
  size: number;
  installedBytes: number;
  inodes: number;
  source: { format: "tar" | "single-file"; url: string; provenance: string };
  dependencies: string[];
  files: ComponentFile[];
}
export interface Entrypoint {
  componentId: string;
  path: string;
  args?: string[];
  runtimeMetadata?: string;
  contract?:
    | "credential-provider-cli-v1"
    | "execution-json-v3"
    | "cloudx-managed-host-bridge-v2";
}
export interface RuntimeFileReference {
  componentId: string;
  path: string;
}
export interface CandidateCheck {
  entrypoint: string;
  args: string[];
  timeoutMs: number;
  memoryMiB: number;
  maxOutputBytes: number;
}
export interface ReleaseManifest {
  schema: 3;
  release: string;
  platform: string;
  components: ReleaseComponent[];
  entrypoints?: Record<string, Entrypoint>;
  runtime?: { python: RuntimeFileReference; hostAbi: RuntimeFileReference };
  contracts: { lifecycle: number; broker: number; state: string };
  capabilities: { models: string[]; settings: string[] };
  budgets: {
    fixtureBytes: number;
    fixtureInodes: number;
    headroomBytes: number;
    headroomInodes: number;
  };
  checks: CandidateCheck[];
}
export const digestPattern: RegExp;
export function canonicalJson(value: unknown): string;
export function manifestDigest(manifest: unknown): string;
export function assert(value: unknown, message: string): asserts value;
export function relativePath(value: unknown): boolean;
export function validateComponentSource(component: ReleaseComponent): void;
export function artifactFilename(component: ReleaseComponent): string;
export const runtimeInventoryLimits: Readonly<{
  python: number;
  hostAbi: number;
}>;
export function runtimeCompatibilityPath(role: "web" | "lifecycle"): string;
export function validateManifest(
  manifest: ReleaseManifest,
  options: { approvedDigest: string; platform?: string },
): ReleaseManifest;
export function resolveComponentClosure(
  manifest: ReleaseManifest,
  componentIds: string[],
): string[];

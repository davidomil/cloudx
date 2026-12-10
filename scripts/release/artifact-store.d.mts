import type { ReleaseComponent, ReleaseManifest } from "./manifest.mjs";
import type {
  RuntimeCompatibility,
  RuntimeCompatibilityRole,
} from "./runtime-compatibility.mjs";
export interface FilesystemCapacity {
  device: string;
  availableBytes: number;
  availableInodes: number;
}
export class ArtifactStore {
  constructor(options: {
    root: string;
    allowLocalSources?: boolean;
    downloadTimeoutMs?: number;
  });
  root: string;
  staging: string;
  componentPath(digest: string): string;
  initialize(): Promise<void>;
  capacity(directory?: string): Promise<FilesystemCapacity>;
  admit(
    components: ReleaseComponent[],
    budgets: ReleaseManifest["budgets"],
  ): Promise<{
    missing: ReleaseComponent[];
    filesystems: (FilesystemCapacity & {
      requiredBytes: number;
      requiredInodes: number;
    })[];
  }>;
  has(component: ReleaseComponent): Promise<boolean>;
  verify(directory: string, component: ReleaseComponent): Promise<true>;
  readRuntimeMetadata(
    manifest: ReleaseManifest,
    role: RuntimeCompatibilityRole,
  ): Promise<RuntimeCompatibility>;
  download(component: ReleaseComponent, destination: string): Promise<void>;
  install(
    component: ReleaseComponent,
    ownership: { attempt: string },
  ): Promise<string>;
  collect(
    protectedDigests: Set<string>,
    options?: {
      operations: Record<string, { stage: string; attempt: string }>;
    },
  ): Promise<string[]>;
}

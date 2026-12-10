import type { ComponentFile, ReleaseManifest } from "./manifest.mjs";
import type { InstallationState, RuntimeReference } from "./journal.mjs";

export type RuntimeCompatibilityRole = "web" | "lifecycle";
export interface RuntimeCompatibility {
  readonly schema: 1;
  readonly role: RuntimeCompatibilityRole;
  readonly entrypoint: string;
  readonly terminalOutputProtocol: number;
  readonly implementation: readonly Readonly<{
    path: string;
    digest: string;
  }>[];
}
export function validateRuntimeCompatibility(
  value: unknown,
  options: {
    role: RuntimeCompatibilityRole;
    entrypoint: string;
    files: readonly ComponentFile[];
  },
): RuntimeCompatibility;
export function assertSelectedRuntimeCompatibility(options: {
  state: InstallationState;
  runtimes: Record<string, RuntimeReference>;
  store: {
    readRuntimeMetadata(
      manifest: ReleaseManifest,
      role: RuntimeCompatibilityRole,
    ): Promise<RuntimeCompatibility>;
  };
}): Promise<void>;

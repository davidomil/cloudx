import type { ArtifactStore } from "./artifact-store.mjs";
import type { ReleaseManifest } from "./manifest.mjs";
export interface CredentialProgramDescription {
  providerId: "claude" | "codex";
  manifestDigest: string;
  command: string;
  commandDigest: string;
  supervisor: { command: string; commandDigest: string; helper: string; helperDigest: string; args: ["-I", "-S", "-B"]; contract: "execution-json-v3" };
  components: string[];
  pythonRuntimeDigest: string;
  hostAbiDigest: string;
}
export function readCredentialEvidence(file: string, limit?: number): Promise<{ bytes: Buffer; identity: string }>;
export class OriginalCredentialProgram {
  #private;
  private constructor();
  static fromSelection(store: ArtifactStore, manifest: ReleaseManifest, selectedDigest: string, providerId: "claude" | "codex"): Promise<OriginalCredentialProgram>;
  describe(): CredentialProgramDescription;
  assertCurrent(): Promise<void>;
}

import type { NativeArtifactPin } from "./native-artifact-producer.mjs";
import type { ReleaseManifest, ReleaseComponent } from "./manifest.mjs";
import type { CandidateExecutionProfile } from "./validation.mjs";

export interface ManagedProviderInput<ComponentId extends string> {
  component: ReleaseComponent & { id: ComponentId };
  artifactDirectory: string;
  entrypoint: { componentId: ComponentId; path: string; contract: "credential-provider-cli-v1" };
}

export interface ManagedReleaseInputs {
  assemblyDirectory: string;
  bridge: { file: string; pin: NativeArtifactPin };
  pythonRootfs: { component: ReleaseComponent; artifactDirectory: string };
  hostAbi: { file: string; digest: string; size: number; provenance: string };
  providers: { codex: ManagedProviderInput<"provider-codex">; claude: ManagedProviderInput<"provider-claude"> };
  credentialSupervisor: {
    componentId: "cloudx-core" | "cloudx-broker" | "cloudx-lifecycle" | "cloudx-web";
    path: "apps/server/helpers/terminal-supervisor.py";
    contract: "execution-json-v3";
  };
  profile: Omit<CandidateExecutionProfile, "rootfsComponentId" | "rootfsDigest" | "pythonPath" | "runnerPath" | "ioDevices">;
  manifest: Pick<ReleaseManifest, "release" | "contracts" | "capabilities" | "budgets" | "checks">;
  sourceBaseUrl: string;
  workDirectory: string;
  outputDirectory: string;
}

export interface ManagedReleaseAssembly {
  readonly schema: 1;
  readonly kind: "unqualified-managed-assembly";
  readonly manifestDigest: string;
  readonly manifest: ReleaseManifest;
  readonly directory: string;
}

export class ManagedReleaseAssembler {
  assemble(input: ManagedReleaseInputs): Promise<ManagedReleaseAssembly>;
}

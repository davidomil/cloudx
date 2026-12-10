import type { ReleaseManifest } from "./manifest.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
import type {
  CandidateSupervisor,
  PreparationOperation,
  CandidateReceipt,
} from "./candidate-supervisor.mjs";
export interface CandidateExecutionProfile {
  id: string;
  rootfsComponentId: string;
  rootfsDigest: string;
  pythonPath: string;
  runnerPath: string;
  memoryBytes: number;
  maxProcesses: number;
  cpuQuotaPercent: number;
  cpuTimeMs: number;
  wallTimeMs: number;
  stopTimeoutMs: number;
  fixtureBytes: number;
  fixtureInodes: number;
  maxOutputBytes: number;
  ioReadBytes: number;
  ioWriteBytes: number;
  ioBytesPerSecond: number;
  ioOperationsPerSecond: number;
  ioDevices: { path: string; id: string }[];
  pollIntervalMs: number;
}
export interface CandidatePlan {
  rootfs: string;
  components: { id: string; directory: string }[];
  checks: {
    entrypoint: string;
    argv: string[];
    timeoutMs: number;
    maxOutputBytes: number;
  }[];
  profile: CandidateExecutionProfile;
}
export function validateExecutionProfile(
  profile: unknown,
): CandidateExecutionProfile;
export class ContainedCandidateValidator {
  constructor(options: {
    supervisor: CandidateSupervisor;
    profile: CandidateExecutionProfile;
  });
  validate(
    manifest: ReleaseManifest,
    context: { store: ArtifactStore; operation: PreparationOperation },
  ): Promise<CandidateReceipt>;
}
export function runCandidateChecks(
  manifest: ReleaseManifest,
  context: { store: ArtifactStore; operationId: string; attempt: string },
): Promise<never>;
/** True only for this process's own pre-dispatch validation rejection. */
export function candidateWasNotDispatched(error: unknown): boolean;

import type {
  SettlementExecution,
  SettlementAuthority,
} from "./completion-proof.mjs";
import type { ReleaseManifest } from "./manifest.mjs";
import type {
  ActiveGeneration,
  DependencyLease,
  ReleaseJournal,
  ReleaseOperation,
} from "./journal.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
export interface RuntimeObservation {
  generation: number;
  manifestDigest: string;
  runtimeReady: boolean;
  attachmentsReady: boolean;
  writerGeneration: number;
  [key: string]: unknown;
}
export class InstallationOwner {
  constructor(options: {
    preparationAuthority?: import("./candidate-supervisor.mjs").PreparationAuthority;
    settlementAuthority?: SettlementAuthority;
    journal: ReleaseJournal;
    store: ArtifactStore;
    validateCandidate?: (
      manifest: ReleaseManifest,
      context: {
        store: ArtifactStore;
        operationId: string;
        attempt: string;
        preparationExecution: SettlementExecution | null;
        operation: import("./candidate-supervisor.mjs").PreparationOperation;
      },
    ) => Promise<object>;
    observeCandidate?: (
      active: ActiveGeneration,
    ) => Promise<RuntimeObservation>;
  });
  journal: ReleaseJournal;
  store: ArtifactStore;
  prepare(request: {
    operationId: string;
    manifest: ReleaseManifest;
    approvedDigest: string;
    expectedGeneration: number;
    requestSelection?: { channel: string } | { digest: string } | null;
    onAdmitted?: (operation: ReleaseOperation) => unknown | Promise<unknown>;
  }): Promise<ReleaseOperation>;
  promote(request: {
    operationId: string;
    expectedGeneration: number;
    handoffs?: Record<string, string>;
  }): Promise<ActiveGeneration>;
  observe(request: { operationId: string }): Promise<ReleaseOperation>;
  reconcile(request: { operationId: string }): Promise<ReleaseOperation>;
  recordHandoff(request: {
    operationId: string;
    role: "lifecycle" | "broker" | "host";
    owner: { pid: number; identity: string };
    receiptRef: string;
  }): Promise<{
    id: string;
    role: string;
    from: unknown;
    toComponentDigest: string;
    [key: string]: unknown;
  }>;
  acquireLease(lease: DependencyLease): Promise<DependencyLease>;
  releaseLease(request: { leaseId: string; receiptRef: string }): Promise<void>;
  collect(): Promise<string[]>;
}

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
import type {
  ServiceQueryInput,
  ServiceQueryAdmission,
  ServiceQueryScope,
  ServiceQueryLaunchReceipt,
} from "./provider-state.mjs";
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
    /** The existing lifecycle owner; does not create another admission authority. */
    serviceRuntime?: {
      identity(): { instanceId: string; generation: string };
      admit(): Promise<void>;
    };
    serviceLaunchAuthority?: {
      readLaunchReceipt(
        receiptRef: string,
        expected: ServiceQueryScope,
      ): Promise<ServiceQueryLaunchReceipt | undefined>;
    };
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
  acceptServiceQuery(
    input: ServiceQueryInput,
    options?: { signal?: AbortSignal },
  ): Promise<ServiceQueryAdmission>;
  dispatchServiceQuery(input: {
    scope: ServiceQueryScope;
    signal?: AbortSignal;
  }): Promise<void>;
  recordServiceQueryLaunch(input: {
    scope: ServiceQueryScope;
    receiptRef: string;
  }): Promise<void>;
  quarantineServiceQuery(input: {
    scope: ServiceQueryScope;
    reason: string;
  }): Promise<void>;
  completeServiceQuery(input: {
    scope: ServiceQueryScope;
    receiptRef: string;
  }): Promise<void>;
  reconcileServiceQuery(input: {
    scope: ServiceQueryScope;
    receiptRef: string;
  }): Promise<{ status: "released"; receiptRef: string }>;
  collect(): Promise<string[]>;
}

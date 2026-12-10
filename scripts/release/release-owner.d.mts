import type { InstallationState } from "./journal.mjs";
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
  ProviderRuntime,
  ServiceExecutionInput,
  ServiceExecutionScope,
  ServiceExecutionAdmission,
  ServiceExecutionTarget,
  ServiceExecutionLaunchReceipt,
} from "./provider-state.mjs";
export interface ConversationContextAccountBinding {
  purpose: "conversation-context";
  accountId: string;
  permissionRevision: number;
  principalId: string;
  credentialRevision: string;
  sourceId: string;
  sourceRevision: string;
  nativePolicyRevision: string;
  meaning: {
    principalId: string;
    sourceId: string;
    dataAccess: "codex-recent-conversations";
  };
}
export interface ConversationContextTarget {
  approvalReceiptRef: string;
  domainId: string;
  runtime: ProviderRuntime;
  policyDigest: string;
  configurationDigest: string;
}
export interface ConversationContextAuthorityBinding {
  account: ConversationContextAccountBinding;
  successor: { instanceId: string; generation: string };
  permissionCheckpointId: string;
  predecessor: {
    activationId: string;
    instanceId: string;
    generation: string;
  } | null;
  target: ConversationContextTarget;
}
export interface ConversationContextAuthorityReference {
  activationId: string;
  checkpointReceiptRef: string;
  binding: ConversationContextAuthorityBinding;
}
export interface AccountAuthorityCheckpoint {
  receiptId: string;
  binding: ConversationContextAuthorityBinding;
  proof: {
    kind: "initialization" | "clean-transfer" | "reconciled-transfer";
    receiptRef: string;
  };
}
export interface RuntimeObservation {
  generation: number;
  manifestDigest: string;
  runtimeReady: boolean;
  attachmentsReady: boolean;
  writerGeneration: number;
  runtimes: Record<string, import("./role-launches.mjs").RoleObservation | import("./installation-host.mjs").InstallationHostObservation>;
  [key: string]: unknown;
}
export interface AccountPurposePermission {
  purpose: "conversation-context";
  decision: "allow" | "revoke";
  revision: number;
  meaning: ConversationContextAccountBinding["meaning"];
}
declare const originalAccountMutation: unique symbol;
export interface AccountMutationReservation {
  readonly [originalAccountMutation]: true;
}
export interface BootstrapReference {
  operationId: string;
  attempt: string;
  transferId: string;
}
export interface BootstrapReservation extends BootstrapReference {
  previous: ActiveGeneration | null;
  selected: ActiveGeneration;
  bootstrap: {
    generation: number;
    manifestDigest: string;
    components: string[];
    execution: SettlementExecution;
  };
  installerGrant?: import("./original-installer.mjs").OriginalInstallerGrant;
  deadlineMs: number;
}
export class InstallationOwner {
  assertMutationAllocatorConstruction(): void;
  assertMutationAllocator(registry: import("./original-mutation-allocations.mjs").OriginalMutationAllocations): void;
  mutationAllocationContext(registry: import("./original-mutation-allocations.mjs").OriginalMutationAllocations,
    state: InstallationState, allocation: import("./role-launches.mjs").RoleAllocation):
    { instanceId: string; dataDir: string; execution: SettlementExecution & { pid: number; identity: string } };
  assertMutationContinuation(registry: import("./original-mutation-allocations.mjs").OriginalMutationAllocations,
    state: InstallationState, allocation: import("./role-launches.mjs").RoleAllocation, proof: Record<string, unknown>): Promise<void>;
  plannerContext(registry: import("./original-planner-enrollments.mjs").OriginalPlannerEnrollments,
    state: import("./journal.mjs").InstallationState, allocation: import("./role-launches.mjs").RoleAllocation):
    { instanceId: string; dataDir: string; execution: SettlementExecution & { pid: number; identity: string } };
  dispatchPlannerCommand(allocation: import("./role-launches.mjs").RoleAllocation,
    command: import("./planner-executions.mjs").PlannerCommand,
    launches: import("./role-launches.mjs").OriginalRoleLaunches): Promise<import("./planner-executions.mjs").PlannerResult>;
  dispatchAccountCredentialMutation(
    allocation: import("./role-launches.mjs").RoleAllocation,
    command: import("./credential-mutations.mjs").CredentialMutationCommand,
    launches: import("./role-launches.mjs").OriginalRoleLaunches,
  ): Promise<import("./credential-mutations.mjs").CredentialMutationResult>;


  reserveFirstBootstrap(input: { operationId: string; expectedGeneration: 0 }): Promise<BootstrapReference>;
  bindInstallationHost(host: import("./installation-host.mjs").OriginalInstallationHost): void;
  constructor(options: {
    bootstrapConfigurationFile?: string;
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
    serviceExecutionAuthority?: {
      /** Synchronous validation of the original VoiceController allocation and lifetime. */
      assertCurrent(
        requestGrant: unknown,
        execution: ServiceExecutionInput["execution"],
      ): void;
    };
    ordinaryServiceLaunchAuthority?: {
      readLaunchReceipt(
        receiptRef: string,
        expected: ServiceExecutionScope,
      ): Promise<ServiceExecutionLaunchReceipt | undefined>;
    };
    /** Original owners verify adoption/account checkpoints and writer settlement. No production producer is supplied by this contract. */
    accountAuthorityCheckpointSource?: {
      currentAccountAuthorityCheckpoint?(expected: {
        account: ConversationContextAccountBinding;
        successor: { instanceId: string; generation: string };
      }): Promise<string | undefined>;
      readAccountAuthorityCheckpoint(
        receiptRef: string,
        expected: {
          account: ConversationContextAccountBinding;
          successor: { instanceId: string; generation: string };
        },
      ): Promise<AccountAuthorityCheckpoint | undefined>;
    };
    /** The original updater verifies the exact operator-approved target and closure. */
    approvedTargetSource?: {
      assertCurrentApprovedTarget?(
        receiptRef: string,
        expected: {
          account: ConversationContextAccountBinding;
          target: ConversationContextTarget;
        },
      ): void;
      readApprovedTargetReceipt(
        receiptRef: string,
        expected: {
          account: ConversationContextAccountBinding;
          target: ConversationContextTarget;
        },
      ): Promise<
        | {
            receiptId: string;
            account: ConversationContextAccountBinding;
            target: ConversationContextTarget;
          }
        | undefined
      >;
    };
    serviceAccountAuthority?: {
      /** Synchronous original AccountStore check; the caller owns the account gate. */
      assertCurrent(
        grant: unknown,
        inputOrScope: ServiceQueryInput | ServiceQueryScope,
      ): void;
      /** Independent of private-purpose permission. The original account admission gate is held. */
      assertExecutionCurrent?(
        grant: unknown,
        inputOrScope: ServiceExecutionInput | ServiceExecutionScope,
      ): void;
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
  bindBootstrapCustody(
    custody: import("./installation-lock.mjs").OriginalInstallationLock,
  ): void;
  bindRoleLaunches(
    launches: import("./role-launches.mjs").OriginalRoleLaunches,
  ): void;
  bindManagedInstallationHost(host: import("./managed-installation-host.mjs").ManagedInstallationHost): void;
  initializeBootstrapInstaller(
    grant: import("./original-installer.mjs").OriginalInstallerGrant,
  ): Promise<void>;
  initializeManagedBootstrapInstaller(grant: import("./managed-host-installer.mjs").ManagedInstallerGrant): Promise<void>;
  reserveFirstManagedBootstrap(
    input: { operationId: string; expectedGeneration: 0 },
    source: { startup: import("./managed-startup-config.mjs").ManagedStartupConfig;
      placement: import("./systemd-managed-host-placement.mjs").SystemdManagedHostPlacement;
      invocation: import("./systemd-managed-host-placement.mjs").ManagedCoordinatorInvocation },
  ): Promise<BootstrapReference>;
  reserveBootstrapTransfer(
    input: BootstrapReservation,
  ): Promise<BootstrapReference>;
  delegateBootstrapMutator(
    reference: BootstrapReference,
    input: {
      expectedMutator: import("./journal.mjs").OriginalJournalMutator;
      nextMutator: import("./journal.mjs").OriginalJournalMutator;
      lockReceipt: import("./installation-lock.mjs").InstallationLockReceipt;
    },
  ): Promise<unknown>;
  commitBootstrapSelection(
    reference: BootstrapReference,
    input: { helperIdentity: import("./journal.mjs").OriginalLockIdentity },
  ): Promise<ActiveGeneration>;
  commitBootstrapOwnership(
    reference: BootstrapReference,
    input: { helperIdentity: import("./journal.mjs").OriginalLockIdentity },
  ): Promise<unknown>;
  commitManagedBootstrapOwnership(
    reference: BootstrapReference,
    input: { helperIdentity: import("./journal.mjs").OriginalLockIdentity },
  ): Promise<unknown>;
  completeBootstrapTransfer(
    reference: BootstrapReference,
    input: {
      newHostIdentity: import("./journal.mjs").OriginalLockIdentity;
    },
  ): Promise<unknown>;
  completeManagedBootstrapTransfer(
    reference: BootstrapReference,
    input: { newHostIdentity: import("./journal.mjs").OriginalLockIdentity },
  ): Promise<unknown>;
  prepare(request: {
    operationId: string;
    manifest: ReleaseManifest;
    approvedDigest: string;
    expectedGeneration: number;
    requestSelection?: { channel: string } | { digest: string } | null;
    onAdmitted?: (operation: ReleaseOperation) => unknown | Promise<unknown>;
  }): Promise<ReleaseOperation>;
  prepareUpdate(request: Parameters<InstallationOwner["prepare"]>[0]): Promise<ReleaseOperation>;
  prepareManagedFirstInstall(input: {
    startup: import("./managed-startup-config.mjs").ManagedStartupConfig;
    seed: import("./managed-startup-seed.mjs").ManagedStartupSeed;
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
    owner: { pid: number; identity: string; execution: SettlementExecution };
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
  armConversationContextAuthority(
    account: ConversationContextAccountBinding,
    checkpointRef?: string,
  ): Promise<ConversationContextAuthorityReference>;
  reserveConversationContextMutation(
    account: ConversationContextAccountBinding,
    previousPermission: AccountPurposePermission | null,
    permission: AccountPurposePermission,
    options?: { signal?: AbortSignal },
  ): Promise<AccountMutationReservation>;
  fenceAccountCredentialMutation(
    accountId: string,
    kind: "login" | "api-key" | "deletion",
  ): Promise<void>;
  verifyConversationContextMutation(
    reservation: AccountMutationReservation,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  completeConversationContextMutation(
    reservation: AccountMutationReservation,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  assertConversationContextAuthority(
    reference: ConversationContextAuthorityReference,
    account: ConversationContextAccountBinding,
  ): void;
  acceptServiceQuery(
    input: ServiceQueryInput,
    options?: { signal?: AbortSignal; accountGrant?: unknown },
  ): Promise<ServiceQueryAdmission>;
  dispatchServiceQuery(input: {
    scope: ServiceQueryScope;
    signal?: AbortSignal;
    accountGrant?: unknown;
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
  resolveServiceExecutionTarget(
    input: ServiceExecutionInput,
    options?: {
      signal?: AbortSignal;
      accountGrant?: unknown;
      requestGrant?: unknown;
    },
  ): Promise<ServiceExecutionTarget>;
  acceptServiceExecution(
    input: ServiceExecutionInput,
    options?: {
      signal?: AbortSignal;
      accountGrant?: unknown;
      requestGrant?: unknown;
    },
  ): Promise<ServiceExecutionAdmission>;
  dispatchServiceExecution(input: {
    scope: ServiceExecutionScope;
    signal?: AbortSignal;
    accountGrant?: unknown;
    requestGrant?: unknown;
  }): Promise<void>;
  verifyServiceExecutionDependencies(input: {
    scope: ServiceExecutionScope;
    signal?: AbortSignal;
    accountGrant?: unknown;
    requestGrant?: unknown;
  }): Promise<void>;
  recordServiceExecutionLaunch(input: {
    scope: ServiceExecutionScope;
    receiptRef: string;
  }): Promise<void>;
  quarantineServiceExecution(input: {
    scope: ServiceExecutionScope;
    reason: string;
  }): Promise<void>;
  completeServiceExecution(input: {
    scope: ServiceExecutionScope;
    receiptRef: string;
  }): Promise<void>;
  reconcileServiceExecution(input: {
    scope: ServiceExecutionScope;
    receiptRef: string;
  }): Promise<{ status: "released"; receiptRef: string }>;
  collect(): Promise<string[]>;
}

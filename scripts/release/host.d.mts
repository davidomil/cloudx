import type { ApprovedReleaseCatalog } from "./catalog.mjs";
import type { InstallationOwner } from "./release-owner.mjs";
import type { ReleaseJournal } from "./journal.mjs";
type InstallationOptions = ConstructorParameters<typeof InstallationOwner>[0];
export function createReleaseHost(options: {
  root: string;
  bootstrapConfigurationFile?: string;
  socketPath: string;
  approvalDirectory: string;
  trustedKeys: Record<string, string>;
  executionProfile: import("./validation.mjs").CandidateExecutionProfile;
  managerIO?: import("./systemd-candidate-manager.mjs").CandidateManagerIO;
  placementIO?: import("./systemd-original-placement.mjs").OriginalPlacementIO;
  allowLocalSources?: boolean;
  accountStore?: {
    bindInstallationOwner(owner: InstallationOwner): void;
    assertConversationContextServiceGrant(
      grant: unknown,
      scope:
        | import("./provider-state.mjs").ServiceQueryInput
        | import("./provider-state.mjs").ServiceQueryScope,
    ): void;
    assertPlannerExecutionGrant(
      grant: unknown,
      scope: import("./provider-state.mjs").ServiceExecutionScope,
    ): void;
    assertPlannerRequest(
      grant: unknown,
      execution: import("./completion-proof.mjs").SettlementExecution,
    ): void;
  };
  serviceRuntime?: InstallationOptions["serviceRuntime"];
  accountAuthorityCheckpointSource?: InstallationOptions["accountAuthorityCheckpointSource"];
  approvedTargetSource?: InstallationOptions["approvedTargetSource"];
  originalAllocation?: {
    grant?: import("./original-installer.mjs").OriginalInstallerGrant;
    placement?: import("./systemd-original-placement.mjs").SystemdOriginalPlacement;
    custody: import("./installation-lock.mjs").OriginalInstallationLock;
  };
  roleConfigurations?: Record<
    string,
    {
      endpoint: string;
      env: Record<string, string>;
      assets?: { componentId: string; path: string };
    }
  >;
  ingress?: {
    host: string;
    port: number;
    trustedOrigins: string[];
    tls?: { key: Buffer; cert: Buffer };
  };
}): ReleaseHost;
export function createFreshReleaseHost(
  options: Parameters<typeof createReleaseHost>[0],
  input: { domains: string[] },
): Promise<ReleaseHost>;
export function createManagedReleaseHost(source: {
  startup: import("./managed-startup-config.mjs").ManagedStartupConfig;
  originalAllocation: Awaited<ReturnType<typeof import("./bootstrap-entry.mjs").runBootstrapHelper>>;
}): Promise<Readonly<{ host: ReleaseHost; runtime: import("./managed-host-runtime.mjs").ManagedHostRuntime }>>;
export class ReleaseHost {
  owner: InstallationOwner;
  placement?: import("./systemd-original-placement.mjs").SystemdOriginalPlacement | import("./managed-role-placement.mjs").ManagedRolePlacement;
  constructor(options: {
    root: string;
    socketPath: string;
    journal: ReleaseJournal;
    owner: InstallationOwner;
    catalog: ApprovedReleaseCatalog;
    hostInstanceId?: string;
    launches?: import("./role-launches.mjs").OriginalRoleLaunches;
    ingress?: import("./stable-ingress.mjs").StableIngress;
    placement?: import("./systemd-original-placement.mjs").SystemdOriginalPlacement | import("./managed-role-placement.mjs").ManagedRolePlacement;
    store?: import("./artifact-store.mjs").ArtifactStore;
    installationHost?: import("./managed-installation-host.mjs").ManagedInstallationHost;
    originalAllocation?: {
      grant?: import("./original-installer.mjs").OriginalInstallerGrant;
      placement?: import("./systemd-original-placement.mjs").SystemdOriginalPlacement;
      custody: import("./installation-lock.mjs").OriginalInstallationLock;
      journal?: ReleaseJournal;
    };
  });
  listen(): Promise<this>;
  close(): Promise<void>;
  drainEndpoints(): Promise<void>;
  install(input: {
    operationId: string;
    selection: { channel: string } | { digest: string };
  }): Promise<import("./journal.mjs").ActiveGeneration>;
  initialize(input: { operationId: string; expectedGeneration: 0 }): Promise<unknown>;
  update(input: import("@cloudx/shared").InstallationUpdateRequest): Promise<{ operationId: string; stage: import("./journal.mjs").ReleaseOperation["stage"] }>;
  updateStatus(): Promise<import("@cloudx/shared").InstallationUpdateStatus>;
  dispatchBootstrap(
    reference: import("./installation-lock.mjs").BootstrapReference,
    options: { stopScopes: [import("./systemd-original-placement.mjs").OriginalManagerScope]; signal: AbortSignal },
  ): Promise<unknown>;
  beginBootstrapTransfer(
    input: import("./release-owner.mjs").BootstrapReservation,
    options: {
      signal: AbortSignal;
      stopScopes: [
        import("./systemd-original-placement.mjs").OriginalManagerScope,
      ];
    },
  ): Promise<unknown>;
  status(): Promise<object>;
  activate(operationId: string): Promise<void>;
  continueBootstrap(reference: import("./installation-lock.mjs").BootstrapReference): Promise<unknown>;
  prepareManagedBootstrap(reference: import("./installation-lock.mjs").BootstrapReference): Promise<Readonly<import("./installation-lock.mjs").BootstrapReference>>;
  completeManagedBootstrap(reference: import("./installation-lock.mjs").BootstrapReference): Promise<unknown>;
  observeRuntimeSelection(
    active: import("./journal.mjs").ActiveGeneration,
  ): Promise<import("./release-owner.mjs").RuntimeObservation>;
}
export function requestReleaseHost(
  socketPath: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ statusCode: number; body: unknown }>;

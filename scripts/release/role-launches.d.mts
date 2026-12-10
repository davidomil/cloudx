import type { ActiveGeneration, InstallationState, ReleaseJournal } from "./journal.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
import type { Entrypoint } from "./manifest.mjs";
import type { OriginalManagerScope, SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import type { ManagedRolePlacement, ManagedRoleScopeRecord } from "./managed-role-placement.mjs";
import type { ManagedStartupConfig } from "./managed-startup-config.mjs";
export type { ManagedRoleScopeRecord } from "./managed-role-placement.mjs";
export interface RoleLaunchReference {
  operationId: string;
  role: string;
  allocationId: string;
}
declare const managedLocalTreesBrand: unique symbol;
export interface ManagedLocalTreesProof {
  readonly [managedLocalTreesBrand]: true;
}
export interface ManagedLocalTree {
  controlGroup: string;
  device: string;
  inode: string;
}
export function observeOriginalEndpoint(endpoint: string, pid: number): Promise<NonNullable<RoleObservation["endpointIdentity"]>>;
export interface RoleAllocation {
  schema: 1;
  installationRoot: string;
  allocationId: string;
  allocationDigest: string;
  hostInstanceId: string;
  operationId: string;
  attempt: string;
  role: string;
  generation: number;
  manifestDigest: string;
  componentDigest: string;
  components: string[];
  componentDirectories: string[];
  entrypoint: Entrypoint;
  interpreter: Entrypoint;
  bootstrap: Entrypoint;
  command: string;
  args: string[];
  entry: string;
  endpoint: string;
  lifecycleEndpoint?: string;
  assetsDirectory?: string;
  observationHost: string;
  configurationDigest: string;
  placement?: OriginalManagerScope | ManagedRoleScopeRecord;
  stage: "accepted" | "dispatched" | "live" | "unknown";
}
export interface RoleObservation {
  generation: number;
  manifestDigest: string;
  componentDigest: string;
  launchRef: RoleLaunchReference;
  hostInstanceId: string;
  allocationDigest: string;
  components: string[];
  endpoint: string;
  instanceId: string;
  executionId: string;
  admission: "passive" | "active";
  endpointIdentity: {
    device: number;
    inode: number;
    uid: number;
    socketInode: string;
  } | null;
  owner: {
    pid: number;
    identity: string;
    execution: {
      executionId: string;
      bootId: string;
      pidNamespace: string;
      owner: {
        kind: "installation";
        hostInstanceId: string;
        operationId: string;
        attemptId: string;
      };
    };
  };
}
export class OriginalRoleLaunches {
  bindCredentialMutationOwner(owner: import("./release-owner.mjs").InstallationOwner): void;
  assertAccountCredentialWriter(state: import("./journal.mjs").InstallationState, allocation: RoleAllocation): string;
  accountCredentialContext(state: import("./journal.mjs").InstallationState, allocation: RoleAllocation,
    owner: import("./release-owner.mjs").InstallationOwner): { instanceId: string; dataDir: string;
      execution: import("./completion-proof.mjs").SettlementExecution & { pid: number; identity: string } };


  constructor(options: {
    journal: ReleaseJournal;
    store: ArtifactStore;
    hostInstanceId: string;
    parent?: NodeJS.Process;
    configurations?: Record<
      string,
      {
        endpoint: string;
        env: Record<string, string>;
        assets?: { componentId: string; path: string };
      }
    >;
  } & ({ placement: SystemdOriginalPlacement; startup?: never }
    | { placement: ManagedRolePlacement; startup: ManagedStartupConfig }));
  admit(reference: RoleLaunchReference): Promise<RoleObservation>;
  reserveCustody(
    reference: RoleLaunchReference,
    options: {
      transferId: string;
      placement: import("./systemd-original-placement.mjs").SystemdOriginalPlacement;
      invocation: import("./systemd-original-placement.mjs").OriginalBootstrapInvocation;
      signal: AbortSignal;
    },
  ): Promise<{
    transferId: string;
    stage: "offered";
    nonce: string;
    root: string;
    operationId: string;
    attempt: string;
    allocationDigest: string;
    fromHostInstanceId: string;
    toHostInstanceId: string;
    source: import("./journal.mjs").OriginalLockIdentity;
    target: import("./journal.mjs").OriginalLockIdentity;
    mutator: {
      epoch: number;
      identity: import("./journal.mjs").OriginalLockIdentity;
      transferId: string;
    };
    helper: Record<string, unknown>;
    reference: RoleLaunchReference;
    selected: Record<string, unknown>;
    allocation: RoleAllocation;
    lease: Record<string, unknown>;
  }>;
  /** Deliver in one unchanged helper-custody or selection-committed phase. */
  offerCustody(
    reference: RoleLaunchReference,
    transferId: string,
  ): Promise<unknown>;
  /** A peer ACK before selection grants transport custody, not writer admission. */
  acceptCustody(
    reference: RoleLaunchReference,
    transferId: string,
  ): Promise<
    Readonly<{
      transferId: string;
      allocationId: string;
      allocationDigest: string;
      instanceId: string;
      executionId: string;
      hostInstanceId: string;
      nonce: string;
    }>
  >;
  assertCustodyAccepted(receipt: object): Promise<boolean>;
  observeForOwnership(reference: RoleLaunchReference): Promise<RoleObservation>;
  observeManagedLocalTrees(active: ActiveGeneration): Promise<ManagedLocalTreesProof>;
  assertManagedLocalTrees(state: InstallationState, proof: ManagedLocalTreesProof): ManagedLocalTree[];
  commitCustody(
    state: import("./journal.mjs").InstallationState,
    reference: RoleLaunchReference,
    observation: RoleObservation,
  ): void;
  launch(operationId: string, role: string): Promise<RoleObservation>;
  observe(
    reference: RoleLaunchReference | RoleAllocation,
  ): Promise<RoleObservation>;
}
export function readRoleJson(
  endpoint: string,
  pathname: string,
  host?: string,
): Promise<any>;

export function assertRoleOwnership(
  state: import("./journal.mjs").InstallationState,
  allocation: Pick<
    RoleAllocation,
    | "operationId"
    | "attempt"
    | "role"
    | "generation"
    | "manifestDigest"
    | "componentDigest"
  >,
  hostInstanceId: string,
): void;
export const assertRoleSelection: typeof assertRoleOwnership;

import type { ReleaseManifest } from "./manifest.mjs";
export interface RuntimeReference {
  generation: number;
  manifestDigest: string;
  componentDigest: string;
  launchRef?: import("./role-launches.mjs").RoleLaunchReference;
}
export interface ActiveGeneration {
  generation: number;
  manifestDigest: string;
  components: string[];
  runtimes: Record<string, RuntimeReference>;
  contracts: ReleaseManifest["contracts"];
  operationId: string;
}
export interface DependencyLease {
  id: string;
  kind: string;
  components: string[];
  consumer: Record<string, unknown>;
  [key: string]: unknown;
}
export interface ReleaseOperation {
  id: string;
  attempt: string;
  manifestDigest: string;
  manifest: ReleaseManifest;
  expectedGeneration: number;
  previous: ActiveGeneration | null;
  stage:
    "preparing" | "verifying" | "ready" | "committed" | "active" | "failed";
  diagnostic: string | null;
  receipt: unknown;
  [key: string]: unknown;
}
export interface InstallationState {
  schema: 1;
  revision: number;
  active: ActiveGeneration | null;
  operations: Record<string, ReleaseOperation>;
  leases: Record<string, DependencyLease>;
  domains: Record<string, unknown>;
  bindings: Record<string, unknown>;
  providerDefaults: Record<string, unknown>;
  coexistenceApprovals: Record<string, unknown>;
  pendingRebinds: Record<string, unknown>;
  handoffs: Record<string, unknown>;
  consumedSettlements: Record<string, unknown>;
}
export function trustedDirectory(directory: string): Promise<string>;
export function syncDirectory(directory: string): Promise<void>;
export function writeDurableJson(file: string, value: unknown): Promise<void>;
export class ReleaseJournal {
  constructor(root: string);
  readonly root: string;
  readonly file: string;
  read(): Promise<InstallationState>;
  readExisting<T>(read: (state: InstallationState) => T): T;
  assertOriginalMutator(state: InstallationState): void;
  readManagedEpochSnapshot<T>(
    read: (state: InstallationState, storageDigest: string) => T,
  ): T;
  beginManagedEpoch(input: {
    grant: import("./installation-restart-reconciler.mjs").ManagedRestartGrant;
    custody: import("./installation-lock.mjs").OriginalInstallationLock;
  }): Promise<
    Readonly<{
      mode: "cold-boot" | "sealed-restart";
      previous: Readonly<OriginalJournalMutator>;
      next: Readonly<OriginalJournalMutator>;
    }>
  >;
  readActive(): Promise<ActiveGeneration | null>;
  initialize(): Promise<void>;
  bindOriginalMutator(
    custody: import("./installation-lock.mjs").OriginalInstallationLock,
    options: { epoch: number },
  ): void;
  delegateOriginalMutator<T>(
    next: OriginalJournalMutator,
    change: (state: InstallationState) => T | Promise<T>,
  ): Promise<T>;
  metrics: {
    reads: Record<string, number>;
    writes: Record<string, number>;
    enumerations: Record<string, number>;
  };
  withTransaction<T>(
    change: (state: InstallationState) => T | Promise<T>,
  ): Promise<T>;
}
export interface OriginalLockIdentity {
  hostInstanceId: string;
  pid: number;
  processIdentity: string;
  pidNamespace: string;
}
export interface OriginalJournalMutator {
  epoch: number;
  identity: OriginalLockIdentity;
  transferId: string;
}
export function dependencyRoots(state: InstallationState): Set<string>;

export function findPreparedManifest(
  state: InstallationState,
  digest: string,
): ReleaseOperation | undefined;
export function findOperationByDigest(
  state: InstallationState,
  digest: string,
): ReleaseOperation | undefined;
export function unfinishedOperation(
  state: InstallationState,
): ReleaseOperation | undefined;
export function operationPage(
  state: InstallationState,
  options?: { after?: string; limit?: number },
): ReleaseOperation[];

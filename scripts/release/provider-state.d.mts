import type {
  ServiceExecutionOwner,
  SettlementExecution,
  SettlementReceipt,
} from "./completion-proof.mjs";

export interface ProviderRuntime {
  id: string;
  provider: "codex" | "claude";
  manifestDigest: string;
  entryComponentIds: string[];
  components: string[];
}
export interface StateDomainInput {
  id: string;
  provider: ProviderRuntime["provider"];
  roots: { purpose: string; path: string }[];
  origin: "legacy" | "new";
  ownership: {
    status: "exclusive" | "external-unresolved";
    receiptDigest: string;
  };
  configurationDigest: string;
  accountPolicyDigest: string;
}
export interface StateDomain extends StateDomainInput {
  approvalId: string | null;
  runtimeBindingCounts: Record<string, number>;
  runtimeExecutionCounts: Record<string, number>;
  runtimeRebindCounts: Record<string, number>;
  unresolvedBindingCount: number;
}
export interface CoexistenceApproval {
  id: string;
  provider: ProviderRuntime["provider"];
  runtimes: ProviderRuntime[];
  configurationDigest: string;
  accountPolicyDigest: string;
  resumePairs: { from: string; to: string }[];
  evidenceDigest: string;
}
export interface ConversationContext {
  provider: ProviderRuntime["provider"];
  conversationId: string;
  accountId: string;
  policyDigest: string;
}
export type ConversationProvenance =
  | {
      status: "verified";
      runtime: ProviderRuntime;
      launchReceiptDigest: string;
      identityReceiptDigest: string;
    }
  | { status: "unresolved"; reason: string; retainedComponents: string[] };
export interface ConversationBinding extends Omit<
  ConversationContext,
  "accountId" | "policyDigest"
> {
  accountId: string | null;
  policyDigest: string | null;
  domainId: string;
  runtime?: ProviderRuntime;
  provenance:
    | Omit<Extract<ConversationProvenance, { status: "verified" }>, "runtime">
    | Extract<ConversationProvenance, { status: "unresolved" }>;
  resumeLeaseId: string;
  executionLeaseId: string | null;
  pendingRebindId: string | null;
}
export interface DependencyLease {
  id: string;
  kind: "pending" | "prepared" | "previous" | "live" | "resume";
  components: string[];
  consumer?: Record<string, unknown>;
  runtime?: ProviderRuntime;
  [field: string]: unknown;
}
export interface PendingRebind {
  id: string;
  stage: "prepared" | "committed";
  bindingKey: string;
  previousRuntime: ProviderRuntime;
  runtime: ProviderRuntime;
  previousLeaseId: string;
  replacementLeaseId: string;
  approvalId: string;
}
export interface ProviderJournalState {
  revision: number;
  operations: Record<
    string,
    {
      stage: string;
      manifestDigest: string;
      manifest: {
        components: { id: string; digest: string; dependencies: string[] }[];
      };
    }
  >;
  domains: Record<string, StateDomain>;
  bindings: Record<string, ConversationBinding>;
  leases: Record<string, DependencyLease>;
  providerDefaults: Record<
    string,
    {
      provider: ProviderRuntime["provider"];
      domainId: string;
      runtimeId: string;
    }
  >;
  coexistenceApprovals: Record<string, CoexistenceApproval>;
  pendingRebinds: Record<string, PendingRebind>;
  consumedSettlements: Record<string, unknown>;
}
export interface LaunchInput extends Omit<
  ConversationContext,
  "conversationId"
> {
  conversationId?: string;
  executionId: string;
  leaseId: string;
  execution: SettlementExecution;
}
export interface ConversationRoute {
  provider: ProviderRuntime["provider"];
  conversationId?: string;
  domainId: string;
  roots: StateDomainInput["roots"];
  runtime: ProviderRuntime;
}
export interface ProviderLaunchScope {
  resourceId: string;
  revision: number;
  execution: SettlementExecution;
  provider: ProviderRuntime["provider"];
  domainId: string;
  conversationId: string | null;
  accountId: string;
  policyDigest: string;
  roots: StateDomainInput["roots"];
  runtime: ProviderRuntime;
}
export interface ProviderLaunchReceipt {
  receiptId: string;
  outcome: "started";
  scope: ProviderLaunchScope;
  conversationId: string;
  processReceiptDigest: string;
  identityReceiptDigest: string;
}
export interface ServiceQuery {
  method: "thread/list";
  /** Already canonicalized and authorized by the existing request owner. */
  cwd: string;
  limit: 10;
}
export interface ServiceQueryInput {
  leaseId: string;
  execution: SettlementExecution & { owner: Extract<ServiceExecutionOwner, { serviceId: "voice-context" }> };
  provider: "codex";
  domainId: string;
  runtimeId: string;
  /** Explicit authorized references; the policy digest is not an account grant. */
  accountId: string;
  sourceId: string;
  policyDigest: string;
  configurationDigest: string;
  query: ServiceQuery;
}
export interface ServiceQueryScope {
  kind: "service-query";
  resourceId: string;
  revision: number;
  execution: ServiceQueryInput["execution"];
  provider: "codex";
  domainId: string;
  accountId: string;
  sourceId: string;
  policyDigest: string;
  configurationDigest: string;
  query: ServiceQuery;
  roots: StateDomainInput["roots"];
  runtime: ProviderRuntime;
}
export interface ServiceQueryAdmission {
  leaseId: string;
  launchScope: ServiceQueryScope;
}
export interface ServiceQueryLaunchReceipt {
  receiptId: string;
  outcome: "started";
  scope: ServiceQueryScope;
  processReceiptDigest: string;
  identityReceiptDigest: string;
}
export interface VerifiedServiceQueryLaunch extends Omit<
  ServiceQueryLaunchReceipt,
  "outcome"
> {
  readonly __verifiedServiceQueryLaunch: unique symbol;
}
export interface ServiceQueryLaunchAuthority {
  readLaunchReceipt(
    receiptRef: string,
    expected: ServiceQueryScope,
  ): Promise<ServiceQueryLaunchReceipt | undefined>;
}
export function admitServiceQuery(
  state: ProviderJournalState,
  input: ServiceQueryInput,
): ServiceQueryAdmission;
/** Installation selection is not account permission or approved-target authority. */
export function resolveServiceQueryTarget(
  state: ProviderJournalState,
  input: Pick<
    ServiceQueryInput,
    | "provider"
    | "domainId"
    | "runtimeId"
    | "policyDigest"
    | "configurationDigest"
  >,
): { runtime: ProviderRuntime; roots: StateDomainInput["roots"] };
export function recordServiceQueryDispatch(
  state: ProviderJournalState,
  input: { scope: ServiceQueryScope },
): void;
export function verifyServiceQueryLaunch(
  authority: ServiceQueryLaunchAuthority | undefined,
  expected: ServiceQueryScope,
  receiptRef: string,
): Promise<VerifiedServiceQueryLaunch>;
export function recordServiceQueryLaunch(
  state: ProviderJournalState,
  input: { scope: ServiceQueryScope; proof: VerifiedServiceQueryLaunch },
): void;
export function quarantineServiceQuery(
  state: ProviderJournalState,
  input: { scope: ServiceQueryScope; reason: string },
): void;
export function completeServiceQuery(
  state: ProviderJournalState,
  input: { scope: ServiceQueryScope; proof: SettlementReceipt },
): void;
export function reconcileServiceQuery(
  state: ProviderJournalState,
  input: { scope: ServiceQueryScope; receiptRef: string },
): { status: "released"; receiptRef: string };
export interface VerifiedProviderLaunch extends Omit<
  ProviderLaunchReceipt,
  "outcome"
> {
  readonly __verifiedProviderLaunch: unique symbol;
}
export function verifyConversationLaunch(
  authority: {
    readLaunchReceipt(
      receiptRef: string,
      expected: ProviderLaunchScope,
    ): Promise<ProviderLaunchReceipt | undefined>;
  },
  expected: ProviderLaunchScope,
  receiptRef: string,
): Promise<VerifiedProviderLaunch>;
export function registerStateDomain(
  state: ProviderJournalState,
  input: StateDomainInput,
): StateDomain;
export function registerCoexistenceApproval(
  state: ProviderJournalState,
  input: CoexistenceApproval,
): CoexistenceApproval;
export function admitDomainWriters(
  state: ProviderJournalState,
  input: { domainId: string; approvalId: string },
): void;
export function setProviderDefault(
  state: ProviderJournalState,
  input: {
    provider: ProviderRuntime["provider"];
    domainId: string;
    runtimeId: string;
  },
): void;
export function registerLegacyConversation(
  state: ProviderJournalState,
  input: Omit<ConversationContext, "accountId" | "policyDigest"> & {
    accountId: string | null;
    policyDigest: string | null;
    domainId: string;
    provenance: ConversationProvenance;
  },
): ConversationBinding;
export function resolveLegacyConversation(
  state: ProviderJournalState,
  input: ConversationContext & {
    runtime: ProviderRuntime;
    launchReceiptDigest: string;
    identityReceiptDigest: string;
  },
): void;
export function resolveConversationLaunch(
  state: ProviderJournalState,
  input: Omit<LaunchInput, "executionId" | "leaseId" | "execution">,
): ConversationRoute;
export function admitConversationLaunch(
  state: ProviderJournalState,
  input: LaunchInput,
): ConversationRoute & {
  leaseId: string;
  executionId: string;
  launchScope: ProviderLaunchScope;
};
export function recordConversationLaunch(
  state: ProviderJournalState,
  input: {
    leaseId: string;
    proof: VerifiedProviderLaunch;
  },
): void;
export function completeConversationExecution(
  state: ProviderJournalState,
  input: { leaseId: string; proof: SettlementReceipt },
): void;
export function prepareDormantRebind(
  state: ProviderJournalState,
  input: ConversationContext & { id: string; runtimeId: string },
): void;
export function commitDormantRebind(
  state: ProviderJournalState,
  id: string,
): void;
export function finalizeDormantRebind(
  state: ProviderJournalState,
  id: string,
): void;
export function cancelDormantRebind(
  state: ProviderJournalState,
  id: string,
): void;

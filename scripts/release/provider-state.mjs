import path from "node:path";
import { findPreparedManifest } from "./journal.mjs";
import {
  consumeSettlement,
  requireVerifiedSettlement,
  validateExecutionIdentity,
} from "./completion-proof.mjs";
import {
  assert,
  canonicalJson,
  digestPattern,
  manifestDigest,
  resolveComponentClosure,
} from "./manifest.mjs";

const copy = (value) => structuredClone(value);
const own = (record, key) =>
  Object.hasOwn(record, key) ? record[key] : undefined;
const identifier = (value) =>
  typeof value === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value) &&
  !["constructor", "prototype"].includes(value);
const provider = (value) => ["codex", "claude"].includes(value);
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const unique = (values) => [...new Set(values)].sort();
const conversationKey = (providerId, conversationId) => {
  assert(
    provider(providerId) && identifier(conversationId),
    "An exact native conversation binding is required.",
  );
  return `${providerId}:${conversationId}`;
};
const verifiedLaunches = new WeakSet();
const verifiedServiceLaunches = new WeakSet();
const verifiedServiceExecutions = new WeakSet();
const record = (value) =>
  value !== null &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value, keys) =>
  record(value) && Object.keys(value).sort().join() === [...keys].sort().join();

function freeze(value) {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function launchScope(lease) {
  const { consumer } = lease;
  return {
    resourceId: lease.id,
    revision: lease.admissionRevision,
    execution: copy(lease.execution),
    provider: consumer.provider,
    domainId: consumer.domainId,
    conversationId: consumer.conversationId,
    accountId: consumer.accountId,
    policyDigest: consumer.policyDigest,
    roots: copy(lease.roots),
    runtime: copy(lease.runtime),
  };
}

/** Only the injected process authority can attest the resolved native launch. */
export async function verifyConversationLaunch(
  authority,
  expected,
  receiptRef,
) {
  assert(
    typeof authority?.readLaunchReceipt === "function",
    "A trusted native launch receipt authority is required.",
  );
  assert(
    identifier(receiptRef),
    "A bounded native launch receipt reference is required.",
  );
  const scope = copy(expected);
  assert(
    validateExecutionIdentity(scope.execution).owner.kind !== "service",
    "A service query cannot use conversation launch authority.",
  );
  const receipt = await authority.readLaunchReceipt(
    receiptRef,
    freeze(copy(scope)),
  );
  assert(
    receipt &&
      receipt.receiptId === receiptRef &&
      receipt.outcome === "started" &&
      same(receipt.scope, scope) &&
      identifier(receipt.conversationId) &&
      (scope.conversationId === null ||
        scope.conversationId === receipt.conversationId) &&
      digestPattern.test(receipt.processReceiptDigest) &&
      digestPattern.test(receipt.identityReceiptDigest),
    "Native launch authority did not confirm the exact admitted execution, domain and runtime.",
  );
  const proof = freeze({
    receiptId: receipt.receiptId,
    scope,
    conversationId: receipt.conversationId,
    processReceiptDigest: receipt.processReceiptDigest,
    identityReceiptDigest: receipt.identityReceiptDigest,
  });
  verifiedLaunches.add(proof);
  return proof;
}

function requireLaunchProof(state, lease, proof) {
  assert(
    proof &&
      verifiedLaunches.has(proof) &&
      same(proof.scope, launchScope(lease)),
    "A verified native launch proof for this exact admission is required.",
  );
  assert(
    !own(state.consumedSettlements, proof.receiptId),
    "Native launch receipt has already been consumed.",
  );
}

function runtimeDefinition(state, runtime) {
  assert(
    runtime &&
      identifier(runtime.id) &&
      provider(runtime.provider) &&
      digestPattern.test(runtime.manifestDigest),
    "Invalid immutable provider runtime.",
  );
  assert(
    Array.isArray(runtime.entryComponentIds) &&
      runtime.entryComponentIds.length > 0 &&
      runtime.entryComponentIds.length <= 256 &&
      runtime.entryComponentIds.every(identifier),
    "Runtime entry components are required.",
  );
  assert(
    Array.isArray(runtime.components) &&
      runtime.components.length > 0 &&
      runtime.components.every((value) => digestPattern.test(value)),
    "Runtime component closure is required.",
  );
  const operation = findPreparedManifest(state, runtime.manifestDigest);
  assert(
    operation && manifestDigest(operation.manifest) === runtime.manifestDigest,
    "Runtime requires an exact prepared approved manifest.",
  );
  const entryComponentIds = unique(runtime.entryComponentIds);
  const components = resolveComponentClosure(
    operation.manifest,
    entryComponentIds,
  );
  assert(
    same(components, unique(runtime.components)) &&
      components.length === runtime.components.length,
    "Runtime must contain its complete manifest dependency closure.",
  );
  return {
    id: runtime.id,
    provider: runtime.provider,
    manifestDigest: runtime.manifestDigest,
    entryComponentIds,
    components,
  };
}

function domainFor(state, domainId) {
  const domain = own(state.domains, domainId);
  assert(
    domain &&
      domain.id === domainId &&
      provider(domain.provider) &&
      domain.runtimeBindingCounts &&
      domain.runtimeExecutionCounts &&
      domain.runtimeRebindCounts &&
      Number.isSafeInteger(domain.unresolvedBindingCount),
    "Registered native state domain is required.",
  );
  return domain;
}

function approvalFor(state, domain) {
  assert(
    domain.ownership.status === "exclusive",
    "Native state domain writer ownership is unresolved.",
  );
  assert(
    domain.unresolvedBindingCount === 0,
    "Native state domain contains unresolved conversation provenance.",
  );
  const approval = own(state.coexistenceApprovals, domain.approvalId);
  assert(
    approval &&
      approval.provider === domain.provider &&
      approval.configurationDigest === domain.configurationDigest &&
      approval.accountPolicyDigest === domain.accountPolicyDigest,
    "An explicit complete writer-set approval is required.",
  );
  requireRetainedWriters(state, domain, approval);
  return approval;
}

function requireRetainedWriters(state, domain, approval) {
  const retained = unique([
    ...Object.keys(domain.runtimeBindingCounts),
    ...Object.keys(domain.runtimeExecutionCounts),
    ...Object.keys(domain.runtimeRebindCounts),
  ]);
  const selection = own(state.providerDefaults, domain.provider);
  if (selection?.domainId === domain.id) retained.push(selection.runtimeId);
  const approved = new Set(approval.runtimes.map((runtime) => runtime.id));
  assert(
    retained.every((id) => approved.has(id)),
    "The complete retained writer set is not approved; pairwise compatibility is not transitive.",
  );
}

function approvedRuntime(state, domain, runtimeId) {
  const approval = approvalFor(state, domain);
  const runtime = approval.runtimes.find((value) => value.id === runtimeId);
  assert(runtime, "Runtime is outside the approved domain writer set.");
  return runtimeDefinition(state, runtime);
}

function changeCount(counts, runtimeId, delta) {
  const count = (own(counts, runtimeId) ?? 0) + delta;
  assert(
    Number.isSafeInteger(count) && count >= 0,
    "Native runtime ownership counter is inconsistent.",
  );
  if (count) counts[runtimeId] = count;
  else delete counts[runtimeId];
}

function requireContext(binding, input) {
  assert(
    identifier(input.accountId) && input.accountId === binding.accountId,
    "Conversation account does not match its recorded account.",
  );
  assert(
    digestPattern.test(input.policyDigest) &&
      input.policyDigest === binding.policyDigest,
    "Conversation policy does not match its recorded policy.",
  );
}

function bindingFor(state, input) {
  const key = conversationKey(input.provider, input.conversationId);
  const binding = own(state.bindings, key);
  assert(
    binding,
    "The exact saved conversation binding is unavailable; a default runtime cannot replace it.",
  );
  assert(
    binding.provider === input.provider &&
      binding.conversationId === input.conversationId &&
      binding.provenance.status === "verified" &&
      binding.runtime,
    "Conversation runtime provenance is unresolved.",
  );
  requireContext(binding, input);
  assert(
    !binding.pendingRebindId,
    "Conversation has an unfinished runtime rebind.",
  );
  const resume = own(state.leases, binding.resumeLeaseId);
  assert(
    resume?.kind === "resume" &&
      same(resume.components, binding.runtime.components) &&
      resume.consumer?.type === "conversation" &&
      resume.consumer.provider === binding.provider &&
      resume.consumer.domainId === binding.domainId &&
      resume.consumer.conversationId === binding.conversationId &&
      resume.consumer.runtimeId === binding.runtime.id,
    "Conversation resume dependency lease is unavailable or belongs to another consumer.",
  );
  return binding;
}

function resumeLease(id, binding, runtime, receiptDigest) {
  return {
    id,
    kind: "resume",
    components: [...runtime.components],
    consumer: {
      type: "conversation",
      provider: binding.provider,
      domainId: binding.domainId,
      conversationId: binding.conversationId,
      runtimeId: runtime.id,
    },
    receiptDigest,
  };
}

/** All transitions run inside the installation owner's one journal transaction. */
export function registerStateDomain(state, input) {
  assert(
    identifier(input?.id) &&
      provider(input.provider) &&
      ["legacy", "new"].includes(input.origin),
    "Invalid native state domain.",
  );
  assert(
    !own(state.domains, input.id),
    "Native state domain is already registered.",
  );
  assert(
    digestPattern.test(input.configurationDigest) &&
      digestPattern.test(input.accountPolicyDigest),
    "Native domain configuration and account policy contracts are required.",
  );
  assert(
    ["exclusive", "external-unresolved"].includes(input.ownership?.status) &&
      digestPattern.test(input.ownership.receiptDigest),
    "Native writer ownership decision is required.",
  );
  assert(
    Array.isArray(input.roots) &&
      input.roots.length > 0 &&
      input.roots.length <= 32,
    "Original native state roots are required.",
  );
  const roots = input.roots.map((root) => {
    assert(
      identifier(root.purpose) &&
        typeof root.path === "string" &&
        root.path.length < 4096 &&
        !/[\0-\x1f]/.test(root.path) &&
        path.isAbsolute(root.path) &&
        path.resolve(root.path) === root.path,
      "Native state roots must be canonical absolute paths.",
    );
    return { purpose: root.purpose, path: root.path };
  });
  for (const other of Object.values(state.domains))
    for (const root of roots)
      for (const existing of other.roots)
        assert(
          !containsPath(root.path, existing.path) &&
            !containsPath(existing.path, root.path),
          "Native state domain roots overlap an existing domain.",
        );
  const domain = {
    id: input.id,
    provider: input.provider,
    roots,
    origin: input.origin,
    ownership: copy(input.ownership),
    configurationDigest: input.configurationDigest,
    accountPolicyDigest: input.accountPolicyDigest,
    approvalId: null,
    runtimeBindingCounts: {},
    runtimeExecutionCounts: {},
    runtimeRebindCounts: {},
    unresolvedBindingCount: 0,
  };
  state.domains[domain.id] = domain;
  return copy(domain);
}

function containsPath(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

export function registerCoexistenceApproval(state, input) {
  assert(
    identifier(input?.id) &&
      provider(input.provider) &&
      digestPattern.test(input.configurationDigest) &&
      digestPattern.test(input.accountPolicyDigest) &&
      digestPattern.test(input.evidenceDigest),
    "Reviewed native coexistence evidence is required.",
  );
  assert(
    Array.isArray(input.runtimes) &&
      input.runtimes.length > 0 &&
      input.runtimes.length <= 64,
    "An exact complete writer set is required.",
  );
  const runtimes = input.runtimes
    .map((value) => runtimeDefinition(state, value))
    .sort((a, b) => a.id.localeCompare(b.id));
  assert(
    new Set(runtimes.map((value) => value.id)).size === runtimes.length &&
      runtimes.every((value) => value.provider === input.provider),
    "Writer runtime identities must be unique and provider-specific.",
  );
  for (const approval of Object.values(state.coexistenceApprovals))
    for (const runtime of runtimes) {
      const previous = approval.runtimes.find(
        (value) => value.id === runtime.id,
      );
      assert(
        !previous || same(previous, runtime),
        "A certified runtime identity cannot change dependencies.",
      );
    }
  assert(
    Array.isArray(input.resumePairs) &&
      input.resumePairs.length <= 4096 &&
      input.resumePairs.every(
        (pair) =>
          runtimes.some((value) => value.id === pair.from) &&
          runtimes.some((value) => value.id === pair.to),
      ),
    "Resume compatibility must name explicitly reviewed writer runtimes.",
  );
  const approval = {
    id: input.id,
    provider: input.provider,
    runtimes,
    configurationDigest: input.configurationDigest,
    accountPolicyDigest: input.accountPolicyDigest,
    resumePairs: input.resumePairs.map((pair) => ({
      from: pair.from,
      to: pair.to,
    })),
    evidenceDigest: input.evidenceDigest,
  };
  const existing = own(state.coexistenceApprovals, approval.id);
  assert(
    !existing || same(existing, approval),
    "Coexistence approval is immutable.",
  );
  state.coexistenceApprovals[approval.id] = approval;
  return copy(approval);
}

export function admitDomainWriters(state, { domainId, approvalId }) {
  const domain = domainFor(state, domainId);
  assert(
    domain.ownership.status === "exclusive",
    "Native state domain writer ownership is unresolved.",
  );
  assert(
    domain.unresolvedBindingCount === 0,
    "Native state domain contains unresolved conversation provenance.",
  );
  const approval = own(state.coexistenceApprovals, approvalId);
  assert(
    approval &&
      approval.provider === domain.provider &&
      approval.configurationDigest === domain.configurationDigest &&
      approval.accountPolicyDigest === domain.accountPolicyDigest,
    "The exact domain configuration and account-policy approval is required.",
  );
  for (const runtime of approval.runtimes) runtimeDefinition(state, runtime);
  requireRetainedWriters(state, domain, approval);
  domain.approvalId = approvalId;
}

export function setProviderDefault(state, input) {
  const domain = domainFor(state, input.domainId);
  assert(
    input.provider === domain.provider,
    "Provider default must use its native domain.",
  );
  const runtime = approvedRuntime(state, domain, input.runtimeId);
  const leaseId = `provider-default:${input.provider}`;
  const existing = own(state.leases, leaseId);
  assert(
    !existing ||
      (existing.kind === "prepared" &&
        existing.consumer?.type === "provider-default" &&
        existing.consumer.provider === input.provider),
    "Provider default cannot replace another consumer dependency lease.",
  );
  state.providerDefaults[input.provider] = {
    provider: input.provider,
    domainId: input.domainId,
    runtimeId: input.runtimeId,
  };
  state.leases[leaseId] = {
    id: leaseId,
    kind: "prepared",
    components: [...runtime.components],
    consumer: {
      type: "provider-default",
      provider: input.provider,
      domainId: domain.id,
      runtimeId: runtime.id,
    },
  };
}

export function registerLegacyConversation(state, input) {
  const key = conversationKey(input.provider, input.conversationId);
  assert(
    !own(state.bindings, key),
    "Conversation binding already exists and cannot be replaced by launch observations.",
  );
  const domain = domainFor(state, input.domainId);
  assert(
    domain.provider === input.provider,
    "Conversation provider differs from its state domain.",
  );
  const provenance = input.provenance;
  assert(
    ["verified", "unresolved"].includes(provenance?.status),
    "Conversation provenance must be explicit.",
  );
  let runtime;
  if (provenance.status === "verified") {
    assert(
      identifier(input.accountId) && digestPattern.test(input.policyDigest),
      "Verified conversation account and launch policy are required.",
    );
    assert(
      digestPattern.test(provenance.launchReceiptDigest) &&
        digestPattern.test(provenance.identityReceiptDigest),
      "Trusted launch and native identity provenance are required.",
    );
    runtime = runtimeDefinition(state, provenance.runtime);
    assert(
      runtime.provider === input.provider,
      "Conversation runtime belongs to another provider.",
    );
  } else {
    assert(
      (input.accountId === null || identifier(input.accountId)) &&
        (input.policyDigest === null || digestPattern.test(input.policyDigest)),
      "Unknown historical account and policy must stay explicitly unresolved.",
    );
    assert(
      identifier(provenance.reason) &&
        Array.isArray(provenance.retainedComponents) &&
        provenance.retainedComponents.every((value) =>
          digestPattern.test(value),
        ),
      "Unresolved historical runtime evidence is invalid.",
    );
  }
  const resumeLeaseId = `resume:${key}`;
  assert(
    !own(state.leases, resumeLeaseId),
    "Conversation resume lease already exists.",
  );
  const binding = {
    provider: input.provider,
    conversationId: input.conversationId,
    domainId: input.domainId,
    accountId: input.accountId,
    policyDigest: input.policyDigest,
    runtime,
    provenance: runtime
      ? {
          status: "verified",
          launchReceiptDigest: provenance.launchReceiptDigest,
          identityReceiptDigest: provenance.identityReceiptDigest,
        }
      : copy(provenance),
    resumeLeaseId,
    executionLeaseId: null,
    pendingRebindId: null,
  };
  state.bindings[key] = binding;
  state.leases[resumeLeaseId] = runtime
    ? resumeLease(
        resumeLeaseId,
        binding,
        runtime,
        provenance.launchReceiptDigest,
      )
    : {
        id: resumeLeaseId,
        kind: "resume",
        components: unique(provenance.retainedComponents),
        consumer: {
          type: "unresolved-conversation",
          provider: input.provider,
          domainId: input.domainId,
          conversationId: input.conversationId,
        },
      };
  if (runtime) changeCount(domain.runtimeBindingCounts, runtime.id, 1);
  else domain.unresolvedBindingCount++;
  return copy(binding);
}

export function resolveLegacyConversation(state, input) {
  const key = conversationKey(input.provider, input.conversationId);
  const binding = own(state.bindings, key);
  assert(
    binding?.provenance.status === "unresolved" &&
      !binding.executionLeaseId &&
      !binding.pendingRebindId,
    "Only an unresolved dormant historical binding can receive provenance.",
  );
  assert(
    identifier(input.accountId) &&
      digestPattern.test(input.policyDigest) &&
      digestPattern.test(input.launchReceiptDigest) &&
      digestPattern.test(input.identityReceiptDigest),
    "Trusted original account, policy, launch and native identity provenance are required.",
  );
  assert(
    (binding.accountId === null || binding.accountId === input.accountId) &&
      (binding.policyDigest === null ||
        binding.policyDigest === input.policyDigest),
    "Historical account or policy evidence conflicts with the recorded binding.",
  );
  const domain = domainFor(state, binding.domainId);
  const runtime = runtimeDefinition(state, input.runtime);
  assert(
    runtime.provider === binding.provider && domain.unresolvedBindingCount > 0,
    "Historical runtime provenance conflicts with its domain.",
  );
  assert(
    own(state.leases, binding.resumeLeaseId)?.consumer?.type ===
      "unresolved-conversation",
    "Unresolved conversation retention lease is missing.",
  );
  binding.accountId = input.accountId;
  binding.policyDigest = input.policyDigest;
  binding.runtime = runtime;
  binding.provenance = {
    status: "verified",
    launchReceiptDigest: input.launchReceiptDigest,
    identityReceiptDigest: input.identityReceiptDigest,
  };
  state.leases[binding.resumeLeaseId] = resumeLease(
    binding.resumeLeaseId,
    binding,
    runtime,
    input.launchReceiptDigest,
  );
  domain.unresolvedBindingCount--;
  changeCount(domain.runtimeBindingCounts, runtime.id, 1);
}

export function resolveConversationLaunch(state, input) {
  assert(
    provider(input.provider) &&
      identifier(input.accountId) &&
      digestPattern.test(input.policyDigest),
    "Provider account and policy are required before launch.",
  );
  let binding, domain, runtime;
  if (input.conversationId !== undefined) {
    binding = bindingFor(state, input);
    domain = domainFor(state, binding.domainId);
    runtime = approvedRuntime(state, domain, binding.runtime.id);
    assert(
      same(runtime, binding.runtime),
      "Conversation runtime identity changed.",
    );
  } else {
    const selection = own(state.providerDefaults, input.provider);
    assert(selection, "No approved runtime is selected for new conversations.");
    domain = domainFor(state, selection.domainId);
    runtime = approvedRuntime(state, domain, selection.runtimeId);
    const lease = own(state.leases, `provider-default:${input.provider}`);
    assert(
      lease?.kind === "prepared" &&
        same(lease.components, runtime.components) &&
        lease.consumer?.type === "provider-default" &&
        lease.consumer.provider === input.provider &&
        lease.consumer.domainId === domain.id &&
        lease.consumer.runtimeId === runtime.id,
      "Provider default dependency lease is unavailable or belongs to another consumer.",
    );
  }
  assert(
    domain.provider === input.provider &&
      input.policyDigest === domain.accountPolicyDigest,
    "Launch policy differs from the approved domain account policy.",
  );
  return {
    provider: input.provider,
    conversationId: binding?.conversationId,
    domainId: domain.id,
    roots: copy(domain.roots),
    runtime: copy(runtime),
  };
}

export function admitConversationLaunch(state, input) {
  const route = resolveConversationLaunch(state, input);
  assert(
    identifier(input.executionId) &&
      identifier(input.leaseId) &&
      !own(state.leases, input.leaseId),
    "Execution identity or launch lease is already in use.",
  );
  const binding =
    input.conversationId === undefined ? undefined : bindingFor(state, input);
  assert(
    !binding?.executionLeaseId,
    "Conversation already has a live or pending execution.",
  );
  const domain = domainFor(state, route.domainId);
  const execution = validateExecutionIdentity(input.execution);
  assert(
    execution.owner.kind !== "service",
    "A service query cannot create a conversation binding.",
  );
  assert(
    execution.executionId === input.executionId &&
      Number.isSafeInteger(state.revision) &&
      state.revision >= 0,
    "Launch requires its exact owned execution identity and admission revision.",
  );
  const lease = {
    id: input.leaseId,
    kind: "pending",
    components: [...route.runtime.components],
    consumer: {
      type: "provider-execution",
      provider: input.provider,
      domainId: domain.id,
      conversationId: input.conversationId ?? null,
      runtimeId: route.runtime.id,
      executionId: input.executionId,
      accountId: input.accountId,
      policyDigest: input.policyDigest,
    },
    runtime: copy(route.runtime),
    roots: copy(route.roots),
    execution,
    admissionRevision: state.revision,
  };
  state.leases[input.leaseId] = lease;
  if (binding) binding.executionLeaseId = input.leaseId;
  changeCount(domain.runtimeExecutionCounts, route.runtime.id, 1);
  return {
    ...route,
    leaseId: input.leaseId,
    executionId: input.executionId,
    launchScope: launchScope(lease),
  };
}

export function recordConversationLaunch(state, input) {
  const lease = own(state.leases, input.leaseId);
  assert(
    lease?.kind === "pending" && lease.consumer?.type === "provider-execution",
    "Native launch requires its pending dependency lease.",
  );
  requireLaunchProof(state, lease, input.proof);
  const { conversationId, processReceiptDigest, identityReceiptDigest } =
    input.proof;
  const { consumer, runtime } = lease;
  assert(
    same(runtimeDefinition(state, runtime).components, lease.components),
    "Native launch dependency closure differs from its leased runtime.",
  );
  const key = conversationKey(consumer.provider, conversationId);
  let binding = own(state.bindings, key);
  if (consumer.conversationId !== null) {
    assert(
      consumer.conversationId === conversationId &&
        binding?.executionLeaseId === input.leaseId,
      "Native conversation identity differs from the exact admitted binding.",
    );
  } else {
    assert(
      !binding,
      "A new launch cannot overwrite an existing conversation binding.",
    );
    binding = registerLegacyConversation(state, {
      provider: consumer.provider,
      conversationId,
      domainId: consumer.domainId,
      accountId: consumer.accountId,
      policyDigest: consumer.policyDigest,
      provenance: {
        status: "verified",
        runtime,
        launchReceiptDigest: processReceiptDigest,
        identityReceiptDigest,
      },
    });
    state.bindings[key].executionLeaseId = input.leaseId;
  }
  lease.kind = "live";
  lease.consumer.conversationId = conversationId;
  lease.processReceiptDigest = processReceiptDigest;
  lease.identityReceiptDigest = identityReceiptDigest;
  state.consumedSettlements[input.proof.receiptId] = {
    purpose: "provider-launch",
    scope: copy(input.proof.scope),
  };
}

export function completeConversationExecution(state, input) {
  const lease = own(state.leases, input.leaseId);
  assert(
    lease &&
      ["pending", "live"].includes(lease.kind) &&
      lease.consumer?.type === "provider-execution",
    "Provider execution dependency lease is unavailable.",
  );
  const domain = domainFor(state, lease.consumer.domainId);
  let binding;
  if (lease.consumer.conversationId !== null) {
    binding = own(
      state.bindings,
      conversationKey(lease.consumer.provider, lease.consumer.conversationId),
    );
    assert(
      binding?.executionLeaseId === input.leaseId,
      "Execution completion does not own the conversation binding.",
    );
  }
  consumeSettlement(state, input.proof, {
    purpose: "execution",
    resourceId: lease.id,
    revision: lease.admissionRevision,
    execution: lease.execution,
  });
  changeCount(domain.runtimeExecutionCounts, lease.consumer.runtimeId, -1);
  if (binding) binding.executionLeaseId = null;
  delete state.leases[input.leaseId];
}

function requireServiceQuery(query) {
  assert(
    exactKeys(query, ["method", "cwd", "limit"]) &&
      query.method === "thread/list" &&
      query.limit === 10 &&
      typeof query.cwd === "string" &&
      query.cwd.length <= 4096 &&
      !query.cwd.includes("\0") &&
      path.isAbsolute(query.cwd) &&
      path.resolve(query.cwd) === query.cwd,
    "An exact bounded service query and owner-validated canonical cwd are required.",
  );
}

function requireServiceScope(scope) {
  assert(
    exactKeys(scope, [
      "kind",
      "resourceId",
      "revision",
      "execution",
      "provider",
      "domainId",
      "accountId",
      "sourceId",
      "policyDigest",
      "configurationDigest",
      "query",
      "roots",
      "runtime",
    ]) &&
      scope.kind === "service-query" &&
      identifier(scope.resourceId) &&
      Number.isSafeInteger(scope.revision) &&
      scope.revision >= 0 &&
      scope.provider === "codex" &&
      identifier(scope.domainId) &&
      identifier(scope.accountId) &&
      identifier(scope.sourceId) &&
      typeof scope.policyDigest === "string" &&
      digestPattern.test(scope.policyDigest) &&
      typeof scope.configurationDigest === "string" &&
      digestPattern.test(scope.configurationDigest),
    "A complete exact service query scope is required.",
  );
  requireServiceQuery(scope.query);
  const execution = validateExecutionIdentity(scope.execution);
  const runtime = scope.runtime;
  assert(
    execution.owner.kind === "service" &&
      execution.owner.serviceId === "voice-context" &&
      exactKeys(runtime, [
        "id",
        "provider",
        "manifestDigest",
        "entryComponentIds",
        "components",
      ]) &&
      identifier(runtime.id) &&
      runtime.provider === scope.provider &&
      typeof runtime.manifestDigest === "string" &&
      digestPattern.test(runtime.manifestDigest) &&
      Array.isArray(runtime.entryComponentIds) &&
      runtime.entryComponentIds.length > 0 &&
      runtime.entryComponentIds.length <= 256 &&
      runtime.entryComponentIds.every(identifier) &&
      Array.isArray(runtime.components) &&
      runtime.components.length > 0 &&
      runtime.components.length <= 1024 &&
      runtime.components.every(
        (value) => typeof value === "string" && digestPattern.test(value),
      ) &&
      Array.isArray(scope.roots) &&
      scope.roots.length > 0 &&
      scope.roots.length <= 32 &&
      scope.roots.every(
        (root) =>
          exactKeys(root, ["purpose", "path"]) &&
          identifier(root.purpose) &&
          typeof root.path === "string" &&
          !root.path.includes("\0") &&
          path.isAbsolute(root.path) &&
          path.resolve(root.path) === root.path,
      ),
    "Service query runtime, source roots and genuine service execution are required.",
  );
  assert(
    Buffer.byteLength(canonicalJson(scope)) <= 16384,
    "Service query scope exceeds its metadata budget.",
  );
}

function serviceScope(lease) {
  const { consumer } = lease;
  return {
    kind: "service-query",
    resourceId: lease.id,
    revision: lease.admissionRevision,
    execution: copy(lease.execution),
    provider: consumer.provider,
    domainId: consumer.domainId,
    accountId: consumer.accountId,
    sourceId: consumer.sourceId,
    policyDigest: consumer.policyDigest,
    configurationDigest: consumer.configurationDigest,
    query: copy(consumer.query),
    roots: copy(lease.roots),
    runtime: copy(lease.runtime),
  };
}

function serviceSettlementScope(scope) {
  return {
    purpose: "execution",
    resourceId: scope.resourceId,
    revision: scope.revision,
    execution: copy(scope.execution),
  };
}

function serviceLeaseFor(state, scope) {
  requireServiceScope(scope);
  const lease = own(state.leases, scope.resourceId);
  assert(
    lease &&
      ["pending", "live"].includes(lease.kind) &&
      lease.consumer?.type === "service-query" &&
      same(serviceScope(lease), scope),
    "The exact service query owner, intent and admission revision are required.",
  );
  const stage =
    lease.stage === "quarantined" ? lease.quarantinedFrom : lease.stage;
  assert(
    ["accepted", "dispatched", "live"].includes(stage) &&
      lease.kind === (stage === "live" ? "live" : "pending") &&
      same(
        runtimeDefinition(state, lease.runtime).components,
        lease.components,
      ),
    "Service query execution stage or complete dependency lease is inconsistent.",
  );
  return lease;
}

function serviceTaskReused(scope, input) {
  return (
    scope?.execution?.executionId === input.execution.executionId ||
    scope?.execution?.owner?.taskId === input.execution.owner.taskId ||
    scope?.execution?.owner?.voiceRequestId ===
      input.execution.owner.voiceRequestId ||
    scope?.resourceId === input.leaseId
  );
}

function retainedServiceScope(entry) {
  if (entry?.kind === "service-query-settlement") {
    requireServiceScope(entry.serviceQueryScope);
    assert(
      exactKeys(entry, ["kind", "scope", "serviceQueryScope"]) &&
        same(entry.scope, serviceSettlementScope(entry.serviceQueryScope)),
      "The original consumed service settlement record is inconsistent.",
    );
    return entry.serviceQueryScope;
  }
  if (entry?.purpose === "service-query-launch") {
    requireServiceScope(entry.scope);
    assert(
      exactKeys(entry, ["purpose", "scope"]),
      "The original consumed service launch record is inconsistent.",
    );
    return entry.scope;
  }
}

function requireOpenServiceDomain(state, domainId) {
  assert(
    !Object.values(state.leases).some(
      (lease) =>
        ["service-query", "service-execution"].includes(lease.consumer?.type) &&
        lease.consumer.domainId === domainId &&
        lease.stage === "quarantined",
    ),
    "The service query domain has a quarantined original execution.",
  );
}

/** Resolves installation policy only; it does not grant account authority. */
export function resolveServiceQueryTarget(state, input) {
  const domain = domainFor(state, input.domainId);
  const runtime = approvedRuntime(state, domain, input.runtimeId);
  assert(
    domain.provider === input.provider &&
      input.policyDigest === domain.accountPolicyDigest &&
      input.configurationDigest === domain.configurationDigest,
    "Service query account policy and configuration must match the approved domain.",
  );
  const selection = own(state.providerDefaults, input.provider);
  const selectedLease = own(state.leases, `provider-default:${input.provider}`);
  assert(
    selection?.domainId === domain.id &&
      selection.runtimeId === runtime.id &&
      selectedLease?.kind === "prepared" &&
      same(selectedLease.components, runtime.components) &&
      selectedLease.consumer?.type === "provider-default" &&
      selectedLease.consumer.provider === input.provider &&
      selectedLease.consumer.domainId === domain.id &&
      selectedLease.consumer.runtimeId === runtime.id,
    "Service query must explicitly match the approved selected provider runtime and dependency lease.",
  );
  return { runtime, roots: copy(domain.roots) };
}

/** The caller supplies authorized account/source references; hashes are not grants. */
export function admitServiceQuery(state, input) {
  assert(
    exactKeys(input, [
      "leaseId",
      "execution",
      "provider",
      "domainId",
      "runtimeId",
      "accountId",
      "sourceId",
      "policyDigest",
      "configurationDigest",
      "query",
    ]) &&
      identifier(input.leaseId) &&
      input.provider === "codex" &&
      identifier(input.domainId) &&
      identifier(input.runtimeId) &&
      identifier(input.accountId) &&
      identifier(input.sourceId),
    "Explicit authorized service account, source, domain and selected runtime are required.",
  );
  requireServiceQuery(input.query);
  const execution = validateExecutionIdentity(input.execution);
  assert(
    execution.owner.kind === "service" &&
      execution.owner.serviceId === "voice-context",
    "A genuine private voice-context service owner is required.",
  );
  const { runtime, roots } = resolveServiceQueryTarget(state, input);
  const domain = domainFor(state, input.domainId);
  assert(
    Number.isSafeInteger(state.revision) && state.revision >= 0,
    "An exact service admission revision is required.",
  );
  assert(
    !own(state.leases, input.leaseId),
    "Service query lease is already owned.",
  );
  requireOpenServiceDomain(state, domain.id);
  for (const lease of Object.values(state.leases)) {
    assert(
      lease.execution?.executionId !== execution.executionId,
      "Service query execution is already owned.",
    );
    if (lease.consumer?.type !== "service-query") continue;
    assert(
      !serviceTaskReused(serviceScope(lease), input),
      "Service query task is already owned.",
    );
  }
  for (const entry of Object.values(state.consumedSettlements)) {
    const ordinary = retainedExecutionScope(entry);
    if (ordinary)
      assert(ordinary.execution.executionId !== execution.executionId && ordinary.resourceId !== input.leaseId,
        "Service query allocation was already consumed by ordinary execution; replay is forbidden.");
    const retained = retainedServiceScope(entry);
    if (retained)
      assert(
        !serviceTaskReused(retained, input),
        "Service query task, execution or lease was already settled; replay is forbidden.",
      );
  }
  const counts = copy(domain.runtimeExecutionCounts);
  changeCount(counts, runtime.id, 1);
  const lease = {
    id: input.leaseId,
    kind: "pending",
    stage: "accepted",
    components: [...runtime.components],
    consumer: {
      type: "service-query",
      provider: input.provider,
      domainId: domain.id,
      runtimeId: runtime.id,
      accountId: input.accountId,
      sourceId: input.sourceId,
      policyDigest: input.policyDigest,
      configurationDigest: input.configurationDigest,
      query: copy(input.query),
    },
    runtime: copy(runtime),
    roots,
    execution,
    admissionRevision: state.revision,
  };
  const scope = serviceScope(lease);
  requireServiceScope(scope);
  state.leases[lease.id] = lease;
  domain.runtimeExecutionCounts = counts;
  return { leaseId: lease.id, launchScope: scope };
}

export function recordServiceQueryDispatch(state, { scope }) {
  const lease = serviceLeaseFor(state, scope);
  assert(
    lease.stage === "accepted" &&
      Number.isSafeInteger(state.revision) &&
      state.revision >= scope.revision,
    "Service query dispatch requires its original accepted intent.",
  );
  requireOpenServiceDomain(state, lease.consumer.domainId);
  lease.stage = "dispatched";
  lease.dispatchRevision = state.revision;
}

export async function verifyServiceQueryLaunch(
  authority,
  expected,
  receiptRef,
) {
  assert(
    typeof authority?.readLaunchReceipt === "function",
    "A trusted native service launch receipt authority is required.",
  );
  requireServiceScope(expected);
  assert(
    identifier(receiptRef),
    "A bounded service launch receipt reference is required.",
  );
  const scope = copy(expected);
  const receipt = await authority.readLaunchReceipt(
    receiptRef,
    freeze(copy(scope)),
  );
  assert(
    exactKeys(receipt, [
      "receiptId",
      "outcome",
      "scope",
      "processReceiptDigest",
      "identityReceiptDigest",
    ]) &&
      receipt.receiptId === receiptRef &&
      receipt.outcome === "started" &&
      same(receipt.scope, scope) &&
      typeof receipt.processReceiptDigest === "string" &&
      digestPattern.test(receipt.processReceiptDigest) &&
      typeof receipt.identityReceiptDigest === "string" &&
      digestPattern.test(receipt.identityReceiptDigest),
    "Native service launch authority did not confirm the exact admitted execution, source, query, domain and runtime.",
  );
  const proof = freeze({
    receiptId: receipt.receiptId,
    scope,
    processReceiptDigest: receipt.processReceiptDigest,
    identityReceiptDigest: receipt.identityReceiptDigest,
  });
  verifiedServiceLaunches.add(proof);
  return proof;
}

export function recordServiceQueryLaunch(state, { scope, proof }) {
  const lease = serviceLeaseFor(state, scope);
  const stage =
    lease.stage === "quarantined" ? lease.quarantinedFrom : lease.stage;
  assert(
    stage === "dispatched",
    "Service query launch requires its original dispatch intent.",
  );
  assert(
    verifiedServiceLaunches.has(proof) && same(proof.scope, scope),
    "A verified original service launch proof for this exact admission is required.",
  );
  assert(
    !own(state.consumedSettlements, proof.receiptId),
    "Native service launch receipt has already been consumed.",
  );
  lease.kind = "live";
  if (lease.stage === "quarantined") lease.quarantinedFrom = "live";
  else lease.stage = "live";
  lease.processReceiptDigest = proof.processReceiptDigest;
  lease.identityReceiptDigest = proof.identityReceiptDigest;
  state.consumedSettlements[proof.receiptId] = {
    purpose: "service-query-launch",
    scope: copy(scope),
  };
}

export function quarantineServiceQuery(state, { scope, reason }) {
  const lease = serviceLeaseFor(state, scope);
  assert(
    typeof reason === "string" &&
      reason.trim().length > 0 &&
      reason.length <= 1024,
    "A bounded service quarantine reason is required.",
  );
  if (lease.stage === "quarantined") return;
  lease.quarantinedFrom = lease.stage;
  lease.stage = "quarantined";
  lease.quarantineReason = reason;
}

export function completeServiceQuery(state, { scope, proof }) {
  const lease = serviceLeaseFor(state, scope);
  const stage =
    lease.stage === "quarantined" ? lease.quarantinedFrom : lease.stage;
  const expected = serviceSettlementScope(scope);
  requireVerifiedSettlement(proof, expected);
  assert(
    stage !== "accepted" || proof.outcome === "not-dispatched",
    "An accepted service requires original not-dispatched proof.",
  );
  assert(
    stage !== "live" || proof.outcome !== "not-dispatched",
    "A started service cannot settle as not-dispatched.",
  );
  const domain = domainFor(state, lease.consumer.domainId);
  const counts = copy(domain.runtimeExecutionCounts);
  changeCount(counts, lease.runtime.id, -1);
  consumeSettlement(state, proof, expected);
  state.consumedSettlements[proof.receiptId] = {
    kind: "service-query-settlement",
    scope: expected,
    serviceQueryScope: copy(scope),
  };
  domain.runtimeExecutionCounts = counts;
  delete state.leases[lease.id];
}

export function reconcileServiceQuery(state, { scope, receiptRef }) {
  requireServiceScope(scope);
  assert(
    !own(state.leases, scope.resourceId),
    "Original service query dependency lease is still held.",
  );
  const entry = own(state.consumedSettlements, receiptRef);
  assert(
    identifier(receiptRef) &&
      entry?.kind === "service-query-settlement" &&
      same(entry.scope, serviceSettlementScope(scope)) &&
      same(entry.serviceQueryScope, scope),
    "The exact original consumed service settlement is unavailable; outcome remains unknown.",
  );
  return { status: "released", receiptRef };
}

function requireServiceOperation(operation) {
  assert(
    exactKeys(operation, ["kind", "model", "promptDigest", "schemaDigest"]) &&
      operation.kind === "voice-plan" && identifier(operation.model) &&
      typeof operation.promptDigest === "string" && digestPattern.test(operation.promptDigest) &&
      typeof operation.schemaDigest === "string" && digestPattern.test(operation.schemaDigest),
    "An exact ordinary voice-plan model, prompt and schema meaning are required.",
  );
}

function requireServiceExecutionInput(input) {
  assert(
    exactKeys(input, ["leaseId", "execution", "provider", "domainId", "runtimeId", "accountId", "principalId", "sourceId",
      "sourceRevision", "credentialRevision", "nativePolicyRevision", "policyDigest", "configurationDigest", "operation"]) &&
      [input.leaseId, input.domainId, input.runtimeId, input.accountId, input.principalId, input.sourceId,
        input.sourceRevision, input.credentialRevision, input.nativePolicyRevision].every(identifier) &&
      provider(input.provider) && typeof input.policyDigest === "string" && digestPattern.test(input.policyDigest) &&
      typeof input.configurationDigest === "string" && digestPattern.test(input.configurationDigest),
    "Explicit original ordinary account, source, credential, policy and approved target references are required.",
  );
  const execution = validateExecutionIdentity(input.execution);
  assert(execution.owner.kind === "service" && execution.owner.serviceId === "voice-planner",
    "An original ordinary voice-planner execution and attempt are required.");
  requireServiceOperation(input.operation);
  return execution;
}

/** Resolves only the explicit approved target; neither defaults nor private permission select it. */
export function resolveServiceExecutionTarget(state, input) {
  const domain = domainFor(state, input.domainId);
  const approval = approvalFor(state, domain);
  const runtime = approvedRuntime(state, domain, input.runtimeId);
  assert(domain.provider === input.provider && input.policyDigest === domain.accountPolicyDigest &&
    input.configurationDigest === domain.configurationDigest,
  "Ordinary account policy and configuration must match the explicitly approved domain.");
  const runtimes = approval.runtimes.map((writer) => runtimeDefinition(state, writer));
  assert(runtimes.length > 0 && runtimes.length <= 32,
    "The complete ordinary writer set exceeds its metadata budget.");
  return {
    runtime, roots: copy(domain.roots), domainOwnershipReceiptDigest: domain.ownership.receiptDigest,
    writerSet: { approvalId: approval.id, evidenceDigest: approval.evidenceDigest, runtimes },
  };
}

function executionScope(lease) {
  const { consumer } = lease;
  return {
    kind: "service-execution", resourceId: lease.id, revision: lease.admissionRevision,
    execution: copy(lease.execution), provider: consumer.provider, domainId: consumer.domainId,
    accountId: consumer.accountId, principalId: consumer.principalId, sourceId: consumer.sourceId, sourceRevision: consumer.sourceRevision,
    credentialRevision: consumer.credentialRevision, nativePolicyRevision: consumer.nativePolicyRevision,
    policyDigest: consumer.policyDigest, configurationDigest: consumer.configurationDigest,
    operation: copy(consumer.operation), runtime: copy(lease.runtime), roots: copy(lease.roots),
    domainOwnershipReceiptDigest: lease.domainOwnershipReceiptDigest, writerSet: copy(lease.writerSet),
  };
}

function executionInput(scope) {
  return {
    leaseId: scope.resourceId, execution: scope.execution, provider: scope.provider,
    domainId: scope.domainId, runtimeId: scope.runtime?.id, accountId: scope.accountId, principalId: scope.principalId,
    sourceId: scope.sourceId, sourceRevision: scope.sourceRevision,
    credentialRevision: scope.credentialRevision, nativePolicyRevision: scope.nativePolicyRevision,
    policyDigest: scope.policyDigest, configurationDigest: scope.configurationDigest, operation: scope.operation,
  };
}

function requireServiceExecutionScope(scope) {
  assert(exactKeys(scope, ["kind", "resourceId", "revision", "execution", "provider", "domainId", "accountId", "principalId", "sourceId",
    "sourceRevision", "credentialRevision", "nativePolicyRevision", "policyDigest", "configurationDigest", "operation",
    "runtime", "roots", "domainOwnershipReceiptDigest", "writerSet"]) && scope.kind === "service-execution" &&
    Number.isSafeInteger(scope.revision) && scope.revision >= 0,
  "A complete exact ordinary execution scope is required.");
  requireServiceExecutionInput(executionInput(scope));
  const validRuntime = (runtime) => exactKeys(runtime, ["id", "provider", "manifestDigest", "entryComponentIds", "components"]) &&
    identifier(runtime.id) && runtime.provider === scope.provider && typeof runtime.manifestDigest === "string" &&
    digestPattern.test(runtime.manifestDigest) && Array.isArray(runtime.entryComponentIds) &&
    runtime.entryComponentIds.length > 0 && runtime.entryComponentIds.length <= 256 && runtime.entryComponentIds.every(identifier) &&
    Array.isArray(runtime.components) && runtime.components.length > 0 && runtime.components.length <= 1024 &&
    runtime.components.every((value) => typeof value === "string" && digestPattern.test(value));
  assert(validRuntime(scope.runtime) && exactKeys(scope.writerSet, ["approvalId", "evidenceDigest", "runtimes"]) &&
    identifier(scope.writerSet.approvalId) && typeof scope.writerSet.evidenceDigest === "string" &&
    digestPattern.test(scope.writerSet.evidenceDigest) && Array.isArray(scope.writerSet.runtimes) &&
    scope.writerSet.runtimes.length > 0 && scope.writerSet.runtimes.length <= 32 && scope.writerSet.runtimes.every(validRuntime) &&
    scope.writerSet.runtimes.some((runtime) => same(runtime, scope.runtime)) &&
    typeof scope.domainOwnershipReceiptDigest === "string" && digestPattern.test(scope.domainOwnershipReceiptDigest) &&
    Array.isArray(scope.roots) && scope.roots.length > 0 && scope.roots.length <= 32 && scope.roots.every((root) =>
      exactKeys(root, ["purpose", "path"]) && identifier(root.purpose) && typeof root.path === "string" &&
      root.path.length <= 4096 && !root.path.includes("\0") && path.isAbsolute(root.path) && path.resolve(root.path) === root.path),
  "Ordinary execution requires its complete runtime, writer set, domain ownership and canonical roots.");
  assert(Buffer.byteLength(canonicalJson(scope)) <= 131072, "Ordinary execution scope exceeds its metadata budget.");
}

function executionLeaseFor(state, scope) {
  requireServiceExecutionScope(scope);
  const lease = own(state.leases, scope.resourceId);
  const stage = lease?.stage === "quarantined" ? lease.quarantinedFrom : lease?.stage;
  assert(lease && lease.consumer?.type === "service-execution" && same(executionScope(lease), scope) &&
    ["accepted", "dispatched", "live"].includes(stage) && lease.kind === (stage === "live" ? "live" : "pending") &&
    same(lease.components, unique(scope.writerSet.runtimes.flatMap((runtime) => runtimeDefinition(state, runtime).components))),
  "The original ordinary execution, intent, complete dependency lease and admission revision are required.");
  return lease;
}

export function serviceExecutionDependencies(state, scope) {
  return [...executionLeaseFor(state, scope).components];
}

function ordinaryExecutionReused(scope, input) {
  return scope.resourceId === input.leaseId || scope.execution.executionId === input.execution.executionId ||
    ["taskId", "voiceRequestId", "attemptId"].some((key) => scope.execution.owner[key] === input.execution.owner[key]);
}

function retainedExecutionScope(entry) {
  if (entry?.kind === "service-execution-settlement") {
    requireServiceExecutionScope(entry.serviceExecutionScope);
    assert(exactKeys(entry, ["kind", "scope", "serviceExecutionScope"]) &&
      same(entry.scope, serviceSettlementScope(entry.serviceExecutionScope)), "The original ordinary settlement record is inconsistent.");
    return entry.serviceExecutionScope;
  }
  if (entry?.purpose === "service-execution-launch") {
    assert(exactKeys(entry, ["purpose", "scope"]), "The original ordinary launch record is inconsistent.");
    requireServiceExecutionScope(entry.scope);
    return entry.scope;
  }
}

function requireOpenExecutionDomain(state, domainId) {
  assert(!Object.values(state.leases).some((lease) =>
    ["service-query", "service-execution"].includes(lease.consumer?.type) &&
    lease.consumer.domainId === domainId && lease.stage === "quarantined"),
  "The ordinary execution domain has quarantined original work.");
}

export function admitServiceExecution(state, input) {
  const execution = requireServiceExecutionInput(input);
  const target = resolveServiceExecutionTarget(state, input);
  const domain = domainFor(state, input.domainId);
  assert(Number.isSafeInteger(state.revision) && state.revision >= 0 && !own(state.leases, input.leaseId),
    "An unused ordinary dependency lease and exact admission revision are required.");
  requireOpenExecutionDomain(state, domain.id);
  for (const lease of Object.values(state.leases)) {
    assert(lease.execution?.executionId !== execution.executionId, "The ordinary execution is already owned.");
    if (lease.consumer?.type === "service-execution")
      assert(!ordinaryExecutionReused(executionScope(lease), input), "The ordinary request, task or attempt is already owned.");
  }
  for (const entry of Object.values(state.consumedSettlements)) {
    const retained = retainedExecutionScope(entry);
    assert(entry?.scope?.execution?.executionId !== execution.executionId &&
      entry?.execution?.executionId !== execution.executionId && entry?.scope?.resourceId !== input.leaseId &&
      entry?.resourceId !== input.leaseId && (!retained || !ordinaryExecutionReused(retained, input)),
    "The ordinary request, execution, task, attempt or lease was already consumed; replay is forbidden.");
  }
  const counts = copy(domain.runtimeExecutionCounts);
  changeCount(counts, target.runtime.id, 1);
  const lease = {
    id: input.leaseId, kind: "pending", stage: "accepted",
    components: unique(target.writerSet.runtimes.flatMap((runtime) => runtime.components)),
    consumer: { type: "service-execution", provider: input.provider, domainId: domain.id, runtimeId: target.runtime.id,
      accountId: input.accountId, principalId: input.principalId, sourceId: input.sourceId, sourceRevision: input.sourceRevision,
      credentialRevision: input.credentialRevision, nativePolicyRevision: input.nativePolicyRevision,
      policyDigest: input.policyDigest, configurationDigest: input.configurationDigest, operation: copy(input.operation) },
    ...copy(target), execution, admissionRevision: state.revision,
  };
  const scope = executionScope(lease);
  requireServiceExecutionScope(scope);
  state.leases[lease.id] = lease;
  domain.runtimeExecutionCounts = counts;
  return { leaseId: lease.id, launchScope: scope };
}

export function recordServiceExecutionDispatch(state, { scope }) {
  const lease = executionLeaseFor(state, scope);
  assert(lease.stage === "accepted" && Number.isSafeInteger(state.revision) && state.revision >= scope.revision,
    "Ordinary dispatch requires the original accepted intent.");
  requireOpenExecutionDomain(state, scope.domainId);
  const current = resolveServiceExecutionTarget(state, executionInput(scope));
  assert(same(current, { runtime: scope.runtime, roots: scope.roots, writerSet: scope.writerSet,
    domainOwnershipReceiptDigest: scope.domainOwnershipReceiptDigest }), "The exact ordinary target, domain owner and writer set changed before dispatch.");
  lease.stage = "dispatched";
  lease.dispatchRevision = state.revision;
}

export async function verifyServiceExecutionLaunch(authority, expected, receiptRef) {
  assert(typeof authority?.readLaunchReceipt === "function", "The original ordinary service launch authority is required.");
  requireServiceExecutionScope(expected);
  assert(identifier(receiptRef), "A bounded original ordinary launch reference is required.");
  const scope = copy(expected);
  const receipt = await authority.readLaunchReceipt(receiptRef, freeze(copy(scope)));
  assert(exactKeys(receipt, ["receiptId", "outcome", "scope", "processReceiptDigest", "identityReceiptDigest"]) &&
    receipt.receiptId === receiptRef && receipt.outcome === "started" && same(receipt.scope, scope) &&
    typeof receipt.processReceiptDigest === "string" && digestPattern.test(receipt.processReceiptDigest) &&
    typeof receipt.identityReceiptDigest === "string" && digestPattern.test(receipt.identityReceiptDigest),
  "Original launch authority did not confirm the exact ordinary operation, account, target and full writer set.");
  const proof = freeze({ receiptId: receipt.receiptId, scope, processReceiptDigest: receipt.processReceiptDigest,
    identityReceiptDigest: receipt.identityReceiptDigest });
  verifiedServiceExecutions.add(proof);
  return proof;
}

export function recordServiceExecutionLaunch(state, { scope, proof }) {
  const lease = executionLeaseFor(state, scope);
  const stage = lease.stage === "quarantined" ? lease.quarantinedFrom : lease.stage;
  assert(stage === "dispatched" && verifiedServiceExecutions.has(proof) && same(proof.scope, scope) &&
    !own(state.consumedSettlements, proof.receiptId), "An unused original ordinary launch proof for the exact dispatched intent is required.");
  lease.kind = "live";
  if (lease.stage === "quarantined") lease.quarantinedFrom = "live";
  else lease.stage = "live";
  lease.processReceiptDigest = proof.processReceiptDigest;
  lease.identityReceiptDigest = proof.identityReceiptDigest;
  state.consumedSettlements[proof.receiptId] = { purpose: "service-execution-launch", scope: copy(scope) };
}

export function quarantineServiceExecution(state, { scope, reason }) {
  const lease = executionLeaseFor(state, scope);
  assert(typeof reason === "string" && reason.trim() && reason.length <= 1024, "A bounded original ordinary quarantine reason is required.");
  if (lease.stage === "quarantined") return;
  lease.quarantinedFrom = lease.stage;
  lease.stage = "quarantined";
  lease.quarantineReason = reason;
}

export function completeServiceExecution(state, { scope, proof }) {
  const lease = executionLeaseFor(state, scope);
  const stage = lease.stage === "quarantined" ? lease.quarantinedFrom : lease.stage;
  const expected = serviceSettlementScope(scope);
  requireVerifiedSettlement(proof, expected);
  assert(stage !== "accepted" || proof.outcome === "not-dispatched", "An accepted ordinary intent requires original not-dispatched proof.");
  assert(stage !== "live" || proof.outcome !== "not-dispatched", "A started ordinary execution cannot settle as not-dispatched.");
  const domain = domainFor(state, scope.domainId);
  const counts = copy(domain.runtimeExecutionCounts);
  changeCount(counts, scope.runtime.id, -1);
  consumeSettlement(state, proof, expected);
  state.consumedSettlements[proof.receiptId] = { kind: "service-execution-settlement", scope: expected, serviceExecutionScope: copy(scope) };
  domain.runtimeExecutionCounts = counts;
  delete state.leases[lease.id];
}

export function reconcileServiceExecution(state, { scope, receiptRef }) {
  requireServiceExecutionScope(scope);
  assert(!own(state.leases, scope.resourceId), "The original ordinary dependency lease is still held.");
  const entry = own(state.consumedSettlements, receiptRef);
  assert(identifier(receiptRef) && entry?.kind === "service-execution-settlement" &&
    same(entry.scope, serviceSettlementScope(scope)) && same(entry.serviceExecutionScope, scope),
  "The exact original consumed ordinary settlement is unavailable; outcome remains unknown.");
  return { status: "released", receiptRef };
}

export function prepareDormantRebind(state, input) {
  assert(
    identifier(input.id) && !own(state.pendingRebinds, input.id),
    "Runtime rebind operation already exists.",
  );
  const binding = bindingFor(state, input);
  assert(
    !binding.executionLeaseId,
    "Conversation has a live or pending execution; it cannot be rebound.",
  );
  const domain = domainFor(state, binding.domainId);
  const runtime = approvedRuntime(state, domain, input.runtimeId);
  assert(
    runtime.id !== binding.runtime.id &&
      approvalFor(state, domain).resumePairs.some(
        (pair) => pair.from === binding.runtime.id && pair.to === runtime.id,
      ),
    "This exact same-domain resume transition has no reviewed approval.",
  );
  const replacementLeaseId = `rebind:${input.id}`;
  assert(
    !own(state.leases, replacementLeaseId),
    "Replacement resume lease already exists.",
  );
  const rebind = {
    id: input.id,
    stage: "prepared",
    bindingKey: conversationKey(input.provider, input.conversationId),
    previousRuntime: copy(binding.runtime),
    runtime,
    previousLeaseId: binding.resumeLeaseId,
    replacementLeaseId,
    approvalId: domain.approvalId,
  };
  state.leases[replacementLeaseId] = resumeLease(
    replacementLeaseId,
    binding,
    runtime,
    own(state.coexistenceApprovals, domain.approvalId).evidenceDigest,
  );
  changeCount(domain.runtimeRebindCounts, binding.runtime.id, 1);
  changeCount(domain.runtimeRebindCounts, runtime.id, 1);
  binding.pendingRebindId = input.id;
  state.pendingRebinds[input.id] = rebind;
}

function rebindFor(state, id, stage) {
  const rebind = own(state.pendingRebinds, id);
  assert(
    rebind?.stage === stage,
    "Runtime rebind stage does not match the requested transition.",
  );
  const binding = own(state.bindings, rebind.bindingKey);
  assert(
    binding?.pendingRebindId === id && !binding.executionLeaseId,
    "Runtime rebind lost exclusive conversation ownership.",
  );
  for (const [leaseId, runtime] of [
    [rebind.previousLeaseId, rebind.previousRuntime],
    [rebind.replacementLeaseId, rebind.runtime],
  ]) {
    const lease = own(state.leases, leaseId);
    assert(
      lease?.kind === "resume" &&
        same(lease.components, runtime.components) &&
        lease.consumer?.type === "conversation" &&
        lease.consumer.provider === binding.provider &&
        lease.consumer.domainId === binding.domainId &&
        lease.consumer.conversationId === binding.conversationId &&
        lease.consumer.runtimeId === runtime.id,
      "Runtime rebind must preserve both exact resume dependency targets until finalization.",
    );
  }
  return { rebind, binding };
}

export function commitDormantRebind(state, id) {
  const { rebind, binding } = rebindFor(state, id, "prepared");
  assert(
    same(binding.runtime, rebind.previousRuntime) &&
      binding.resumeLeaseId === rebind.previousLeaseId,
    "Conversation binding changed before its rebind commit.",
  );
  const domain = domainFor(state, binding.domainId);
  assert(
    domain.approvalId === rebind.approvalId &&
      same(approvedRuntime(state, domain, rebind.runtime.id), rebind.runtime),
    "Writer approval changed before rebind commitment.",
  );
  changeCount(domain.runtimeBindingCounts, rebind.previousRuntime.id, -1);
  changeCount(domain.runtimeBindingCounts, rebind.runtime.id, 1);
  binding.runtime = copy(rebind.runtime);
  binding.resumeLeaseId = rebind.replacementLeaseId;
  rebind.stage = "committed";
}

export function finalizeDormantRebind(state, id) {
  const { rebind, binding } = rebindFor(state, id, "committed");
  assert(
    same(binding.runtime, rebind.runtime) &&
      binding.resumeLeaseId === rebind.replacementLeaseId,
    "Committed resume target does not match the rebind receipt.",
  );
  delete state.leases[rebind.previousLeaseId];
  const domain = domainFor(state, binding.domainId);
  changeCount(domain.runtimeRebindCounts, rebind.previousRuntime.id, -1);
  changeCount(domain.runtimeRebindCounts, rebind.runtime.id, -1);
  binding.pendingRebindId = null;
  delete state.pendingRebinds[id];
}

export function cancelDormantRebind(state, id) {
  const { rebind, binding } = rebindFor(state, id, "prepared");
  assert(
    same(binding.runtime, rebind.previousRuntime) &&
      binding.resumeLeaseId === rebind.previousLeaseId,
    "Uncommitted rebind cannot replace the original resume target.",
  );
  delete state.leases[rebind.replacementLeaseId];
  const domain = domainFor(state, binding.domainId);
  changeCount(domain.runtimeRebindCounts, rebind.previousRuntime.id, -1);
  changeCount(domain.runtimeRebindCounts, rebind.runtime.id, -1);
  binding.pendingRebindId = null;
  delete state.pendingRebinds[id];
}

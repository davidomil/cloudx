import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  originalMutatorBinding,
  assertOriginalLockReceipt,
} from "./installation-lock.mjs";
import {
  assertOriginalInstallerGrant,
  assertOriginalInstallerCustody,
} from "./original-installer.mjs";
import { OriginalRoleLaunches } from "./role-launches.mjs";
import { OriginalInstallationHost } from "./installation-host.mjs";
import { ManagedInstallationHost } from "./managed-installation-host.mjs";
import { assertManagedInstallerGrant, assertManagedInstallerCustody } from "./managed-host-installer.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { ManagedStartupSeed } from "./managed-startup-seed.mjs";
import { SystemdManagedHostPlacement } from "./systemd-managed-host-placement.mjs";
import { assertOriginalArtifactStore, ManagedReleaseSelection, managedBootstrapComponents } from "./managed-host-runtime.mjs";
import {
  assert,
  canonicalJson,
  digestPattern,
  resolveComponentClosure,
  validateManifest,
} from "./manifest.mjs";
import {
  ReleaseJournal,
  dependencyRoots,
  findPreparedManifest,
  findOperationByDigest,
  unfinishedOperation,
} from "./journal.mjs";
import {
  runCandidateChecks,
  candidateWasNotDispatched,
} from "./validation.mjs";
import {
  verifySettlement,
  consumeSettlement,
  validateExecutionIdentity,
} from "./completion-proof.mjs";
import { preparationScope } from "./candidate-supervisor.mjs";
import { assertSelectedRuntimeCompatibility } from "./runtime-compatibility.mjs";
import { isProcessIdentity, processIdentity } from "./process-identity.mjs";
import { readApplicationDependencyCommand } from "./application-dependencies.mjs";
import { credentialMutationKinds } from "./credential-mutations.mjs";



import { OriginalCredentialProgram, readCredentialEvidence } from "./original-credential-program.mjs";
import { OriginalCredentialExecution } from "./original-credential-execution.mjs";
import { credentialFileEffect } from "./credential-file-effect.mjs";
import { OriginalPlannerEnrollments } from "./original-planner-enrollments.mjs";
import { OriginalMutationAllocations } from "./original-mutation-allocations.mjs";
import { mutationMetadataBytes, MutationCapacityError } from "./mutation-allocation-ledger.mjs";
import {
  admitServiceQuery,
  resolveServiceQueryTarget,
  recordServiceQueryDispatch,
  verifyServiceQueryLaunch,
  recordServiceQueryLaunch,
  quarantineServiceQuery,
  completeServiceQuery,
  reconcileServiceQuery,
  admitServiceExecution,
  resolveServiceExecutionTarget,
  recordServiceExecutionDispatch,
  verifyServiceExecutionLaunch,
  recordServiceExecutionLaunch,
  quarantineServiceExecution,
  completeServiceExecution,
  reconcileServiceExecution,
  serviceExecutionDependencies,
} from "./provider-state.mjs";

const validId = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value) &&
  !["__proto__", "constructor", "prototype"].includes(value);
const generation = (state) => state.active?.generation ?? 0;
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const exactKeys = (value, keys) =>
  value !== null &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).sort().join() === [...keys].sort().join();
const authorityId = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 512 &&
  !value.includes("\0");
const accountAuthorityKey = (accountId) => `account-authority:${accountId}`;
function freeze(value) {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}
function accountAuthorityIdentity(runtime) {
  const identity = runtime?.identity();
  assert(
    validId(identity?.instanceId) && authorityId(identity?.generation),
    "An original lifecycle instance and generation are required for account authority.",
  );
  return { instanceId: identity.instanceId, generation: identity.generation };
}
function requireAccountBinding(account) {
  assert(
    exactKeys(account, [
      "purpose",
      "accountId",
      "permissionRevision",
      "principalId",
      "credentialRevision",
      "sourceId",
      "sourceRevision",
      "nativePolicyRevision",
      "meaning",
    ]) &&
      account.purpose === "conversation-context" &&
      validId(account.accountId) &&
      Number.isSafeInteger(account.permissionRevision) &&
      account.permissionRevision > 0 &&
      [
        account.principalId,
        account.credentialRevision,
        account.sourceId,
        account.sourceRevision,
        account.nativePolicyRevision,
      ].every(authorityId) &&
      exactKeys(account.meaning, ["principalId", "sourceId", "dataAccess"]) &&
      account.meaning.principalId === account.principalId &&
      account.meaning.sourceId === account.sourceId &&
      account.meaning.dataAccess === "codex-recent-conversations",
    "The exact original account-purpose permission and credential/source/native-policy revisions are required.",
  );
}
function requireAuthorityBinding(binding, expected) {
  assert(
    exactKeys(binding, [
      "account",
      "successor",
      "permissionCheckpointId",
      "predecessor",
      "target",
    ]) &&
      same(binding.account, expected.account) &&
      same(binding.successor, expected.successor) &&
      authorityId(binding.permissionCheckpointId) &&
      (binding.predecessor === null ||
        (exactKeys(binding.predecessor, [
          "activationId",
          "instanceId",
          "generation",
        ]) &&
          Object.values(binding.predecessor).every(authorityId))) &&
      exactKeys(binding.target, [
        "approvalReceiptRef",
        "domainId",
        "runtime",
        "policyDigest",
        "configurationDigest",
      ]) &&
      authorityId(binding.target.approvalReceiptRef) &&
      validId(binding.target.domainId) &&
      digestPattern.test(binding.target.policyDigest) &&
      digestPattern.test(binding.target.configurationDigest) &&
      Buffer.byteLength(canonicalJson(binding)) <= 16384,
    "The original checkpoint must confirm exact account, lifecycle, permission checkpoint and target authority.",
  );
}
const runtimeRoles = ["web", "lifecycle", "broker", "host"];
const fencedRoles = ["lifecycle", "broker", "host"];
function operationFor(state, id) {
  const operation = state.operations[id];
  assert(operation, "Unknown release operation.");
  return operation;
}
function diagnostic(error) {
  const message = String(error?.message ?? error);
  return `${message.slice(0, 4096)}${error?.diagnostic ? `\n${String(error.diagnostic).slice(-12 * 1024)}` : ""}`;
}
function successfulCandidateReceipt(operation, receipt) {
  return (
    receipt?.passed === true &&
    receipt.operationId === operation.id &&
    receipt.attempt === operation.attempt &&
    receipt.manifestDigest === operation.manifestDigest &&
    Array.isArray(receipt.checks) &&
    receipt.checks.length === operation.manifest.checks.length &&
    receipt.checks.every(
      (check, i) =>
        check.entrypoint === operation.manifest.checks[i].entrypoint &&
        check.status === "passed",
    )
  );
}
function sameRoleRuntime(state, manifest, role, previous) {
  if (!previous) return false;
  const origin = findOperationByDigest(state, previous.manifestDigest);
  assert(origin, "Selected runtime provenance is unavailable.");
  const oldEntry = origin.manifest.entrypoints[role];
  const entry = manifest.entrypoints[role];
  const component = manifest.components.find(
    (item) => item.id === entry.componentId,
  );
  return (
    component.digest === previous.componentDigest &&
    canonicalJson(oldEntry) === canonicalJson(entry) &&
    canonicalJson(
      resolveComponentClosure(origin.manifest, [oldEntry.componentId]),
    ) === canonicalJson(resolveComponentClosure(manifest, [entry.componentId]))
  );
}
function bootstrapFor(state, reference) {
  const transfer = state.handoffs["original-bootstrap"];
  assert(
    transfer?.kind === "original-bootstrap" &&
      transfer.schema === 1 &&
      ["operationId", "attempt", "transferId"].every(
        (key) => transfer[key] === reference?.[key],
      ) &&
      state.operations[reference.operationId]?.attempt === reference.attempt,
    "Original bootstrap operation, attempt or transfer is stale, foreign or unknown.",
  );
  return transfer;
}
function bootstrapSelection(state, operation) {
  if (state.active)
    for (const contract of ["lifecycle", "broker", "state"])
      assert(
        state.active.contracts[contract] ===
          operation.manifest.contracts[contract],
        `Unsupported ${contract} contract transition before bootstrap selection.`,
      );
  const components = new Set(
    operation.manifest.components.map((component) => component.digest),
  );
  const runtimes = {};
  for (const role of runtimeRoles) {
    const entry = operation.manifest.entrypoints?.[role];
    assert(entry, "Initial ownership requires every closed installation role.");
    const component = operation.manifest.components.find(
      (item) => item.id === entry.componentId,
    );
    const previous = state.active?.runtimes?.[role];
    if (role !== "host" && sameRoleRuntime(state, operation.manifest, role, previous)) {
      runtimes[role] = structuredClone(previous);
      const origin = findOperationByDigest(state, previous.manifestDigest);
      for (const digest of resolveComponentClosure(origin.manifest, [
        origin.manifest.entrypoints[role].componentId,
      ]))
        components.add(digest);
    } else
      runtimes[role] = {
        generation: operation.expectedGeneration + 1,
        manifestDigest: operation.manifestDigest,
        componentDigest: component.digest,
      };
  }
  return {
    generation: operation.expectedGeneration + 1,
    manifestDigest: operation.manifestDigest,
    components: [...components],
    runtimes,
    contracts: structuredClone(operation.manifest.contracts),
    operationId: operation.id,
  };
}
export class InstallationOwner {
  #bootstrapCustody;
  #installerGrant;
  #managedPreparation;
  #roleLaunches;
  #credentialMutations = new Map();
  #plannerEnrollments;
  #mutationAllocations;
  #installationHost;
  #accountAuthorities = new Map();
  #bootstrapConfigurationFile;
  #accountMutations = new WeakSet();
  #mutatedAuthorities = new WeakSet();
  constructor({
    journal,
    store,
    bootstrapConfigurationFile,
    validateCandidate = runCandidateChecks,
    observeCandidate,
    settlementAuthority,
    preparationAuthority,
    serviceRuntime,
    serviceLaunchAuthority,
    accountAuthorityCheckpointSource,
    approvedTargetSource,
    serviceAccountAuthority,
    serviceExecutionAuthority,
    ordinaryServiceLaunchAuthority,
  }) {
    this.journal = journal;
    this.store = store;
    this.#bootstrapConfigurationFile = bootstrapConfigurationFile;
    this.validateCandidate = validateCandidate;
    this.observeCandidate = observeCandidate;
    this.settlementAuthority = settlementAuthority;
    this.preparationAuthority = preparationAuthority;
    this.serviceRuntime = serviceRuntime;
    this.serviceLaunchAuthority = serviceLaunchAuthority;
    this.accountAuthorityCheckpointSource = accountAuthorityCheckpointSource;
    this.approvedTargetSource = approvedTargetSource;
    this.serviceAccountAuthority = serviceAccountAuthority;
    this.serviceExecutionAuthority = serviceExecutionAuthority;
    this.ordinaryServiceLaunchAuthority = ordinaryServiceLaunchAuthority;
  }
  bindBootstrapCustody(custody) {
    assert(
      !this.#bootstrapCustody,
      "Bind original bootstrap custody exactly once.",
    );
    const original = originalMutatorBinding(custody);
    assert(
      original.root === this.journal.root,
      "Original bootstrap custody names another installation.",
    );
    original.assertHeld();
    this.#bootstrapCustody = custody;
  }
  bindRoleLaunches(launches) {
    assert(
      !this.#roleLaunches && launches instanceof OriginalRoleLaunches,
      "Use the original installation role launcher exactly once.",
    );
    this.#roleLaunches = launches;
    launches.bindCredentialMutationOwner(this);
    this.#mutationAllocations = new OriginalMutationAllocations(this);
    this.#plannerEnrollments = new OriginalPlannerEnrollments(this, this.#mutationAllocations);
  }

  assertMutationAllocatorConstruction() {
    assert(this.#roleLaunches && !this.#mutationAllocations, "Construct the original mutation allocator exactly once after binding its role dispatcher.");
  }

  assertMutationAllocator(registry) {
    assert(registry === this.#mutationAllocations && registry instanceof OriginalMutationAllocations, "Use the one original installation mutation allocator.");
  }

  mutationAllocationContext(registry, state, allocation) {
    this.assertMutationAllocator(registry);
    return this.#roleLaunches.accountCredentialContext(state, allocation, this);
  }

  async assertMutationContinuation(registry, state, allocation, proof) {
    this.mutationAllocationContext(registry, state, allocation);
    assert(!state.leases[`account-credential:${proof.writer.mutation.mutationId}`] &&
      !state.handoffs[accountAuthorityKey(proof.writer.mutation.accountId)]?.credentialWriter,
    "Original credential writer roots remain outstanding before retirement.");
    if (proof.writer.mutation.purpose === "create-api-key") await this.#plannerEnrollments.assertContinuation(state, allocation, proof);
    else assert(proof.sourceAllocation === undefined, "Deletion cannot retire another source allocation.");
  }

  plannerContext(registry, state, allocation) {
    assert(registry === this.#plannerEnrollments && registry instanceof OriginalPlannerEnrollments && this.#roleLaunches,
      "The exact original installation planner registry is required.");
    return this.#roleLaunches.accountCredentialContext(state, allocation, this);
  }

  async dispatchPlannerCommand(allocation, command, launches) {
    assert(launches === this.#roleLaunches && this.#plannerEnrollments, "Only the original role dispatcher can enroll planner work.");
    return this.#plannerEnrollments.dispatch(allocation, command);
  }

  async dispatchAccountCredentialMutation(allocation, value, launches) {
    assert(launches === this.#roleLaunches && launches instanceof OriginalRoleLaunches,
      "Only the original role dispatcher can settle account credentials.");
    const command = readApplicationDependencyCommand(value);
    assert(credentialMutationKinds.includes(command.kind), "An original credential mutation command is required.");
    const { mutation, before } = command;
    const key = accountAuthorityKey(mutation.accountId);
    const leaseId = `account-credential:${mutation.mutationId}`;
    const state = await this.journal.read();
    const context = launches.accountCredentialContext(state, allocation, this);
    assert(mutation.lifecycleInstanceId === context.instanceId, "The original lifecycle instance must own the credential mutation.");
    this.#mutationAllocations.read(state, allocation);
    const writer = {
      kind: "owned-credential-mutation", mutation, before,
      allocationDigest: allocation.allocationDigest,
      role: { operationId: allocation.operationId, role: allocation.role, allocationId: allocation.allocationId },
      execution: context.execution,
    };
    assert(!Object.entries(state.leases).some(([id, lease]) => lease.consumer?.accountId === mutation.accountId &&
      !(command.kind === "retire-credential-mutation" && mutation.purpose === "create-api-key" &&
        id === `planner-source:${mutation.mutationId}` && lease.kind === "planner-source")),
      "Original account service writers must settle before credential mutation.");
    if (command.kind === "reserve-credential-mutation") {
      const prior = state.handoffs[key];
      assert(!prior?.credentialWriter && !prior?.mutation && !state.leases[leaseId] && !state.consumedSettlements[mutation.mutationId],
        "The original account credential writer or mutation remains unresolved; adoption and replay are refused.");
      const origin = mutation.purpose === "create-api-key" ? findOperationByDigest(state, allocation.manifestDigest) : null;
      const program = origin ? await OriginalCredentialProgram.fromSelection(this.store, origin.manifest, allocation.manifestDigest, "claude") : null;
      const components = [...new Set([...allocation.components, ...(program?.describe().components ?? [])])].sort();
      assert(components.length <= 256, "Credential mutation dependency closure exceeds its budget.");
      let reservation;
      try { reservation = await this.journal.withTransaction(current => {
        launches.accountCredentialContext(current, allocation, this);
        assert((prior === undefined ? current.handoffs[key] === undefined : same(current.handoffs[key], prior)) && !current.leases[leaseId] && !current.consumedSettlements[mutation.mutationId],
          "Original credential admission changed while verifying its program closure.");
        const [reservation, sourceReservation] = this.#mutationAllocations.reserveAll(current, allocation, [
          { purpose: "credential-mutation", proof: { writer, components } },
          ...(program ? [{ purpose: "planner-source", proof: { writer, program: program.describe() } }] : []),
        ]);
        current.handoffs[key] = { ...(prior ?? { kind: "conversation-context-authority" }), status: "blocked", credentialWriter: writer };
        current.leases[leaseId] = { kind: "account-credential-reservation", components, consumer: writer, executions: [] };
        if (program) this.#plannerEnrollments.reserveSource(current, allocation, writer, program, sourceReservation);
        return reservation;
      }); } catch (error) {
        if (!(error instanceof MutationCapacityError) || Object.getPrototypeOf(error) !== MutationCapacityError.prototype) throw error;
        return { mutationId: mutation.mutationId, stage: "capacity-refused", reason: error.reason };
      }
      this.#credentialMutations.set(mutation.mutationId, { writer, program, components, executions: [], allocation: reservation,
        role: allocation, stage: "reserved", createdAuthority: prior === undefined });
      const reference = this.#accountAuthorities.get(mutation.accountId);
      if (reference) this.#mutatedAuthorities.add(reference);
      return { mutationId: mutation.mutationId, stage: "reserved", allocation: reservation.describe() };
    }
    const original = this.#credentialMutations.get(mutation.mutationId);
    assert(original?.role === allocation && same(original.writer, writer) && same(original.allocation.describe(), command.allocation),
      "Only the exact privately outstanding original credential allocation may proceed; replay is refused.");
    this.#mutationAllocations.record(state, allocation, original.allocation);
    if (command.kind === "retire-credential-mutation") {
      assert(original.stage === "effect-settled", "Original credential effects have not settled before client retirement.");
      await this.#mutationAllocations.retire(allocation, original.allocation, command.documentDigest);
      this.#credentialMutations.delete(mutation.mutationId);
      return { mutationId: mutation.mutationId, stage: "retired" };
    }
    if (command.kind === "begin-credential-mutation") {
      const evidence = await readCredentialEvidence(path.join(context.dataDir, "agent-accounts.json"), 1024 * 1024);
      const document = JSON.parse(evidence.bytes.toString("utf8"));
      const localWriter = document.credentialWriters?.find(entry => entry.id === mutation.mutationId);
      assert(original.stage === "reserved" && same(localWriter?.allocation, command.allocation) && localWriter.accountId === mutation.accountId &&
        localWriter.storeId === mutation.storeId && localWriter.lifecycleInstanceId === mutation.lifecycleInstanceId && localWriter.status === "active" &&
        same(document.credentialWriterOwner, { storeId: mutation.storeId, lifecycleInstanceId: mutation.lifecycleInstanceId, lifecycleGeneration: String(allocation.generation) }),
      "Original pre-effect credential reservation and durable local writer are required.");
      await original.program?.assertCurrent();
      await this.journal.withTransaction(current => {
        launches.accountCredentialContext(current, allocation, this);
        assert(same(current.handoffs[key]?.credentialWriter, writer) && current.leases[leaseId]?.kind === "account-credential-reservation" &&
          same(current.leases[leaseId].consumer, writer), "The original credential reservation changed before begin.");
        this.#mutationAllocations.update(current, allocation, original.allocation, "active", { writer, components: original.components });
        current.leases[leaseId].kind = "account-credential";
        if (original.program) this.#plannerEnrollments.commitSourceReservation(current, allocation, writer);
      });
      original.stage = "active";
      return { mutationId: mutation.mutationId, stage: "begun", program: original.program?.describe() ?? null };
    }
    const assertOriginal = current => {
      launches.accountCredentialContext(current, allocation, this);
      this.#mutationAllocations.record(current, allocation, original.allocation);
      assert(original.stage === "active" && same(current.handoffs[key]?.credentialWriter, writer) &&
        current.leases[leaseId]?.kind === "account-credential" && same(current.leases[leaseId].consumer, writer) &&
        same(current.leases[leaseId].components, original.components) && !current.consumedSettlements[mutation.mutationId],
      "The exact original credential writer, execution custody and retained roots are required; replay is forbidden.");
    };
    assertOriginal(state);
    await original.program?.assertCurrent();
    if (command.kind === "reserve-credential-execution") {
      const steps = ["policy-version", "authentication-status"];
      assert(original.program && original.executions.length < 128 && command.step === steps[original.executions.length] &&
        original.executions.every(execution => execution.proof), "Credential inspection enrollment is out of order or incomplete.");
      const execution = await OriginalCredentialExecution.reserve(context.dataDir, context.execution);
      const entry = { step: command.step, binding: execution.binding(), execution };
      await this.journal.withTransaction(current => {
        assertOriginal(current);
        assert(current.leases[leaseId].executions.length === original.executions.length, "Original credential execution enrollment changed.");
        current.leases[leaseId].executions.push({ step: entry.step, binding: entry.binding, stage: "reserved" });
        this.#mutationAllocations.update(current, allocation, original.allocation, "active", { writer, components: original.components, executions: current.leases[leaseId].executions });
      });
      original.executions.push(entry);
      return { mutationId: mutation.mutationId, stage: "execution-reserved", execution: entry.binding };
    }
    if (command.kind === "complete-credential-execution") {
      const entry = original.executions.find(entry => entry.binding.executionId === command.executionId);
      assert(entry && !entry.proof, "Only the exact original outstanding credential child can complete.");
      const proof = await entry.execution.observe();
      await this.journal.withTransaction(current => {
        assertOriginal(current);
        const enrolled = current.leases[leaseId].executions.find(enrolled => enrolled.binding.executionId === command.executionId);
        assert(enrolled?.stage === "reserved" && same(enrolled.binding, entry.binding), "The durable credential child allocation changed.");
        Object.assign(enrolled, { stage: "completed", proof });
        this.#mutationAllocations.update(current, allocation, original.allocation, "active", { writer, components: original.components, executions: current.leases[leaseId].executions });
      });
      entry.proof = proof;
      return { mutationId: mutation.mutationId, stage: "execution-completed", executionId: command.executionId };
    }
    const expectedChildren = mutation.purpose === "create-api-key" ? 2 : 0;
    assert(original.executions.length === expectedChildren && original.executions.every(entry => entry.proof?.complete.exitCode === 0 && entry.proof.complete.signal === undefined),
      "Original credential children have not all completed successfully.");
    const documentEvidence = await readCredentialEvidence(path.join(context.dataDir, "agent-accounts.json"), 1024 * 1024);
    let document;
    try { document = JSON.parse(documentEvidence.bytes.toString("utf8")); }
    catch { throw new Error("The original credential account-document checkpoint is invalid."); }
    const documentWriter = document.credentialWriters?.find(entry => entry.id === mutation.mutationId);
    assert(`sha256:${createHash("sha256").update(JSON.stringify(document)).digest("hex")}` === command.checkpoint.documentDigest &&
      same(document.credentialWriterOwner, { storeId: mutation.storeId, lifecycleInstanceId: mutation.lifecycleInstanceId, lifecycleGeneration: String(allocation.generation) }) &&
      documentWriter?.storeId === mutation.storeId && documentWriter.lifecycleInstanceId === mutation.lifecycleInstanceId &&
      documentWriter.lifecycleGeneration === String(allocation.generation) &&
      documentWriter.accountId === mutation.accountId && documentWriter.status === "active" && same(documentWriter.allocation, command.allocation) &&
      (mutation.purpose === "create-api-key" ? documentWriter.pendingAccount?.id === mutation.accountId &&
        documentWriter.pendingAccount.providerId === "claude" && documentWriter.pendingAccount.kind === "api-key" &&
        documentWriter.pendingAccount.loggedIn === true && documentWriter.pendingAccount.authMethod === "api_key" &&
        !document.accounts.some(account => account.id === mutation.accountId) &&
        same(documentWriter.executions, original.executions.map(entry => entry.binding))
        : !document.accounts.some(account => account.id === mutation.accountId)), "Original credential account-document checkpoint is unavailable or changed.");
    if (mutation.purpose === "create-api-key") assert(await credentialFileEffect(path.join(context.dataDir, "agent-accounts", "claude", mutation.accountId)) === command.checkpoint.effectDigest,
      "The original credential file effect checkpoint changed; retain its roots.");
    await this.journal.withTransaction(current => {
      assertOriginal(current);
      const executions = current.leases[leaseId].executions;
      assert(executions.length === expectedChildren && executions.every((entry, index) => entry.stage === "completed" &&
        same(entry.binding, original.executions[index].binding) && same(entry.proof, original.executions[index].proof)),
      "The complete durable credential child set changed before settlement.");
      const proof = { writer, checkpoint: command.checkpoint, executions, components: original.components, createdAuthority: original.createdAuthority,
        ...(original.program ? { pendingAccount: documentWriter.pendingAccount } : {}) };
      const sourceAllocation = original.program ? this.#plannerEnrollments.retainSource(current, allocation, writer, proof) : undefined;
      const marker = { id: mutation.mutationId, allocation: command.allocation, checkpoint: command.checkpoint,
        ...(original.program ? { pendingAccount: documentWriter.pendingAccount } : {}) };
      this.#mutationAllocations.update(current, allocation, original.allocation, "effect-settled", {
        ...proof, ...(sourceAllocation ? { sourceAllocation } : {}),
      }, true, mutationMetadataBytes({ documentWriter, marker }));
      delete current.handoffs[key].credentialWriter;
      delete current.leases[leaseId];
    });
    original.stage = "effect-settled";
    return { mutationId: mutation.mutationId, stage: "settled" };
  }





  bindInstallationHost(host) {
    assert(!this.#installationHost && host instanceof OriginalInstallationHost,
      "Bind the actual received installation host exactly once.");
    host.assertOwner(this.#bootstrapCustody, this.journal);
    this.#installationHost = host;
  }
  bindManagedInstallationHost(host) {
    assert(!this.#installationHost && host instanceof ManagedInstallationHost,
      "Bind the actual received managed installation host exactly once.");
    host.assertOwner(this.#bootstrapCustody, this.journal);
    this.#installationHost = host;
  }
  async initializeBootstrapInstaller(grant) {
    assert(
      !this.#installerGrant,
      "Original installer custody is initialized once.",
    );
    await assertOriginalInstallerGrant(grant, {
      root: this.journal.root,
      domains: grant?.domains,
      custody: this.#bootstrapCustody,
      consume: true,
    });
    return this.#initializeBootstrapInstaller(grant);
  }
  async initializeManagedBootstrapInstaller(grant) {
    assert(!this.#installerGrant, "Original managed installer custody is initialized once.");
    await assertManagedInstallerGrant(grant, { root: this.journal.root, domains: grant?.domains,
      custody: this.#bootstrapCustody, consume: true });
    return this.#initializeBootstrapInstaller(grant);
  }
  async #initializeBootstrapInstaller(grant) {
    const original = originalMutatorBinding(this.#bootstrapCustody);
    const transferId = randomUUID();
    await this.journal.withTransaction((state) => {
      assert(
        !state.active && !state.handoffs["original-bootstrap"],
        "Fresh installer custody cannot adopt an existing selection or bootstrap.",
      );
      state.handoffs["original-bootstrap"] = {
        kind: "original-bootstrap",
        schema: 1,
        stage: "installer-custody",
        installer: {
          allocationId: grant.allocationId,
          domains: [...grant.domains],
        },
        mutator: {
          epoch: 0,
          identity: structuredClone(original.identity),
          transferId,
        },
      };
    });
    this.#installerGrant = grant;
  }
  async reserveFirstBootstrap(input) {
    return this.reserveBootstrapTransfer(await this.#firstBootstrapReservation(input));
  }
  async reserveFirstManagedBootstrap(input, { startup, placement, invocation }) {
    input = structuredClone(input);
    assert(startup && Object.getPrototypeOf(startup) === ManagedStartupConfig.prototype &&
      Object.isFrozen(startup) && Reflect.ownKeys(startup).length === 0 &&
      placement && Object.getPrototypeOf(placement) === SystemdManagedHostPlacement.prototype,
    "Managed first startup requires the original retained descriptor and concrete coordinator placement.");
    await startup.assertCurrent();
    assert(startup.file === this.#bootstrapConfigurationFile && startup.configuration.host.root === this.journal.root &&
      startup.configuration.firstInstall.operationId === input?.operationId,
    "The original managed descriptor belongs to another installation or operation.");
    const observed = await placement.assertCoordinator(invocation);
    await assertManagedInstallerCustody(this.#installerGrant, { root: this.journal.root, custody: this.#bootstrapCustody });
    const reservation = await this.#firstBootstrapReservation(input);
    assert(reservation.selected.manifestDigest === startup.configuration.firstInstall.selection.digest,
      "The original managed descriptor must select the exact approved operation digest.");
    const original = originalMutatorBinding(this.#bootstrapCustody).identity;
    assert(original.pid === observed.self.pid && original.processIdentity === `${observed.self.bootId}:${observed.self.startTime}` &&
      original.pidNamespace === observed.self.pidNamespace,
    "The actual managed coordinator must hold the original installation lock.");
    const state = await this.journal.read();
    reservation.bootstrap.components = managedBootstrapComponents(state.operations[input.operationId].manifest).map(component => component.digest);
    return this.#reserveBootstrapTransfer(reservation, { startup, placement, invocation, observed });
  }
  async #firstBootstrapReservation(input) {
    input = structuredClone(input);
    assert(input && Object.keys(input).sort().join() === "expectedGeneration,operationId" &&
      validId(input.operationId) && input.expectedGeneration === 0,
    "First startup accepts only its original operation ID and expected generation zero.");
    const original = originalMutatorBinding(this.#bootstrapCustody);
    await this.#bootstrapCustody.assertCurrent();
    const state = await this.journal.read();
    const operation = operationFor(state, input.operationId);
    assert(this.#installerGrant && !state.active && operation.stage === "ready" &&
      operation.expectedGeneration === 0 && state.handoffs["original-bootstrap"]?.stage === "installer-custody",
    "First startup requires the live original installer and its ready approved operation.");
    const entries = operation.manifest.entrypoints;
    assert(entries?.bootstrap && entries.node,
      "The first installation requires its approved bootstrap and interpreter.");
    const selected = bootstrapSelection(state, operation);
    await assertSelectedRuntimeCompatibility({ state, runtimes: selected.runtimes, store: this.store });
    return {
      operationId: operation.id,
      attempt: operation.attempt,
      transferId: randomUUID(),
      previous: null,
      selected,
      bootstrap: {
        generation: selected.generation,
        manifestDigest: selected.manifestDigest,
        components: resolveComponentClosure(operation.manifest, [entries.bootstrap.componentId, entries.node.componentId]),
        execution: {
          executionId: randomUUID(),
          bootId: original.identity.processIdentity.split(":")[0],
          pidNamespace: original.identity.pidNamespace,
          owner: {
            kind: "installation",
            hostInstanceId: original.identity.hostInstanceId,
            operationId: operation.id,
            attemptId: operation.attempt,
          },
        },
      },
      installerGrant: this.#installerGrant,
      deadlineMs: 60000,
    };
  }
  async reserveBootstrapTransfer(input) {
    return this.#reserveBootstrapTransfer(input);
  }
  async #reserveBootstrapTransfer(input, managed) {
    const configurationFile = this.#bootstrapConfigurationFile;
    assert(
      typeof configurationFile === "string" && path.isAbsolute(configurationFile) &&
        path.normalize(configurationFile) === configurationFile,
      "Original bootstrap requires the explicit private host configuration file.",
    );
    const { installerGrant, ...serialized } = input;
    const {
      operationId,
      attempt,
      transferId,
      previous,
      selected,
      bootstrap,
      deadlineMs,
    } = structuredClone(serialized);
    const custody = this.#bootstrapCustody;
    const original = originalMutatorBinding(custody);
    await custody.assertCurrent();
    assert(
      validId(operationId) &&
        validId(attempt) &&
        validId(transferId) &&
        Number.isSafeInteger(deadlineMs) &&
        deadlineMs > 0 &&
        deadlineMs <= 60000,
      "Bootstrap transfer requires an exact one-use operation, attempt and bounded deadline.",
    );
    if (previous === null) {
      assert(
        installerGrant === this.#installerGrant,
        "An original initialized installer grant is required.",
      );
      if (managed) await assertManagedInstallerCustody(installerGrant, { root: this.journal.root, custody });
      else await assertOriginalInstallerCustody(installerGrant, { root: this.journal.root, custody });
    }
    const before = await this.journal.read();
    const pending = operationFor(before, operationId);
    const entries = pending.manifest.entrypoints;
    assert(
      entries?.bootstrap && entries.node,
      "The fixed bootstrap and Node interpreter must be in the approved manifest.",
    );
    const closure = managed ? managedBootstrapComponents(pending.manifest).map(component => component.digest)
      : resolveComponentClosure(pending.manifest, [entries.bootstrap.componentId, entries.node.componentId]);
    for (const component of pending.manifest.components.filter((item) =>
      closure.includes(item.digest),
    )) {
      const verified = await this.store.verify(
        this.store.componentPath(component.digest),
        component,
      );
      if (managed) assert(verified === true, "The original managed bootstrap artifact changed.");
    }
    const file = (entry) => {
      const component = pending.manifest.components.find(
        (item) => item.id === entry.componentId,
      );
      assert(
        component?.files.some(
          (item) => item.path === entry.path && item.mode === 0o555,
        ),
        "The fixed bootstrap and interpreter must be approved executable files.",
      );
      return path.join(this.store.componentPath(component.digest), entry.path);
    };
    const fixed = {
      topology: managed ? "managed-service-child" : "original-host-child",
      command: file(entries.node),
      entry: file(entries.bootstrap),
      configurationFile,
      args: [file(entries.bootstrap), configurationFile],
      componentDirectories: closure.map((digest) =>
        this.store.componentPath(digest),
      ),
      ...(managed ? { bootTargetDigest: managed.startup.bootTargetDigest, service: {
        unit: managed.observed.unit.id, invocationId: managed.observed.unit.invocationId,
        controlGroup: managed.observed.unit.controlGroup,
      } } : {}),
    };
    const assertManagedCoordinator = async () => {
      if (!managed) return;
      await managed.startup.assertCurrent();
      assert(same(await managed.placement.assertCoordinator(managed.invocation), managed.observed),
        "The original managed coordinator changed during bootstrap reservation.");
      await assertManagedInstallerCustody(installerGrant, { root: this.journal.root, custody });
    };
    await assertManagedCoordinator();
    await custody.assertCurrent();
    return this.journal.withTransaction(async (state) => {
      const operation = operationFor(state, operationId);
      const old = state.handoffs["original-bootstrap"];
      assert(
        old && ["installer-custody", "complete"].includes(old.stage),
        "Original installer or completed ownership custody is required before transfer.",
      );
      assert(
        same(operation, pending) &&
          same(old, before.handoffs["original-bootstrap"]),
        "Original bootstrap operation changed during immutable closure verification.",
      );
      if (previous === null)
        assert(
          old.stage === "installer-custody" &&
            old.installer.allocationId === installerGrant.allocationId,
          "Fresh installation cannot be inferred from an empty journal.",
        );
      assert(
        operation.stage === "ready" &&
          operation.attempt === attempt &&
          same(state.active, previous) &&
          operation.expectedGeneration === generation(state),
        "Original operation, attempt or previous selection changed before bootstrap reservation.",
      );
      validateManifest(operation.manifest, {
        approvedDigest: operation.manifestDigest,
      });
      const expected = bootstrapSelection(state, operation);
      assert(
        same(selected, expected),
        "Bootstrap must reserve the complete original selected generation.",
      );
      await assertSelectedRuntimeCompatibility({ state, runtimes: expected.runtimes, store: this.store });
      const entries = operation.manifest.entrypoints;
      assert(
        entries?.bootstrap && entries.node,
        "The fixed bootstrap and Node interpreter must be in the approved manifest.",
      );
      assert(
        !entries.bootstrap.args?.length && !entries.node.args?.length,
        "The fixed bootstrap and interpreter do not accept manifest command overrides.",
      );
      const closure = managed ? managedBootstrapComponents(operation.manifest).map(component => component.digest)
        : resolveComponentClosure(operation.manifest, [entries.bootstrap.componentId, entries.node.componentId]);
      assert(
        bootstrap?.generation === selected.generation &&
          bootstrap.manifestDigest === selected.manifestDigest &&
          same([...bootstrap.components].sort(), [...closure].sort()),
        "Bootstrap dependencies must be the complete fixed manifest closure.",
      );
      validateExecutionIdentity(bootstrap.execution);
      assert(
        bootstrap.execution.owner.kind === "installation" &&
          bootstrap.execution.owner.hostInstanceId ===
            original.identity.hostInstanceId &&
          bootstrap.execution.owner.operationId === operationId &&
          bootstrap.execution.owner.attemptId === attempt &&
          bootstrap.execution.bootId ===
            original.identity.processIdentity.split(":")[0] &&
          bootstrap.execution.pidNamespace === original.identity.pidNamespace,
        "Bootstrap reservation must belong to the original installation execution.",
      );
      const reference = { operationId, attempt, transferId };
      await assertManagedCoordinator();
      state.handoffs["original-bootstrap"] = {
        kind: "original-bootstrap",
        schema: 1,
        ...reference,
        stage: "reserved",
        previous: structuredClone(previous),
        selected: structuredClone(selected),
        bootstrap: { ...structuredClone(bootstrap), ...fixed },
        deadlineMs,
        ownerHostInstanceId: original.identity.hostInstanceId,
        mutator: old?.mutator ?? {
          epoch: 0,
          identity: structuredClone(original.identity),
          transferId,
        },
        roleCustody: {},
        ownership: null,
      };
      const leaseId = `bootstrap:${transferId}`;
      assert(
        !state.leases[leaseId],
        "Original bootstrap dependency reservation cannot be replayed.",
      );
      state.leases[leaseId] = {
        id: leaseId,
        kind: "pending",
        components: [
          ...new Set([
            ...(previous?.components ?? []),
            ...selected.components,
            ...closure,
          ]),
        ],
        consumer: { type: "bootstrap-transfer", ...reference },
        execution: structuredClone(bootstrap.execution),
      };
      return reference;
    });
  }
  async delegateBootstrapMutator(
    reference,
    { expectedMutator, nextMutator, lockReceipt },
  ) {
    reference = structuredClone(reference);
    expectedMutator = structuredClone(expectedMutator);
    nextMutator = structuredClone(nextMutator);
    await assertOriginalLockReceipt(lockReceipt, {
      custody: this.#bootstrapCustody,
      transfer: reference,
      target: nextMutator.identity,
    });
    return this.journal.delegateOriginalMutator(nextMutator, (state) => {
      const transfer = bootstrapFor(state, reference);
      assert(
        transfer.stage === "reserved" &&
          same(transfer.mutator, expectedMutator) &&
          nextMutator.epoch === expectedMutator.epoch + 1 &&
          nextMutator.transferId === transfer.transferId,
        "Original sole-mutator delegation is stale or replayed.",
      );
      transfer.mutator = structuredClone(nextMutator);
      transfer.stage = "helper-custody";
      return structuredClone(transfer);
    });
  }
  async commitBootstrapSelection(reference, { helperIdentity }) {
    reference = structuredClone(reference);
    helperIdentity = structuredClone(helperIdentity);
    await this.#bootstrapCustody.assertCurrent();
    return this.journal.withTransaction(async (state) => {
      const transfer = bootstrapFor(state, reference);
      const operation = operationFor(state, reference.operationId);
      assert(
        transfer.stage === "helper-custody" &&
          same(transfer.mutator.identity, helperIdentity) &&
          same(
            originalMutatorBinding(this.#bootstrapCustody).identity,
            helperIdentity,
          ) &&
          same(state.active, transfer.previous) &&
          operation.stage === "ready" &&
          same(bootstrapSelection(state, operation), transfer.selected),
        "Original helper custody or reserved selection changed before selection commit.",
      );
      await assertSelectedRuntimeCompatibility({ state, runtimes: transfer.selected.runtimes, store: this.store });
      for (const role of fencedRoles) {
        const previous = transfer.previous?.runtimes?.[role];
        if (!previous || same(previous, transfer.selected.runtimes[role]))
          continue;
        const handoff = transfer.writerHandoffs?.[role];
        const receipt = state.handoffs[handoff];
        assert(
          receipt?.operationId === operation.id &&
            receipt.role === role &&
            same(receipt.from, previous) &&
            receipt.consumedBy === null &&
            receipt.toComponentDigest ===
              transfer.selected.runtimes[role]?.componentDigest,
          "Replacing an original writer requires its settled one-use handoff before selection.",
        );
        receipt.consumedBy = operation.id;
      }
      operation.previous = structuredClone(transfer.previous);
      if (transfer.previous)
        state.leases[`previous:${operation.id}`] = {
          id: `previous:${operation.id}`,
          kind: "previous",
          components: [...transfer.previous.components],
          consumer: { operationId: operation.id },
        };
      operation.stage = "committed";
      operation.committedGeneration = transfer.selected.generation;
      state.active = structuredClone(transfer.selected);
      transfer.stage = "selection-committed";
      return structuredClone(state.active);
    });
  }
  async commitBootstrapOwnership(reference, { helperIdentity }) {
    assert(!(this.#installationHost instanceof ManagedInstallationHost),
      "Managed ownership requires its explicit preparation continuation.");
    return this.#commitBootstrapOwnership(reference, { helperIdentity });
  }
  async commitManagedBootstrapOwnership(reference, { helperIdentity }) {
    assert(this.#installationHost instanceof ManagedInstallationHost,
      "The actual received managed installation host is required before prepared ownership commit.");
    return this.#commitBootstrapOwnership(reference, { helperIdentity });
  }
  async #commitBootstrapOwnership(reference, { helperIdentity }) {
    reference = structuredClone(reference);
    helperIdentity = structuredClone(helperIdentity);
    assert(
      this.#roleLaunches,
      "The original role custody producers are required before ownership commit.",
    );
    await this.#bootstrapCustody.assertCurrent();
    const before = await this.journal.read();
    const reserved = bootstrapFor(before, reference);
    const managed = this.#installationHost instanceof ManagedInstallationHost;
    assert(
      reserved.stage === "selection-committed" &&
        same(reserved.mutator.identity, helperIdentity) &&
        (!managed || reserved.bootstrap.topology === "managed-service-child"),
      "Original helper must commit selection before constructing selected writers.",
    );
    const roles = {};
    let prepared;
    for (const role of runtimeRoles) {
      if (role === "host") {
        assert(this.#installationHost, "The actual received installation host is required before ownership commit.");
        if (managed) prepared = await this.#installationHost.observePrepared(before.active);
        else roles.host = await this.#installationHost.observe(before.active);
        continue;
      }
      const selected = before.active?.runtimes[role];
      assert(
        selected?.launchRef,
        "Every selected role requires original launch or received custody.",
      );
      const observed = await this.#roleLaunches.observeForOwnership(
        selected.launchRef,
      );
      assert(
        observed.hostInstanceId === this.#roleLaunches.hostInstanceId &&
          observed.generation === selected.generation &&
          observed.manifestDigest === selected.manifestDigest &&
          observed.componentDigest === selected.componentDigest,
        "Original role custody does not match the reserved writer.",
      );
      roles[role] = observed;
    }
    for (const role of runtimeRoles) {
      if (role === "host") {
        if (managed) prepared = await this.#installationHost.observePrepared(before.active);
        else {
          const current = await this.#installationHost.observe(before.active);
          assert(same(current, roles.host), "Original installation host changed before ownership commit.");
          roles.host = current;
        }
        continue;
      }
      const current = await this.#roleLaunches.observeForOwnership(
        before.active.runtimes[role].launchRef,
      );
      assert(
        same(current, roles[role]),
        "Original role custody changed before ownership commit.",
      );
      roles[role] = current;
    }
    await this.#bootstrapCustody.assertCurrent();
    return this.journal.withTransaction((state) => {
      const transfer = bootstrapFor(state, reference);
      assert(
        same(transfer, reserved) && same(state.active, before.active),
        "Original selection or transfer changed while observing writer custody.",
      );
      if (managed) this.#installationHost.assertPreparedObservation(state, prepared);
      else this.#installationHost.assertObservation(state, roles.host);
      for (const role of runtimeRoles)
        if (role !== "host")
        this.#roleLaunches.commitCustody(
          state,
          before.active.runtimes[role].launchRef,
          roles[role],
        );
      transfer.ownerHostInstanceId = this.#roleLaunches.hostInstanceId;
      transfer.ownership = {
        operationId: reference.operationId,
        attempt: reference.attempt,
        ownerHostInstanceId: transfer.ownerHostInstanceId,
        selected: structuredClone(state.active),
        roles,
      };
      transfer.stage = "ownership-committed";
      return structuredClone(transfer.ownership);
    });
  }
  async completeBootstrapTransfer(
    reference,
    { newHostIdentity },
  ) {
    assert(!(this.#installationHost instanceof ManagedInstallationHost),
      "Managed completion requires its explicit final continuation.");
    return this.#completeBootstrapTransfer(reference, { newHostIdentity });
  }
  async completeManagedBootstrapTransfer(reference, { newHostIdentity }) {
    assert(this.#installationHost instanceof ManagedInstallationHost,
      "The actual received managed installation host is required before final completion.");
    return this.#completeBootstrapTransfer(reference, { newHostIdentity });
  }
  async #completeBootstrapTransfer(reference, { newHostIdentity }) {
    reference = structuredClone(reference);
    newHostIdentity = structuredClone(newHostIdentity);
    const managed = this.#installationHost instanceof ManagedInstallationHost;
    const assertManagedOwner = () => {
      if (managed) this.#installationHost.assertOwner(this.#bootstrapCustody, this.journal);
    };
    assertManagedOwner();
    await this.#bootstrapCustody.assertCurrent();
    assertManagedOwner();
    const before = await this.journal.read();
    assertManagedOwner();
    const transfer = bootstrapFor(before, reference);
    assert(
      transfer.stage === "ownership-committed" && transfer.previous === null &&
        transfer.bootstrap.topology === (managed ? "managed-service-child" : "original-host-child") &&
        same(transfer.mutator.identity, newHostIdentity) &&
        same(
          originalMutatorBinding(this.#bootstrapCustody).identity,
          newHostIdentity,
        ) &&
        transfer.ownership,
      "The original one-hop installer host and durable sole-mutator delegation are required.",
    );
    assert(
      before.operations[reference.operationId]?.stage === "active" &&
        transfer.ownership.ownerHostInstanceId ===
          newHostIdentity.hostInstanceId,
      "Observe the original host, ingress and attachments before completing first startup.",
    );
    assert(this.#installationHost, "The live original installation host is required.");
    const observed = await this.#installationHost.observe(before.active);
    assertManagedOwner();
    const checkpointProof = managed ? await this.#installationHost.observeCheckpoint(observed, this.#roleLaunches) : undefined;
    assertManagedOwner();
    await this.#bootstrapCustody.assertCurrent();
    assertManagedOwner();
    return this.journal.withTransaction((state) => {
      const current = bootstrapFor(state, reference);
      assert(
        same(current, transfer) && same(state.active, before.active),
        "Original installation host changed before first startup completion.",
      );
      this.#installationHost.assertObservation(state, observed);
      let checkpoint;
      if (managed) {
        this.#installationHost.assertOwner(this.#bootstrapCustody, this.journal);
        assert(!Object.hasOwn(state.handoffs, "managed-host"),
          "First managed completion cannot overwrite an existing checkpoint or unknown evidence.");
        checkpoint = this.#installationHost.assertCheckpoint(state, observed, checkpointProof);
      }
      const leaseId = `installation-host:${newHostIdentity.hostInstanceId}`;
      const pending = state.leases[`bootstrap:${reference.transferId}`];
      assert(pending?.kind === "pending" &&
        pending.consumer?.transferId === reference.transferId && !state.leases[leaseId],
      "Original first-startup roots must remain held until the live host lease is committed.");
      const components = [...new Set([...transfer.bootstrap.components, ...observed.components])];
      assert(components.every((component) => pending.components.includes(component)),
        "The actual live host closure must already be reserved by first startup.");
      state.leases[leaseId] = {
        id: leaseId,
        kind: "installation-host",
        components,
        consumer: { type: "installation-host", ...reference, identity: newHostIdentity },
        execution: observed.owner.execution,
      };
      if (managed) {
        current.ownership.roles.host = structuredClone(observed);
        state.handoffs["managed-host"] = checkpoint;
      }
      current.stage = "complete";
      current.hostLeaseId = leaseId;
      delete state.leases[`bootstrap:${reference.transferId}`];
      return structuredClone(current);
    });
  }
  prepare(request) {
    return this.#prepare(request, "prepare");
  }
  prepareUpdate(request) {
    return this.#prepare(request, "update");
  }
  async prepareManagedFirstInstall(input) {
    assert(arguments.length === 1 && input && Object.getPrototypeOf(input) === Object.prototype &&
      Reflect.ownKeys(input).sort().join() === "seed,startup" &&
      Object.values(Object.getOwnPropertyDescriptors(input)).every(descriptor => Object.hasOwn(descriptor, "value")),
    "Managed first preparation accepts only its original startup and seed.");
    const { startup, seed } = input;
    assert(startup && Object.getPrototypeOf(startup) === ManagedStartupConfig.prototype && Object.isFrozen(startup) &&
      Reflect.ownKeys(startup).length === 0 && seed && Object.getPrototypeOf(seed) === ManagedStartupSeed.prototype &&
      Object.isFrozen(seed) && Reflect.ownKeys(seed).length === 0,
    "Managed first preparation requires the original retained descriptor and immutable seed.");
    assert(!this.#managedPreparation && this.#installerGrant && this.#bootstrapCustody,
      "Managed first preparation requires the initialized original installer exactly once; replay is refused.");
    const journal = this.journal, store = this.store, custody = this.#bootstrapCustody, grant = this.#installerGrant;
    const managed = this.#managedPreparation = { journal };
    assert(Object.getPrototypeOf(journal) === ReleaseJournal.prototype &&
      !["read", "withTransaction", "assertOriginalMutator"].some(name => Object.hasOwn(journal, name)),
    "Managed first preparation requires the original concrete private journal.");
    assertOriginalArtifactStore(store);
    const configuration = startup.configuration;
    const { operationId, domains, selection } = configuration.firstInstall;
    assert(startup.file === this.#bootstrapConfigurationFile && configuration.host.root === journal.root &&
      store.root === path.join(custody.root, "artifacts") && journal.root === custody.root &&
      journal.file === path.join(custody.root, "registry.sqlite") &&
      same(domains, grant.domains) && configuration.seedDirectory === seed.directory && selection.digest === seed.approvedDigest,
    "The original managed descriptor, seed, domains and installation selection must match.");
    const assertOwner = managed.assertOwner = () => assert(this.journal === journal && this.store === store &&
      this.#bootstrapCustody === custody && this.#installerGrant === grant &&
      journal.root === custody.root && journal.file === path.join(custody.root, "registry.sqlite") &&
      startup.file === this.#bootstrapConfigurationFile && store.root === path.join(custody.root, "artifacts"),
    "The original managed preparation owner or artifact store changed.");
    assertOwner();
    await ManagedStartupConfig.prototype.assertCurrent.call(startup);
    assertOwner();
    await ManagedStartupSeed.prototype.assertCurrent.call(seed);
    assertOwner();
    await assertManagedInstallerCustody(grant, { root: journal.root, custody });
    assertOwner();
    const before = await journal.read();
    assertOwner();
    ReleaseJournal.prototype.assertOriginalMutator.call(journal, before);
    const bootstrap = before.handoffs["original-bootstrap"];
    assert(!before.active && bootstrap?.schema === 1 && bootstrap.kind === "original-bootstrap" &&
      bootstrap.stage === "installer-custody" && bootstrap.installer?.allocationId === grant.allocationId &&
      same(bootstrap.installer.domains, domains) && same(bootstrap.mutator.identity, custody.identity),
    "Managed first preparation requires the fresh original installer checkpoint.");
    const checkpoint = canonicalJson(bootstrap);
    managed.assertCurrent = async state => {
      assertOwner();
      assertOriginalArtifactStore(store);
      await ManagedStartupConfig.prototype.assertCurrent.call(startup);
      await ManagedStartupSeed.prototype.assertCurrent.call(seed);
      await assertManagedInstallerCustody(grant, { root: journal.root, custody });
      assertOwner();
      const current = state ?? await journal.read();
      assertOwner();
      ReleaseJournal.prototype.assertOriginalMutator.call(journal, current);
      assert(!current.active && canonicalJson(current.handoffs["original-bootstrap"]) === checkpoint,
        "The original managed installer checkpoint changed during preparation.");
      if (managed.operation) {
        const operation = current.operations[operationId];
        assert(operation?.attempt === managed.operation.attempt && operation.id === operationId &&
          operation.intent === "prepare" && operation.expectedGeneration === 0 && operation.previous === null &&
          ["preparing", "verifying"].includes(operation.stage) && operation.manifestDigest === selection.digest &&
          same(operation.manifest, managed.operation.manifest) && same(operation.requestSelection, selection) &&
          same(current.leases[`prepared:${operationId}`], { id: `prepared:${operationId}`, kind: "prepared",
            components: managed.operation.manifest.components.map(component => component.digest), consumer: { operationId } }),
        "The original managed preparation manifest or complete lease changed.");
      }
    };
    const selected = await ManagedReleaseSelection.fromCatalog(seed.catalog, selection);
    await managed.assertCurrent();
    managed.seed = seed;
    return this.#prepare({ operationId, manifest: selected.manifest, approvedDigest: selected.approvedDigest,
      expectedGeneration: 0, requestSelection: selection }, "prepare", managed);
  }
  async #prepare({
    operationId,
    manifest,
    approvedDigest,
    expectedGeneration,
    requestSelection = null,
    onAdmitted,
  }, intent, managed) {
    assert(validId(operationId), "Invalid release operation ID.");
    assert(
      requestSelection === null ||
        (typeof requestSelection === "object" &&
          !Array.isArray(requestSelection) &&
          Object.keys(requestSelection).length === 1 &&
          ((Object.hasOwn(requestSelection, "digest") &&
            digestPattern.test(requestSelection.digest)) ||
            (Object.hasOwn(requestSelection, "channel") &&
              typeof requestSelection.channel === "string" &&
              /^[a-z][a-z0-9-]{0,31}$/.test(requestSelection.channel)))),
      "Request selection must name exactly one approved channel or digest.",
    );
    const approved = validateManifest(manifest, { approvedDigest });
    const attempt = randomUUID();
    const preparer = {
      pid: process.pid,
      identity: await processIdentity(process.pid),
    };
    if (managed) managed.assertOwner();
    const admission = await this.journal.withTransaction(async (state) => {
      if (managed) await managed.assertCurrent(state);
      const existing = state.operations[operationId];
      if (managed) assert(!existing, "Managed first preparation cannot replay an existing operation.");
      if (existing) {
        assert(
          existing.intent === intent &&
            existing.manifestDigest === approvedDigest &&
            existing.expectedGeneration === expectedGeneration &&
            canonicalJson(existing.requestSelection) ===
              canonicalJson(requestSelection),
          "Operation ID already names a different request.",
        );
        return { operation: structuredClone(existing), run: false };
      }
      assert(
        generation(state) === expectedGeneration,
        "Active generation changed before preparation.",
      );
      assert(
        !unfinishedOperation(state),
        "Another release operation is unfinished.",
      );
      const leaseId = `prepared:${operationId}`;
      assert(!Object.hasOwn(state.leases, leaseId),
        `The existing dependency lease ${leaseId} cannot be replaced.`);
      const operation = {
        id: operationId,
        attempt,
        preparer,
        preparationProducerClosed: false,
        preparationExecution: null,
        preparationAllocationDigest: null,
        settlementRevision: 0,
        manifestDigest: approvedDigest,
        manifest: approved,
        expectedGeneration,
        requestSelection: structuredClone(requestSelection),
        intent,
        previous: structuredClone(state.active),
        stage: "preparing",
        diagnostic: null,
        receipt: null,
      };
      state.operations[operationId] = operation;
      state.leases[leaseId] = {
        id: leaseId,
        kind: "prepared",
        components: approved.components.map((component) => component.digest),
        consumer: { operationId },
      };
      return { operation: structuredClone(operation), run: true };
    });
    if (!admission.run) {
      if (onAdmitted) await onAdmitted(admission.operation);
      return admission.operation;
    }
    if (managed) managed.operation = structuredClone(admission.operation);
    let validationStarted = false;
    try {
      if (this.preparationAuthority) {
        const binding = await this.preparationAuthority.allocate(
          admission.operation,
        );
        await this.journal.withTransaction((state) => {
          const current = operationFor(state, operationId);
          assert(
            current.attempt === attempt &&
              current.stage === "preparing" &&
              !current.preparationExecution,
            "Release allocation ownership changed.",
          );
          current.preparationExecution = validateExecutionIdentity(
            binding.execution,
          );
          current.preparationAllocationDigest = binding.allocationDigest;
          preparationScope(current);
          admission.operation = structuredClone(current);
        });
      }
      if (onAdmitted) await onAdmitted(admission.operation);
      if (managed) await managed.assertCurrent();
      const budget = await this.store.admit(
        approved.components,
        approved.budgets,
      );
      if (managed) await managed.assertCurrent();
      for (const component of budget.missing) {
        if (managed) {
          await managed.assertCurrent();
          await managed.seed.install(component, { target: this.store, custody: this.#bootstrapCustody, attempt });
          await managed.assertCurrent();
        } else await this.store.install(component, { attempt });
      }
      await this.journal.withTransaction(async (state) => {
        if (managed) await managed.assertCurrent(state);
        const operation = operationFor(state, operationId);
        assert(
          operation.attempt === attempt && operation.stage === "preparing",
          "Release preparation ownership changed.",
        );
        operation.stage = "verifying";
        operation.capacity = budget.filesystems;
      });
      if (managed) await managed.assertCurrent();
      validationStarted = true;
      const receipt = await this.validateCandidate(approved, {
        store: this.store,
        operationId,
        attempt,
        preparationExecution: admission.operation.preparationExecution,
        operation: admission.operation,
      });
      if (managed) await managed.assertCurrent();
      assert(
        receipt &&
          typeof receipt === "object" &&
          receipt.operationId === operationId &&
          receipt.attempt === attempt &&
          receipt.manifestDigest === approvedDigest,
        "Candidate validation did not return an artifact-bound receipt.",
      );
      assert(
        successfulCandidateReceipt(admission.operation, receipt),
        "Candidate validation requires successful declared checks.",
      );
      const scope = preparationScope(admission.operation);
      const proof = await verifySettlement(
        this.settlementAuthority,
        scope,
        receipt.receiptRef,
      );
      assert(
        proof.outcome === "completed",
        "Candidate checks require completed descendant validation.",
      );
      return await this.journal.withTransaction(async (state) => {
        if (managed) await managed.assertCurrent(state);
        const operation = operationFor(state, operationId);
        assert(
          operation.stage === "verifying" &&
            operation.preparationAllocationDigest ===
              admission.operation.preparationAllocationDigest &&
            canonicalJson(preparationScope(operation)) === canonicalJson(scope),
          "Release verification ownership changed.",
        );
        consumeSettlement(state, proof, scope);
        operation.stage = "ready";
        operation.receipt = receipt;
        return structuredClone(operation);
      });
    } catch (error) {
      if (managed) managed.assertOwner();
      await (managed?.journal ?? this.journal).withTransaction((state) => {
        const operation = operationFor(state, operationId);
        if (
          operation.attempt === attempt &&
          ["preparing", "verifying"].includes(operation.stage)
        ) {
          operation.diagnostic = diagnostic(error);
          if (
            !managed && !this.preparationAuthority &&
            !operation.preparationExecution &&
            (!validationStarted || candidateWasNotDispatched(error))
          ) {
            operation.stage = "failed";
            delete state.leases[`prepared:${operationId}`];
          }
        }
      });
      throw error;
    } finally {
      if (managed) managed.assertOwner();
      await (managed?.journal ?? this.journal).withTransaction((state) => {
        const operation = operationFor(state, operationId);
        if (operation.attempt === attempt)
          operation.preparationProducerClosed = true;
      });
    }
  }
  async promote({ operationId, expectedGeneration, handoffs = {} }) {
    return this.journal.withTransaction(async (state) => {
      const operation = operationFor(state, operationId);
      const bootstrap = state.handoffs["original-bootstrap"];
      assert(
        !bootstrap || bootstrap.stage === "complete",
        "The original bootstrap must commit its reserved selection and ownership.",
      );
      if (["committed", "active"].includes(operation.stage)) {
        assert(
          state.active?.operationId === operationId,
          "Operation is no longer the selected generation.",
        );
        return structuredClone(state.active);
      }
      assert(
        operation.stage === "ready",
        "Release operation is not ready to switch.",
      );
      assert(
        generation(state) === expectedGeneration &&
          operation.expectedGeneration === expectedGeneration,
        "Active generation changed before commit.",
      );
      validateManifest(operation.manifest, {
        approvedDigest: operation.manifestDigest,
      });
      if (state.active)
        for (const contract of ["lifecycle", "broker", "state"])
          assert(
            state.active.contracts?.[contract] ===
              operation.manifest.contracts[contract],
            `Unsupported ${contract} contract transition; a tested maintenance adapter is required before activation.`,
          );
      for (const component of operation.manifest.components)
        assert(
          await this.store.has(component),
          "Prepared component is missing before commit.",
        );
      const runtimes = {},
        requiredHandoffs = [],
        components = new Set(
          operation.manifest.components.map((component) => component.digest),
        );
      for (const role of runtimeRoles) {
        const entry = operation.manifest.entrypoints?.[role],
          previous = state.active?.runtimes?.[role];
        assert(
          entry || !previous,
          `Release cannot omit the selected ${role} role.`,
        );
        if (!entry) continue;
        const component = operation.manifest.components.find(
          (item) => item.id === entry.componentId,
        );
        if (sameRoleRuntime(state, operation.manifest, role, previous)) {
          runtimes[role] = structuredClone(previous);
          const origin = findOperationByDigest(state, previous.manifestDigest);
          assert(origin, "Selected runtime provenance is unavailable.");
          for (const digest of resolveComponentClosure(origin.manifest, [
            origin.manifest.entrypoints[role].componentId,
          ]))
            components.add(digest);
        } else {
          if (previous && fencedRoles.includes(role)) requiredHandoffs.push({ role, previous, component });
          runtimes[role] = {
            generation: expectedGeneration + 1,
            manifestDigest: operation.manifestDigest,
            componentDigest: component.digest,
          };
        }
      }
      await assertSelectedRuntimeCompatibility({ state, runtimes, store: this.store });
      for (const { role, previous, component } of requiredHandoffs) {
        const receipt = state.handoffs[handoffs[role]];
        assert(
          receipt?.role === role &&
            receipt.operationId === operationId &&
            receipt.toComponentDigest === component.digest &&
            canonicalJson(receipt.from) === canonicalJson(previous) &&
            receipt.consumedBy === null,
          `${role} replacement requires a confirmed exited-owner handoff.`,
        );
        receipt.consumedBy = operationId;
      }
      const active = {
        generation: expectedGeneration + 1,
        manifestDigest: operation.manifestDigest,
        components: [...components],
        runtimes,
        contracts: operation.manifest.contracts,
        operationId,
      };
      operation.previous = structuredClone(state.active);
      operation.stage = "committed";
      operation.committedGeneration = active.generation;
      if (operation.previous)
        state.leases[`previous:${operationId}`] = {
          id: `previous:${operationId}`,
          kind: "previous",
          components: operation.previous.components,
          consumer: { operationId },
        };
      state.active = active;
      return structuredClone(active);
    });
  }
  async observe({ operationId }) {
    const state = await this.journal.read(),
      operation = operationFor(state, operationId);
    assert(
      ["committed", "active"].includes(operation.stage) &&
        state.active?.operationId === operationId,
      "Operation is not the selected generation.",
    );
    if (operation.stage === "active") return structuredClone(operation);
    assert(
      typeof this.observeCandidate === "function",
      "Actual runtime and attachment observation is required.",
    );
    let observation;
    try {
      observation = await this.observeCandidate(structuredClone(state.active));
      assert(
        observation?.generation === state.active.generation &&
          observation.manifestDigest === state.active.manifestDigest &&
          observation.writerGeneration ===
            (state.active.runtimes?.web?.generation ??
              state.active.generation) &&
          observation.runtimeReady === true &&
          observation.attachmentsReady === true,
        "Active runtime observation is incomplete or conflicting.",
      );
      for (const [role, selected] of Object.entries(
        state.active.runtimes ?? {},
      )) {
        const actual = observation.runtimes?.[role];
        if (role === "host") {
          assert(this.#installationHost, "The original installation host observation authority is required.");
          this.#installationHost.assertObservation(state, actual);
          continue;
        }
        const origin = findOperationByDigest(state, selected.manifestDigest);
        const entry = origin?.manifest.entrypoints?.[role];
        assert(
          actual?.generation === selected.generation &&
            actual.manifestDigest === selected.manifestDigest &&
            actual.componentDigest === selected.componentDigest &&
            selected.launchRef &&
            same(actual.launchRef, selected.launchRef) &&
            authorityId(actual.hostInstanceId) &&
            digestPattern.test(actual.allocationDigest) &&
            Array.isArray(actual.components) &&
            entry &&
            same(
              actual.components,
              resolveComponentClosure(origin.manifest, [entry.componentId]),
            ) &&
            authorityId(actual.instanceId) &&
            authorityId(actual.executionId) &&
            authorityId(actual.endpoint) &&
            Number.isSafeInteger(actual.owner?.pid) &&
            isProcessIdentity(actual.owner.identity) &&
            (await processIdentity(actual.owner.pid)) === actual.owner.identity,
          `Actual ${role} owner observation does not match its selected runtime.`,
        );
      }
    } catch (error) {
      await this.journal.withTransaction((current) => {
        const pending = operationFor(current, operationId);
        if (pending.stage === "committed")
          pending.diagnostic = diagnostic(error);
      });
      throw error;
    }
    return this.journal.withTransaction((current) => {
      const pending = operationFor(current, operationId);
      assert(
        current.active?.generation === observation.generation &&
          current.active.manifestDigest === observation.manifestDigest &&
          same(current.active, state.active) &&
          pending.stage === "committed",
        "Active generation changed during observation.",
      );
      pending.stage = "active";
      pending.observation = observation;
      pending.diagnostic = null;
      delete current.leases[`previous:${operationId}`];
      delete current.leases[`prepared:${operationId}`];
      return structuredClone(pending);
    });
  }
  async reconcile({ operationId }) {
    const state = await this.journal.read(),
      operation = operationFor(state, operationId);
    if (operation.stage === "committed") return this.observe({ operationId });
    if (!["preparing", "verifying"].includes(operation.stage))
      return structuredClone(operation);
    assert(
      this.preparationAuthority,
      "A trusted preparation authority is required to reconcile interrupted checks.",
    );
    assert(
      operation.preparationProducerClosed === true ||
        (isProcessIdentity(operation.preparer?.identity) &&
          (await processIdentity(operation.preparer.pid)) !==
            operation.preparer.identity),
      "Preparation producer is still active or uncertain; reconciliation cannot retire its roots.",
    );
    if (!operation.preparationExecution) {
      assert(
        operation.preparationAllocationDigest === null &&
          operation.preparationProducerClosed !== undefined,
        "Unrecognized preparation allocation requires explicit adoption.",
      );
      const binding = await this.preparationAuthority.allocate(operation);
      await this.journal.withTransaction((current) => {
        const pending = operationFor(current, operationId);
        assert(
          pending.attempt === operation.attempt &&
            pending.stage === operation.stage &&
            !pending.preparationExecution,
          "Release allocation ownership changed during reconciliation.",
        );
        pending.preparationExecution = validateExecutionIdentity(
          binding.execution,
        );
        pending.preparationAllocationDigest = binding.allocationDigest;
      });
      operation.preparationExecution = binding.execution;
      operation.preparationAllocationDigest = binding.allocationDigest;
    }
    const scope = preparationScope(operation);
    // All manager and evidence I/O is outside the registry transaction.
    const settlement = await this.preparationAuthority.settlementFor(operation);
    const proof = await verifySettlement(
      this.settlementAuthority,
      scope,
      settlement.receiptRef,
    );
    if (settlement.receipt?.passed === true)
      assert(
        proof.outcome === "completed" &&
          successfulCandidateReceipt(operation, settlement.receipt),
        "Preparation settlement does not prove successful declared checks.",
      );
    return this.journal.withTransaction((current) => {
      const pending = operationFor(current, operationId);
      assert(
        ["preparing", "verifying"].includes(pending.stage) &&
          pending.preparationAllocationDigest ===
            operation.preparationAllocationDigest &&
          canonicalJson(preparationScope(pending)) === canonicalJson(scope),
        "Release reconciliation ownership changed.",
      );
      consumeSettlement(current, proof, scope);
      if (
        proof.outcome === "completed" &&
        settlement.receipt?.passed === true
      ) {
        pending.stage = "ready";
        pending.receipt = settlement.receipt;
        pending.diagnostic = null;
      } else {
        pending.stage = "failed";
        pending.diagnostic =
          "Interrupted preparation was authoritatively settled without successful checks.";
        delete current.leases[`prepared:${operationId}`];
      }
      return structuredClone(pending);
    });
  }
  async recordHandoff({ operationId, role, owner, receiptRef }) {
    owner = structuredClone(owner);
    assert(
      fencedRoles.includes(role) &&
        validId(operationId) &&
        Number.isSafeInteger(owner?.pid) &&
        isProcessIdentity(owner.identity) &&
        typeof receiptRef === "string",
      "Invalid lifecycle handoff receipt.",
    );
    const state = await this.journal.read();
    const operation = operationFor(state, operationId),
      previous = state.active?.runtimes?.[role];
    const observed =
      state.operations[state.active?.operationId]?.observation?.runtimes?.[
        role
      ];
    assert(
      operation.stage === "ready" &&
        previous &&
        observed &&
        canonicalJson(observed.owner) === canonicalJson(owner),
      "Handoff must refer to the actually observed selected owner.",
    );
    assert(
      (await processIdentity(owner.pid)) !== owner.identity,
      "Previous lifecycle owner has not exited.",
    );
    const entry = operation.manifest.entrypoints?.[role];
    const component = operation.manifest.components.find(
      (item) => item.id === entry?.componentId,
    );
    assert(
      component && !sameRoleRuntime(state, operation.manifest, role, previous),
      "Handoff does not name a replacement runtime.",
    );
    const scope = {
      purpose: "writer-handoff",
      resourceId: `${role}:${previous.generation}`,
      revision: previous.generation,
      execution: validateExecutionIdentity(observed.owner.execution),
    };
    const proof = await verifySettlement(
      this.settlementAuthority,
      scope,
      receiptRef,
    );
    return this.journal.withTransaction((current) => {
      assert(
        same(current.active, state.active) &&
          same(current.operations[operationId], operation) &&
          same(
            current.operations[state.active.operationId]?.observation
              ?.runtimes?.[role],
            observed,
          ),
        "Original selected writer changed while awaiting handoff settlement.",
      );
      consumeSettlement(current, proof, scope);
      const receipt = {
        id: randomUUID(),
        operationId,
        role,
        from: structuredClone(previous),
        toComponentDigest: component.digest,
        owner: structuredClone(owner),
        settlementReceiptId: proof.receiptId,
        consumedBy: null,
      };
      current.handoffs[receipt.id] = receipt;
      const bootstrap = current.handoffs["original-bootstrap"];
      if (
        bootstrap?.operationId === operationId &&
        ["reserved", "helper-custody"].includes(bootstrap.stage)
      ) {
        bootstrap.writerHandoffs ??= {};
        assert(
          !bootstrap.writerHandoffs[role],
          "Original writer handoff was already recorded for this transfer.",
        );
        bootstrap.writerHandoffs[role] = receipt.id;
      }
      return structuredClone(receipt);
    });
  }
  async acquireLease(lease) {
    lease = structuredClone(lease);
    assert(
      !["service-query", "service-execution"].includes(lease.consumer?.type) &&
        lease.execution?.owner?.kind !== "service" &&
        lease.consumer?.execution?.owner?.kind !== "service",
      "Use exact service admission for a service-owned dependency lease.",
    );
    assert(
      validId(lease.id) &&
        ["live", "resume", "pending"].includes(lease.kind) &&
        lease.consumer &&
        typeof lease.consumer === "object" &&
        Array.isArray(lease.components) &&
        lease.components.length > 0 &&
        lease.components.every((value) => digestPattern.test(value)),
      "Invalid runtime lease.",
    );
    return this.journal.withTransaction(async (state) => {
      assert(!state.leases[lease.id], "Lease ID is already owned.");
      if (lease.kind === "live")
        assert(
          Number.isSafeInteger(lease.consumer.owner?.pid) &&
            isProcessIdentity(lease.consumer.owner.identity) &&
            (await processIdentity(lease.consumer.owner.pid)) ===
              lease.consumer.owner.identity,
          "Live lease requires an actual observed process owner.",
        );
      if (lease.kind === "live")
        validateExecutionIdentity(lease.consumer.execution);
      const operation = findPreparedManifest(
        state,
        lease.runtime?.manifestDigest,
      );
      assert(
        operation &&
          Array.isArray(lease.runtime.entryComponentIds) &&
          lease.runtime.entryComponentIds.length > 0,
        "Lease runtime must name an approved prepared manifest and entry components.",
      );
      const closure = resolveComponentClosure(
        operation.manifest,
        lease.runtime.entryComponentIds,
      );
      assert(
        JSON.stringify([...lease.components].sort()) ===
          JSON.stringify(closure),
        "Lease components must equal the complete runtime dependency closure.",
      );
      for (const digest of lease.components) {
        const component = operation.manifest.components.find(
          (item) => item.digest === digest,
        );
        assert(
          component && (await this.store.has(component)),
          "Lease dependency is unavailable.",
        );
      }
      const admitted = {
        ...structuredClone(lease),
        settlementRevision: state.revision,
      };
      state.leases[lease.id] = admitted;
      return structuredClone(admitted);
    });
  }
  async releaseLease({ leaseId, receiptRef }) {
    return this.journal.withTransaction(async (state) => {
      const lease = state.leases[leaseId];
      assert(lease, "Unknown dependency lease.");
      assert(
        !["service-query", "service-execution"].includes(
          lease.consumer?.type,
        ) &&
          lease.execution?.owner?.kind !== "service" &&
          lease.consumer?.execution?.owner?.kind !== "service",
        "Use exact service settlement for a service-owned dependency lease.",
      );
      assert(
        lease.kind === "live",
        "Resume binding leases must change through a binding transaction.",
      );
      const scope = {
        purpose: "execution",
        resourceId: lease.id,
        revision: lease.settlementRevision ?? 0,
        execution: lease.consumer.execution,
      };
      const proof = await verifySettlement(
        this.settlementAuthority,
        scope,
        receiptRef,
      );
      consumeSettlement(state, proof, scope);
      delete state.leases[leaseId];
    });
  }
  assertConversationContextAuthority(reference, account) {
    requireAccountBinding(account);
    const current = this.#accountAuthorities.get(account.accountId);
    const identity = accountAuthorityIdentity(this.serviceRuntime);
    assert(
      current === reference &&
        !this.#mutatedAuthorities.has(reference) &&
        same(reference.binding.account, account) &&
        same(reference.binding.successor, identity),
      "The original current-instance account authority is unavailable or stale.",
    );
  }
  async armConversationContextAuthority(account, checkpointRef) {
    account = structuredClone(account);
    requireAccountBinding(account);
    const current = this.#accountAuthorities.get(account.accountId);
    try {
      assert(
        typeof this.serviceRuntime?.identity === "function" &&
          typeof this.serviceRuntime.admit === "function",
        "The existing lifecycle owner is required for account authority.",
      );
      await this.serviceRuntime.admit();
      const successor = accountAuthorityIdentity(this.serviceRuntime);
      if (current) {
        assert(
          checkpointRef === undefined ||
            checkpointRef === current.checkpointReceiptRef,
          "A current account activation cannot consume another checkpoint or replay a transfer.",
        );
        this.assertConversationContextAuthority(current, account);
        await this.journal.withTransaction(async (state) => {
          await this.serviceRuntime.admit();
          this.requirePersistedAccountAuthority(state, current);
        });
        return current;
      }
      assert(
        authorityId(checkpointRef) &&
          typeof this.accountAuthorityCheckpointSource
            ?.readAccountAuthorityCheckpoint === "function" &&
          typeof this.approvedTargetSource?.readApprovedTargetReceipt ===
            "function",
        "Original account checkpoint/adoption and approved-target producers are unavailable.",
      );
      const expected = freeze({
        account,
        successor: structuredClone(successor),
      });
      const checkpoint = structuredClone(
        await this.accountAuthorityCheckpointSource.readAccountAuthorityCheckpoint(
          checkpointRef,
          expected,
        ),
      );
      assert(
        exactKeys(checkpoint, ["receiptId", "binding", "proof"]) &&
          checkpoint.receiptId === checkpointRef &&
          exactKeys(checkpoint.proof, ["kind", "receiptRef"]) &&
          ["initialization", "clean-transfer", "reconciled-transfer"].includes(
            checkpoint.proof.kind,
          ) &&
          authorityId(checkpoint.proof.receiptRef),
        "An original adoption or clean/reconciled writer/account checkpoint is required.",
      );
      requireAuthorityBinding(checkpoint.binding, expected);
      const { target } = checkpoint.binding;
      const approved = structuredClone(
        await this.approvedTargetSource.readApprovedTargetReceipt(
          target.approvalReceiptRef,
          freeze({
            account: structuredClone(account),
            target: structuredClone(target),
          }),
        ),
      );
      assert(
        exactKeys(approved, ["receiptId", "account", "target"]) &&
          approved.receiptId === target.approvalReceiptRef &&
          same(approved.account, account) &&
          same(approved.target, target),
        "The original updater has not approved this exact account-purpose target.",
      );
      const reference = freeze({
        activationId: randomUUID(),
        checkpointReceiptRef: checkpointRef,
        binding: checkpoint.binding,
      });
      await this.journal.withTransaction(async (state) => {
        await this.serviceRuntime.admit();
        assert(
          same(accountAuthorityIdentity(this.serviceRuntime), successor),
          "Account authority lifecycle changed before activation.",
        );
        const previous = state.handoffs[accountAuthorityKey(account.accountId)];
        if (checkpoint.binding.predecessor === null) {
          assert(
            !previous && checkpoint.proof.kind === "initialization",
            "Initial account activation requires original initialization/adoption authority.",
          );
        } else {
          assert(
            previous?.kind === "conversation-context-authority" &&
              previous.status === "sealed" &&
              !previous.mutation &&
              !previous.credentialWriter &&
              same(checkpoint.binding.predecessor, {
                activationId: previous.reference.activationId,
                ...previous.reference.binding.successor,
              }) &&
              checkpoint.proof.kind !== "initialization" &&
              previous.reference.binding.account.accountId ===
                account.accountId &&
              previous.reference.binding.account.permissionRevision <=
                account.permissionRevision &&
              same(previous.reference.binding.account.meaning, account.meaning),
            "The original predecessor account authority is open, foreign or unsealed; transfer is refused.",
          );
          const originalRef = previous.reference.checkpointReceiptRef;
          assert(
            authorityId(originalRef) &&
              Object.hasOwn(state.consumedSettlements, originalRef) &&
              same(state.consumedSettlements[originalRef], {
                purpose: "account-authority-activation",
                activationId: previous.reference.activationId,
                binding: previous.reference.binding,
              }),
            "The original predecessor checkpoint consumption is missing, foreign or torn; transfer is refused.",
          );
        }
        assert(
          !Object.hasOwn(state.consumedSettlements, checkpointRef),
          "The original account authority checkpoint was already consumed.",
        );
        const selected = resolveServiceQueryTarget(state, {
          provider: "codex",
          domainId: target.domainId,
          runtimeId: target.runtime?.id,
          policyDigest: target.policyDigest,
          configurationDigest: target.configurationDigest,
        });
        assert(
          same(selected.runtime, target.runtime),
          "Approved account target differs from the exact complete selected runtime.",
        );
        const operation = findPreparedManifest(
          state,
          target.runtime.manifestDigest,
        );
        for (const digest of target.runtime.components) {
          const component = operation.manifest.components.find(
            (item) => item.digest === digest,
          );
          assert(
            component && (await this.store.has(component)),
            "Approved account target dependency is unavailable.",
          );
        }
        await this.serviceRuntime.admit();
        assert(
          same(accountAuthorityIdentity(this.serviceRuntime), successor),
          "Account authority lifecycle changed before activation.",
        );
        state.consumedSettlements[checkpointRef] = {
          purpose: "account-authority-activation",
          activationId: reference.activationId,
          binding: structuredClone(reference.binding),
        };
        state.handoffs[accountAuthorityKey(account.accountId)] = {
          kind: "conversation-context-authority",
          status: "open",
          reference: structuredClone(reference),
        };
      });
      this.#accountAuthorities.set(account.accountId, reference);
      return reference;
    } catch (error) {
      this.#accountAuthorities.delete(account.accountId);
      throw error;
    }
  }
  requireAccountActivation(state, reference) {
    assert(
      this.#accountAuthorities.get(reference.binding.account.accountId) ===
        reference &&
        same(
          reference.binding.successor,
          accountAuthorityIdentity(this.serviceRuntime),
        ),
      "The original account mutation lifecycle or activation changed.",
    );
    const persisted =
      state.handoffs[accountAuthorityKey(reference.binding.account.accountId)];
    const consumed = state.consumedSettlements[reference.checkpointReceiptRef];
    assert(
      persisted?.kind === "conversation-context-authority" &&
        !persisted.credentialWriter &&
        same(persisted.reference, reference) &&
        same(consumed, {
          purpose: "account-authority-activation",
          activationId: reference.activationId,
          binding: reference.binding,
        }),
      "The original durable account activation is missing, torn or no longer current.",
    );
    const { target } = reference.binding;
    const selected = resolveServiceQueryTarget(state, {
      provider: "codex",
      domainId: target.domainId,
      runtimeId: target.runtime.id,
      policyDigest: target.policyDigest,
      configurationDigest: target.configurationDigest,
    });
    assert(
      same(selected.runtime, target.runtime),
      "The original account authority target is no longer selected.",
    );
    return persisted;
  }
  assertCurrentMutationTarget(reference) {
    assert(
      typeof this.approvedTargetSource?.assertCurrentApprovedTarget ===
        "function",
      "The original approved-target currentness producer is unavailable.",
    );
    const result = this.approvedTargetSource.assertCurrentApprovedTarget(
      reference.binding.target.approvalReceiptRef,
      freeze({
        account: structuredClone(reference.binding.account),
        target: structuredClone(reference.binding.target),
      }),
    );
    if (result !== undefined)
      void Promise.resolve(result).catch(() => undefined);
    assert(
      result === undefined,
      "Original approved-target currentness must be synchronous and cannot return an authorization flag.",
    );
  }
  requirePersistedAccountAuthority(state, reference) {
    this.assertConversationContextAuthority(
      reference,
      reference.binding.account,
    );
    const persisted = this.requireAccountActivation(state, reference);
    assert(
      persisted.status === "open" && !persisted.mutation,
      "The original account activation has unresolved permission mutation or reconciliation work.",
    );
  }
  async fenceAccountCredentialMutation(accountId, kind) {
    assert(
      typeof accountId === "string" &&
        /^[a-z0-9][a-z0-9-]{0,63}$/.test(accountId) &&
        ["login", "api-key", "deletion"].includes(kind),
      "An explicit account and original credential mutation kind are required.",
    );
    const reference = this.#accountAuthorities.get(accountId);
    if (reference) this.#mutatedAuthorities.add(reference);
    await this.journal.withTransaction((state) => {
      assert(
        !Object.values(state.leases).some(
          (lease) =>
            lease.consumer?.type === "service-execution" &&
            lease.consumer.accountId === accountId,
        ),
        "Original ordinary service work must settle before its account credentials can change.",
      );
      const key = accountAuthorityKey(accountId);
      const prior = state.handoffs[key];
      assert(
        !prior?.credentialWriter,
        `The original ${kind} credential writer remains unresolved; another allocation is refused.`,
      );
      state.handoffs[key] = {
        ...(prior ?? {
          kind: "conversation-context-authority",
          status: "blocked",
        }),
        credentialWriter: `unresolved-${kind}`,
      };
    });
    const current = this.#accountAuthorities.get(accountId);
    if (current) this.#mutatedAuthorities.add(current);
  }
  async reserveConversationContextMutation(
    account,
    previousPermission,
    permission,
    { signal } = {},
  ) {
    account = structuredClone(account);
    previousPermission = structuredClone(previousPermission);
    permission = structuredClone(permission);
    requireAccountBinding(account);
    const validPermission = (value) =>
      exactKeys(value, ["purpose", "decision", "revision", "meaning"]) &&
      value.purpose === "conversation-context" &&
      ["allow", "revoke"].includes(value.decision) &&
      Number.isSafeInteger(value.revision) &&
      value.revision > 0 &&
      exactKeys(value.meaning, ["principalId", "sourceId", "dataAccess"]) &&
      Object.values(value.meaning).every(authorityId) &&
      value.meaning.dataAccess === "codex-recent-conversations";
    assert(
      (previousPermission === null || validPermission(previousPermission)) &&
        validPermission(permission) &&
        permission.revision === (previousPermission?.revision ?? 0) + 1 &&
        account.permissionRevision === (previousPermission?.revision ?? 1) &&
        same(permission.meaning, account.meaning),
      "The exact current and next original account purpose permissions are required.",
    );
    signal?.throwIfAborted();
    let reference = this.#accountAuthorities.get(account.accountId);
    if (!reference) {
      assert(
        typeof this.accountAuthorityCheckpointSource
          ?.currentAccountAuthorityCheckpoint === "function",
        "Original account initialization/adoption checkpoint producers are unavailable.",
      );
      const checkpointRef =
        await this.accountAuthorityCheckpointSource.currentAccountAuthorityCheckpoint(
          freeze({
            account: structuredClone(account),
            successor: accountAuthorityIdentity(this.serviceRuntime),
          }),
        );
      reference = await this.armConversationContextAuthority(
        account,
        checkpointRef,
      );
    }
    assert(
      same(
        {
          ...account,
          permissionRevision: reference.binding.account.permissionRevision,
        },
        reference.binding.account,
      ),
      "The original account credential, source or policy changed before purpose mutation.",
    );
    assert(
      typeof this.approvedTargetSource?.readApprovedTargetReceipt ===
        "function",
      "The original approved account target producer is unavailable.",
    );
    const expected = freeze({
      account: structuredClone(reference.binding.account),
      target: structuredClone(reference.binding.target),
    });
    const approved = await this.approvedTargetSource.readApprovedTargetReceipt(
      reference.binding.target.approvalReceiptRef,
      expected,
    );
    assert(
      exactKeys(approved, ["receiptId", "account", "target"]) &&
        approved.receiptId === reference.binding.target.approvalReceiptRef &&
        same(approved.account, expected.account) &&
        same(approved.target, expected.target),
      "The original updater has not approved this exact account-purpose target.",
    );
    const reservation = freeze({
      reference,
      mutation: {
        id: randomUUID(),
        account,
        previousPermission,
        permission,
        status: "pending",
      },
    });
    await this.journal.withTransaction(async (state) => {
      signal?.throwIfAborted();
      await this.serviceRuntime.admit();
      const persisted = this.requireAccountActivation(state, reference);
      this.assertCurrentMutationTarget(reference);
      assert(
        (persisted.status === "open" &&
          !persisted.mutation &&
          account.permissionRevision ===
            reference.binding.account.permissionRevision) ||
          (persisted.status === "mutated" &&
            persisted.mutation?.status === "persisted" &&
            same(persisted.mutation.permission, previousPermission)),
        "The original account has pending, foreign or unreconciled purpose mutation work.",
      );
      signal?.throwIfAborted();
      state.handoffs[accountAuthorityKey(account.accountId)] = {
        ...persisted,
        status: "mutating",
        mutation: structuredClone(reservation.mutation),
      };
    });
    this.#mutatedAuthorities.add(reference);
    this.#accountMutations.add(reservation);
    return reservation;
  }
  async verifyConversationContextMutation(reservation, { signal } = {}) {
    await this.journal.withTransaction(async (state) => {
      signal?.throwIfAborted();
      await this.serviceRuntime.admit();
      this.requireConversationContextMutation(state, reservation);
      signal?.throwIfAborted();
    });
  }
  requireConversationContextMutation(state, reservation) {
    assert(
      this.#accountMutations.has(reservation),
      "The original account mutation reservation is required.",
    );
    const persisted = this.requireAccountActivation(
      state,
      reservation.reference,
    );
    this.assertCurrentMutationTarget(reservation.reference);
    assert(
      persisted.status === "mutating" &&
        same(persisted.mutation, reservation.mutation),
      "The original pending account mutation is missing, foreign or changed.",
    );
    return persisted;
  }
  async completeConversationContextMutation(reservation, { signal } = {}) {
    await this.journal.withTransaction(async (state) => {
      signal?.throwIfAborted();
      await this.serviceRuntime.admit();
      const persisted = this.requireConversationContextMutation(
        state,
        reservation,
      );
      signal?.throwIfAborted();
      state.handoffs[
        accountAuthorityKey(reservation.mutation.account.accountId)
      ] = {
        ...persisted,
        status: "mutated",
        mutation: { ...persisted.mutation, status: "persisted" },
      };
    });
    this.#accountMutations.delete(reservation);
  }
  requireServiceAccountGrant(accountGrant, input, state) {
    const { owner } = validateExecutionIdentity(input.execution);
    assert(
      owner.kind === "service" && owner.serviceId === "voice-context",
      "A private voice-context service owner is required for a purpose grant.",
    );
    assert(
      typeof this.serviceAccountAuthority?.assertCurrent === "function",
      "The original account-purpose grant owner is unavailable.",
    );
    const result = this.serviceAccountAuthority.assertCurrent(
      accountGrant,
      input,
    );
    if (result !== undefined)
      void Promise.resolve(result).catch(() => undefined);
    assert(
      result === undefined,
      "The original account grant check must be synchronous and cannot return an authorization flag.",
    );
    const reference = this.#accountAuthorities.get(input.accountId);
    assert(
      reference,
      "The original account activation has not been durably armed.",
    );
    this.assertConversationContextAuthority(
      reference,
      reference.binding.account,
    );
    const { account, target } = reference.binding;
    assert(
      input.provider === "codex" &&
        input.accountId === account.accountId &&
        input.sourceId === account.sourceId &&
        input.domainId === target.domainId &&
        (input.runtimeId ?? input.runtime?.id) === target.runtime.id &&
        input.policyDigest === target.policyDigest &&
        input.configurationDigest === target.configurationDigest &&
        (!input.runtime || same(input.runtime, target.runtime)),
      "The current account grant does not authorize this exact service target and source.",
    );
    if (state) {
      try {
        this.requirePersistedAccountAuthority(state, reference);
      } catch (error) {
        this.#accountAuthorities.delete(account.accountId);
        throw error;
      }
    }
  }
  async requireServiceAdmission(execution) {
    const { owner } = validateExecutionIdentity(execution);
    const runtime = this.serviceRuntime;
    assert(
      owner.kind === "service" &&
        owner.serviceId === "voice-context" &&
        typeof runtime?.identity === "function" &&
        typeof runtime.admit === "function",
      "The existing lifecycle owner is required for service admission.",
    );
    const identity = runtime.identity();
    assert(
      owner.lifecycleInstanceId === identity.instanceId &&
        owner.lifecycleGeneration === identity.generation,
      "Service execution must belong to this lifecycle owner and generation.",
    );
    await runtime.admit();
  }
  async acceptServiceQuery(input, { signal, accountGrant } = {}) {
    signal?.throwIfAborted();
    input = structuredClone(input);
    this.requireServiceAccountGrant(accountGrant, input);
    await this.requireServiceAdmission(input.execution);
    return this.journal.withTransaction(async (state) => {
      signal?.throwIfAborted();
      await this.requireServiceAdmission(input.execution);
      this.requireServiceAccountGrant(accountGrant, input, state);
      const admission = admitServiceQuery(state, input);
      const { runtime } = admission.launchScope;
      const operation = findPreparedManifest(state, runtime.manifestDigest);
      for (const digest of runtime.components) {
        const component = operation.manifest.components.find(
          (c) => c.digest === digest,
        );
        assert(
          component && (await this.store.has(component)),
          "Service query dependency is unavailable.",
        );
      }
      await this.requireServiceAdmission(input.execution);
      signal?.throwIfAborted();
      this.requireServiceAccountGrant(accountGrant, input, state);
      return admission;
    });
  }
  async dispatchServiceQuery({ scope, signal, accountGrant }) {
    signal?.throwIfAborted();
    scope = structuredClone(scope);
    this.requireServiceAccountGrant(accountGrant, scope);
    await this.requireServiceAdmission(scope.execution);
    return this.journal.withTransaction(async (state) => {
      signal?.throwIfAborted();
      await this.requireServiceAdmission(scope.execution);
      signal?.throwIfAborted();
      this.requireServiceAccountGrant(accountGrant, scope, state);
      recordServiceQueryDispatch(state, { scope });
    });
  }
  async recordServiceQueryLaunch({ scope, receiptRef }) {
    scope = structuredClone(scope);
    return this.journal.withTransaction(async (state) => {
      const proof = await verifyServiceQueryLaunch(
        this.serviceLaunchAuthority,
        scope,
        receiptRef,
      );
      recordServiceQueryLaunch(state, { scope, proof });
    });
  }
  async quarantineServiceQuery(input) {
    input = structuredClone(input);
    return this.journal.withTransaction((state) =>
      quarantineServiceQuery(state, input),
    );
  }
  async completeServiceQuery({ scope, receiptRef }) {
    scope = structuredClone(scope);
    return this.journal.withTransaction(async (state) => {
      const proof = await verifySettlement(
        this.settlementAuthority,
        {
          purpose: "execution",
          resourceId: scope.resourceId,
          revision: scope.revision,
          execution: scope.execution,
        },
        receiptRef,
      );
      completeServiceQuery(state, { scope, proof });
    });
  }
  async reconcileServiceQuery(input) {
    input = structuredClone(input);
    return reconcileServiceQuery(await this.journal.read(), input);
  }
  requireOrdinaryServiceAuthority(accountGrant, requestGrant, input) {
    const { owner } = validateExecutionIdentity(input.execution);
    assert(
      owner.kind === "service" && owner.serviceId === "voice-planner",
      "An original ordinary voice-planner request is required.",
    );
    const identity = this.serviceRuntime?.identity();
    assert(
      identity &&
        owner.lifecycleInstanceId === identity.instanceId &&
        owner.lifecycleGeneration === identity.generation,
      "The ordinary request must belong to this original lifecycle and generation.",
    );
    for (const [authority, check, grant, binding, message] of [
      [
        this.serviceExecutionAuthority,
        "assertCurrent",
        requestGrant,
        input.execution,
        "The original ordinary request allocation is unavailable.",
      ],
      [
        this.serviceAccountAuthority,
        "assertExecutionCurrent",
        accountGrant,
        input,
        "The original ordinary account/source/policy grant is unavailable.",
      ],
    ]) {
      assert(typeof authority?.[check] === "function", message);
      const result = authority[check](grant, binding);
      if (result !== undefined)
        void Promise.resolve(result).catch(() => undefined);
      assert(
        result === undefined,
        "Original ordinary authority checks must be synchronous and cannot return authorization flags.",
      );
    }
  }
  async admitOrdinaryServiceRuntime(input, options) {
    this.requireOrdinaryServiceAuthority(
      options.accountGrant,
      options.requestGrant,
      input,
    );
    options.signal?.throwIfAborted();
    assert(
      typeof this.serviceRuntime?.admit === "function",
      "The existing lifecycle admission owner is unavailable.",
    );
    await this.serviceRuntime.admit();
    options.signal?.throwIfAborted();
    this.requireOrdinaryServiceAuthority(
      options.accountGrant,
      options.requestGrant,
      input,
    );
  }
  async resolveServiceExecutionTarget(input, options = {}) {
    input = structuredClone(input);
    await this.admitOrdinaryServiceRuntime(input, options);
    const state = await this.journal.read();
    options.signal?.throwIfAborted();
    this.requireOrdinaryServiceAuthority(
      options.accountGrant,
      options.requestGrant,
      input,
    );
    return resolveServiceExecutionTarget(state, input);
  }
  async acceptServiceExecution(input, options = {}) {
    input = structuredClone(input);
    const target = await this.resolveServiceExecutionTarget(input, options);
    await this.admitOrdinaryServiceRuntime(input, options);
    return this.journal.withTransaction((current) => {
      options.signal?.throwIfAborted();
      this.requireOrdinaryServiceAuthority(
        options.accountGrant,
        options.requestGrant,
        input,
      );
      assert(
        same(resolveServiceExecutionTarget(current, input), target),
        "The original approved ordinary target changed before reservation.",
      );
      return admitServiceExecution(current, input);
    });
  }
  async verifyServiceExecutionDependencies({
    scope,
    signal,
    accountGrant,
    requestGrant,
  }) {
    scope = structuredClone(scope);
    const options = { signal, accountGrant, requestGrant };
    await this.admitOrdinaryServiceRuntime(scope, options);
    const state = await this.journal.read();
    const components = serviceExecutionDependencies(state, scope);
    const approvedComponents = new Map(
      scope.writerSet.runtimes
        .flatMap(
          (runtime) =>
            findPreparedManifest(state, runtime.manifestDigest)?.manifest
              .components ?? [],
        )
        .map((component) => [component.digest, component]),
    );
    for (const digest of components) {
      const component = approvedComponents.get(digest);
      assert(
        component && (await this.store.has(component)),
        "An ordinary execution dependency is unavailable.",
      );
      signal?.throwIfAborted();
      this.requireOrdinaryServiceAuthority(accountGrant, requestGrant, scope);
    }
    await this.admitOrdinaryServiceRuntime(scope, options);
    const current = await this.journal.read();
    serviceExecutionDependencies(current, scope);
    signal?.throwIfAborted();
    this.requireOrdinaryServiceAuthority(accountGrant, requestGrant, scope);
    assert(
      same(
        resolveServiceExecutionTarget(current, {
          ...scope,
          runtimeId: scope.runtime.id,
        }),
        {
          runtime: scope.runtime,
          roots: scope.roots,
          writerSet: scope.writerSet,
          domainOwnershipReceiptDigest: scope.domainOwnershipReceiptDigest,
        },
      ),
      "The original approved ordinary target changed during dependency verification.",
    );
  }
  async dispatchServiceExecution({
    scope,
    signal,
    accountGrant,
    requestGrant,
  }) {
    scope = structuredClone(scope);
    await this.verifyServiceExecutionDependencies({
      scope,
      signal,
      accountGrant,
      requestGrant,
    });
    return this.journal.withTransaction((state) => {
      signal?.throwIfAborted();
      this.requireOrdinaryServiceAuthority(accountGrant, requestGrant, scope);
      recordServiceExecutionDispatch(state, { scope });
    });
  }
  async recordServiceExecutionLaunch({ scope, receiptRef }) {
    scope = structuredClone(scope);
    const proof = await verifyServiceExecutionLaunch(
      this.ordinaryServiceLaunchAuthority,
      scope,
      receiptRef,
    );
    return this.journal.withTransaction((state) =>
      recordServiceExecutionLaunch(state, { scope, proof }),
    );
  }
  async quarantineServiceExecution(input) {
    input = structuredClone(input);
    return this.journal.withTransaction((state) =>
      quarantineServiceExecution(state, input),
    );
  }
  async completeServiceExecution({ scope, receiptRef }) {
    scope = structuredClone(scope);
    const proof = await verifySettlement(
      this.settlementAuthority,
      {
        purpose: "execution",
        resourceId: scope.resourceId,
        revision: scope.revision,
        execution: scope.execution,
      },
      receiptRef,
    );
    return this.journal.withTransaction((state) =>
      completeServiceExecution(state, { scope, proof }),
    );
  }
  async reconcileServiceExecution(input) {
    input = structuredClone(input);
    return reconcileServiceExecution(await this.journal.read(), input);
  }
  async collect() {
    return this.journal.withTransaction((state) =>
      this.store.collect(dependencyRoots(state), {
        operations: state.operations,
      }),
    );
  }
}

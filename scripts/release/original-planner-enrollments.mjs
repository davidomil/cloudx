import path from "node:path";
import { createHash } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { credentialFileEffect } from "./credential-file-effect.mjs";
import { OriginalCredentialProgram, readCredentialEvidence } from "./original-credential-program.mjs";
import { findOperationByDigest } from "./journal.mjs";
import { assertPlannerLedger, plannerLimits, readPlannerCommand, readPlannerSource, reservePlannerAllocation, sealPlannerAllocation } from "./planner-executions.mjs";

const original = Symbol("original planner preparation");
const preparations = new WeakSet();
const same = (left, right) => left !== undefined && right !== undefined && canonicalJson(left) === canonicalJson(right);
const digest = value => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

export class OriginalPlannerPreparation {
  #registry;
  #description;

  constructor(token, registry, description) {
    assert(token === original && Object.getPrototypeOf(this) === OriginalPlannerPreparation.prototype, "Use the original parent planner preparation allocation.");
    this.#registry = registry;
    this.#description = structuredClone(description);
    preparations.add(this);
    Object.freeze(this);
  }

  static assertOriginal(value) {
    assert(preparations.has(value), "The exact original parent preparation is required; copied data is not authority.");
  }

  async qualificationInputs() {
    OriginalPlannerPreparation.assertOriginal(this);
    return this.#registry.readPreparationInputs(this, this.#description.preparationId);
  }
}

export class OriginalPlannerEnrollments {
  #owner;
  #sources = new Map();
  #preparations = new Map();

  constructor(owner) {
    assert(owner instanceof InstallationOwner && Object.getPrototypeOf(owner) === InstallationOwner.prototype,
      "The actual original installation planner owner is required.");
    this.#owner = owner;
  }

  #ledger(state, allocation) {
    this.#owner.plannerContext(this, state, allocation);
    const ledger = state.handoffs["planner-enrollments"] ?? { schema: 1, kind: "planner-enrollments", custody: allocation.hostInstanceId, allocations: [] };
    assertPlannerLedger(ledger, allocation.hostInstanceId);
    assert(ledger.allocations.every(entry => same(entry, entry.kind === "source" ? this.#sources.get(entry.id)?.record : this.#preparations.get(entry.id)?.record)),
      "Unknown, changed or inherited planner evidence cannot be adopted by this original owner.");
    return structuredClone(ledger);
  }

  reserveSource(state, allocation, writer, program) {
    const ledger = this.#ledger(state, allocation);
    reservePlannerAllocation(ledger, { id: writer.mutation.mutationId, kind: "source", stage: "reserved", proof: { writer, program: program.describe() } });
    state.handoffs["planner-enrollments"] = ledger;
  }

  async programFor(state, allocation, writer) {
    const ledger = this.#ledger(state, allocation);
    const source = this.#sources.get(writer.mutation.mutationId);
    const components = source ? [...new Set([...allocation.components, ...source.program.describe().components])].sort() : [];
    assert(source?.allocation === allocation && same(source.writer, writer) && !source.checkpoint &&
      ledger.allocations.some(entry => entry.id === writer.mutation.mutationId && same(entry, source.record)) &&
      same(state.leases[`planner-source-reservation:${writer.mutation.mutationId}`]?.components, components) &&
      same(state.leases[`planner-source-reservation:${writer.mutation.mutationId}`]?.consumer, writer),
    "The exact original pre-effect source reservation is required.");
    await source.program.assertCurrent();
    return source.program;
  }

  commitSourceReservation(state, allocation, writer) {
    this.#ledger(state, allocation);
    const leaseId = `planner-source-reservation:${writer.mutation.mutationId}`;
    const source = this.#sources.get(writer.mutation.mutationId);
    assert(source?.allocation === allocation && same(state.leases[leaseId]?.consumer, writer), "The original reserved source dependencies changed.");
    delete state.leases[leaseId];
  }

  rememberSource(allocation, writer, program) {
    assert(!this.#sources.has(writer.mutation.mutationId), "The original planner credential source cannot be replayed.");
    this.#sources.set(writer.mutation.mutationId, { allocation, writer: structuredClone(writer), program,
      record: { id: writer.mutation.mutationId, kind: "source", stage: "reserved", proof: { writer: structuredClone(writer), program: program.describe() },
        reservedBytes: plannerLimits.allocationBytes } });
  }

  retainSource(state, allocation, writer, checkpoint, account, components) {
    const source = this.#sources.get(writer.mutation.mutationId);
    const ledger = this.#ledger(state, allocation);
    assert(source && source.allocation === allocation && same(source.writer, writer) && !source.checkpoint &&
      ledger.allocations.some(entry => entry.id === writer.mutation.mutationId && entry.stage === "reserved" && same(entry.proof.writer, writer)),
    "The original fresh credential source custody is unavailable.");
    const leaseId = `planner-source:${writer.mutation.mutationId}`;
    assert(!state.leases[leaseId], "The original planner source already has retained roots.");
    source.descriptor = readPlannerSource({ kind: "owned-api-key-generation", providerId: "claude", accountId: writer.mutation.accountId,
      sourceId: `api-key-source:${writer.mutation.mutationId}`, principalId: `api-key-generation:${writer.mutation.mutationId}`,
      credentialRevision: writer.mutation.mutationId, sourceRevision: checkpoint.effectDigest, storeId: writer.mutation.storeId,
      lifecycleInstanceId: writer.mutation.lifecycleInstanceId, lifecycleGeneration: String(allocation.generation), manifestDigest: allocation.manifestDigest });
    source.checkpoint = structuredClone(checkpoint);
    source.account = structuredClone(account);
    source.components = [...components];
    state.leases[leaseId] = { kind: "planner-source", components: [...components], consumer: structuredClone(source.descriptor) };
  }

  async #assertSource(state, source, published) {
    const context = this.#owner.plannerContext(this, state, source.allocation);
    assert(source.descriptor && source.checkpoint && same(state.leases[`planner-source:${source.descriptor.credentialRevision}`]?.consumer, source.descriptor) &&
      same(state.leases[`planner-source:${source.descriptor.credentialRevision}`]?.components, source.components), "Original planner source roots or generation changed.");
    await source.program.assertCurrent();
    const evidence = await readCredentialEvidence(path.join(context.dataDir, "agent-accounts.json"), 1024 * 1024);
    let document;
    try { document = JSON.parse(evidence.bytes.toString("utf8")); } catch { throw new Error("The original planner account document is invalid."); }
    assert(same(document.credentialWriterOwner, { storeId: source.descriptor.storeId, lifecycleInstanceId: source.descriptor.lifecycleInstanceId,
      lifecycleGeneration: source.descriptor.lifecycleGeneration }) && Array.isArray(document.accounts) && Array.isArray(document.credentialWriters),
    "Original planner account document ownership changed.");
    const pending = document.credentialWriters.find(writer => writer.id === source.descriptor.credentialRevision);
    assert(published ? !document.credentialWriters.some(writer => writer.accountId === source.descriptor.accountId) &&
      same(document.accounts.find(account => account.id === source.descriptor.accountId), source.account) :
      pending?.status === "active" && pending.storeId === source.descriptor.storeId &&
      same(pending.pendingAccount, source.account) && !document.accounts.some(account => account.id === source.descriptor.accountId),
    "Original planner source requires its exact original account publication and joined writers.");
    assert(await credentialFileEffect(path.join(context.dataDir, "agent-accounts", "claude", source.descriptor.accountId)) === source.descriptor.sourceRevision,
      "The original planner credential source changed; retain its roots.");
    return { context, document };
  }

  async dispatch(allocation, value) {
    const command = readPlannerCommand(value);
    const state = await this.#owner.journal.read();
    const ledger = this.#ledger(state, allocation);
    if (command.kind === "reserve-planner-source") {
      const context = this.#owner.plannerContext(this, state, allocation);
      assert(command.mutation.lifecycleInstanceId === context.instanceId, "Original source reservation requires its actual lifecycle instance.");
      const writer = { kind: "owned-credential-mutation", mutation: command.mutation, before: command.before,
        allocationDigest: allocation.allocationDigest,
        role: { operationId: allocation.operationId, role: allocation.role, allocationId: allocation.allocationId }, execution: context.execution };
      const origin = findOperationByDigest(state, allocation.manifestDigest);
      const program = await OriginalCredentialProgram.fromSelection(this.#owner.store, origin.manifest, allocation.manifestDigest, "claude");
      await this.#owner.journal.withTransaction(current => {
        assert(same(this.#ledger(current, allocation), ledger), "Original planner reservation changed before its pre-effect checkpoint.");
        this.reserveSource(current, allocation, writer, program);
        const components = [...new Set([...allocation.components, ...program.describe().components])].sort();
        assert(components.length <= 256, "Original planner source dependency capacity is exhausted.");
        current.leases[`planner-source-reservation:${command.mutation.mutationId}`] = { kind: "planner-source-reservation", components, consumer: writer };
      });
      this.rememberSource(allocation, writer, program);
      return { stage: "source-reserved", mutationId: command.mutation.mutationId };
    }
    const mutationId = command.kind === "publish-planner-source" ? command.mutationId : command.source.credentialRevision;
    const source = this.#sources.get(mutationId);
    assert(source?.allocation === allocation, "Only this original lifecycle's private fresh source may enroll; serialized adoption is refused.");
    const { context, document } = await this.#assertSource(state, source, command.kind !== "publish-planner-source");
    if (command.kind === "publish-planner-source") {
      assert(!source.published && digest(document) === command.documentDigest &&
        same(state.consumedSettlements[mutationId]?.checkpoint, source.checkpoint), "The exact original fresh source checkpoint is required.");
      sealPlannerAllocation(ledger, mutationId, "source-retained", { source: source.descriptor, account: source.account,
        originalMutationId: mutationId, documentDigest: command.documentDigest });
      await this.#owner.journal.withTransaction(current => {
        this.#owner.plannerContext(this, current, allocation);
        assert(same(this.#ledger(current, allocation), this.#ledger(state, allocation)), "Original planner source ledger changed during publication.");
        current.handoffs["planner-enrollments"] = ledger;
      });
      source.published = true;
      source.record = structuredClone(ledger.allocations.find(entry => entry.id === mutationId));
      return { stage: "source-retained", source: structuredClone(source.descriptor) };
    }
    assert(source.published && same(command.source, source.descriptor) && command.execution.bootId === context.execution.bootId &&
      command.execution.pidNamespace === context.execution.pidNamespace && command.operation.model.startsWith("claude-"),
    "Original planner source, operation or request process identity changed.");
    assert(!ledger.allocations.some(entry => entry.kind === "preparation" && ["executionId", "taskId", "voiceRequestId", "attemptId"].some(key => {
      const prior = key === "executionId" ? entry.proof.execution?.executionId : entry.proof.execution?.owner?.[key];
      return prior === (key === "executionId" ? command.execution.executionId : command.execution.owner[key]);
    })), "The original planner request, task and attempt cannot be replayed.");
    const { kind: _kind, ...description } = command;
    reservePlannerAllocation(ledger, { id: command.preparationId, kind: "preparation", stage: "preparation-begun", proof: description });
    const preparation = new OriginalPlannerPreparation(original, this, description);
    await this.#owner.journal.withTransaction(current => {
      this.#owner.plannerContext(this, current, allocation);
      assert(same(this.#ledger(current, allocation), this.#ledger(state, allocation)), "Original planner admission changed during verification.");
      current.handoffs["planner-enrollments"] = ledger;
      current.leases[`planner-preparation:${command.preparationId}`] = { kind: "planner-preparation", components: [...source.components], consumer: description };
    });
    this.#preparations.set(command.preparationId, { preparation, description, source,
      record: structuredClone(ledger.allocations.find(entry => entry.id === command.preparationId)) });
    return { stage: "preparation-begun", ...structuredClone(description) };
  }

  async readPreparationInputs(preparation, id) {
    OriginalPlannerPreparation.assertOriginal(preparation);
    const entry = this.#preparations.get(id);
    assert(entry?.preparation === preparation, "The exact original preparation registry is required.");
    const state = await this.#owner.journal.read();
    this.#ledger(state, entry.source.allocation);
    await this.#assertSource(state, entry.source, true);
    assert(same(state.leases[`planner-preparation:${id}`]?.consumer, entry.description), "Original planner preparation custody changed.");
    return Object.freeze({ ...structuredClone(entry.description), program: entry.source.program.describe(), policyInputs: null, probe: "not-enrolled" });
  }
}

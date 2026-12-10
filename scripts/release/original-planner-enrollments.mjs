import path from "node:path";
import { createHash } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { credentialFileEffect } from "./credential-file-effect.mjs";
import { readCredentialEvidence } from "./original-credential-program.mjs";
import { OriginalMutationAllocations } from "./original-mutation-allocations.mjs";
import { readPlannerCommand, readPlannerSource } from "./planner-executions.mjs";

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

  qualificationInputs() {
    OriginalPlannerPreparation.assertOriginal(this);
    return this.#registry.readPreparationInputs(this, this.#description.preparationId);
  }
}

export class OriginalPlannerEnrollments {
  #owner;
  #allocations;
  #sources = new Map();
  #preparations = new Map();

  constructor(owner, allocations) {
    assert(owner instanceof InstallationOwner && Object.getPrototypeOf(owner) === InstallationOwner.prototype && allocations instanceof OriginalMutationAllocations,
      "The actual original installation planner owner and allocator are required.");
    owner.assertMutationAllocator(allocations);
    this.#owner = owner;
    this.#allocations = allocations;
  }

  reserveSource(state, role, writer, program, allocation) {
    this.#owner.plannerContext(this, state, role);
    assert(!this.#sources.has(writer.mutation.mutationId), "The original source producer is already enrolled.");
    const record = this.#allocations.record(state, role, allocation);
    assert(record.purpose === "planner-source" && record.stage === "reserved" && same(record.proof, { writer, program: program.describe() }),
      "The exact original pre-effect source reservation is required.");
    this.#sources.set(writer.mutation.mutationId, { role, writer: structuredClone(writer), program, allocation });
    const components = [...new Set([...role.components, ...program.describe().components])].sort();
    assert(components.length <= 256, "Original planner source dependency capacity is exhausted.");
    state.leases[`planner-source-reservation:${writer.mutation.mutationId}`] = { kind: "planner-source-reservation", components, consumer: writer };
  }

  commitSourceReservation(state, role, writer) {
    const source = this.#sources.get(writer.mutation.mutationId);
    assert(source?.role === role && same(source.writer, writer), "Original source reservation custody changed.");
    this.#allocations.record(state, role, source.allocation);
    const leaseId = `planner-source-reservation:${writer.mutation.mutationId}`;
    assert(same(state.leases[leaseId]?.consumer, writer), "The original reserved source dependencies changed.");
    delete state.leases[leaseId];
  }

  retainSource(state, role, writer, proof) {
    const source = this.#sources.get(writer.mutation.mutationId);
    assert(source?.role === role && same(source.writer, writer) && !source.checkpoint &&
      this.#allocations.record(state, role, source.allocation).stage === "reserved", "The original fresh source custody is unavailable.");
    const leaseId = `planner-source:${writer.mutation.mutationId}`;
    assert(!state.leases[leaseId], "The original planner source already has retained roots.");
    source.descriptor = readPlannerSource({ kind: "owned-api-key-generation", providerId: "claude", accountId: writer.mutation.accountId,
      sourceId: `api-key-source:${writer.mutation.mutationId}`, principalId: `api-key-generation:${writer.mutation.mutationId}`,
      credentialRevision: writer.mutation.mutationId, sourceRevision: proof.checkpoint.effectDigest, storeId: writer.mutation.storeId,
      lifecycleInstanceId: writer.mutation.lifecycleInstanceId, lifecycleGeneration: String(role.generation), manifestDigest: role.manifestDigest });
    source.checkpoint = structuredClone(proof.checkpoint);
    source.account = structuredClone(proof.pendingAccount);
    source.components = [...proof.components];
    source.originalProof = structuredClone(proof);
    this.#allocations.update(state, role, source.allocation, "reserved", { source: source.descriptor, account: source.account,
      originalProof: proof, program: source.program.describe() });
    state.leases[leaseId] = { kind: "planner-source", components: [...source.components], consumer: structuredClone(source.descriptor) };
    return source.allocation.describe();
  }

  async assertContinuation(state, role, proof) {
    const source = this.#sources.get(proof.writer.mutation.mutationId);
    assert(source?.role === role && source.published && same(source.allocation.describe(), proof.sourceAllocation) &&
      this.#allocations.record(state, role, source.allocation).stage === "source-retained" &&
      same(state.leases[`planner-source:${source.descriptor.credentialRevision}`]?.consumer, source.descriptor) &&
      same(state.leases[`planner-source:${source.descriptor.credentialRevision}`]?.components, source.components),
    "Continuing original source proof and dependency charges must remain pinned before credential retirement.");
    const { sourceAllocation: _sourceAllocation, ...originalProof } = proof;
    assert(same(originalProof, source.originalProof), "The original continuing source proof changed.");
    await source.program.assertCurrent();
    const context = this.#owner.plannerContext(this, state, role);
    assert(await credentialFileEffect(path.join(context.dataDir, "agent-accounts", "claude", source.descriptor.accountId)) === source.descriptor.sourceRevision,
      "The continuing source effect changed before original credential retirement.");
  }

  async #assertSource(state, source, published) {
    const context = this.#owner.plannerContext(this, state, source.role);
    this.#allocations.record(state, source.role, source.allocation);
    assert(source.descriptor && source.checkpoint && same(state.leases[`planner-source:${source.descriptor.credentialRevision}`]?.consumer, source.descriptor) &&
      same(state.leases[`planner-source:${source.descriptor.credentialRevision}`]?.components, source.components), "Original planner source roots or generation changed.");
    await source.program.assertCurrent();
    const evidence = await readCredentialEvidence(path.join(context.dataDir, "agent-accounts.json"), 1024 * 1024);
    const document = JSON.parse(evidence.bytes.toString("utf8"));
    assert(same(document.credentialWriterOwner, { storeId: source.descriptor.storeId, lifecycleInstanceId: source.descriptor.lifecycleInstanceId,
      lifecycleGeneration: source.descriptor.lifecycleGeneration }) && Array.isArray(document.accounts) && Array.isArray(document.credentialWriters),
    "Original planner account document ownership changed.");
    const pending = document.credentialWriters.find(writer => writer.id === source.descriptor.credentialRevision);
    assert(published ? !document.credentialWriters.some(writer => writer.accountId === source.descriptor.accountId) &&
      !(document.credentialRetirements ?? []).some(entry => entry.id === source.descriptor.credentialRevision) &&
      same(document.accounts.find(account => account.id === source.descriptor.accountId), source.account) :
      pending?.status === "active" && pending.storeId === source.descriptor.storeId &&
      same(pending.pendingAccount, source.account) && !document.accounts.some(account => account.id === source.descriptor.accountId),
    "Original planner source requires its exact original account publication and joined writers.");
    assert(await credentialFileEffect(path.join(context.dataDir, "agent-accounts", "claude", source.descriptor.accountId)) === source.descriptor.sourceRevision,
      "The original planner credential source changed; retain its roots.");
    return { context, document };
  }

  async dispatch(role, value) {
    const command = readPlannerCommand(value);
    const state = await this.#owner.journal.read();
    const mutationId = command.kind === "publish-planner-source" ? command.mutationId : command.source.credentialRevision;
    const source = this.#sources.get(mutationId);
    assert(source?.role === role, "Only this original lifecycle's private fresh source may enroll; serialized adoption is refused.");
    const { context, document } = await this.#assertSource(state, source, command.kind !== "publish-planner-source");
    if (command.kind === "publish-planner-source") {
      assert(!source.published && digest(document) === command.documentDigest && same(source.originalProof.checkpoint, source.checkpoint),
        "The exact original fresh source checkpoint is required.");
      await this.#owner.journal.withTransaction(current => {
        const record = this.#allocations.record(current, role, source.allocation);
        assert(record.stage === "reserved", "The original source publication was already consumed.");
        this.#allocations.update(current, role, source.allocation, "source-retained", record.proof, true);
      });
      source.published = true;
      return { stage: "source-retained", source: structuredClone(source.descriptor) };
    }
    assert(source.published && same(command.source, source.descriptor) && command.execution.bootId === context.execution.bootId &&
      command.execution.pidNamespace === context.execution.pidNamespace && command.operation.model.startsWith("claude-"),
    "Original planner source, operation or request process identity changed.");
    assert(![...this.#preparations.values()].some(entry => ["executionId", "taskId", "voiceRequestId", "attemptId"].some(key => {
      const prior = key === "executionId" ? entry.description.execution.executionId : entry.description.execution.owner[key];
      return prior === (key === "executionId" ? command.execution.executionId : command.execution.owner[key]);
    })), "The original planner request, task and attempt cannot be replayed.");
    const { kind: _kind, ...description } = command;
    const preparation = new OriginalPlannerPreparation(original, this, description);
    const allocation = await this.#owner.journal.withTransaction(current => {
      this.#owner.plannerContext(this, current, role);
      const allocation = this.#allocations.reserve(current, role, "planner-preparation", description);
      this.#allocations.update(current, role, allocation, "preparation-begun", description);
      current.leases[`planner-preparation:${command.preparationId}`] = { kind: "planner-preparation", components: [...source.components], consumer: description };
      return allocation;
    });
    this.#preparations.set(command.preparationId, { preparation, description, source, allocation });
    return { stage: "preparation-begun", ...structuredClone(description) };
  }

  async readPreparationInputs(preparation, id) {
    OriginalPlannerPreparation.assertOriginal(preparation);
    const entry = this.#preparations.get(id);
    assert(entry?.preparation === preparation, "The exact original preparation registry is required.");
    const state = await this.#owner.journal.read();
    this.#allocations.record(state, entry.source.role, entry.allocation);
    await this.#assertSource(state, entry.source, true);
    assert(same(state.leases[`planner-preparation:${id}`]?.consumer, entry.description), "Original planner preparation custody changed.");
    return Object.freeze({ ...structuredClone(entry.description), program: entry.source.program.describe(), policyInputs: null, probe: "not-enrolled" });
  }
}

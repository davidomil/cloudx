import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { readCredentialEvidence } from "./original-credential-program.mjs";
import { assertMutationLedger, mutationMetadataBytes, reserveMutationAllocation, updateMutationAllocation, removeMutationAllocation } from "./mutation-allocation-ledger.mjs";

const original = Symbol("original mutation allocation");
const allocations = new WeakSet();
const ledgerKey = "original-mutation-allocations";
const same = (left, right) => left !== undefined && right !== undefined && canonicalJson(left) === canonicalJson(right);
const identity = info => [info.dev, info.ino, info.uid, info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].map(String).join(":");
const digest = value => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

export class OriginalMutationAllocation {
  #registry;
  #description;

  constructor(token, registry, description) {
    assert(token === original && Object.getPrototypeOf(this) === OriginalMutationAllocation.prototype, "Use the original private mutation allocation.");
    this.#registry = registry;
    this.#description = structuredClone(description);
    allocations.add(this);
    Object.freeze(this);
  }

  describe() {
    assert(allocations.has(this), "Copied mutation data is not original allocation authority.");
    return structuredClone(this.#description);
  }

  assertRegistry(registry) {
    assert(allocations.has(this) && this.#registry === registry, "The exact private original mutation registry is required.");
  }
}

export class OriginalMutationAllocations {
  #owner;
  #mirror;
  #live = new Map();

  constructor(owner) {
    assert(owner instanceof InstallationOwner && Object.getPrototypeOf(owner) === InstallationOwner.prototype,
      "Use the actual original installation mutation owner.");
    owner.assertMutationAllocatorConstruction();
    this.#owner = owner;
  }

  read(state, role) {
    this.#owner.mutationAllocationContext(this, state, role);
    assert(!state.handoffs["account-credential-deletions"] && !state.handoffs["account-credential-mutations"] && !state.handoffs["planner-enrollments"] &&
      !Object.values(state.consumedSettlements).some(entry => entry?.purpose === "owned-credential-mutation"),
    "Unknown previous mutation evidence requires explicit original adoption; no compatibility path is available.");
    const ledger = state.handoffs[ledgerKey] ?? { schema: 1, kind: ledgerKey, custodyId: role.hostInstanceId, issuedThrough: "0", outstanding: [] };
    assert(this.#mirror || !state.handoffs[ledgerKey], "An inherited mutation scalar or ledger cannot reconstruct original allocation custody.");
    assertMutationLedger(ledger, role.hostInstanceId);
    assert((!this.#mirror || same(this.#mirror, ledger)) && ledger.outstanding.length === this.#live.size &&
      ledger.outstanding.every(entry => same(entry, this.#live.get(entry.allocation.sequence)?.record)),
    "Original outstanding mutation proof changed or lacks its private producer; adoption is refused.");
    return structuredClone(ledger);
  }

  #publish(state, ledger) {
    state.handoffs[ledgerKey] = ledger;
    this.#mirror = structuredClone(ledger);
  }

  reserve(state, role, purpose, proof) {
    return this.reserveAll(state, role, [{ purpose, proof }])[0];
  }

  reserveAll(state, role, requests) {
    const ledger = this.read(state, role);
    assert(Array.isArray(requests) && requests.length > 0 && requests.length <= 2, "Reserve the exact original mutation and its continuing source together.");
    const descriptions = requests.map(({ purpose, proof }) => reserveMutationAllocation(ledger, purpose, proof, randomUUID()));
    const issued = descriptions.map(description => new OriginalMutationAllocation(original, this, description));
    for (const allocation of issued) {
      const description = allocation.describe();
      this.#live.set(description.sequence, { allocation, record: structuredClone(ledger.outstanding.find(entry => same(entry.allocation, description))) });
    }
    this.#publish(state, ledger);
    return issued;
  }

  record(state, role, allocation) {
    assert(allocation instanceof OriginalMutationAllocation, "The private original allocation object is required.");
    allocation.assertRegistry(this);
    const description = allocation.describe();
    const ledger = this.read(state, role);
    assert(this.#live.get(description.sequence)?.allocation === allocation, "The original allocation ended or belongs to another producer; replay is refused.");
    const entry = ledger.outstanding.find(entry => same(entry.allocation, description));
    assert(entry, "The exact original allocation is no longer outstanding.");
    return entry;
  }

  update(state, role, allocation, stage, proof, seal = false, externalBytes = 0) {
    this.record(state, role, allocation);
    const ledger = this.read(state, role);
    updateMutationAllocation(ledger, allocation.describe(), stage, proof, seal, externalBytes);
    this.#live.get(allocation.describe().sequence).record = structuredClone(ledger.outstanding.find(entry => same(entry.allocation, allocation.describe())));
    this.#publish(state, ledger);
  }

  async #document(context, entry, documentDigest) {
    const directory = await fs.open(context.dataDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const before = await directory.stat({ bigint: true });
      assert(before.uid === BigInt(process.getuid()) && await fs.realpath(context.dataDir) === context.dataDir, "Original retirement data-directory ownership changed.");
      const file = `/proc/self/fd/${directory.fd}/agent-accounts.json`;
      const evidence = await readCredentialEvidence(file, 1024 * 1024);
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        assert(identity(await handle.stat({ bigint: true })) === evidence.identity, "Original retirement document changed before durable observation.");
        await handle.sync();
        assert(identity(await handle.stat({ bigint: true })) === evidence.identity, "Original retirement document changed during synchronization.");
      } finally { await handle.close(); }
      await directory.sync();
      const named = await fs.lstat(context.dataDir, { bigint: true });
      assert(named.dev === before.dev && named.ino === before.ino && identity(await fs.lstat(file, { bigint: true })) === evidence.identity,
        "Original retirement document or directory was replaced.");
      const document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(evidence.bytes));
      const { writer, checkpoint, pendingAccount } = entry.proof;
      const mutation = writer.mutation;
      const expected = { id: mutation.mutationId, allocation: entry.allocation, checkpoint, ...(pendingAccount ? { pendingAccount } : {}) };
      assert(digest(document) === documentDigest && same(document.credentialWriterOwner, {
        storeId: mutation.storeId, lifecycleInstanceId: mutation.lifecycleInstanceId, lifecycleGeneration: String(context.generation),
      }) && Array.isArray(document.credentialWriters) && Array.isArray(document.credentialRetirements) && Array.isArray(document.accounts) &&
        !document.credentialWriters.some(current => current.id === mutation.mutationId || current.accountId === mutation.accountId) &&
        !document.accounts.some(account => account.id === mutation.accountId) &&
        document.credentialRetirements.filter(current => current.id === mutation.mutationId).length === 1 &&
        same(document.credentialRetirements.find(current => current.id === mutation.mutationId), expected),
      "Original durable client retirement marker, hidden account or writer checkpoint is missing or changed.");
      assert(mutationMetadataBytes(expected) <= entry.reservedBytes, "Original client retirement proof escaped its reserved capacity.");
      return evidence.identity;
    } finally { await directory.close(); }
  }

  async retire(role, allocation, documentDigest) {
    const state = await this.#owner.journal.read();
    const entry = this.record(state, role, allocation);
    assert(entry.purpose === "credential-mutation" && entry.stage === "effect-settled", "Only a completed original credential producer can retire.");
    const context = this.#owner.mutationAllocationContext(this, state, role);
    await this.#owner.assertMutationContinuation(this, state, role, entry.proof);
    const documentIdentity = await this.#document({ ...context, generation: role.generation }, entry, documentDigest);
    const retiredLedger = await this.#owner.journal.withTransaction(async current => {
      const actual = this.record(current, role, allocation);
      assert(same(actual, entry), "Original settled mutation proof changed before retirement.");
      await this.#owner.assertMutationContinuation(this, current, role, entry.proof);
      assert(await this.#document({ ...context, generation: role.generation }, entry, documentDigest) === documentIdentity,
        "Original durable client retirement document changed before commit.");
      const ledger = this.read(current, role);
      removeMutationAllocation(ledger, allocation.describe());
      const key = `account-authority:${entry.proof.writer.mutation.accountId}`;
      if (entry.proof.createdAuthority && same(current.handoffs[key], { kind: "conversation-context-authority", status: "blocked" })) delete current.handoffs[key];
      current.handoffs[ledgerKey] = ledger;
      return ledger;
    });
    this.#live.delete(allocation.describe().sequence);
    this.#mirror = structuredClone(retiredLedger);
  }
}

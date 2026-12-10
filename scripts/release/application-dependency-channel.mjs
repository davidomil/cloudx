import process from "node:process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assert, digestPattern } from "./manifest.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { assertRoleOwnership, assertRoleSelection } from "./role-launches.mjs";
import { readApplicationDependencyCommand } from "./application-dependencies.mjs";
import { credentialMutationKinds, readCredentialMutationResult } from "./credential-mutations.mjs";
import { plannerCommandKinds, readPlannerResult } from "./planner-executions.mjs";

const original = Symbol("original application dependency channel");
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const byteBudget = 65536;
let received = false;
const closed = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join() === [...keys].sort().join();

function boundedMessage(value) {
  const encoded = JSON.stringify(value);
  assert(typeof encoded === "string" && Buffer.byteLength(encoded) <= byteBudget,
    "Original application dependency message exceeds its byte budget.");
  const message = JSON.parse(encoded);
  assert(isDeepStrictEqual(message, value), "Original application dependency messages require exact JSON data.");
  return message;
}

function reservationResult(result, command) {
  assert(closed(result, ["leaseId", "components"]) && result.leaseId === command.receiver.leaseId &&
    Array.isArray(result.components) && result.components.length > 0 && result.components.length <= 256 &&
    result.components.every(component => typeof component === "string" && digestPattern.test(component)) &&
    new Set(result.components).size === result.components.length &&
    command.request.components.every(component => result.components.includes(component)),
  "Original application dependency reservation result lost its exact lease or complete request roots.");
  return result;
}

export class OriginalApplicationDependencyClient {
  #allocation;
  #journal;
  #send;
  #channel;
  #pid;
  #execution;
  #failure;
  #sequence = 0;
  #pending = new Map();
  #listeners;
  #credentialChannel;
  #credentialReserved = false;
  #plannerChannel;
  #plannerReserved = false;

  constructor(token, allocation) {
    assert(token === original, "Only the original native application dependency channel can construct this client.");
    assert(!received, "The original native process already received its application dependency client.");
    assert(allocation?.schema === 1 && allocation.role === "lifecycle" &&
      typeof allocation.installationRoot === "string" && allocation.installationRoot.startsWith("/") &&
      allocation.installationRoot === process.env.CLOUDX_RELEASE_ROOT &&
      typeof allocation.allocationId === "string" && uuid.test(allocation.allocationId) &&
      allocation.allocationId === process.env.CLOUDX_ROLE_ALLOCATION_ID &&
      typeof allocation.allocationDigest === "string" && digestPattern.test(allocation.allocationDigest),
    "The exact original lifecycle allocation and release environment are required.");
    this.#allocation = structuredClone(allocation);
    this.#journal = new ReleaseJournal(allocation.installationRoot);
    this.#send = process.send;
    this.#channel = process.channel;
    this.#pid = process.pid;
    this.#assertCurrent(false);
    this.#listeners = {
      message: (message, handle) => this.#receive(message, handle),
      error: error => this.#fail(error),
      disconnect: () => this.#fail(new Error("Original application dependency channel disconnected; retain all roots.")),
    };
    received = true;
    for (const [event, listener] of Object.entries(this.#listeners)) process.on(event, listener);
    Object.freeze(this);
  }

  static receive(allocation) {
    assert(arguments.length === 1, "Receive only the original lifecycle allocation, not a process or callback.");
    return new OriginalApplicationDependencyClient(original, allocation);
  }

  #assertCurrent(ownership = true) {
    if (this.#failure) throw this.#failure;
    const allocation = this.#allocation;
    assert(process.connected === true && typeof this.#send === "function" && process.send === this.#send &&
      this.#channel && process.channel === this.#channel && process.pid === this.#pid &&
      process.env.CLOUDX_RELEASE_ROOT === allocation.installationRoot &&
      process.env.CLOUDX_ROLE_ALLOCATION_ID === allocation.allocationId,
    "Original native application dependency IPC or allocation environment changed; retain all roots.");
    this.#journal.readExisting(state => {
      (ownership ? assertRoleOwnership : assertRoleSelection)(state, allocation, allocation.hostInstanceId);
      const stored = state.operations[allocation.operationId]?.roleLaunches?.lifecycle;
      const reference = { operationId: allocation.operationId, role: "lifecycle", allocationId: allocation.allocationId };
      const lease = state.leases[`role:${allocation.allocationId}`];
      assert(stored && !stored.custody && !allocation.custody &&
        ["dispatched", "live"].includes(stored.stage) &&
        (!ownership || stored.stage === "live" && stored.admission === "active") &&
        Object.keys(allocation).filter(key => key !== "stage").every(key => isDeepStrictEqual(stored[key], allocation[key])) &&
        isDeepStrictEqual(state.active?.runtimes?.lifecycle?.launchRef, reference) &&
        stored.execution?.pid === this.#pid &&
        isDeepStrictEqual(stored.execution.owner, { kind: "installation", hostInstanceId: allocation.hostInstanceId,
          operationId: allocation.operationId, attemptId: allocation.attempt }) &&
        lease?.kind === "role-launch" && lease.hostInstanceId === allocation.hostInstanceId &&
        isDeepStrictEqual(lease.consumer, reference) && isDeepStrictEqual(lease.components, allocation.components) &&
        (!this.#execution || isDeepStrictEqual(stored.execution, this.#execution)),
      "Original lifecycle allocation, execution, selection or host ownership changed; retain all roots.");
      this.#execution ??= structuredClone(stored.execution);
    });
  }

  async apply(value) {
    const command = readApplicationDependencyCommand(value);
    assert(!credentialMutationKinds.includes(command.kind), "Use the original one-use account credential channel, not generic command data.");
    assert(!plannerCommandKinds.includes(command.kind), "Use the original private planner channel, not generic command data.");
    return this.#apply(command);
  }

  reserveAccountCredentialMutations() {
    assert(!this.#credentialReserved, "The original account credential owner is already bound.");
    this.#credentialReserved = true;
    return Object.freeze({ claim: () => this.#claimAccountCredentialMutations() });
  }

  reservePlannerExecutions() {
    assert(!this.#plannerReserved, "The original planner execution owner is already bound.");
    this.#plannerReserved = true;
    return Object.freeze({ claim: () => {
      this.assertCurrent();
      assert(!this.#plannerChannel, "The original planner execution channel is already claimed.");
      const apply = (kind, value) => {
        const command = readApplicationDependencyCommand(value);
        assert(command.kind === kind, "Use the exact original planner command stage.");
        return this.#apply(command);
      };
      this.#plannerChannel = Object.freeze({
        publishSource: command => apply("publish-planner-source", command),
        beginPreparation: command => apply("begin-planner-preparation", command),
      });
      return this.#plannerChannel;
    } });
  }

  #claimAccountCredentialMutations() {
    this.assertCurrent();
    assert(!this.#credentialChannel, "The original account credential channel is already claimed.");
    const apply = (kind, command) => {
      const originalCommand = readApplicationDependencyCommand(command);
      assert(originalCommand.kind === kind, "Use the exact original credential mutation stage.");
      return this.#apply(originalCommand);
    };
    this.#credentialChannel = Object.freeze({
      reserve: command => apply("reserve-credential-mutation", command),
      begin: command => apply("begin-credential-mutation", command),
      reserveExecution: command => apply("reserve-credential-execution", command),
      completeExecution: command => apply("complete-credential-execution", command),
      settle: command => apply("settle-credential-mutation", command),
      retire: command => apply("retire-credential-mutation", command),
    });
    return this.#credentialChannel;
  }

  async #apply(command) {
    if (this.#failure) throw this.#failure;
    assert(command.kind !== "cancel-unstarted-session",
      "Remote unstarted-session cancellation has no local effect-exclusion primitive; retain all roots.");
    try { this.#assertCurrent(); }
    catch (error) { this.#fail(error); throw this.#failure; }
    assert(this.#pending.size < 1024, "Original application dependency pending request budget is exhausted.");
    assert(Number.isSafeInteger(this.#sequence + 1), "Original application dependency sequence is exhausted.");
    const requestId = randomUUID();
    assert(typeof requestId === "string" && uuid.test(requestId), "An original application dependency request UUID is required.");
    const message = boundedMessage({ type: "cloudx-application-dependencies", allocationDigest: this.#allocation.allocationDigest,
      sequence: this.#sequence + 1, requestId, command });
    this.#sequence = message.sequence;
    return new Promise((resolve, reject) => {
      const pending = { message, resolve, reject, sent: false, answered: false, dispatched: false };
      pending.deadline = setTimeout(() => this.#fail(new Error(
        "Original application dependency deadline expired after 10 seconds; retain all roots.")), 10_000);
      this.#pending.set(message.sequence, pending);
      try {
        this.#send.call(process, message, error => {
          if (this.#failure) return;
          if (error != null) return this.#fail(error);
          if (pending.sent) return this.#fail(new Error("Duplicate original application dependency send callback."));
          pending.sent = true;
          this.#complete(pending);
        });
        pending.dispatched = true;
        this.#complete(pending);
      } catch (error) { this.#fail(error); }
    });
  }

  assertCurrent() {
    try { this.#assertCurrent(); }
    catch (error) { this.#fail(error); throw this.#failure; }
  }

  #receive(value, handle) {
    if (this.#failure || value?.type !== "cloudx-application-dependency-result") return;
    try {
      assert(handle === undefined || handle === null, "Original application dependency replies cannot transfer handles.");
      const message = boundedMessage(value);
      assert(closed(message, ["type", "allocationDigest", "sequence", "requestId", "ok", message.ok === true ? "result" : "error"]) &&
        message.allocationDigest === this.#allocation.allocationDigest &&
        Number.isSafeInteger(message.sequence) && message.sequence > 0 &&
        typeof message.requestId === "string" && uuid.test(message.requestId) && typeof message.ok === "boolean",
      "Malformed or foreign original application dependency reply.");
      const pending = this.#pending.get(message.sequence);
      assert(pending && !pending.answered && message.requestId === pending.message.requestId,
        "Wrong, late or duplicate original application dependency reply.");
      if (message.ok) {
        if (pending.message.command.kind === "reserve-session") reservationResult(message.result, pending.message.command);
        else if (credentialMutationKinds.includes(pending.message.command.kind)) {
          const result = readCredentialMutationResult(message.result, pending.message.command);
          assert(result.stage !== "reserved" || result.allocation.custodyId === this.#allocation.hostInstanceId,
            "The original credential reservation must belong to this exact parent custody.");
          assert(result.stage !== "begun" || result.program === null || result.program.manifestDigest === this.#allocation.manifestDigest,
            "The original credential program must belong to this exact received allocation manifest.");
        }
        else if (plannerCommandKinds.includes(pending.message.command.kind)) {
          const result = readPlannerResult(message.result, pending.message.command);
          assert(result.source.manifestDigest === this.#allocation.manifestDigest && result.source.lifecycleGeneration === String(this.#allocation.generation),
            "The original planner source must belong to this exact selected lifecycle allocation.");
        }
        else assert(message.result === null, "Original socket dependency result must encode undefined as null.");
      } else {
        assert(typeof message.error === "string" && message.error.length > 0 && Buffer.byteLength(message.error) <= 4096,
          "Original application dependency failure requires a bounded error string.");
      }
      this.#assertCurrent();
      pending.answered = true;
      pending.response = message;
      this.#complete(pending);
    } catch (error) { this.#fail(error); }
  }

  #complete(pending) {
    if (this.#failure || !pending.dispatched || !pending.sent || !pending.answered) return;
    try {
      this.#assertCurrent();
      if (!pending.response.ok) throw new Error(pending.response.error);
      clearTimeout(pending.deadline);
      this.#pending.delete(pending.message.sequence);
      pending.resolve(pending.message.command.kind === "receive-socket" ? undefined : pending.response.result);
    } catch (error) { this.#fail(error); }
  }

  #fail(reason) {
    if (this.#failure) return;
    this.#failure = reason instanceof Error ? reason : new Error("Original application dependency channel failed; retain all roots.", { cause: reason });
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.deadline);
      pending.reject(this.#failure);
    }
    this.#pending.clear();
    for (const [event, listener] of Object.entries(this.#listeners ?? {})) process.removeListener(event, listener);
  }
}

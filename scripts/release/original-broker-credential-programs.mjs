import process from "node:process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { assert, canonicalJson, manifestDigest } from "./manifest.mjs";
import { ReleaseJournal, findOperationByDigest } from "./journal.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { OriginalCredentialProgram, readCredentialEvidence } from "./original-credential-program.mjs";
import { observeManagedProcess } from "./managed-host-kernel-io.mjs";
import { assertRoleSelection, assertRoleOwnership } from "./role-launches.mjs";
import { isOriginalTerminalExecution } from "./attachment-custody.mjs";
import { readCredentialProgramDescription, readCredentialTerminalDispatch } from "./credential-mutations.mjs";
import { mutationLimits } from "./mutation-allocation-ledger.mjs";
import { ManagedRoleStartup } from "./managed-role-startup.mjs";
import { readManagedRoleScope } from "./managed-role-placement.mjs";

const original = Symbol("original broker credential source");
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const closed = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key) &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"));
const text = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const absolute = value => typeof value === "string" && value.length <= 16384 && !value.includes("\0") && path.isAbsolute(value) && path.normalize(value) === value;
const reference = allocation => ({ operationId: allocation.operationId, role: allocation.role, allocationId: allocation.allocationId });

function plainData(value, depth = 0) {
  if (depth > 16) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object") return false;
  const keys = Object.keys(value);
  if (keys.length > 4096 || !keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"))) return false;
  if (Array.isArray(value)) return Object.getPrototypeOf(value) === Array.prototype && keys.length === value.length &&
    Reflect.ownKeys(value).length === value.length + 1 && value.every(item => plainData(item, depth + 1));
  return Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === keys.length && keys.every(key => plainData(value[key], depth + 1));
}

export function isManagedCredentialSpawnOptions(value) {
  try {
    if (!plainData(value) || !closed(value, ["cwd", "cols", "rows", "sessionId", "execution", "managedCredential"]) || !absolute(value.cwd) || !text(value.sessionId) ||
      ![value.cols, value.rows].every(dimension => Number.isInteger(dimension) && dimension > 0 && dimension <= 10000) ||
      !closed(value.execution, ["executionId", "directory", "bootId", "pidNamespace"]) || !isOriginalTerminalExecution(value.execution) || !absolute(value.execution.directory) ||
      !closed(value.managedCredential, ["schema", "mutationId", "program"]) || value.managedCredential.schema !== 1 || !text(value.managedCredential.mutationId)) return false;
    readCredentialProgramDescription(value.managedCredential.program, "claude");
    return Buffer.byteLength(canonicalJson(value)) <= 65536;
  } catch { return false; }
}

function assertChannel(source) {
  if (!source.failure && !source.closed && process.connected && process.channel === source.channel && process.send === source.send &&
    process.pid === source.pid && process.ppid === source.parentPid && process.getuid() === source.uid && process.geteuid() === source.uid) return;
  source.failure ??= new Error("The original captured broker source channel, parent or identity changed; retain unknown work.");
  throw source.failure;
}

export class PendingBrokerCredentialPrograms {
  #source;
  #consumed = false;

  constructor(token, source) {
    assert(token === original && Object.getPrototypeOf(this) === PendingBrokerCredentialPrograms.prototype, "Use the original broker reception.");
    this.#source = source;
    Object.freeze(this);
  }

  static capture() {
    assert(process.platform === "linux" && process.connected && process.channel && typeof process.send === "function" && process.ppid > 1,
      "Broker source capture requires the actual original imported process IPC channel.");
    const source = { channel: process.channel, send: process.send, pid: process.pid, parentPid: process.ppid, uid: process.getuid(), closed: false };
    source.disconnected = () => { source.failure ??= new Error("Original broker parent disconnected."); };
    source.received = frame => {
      if (frame?.type !== "cloudx-role-start") return;
      try {
        assertChannel(source);
        assert(source.frame === undefined && plainData(frame) && Buffer.byteLength(canonicalJson(frame)) <= 1024 * 1024, "Original broker role-start frame is duplicate, invalid or oversized.");
        source.frame = frame;
        source.snapshot = structuredClone(frame);
      } catch (error) { source.failure ??= error; }
    };
    process.on("message", source.received);
    process.once("disconnect", source.disconnected);
    return new PendingBrokerCredentialPrograms(original, source);
  }

  async receive(frame, startup) {
    const source = this.#source;
    try {
      assertChannel(source);
      assert(arguments.length === 2 && Object.getPrototypeOf(startup) === ManagedRoleStartup.prototype,
        "The actual original managed startup source is required for B reception.");
      ManagedRoleStartup.prototype.assertBrokerReception.call(startup, this, frame);
      assert(!this.#consumed && source.frame === frame && source.snapshot && same(frame, source.snapshot), "Only the exact received original broker frame can activate this source.");
      this.#consumed = true;
      const { allocation, execution } = source.snapshot;
      assert(closed(source.snapshot, ["type", "allocation", "execution"]) && source.snapshot.type === "cloudx-role-start" && allocation?.schema === 1 &&
        allocation.role === "broker" && absolute(allocation.installationRoot) && execution?.pid === source.pid && execution.owner?.kind === "installation" &&
        execution.owner.hostInstanceId === allocation.hostInstanceId && execution.owner.operationId === allocation.operationId && execution.owner.attemptId === allocation.attempt,
      "The original captured frame is not this broker's installation execution.");
      const context = new OriginalBrokerCredentialPrograms(original, source, allocation, execution, startup);
      await context.initialize();
      return context;
    } catch (error) {
      source.failure ??= error;
      throw error;
    } finally { process.removeListener("message", source.received); }
  }

  close() {
    const source = this.#source;
    source.closed = true;
    process.removeListener("message", source.received);
    process.removeListener("disconnect", source.disconnected);
  }
}

export class OriginalBrokerCredentialPrograms {
  #source;
  #allocation;
  #execution;
  #journal;
  #store;
  #mutator;
  #facts;
  #prepared = new WeakMap();
  #startup;

  constructor(token, source, allocation, execution, startup) {
    assert(token === original && Object.getPrototypeOf(this) === OriginalBrokerCredentialPrograms.prototype, "Use the original captured broker source.");
    this.#source = source;
    this.#allocation = allocation;
    this.#execution = execution;
    this.#startup = startup;
    this.#journal = new ReleaseJournal(allocation.installationRoot);
    this.#store = new ArtifactStore({ root: path.join(allocation.installationRoot, "artifacts") });
    Object.freeze(this);
  }

  #sourceState(state, admitted = false) {
    try {
      assertChannel(this.#source);
      const allocation = this.#allocation;
      const row = state.handoffs["original-bootstrap"];
      const mutator = row?.mutator;
      assert(mutator && Number.isSafeInteger(mutator.epoch) && mutator.epoch >= 0 && mutator.identity?.hostInstanceId === allocation.hostInstanceId &&
        mutator.identity.pid === this.#source.parentPid && mutator.identity.pidNamespace === this.#execution.pidNamespace &&
        (!this.#mutator || same(mutator, this.#mutator)), "The original C mutator identity or epoch changed.");
      (admitted ? assertRoleOwnership : assertRoleSelection)(state, allocation, allocation.hostInstanceId);
      const stored = state.operations[allocation.operationId]?.roleLaunches?.broker;
      const placement = readManagedRoleScope(stored?.placement);
      const lease = state.leases[`role:${allocation.allocationId}`];
      assert(stored && placement.observation.scope.unit === `cloudx-role-broker-${allocation.allocationId}.scope` &&
        same(placement, allocation.placement) && !stored.custody && ["dispatched", "live"].includes(stored.stage) &&
        Object.keys(allocation).filter(key => key !== "stage").every(key => same(stored[key], allocation[key])) && same(stored.execution, this.#execution) &&
        lease?.kind === "role-launch" && lease.hostInstanceId === allocation.hostInstanceId && same(lease.consumer, reference(allocation)) && same(lease.components, allocation.components) &&
        (!admitted || stored.stage === "live" && stored.admission === "active"), "The original B allocation, execution, source lease or admission changed.");
      return { mutator, stored };
    } catch (error) {
      this.#source.failure ??= error;
      throw this.#source.failure;
    }
  }

  async #currentSource() {
    try {
      await ManagedRoleStartup.prototype.assertCurrent.call(this.#startup);
      const before = this.#journal.readExisting(state => structuredClone(this.#sourceState(state).mutator));
      const parent = await observeManagedProcess(this.#source.parentPid);
      const self = await observeManagedProcess(this.#source.pid);
      const parentIdentity = { ...parent };
      delete parentIdentity.parentPID;
      const facts = { parent: parentIdentity, self };
      assertChannel(this.#source);
      const after = this.#journal.readExisting(state => structuredClone(this.#sourceState(state).mutator));
      assert(same(before, after) && parent.pid === before.identity.pid && `${parent.bootId}:${parent.startTime}` === before.identity.processIdentity &&
        parent.pidNamespace === before.identity.pidNamespace && self.pid === this.#execution.pid && self.parentPID === parent.pid &&
        `${self.bootId}:${self.startTime}` === this.#execution.identity && self.bootId === this.#execution.bootId && self.pidNamespace === this.#execution.pidNamespace &&
        self.uid === this.#source.uid && parent.uid === self.uid && self.executable === this.#allocation.command && parent.bootId === self.bootId &&
        ["pidNamespace", "mountNamespace", "networkNamespace"].every(field => self[field] === parent[field]) &&
        (!this.#facts || same(facts, this.#facts)), "The actual original C/B parent, birth, UID or namespace changed.");
      await ManagedRoleStartup.prototype.assertCurrent.call(this.#startup);
      return { mutator: before, facts };
    } catch (error) {
      this.#source.failure ??= error;
      throw this.#source.failure;
    }
  }

  async initialize() {
    assert(!this.#mutator, "Original broker source activation cannot be replayed.");
    const before = await this.#currentSource();
    this.#mutator = before.mutator;
    this.#facts = before.facts;
    await this.#currentSource();
  }

  assertAllocation(allocation) {
    assert(this.#mutator && same(allocation, this.#allocation), "The exact captured original B allocation is required.");
    this.assertOriginal();
  }

  assertOriginal() {
    assert(this.#mutator, "The original broker source has not activated.");
    this.#journal.readExisting(state => this.#sourceState(state));
  }

  assertUnmanaged(options) {
    this.#journal.readExisting(state => {
      this.#sourceState(state, true);
      for (const lease of Object.values(state.leases)) for (const entry of lease.executions ?? []) {
        if (!["account-credential", "account-credential-reservation"].includes(lease.kind)) continue;
        assert(entry.binding?.directory !== options.execution?.directory && (!entry.terminal || entry.terminal.cwd !== options.cwd),
          "An enrolled credential execution requires its managed descriptor; ordinary terminal downgrade is forbidden.");
      }
    });
  }

  #enrollment(brokerInstanceId, command, args, options) {
    return this.#journal.readExisting(state => {
      const { stored } = this.#sourceState(state, true);
      const mutationId = options.managedCredential.mutationId;
      const lease = state.leases[`account-credential:${mutationId}`];
      const writer = lease?.consumer;
      assert(lease?.kind === "account-credential" && writer?.kind === "owned-credential-mutation" && writer.mutation?.mutationId === mutationId &&
        writer.mutation.purpose === "interactive-login" && writer.mutation.providerId === "claude" &&
        !state.consumedSettlements[mutationId] && same(state.handoffs[`account-authority:${writer.mutation.accountId}`]?.credentialWriter, writer),
      "The exact original active C credential writer lease is required.");
      const lifecycle = state.operations[writer.role?.operationId]?.roleLaunches?.lifecycle;
      const lifecycleLease = state.leases[`role:${lifecycle?.allocationId}`];
      assert(lifecycle && writer.role.role === "lifecycle" && same(writer.role, reference(lifecycle)) && !lifecycle.custody && lifecycle.stage === "live" && lifecycle.admission === "active" &&
        writer.allocationDigest === lifecycle.allocationDigest && writer.mutation.lifecycleInstanceId === lifecycle.receipt?.instanceId && same(writer.execution, lifecycle.execution) &&
        lifecycle.execution?.owner?.hostInstanceId === this.#allocation.hostInstanceId && lifecycle.execution.bootId === this.#execution.bootId && lifecycle.execution.pidNamespace === this.#execution.pidNamespace &&
        lifecycleLease?.kind === "role-launch" && lifecycleLease.hostInstanceId === this.#allocation.hostInstanceId && same(lifecycleLease.consumer, writer.role) && same(lifecycleLease.components, lifecycle.components),
      "The enrolled original L writer, execution and role lease changed.");
      assertRoleOwnership(state, lifecycle, this.#allocation.hostInstanceId);
      const entries = lease.executions.filter(entry => same(entry.binding, options.execution));
      assert(entries.length === 1 && entries[0].step === "interactive-login" && entries[0].stage === "reserved", "The exact pending original credential child is required.");
      const entry = entries[0], terminal = readCredentialTerminalDispatch(entry.terminal);
      assert(terminal.broker.instanceId === brokerInstanceId && stored.receipt?.instanceId === brokerInstanceId &&
        same(terminal.broker.reference, reference(this.#allocation)) && terminal.broker.allocationDigest === this.#allocation.allocationDigest &&
        terminal.sessionId === options.sessionId && terminal.cwd === options.cwd && same(terminal.program, options.managedCredential.program) && command === terminal.program.command &&
        same(terminal.args, args) && same(args, ["--settings", path.join(terminal.cwd, ".cloudx-account-policy/settings.json"), "auth", "login"]) &&
        terminal.program.components.every(digest => lease.components.includes(digest)), "The original enrolled B/program, fixed login intent or retained closure changed.");
      const operation = findOperationByDigest(state, terminal.program.manifestDigest);
      assert(operation && manifestDigest(operation.manifest) === terminal.program.manifestDigest, "The actual C-enrolled manifest bytes do not match its selected digest.");
      return structuredClone({ writer, entry, components: lease.components, lifecycle, lifecycleLease, manifest: operation.manifest });
    });
  }

  async prepare(brokerInstanceId, command, args, options) {
    assert(isManagedCredentialSpawnOptions(options), "A closed managed credential terminal descriptor is required.");
    options = structuredClone(options);
    args = [...args];
    await this.#currentSource();
    const snapshot = this.#enrollment(brokerInstanceId, command, args, options);
    const program = await OriginalCredentialProgram.fromSelection(this.#store, snapshot.manifest, snapshot.entry.terminal.program.manifestDigest, "claude");
    assert(same(program.describe(), snapshot.entry.terminal.program), "The actual verified program differs from the C-enrolled description.");
    const prepared = { brokerInstanceId, command, args, options, snapshot };
    await this.#environment(prepared);
    await this.#currentSource();
    assert(same(snapshot, this.#enrollment(brokerInstanceId, command, args, options)), "Original credential enrollment changed during program verification.");
    this.#prepared.set(program, prepared);
    return program;
  }

  async #environment(prepared) {
    const { binding, terminal } = prepared.snapshot.entry;
    assert(await fs.realpath(binding.directory) === binding.directory, "Original credential directory cannot contain links.");
    const directory = await fs.open(binding.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const expected = terminal.directoryIdentity;
      const assertDirectory = info => assert(info.isDirectory() && String(info.dev) === expected.device && String(info.ino) === expected.inode &&
        Number(info.uid) === expected.uid && expected.uid === this.#source.uid && Number(info.mode & 0o7777n) === expected.mode && expected.mode === 0o700,
      "The original private credential execution directory changed.");
      assertDirectory(await directory.stat({ bigint: true }));
      assertDirectory(await fs.lstat(binding.directory, { bigint: true }));
      const file = `/proc/self/fd/${directory.fd}/launch-environment.json`;
      const assertFile = info => {
        const current = { device: String(info.dev), inode: String(info.ino), uid: Number(info.uid), mode: Number(info.mode & 0o7777n),
          size: String(info.size), mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs) };
        assert(info.isFile() && info.nlink === 1n && same(current, terminal.environmentFile.identity) && current.uid === this.#source.uid && current.mode === 0o600,
          "The original private launch-environment identity changed.");
      };
      assertFile(await fs.lstat(file, { bigint: true }));
      const evidence = await readCredentialEvidence(file, mutationLimits.allocationBytes);
      let data;
      try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(evidence.bytes)); }
      catch { throw new Error("The original private launch environment is not valid bounded JSON."); }
      const { isManagedProgramEnvironment } = await import("./managed-program-environment.mjs");
      assert(closed(data, ["schema", "environment"]) && data.schema === 1 && isManagedProgramEnvironment(data.environment),
        "The original sealed launch environment violates its managed loader/import contract.");
      assertFile(await fs.lstat(file, { bigint: true }));
      assertDirectory(await directory.stat({ bigint: true }));
      assertDirectory(await fs.lstat(binding.directory, { bigint: true }));
      assert(await fs.realpath(binding.directory) === binding.directory, "The original credential directory acquired a link during observation.");
      return structuredClone(data.environment);
    } finally { await directory.close(); }
  }

  async assertCurrent(program) {
    const prepared = this.#prepared.get(program);
    assert(prepared, "Only this broker's exact privately prepared original program may proceed.");
    await this.#currentSource();
    assert(same(prepared.snapshot, this.#enrollment(prepared.brokerInstanceId, prepared.command, prepared.args, prepared.options)), "The relevant original credential enrollment changed.");
    await program.assertCurrent();
    await this.#environment(prepared);
    await this.#currentSource();
    assert(same(prepared.snapshot, this.#enrollment(prepared.brokerInstanceId, prepared.command, prepared.args, prepared.options)), "Original credential enrollment changed during runtime recheck.");
  }

  async launchEnvironment(program) {
    await this.assertCurrent(program);
    const environment = await this.#environment(this.#prepared.get(program));
    await this.assertCurrent(program);
    return environment;
  }
}

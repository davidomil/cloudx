import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { assertOriginalChild } from "./original-child.mjs";
import { ManagedHostNativeBridge } from "./managed-host-bridge.mjs";
import { managedControlGroup, managedHostKernelIO } from "./managed-host-kernel-io.mjs";

const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const invocation = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value) && !/^0+$/.test(value);
const birthFields = ["pid", "uid", "bootId", "startTime", "controlGroup", "executable", "pidNamespace", "mountNamespace", "networkNamespace"];
const independent = (left, right) => left !== right && !left.startsWith(right + "/") && !right.startsWith(left + "/");
const selfFields = ["pid", "parentPID", "uid", "bootId", "startTime", "controlGroup", "executable", "pidNamespace", "mountNamespace", "networkNamespace"];
const closed = (value, fields) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).length === fields.length && fields.every(field =>
    Object.hasOwn(value, field) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, field), "value"));
const processID = value => Number.isSafeInteger(value) && value > 1 && value <= 2147483647;
const userID = value => Number.isSafeInteger(value) && value > 0 && value < 4294967295;
const decimal = value => typeof value === "string" && /^(?:0|[1-9]\d{0,19})$/.test(value);
const positiveDecimal = value => decimal(value) && value !== "0";
const executable = value => typeof value === "string" && value.length <= 4096 && !/[\0\r\n]/.test(value) &&
  path.isAbsolute(value) && path.normalize(value) === value;
const group = value => managedControlGroup(value) && value !== "/";

function assertProcessMetadata(value) {
  assert(closed(value, selfFields) && processID(value.pid) && processID(value.parentPID) && userID(value.uid) &&
    uuid(value.bootId) && positiveDecimal(value.startTime) && group(value.controlGroup) && executable(value.executable) &&
    ["pid", "mnt", "net"].every((kind, index) => {
      const namespace = value[["pidNamespace", "mountNamespace", "networkNamespace"][index]];
      return typeof namespace === "string" && namespace.length <= 64 && new RegExp(`^${kind}:\\[[1-9]\\d*\\]$`).test(namespace);
    }), "Managed role process metadata must contain complete bounded original kernel facts.");
}

export function readManagedRoleScope(value) {
  assert(closed(value, ["kind", "observation"]) && value.kind === "managed-role-scope" &&
    closed(value.observation, ["host", "execution", "scope"]), "A closed managed role scope metadata record is required.");
  const { host, execution, scope } = value.observation;
  assert(closed(host, ["self", "manager", "unit"]), "Managed role metadata requires its full C service observation.");
  assertProcessMetadata(host.self);
  assertProcessMetadata(execution);
  const { self, manager, unit } = host;
  assert(closed(manager, ["pid", "uid", "uniqueName", "version", "startTime", "executable"]) &&
    processID(manager.pid) && manager.pid !== self.pid && manager.uid === self.uid &&
    typeof manager.uniqueName === "string" && /^:\d+\.\d+$/.test(manager.uniqueName) && manager.uniqueName.length <= 128 &&
    typeof manager.version === "string" && manager.version.length <= 128 && !/[\x00-\x1f\x7f]/.test(manager.version) &&
    Number.parseInt(manager.version, 10) >= 259 && positiveDecimal(manager.startTime) && executable(manager.executable),
  "Managed role metadata requires the original complete manager identity.");
  assert(closed(unit, ["id", "invocationId", "controlGroup", "activeState", "subState", "notifyAccess", "mainPID"]) &&
    typeof unit.id === "string" && unit.id.length <= 255 && /^[A-Za-z0-9_.@:-]+\.service$/.test(unit.id) &&
    invocation(unit.invocationId) && unit.controlGroup === self.controlGroup && unit.mainPID === self.pid && unit.notifyAccess === "main" &&
    ((unit.activeState === "activating" && unit.subState === "start") || (unit.activeState === "active" && unit.subState === "running")),
  "Managed role metadata requires its original C MainPID and supported service phase.");
  assert(closed(scope, ["unit", "invocationId", "controlGroup", "activeState", "subState", "killMode", "sendSIGKILL", "device", "inode"]) &&
    typeof scope.unit === "string" && /^cloudx-role-(?:web|lifecycle|broker)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.scope$/.test(scope.unit) &&
    invocation(scope.invocationId) && group(scope.controlGroup) && independent(scope.controlGroup, unit.controlGroup) &&
    scope.activeState === "active" && scope.subState === "running" && scope.killMode === "control-group" && scope.sendSIGKILL === true &&
    decimal(scope.device) && positiveDecimal(scope.inode), "Managed role metadata requires the complete independent original scope.");
  assert(execution.pid !== self.pid && execution.pid !== manager.pid && execution.parentPID === self.pid &&
    execution.uid === self.uid && execution.bootId === self.bootId && execution.controlGroup === scope.controlGroup &&
    ["pidNamespace", "mountNamespace", "networkNamespace"].every(field => execution[field] === self[field]) &&
    Buffer.byteLength(canonicalJson(value)) <= 65536, "Managed role metadata does not bind the original C and child kernel identities.");
  return structuredClone(value);
}

class RetainedRoleDirectory {
  #filesystem;
  #handle;
  #directory;
  #identity;
  constructor(filesystem) { this.#filesystem = filesystem; }

  async retain(scope) {
    this.#directory = `/sys/fs/cgroup${scope.controlGroup}`;
    this.#identity = { device: scope.device, inode: scope.inode };
    assert(await this.#filesystem.realpath(this.#directory) === this.#directory,
      "Managed role cgroup directory must be canonical.");
    this.#handle = await this.#filesystem.open(this.#directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    await this.assertCurrent();
  }

  async #read(name) {
    const handle = await this.#filesystem.open(`/proc/self/fd/${this.#handle.fd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      assert((await handle.stat()).isFile(), "Managed role inventory must be a regular cgroup file.");
      const bytes = Buffer.alloc(8193);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      assert(length > 0 && length <= 8192, "Managed role initial inventory exceeds its explicit bound.");
      return bytes.subarray(0, length).toString("utf8");
    } finally { await handle.close(); }
  }

  async assertCurrent(initialPID) {
    const opened = await this.#handle.stat({ bigint: true });
    const current = await this.#filesystem.lstat(this.#directory, { bigint: true });
    assert(opened.isDirectory() && current.isDirectory() && opened.dev === current.dev && opened.ino === current.ino &&
      String(opened.dev) === this.#identity.device && String(opened.ino) === this.#identity.inode &&
      await this.#filesystem.realpath(this.#directory) === this.#directory &&
      (await this.#filesystem.statfs(this.#directory)).type === 0x63677270,
    "Original managed role cgroup directory identity or filesystem changed.");
    if (initialPID !== undefined) {
      const members = await this.#read("cgroup.procs");
      const statistics = await this.#read("cgroup.stat");
      assert(members === `${initialPID}\n` && /^nr_descendants 0$/m.test(statistics) &&
        /^nr_dying_descendants 0$/m.test(statistics),
      "Initial managed role scope must contain only its original child and no descendant cgroups.");
    }
    const after = await this.#filesystem.lstat(this.#directory, { bigint: true });
    assert(opened.dev === after.dev && opened.ino === after.ino,
      "Original managed role cgroup directory changed during observation.");
  }
}

export class ManagedRolePlacement {
  #bridge;
  #io;
  #filesystem;
  #records = new Map();
  #children = new WeakSet();
  #candidates = new WeakMap();
  #scopes = new WeakMap();

  constructor({ bridge = new ManagedHostNativeBridge(), io = managedHostKernelIO, filesystem = fs } = {}) {
    this.#bridge = bridge;
    this.#io = io;
    this.#filesystem = filesystem;
  }

  #live(record) {
    if (record.failure) throw record.failure.reason;
    assert(record.child.connected && record.child.exitCode === null && record.child.signalCode === null &&
      record.child.pid === record.pid && Number.isSafeInteger(record.pid) && record.pid > 0,
    "Original managed role IPC child ended, disconnected or changed.");
  }

  async #observeHost(read) {
    const before = await this.#io.observeProcess(process.pid);
    const observed = await read();
    const after = await this.#io.observeProcess(process.pid);
    const { self, manager, unit } = observed.host;
    assert(same(before, after) && same(self, after) && self.pid === process.pid &&
      self.uid === process.getuid() && self.uid === process.geteuid() &&
      Number.isSafeInteger(manager?.pid) && manager.pid > 1 && manager.uid === self.uid &&
      /^:\d+\.\d+$/.test(manager.uniqueName) && Number.parseInt(manager.version, 10) >= 259 &&
      /^[1-9]\d*$/.test(manager.startTime) && path.isAbsolute(manager.executable) &&
      /^[A-Za-z0-9_.@:-]+\.service$/.test(unit?.id) && invocation(unit.invocationId) &&
      unit.mainPID === self.pid && unit.notifyAccess === "main" &&
      managedControlGroup(unit.controlGroup) && unit.controlGroup === self.controlGroup &&
      ((unit.activeState === "activating" && unit.subState === "start") ||
        (unit.activeState === "active" && unit.subState === "running")),
    "Managed role placement requires C's actual service MainPID, original manager and kernel facts.");
    return observed;
  }

  #sameHost(record, host) {
    assert(birthFields.every(key => record.host.self[key] === host.self[key]) &&
      same(record.host.manager, host.manager) &&
      ["id", "invocationId", "controlGroup"].every(key => record.host.unit[key] === host.unit[key]),
    "Original managed role host birth, manager or service invocation changed.");
  }

  async #child(record) {
    this.#live(record);
    const observed = await this.#io.observeProcess(record.pid);
    assert(observed.parentPID === process.pid && observed.uid === record.host.self.uid &&
      observed.bootId === record.host.self.bootId && observed.executable === record.command &&
      ["pidNamespace", "mountNamespace", "networkNamespace"].every(key => observed[key] === record.host.self[key]) &&
      await this.#io.commandLine(record.pid) === [record.command, ...record.args, ""].join("\0") &&
      (!record.execution || same({ ...observed, controlGroup: record.execution.controlGroup }, record.execution)),
    "Original managed role child birth, parent, namespace, executable or command changed.");
    this.#live(record);
    return observed;
  }

  async retainChild(input) {
    assert(input && Reflect.ownKeys(input).sort().join() === "allocationDigest,allocationId,args,child,command,role" &&
      uuid(input.allocationId) && /^sha256:[a-f0-9]{64}$/.test(input.allocationDigest) &&
      ["web", "lifecycle", "broker"].includes(input.role) && typeof input.command === "string" &&
      path.isAbsolute(input.command) && !input.command.includes("\0") &&
      Array.isArray(input.args) && input.args.length > 0 && input.args.length <= 64 &&
      input.args.every(value => typeof value === "string" && !value.includes("\0")) &&
      input.args.join("\0").length <= 64 * 1024,
    "Managed role retention requires the exact closed original child and launch allocation.");
    assertOriginalChild(input.child);
    assert(!this.#records.has(input.allocationId) && !this.#children.has(input.child),
      "An original managed role child and allocation can be retained only once.");
    const record = { allocationId: input.allocationId, allocationDigest: input.allocationDigest, role: input.role,
      child: input.child, pid: input.child.pid, command: input.command, args: [...input.args],
      execution: null, host: null, scope: null, directory: null, started: false, failure: null };
    this.#records.set(record.allocationId, record);
    this.#children.add(record.child);
    const failed = reason => { record.failure ??= { reason }; };
    record.child.once("error", failed);
    record.child.once("exit", () => failed(new Error("Original managed role child exited.")));
    record.child.once("disconnect", () => failed(new Error("Original managed role IPC disconnected.")));
    try {
      this.#live(record);
      record.host = structuredClone((await this.#observeHost(async () => ({ host: await this.#bridge.observeService() }))).host);
      const before = await this.#child(record);
      assert(before.controlGroup === record.host.unit.controlGroup,
        "Original role must be retained in C's service before the placement gate.");
      record.execution = structuredClone(before);
      assert(same(before, await this.#child(record)), "Original role changed during child retention.");
      const candidate = Object.freeze({ id: randomUUID(), allocationId: record.allocationId, role: record.role });
      this.#candidates.set(candidate, record);
      return candidate;
    } catch (reason) { failed(reason); throw record.failure.reason; }
  }

  async assertRetained(candidate) {
    const record = this.#candidates.get(candidate);
    assert(record, "An opaque original retained managed role candidate is required.");
    if (record.failure) throw record.failure.reason;
    assert(!record.started, "Only the pending original role can be checked before its placement attempt.");
    try {
      const before = await this.#child(record);
      const observed = await this.#observeHost(async () => ({ host: await this.#bridge.observeService() }));
      this.#sameHost(record, observed.host);
      const after = await this.#child(record);
      assert(same(before, after) && before.controlGroup === observed.host.unit.controlGroup,
        "The original pending role left its retained service or changed before placement.");
      this.#live(record);
    } catch (reason) { record.failure ??= { reason }; throw record.failure.reason; }
  }

  #scope(record, observed) {
    this.#sameHost(record, observed.host);
    const scope = observed.scope;
    assert(scope && scope.unit === `cloudx-role-${record.role}-${record.allocationId}.scope` &&
      invocation(scope.invocationId) && managedControlGroup(scope.controlGroup) && scope.controlGroup !== "/" &&
      independent(scope.controlGroup, observed.host.unit.controlGroup) &&
      scope.activeState === "active" && scope.subState === "running" &&
      scope.killMode === "control-group" && scope.sendSIGKILL === true &&
      /^\d+$/.test(scope.device) && /^[1-9]\d*$/.test(scope.inode) &&
      (!record.scope || same(record.scope, scope)),
    "Independently observed original role scope invocation, kill policy or cgroup changed.");
  }

  async #join(record, initial) {
    const before = await this.#child(record);
    const read = () => this.#bridge.observeRoleScope({ allocationId: record.allocationId, role: record.role });
    const observed = await this.#observeHost(read);
    this.#scope(record, observed);
    assert(before.controlGroup === observed.scope.controlGroup, "Original role child is not inside the independently observed scope.");
    record.scope ??= structuredClone(observed.scope);
    if (initial) {
      record.directory = new RetainedRoleDirectory(this.#filesystem);
      await record.directory.retain(record.scope);
    }
    await record.directory.assertCurrent(initial ? record.pid : undefined);
    const after = await this.#observeHost(read);
    this.#scope(record, after);
    await record.directory.assertCurrent(initial ? record.pid : undefined);
    const execution = await this.#child(record);
    assert(same(before, execution), "Original managed role child changed during final manager observation.");
    this.#live(record);
    return structuredClone({ host: after.host, execution, scope: record.scope });
  }

  async acceptScope(candidate) {
    const record = this.#candidates.get(candidate);
    assert(record, "An opaque original retained managed role candidate is required.");
    if (record.failure) throw record.failure.reason;
    assert(!record.started, "Original managed role scope acceptance permits only one attempt.");
    record.started = true;
    try {
      await this.#join(record, true);
      const grant = Object.freeze({ id: randomUUID(), allocationId: record.allocationId, role: record.role });
      this.#scopes.set(grant, record);
      return grant;
    } catch (reason) { record.failure ??= { reason }; throw record.failure.reason; }
  }

  async assertCurrent(grant) {
    const record = this.#scopes.get(grant);
    assert(record, "An opaque original accepted managed role scope is required.");
    if (record.failure) throw record.failure.reason;
    try { return await this.#join(record, false); }
    catch (reason) { record.failure ??= { reason }; throw record.failure.reason; }
  }
}

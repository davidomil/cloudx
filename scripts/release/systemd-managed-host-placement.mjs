import path from "node:path";
import { randomUUID } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { assertOriginalChild } from "./original-child.mjs";
import { ManagedHostNativeBridge } from "./managed-host-bridge.mjs";
import { managedControlGroup, managedHostKernelIO } from "./managed-host-kernel-io.mjs";

const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const identity = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);

export class SystemdManagedHostPlacement {
  #coordinators = new WeakMap();
  #hosts = new WeakMap();
  #bridge;
  #io;
  #captured = false;

  constructor({ bridge = new ManagedHostNativeBridge(), io = managedHostKernelIO } = {}) {
    this.#bridge = bridge;
    this.#io = io;
  }

  async #observe() {
    const before = await this.#io.observeProcess(process.pid);
    const observed = await this.#bridge.observeService();
    const after = await this.#io.observeProcess(process.pid);
    const { self, manager, unit } = observed;
    assert(same(before, after) && same(self, after) && self.pid === process.pid && self.uid === process.getuid() &&
      self.uid === process.geteuid() && Number.isSafeInteger(manager?.pid) && manager.pid > 1 &&
      manager.pid === self.parentPID && manager.uid === self.uid && /^:\d+\.\d+$/.test(manager.uniqueName) &&
      /^\d+(?:\D|$)/.test(manager.version) && Number.parseInt(manager.version, 10) >= 259 && /^[1-9]\d*$/.test(manager.startTime) &&
      path.isAbsolute(manager.executable) && /^[A-Za-z0-9_.@:-]+\.service$/.test(unit?.id) &&
      /^[a-f0-9]{32}$/.test(unit.invocationId) && !/^0+$/.test(unit.invocationId) &&
      managedControlGroup(unit.controlGroup) && unit.controlGroup === self.controlGroup &&
      unit.activeState === "activating" && unit.subState === "start" &&
      Number.isSafeInteger(unit.mainPID) && unit.mainPID > 0,
    "Managed coordinator requires its actual original activating service, manager, executable and positive MainPID.");
    return structuredClone(observed);
  }

  async captureCoordinator(...args) {
    assert(args.length === 0, "Managed coordinator capture cannot accept caller process facts.");
    assert(!this.#captured, "Only one original managed coordinator capture is allowed.");
    this.#captured = true;
    const observed = await this.#observe();
    assert(observed.unit.mainPID === process.pid && observed.unit.notifyAccess === "all",
      "Only the actual original MainPID can begin a managed coordinator invocation.");
    const invocation = Object.freeze({ id: randomUUID(), unit: observed.unit.id, invocationId: observed.unit.invocationId });
    this.#coordinators.set(invocation, { observed, host: null, failure: null });
    return invocation;
  }

  async #current(invocation, host) {
    const record = this.#coordinators.get(invocation);
    assert(record, "An opaque original managed coordinator invocation is required.");
    if (record.failure) throw record.failure.reason;
    try {
      const observed = await this.#observe();
      const original = record.observed;
      assert(same(original.self, observed.self) && same(original.manager, observed.manager) &&
        ["id", "invocationId", "controlGroup"].every(key => original.unit[key] === observed.unit[key]) &&
        (host ? [process.pid, host.child.pid].includes(observed.unit.mainPID) : observed.unit.mainPID === process.pid) &&
        (host ? ["all", "main"].includes(observed.unit.notifyAccess) : observed.unit.notifyAccess === "all"),
      "Original managed coordinator process, manager or service invocation changed.");
      return observed;
    } catch (reason) { record.failure = { reason }; throw reason; }
  }

  assertCoordinator(invocation) { return this.#current(invocation); }

  async retainHost(coordinator, input) {
    assert(input && Object.keys(input).sort().join() === "args,child,command,transferId" && identity(input.transferId) &&
      typeof input.command === "string" && path.isAbsolute(input.command) &&
      Array.isArray(input.args) && input.args.length > 0 && input.args.length <= 64 &&
      input.args.every(value => typeof value === "string" && !value.includes("\0")) &&
      input.args.join("\0").length <= 64 * 1024, "Managed host launch requires exact original IPC child and closed launch intent.");
    const { child, command, transferId } = input;
    const args = [...input.args];
    assertOriginalChild(child);
    const observed = await this.#current(coordinator);
    const record = this.#coordinators.get(coordinator);
    assert(!record.host, "An original coordinator can retain only one host child.");
    record.host = { child };
    const invocation = Object.freeze({ id: randomUUID(), transferId, child,
      unit: observed.unit.id, invocationId: observed.unit.invocationId });
    const host = { coordinator, child, command, args, execution: null,
      accepted: false, failure: null };
    this.#hosts.set(invocation, host);
    await this.assertHost(invocation);
    return invocation;
  }

  async assertHost(invocation) {
    const host = this.#hosts.get(invocation);
    assert(host, "An opaque original managed host child invocation is required.");
    if (host.failure) throw host.failure.reason;
    try {
      assert(host.child.connected && host.child.exitCode === null && host.child.signalCode === null &&
        Number.isSafeInteger(host.child.pid) && host.child.pid > 0, "Original managed host IPC child ended or disconnected.");
      const before = await this.#io.observeProcess(host.child.pid);
      const service = await this.#current(host.coordinator, host);
      assert(before.parentPID === process.pid && before.uid === service.self.uid && before.bootId === service.self.bootId &&
        before.controlGroup === service.unit.controlGroup && before.executable === host.command &&
        ["pidNamespace", "mountNamespace", "networkNamespace"].every(key => before[key] === service.self[key]) &&
        await this.#io.commandLine(host.child.pid) === [host.command, ...host.args, ""].join("\0") &&
        (!host.execution || same(host.execution, before)) &&
        same(before, await this.#io.observeProcess(host.child.pid)) &&
        (!host.accepted || (service.unit.mainPID === host.child.pid && service.unit.notifyAccess === "main")),
      "Original managed child parent, executable, arguments, birth, namespace or service placement changed.");
      host.execution ??= before;
      return structuredClone(before);
    } catch (reason) { host.failure = { reason }; throw reason; }
  }

  async assertHostService(invocation) {
    await this.assertHost(invocation);
    const host = this.#hosts.get(invocation);
    try {
      const observed = await this.#current(host.coordinator, host);
      await this.assertHost(invocation);
      return observed;
    } catch (reason) { host.failure = { reason }; throw reason; }
  }

  async assertMainAccepted(invocation) {
    const execution = await this.assertHost(invocation);
    const host = this.#hosts.get(invocation);
    try {
      const observed = await this.#current(host.coordinator, host);
      assert(observed.unit.mainPID === execution.pid && observed.unit.notifyAccess === "main",
        "Managed host MainPID and notification restriction have not been accepted.");
      host.accepted = true;
      return await this.assertHost(invocation);
    } catch (reason) { host.failure = { reason }; throw reason; }
  }
}

import { randomUUID } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { ManagedHostNativeBridge } from "./managed-host-bridge.mjs";

const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const invocation = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value) && !/^0+$/.test(value);

export class NativeSelfScope {
  #bridge;
  #started = false;
  #failure;
  #scopes = new WeakMap();

  constructor({ bridge = new ManagedHostNativeBridge() } = {}) { this.#bridge = bridge; }

  #channel() {
    assert(process.connected && typeof process.send === "function", "Self scope startup requires actual original Node IPC.");
  }

  async enter(input) {
    assert(input && Reflect.ownKeys(input).sort().join() === "allocationId,role" && uuid(input.allocationId) &&
      ["web", "lifecycle", "broker"].includes(input.role), "Self scope requires a closed role allocation, not caller process facts.");
    const request = { allocationId: input.allocationId, role: input.role };
    if (this.#failure) throw this.#failure.reason;
    assert(!this.#started, "Self scope placement permits only one original attempt.");
    this.#started = true;
    try {
      this.#channel();
      const service = await this.#bridge.observeService();
      const { self, unit } = service;
      assert(self.pid === process.pid && self.parentPID === process.ppid && self.uid === process.getuid() &&
        unit.mainPID === process.ppid && unit.mainPID > 1 && unit.mainPID !== self.pid && unit.notifyAccess === "main" &&
        unit.controlGroup === self.controlGroup && invocation(unit.invocationId) &&
        ((unit.activeState === "activating" && unit.subState === "start") ||
          (unit.activeState === "active" && unit.subState === "running")),
      "Self scope placement requires its actual managed parent MainPID and original service.");
      this.#channel();
      const observed = await this.#bridge.placeSelfScope(request);
      const expectedUnit = `cloudx-role-${request.role}-${request.allocationId}.scope`;
      assert(observed?.self && observed.scope && observed.origin && same(observed.manager, service.manager) &&
        same({ ...observed.self, controlGroup: self.controlGroup }, self) &&
        observed.self.controlGroup === observed.scope.controlGroup && observed.scope.unit === expectedUnit &&
        invocation(observed.scope.invocationId) && observed.scope.activeState === "active" && observed.scope.subState === "running" &&
        observed.scope.killMode === "control-group" && observed.scope.sendSIGKILL === true &&
        /^\d+$/.test(observed.scope.device) && /^[1-9]\d*$/.test(observed.scope.inode) &&
        observed.origin.unit === unit.id && observed.origin.invocationId === unit.invocationId &&
        observed.origin.controlGroup === unit.controlGroup && observed.origin.parentPID === process.ppid &&
        /^[1-9]\d*$/.test(observed.origin.parentStartTime) &&
        observed.scope.controlGroup !== unit.controlGroup &&
        !observed.scope.controlGroup.startsWith(unit.controlGroup + "/") &&
        !unit.controlGroup.startsWith(observed.scope.controlGroup + "/"),
      "Original native self scope process, manager, origin or scope observation is foreign.");
      this.#channel();
      const grant = Object.freeze({ id: randomUUID(), ...request });
      this.#scopes.set(grant, structuredClone(observed));
      return grant;
    } catch (reason) { this.#failure = { reason }; throw reason; }
  }

  async assertCurrent(grant) {
    const original = this.#scopes.get(grant);
    assert(original, "An opaque original self scope grant is required; labels cannot reconstruct it.");
    if (this.#failure) throw this.#failure.reason;
    try {
      this.#channel();
      const observed = await this.#bridge.observeSelfScope();
      assert(same(original, observed) && observed.self.pid === process.pid && observed.self.parentPID === process.ppid,
        "Original self scope changed; keep its holds and refuse admission.");
      this.#channel();
      return structuredClone(observed);
    } catch (reason) { this.#failure = { reason }; throw reason; }
  }
}

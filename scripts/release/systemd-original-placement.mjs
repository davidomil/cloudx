import { assert, canonicalJson } from "./manifest.mjs";
import process from "node:process";
import path from "node:path";
import { spawnOriginalChild, assertOriginalChild } from "./original-child.mjs";
import { fields } from "./systemd-manager-io.mjs";
import { originalPlacementIO } from "./original-placement-io.mjs";

const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const within = (group, scope) =>
  group === scope || group.startsWith(`${scope}/`);
const installerAttempts = new WeakMap();

export class SystemdOriginalPlacement {
  #originalScopes = new WeakMap();
  #bootstrapInvocations = new WeakMap();
  #roleInvocations = new WeakMap();
  #roleChildren = new WeakSet();
  #installerInvocations = new WeakMap();
  #uid;
  constructor({ io = originalPlacementIO } = {}) {
    this.io = io;
  }
  #manager() {
    const uid = this.io.uid();
    assert(
      Number.isSafeInteger(uid) &&
        uid >= 0 &&
        (this.#uid === undefined || this.#uid === uid),
      "Original placement requires one unchanged effective user identity.",
    );
    this.#uid = uid;
    return uid === 0 ? "--system" : "--user";
  }
  async #busValue(method, name, pattern) {
    const value = (
      await this.io.exec("/usr/bin/busctl", [
        this.#manager(),
        "--allow-interactive-authorization=no",
        "call",
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
        method,
        "s",
        name,
      ])
    )
      .trim()
      .match(pattern);
    assert(value, "Original user-manager connection identity is unavailable.");
    return value[1];
  }
  async #managerNamespace() {
    if (this.#manager() === "--system")
      return this.io.readlink("/proc/1/ns/mnt");
    const nameOwner = () =>
      this.#busValue(
        "GetNameOwner",
        "org.freedesktop.systemd1",
        /^s "(:\d+\.\d+)"$/,
      );
    const connection = await nameOwner();
    const pid = Number(
      await this.#busValue(
        "GetConnectionUnixProcessID",
        connection,
        /^u ([1-9]\d*)$/,
      ),
    );
    const uid = Number(
      await this.#busValue("GetConnectionUnixUser", connection, /^u (\d+)$/),
    );
    assert(
      Number.isSafeInteger(pid) && pid <= 2147483647 && uid === this.#uid,
      "Original user manager must belong to this exact effective user.",
    );
    const processStart = async () => {
      const stat = await this.io.readFile(`/proc/${pid}/stat`);
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      assert(
        stat.startsWith(`${pid} (`) && /^\d+$/.test(start),
        "Original user-manager process start identity is unavailable.",
      );
      return start;
    };
    const start = await processStart();
    const namespace = await this.io.readlink(`/proc/${pid}/ns/mnt`);
    assert(
      (await processStart()) === start && (await nameOwner()) === connection,
      "Original user-manager process or bus ownership changed during namespace observation.",
    );
    return namespace;
  }
  async #actor(actor) {
    if (actor !== process) assertOriginalChild(actor);
    assert(
      Number.isSafeInteger(actor.pid) &&
        actor.pid > 0 &&
        (actor === process || (actor.connected && actor.exitCode == null)),
      "The original scope process is unavailable.",
    );
    return this.#execution(
      actor.pid,
      actor === process ? undefined : process.pid,
    );
  }
  async #execution(pid, expectedParent) {
    assert(
      Number.isSafeInteger(pid) && pid > 0,
      "An exact live process identity is required.",
    );
    const bootId = (
      await this.io.readFile("/proc/sys/kernel/random/boot_id")
    ).trim();
    const stat = await this.io.readFile(`/proc/${pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const start = fields[19];
    assert(
      /^[a-f0-9-]{36}$/.test(bootId) &&
        /^\d+$/.test(start) &&
        (expectedParent === undefined || Number(fields[1]) === expectedParent),
      "An original child start and parent identity are required for manager scope observation.",
    );
    const group = (await this.io.readFile(`/proc/${pid}/cgroup`))
      .trim()
      .split("\n");
    assert(
      group.length === 1 && group[0].startsWith("0::/"),
      "The original process requires one actual unified cgroup-v2 membership.",
    );
    const controlGroup = group[0].slice(3);
    assert(
      !controlGroup.includes("..") && !/\s|\0/.test(controlGroup),
      "Invalid original process cgroup.",
    );
    return {
      pid,
      processIdentity: `${bootId}:${start}`,
      pidNamespace: await this.io.readlink(`/proc/${pid}/ns/pid`),
      controlGroup,
    };
  }
  async #scopeUnit(name) {
    assert(
      typeof name === "string" &&
        /^[A-Za-z0-9@_.:\\-]{1,128}\.(?:scope|service)$/.test(name),
      "An exact original manager scope or service is required.",
    );
    const unit = fields(
      await this.io.exec("/usr/bin/systemctl", [
        this.#manager(),
        "show",
        name,
        "--property=LoadState",
        "--property=ActiveState",
        "--property=InvocationID",
        "--property=ControlGroup",
      ]),
    );
    assert(
      unit.LoadState === "loaded" &&
        unit.ActiveState === "active" &&
        /^[a-f0-9]{32}$/.test(unit.InvocationID) &&
        unit.ControlGroup?.startsWith("/") &&
        !unit.ControlGroup.includes("..") &&
        !/\s|\0/.test(unit.ControlGroup),
      "Original manager scope invocation is unavailable or unknown.",
    );
    return unit;
  }
  async captureOriginalScope(actor = process) {
    const execution = await this.#actor(actor);
    const unitName = execution.controlGroup
      .split("/")
      .findLast((part) => /\.(service|scope)$/.test(part));
    const unit = await this.#scopeUnit(unitName);
    assert(
      within(execution.controlGroup, unit.ControlGroup),
      "Original process is outside its observed manager scope.",
    );
    const scope = Object.freeze({
      unit: unitName,
      invocationId: unit.InvocationID,
      controlGroup: unit.ControlGroup,
      execution: Object.freeze(execution),
    });
    this.#originalScopes.set(scope, actor);
    await this.assertOriginalScope(scope);
    return scope;
  }
  async assertOriginalScope(scope) {
    const actor = this.#originalScopes.get(scope);
    assert(
      actor,
      "A reconstructed manager scope label is not an original stop-scope observation.",
    );
    assert(
      same(await this.#actor(actor), scope.execution),
      "Original stop-scope process identity or cgroup changed.",
    );
    const unit = await this.#scopeUnit(scope.unit);
    assert(
      unit.InvocationID === scope.invocationId &&
        unit.ControlGroup === scope.controlGroup,
      "The original manager stop scope was replaced.",
    );
  }
  async containInstaller(allocationId) {
    assert(
      arguments.length === 1 && typeof allocationId === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(allocationId),
      "Original installer containment requires its exact allocation identity.",
    );
    const previous = installerAttempts.get(process);
    if (previous)
      throw Object.assign(new Error("Original installer process placement cannot be replayed."), {
        installerInvocation: previous,
      });
    const invocation = {
      allocationId,
      unit: `cloudx-installer-${allocationId}.scope`,
      scope: null,
    };
    const original = { invocation, caller: null, scope: null, failure: null };
    installerAttempts.set(process, invocation);
    this.#installerInvocations.set(invocation, original);
    try {
      await this.#requireManager();
      original.caller = await this.captureOriginalScope();
      await this.assertOriginalScope(original.caller);
      await this.#placeProcess(process, invocation.unit, "CloudX original installation owner");
      const scope = await this.captureOriginalScope();
      const before = original.caller.execution;
      assert(
        scope.unit === invocation.unit &&
          scope.execution.pid === before.pid &&
          scope.execution.processIdentity === before.processIdentity &&
          scope.execution.pidNamespace === before.pidNamespace &&
          scope.execution.controlGroup === scope.controlGroup &&
          !within(scope.controlGroup, original.caller.controlGroup) &&
          !within(original.caller.controlGroup, scope.controlGroup),
        "The original installer process was not placed outside its caller termination scope.",
      );
      original.scope = scope;
      invocation.scope = scope;
      await this.assertInstallerInvocation(invocation);
      const members = await this.io.readFile(`/sys/fs/cgroup${scope.controlGroup}/cgroup.procs`);
      const statistics = await this.io.readFile(`/sys/fs/cgroup${scope.controlGroup}/cgroup.stat`);
      assert(
        members.trim() === String(process.pid) && /^nr_descendants 0$/m.test(statistics),
        "Original installer scope must initially contain only its exact owner and no descendant cgroups.",
      );
      await this.assertInstallerInvocation(invocation);
      return Object.freeze(invocation);
    } catch (reason) {
      original.failure ??= { reason };
      Object.freeze(invocation);
      const failure = reason instanceof Error ? reason : new Error("Original installer placement outcome is unknown.", { cause: reason });
      throw Object.assign(failure, { installerInvocation: invocation });
    }
  }
  async assertInstallerInvocation(invocation) {
    const original = this.#installerInvocations.get(invocation);
    assert(
      original && original.scope && original.scope === invocation.scope,
      "The exact original installer placement invocation is required.",
    );
    if (original.failure) throw original.failure.reason;
    try {
      await this.#requireManager();
      await this.assertOriginalScope(original.scope);
      const policy = fields(await this.io.exec("/usr/bin/systemctl", [
        this.#manager(), "show", invocation.unit, "--property=KillMode", "--property=SendSIGKILL",
      ]));
      assert(
        policy.KillMode === "control-group" && policy.SendSIGKILL === "yes",
        "Original installer scope requires control-group termination without weakened cleanup.",
      );
      const members = await this.io.readFile(`/sys/fs/cgroup${original.scope.controlGroup}/cgroup.procs`);
      assert(
        members.trim().split(/\s+/).includes(String(process.pid)),
        "Original installer process membership is unavailable.",
      );
      await this.assertOriginalScope(original.scope);
    } catch (reason) {
      original.failure ??= { reason };
      throw reason;
    }
  }
  async #requireManager() {
    assert(
      process.platform === "linux",
      "Original process placement requires Linux.",
    );
    const capabilities = fields(
      await this.io.exec("/usr/bin/systemctl", [
        this.#manager(),
        "show",
        "--property=Version",
      ]),
    );
    assert(
      Number.parseInt(capabilities.Version) >= 257 &&
        (await this.io.readlink("/proc/self/ns/mnt")) ===
          (await this.#managerNamespace()),
      "Original process placement requires systemd 257+ and the original manager mount namespace.",
    );
  }
  #placeProcess(actor, unit, description) {
    return this.io.exec("/usr/bin/busctl", [
      this.#manager(),
      "--allow-interactive-authorization=no",
      "call",
      "org.freedesktop.systemd1",
      "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager",
      "StartTransientUnit",
      "ssa(sv)a(sa(sv))",
      unit,
      "fail",
      "3",
      "PIDs",
      "au",
      "1",
      String(actor.pid),
      "Slice",
      "s",
      this.#manager() === "--system" ? "system.slice" : "app.slice",
      "Description",
      "s",
      description,
      "0",
    ]);
  }
  async observeRoleScope(scope) {
    const expected = structuredClone(scope);
    assert(
      expected &&
        typeof expected === "object" &&
        !Array.isArray(expected) &&
        Object.keys(expected).sort().join() ===
          "controlGroup,execution,invocationId,unit" &&
        expected.execution &&
        typeof expected.invocationId === "string" &&
        typeof expected.controlGroup === "string",
      "The original recorded role placement is required for observation.",
    );
    const execution = await this.#execution(expected.execution.pid);
    const unit = await this.#scopeUnit(expected.unit);
    assert(
      same(execution, expected.execution) &&
        unit.InvocationID === expected.invocationId &&
        unit.ControlGroup === expected.controlGroup &&
        execution.controlGroup === unit.ControlGroup,
      "Original role manager invocation or process placement changed.",
    );
    const members = (
      await this.io.readFile(`/sys/fs/cgroup${unit.ControlGroup}/cgroup.procs`)
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    assert(
      members.includes(execution.pid),
      "Original role cgroup membership is unavailable.",
    );
    assert(
      same(await this.#execution(execution.pid), execution),
      "Original role process changed during placement observation.",
    );
    const current = await this.#scopeUnit(expected.unit);
    assert(
      current.InvocationID === unit.InvocationID &&
        current.ControlGroup === unit.ControlGroup,
      "Original role manager changed during placement observation.",
    );
    return Object.freeze({
      unit: expected.unit,
      invocationId: current.InvocationID,
      controlGroup: current.ControlGroup,
      execution: Object.freeze(execution),
    });
  }
  async placeRole(child, allocation) {
    assertOriginalChild(child);
    const { allocationId, role } = allocation ?? {};
    assert(
      allocation &&
        typeof allocation === "object" &&
        !Array.isArray(allocation) &&
        Object.keys(allocation).sort().join() === "allocationId,role" &&
        ["web", "lifecycle", "broker"].includes(role) &&
        typeof allocationId === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(allocationId),
      "A fixed original role and its exact allocation identity are required.",
    );
    assert(
      !this.#roleChildren.has(child),
      "Original role placement cannot be replayed for the same child.",
    );
    this.#roleChildren.add(child);
    await this.#requireManager();
    const parent = await this.captureOriginalScope();
    const execution = await this.#actor(child);
    const invocation = { child, scope: null, failure: null };
    const original = { child, parent, scope: null, failure: null };
    this.#roleInvocations.set(invocation, original);
    const failed = (error) => {
      original.failure ??= error;
      invocation.failure ??= original.failure;
    };
    child.once("error", failed);
    child.once("disconnect", () =>
      failed(new Error("Original role placement lost its IPC child.")),
    );
    child.once("exit", () =>
      failed(new Error("Original placed role exited; keep its roots.")),
    );
    try {
      await this.assertOriginalScope(parent);
      assert(
        !original.failure && same(await this.#actor(child), execution),
        "Original passive role changed before scope placement.",
      );
      const unit = `cloudx-role-${allocationId}.scope`;
      await this.#placeProcess(child, unit, `CloudX original ${role} role`);
      const scope = await this.captureOriginalScope(child);
      assert(
        scope.unit === unit &&
          scope.execution.pid === execution.pid &&
          scope.execution.processIdentity === execution.processIdentity &&
          scope.execution.pidNamespace === execution.pidNamespace,
        "Original passive role was not placed in its allocated manager scope.",
      );
      original.scope = scope;
      invocation.scope = scope;
      await this.assertRoleInvocation(invocation);
      return invocation;
    } catch (error) {
      failed(error);
      throw Object.assign(error, { roleInvocation: invocation });
    }
  }
  async assertRoleInvocation(invocation) {
    const original = this.#roleInvocations.get(invocation);
    assert(
      original &&
        original.child === invocation.child &&
        original.scope &&
        original.scope === invocation.scope,
      "An exact original placed role invocation is required.",
    );
    if (original.failure) throw original.failure;
    await this.assertOriginalScope(original.parent);
    await this.assertOriginalScope(original.scope);
    assert(
      original.scope.unit !== original.parent.unit &&
        !within(original.scope.controlGroup, original.parent.controlGroup) &&
        !within(original.parent.controlGroup, original.scope.controlGroup),
      "Original role must remain outside its parent's termination scope.",
    );
    await this.observeRoleScope(original.scope);
    if (original.failure) throw original.failure;
  }
  async launchBootstrap({ allocation, stopScopes, signal }) {
    allocation = structuredClone(allocation);
    stopScopes = Array.isArray(stopScopes) ? [...stopScopes] : stopScopes;
    assert(
      process.platform === "linux",
      "Original bootstrap placement requires Linux and its own systemd manager.",
    );
    assert(
      signal && Array.isArray(stopScopes) && stopScopes.length === 1 &&
        allocation.topology === "original-host-child" &&
        Object.keys(allocation.stopOwners ?? {}).join() === "old",
      "One original old host termination scope is required for its replacement child.",
    );
    for (const scope of stopScopes) await this.assertOriginalScope(scope);
    for (const [scope, expected] of [
      [stopScopes[0], allocation.stopOwners?.old],
    ])
      assert(
        expected &&
          scope.execution.pid === expected.pid &&
          scope.execution.processIdentity === expected.processIdentity &&
          scope.execution.pidNamespace === expected.pidNamespace,
        "The original termination scope must match the reserved old host execution.",
      );
    await this.#requireManager();
    signal.throwIfAborted();
    assert(
      allocation?.command?.startsWith("/") &&
        allocation.args?.length === 2 &&
        allocation.args[0] === allocation.entry &&
        typeof allocation.configurationFile === "string" &&
        path.isAbsolute(allocation.configurationFile) &&
        path.normalize(allocation.configurationFile) === allocation.configurationFile &&
        allocation.args[1] === allocation.configurationFile &&
        allocation.entry?.startsWith("/") &&
        /^[a-f0-9-]{36}$/.test(allocation.transferId),
      "Bootstrap dispatch requires the fixed approved interpreter and helper entrypoint.",
    );
    const child = spawnOriginalChild(allocation.command, allocation.args, {
      shell: false,
      detached: false,
      cwd: allocation.root,
      env: { PATH: "/usr/bin:/bin", LANG: "C" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const invocation = {
      child,
      transferId: allocation.transferId,
      unit: `cloudx-bootstrap-${allocation.transferId}.scope`,
      execution: null,
      binding: null,
      failure: null,
    };
    const original = { allocation, stopScopes, child, unit: invocation.unit, execution: null, binding: null, failure: null };
    this.#bootstrapInvocations.set(invocation, original);
    const failed = (reason) => {
      original.failure ??= { reason };
      invocation.failure ??= original.failure.reason;
    };
    child.once("error", failed);
    child.once("disconnect", () => {
      failed(new Error(
        "Original bootstrap manager IPC disconnected.",
      ));
    });
    child.once("exit", () => {
      failed(new Error(
        "Original bootstrap process exited before joined settlement.",
      ));
    });
    try {
      await new Promise((resolve, reject) => {
        const failed = (error) => {
          child.removeListener("spawn", ready);
          reject(error);
        };
        const ready = () => {
          child.removeListener("error", failed);
          resolve();
        };
        child.once("error", failed);
        child.once("spawn", ready);
      });
      invocation.execution = await this.#actor(child);
      signal.throwIfAborted();
      // Move the still-passive original IPC child. systemd-run cannot preserve this channel.
      await this.#placeProcess(
        child,
        invocation.unit,
        "CloudX one-use original bootstrap custody",
      );
      const unit = await this.#scopeUnit(invocation.unit);
      invocation.binding = {
        invocationId: unit.InvocationID,
        controlGroup: unit.ControlGroup,
      };
      original.binding = structuredClone(invocation.binding);
      const placed = await this.#actor(child);
      assert(
        placed.pid === invocation.execution.pid &&
          placed.processIdentity === invocation.execution.processIdentity &&
          placed.pidNamespace === invocation.execution.pidNamespace &&
          placed.controlGroup === unit.ControlGroup,
        "The original passive helper was not placed in its exact manager scope.",
      );
      invocation.execution = placed;
      original.execution = structuredClone(placed);
      await this.assertBootstrapInvocation(invocation);
      signal.throwIfAborted();
      return invocation;
    } catch (failure) {
      // Dispatch and manager errors can be unknown. Do not kill, retry, remove the unit, or release roots.
      failed(failure);
      throw Object.assign(failure, { bootstrapInvocation: invocation });
    }
  }
  async assertBootstrapInvocation(invocation) {
    const original = this.#bootstrapInvocations.get(invocation);
    assert(
      original,
      "An original manager-launched bootstrap invocation is required.",
    );
    if (original.failure) throw original.failure.reason;
    assert(
      invocation.child === original.child && invocation.unit === original.unit &&
        original.binding && same(invocation.binding, original.binding) &&
        original.execution && same(invocation.execution, original.execution) &&
        same(await this.#actor(original.child), original.execution),
      "Original bootstrap process identity or placement changed.",
    );
    const unit = await this.#scopeUnit(original.unit);
    assert(
      unit.InvocationID === original.binding.invocationId &&
        unit.ControlGroup === original.binding.controlGroup,
      "The original bootstrap manager invocation changed.",
    );
    for (const scope of original.stopScopes) {
      await this.assertOriginalScope(scope);
      assert(
        !within(unit.ControlGroup, scope.controlGroup) &&
          !within(scope.controlGroup, unit.ControlGroup),
        "The original replacement host child is inside the old termination scope.",
      );
    }
    const members = (
      await this.io.readFile(`/sys/fs/cgroup${unit.ControlGroup}/cgroup.procs`)
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    assert(
      members.includes(original.child.pid),
      "Original helper cgroup membership is unavailable.",
    );
    assert(
      invocation.child === original.child && invocation.unit === original.unit &&
        same(invocation.execution, original.execution) && same(invocation.binding, original.binding),
      "Original bootstrap invocation changed during observation.",
    );
    if (original.failure) throw original.failure.reason;
  }
}

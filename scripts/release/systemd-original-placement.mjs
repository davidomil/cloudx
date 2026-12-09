import { assert, canonicalJson } from "./manifest.mjs";
import { spawnOriginalChild, assertOriginalChild } from "./original-child.mjs";
import { fields } from "./systemd-manager-io.mjs";
import { originalPlacementIO } from "./original-placement-io.mjs";

const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const within = (group, scope) =>
  group === scope || group.startsWith(`${scope}/`);

export class SystemdOriginalPlacement {
  #originalScopes = new WeakMap();
  #bootstrapInvocations = new WeakMap();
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
    const bootId = (
      await this.io.readFile("/proc/sys/kernel/random/boot_id")
    ).trim();
    const stat = await this.io.readFile(`/proc/${actor.pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const start = fields[19];
    assert(
      /^[a-f0-9-]{36}$/.test(bootId) &&
        /^\d+$/.test(start) &&
        (actor === process || Number(fields[1]) === process.pid),
      "An original child start and parent identity are required for manager scope observation.",
    );
    const group = (await this.io.readFile(`/proc/${actor.pid}/cgroup`))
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
      pid: actor.pid,
      processIdentity: `${bootId}:${start}`,
      pidNamespace: await this.io.readlink(`/proc/${actor.pid}/ns/pid`),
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
  async launchBootstrap({ allocation, stopScopes, signal }) {
    assert(
      process.platform === "linux",
      "Original bootstrap placement requires Linux and its own systemd manager.",
    );
    assert(
      signal && Array.isArray(stopScopes) && stopScopes.length === 2,
      "Both original old and new termination-scope observations are required.",
    );
    assert(
      stopScopes[0] !== stopScopes[1] &&
        (stopScopes[0].unit !== stopScopes[1].unit ||
          stopScopes[0].invocationId !== stopScopes[1].invocationId) &&
        stopScopes[0].execution.pid !== stopScopes[1].execution.pid &&
        !within(stopScopes[0].controlGroup, stopScopes[1].controlGroup) &&
        !within(stopScopes[1].controlGroup, stopScopes[0].controlGroup),
      "Original old and selected new stop scopes must be distinct independent invocations.",
    );
    for (const scope of stopScopes) await this.assertOriginalScope(scope);
    for (const [scope, expected] of [
      [stopScopes[0], allocation.stopOwners?.old],
      [stopScopes[1], allocation.stopOwners?.next],
    ])
      assert(
        expected &&
          scope.execution.pid === expected.pid &&
          scope.execution.processIdentity === expected.processIdentity &&
          scope.execution.pidNamespace === expected.pidNamespace,
        "Original termination scopes must match the reserved old and selected host executions.",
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
      "Bootstrap transfer requires systemd 257+ and the original manager mount namespace.",
    );
    signal.throwIfAborted();
    assert(
      allocation?.command?.startsWith("/") &&
        allocation.args?.length === 1 &&
        allocation.args[0] === allocation.entry &&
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
    this.#bootstrapInvocations.set(invocation, { allocation, stopScopes });
    child.once("error", (error) => {
      invocation.failure ??= error;
    });
    child.once("disconnect", () => {
      invocation.failure ??= new Error(
        "Original bootstrap manager IPC disconnected.",
      );
    });
    child.once("exit", () => {
      invocation.failure ??= new Error(
        "Original bootstrap process exited before joined settlement.",
      );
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
      await this.io.exec("/usr/bin/busctl", [
        this.#manager(),
        "--allow-interactive-authorization=no",
        "call",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "StartTransientUnit",
        "ssa(sv)a(sa(sv))",
        invocation.unit,
        "fail",
        "3",
        "PIDs",
        "au",
        "1",
        String(child.pid),
        "Slice",
        "s",
        this.#manager() === "--system" ? "system.slice" : "app.slice",
        "Description",
        "s",
        "CloudX one-use original bootstrap custody",
        "0",
      ]);
      const unit = await this.#scopeUnit(invocation.unit);
      invocation.binding = {
        invocationId: unit.InvocationID,
        controlGroup: unit.ControlGroup,
      };
      const placed = await this.#actor(child);
      assert(
        placed.pid === invocation.execution.pid &&
          placed.processIdentity === invocation.execution.processIdentity &&
          placed.pidNamespace === invocation.execution.pidNamespace &&
          placed.controlGroup === unit.ControlGroup,
        "The original passive helper was not placed in its exact manager scope.",
      );
      invocation.execution = placed;
      await this.assertBootstrapInvocation(invocation);
      signal.throwIfAborted();
      return invocation;
    } catch (failure) {
      // Dispatch and manager errors can be unknown. Do not kill, retry, remove the unit, or release roots.
      invocation.failure ??= failure;
      throw Object.assign(failure, { bootstrapInvocation: invocation });
    }
  }
  async assertBootstrapInvocation(invocation) {
    const original = this.#bootstrapInvocations.get(invocation);
    assert(
      original,
      "An original manager-launched bootstrap invocation is required.",
    );
    if (invocation.failure) throw invocation.failure;
    assert(
      invocation.binding &&
        same(await this.#actor(invocation.child), invocation.execution),
      "Original bootstrap process identity or placement changed.",
    );
    const unit = await this.#scopeUnit(invocation.unit);
    assert(
      unit.InvocationID === invocation.binding.invocationId &&
        unit.ControlGroup === invocation.binding.controlGroup,
      "The original bootstrap manager invocation changed.",
    );
    for (const scope of original.stopScopes) {
      await this.assertOriginalScope(scope);
      assert(
        !within(unit.ControlGroup, scope.controlGroup) &&
          !within(scope.controlGroup, unit.ControlGroup),
        "The original helper is inside an old or new termination scope.",
      );
    }
    const members = (
      await this.io.readFile(`/sys/fs/cgroup${unit.ControlGroup}/cgroup.procs`)
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    assert(
      members.includes(invocation.child.pid),
      "Original helper cgroup membership is unavailable.",
    );
    if (invocation.failure) throw invocation.failure;
  }
}

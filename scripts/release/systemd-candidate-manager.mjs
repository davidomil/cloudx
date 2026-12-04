import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { writeDurableFile } from "./journal.mjs";
import { spawnOriginalChild, assertOriginalChild } from "./original-child.mjs";

const run = promisify(execFile);
const realIO = {
  exec: async (file, args) =>
    (
      await run(file, args, {
        timeout: 10_000,
        maxBuffer: 256 * 1024,
        env: { PATH: "/usr/bin:/bin", LANG: "C", SYSTEMD_PAGER: "cat" },
      })
    ).stdout,
  readFile: (file) => fs.readFile(file, "utf8"),
  readlink: (file) => fs.readlink(file),
  writeFile: (file, bytes) => writeDurableFile(file, bytes, 0o644),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  uid: () => process.geteuid(),
};
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const within = (group, scope) =>
  group === scope || group.startsWith(`${scope}/`);
const fields = (text) =>
  Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const i = line.indexOf("=");
        return [line.slice(0, i), line.slice(i + 1)];
      }),
  );
const counters = (text) =>
  Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .map(([key, value]) => [key, Number(value)]),
  );
const propertyNames = [
  "LoadState",
  "ActiveState",
  "SubState",
  "InvocationID",
  "ControlGroup",
  "ExecMainPID",
  "ExecMainStartTimestampMonotonic",
  "ExecMainCode",
  "ExecMainStatus",
  "Result",
  "Type",
  "ExitType",
  "RemainAfterExit",
  "Restart",
  "KillMode",
  "PrivatePIDs",
  "PrivateNetwork",
  "PrivateIPC",
  "PrivateDevices",
  "DynamicUser",
  "NoNewPrivileges",
  "BindLogSockets",
  "ProtectControlGroups",
  "CPUUsageNSec",
  "IOReadBytes",
  "IOWriteBytes",
];
const digest = (value) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const requiredProperties = {
  Type: "exec",
  ExitType: "cgroup",
  RemainAfterExit: "yes",
  Restart: "no",
  KillMode: "control-group",
  PrivatePIDs: "yes",
  PrivateNetwork: "yes",
  PrivateIPC: "yes",
  PrivateDevices: "yes",
  DynamicUser: "yes",
  NoNewPrivileges: "yes",
  BindLogSockets: "no",
  ProtectControlGroups: "yes",
};

/** One system-manager backend. No user-manager, shell runner or weaker containment path. */
export class SystemdCandidateManager {
  #originalScopes = new WeakMap();
  #bootstrapInvocations = new WeakMap();
  constructor({ io = realIO } = {}) {
    this.io = io;
  }
  async identity() {
    return {
      bootId: (
        await this.io.readFile("/proc/sys/kernel/random/boot_id")
      ).trim(),
      pidNamespace: await this.io.readlink("/proc/self/ns/pid"),
    };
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
        "--system",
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
      process.platform === "linux" && this.io.uid() === 0,
      "Bootstrap placement requires the approved privileged system-manager backend.",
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
        "--system",
        "show",
        "--property=Version",
      ]),
    );
    assert(
      Number.parseInt(capabilities.Version) >= 257 &&
        (await this.io.readlink("/proc/self/ns/mnt")) ===
          (await this.io.readlink("/proc/1/ns/mnt")),
      "Bootstrap transfer requires systemd 257+ and the original system-manager mount namespace.",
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
        "--system",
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
        "system.slice",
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
  async preflight(plan) {
    assert(process.platform === "linux", "Contained candidates require Linux.");
    assert(
      this.io.uid() === 0,
      "The system-manager backend requires an explicitly privileged installation host.",
    );
    assert(
      (await this.io.readlink("/proc/self/ns/mnt")) ===
        (await this.io.readlink("/proc/1/ns/mnt")),
      "Installation paths must use the system manager's mount namespace.",
    );
    const capabilities = fields(
      await this.io.exec("/usr/bin/systemctl", [
        "--system",
        "show",
        "--property=Version",
        "--property=Features",
      ]),
    );
    assert(
      Number.parseInt(capabilities.Version) >= 257 &&
        /\+SECCOMP\b/.test(capabilities.Features),
      "Contained candidates require systemd 257+, namespaces and seccomp.",
    );
    const controllers = (
      await this.io.readFile("/sys/fs/cgroup/cgroup.controllers")
    )
      .trim()
      .split(/\s+/);
    assert(
      ["cpu", "memory", "pids", "io"].every((controller) =>
        controllers.includes(controller),
      ),
      "Required cgroup-v2 resource controllers are unavailable.",
    );
    assert(
      plan.profile.ioDevices.length > 0,
      "Explicit I/O devices are required.",
    );
    const mounts = (await this.io.readFile("/proc/self/mountinfo"))
      .trim()
      .split("\n")
      .map((line) => {
        const [before, after] = line.split(" - ");
        const fields = before.split(" ");
        return {
          device: fields[2],
          directory: fields[4],
          type: after?.split(" ")[0],
        };
      });
    for (const directory of [
      plan.rootfs,
      ...plan.components.map((c) => c.directory),
    ]) {
      const mount = mounts
        .filter(
          (m) =>
            directory === m.directory ||
            directory.startsWith(m.directory === "/" ? "/" : m.directory + "/"),
        )
        .sort((a, b) => b.directory.length - a.directory.length)[0];
      assert(
        mount &&
          ["ext4", "xfs"].includes(mount.type) &&
          plan.profile.ioDevices.some((d) => d.id === mount.device),
        "Candidate artifacts require a directly accounted block filesystem in the trusted I/O profile.",
      );
    }
  }

  properties({ plan, control, events }) {
    const p = plan.profile;
    const properties = {
      ...requiredProperties,
      RootDirectory: plan.rootfs,
      MountAPIVFS: "yes",
      ProtectSystem: "strict",
      ProtectHome: "yes",
      WorkingDirectory: "/work",
      PrivateTmp: "no",
      PrivateMounts: "yes",
      ProtectKernelTunables: "yes",
      ProtectKernelModules: "yes",
      ProtectKernelLogs: "yes",
      ProtectProc: "ptraceable",
      ProcSubset: "pid",
      RestrictNamespaces: "yes",
      LockPersonality: "yes",
      RestrictSUIDSGID: "yes",
      CapabilityBoundingSet: "",
      AmbientCapabilities: "",
      SystemCallArchitectures: "native",
      SystemCallFilter: "~@mount @reboot @swap @raw-io @debug",
      RestrictAddressFamilies: "AF_UNIX AF_INET AF_INET6",
      UMask: "0077",
      LimitCORE: "0",
      LimitNOFILE: "256",
      StandardInput: "null",
      StandardOutput: `append:${events}`,
      StandardError: "null",
      InaccessiblePaths:
        "/home /root /run /sys /tmp /var/tmp /dev/shm /dev/mqueue /dev/hugepages",
      TemporaryFileSystem: `/work:rw,nosuid,nodev,mode=1777,size=${p.fixtureBytes},nr_inodes=${p.fixtureInodes}`,
      ReadWritePaths: "/work",
      CPUAccounting: "yes",
      MemoryAccounting: "yes",
      TasksAccounting: "yes",
      IOAccounting: "yes",
      MemoryMax: String(p.memoryBytes),
      MemorySwapMax: "0",
      TasksMax: String(p.maxProcesses),
      CPUQuota: `${p.cpuQuotaPercent}%`,
      CPUQuotaPeriodSec: "100ms",
      RuntimeMaxSec: `${p.wallTimeMs}ms`,
      TimeoutStopSec: `${p.stopTimeoutMs}ms`,
      SendSIGKILL: "yes",
      OOMPolicy: "stop",
      Environment:
        "HOME=/work TMPDIR=/work XDG_CONFIG_HOME=/work XDG_DATA_HOME=/work XDG_CACHE_HOME=/work PATH=/usr/bin:/bin LANG=C",
      BindReadOnlyPaths: [
        `${control}:/control`,
        ...plan.components.map((c) => `${c.directory}:/components/${c.id}`),
      ].join(" "),
    };
    return [
      ...Object.entries(properties).map(
        ([key, value]) => `--property=${key}=${value}`,
      ),
      ...p.ioDevices.flatMap((device) => [
        `--property=IOReadBandwidthMax=${device.path} ${p.ioBytesPerSecond}`,
        `--property=IOWriteBandwidthMax=${device.path} ${p.ioBytesPerSecond}`,
        `--property=IOReadIOPSMax=${device.path} ${p.ioOperationsPerSecond}`,
        `--property=IOWriteIOPSMax=${device.path} ${p.ioOperationsPerSecond}`,
      ]),
    ];
  }
  async start(input) {
    await this.io.exec("/usr/bin/systemd-run", [
      "--system",
      "--no-ask-password",
      "--no-block",
      "--expand-environment=no",
      `--unit=${input.unit}`,
      ...this.properties(input),
      "--",
      input.plan.profile.pythonPath,
      "-I",
      input.plan.profile.runnerPath,
      "/control/plan.json",
    ]);
  }
  async unit(name) {
    const unit = fields(
      await this.io.exec("/usr/bin/systemctl", [
        "--system",
        "show",
        name,
        ...propertyNames.map((p) => `--property=${p}`),
      ]),
    );
    assert(
      unit.LoadState === "loaded" &&
        /^[a-f0-9]{32}$/.test(unit.InvocationID) &&
        (unit.ControlGroup === "" ||
          /^\/system.slice\/cloudx-candidate-[a-f0-9-]+\.service$/.test(
            unit.ControlGroup,
          )),
      "Original candidate unit is missing or has an uncertain invocation.",
    );
    return unit;
  }
  async events(file) {
    const bytes = await this.io.readFile(file);
    assert(
      Buffer.byteLength(bytes) <= 2 * 1024 * 1024,
      "Supervisor evidence exceeds its bound.",
    );
    const lines = bytes.split("\n");
    lines.pop(); // Incomplete last record cannot attest anything.
    const events = lines.filter(Boolean).map((line) => JSON.parse(line));
    assert(
      events.length <= 2,
      "Supervisor evidence contains duplicate or unexpected records.",
    );
    return events;
  }
  async limits(unit, profile) {
    const base = `/sys/fs/cgroup${unit.ControlGroup}`;
    assert(
      Number((await this.io.readFile(`${base}/memory.max`)).trim()) ===
        profile.memoryBytes &&
        (await this.io.readFile(`${base}/memory.swap.max`)).trim() === "0" &&
        Number((await this.io.readFile(`${base}/pids.max`)).trim()) ===
          profile.maxProcesses,
      "Applied memory or process limits differ from the trusted profile.",
    );
    const cpu = (await this.io.readFile(`${base}/cpu.max`))
      .trim()
      .split(/\s+/)
      .map(Number);
    assert(
      cpu[1] === 100000 && cpu[0] === profile.cpuQuotaPercent * 1000,
      "Applied CPU quota differs from the trusted profile.",
    );
    const io = (await this.io.readFile(`${base}/io.max`)).trim().split("\n");
    for (const device of profile.ioDevices) {
      const line = io.find((line) => line.startsWith(`${device.id} `));
      assert(
        line &&
          ["rbps", "wbps"].every((key) =>
            line.split(" ").includes(`${key}=${profile.ioBytesPerSecond}`),
          ) &&
          ["riops", "wiops"].every((key) =>
            line.split(" ").includes(`${key}=${profile.ioOperationsPerSecond}`),
          ),
        "Applied I/O rate limits differ from the trusted profile.",
      );
    }
  }
  async gateBinding(unit, gate, input) {
    const identity = await this.identity();
    assert(
      identity.bootId === input.execution.bootId &&
        identity.pidNamespace === input.execution.pidNamespace &&
        gate?.kind === "gate" &&
        gate.nonce === input.nonce &&
        same(gate.execution, input.execution) &&
        gate.pid === 1 &&
        gate.bootId === identity.bootId &&
        gate.pidNamespace !== identity.pidNamespace &&
        gate.applied?.readOnlyClosure === true &&
        gate.applied?.privateNetwork === true &&
        gate.applied?.privateMounts === true &&
        gate.applied?.boundedScratch === true &&
        gate.applied?.noCapabilities === true &&
        gate.applied?.noNewPrivileges === true &&
        gate.applied?.seccomp === true,
      "The trusted gate did not attest applied isolation before candidate admission.",
    );
    for (const [key, value] of Object.entries(requiredProperties))
      assert(unit[key] === value, `Manager did not apply ${key}.`);
    await this.limits(unit, input.plan.profile);
    const pid = Number(unit.ExecMainPID);
    assert(
      Number.isSafeInteger(pid) && pid > 1,
      "Original supervisor process is unproven.",
    );
    const stat = await this.io.readFile(`/proc/${pid}/stat`);
    const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    for (const [key, file] of [
      ["pidNamespace", "pid"],
      ["mountNamespace", "mnt"],
      ["networkNamespace", "net"],
      ["ipcNamespace", "ipc"],
    ])
      assert(
        (await this.io.readlink(`/proc/${pid}/ns/${file}`)) === gate[key],
        "Supervisor namespace attestation differs from the observed process.",
      );
    assert(
      startTime === gate.startTime,
      "Supervisor start identity differs from its gate.",
    );
    assert(
      gate.ipcNamespace !== (await this.io.readlink("/proc/self/ns/ipc")) &&
        gate.mountNamespace !== (await this.io.readlink("/proc/self/ns/mnt")) &&
        gate.networkNamespace !== (await this.io.readlink("/proc/self/ns/net")),
      "Candidate mount, network and IPC namespaces must differ from the host authority.",
    );
    return {
      invocationId: unit.InvocationID,
      controlGroup: unit.ControlGroup,
      supervisorPid: pid,
      managerStart: unit.ExecMainStartTimestampMonotonic,
      startTime,
      bootId: identity.bootId,
      pidNamespace: gate.pidNamespace,
      mountNamespace: gate.mountNamespace,
      networkNamespace: gate.networkNamespace,
      ipcNamespace: gate.ipcNamespace,
    };
  }

  checkResults(final, input) {
    assert(
      final?.kind === "final" &&
        final.nonce === input.nonce &&
        same(final.execution, input.execution) &&
        final.descendantsReaped === true &&
        Array.isArray(final.checks) &&
        final.checks.length === input.plan.checks.length,
      "Supervisor exit does not prove check results and descendant completion.",
    );
    final.checks.forEach((check, i) =>
      assert(
        check.entrypoint === input.plan.checks[i].entrypoint &&
          ["passed", "failed", "timeout", "output-limit", "cancelled"].includes(
            check.status,
          ) &&
          Number.isSafeInteger(check.outputBytes) &&
          check.outputBytes >= 0 &&
          check.outputBytes <= input.plan.profile.maxOutputBytes + 65536 &&
          (check.status !== "passed" ||
            check.outputBytes <= input.plan.checks[i].maxOutputBytes) &&
          typeof check.tail === "string" &&
          Buffer.byteLength(check.tail) <= 4096,
        "Candidate check evidence is invalid or unbounded.",
      ),
    );
    return final.checks;
  }
  originalInvocation(unit, binding) {
    assert(
      unit.InvocationID === binding.invocationId &&
        (!unit.ControlGroup || unit.ControlGroup === binding.controlGroup) &&
        Number(unit.ExecMainPID) === binding.supervisorPid &&
        unit.ExecMainStartTimestampMonotonic === binding.managerStart,
      "Original manager invocation was replaced; no name-based stop is safe.",
    );
  }
  async wait(input, bind, checkpoint) {
    let binding = input.binding,
      snapshot = input.snapshot;
    const identity = await this.identity();
    assert(
      identity.bootId === input.execution.bootId &&
        identity.pidNamespace === input.execution.pidNamespace,
      "Original preparation boot or authority namespace is unavailable.",
    );
    const deadline =
      input.dispatchedAt +
      input.plan.profile.wallTimeMs +
      input.plan.profile.stopTimeoutMs;
    const maximumPolls =
      Math.ceil(
        (input.plan.profile.wallTimeMs + input.plan.profile.stopTimeoutMs) /
          input.plan.profile.pollIntervalMs,
      ) + 1;
    // A late restart must still inspect the already settled original invocation.
    for (let poll = 0; poll < maximumPolls; poll++) {
      const unit = await this.unit(input.unit);
      const records = await this.events(input.events);
      const gate = records[0],
        final = records[1];
      if (!binding && gate) {
        binding = await this.gateBinding(unit, gate, input);
        await bind(binding);
      }
      if (binding) {
        this.originalInvocation(unit, binding);
        assert(
          gate?.nonce === input.nonce &&
            same(gate.execution, input.execution) &&
            gate.startTime === binding.startTime &&
            [
              "pidNamespace",
              "mountNamespace",
              "networkNamespace",
              "ipcNamespace",
            ].every((key) => gate[key] === binding[key]),
          "Original supervisor evidence was replaced.",
        );
        if (snapshot) {
          assert(
            snapshot.finalDigest === digest(final) &&
              same(snapshot.binding, binding),
            "Original pre-exit evidence does not match the supervisor.",
          );
          // ExitType=cgroup + active(exited) is the manager's whole-tree transition.
          // systemd may have pruned the cgroup; an empty/missing path alone proves nothing.
          if (
            unit.ActiveState === "active" &&
            unit.SubState === "exited" &&
            unit.ExitType === "cgroup"
          ) {
            assert(
              [unit.CPUUsageNSec, unit.IOReadBytes, unit.IOWriteBytes].every(
                (value) => typeof value === "string" && /^\d+$/.test(value),
              ),
              "Manager did not retain final resource accounting.",
            );
            const cached = {
              cpuUsec: Number(unit.CPUUsageNSec) / 1000,
              readBytes: Number(unit.IOReadBytes),
              writeBytes: Number(unit.IOWriteBytes),
            };
            assert(
              Object.values(cached).every(
                (n) =>
                  Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER,
              ),
              "Manager did not retain final resource accounting.",
            );
            const passed =
              !snapshot.resources.exceeded &&
              !snapshot.cancelled &&
              unit.Result === "success" &&
              unit.ExecMainCode === "1" &&
              unit.ExecMainStatus === "0" &&
              cached.cpuUsec <= input.plan.profile.cpuTimeMs * 1000 &&
              cached.readBytes <= input.plan.profile.ioReadBytes &&
              cached.writeBytes <= input.plan.profile.ioWriteBytes &&
              snapshot.checks.every((c) => c.status === "passed");
            return {
              settled: true,
              binding,
              passed,
              checks: snapshot.checks,
              resources: { ...snapshot.resources, cached },
            };
          }
          assert(
            unit.ControlGroup === binding.controlGroup,
            "Original candidate tree is uncertain.",
          );
          await this.io.writeFile(
            `${input.control}/finish.json`,
            JSON.stringify({
              nonce: input.nonce,
              executionId: input.execution.executionId,
            }),
          );
        } else {
          assert(
            unit.ControlGroup === binding.controlGroup,
            "A missing cgroup does not establish preparation completion.",
          );
          const base = `/sys/fs/cgroup${binding.controlGroup}`;
          const populated = counters(
            await this.io.readFile(`${base}/cgroup.events`),
          ).populated;
          assert(
            populated === 1,
            "Supervisor disappeared before durable pre-exit evidence; preparation roots remain held.",
          );
          const resources = await this.resources(base, input.plan.profile);
          const cancellation = JSON.parse(
            await this.io.readFile(`${input.control}/cancel.json`),
          );
          const cancelled =
            cancellation.nonce === input.nonce &&
            cancellation.executionId === input.execution.executionId;
          if (final) {
            const checks = this.checkResults(final, input);
            const processes = (await this.io.readFile(`${base}/cgroup.procs`))
              .trim()
              .split(/\s+/)
              .map(Number);
            assert(
              processes.length === 1 && processes[0] === binding.supervisorPid,
              "Candidate descendants remain in the original cgroup.",
            );
            snapshot = {
              binding,
              checks,
              resources,
              cancelled,
              finalDigest: digest(final),
            };
            await checkpoint(snapshot); // Save counters before allowing systemd to prune the empty cgroup.
            await this.io.writeFile(
              `${input.control}/finish.json`,
              JSON.stringify({
                nonce: input.nonce,
                executionId: input.execution.executionId,
              }),
            );
          } else if (resources.exceeded || this.io.now() > deadline) {
            await this.io.writeFile(
              `${input.control}/cancel.json`,
              JSON.stringify({
                nonce: input.nonce,
                executionId: input.execution.executionId,
              }),
            );
          } else if (!cancelled) {
            await this.io.writeFile(
              `${input.control}/permit.json`,
              JSON.stringify({
                nonce: input.nonce,
                executionId: input.execution.executionId,
              }),
            );
          }
        }
      }
      if (this.io.now() > deadline && poll >= 1) break;
      await this.io.sleep(input.plan.profile.pollIntervalMs);
    }
    throw new Error(
      "Candidate supervision deadline expired with uncertain descendants; preparation roots remain held.",
    );
  }
  async resources(base, profile) {
    const cpu = counters(await this.io.readFile(`${base}/cpu.stat`));
    const memory = counters(await this.io.readFile(`${base}/memory.events`));
    const pids = counters(await this.io.readFile(`${base}/pids.events`));
    const io = await this.io.readFile(`${base}/io.stat`);
    const sum = (key) =>
      [...io.matchAll(new RegExp(`\\b${key}=(\\d+)`, "g"))].reduce(
        (n, match) => n + Number(match[1]),
        0,
      );
    const values = {
      cpuUsec: cpu.usage_usec,
      oom: memory.oom,
      processLimit: pids.max,
      readBytes: sum("rbytes"),
      writeBytes: sum("wbytes"),
    };
    assert(
      Object.values(values).every((n) => Number.isSafeInteger(n) && n >= 0),
      "Applied resource counters are missing or invalid.",
    );
    return {
      ...values,
      exceeded:
        values.cpuUsec > profile.cpuTimeMs * 1000 ||
        values.oom > 0 ||
        values.processLimit > 0 ||
        values.readBytes > profile.ioReadBytes ||
        values.writeBytes > profile.ioWriteBytes,
    };
  }
}

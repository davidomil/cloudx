import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { assert, canonicalJson } from "./manifest.mjs";
import { syncDirectory } from "./journal.mjs";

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
  writeFile: async (file, bytes) => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = await fs.open(temporary, "wx", 0o644);
    try {
      await handle.writeFile(bytes);
      await handle.chmod(0o644);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
    await syncDirectory(path.dirname(file));
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  uid: () => process.geteuid(),
};
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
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

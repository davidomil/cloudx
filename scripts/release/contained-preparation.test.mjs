import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { packComponent, approveRelease } from "./pack.mjs";
import { manifestDigest } from "./manifest.mjs";
import { processIdentity } from "./process-identity.mjs";
import { originalInstallerPlacementSource } from "./fixtures/original-installer-placement-source.mjs";
import { validateExecutionProfile } from "./validation.mjs";
import { CandidateSupervisor } from "./candidate-supervisor.mjs";
import { SystemdCandidateManager } from "./systemd-candidate-manager.mjs";
import { installationLockAddress } from "./installation-lock.mjs";

const roots = [];
const hosts = [];
const originalLocks = [];
const originalAllocations = [];
let hostSource, createFreshReleaseHost, createReleaseHost, requestReleaseHost, processListeners;
beforeEach(async () => {
  processListeners = new Map(["message", "error", "disconnect"].map(event => [event, process.rawListeners(event)]));
  vi.resetModules();
  hostSource = await import("./host.mjs");
  ({ createFreshReleaseHost, createReleaseHost, requestReleaseHost } = hostSource);
});
afterEach(async () => {
  vi.restoreAllMocks();
  const closingHosts = hosts.splice(0).reverse();
  for (const host of closingHosts) {
    await host.close();
    if (host.originalAllocation)
      await host.originalAllocation.custody.assertCurrent();
  }
  for (const server of originalLocks.splice(0).reverse())
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  for (const host of closingHosts)
    if (host.originalAllocation)
      expect(() => host.originalAllocation.custody.assertHeld()).toThrow(
        "Original installation lock closed.",
      );
  async function writable(directory) {
    await fs.chmod(directory, 0o700);
    for (const entry of await fs.readdir(directory, { withFileTypes: true }))
      if (entry.isDirectory()) await writable(path.join(directory, entry.name));
  }
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true, force: true });
  }
  for (const [event, original] of processListeners) {
    for (const listener of process.rawListeners(event))
      if (!original.includes(listener)) process.removeListener(event, listener);
    expect(process.rawListeners(event)).toEqual(original);
  }
});
const bootId = "11111111-1111-4111-8111-111111111111";
const profile = {
  id: "tiny-fixture",
  rootfsComponentId: "rootfs",
  rootfsDigest: `sha256:${"a".repeat(64)}`,
  pythonPath: "/usr/bin/python3",
  runnerPath: "/runner.py",
  memoryBytes: 64 * 1024 ** 2,
  maxProcesses: 8,
  cpuQuotaPercent: 25,
  cpuTimeMs: 1000,
  wallTimeMs: 100,
  stopTimeoutMs: 10,
  fixtureBytes: 8192,
  fixtureInodes: 16,
  maxOutputBytes: 4096,
  ioReadBytes: 1024,
  ioWriteBytes: 1024,
  ioBytesPerSecond: 1024,
  ioOperationsPerSecond: 10,
  ioDevices: [{ path: "/dev/fixture", id: "8:0" }],
  pollIntervalMs: 10,
};

/** Only manager I/O is substituted. Store, catalog, journal, validator and authority are production classes. */
function managerFixture() {
  const f = {
    starts: 0,
    permits: 0,
    cancelled: 0,
    version: "257",
    final: true,
    populated: 1,
    clock: Date.now(),
    units: new Map(),
    applied: true,
  };
  const io = {
    now: () => f.clock,
    uid: () => 0,
    sleep: async (ms) => {
      f.clock += ms;
    },
    readlink: async (file) =>
      file === "/proc/self/ns/ipc"
        ? f.sharedIPC
          ? "ipc:[50]"
          : "ipc:[13]"
        : file.endsWith("/ipc")
          ? "ipc:[50]"
          : ["/proc/self/ns/mnt", "/proc/1/ns/mnt"].includes(file)
            ? f.sharedNamespace
              ? "mnt:[30]"
              : "mnt:[11]"
            : file === "/proc/self/ns/net"
              ? f.sharedNamespace
                ? "net:[40]"
                : "net:[12]"
              : file === "/proc/self/ns/pid"
                ? "pid:[10]"
                : file.endsWith("/pid")
                  ? "pid:[20]"
                  : file.endsWith("/mnt")
                    ? "mnt:[30]"
                    : "net:[40]",
    exec: async (file, args) => {
      if (file.endsWith("systemd-run")) {
        f.starts++;
        const props = Object.fromEntries(
          args
            .filter((a) => a.startsWith("--property="))
            .map((a) => {
              const value = a.slice(11),
                i = value.indexOf("=");
              return [value.slice(0, i), value.slice(i + 1)];
            }),
        );
        const control = props.BindReadOnlyPaths.split(" ")[0].split(":")[0];
        const plan = JSON.parse(
          await fs.readFile(path.join(control, "plan.json"), "utf8"),
        );
        const unit = args.find((a) => a.startsWith("--unit=")).slice(7);
        const record = {
          control,
          plan,
          props,
          events: props.StandardOutput.slice(7),
          unit,
          done: false,
        };
        f.units.set(unit, record);
        f.current = record;
        const gate = {
          kind: "gate",
          execution: plan.execution,
          nonce: plan.nonce,
          bootId,
          pid: 1,
          startTime: "42",
          pidNamespace: "pid:[20]",
          mountNamespace: "mnt:[30]",
          networkNamespace: "net:[40]",
          ipcNamespace: "ipc:[50]",
          applied: {
            readOnlyClosure: f.applied,
            privateNetwork: true,
            privateMounts: true,
            boundedScratch: true,
            noCapabilities: true,
            noNewPrivileges: true,
            seccomp: true,
          },
        };
        await fs.writeFile(record.events, JSON.stringify(gate) + "\n");
        if (f.partial) throw new Error("Lost dispatch acknowledgement");
        return "";
      }
      if (args.includes("--property=Version"))
        return `Version=${f.version}\nFeatures=+SECCOMP\n`;
      const unit = f.units.get(args[2]);
      if (!unit || f.missing) throw new Error("Original unit unavailable");
      return Object.entries({
        ...unit.props,
        LoadState: "loaded",
        ActiveState: unit.done ? "active" : "activating",
        SubState: unit.done ? "exited" : "running",
        InvocationID: (f.reused ? "b" : "a").repeat(32),
        ControlGroup: unit.done ? "" : `/system.slice/${unit.unit}`,
        ExecMainPID: "123",
        ExecMainStartTimestampMonotonic: "1000",
        CPUUsageNSec: f.limit === "cpu" ? "100000000000" : "1000",
        IOReadBytes: f.unavailableAccounting
          ? "[not set]"
          : f.limit === "io"
            ? "100000"
            : "0",
        IOWriteBytes: "0",
        ExecMainCode: unit.done ? "1" : "0",
        ExecMainStatus: "0",
        Result: "success",
        PrivatePIDs: f.ignoredProperty ? "no" : "yes",
      })
        .map(([k, v]) => `${k}=${v}`)
        .join("\n");
    },
    writeFile: async (file, bytes) => {
      await fs.writeFile(file, bytes);
      if (file.endsWith("/permit.json")) {
        f.permits++;
        if (f.final && !f.current.finalPublished) {
          const { plan } = f.current;
          const final = {
            kind: "final",
            nonce: plan.nonce,
            execution: plan.execution,
            descendantsReaped: !f.liveChild,
            checks: plan.checks.map((check) => ({
              entrypoint: check.entrypoint,
              status: f.checkStatus ?? (f.failed ? "failed" : "passed"),
              outputBytes: 1,
              tail: "x",
            })),
          };
          await fs.appendFile(f.current.events, JSON.stringify(final) + "\n");
          f.current.finalPublished = true;
          if (f.reuseAfterPermit) f.reused = true;
        }
      } else if (file.endsWith("/cancel.json")) f.cancelled++;
      else if (file.endsWith("/finish.json")) f.current.done = true;
    },
    readFile: async (file) => {
      if (file === "/proc/self/mountinfo")
        return `1 0 ${f.unaccountedFilesystem ? "0:1" : "8:0"} / / rw - ${f.unaccountedFilesystem ? "overlay" : "ext4"} /dev/fixture rw`;
      if (file === "/proc/sys/kernel/random/boot_id") return bootId;
      if (file === "/sys/fs/cgroup/cgroup.controllers")
        return "cpu memory pids io";
      if (file === "/proc/123/stat")
        return `123 (gate) ${Array.from({ length: 20 }, (_, i) => (i === 19 ? "42" : "0")).join(" ")}`;
      if (file.startsWith("/sys/fs/cgroup/system.slice/")) {
        const p = f.current.plan.profile;
        const values = {
          "memory.max": String(f.wrongLimit ? 1 : p.memoryBytes),
          "memory.swap.max": "0",
          "pids.max": String(p.maxProcesses),
          "cpu.max": `${p.cpuQuotaPercent * 1000} 100000`,
          "io.max": `8:0 rbps=${p.ioBytesPerSecond} wbps=${p.ioBytesPerSecond} riops=${p.ioOperationsPerSecond} wiops=${p.ioOperationsPerSecond}`,
          "cgroup.events": `populated ${f.current.done && !f.liveChild ? 0 : f.populated}`,
          "cgroup.procs": f.liveChild ? "123\n456" : "123",
          "cpu.stat": `usage_usec ${f.limit === "cpu" ? 100000000 : 0}`,
          "memory.events": `oom ${f.limit === "memory" ? 1 : 0}`,
          "pids.events": `max ${f.limit === "processes" ? 1 : 0}`,
          "io.stat": `8:0 rbytes=${f.limit === "io" ? 100000 : 0} wbytes=0`,
        };
        if (!(path.basename(file) in values))
          throw new Error(`Unexpected controller ${file}`);
        return values[path.basename(file)];
      }
      return fs.readFile(file, "utf8");
    },
  };
  return Object.assign(f, { io });
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "contained-release-"));
  roots.push(root);
  await fs.mkdir(path.join(root, "rootfs/usr/bin"), { recursive: true });
  for (const name of [
    "control",
    "work",
    "proc",
    "dev",
    "sys",
    "home",
    "root",
    "run",
    "tmp",
    "var/tmp",
    "dev/shm",
    "dev/mqueue",
    "dev/hugepages",
    "components/rootfs",
    "components/contract",
  ]) {
    await fs.mkdir(path.join(root, "rootfs", name), { recursive: true });
    await fs.writeFile(path.join(root, "rootfs", name, ".keep"), "");
  }
  await fs.copyFile(
    new URL("./candidate-runner.py", import.meta.url),
    path.join(root, "rootfs/runner.py"),
  );
  await fs.writeFile(
    path.join(root, "rootfs/usr/bin/python3"),
    "approved fixture interpreter\n",
    { mode: 0o755 },
  );
  await fs.mkdir(path.join(root, "contract"));
  await fs.writeFile(path.join(root, "contract/check"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  const approvals = path.join(root, "approvals");
  await fs.mkdir(approvals);
  const components = [];
  for (const id of ["rootfs", "contract"])
    components.push(
      await packComponent({
        id,
        version: "1",
        directory: path.join(root, id),
        outputDirectory: approvals,
        sourceBaseUrl: pathToFileURL(approvals + "/").href,
        provenance: "fixture:reviewed",
      }),
    );
  const manifest = {
    schema: 2,
    release: "1",
    platform: `${process.platform}-${process.arch}`,
    components,
    contracts: { lifecycle: 1, broker: 1, state: "fixture-v1" },
    capabilities: { models: ["fixture"], settings: ["sandbox"] },
    entrypoints: { contract: { componentId: "contract", path: "check" } },
    checks: [
      {
        entrypoint: "contract",
        args: [],
        timeoutMs: 50,
        memoryMiB: 64,
        maxOutputBytes: 1024,
      },
    ],
    budgets: {
      fixtureBytes: 8192,
      fixtureInodes: 16,
      headroomBytes: 4096,
      headroomInodes: 16,
    },
  };
  const keys = generateKeyPairSync("ed25519");
  await approveRelease({
    manifest,
    artifactDirectory: approvals,
    keyId: "fixture",
    privateKey: keys.privateKey,
    outputDirectory: approvals,
  });
  const manager = managerFixture();
  const installerPlacement = originalInstallerPlacementSource({
    identity: await processIdentity(process.pid),
    pidNamespace: await fs.readlink(`/proc/${process.pid}/ns/pid`),
  });
  const options = {
    root: path.join(root, "installation"),
    socketPath: path.join(root, "control.sock"),
    approvalDirectory: approvals,
    trustedKeys: {
      fixture: keys.publicKey.export({ type: "spki", format: "pem" }),
    },
    executionProfile: { ...profile, rootfsDigest: components[0].digest },
    managerIO: manager.io,
    placementIO: installerPlacement.io,
    allowLocalSources: true,
  };
  const createServer = net.createServer.bind(net);
  const capture = vi
    .spyOn(net, "createServer")
    .mockImplementation((...args) => {
      const server = createServer(...args);
      originalLocks.push(server);
      return server;
    });
  let host;
  try {
    host = await createFreshReleaseHost(options, {
      domains: ["session", "broker"],
    });
  } finally {
    capture.mockRestore();
  }
  expect(originalLocks).toHaveLength(1);
  expect(originalLocks[0].address()).toBe(
    installationLockAddress(options.root),
  );
  originalAllocations.push({ allocation: host.originalAllocation, source: hostSource });
  hosts.push(host);
  expect(host.placement).toBe(host.originalAllocation.placement);
  expect(host.placement.io).toBe(installerPlacement.io);
  expect(host.placement.io).not.toBe(manager.io);
  const installerInvocations = installerPlacement.commands
    .filter(({ args }) => args.includes("StartTransientUnit"))
    .map(({ args }) => ({
      unit: args[8],
      mode: args[9],
      pid: Number(args[args.indexOf("PIDs") + 3]),
    }));
  expect(installerInvocations).toEqual([{
    unit: `cloudx-installer-${host.originalAllocation.grant.allocationId}.scope`,
    mode: "fail",
    pid: process.pid,
  }]);
  const request = {
    operationId: "update",
    selection: { digest: manifestDigest(manifest) },
    expectedGeneration: 0,
  };
  async function prepare() {
    const response = await requestReleaseHost(
      host.socketPath,
      "POST",
      "/v1/prepare",
      request,
    );
    await host.job?.finished;
    return response;
  }
  await host.listen();
  return {
    root,
    host,
    options,
    request,
    manifest,
    keys,
    manager,
    prepare,
    state: () => host.journal.read(),
  };
}

it("prepares through the real factory and consumes exact whole-tree evidence once", async () => {
  const f = await fixture();
  expect(f.host.custody).toBe(f.host.originalAllocation.custody);
  expect(f.host.originalAllocation.grant).toMatchObject({
    root: f.options.root,
    domains: ["session", "broker"],
  });
  expect((await fs.lstat(f.options.root)).mode & 0o777).toBe(0o700);
  for (const domain of ["session", "broker"])
    expect(
      await fs.readdir(path.join(f.options.root, "domains", domain)),
    ).toEqual([]);
  expect((await f.state()).handoffs["original-bootstrap"]).toMatchObject({
    stage: "installer-custody",
    installer: {
      allocationId: f.host.originalAllocation.grant.allocationId,
      domains: ["session", "broker"],
    },
    mutator: { epoch: 0, identity: f.host.custody.identity },
  });
  expect((await f.prepare()).statusCode).toBe(202);
  let state = await f.state();
  const operation = state.operations.update;
  expect(operation.stage).toBe("ready");
  expect(operation.preparationExecution.owner).toMatchObject({
    kind: "installation",
    operationId: "update",
    attemptId: operation.attempt,
  });
  expect(operation.receipt.checks).toEqual([
    { entrypoint: "contract", status: "passed", outputBytes: 1, tail: "x" },
  ]);
  expect(Object.keys(state.consumedSettlements)).toEqual([
    operation.receipt.receiptRef,
  ]);
  await f.prepare();
  expect(f.manager.starts).toBe(1);
  expect((await f.state()).operations.update.preparationExecution).toEqual(
    operation.preparationExecution,
  );
  expect(
    (
      await requestReleaseHost(f.host.socketPath, "POST", "/v1/prepare", {
        ...f.request,
        expectedGeneration: 1,
      })
    ).statusCode,
  ).toBe(409);
  const claimed = await requestReleaseHost(
    f.host.socketPath,
    "POST",
    "/v1/reconcile",
    { operationId: "update", receiptRef: "forged" },
  );
  expect(claimed.statusCode).toBe(400);
  for (const request of [
    { ...f.request, preparationExecution: operation.preparationExecution },
    { ...f.request, operationId: ["update"] },
  ])
    expect(
      (
        await requestReleaseHost(
          f.host.socketPath,
          "POST",
          "/v1/prepare",
          request,
        )
      ).statusCode,
    ).toBe(400);
});

it.each([
  "old-manager",
  "ignored-property",
  "wrong-limit",
  "failed-attestation",
])("rejects %s before candidate admission", async (failure) => {
  const f = await fixture();
  if (failure === "old-manager") f.manager.version = "256";
  if (failure === "ignored-property") f.manager.ignoredProperty = true;
  if (failure === "wrong-limit") f.manager.wrongLimit = true;
  if (failure === "failed-attestation") f.manager.applied = false;
  await f.prepare();
  expect((await f.state()).operations.update.stage).toBe("verifying");
  expect((await f.state()).leases["prepared:update"]).toBeDefined();
  expect(f.manager.permits).toBe(0);
  if (failure === "old-manager") {
    expect(f.manager.starts).toBe(0);
    expect(
      (await f.host.owner.reconcile({ operationId: "update" })).stage,
    ).toBe("failed");
    expect((await f.state()).leases["prepared:update"]).toBeUndefined();
  }
});

it.each([
  [
    "missing allocation",
    /Original installer or received bootstrap custody is required/,
  ],
  [
    "spent installer grant",
    /An unused original installer allocation is required/,
  ],
  ["unreceived custody", /Original received-host journal requires completed parent delegation/],
])(
  "refuses restart with %s and leaves uncertain dispatch recovery with the live original custodian",
  async (failure, diagnostic) => {
    const f = await fixture();
    f.manager.partial = true;
    await f.prepare();
    const before = await f.state();
    const original = before.operations.update.preparationExecution;
    expect(before.operations.update.stage).toBe("verifying");
    expect(before.leases["prepared:update"]).toBeDefined();
    await f.host.close();
    await f.host.custody.assertCurrent();
    let restarted;
    await expect(async () => {
      restarted = createReleaseHost({
        ...f.options,
        ...(failure === "spent installer grant"
          ? { originalAllocation: f.host.originalAllocation }
          : failure === "unreceived custody"
            ? { originalAllocation: { custody: f.host.custody } }
            : {}),
      });
      hosts.push(restarted);
      await restarted.listen();
    }).rejects.toThrow(diagnostic);
    expect(restarted?.server).toBeUndefined();
    await expect(fs.lstat(f.host.socketPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await f.state()).toEqual(before);
    expect(f.manager.permits).toBe(0);
    await f.host.custody.assertCurrent();
    const reconciled = await f.host.owner.reconcile({ operationId: "update" });
    expect(reconciled.stage).toBe("ready");
    expect(reconciled.preparationExecution).toEqual(original);
    expect(f.manager.starts).toBe(1);
    expect(f.manager.permits).toBe(1);
  },
);

it.each(["live-descendant", "missing-supervisor", "reused-unit"])(
  "holds roots after %s without treating parent exit as completion",
  async (failure) => {
    const f = await fixture();
    if (failure === "live-descendant") f.manager.liveChild = true;
    if (failure === "missing-supervisor") {
      f.manager.final = false;
      f.manager.populated = 0;
    }
    if (failure === "reused-unit") f.manager.reuseAfterPermit = true;
    await f.prepare();
    expect((await f.state()).operations.update.stage).toBe("verifying");
    await expect(
      f.host.owner.reconcile({ operationId: "update" }),
    ).rejects.toThrow();
    expect((await f.state()).leases["prepared:update"]).toBeDefined();
  },
);

it.each(["cpu", "memory", "processes", "io"])(
  "rejects a fast completed check that exceeded its %s budget between observations",
  async (limit) => {
    const f = await fixture();
    const write = f.manager.io.writeFile;
    f.manager.io.writeFile = async (file, bytes) => {
      await write(file, bytes);
      if (file.endsWith("/permit.json")) f.manager.limit = limit;
    };
    await f.prepare();
    expect((await f.state()).operations.update.stage).toBe("verifying");
    expect(
      (await f.host.owner.reconcile({ operationId: "update" })).stage,
    ).toBe("failed");
  },
);

it("recovers the original binding after interrupted permit delivery within the same custody lifetime", async () => {
  const f = await fixture();
  const write = f.manager.io.writeFile;
  let rejectPermit = true;
  f.manager.io.writeFile = async (file, bytes) => {
    if (file.endsWith("/permit.json") && rejectPermit)
      throw new Error("Lost host before permit");
    return write(file, bytes);
  };
  await f.prepare();
  expect(f.manager.permits).toBe(0);
  expect((await f.state()).operations.update.stage).toBe("verifying");
  rejectPermit = false;
  expect((await f.host.owner.reconcile({ operationId: "update" })).stage).toBe(
    "ready",
  );
  expect(f.manager.starts).toBe(1);
});

it.each(["ENOSPC", "EDQUOT"])(
  "S1-F1 preserves original evidence after %s without temporary growth across explicit recovery failures",
  async (code) => {
    const f = await fixture();
    const rename = fs.rename.bind(fs);
    let rejectFinal = true;
    vi.spyOn(fs, "rename").mockImplementation((from, to) => {
      if (String(to).endsWith("/final.json") && rejectFinal)
        throw Object.assign(new Error("Receipt storage unavailable"), { code });
      return rename(from, to);
    });
    await f.prepare();
    expect((await f.state()).operations.update.stage).toBe("verifying");
    expect((await f.state()).leases["prepared:update"]).toBeDefined();
    const operation = (await f.state()).operations.update;
    const directory = path.join(
      f.options.root,
      "preparations",
      operation.attempt,
    );
    const inventories = [await fs.readdir(directory)];
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        f.host.owner.reconcile({ operationId: "update" }),
      ).rejects.toThrow("Receipt storage unavailable");
      inventories.push(await fs.readdir(directory));
      expect((await f.state()).operations.update.preparationExecution).toEqual(
        operation.preparationExecution,
      );
      expect((await f.state()).leases["prepared:update"]).toBeDefined();
    }
    expect(
      inventories.map((names) => names.filter((name) => name.endsWith(".tmp"))),
    ).toEqual([[], [], []]);
    rejectFinal = false;
    f.manager.clock += 100000;
    expect(
      (await f.host.owner.reconcile({ operationId: "update" })).stage,
    ).toBe("ready");
    expect(f.manager.starts).toBe(1);
  },
);

it("recovers an allocation persisted before journal attachment without inventing another execution", async () => {
  const f = await fixture();
  const transaction = f.host.journal.withTransaction.bind(f.host.journal);
  let rejectBinding = true;
  vi.spyOn(f.host.journal, "withTransaction").mockImplementation((change) =>
    transaction(async (state) => {
      const hadBinding = state.operations.update?.preparationExecution;
      const result = await change(state);
      if (
        !hadBinding &&
        state.operations.update?.preparationExecution &&
        rejectBinding
      )
        throw new Error("Lost journal before allocation attachment");
      return result;
    }),
  );
  await f.prepare();
  const op = (await f.state()).operations.update;
  expect(op.preparationExecution).toBeNull();
  const allocation = JSON.parse(
    await fs.readFile(
      path.join(f.options.root, "preparations", op.attempt, "allocation.json"),
      "utf8",
    ),
  );
  rejectBinding = false;
  const reconciled = await f.host.owner.reconcile({ operationId: "update" });
  expect(reconciled.stage).toBe("failed");
  expect(reconciled.preparationExecution).toEqual(allocation.scope.execution);
  expect(f.manager.starts).toBe(0);
});

it("keeps an installing producer's roots while reconcile and collection race it", async () => {
  const f = await fixture();
  let entered, release;
  const installing = new Promise((resolve) => {
    entered = resolve;
  });
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  const install = f.host.owner.store.install.bind(f.host.owner.store);
  let pause = true;
  vi.spyOn(f.host.owner.store, "install").mockImplementation(
    async (...args) => {
      if (pause) {
        pause = false;
        entered();
        await resume;
      }
      return install(...args);
    },
  );
  const request = requestReleaseHost(
    f.host.socketPath,
    "POST",
    "/v1/prepare",
    f.request,
  );
  await installing;
  try {
    await expect(
      f.host.owner.reconcile({ operationId: "update" }),
    ).rejects.toThrow("producer is still active");
    expect(await f.host.owner.collect()).toEqual([]);
    expect((await f.state()).leases["prepared:update"]).toBeDefined();
  } finally {
    release();
  }
  await request;
  await f.host.job?.finished;
  expect((await f.state()).operations.update.stage).toBe("ready");
});

it("rechecks ownership after proof I/O without keeping a registry transaction open", async () => {
  const f = await fixture();
  f.manager.partial = true;
  await f.prepare();
  const write = f.manager.io.writeFile;
  let raced = false;
  f.manager.io.writeFile = async (file, bytes) => {
    if (!raced && file.endsWith("/permit.json")) {
      raced = true;
      await f.host.journal.withTransaction((state) => {
        state.operations.update.settlementRevision++;
      });
    }
    return write(file, bytes);
  };
  await expect(
    f.host.owner.reconcile({ operationId: "update" }),
  ).rejects.toThrow("ownership changed");
  expect((await f.state()).leases["prepared:update"]).toBeDefined();
  expect(Object.keys((await f.state()).consumedSettlements)).toHaveLength(0);
});

it.each(["fixtureBytes", "fixtureInodes"])(
  "rejects zero %s before manager dispatch",
  async (key) => {
    const f = await fixture();
    f.manifest.budgets[key] = 0;
    await approveRelease({
      manifest: f.manifest,
      artifactDirectory: f.options.approvalDirectory,
      keyId: "fixture",
      privateKey: f.keys.privateKey,
      outputDirectory: f.options.approvalDirectory,
    });
    f.request.selection.digest = manifestDigest(f.manifest);
    await f.prepare();
    expect(f.manager.starts).toBe(0);
    expect((await f.state()).operations.update.diagnostic).toMatch(/budget/);
  },
);

it("settles failed checks through reconciliation without marking them ready", async () => {
  const f = await fixture();
  f.manager.failed = true;
  await f.prepare();
  expect((await f.state()).operations.update.stage).toBe("verifying");
  expect((await f.host.owner.reconcile({ operationId: "update" })).stage).toBe(
    "failed",
  );
  expect((await f.state()).leases["prepared:update"]).toBeUndefined();
});

it.each(["cpu", "memory", "processes", "io"])(
  "cancels only the bound candidate after a %s limit and retains uncertain roots",
  async (limit) => {
    const f = await fixture();
    f.manager.final = false;
    f.manager.limit = limit;
    await f.prepare();
    expect(f.manager.cancelled).toBeGreaterThan(0);
    expect((await f.state()).operations.update.stage).toBe("verifying");
    expect((await f.state()).leases["prepared:update"]).toBeDefined();
  },
);

it("keeps proof I/O outside transactions and rolls back failed journal consumption", async () => {
  const f = await fixture();
  f.manager.partial = true;
  await f.prepare();
  const transaction = f.host.journal.withTransaction.bind(f.host.journal);
  let blockCommit = true;
  vi.spyOn(f.host.journal, "withTransaction").mockImplementation((change) =>
    transaction(async (state) => {
      const result = await change(state);
      if (blockCommit) throw new Error("Injected journal commit failure");
      return result;
    }),
  );
  await expect(
    f.host.owner.reconcile({ operationId: "update" }),
  ).rejects.toThrow("journal commit failure");
  expect(Object.keys((await f.state()).consumedSettlements)).toHaveLength(0);
  expect((await f.state()).leases["prepared:update"]).toBeDefined();
  blockCommit = false;
  expect((await f.host.owner.reconcile({ operationId: "update" })).stage).toBe(
    "ready",
  );
  expect(f.manager.starts).toBe(1);
});

it("requires explicit finite profiles without inherited or unlimited budgets", () => {
  for (const key of Object.keys(profile).filter(
    (key) => typeof profile[key] === "number",
  )) {
    const { [key]: removed, ...missing } = profile;
    expect(() => validateExecutionProfile(missing)).toThrow();
    expect(() =>
      validateExecutionProfile({ ...profile, [key]: Infinity }),
    ).toThrow();
  }
  expect(() =>
    validateExecutionProfile({ ...profile, userManager: true }),
  ).toThrow();
});

it.each([
  "shared-namespaces",
  "shared-ipc",
  "unaccounted-filesystem",
  "unprivileged-host",
])("rejects %s before candidate admission", async (failure) => {
  const f = await fixture();
  if (failure === "shared-namespaces") f.manager.sharedNamespace = true;
  if (failure === "shared-ipc") f.manager.sharedIPC = true;
  if (failure === "unaccounted-filesystem")
    f.manager.unaccountedFilesystem = true;
  if (failure === "unprivileged-host") f.manager.io.uid = () => 1000;
  await f.prepare();
  expect(f.manager.permits).toBe(0);
  expect((await f.state()).operations.update.stage).toBe("verifying");
  expect((await f.state()).leases["prepared:update"]).toBeDefined();
});

it.each(["timeout", "output-limit", "cancelled"])(
  "settles %s checks without allowing Ready",
  async (status) => {
    const f = await fixture();
    f.manager.checkStatus = status;
    await f.prepare();
    expect((await f.state()).operations.update.stage).toBe("verifying");
    expect(
      (await f.host.owner.reconcile({ operationId: "update" })).stage,
    ).toBe("failed");
  },
);

it("holds completed roots when manager accounting is unavailable", async () => {
  const f = await fixture();
  f.manager.unavailableAccounting = true;
  await f.prepare();
  expect((await f.state()).operations.update.stage).toBe("verifying");
  await expect(
    f.host.owner.reconcile({ operationId: "update" }),
  ).rejects.toThrow("accounting");
  expect((await f.state()).leases["prepared:update"]).toBeDefined();
});

it("rejects expanded shared arguments before dispatch and preserves readable no-dispatch evidence", async () => {
  const f = await fixture();
  f.manifest.entrypoints.contract.args = ["x".repeat(50000)];
  f.manifest.checks = Array.from({ length: 50 }, () => ({
    ...f.manifest.checks[0],
    maxOutputBytes: 1,
  }));
  await approveRelease({
    manifest: f.manifest,
    artifactDirectory: f.options.approvalDirectory,
    keyId: "fixture",
    privateKey: f.keys.privateKey,
    outputDirectory: f.options.approvalDirectory,
  });
  f.request.selection.digest = manifestDigest(f.manifest);
  await f.prepare();
  expect(f.manager.starts).toBe(0);
  expect((await f.state()).operations.update.diagnostic).toMatch(
    /plan exceeds/,
  );
  expect((await f.host.owner.reconcile({ operationId: "update" })).stage).toBe(
    "failed",
  );
});

it("encodes each device limit as a separate system-manager assignment", () => {
  const manager = new SystemdCandidateManager();
  const args = manager.properties({
    plan: {
      rootfs: "/artifact/rootfs",
      components: [],
      profile: {
        ...profile,
        ioDevices: [
          { path: "/dev/a", id: "8:0" },
          { path: "/dev/b", id: "8:1" },
        ],
      },
    },
    control: "/private/control",
    events: "/private/events",
  });
  for (const field of [
    "IOReadBandwidthMax",
    "IOWriteBandwidthMax",
    "IOReadIOPSMax",
    "IOWriteIOPSMax",
  ]) {
    const assignments = args.filter((arg) =>
      arg.startsWith(`--property=${field}=`),
    );
    expect(assignments).toHaveLength(2);
    assignments.forEach((arg) =>
      expect(arg).toMatch(/^--property=\w+=\/dev\/[ab] \d+$/),
    );
  }
});

it("makes bound control records readable by the dynamic user under a restrictive host umask", async () => {
  const f = await fixture();
  const previous = process.umask(0o077);
  try {
    await f.prepare();
    expect((await f.state()).operations.update.stage).toBe("ready");
    const control = f.manager.current.control;
    expect((await fs.stat(control)).mode & 0o777).toBe(0o755);
    for (const name of ["permit.json", "cancel.json", "finish.json"])
      expect((await fs.stat(path.join(control, name))).mode & 0o777).toBe(
        0o644,
      );
  } finally {
    process.umask(previous);
  }
});

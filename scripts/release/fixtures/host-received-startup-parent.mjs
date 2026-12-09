import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OriginalInstaller } from "../original-installer.mjs";
import { ReleaseJournal } from "../journal.mjs";
import { InstallationOwner } from "../release-owner.mjs";
import { SystemdOriginalPlacement } from "../systemd-original-placement.mjs";

const [directory, startup, packagedDirectory] = process.argv.slice(2);
const root = path.join(
  startup === "packaged" ? packagedDirectory : directory,
  "installation",
);
let child;
let closed;
let terminating;
function terminate() {
  terminating ??= (async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await closed.catch(() => {});
    }
    process.exit(1);
  })();
}
process.once("SIGTERM", terminate);
process.once("disconnect", terminate);

function send(target, message) {
  return new Promise((resolve, reject) =>
    target.send(message, (error) => (error ? reject(error) : resolve())),
  );
}

function mailbox(target) {
  const messages = [];
  const waiters = new Map();
  let failure;
  const failed = (error) => {
    failure ??= error;
    for (const waiter of waiters.values()) waiter.reject(failure);
    waiters.clear();
  };
  target.on("error", failed);
  target.once("exit", () =>
    failed(
      new Error("Original native startup child exited before its report."),
    ),
  );
  target.on("message", (message) => {
    if (message?.type === "fixture-failure")
      return failed(new Error(message.message));
    assert.ok(
      messages.length < 16,
      "Native startup fixture messages exceeded their bound.",
    );
    const waiter = waiters.get(message?.type);
    if (waiter) {
      waiters.delete(message.type);
      waiter.resolve(message);
    } else messages.push(message);
  });
  return async (type) => {
    if (failure) throw failure;
    const index = messages.findIndex((message) => message?.type === type);
    if (index >= 0) return messages.splice(index, 1)[0];
    assert.ok(!waiters.has(type));
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          waiters.delete(type);
          reject(new Error(`Native received startup did not report ${type}.`));
        }, 10_000);
        waiters.set(type, { resolve, reject });
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

function modeledPlacementIO() {
  const oldUnit = "native-ipc-fixture-old.service";
  const groups = new Map([[process.pid, `/fixture/${oldUnit}`]]);
  const units = new Map([[oldUnit, `/fixture/${oldUnit}`]]);
  const calls = [];
  return {
    calls,
    uid: () => process.geteuid(),
    readlink: (file) =>
      fs.readlink(file === "/proc/1/ns/mnt" ? "/proc/self/ns/mnt" : file),
    readFile: async (file) => {
      const membership = file.match(/^\/proc\/(\d+)\/cgroup$/);
      if (membership)
        return `0::${groups.get(Number(membership[1])) ?? groups.get(process.pid)}\n`;
      if (
        file.startsWith("/sys/fs/cgroup/") &&
        file.endsWith("/cgroup.procs")
      ) {
        const group = file.slice(
          "/sys/fs/cgroup".length,
          -"/cgroup.procs".length,
        );
        return [...groups]
          .filter(([, member]) => member === group)
          .map(([pid]) => pid)
          .join("\n");
      }
      if (file.startsWith("/sys/fs/cgroup/") && file.endsWith("/cgroup.stat"))
        return "nr_descendants 0\nnr_dying_descendants 0\n";
      assert.ok(
        file === "/proc/sys/kernel/random/boot_id" ||
          /^\/proc\/\d+\/stat$/.test(file),
      );
      return fs.readFile(file, "utf8");
    },
    exec: async (file, args) => {
      calls.push({ file, args });
      if (file === "/usr/bin/busctl") {
        if (args.includes("GetNameOwner")) return 's ":1.304"\n';
        if (args.includes("GetConnectionUnixProcessID"))
          return `u ${process.pid}\n`;
        if (args.includes("GetConnectionUnixUser"))
          return `u ${process.geteuid()}\n`;
        assert.equal(args[6], "StartTransientUnit");
        const unit = args[8];
        const pid = Number(args[args.indexOf("PIDs") + 3]);
        assert.ok(Number.isSafeInteger(pid) && pid > 0);
        if (pid === process.pid) assert.ok(unit.startsWith("cloudx-installer-"));
        const group = `/fixture/${unit}`;
        groups.set(pid, group);
        units.set(unit, group);
        return 'o "/org/freedesktop/systemd1/job/304"\n';
      }
      assert.equal(file, "/usr/bin/systemctl");
      assert.equal(args[1], "show");
      if (args.includes("--property=Version")) return "Version=257\n";
      const group = units.get(args[2]);
      assert.ok(
        group,
        "Only the explicit modeled old and child fixture units exist.",
      );
      return `LoadState=loaded\nActiveState=active\nInvocationID=${"a".repeat(32)}\nControlGroup=${group}\nKillMode=control-group\nSendSIGKILL=yes\n`;
    },
  };
}

async function configuration() {
  const portReservation = net.createServer();
  await new Promise((resolve, reject) => {
    portReservation.once("error", reject);
    portReservation.listen(0, "127.0.0.1", resolve);
  });
  const port = portReservation.address().port;
  await new Promise((resolve, reject) =>
    portReservation.close((error) => (error ? reject(error) : resolve())),
  );
  const config = {
    root,
    socketPath: path.join(directory, "control.sock"),
    approvalDirectory: path.join(directory, "approved"),
    trustedKeys: {
      fixture: generateKeyPairSync("ed25519").publicKey.export({
        type: "spki",
        format: "pem",
      }),
    },
    executionProfile: {
      id: "native-ipc-control-only",
      rootfsComponentId: "rootfs",
      rootfsDigest: `sha256:${"a".repeat(64)}`,
      pythonPath: "/usr/bin/python3",
      runnerPath: "/runner.py",
      memoryBytes: 64 * 1024 ** 2,
      maxProcesses: 8,
      cpuQuotaPercent: 10,
      cpuTimeMs: 1000,
      wallTimeMs: 1000,
      stopTimeoutMs: 100,
      fixtureBytes: 4096,
      fixtureInodes: 8,
      maxOutputBytes: 4096,
      ioReadBytes: 1024,
      ioWriteBytes: 1024,
      ioBytesPerSecond: 1024,
      ioOperationsPerSecond: 8,
      ioDevices: [{ id: "8:1", path: "/dev/control-only" }],
      pollIntervalMs: 10,
    },
    roleConfigurations: {},
    ingress: {
      host: "127.0.0.1",
      port,
      trustedOrigins: [`http://127.0.0.1:${port}`],
    },
  };
  const file = path.join(directory, `${startup}.json`);
  await fs.writeFile(file, JSON.stringify(config), { mode: 0o600 });
  return file;
}

async function run() {
  const configurationFile = await configuration();
  const modeledIO = modeledPlacementIO();
  const placement = new SystemdOriginalPlacement({ io: modeledIO });
  const allocation = await OriginalInstaller.allocate({
    root,
    domains: ["session", "broker"],
    hostInstanceId: randomUUID(),
    placement,
  });
  const journal = new ReleaseJournal(root);
  journal.bindOriginalMutator(allocation.custody, { epoch: 0 });
  const owner = new InstallationOwner({ journal });
  owner.bindBootstrapCustody(allocation.custody);
  await owner.initializeBootstrapInstaller(allocation.grant);
  const expectedMutator = journal.readExisting((state) =>
    structuredClone(state.handoffs["original-bootstrap"].mutator),
  );
  const reference = {
    operationId: "bounded-native-ipc",
    attempt: "fixture-attempt",
    transferId: randomUUID(),
  };
  let entry = fileURLToPath(
    new URL("./host-received-startup-child.mjs", import.meta.url),
  );
  const boundedNodeFixture = path.join(directory, "bounded-node-fixture");
  assert.ok(!process.execPath.includes("'"));
  await fs.writeFile(
    boundedNodeFixture,
    `#!/bin/sh\nexec '${process.execPath}' --max-old-space-size=1536 "$@"\n`,
    { mode: 0o700 },
  );
  let packaged;
  if (startup === "packaged") {
    const { packReceivedHostFixture } =
      await import("./host-received-startup-package.mjs");
    packaged = await packReceivedHostFixture({
      directory,
      root,
      configurationFile,
    });
    entry = packaged.entry;
  }
  const oldScope = await placement.captureOriginalScope();
  const cancellation = new AbortController();
  const invocation = await placement.launchBootstrap({
    allocation: {
      root,
      topology: "original-host-child",
      transferId: reference.transferId,
      command: packaged ? packaged.launcher : boundedNodeFixture,
      entry,
      configurationFile,
      args: [entry, configurationFile],
      stopOwners: { old: allocation.custody.identity },
    },
    stopScopes: [oldScope],
    signal: cancellation.signal,
  });
  child = invocation.child;
  closed = once(child, "close");
  const receive = mailbox(child);
  const target = {
    hostInstanceId: reference.transferId,
    pid: invocation.execution.pid,
    processIdentity: invocation.execution.processIdentity,
    pidNamespace: invocation.execution.pidNamespace,
  };
  await journal.withTransaction((state) => {
    const manifest = packaged
      ? packaged.manifest
      : {
          release: "bounded-native-ipc-reservation",
          components: [{ digest: `sha256:${"a".repeat(64)}` }],
        };
    const digest = packaged
      ? packaged.approvedDigest
      : `sha256:${"b".repeat(64)}`;
    state.operations[reference.operationId] = {
      id: reference.operationId,
      attempt: reference.attempt,
      stage: "ready",
      expectedGeneration: 0,
      manifestDigest: digest,
      manifest,
    };
    state.handoffs["original-bootstrap"] = {
      ...state.handoffs["original-bootstrap"],
      ...reference,
      stage: "reserved",
      bootstrap: packaged
        ? {
            topology: "original-host-child",
            command: process.execPath,
            entry,
            configurationFile,
          }
        : { topology: "original-host-child" },
      ...(packaged
        ? {
            previous: null,
            selected: {
              generation: 1,
              manifestDigest: digest,
              components: manifest.components.map(
                (component) => component.digest,
              ),
              runtimes: Object.fromEntries(
                ["host", "broker", "lifecycle", "web"].map((role) => [
                  role,
                  {
                    generation: 1,
                    manifestDigest: digest,
                    componentDigest: packaged.componentDigest,
                  },
                ]),
              ),
              contracts: manifest.contracts,
              operationId: reference.operationId,
            },
          }
        : {}),
      deadlineMs: 10_000,
      helper: {
        stage: "placed",
        identity: target,
        unit: invocation.unit,
        manager: { unit: invocation.unit, ...invocation.binding },
      },
      ownership: null,
    };
    state.leases[`bootstrap:${reference.transferId}`] = {
      kind: "pending",
      components: manifest.components.map((component) => component.digest),
      consumer: { type: "bootstrap-transfer", ...reference },
    };
  });
  await send(child, { type: "fixture-start" });
  await receive("fixture-receiving");
  const lockReceipt = await allocation.custody.offer({
    placement,
    invocation,
    transfer: reference,
    target,
    signal: cancellation.signal,
  });
  const nextMutator = {
    epoch: expectedMutator.epoch + 1,
    identity: target,
    transferId: reference.transferId,
  };
  const delegated = await owner.delegateBootstrapMutator(reference, {
    expectedMutator,
    nextMutator,
    lockReceipt,
  });
  assert.equal(delegated.stage, "helper-custody");
  await assert.rejects(
    journal.withTransaction(() => {
      throw new Error(
        "The original parent must not enter another writer reducer.",
      );
    }),
    /revoked, closed or unknown/,
  );
  await allocation.custody.closeDelegatedCopy();
  await send(child, {
    type: "cloudx-bootstrap-mutator-commit",
    transfer: reference,
    mutator: nextMutator,
  });
  const acknowledged = await receive("cloudx-bootstrap-mutator-ready");
  assert.deepEqual(acknowledged.mutator, nextMutator);
  const ready = await receive("fixture-ready");
  assert.deepEqual(ready.identity, target);
  assert.equal(allocation.placement, placement);
  assert.deepEqual(
    modeledIO.calls.filter(({ args }) => args.includes("StartTransientUnit"))
      .map(({ args }) => ({ unit: args[8], pid: Number(args[args.indexOf("PIDs") + 3]) })),
    [
      { unit: `cloudx-installer-${allocation.grant.allocationId}.scope`, pid: process.pid },
      { unit: `cloudx-bootstrap-${reference.transferId}.scope`, pid: child.pid },
    ],
  );
  const stop = once(process, "message");
  await send(process, {
    ...ready,
    type: "ready",
    parentWriterRevoked: true,
    ...(packaged ? { installedBytes: packaged.installedBytes } : {}),
  });
  const [command] = await stop;
  assert.equal(command.type, "fixture-stop");
  await send(child, { type: "fixture-stop" });
  assert.deepEqual(await closed, [0, null]);
}

try {
  await run();
  process.exit(0);
} catch (error) {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await closed.catch(() => {});
  }
  await send(process, {
    type: "failure",
    message: String(error.stack).slice(0, 8192),
  }).catch(() => {});
  process.exit(1);
}

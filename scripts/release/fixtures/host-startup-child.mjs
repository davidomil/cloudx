import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { on } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { createFreshReleaseHost, createReleaseHost } from "../host.mjs";
import { ReleaseJournal } from "../journal.mjs";
import {
  OriginalInstaller,
  assertOriginalInstallerGrant,
} from "../original-installer.mjs";
import { InstallationOwner } from "../release-owner.mjs";
import { SystemdOriginalPlacement } from "../systemd-original-placement.mjs";
import { processIdentity } from "../process-identity.mjs";
import { originalInstallerPlacementSource } from "./original-installer-placement-source.mjs";

const [directory, scenario] = process.argv.slice(2);
const root = path.join(directory, "installation");
const socketPath = path.join(directory, "control.sock");
const domains = ["session", "broker"];
const managerCalls = [];
const modeledPlacement = originalInstallerPlacementSource({
  identity: await processIdentity(process.pid),
  pidNamespace: await fs.readlink(`/proc/${process.pid}/ns/pid`),
});
const managerIO = Object.fromEntries(
  ["exec", "readFile", "readlink", "writeFile", "sleep", "now", "uid"].map(
    (method) => [
      method,
      () => {
        managerCalls.push(method);
        throw new Error(
          `Control-only startup must not use manager IO: ${method}`,
        );
      },
    ],
  ),
);
const options = {
  root,
  socketPath,
  approvalDirectory: path.join(directory, "approved"),
  trustedKeys: {
    fixture: generateKeyPairSync("ed25519").publicKey.export({
      type: "spki",
      format: "pem",
    }),
  },
  executionProfile: {
    id: "control-only",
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
  managerIO,
  placementIO: modeledPlacement.io,
};

function report(message) {
  assert.deepEqual(managerCalls, []);
  return new Promise((resolve, reject) => {
    process.send({ ...message, managerCalls, placementMode: "modeled", placementCalls: modeledPlacement.commands.length }, (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

function bootstrapState(journal) {
  return journal.readExisting((state) =>
    structuredClone({
      revision: state.revision,
      active: state.active,
      bootstrap: state.handoffs["original-bootstrap"],
    }),
  );
}

class ProtocolTestDoubles {
  constructor(host) {
    this.host = host;
    this.traces = {
      prepare: [],
      promote: [],
      observe: [],
      reconcile: [],
      collect: [],
      resolve: [],
    };
    this.concurrentRequests = new Promise((resolve) => {
      let preparations = 0;
      host.server.on("request", (request) => {
        if (
          request.method === "POST" &&
          request.url === "/v1/prepare" &&
          ++preparations === 2
        )
          resolve();
      });
    });
    host.owner.prepare = this.preparationRun.bind(this);
    host.owner.promote = this.promotionRun.bind(this);
    host.owner.observe = this.observationRun.bind(this);
    host.owner.reconcile = this.reconciliationRun.bind(this);
    host.owner.collect = this.collectionRun.bind(this);
    host.catalog.resolve = this.catalogResolve.bind(this);
  }

  async preparationRun({ onAdmitted, ...input }) {
    this.traces.prepare.push(input);
    const {
      operationId,
      manifest,
      approvedDigest,
      requestSelection,
      expectedGeneration,
    } = input;
    const existing = (await this.host.journal.read()).operations[operationId];
    if (existing) {
      onAdmitted();
      return existing;
    }
    await this.host.journal.withTransaction((state) => {
      state.operations[operationId] = {
        id: operationId,
        stage: "preparing",
        manifestDigest: approvedDigest,
        manifest,
        requestSelection,
        intent: "prepare",
        expectedGeneration,
      };
    });
    const pending = new Promise((resolve) => {
      this.pendingFinish = resolve;
    });
    onAdmitted();
    await pending;
    await this.host.journal.withTransaction((state) => {
      state.operations[operationId].stage = "ready";
    });
  }

  async preparationFinish() {
    if (!this.pendingFinish) return;
    const operationId = this.host.job.id;
    this.pendingFinish();
    await this.host.job.finished;
    assert.equal(
      this.host.journal.readExisting(
        (state) => state.operations[operationId].stage,
      ),
      "ready",
    );
    this.pendingFinish = undefined;
  }

  async promotionRun(input) {
    this.traces.promote.push(input);
    return input;
  }

  async observationRun(input) {
    this.traces.observe.push(input);
    return input;
  }

  async reconciliationRun(input) {
    this.traces.reconcile.push(input);
    return input;
  }

  async collectionRun() {
    this.traces.collect.push({});
    return [];
  }

  async catalogResolve(selection) {
    this.traces.resolve.push(selection);
    await this.channelGate;
    if (this.channelMoved) throw new Error("Channel moved");
    return {
      manifest: { release: selection.digest ?? "stable", components: [] },
      approvedDigest: selection.digest ?? `sha256:${"a".repeat(64)}`,
    };
  }
}

async function secondHostRefuse(host) {
  const before = bootstrapState(host.journal);
  const endpoint = await fs.lstat(socketPath);
  const receipt = await fs.readFile(path.join(root, "host-endpoint.json"));
  const second = createReleaseHost({
    ...options,
    originalAllocation: host.originalAllocation,
  });
  assert.equal(second.originalAllocation, host.originalAllocation);
  await assert.rejects(
    () => second.listen(),
    /An unused original installer allocation is required/,
  );
  assert.equal(second.server, undefined);
  assert.equal(second.custody, host.custody);
  assert.deepEqual(bootstrapState(host.journal), before);
  const after = await fs.lstat(socketPath);
  assert.equal(after.dev, endpoint.dev);
  assert.equal(after.ino, endpoint.ino);
  assert.deepEqual(
    await fs.readFile(path.join(root, "host-endpoint.json")),
    receipt,
  );
  await host.custody.assertCurrent();
}

async function run() {
  assert.ok(process.connected);
  assert.ok(
    [
      "fresh",
      "copied-allocation",
      "foreign-allocation",
      "substituted-placement",
      "existing-root",
      "protocol",
    ].includes(scenario),
  );
  if (["copied-allocation", "foreign-allocation", "substituted-placement"].includes(scenario)) {
    const allocation = await OriginalInstaller.allocate({
      root:
        scenario === "foreign-allocation"
          ? path.join(directory, "foreign")
          : root,
      domains,
      hostInstanceId: randomUUID(),
      placement: new SystemdOriginalPlacement({ io: modeledPlacement.io }),
    });
    let host;
    await assert.rejects(
      async () => {
        host = createReleaseHost({
          ...options,
          originalAllocation: {
            ...allocation,
            grant: scenario === "copied-allocation" ? structuredClone(allocation.grant) : allocation.grant,
            placement: scenario === "substituted-placement" ? new SystemdOriginalPlacement({ io: modeledPlacement.io }) : allocation.placement,
          },
        });
        assert.ok(host.owner instanceof InstallationOwner);
        assert.ok(host.journal instanceof ReleaseJournal);
        await host.listen();
      },
      scenario === "copied-allocation"
        ? /original installer grant and custody/i
        : scenario === "substituted-placement"
          ? /original installer placement owner/i
          : /Original installation lock custody belongs to another host or root/,
    );
    assert.equal(host?.server, undefined);
    await assert.rejects(fs.lstat(socketPath), { code: "ENOENT" });
    await assert.rejects(fs.lstat(path.join(root, "registry.sqlite")), { code: "ENOENT" });
    await assertOriginalInstallerGrant(allocation.grant, {
      root: allocation.grant.root,
      domains,
      custody: allocation.custody,
    });
    await report({
      type: "refused",
      allocation: allocation.grant,
      identity: allocation.custody.identity,
    });
    return;
  }

  const host = await createFreshReleaseHost(options, { domains });
  assert.ok(host.owner instanceof InstallationOwner);
  assert.ok(host.journal instanceof ReleaseJournal);
  assert.equal(host.owner.journal, host.journal);
  assert.equal(host.ingress, undefined);
  assert.equal(await host.listen(), host);
  assert.equal(host.custody, host.originalAllocation.custody);
  await host.custody.assertCurrent();
  const before = bootstrapState(host.journal);
  assert.equal(before.revision, 1);
  assert.equal(before.bootstrap.stage, "installer-custody");
  assert.deepEqual(before.bootstrap.mutator.identity, host.custody.identity);
  await assert.rejects(
    () =>
      assertOriginalInstallerGrant(host.originalAllocation.grant, {
        root,
        domains,
        custody: host.custody,
      }),
    /An unused original installer allocation is required/,
  );
  if (scenario === "existing-root") {
    const endpoint = await fs.lstat(socketPath);
    await assert.rejects(() => createFreshReleaseHost(options, { domains }), /cannot be replayed/);
    assert.deepEqual(bootstrapState(host.journal), before);
    const after = await fs.lstat(socketPath);
    assert.equal(after.dev, endpoint.dev);
    assert.equal(after.ino, endpoint.ino);
    await host.custody.assertCurrent();
  }
  const protocol =
    scenario === "protocol" ? new ProtocolTestDoubles(host) : undefined;
  const commands = on(process, "message");
  await report({
    type: "ready",
    allocation: host.originalAllocation.grant,
    identity: host.custody.identity,
    status: await host.status(),
  });
  try {
    for await (const [command, handle] of commands) {
      assert.equal(handle, undefined);
      if (command === "stop") {
        if (protocol) await protocol.preparationFinish();
        break;
      }
      assert.ok(protocol, "Genuine startup scenarios accept only stop.");
      switch (command) {
        case "hold-channel":
          assert.equal(protocol.channelGate, undefined);
          protocol.channelGate = new Promise((resolve) => {
            protocol.releaseChannel = resolve;
          });
          break;
        case "wait-concurrent":
          await protocol.concurrentRequests;
          break;
        case "release-channel":
          assert.ok(protocol.releaseChannel);
          protocol.releaseChannel();
          break;
        case "finish":
          assert.ok(
            protocol.pendingFinish,
            "No mocked preparation is pending.",
          );
          await protocol.preparationFinish();
          break;
        case "trace":
          break;
        case "move-channel":
          protocol.channelMoved = true;
          break;
        case "second-host":
          await secondHostRefuse(host);
          break;
        default:
          assert.fail("Unknown fixed protocol-fixture command.");
      }
      await report({ type: command, traces: protocol.traces });
    }
  } finally {
    await commands.return();
  }
  await host.close();
  assert.equal(host.server.listening, false);
  await assert.rejects(fs.lstat(socketPath), { code: "ENOENT" });
  await host.custody.assertCurrent();
  assert.deepEqual(managerCalls, []);
}

setTimeout(() => {
  console.error("Control-host startup child exceeded its 20-second lifetime.");
  process.exit(1);
}, 20_000);
process.once("disconnect", () => process.exit(1));

try {
  await run();
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}

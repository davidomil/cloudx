import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function modeledSelfPlacement() {
  let manager;
  let originalManager;
  const calls = [];
  return {
    calls,
    bind(value) {
      assert.equal(manager, undefined);
      manager = structuredClone(value);
      originalManager = structuredClone(value);
    },
    drift() {
      manager.invocationId = "b".repeat(32);
    },
    restore() {
      manager = structuredClone(originalManager);
    },
    io: {
      uid: () => process.geteuid(),
      readlink: (file) => fs.readlink(file),
      readFile: (file) => {
        assert.ok(
          manager,
          "Bind the actual placed native child's saved manager identity first.",
        );
        if (file === `/proc/${process.pid}/cgroup`)
          return `0::${manager.controlGroup}\n`;
        assert.ok(
          file === "/proc/sys/kernel/random/boot_id" ||
            file === `/proc/${process.pid}/stat`,
        );
        return fs.readFile(file, "utf8");
      },
      exec: async (file, args) => {
        calls.push({ file, args });
        assert.equal(file, "/usr/bin/systemctl");
        assert.equal(args[1], "show");
        assert.equal(args[2], manager.unit);
        assert.equal(args.length, 7);
        return `LoadState=loaded\nActiveState=active\nInvocationID=${manager.invocationId}\nControlGroup=${manager.controlGroup}\n`;
      },
    },
  };
}

export async function observePackagedHost(host, placement) {
  const reference = host.originalAllocation.reference;
  const active = await host.owner.commitBootstrapSelection(reference, {
    helperIdentity: host.custody.identity,
  });
  const observation = await host.installationHost.observe(active);
  const validate = (value) =>
    host.journal.readExisting((state) =>
      host.installationHost.assertObservation(state, value),
    );
  validate(observation);
  assert.throws(
    () => validate(structuredClone(observation)),
    /unchanged original installation host observation/,
  );
  const originalInstance = observation.instanceId;
  observation.instanceId = "changed-observation";
  assert.throws(
    () => validate(observation),
    /unchanged original installation host observation/,
  );
  observation.instanceId = originalInstance;
  validate(observation);
  placement.drift();
  await assert.rejects(
    host.installationHost.observe(active),
    /retain its original placed scope and process identity/,
  );
  placement.restore();
  const originalCommand = host.journal.readExisting(
    (state) => state.handoffs["original-bootstrap"].bootstrap.command,
  );
  assert.equal(originalCommand, process.execPath);
  await host.journal.withTransaction((state) => {
    state.handoffs["original-bootstrap"].bootstrap.command = path.join(
      host.root,
      "not-the-original-interpreter",
    );
  });
  await assert.rejects(
    host.installationHost.observe(active),
    /original fixed interpreter and bootstrap invocation/,
  );
  await host.journal.withTransaction((state) => {
    state.handoffs["original-bootstrap"].bootstrap.command = originalCommand;
  });
  const manifest = host.journal.readExisting((state) =>
    structuredClone(state.operations[reference.operationId].manifest),
  );
  const alternate = manifest.components.find(
    (component) => component.id === "unselected-observer-fixture",
  );
  const alternatePath = path.join(
    host.store.componentPath(alternate.digest),
    "installation-host.mjs",
  );
  assert.equal(
    await host.store.verify(
      host.store.componentPath(alternate.digest),
      alternate,
    ),
    true,
  );
  const { OriginalInstallationHost } = await import(
    pathToFileURL(alternatePath).href
  );
  const misplaced = new OriginalInstallationHost({
    custody: host.custody,
    journal: host.journal,
    store: host.store,
    placement: host.placement,
    endpoint: host.socketPath,
  });
  misplaced.assertOwner(host.custody, host.journal);
  await assert.rejects(
    misplaced.observe(active),
    /module must belong to the selected immutable host closure/,
  );
  const observed = await host.installationHost.observe(active);
  validate(observed);
  assert.equal(observed.owner.pid, process.pid);
  assert.equal(observed.endpoint, host.socketPath);
  assert.equal(observed.admission, "active");
  assert.equal((await fs.lstat(host.socketPath)).mode & 0o777, 0o600);
  assert.match(observed.endpointIdentity.socketInode, /^\d+$/);
  assert.equal(observed.launchRef, undefined);
  const sourceModule = fileURLToPath(
    new URL("../installation-host.mjs", import.meta.url),
  );
  assert.equal(
    sourceModule,
    path.join(
      host.store.componentPath(active.runtimes.host.componentDigest),
      "installation-host.mjs",
    ),
  );
  const original = await fs.lstat(sourceModule);
  assert.ok(
    original.isFile() && !original.isSymbolicLink() && original.nlink === 1,
  );
  assert.equal(original.mode & 0o777, 0o444);
  return {
    module: sourceModule,
    observation: observed,
    negativeProbes: [
      "copied-observation",
      "changed-observation",
      "scope-drift",
      "wrong-command",
      "wrong-module",
    ],
    modeledManagerCalls: placement.calls.length,
  };
}

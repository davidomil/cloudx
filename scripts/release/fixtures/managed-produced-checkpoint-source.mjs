import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { fileURLToPath } from "node:url";
import * as manifestSource from "../manifest.mjs";
import { ReleaseJournal } from "../journal.mjs";
import { OriginalInstallationLock } from "../installation-lock.mjs";
import { InstallationRestartReconciler } from "../installation-restart-reconciler.mjs";
import { managedControlGroup, managedHostKernelIO } from "../managed-host-kernel-io.mjs";
import { modeledPlacement, temporaryInstallation, releaseFixture } from "./managed-placement-source.mjs";

export async function producedCheckpointFixture(mode = "cold-boot") {
  assert(["cold-boot", "same-boot"].includes(mode));
  const resources = [];
  const close = async () => {
    const errors = [];
    for (const resource of resources.splice(0).reverse()) {
      try { if (resource.database) resource.database.close(); else await releaseFixture(resource); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Owned checkpoint source fixture cleanup failed.");
  };
  try {
    const temporary = await temporaryInstallation();
    resources.push(temporary);
    await fs.mkdir(temporary.root, { mode: 0o700 });
    const coordinator = await modeledPlacement();
    const journal = new ReleaseJournal(temporary.root);
    await journal.initialize();
    const bootId = mode === "cold-boot" ? randomUUID() : coordinator.state.self.bootId;
    const sourceFile = new URL("../managed-installation-host.mjs", import.meta.url);
    const core = path.dirname(fileURLToPath(sourceFile));
    const startupFile = path.join(temporary.directory, "startup.json");
    const hash = letter => "sha256:" + letter.repeat(64);
    const manifest = { components: [
      { id: "core", digest: hash("a"), dependencies: ["node"], files: [{ path: "managed-installation-host.mjs" }] },
      { id: "node", digest: hash("b"), dependencies: [], files: [{ path: path.basename(process.execPath) }] },
    ], entrypoints: { host: { componentId: "core", path: "managed-bootstrap-entry.mjs" },
      bootstrap: { componentId: "core", path: "managed-bootstrap-entry.mjs" },
      node: { componentId: "node", path: path.basename(process.execPath) } } };
    const selected = { generation: 1, manifestDigest: manifestSource.manifestDigest(manifest), componentDigest: hash("a") };
    const active = { generation: 1, operationId: "first", manifestDigest: selected.manifestDigest, runtimes: { host: selected } };
    const self = { ...coordinator.state.self, pid: 701, parentPID: 42, startTime: "99", bootId, executable: process.execPath };
    const manager = { ...coordinator.state.manager, pid: 42 };
    const unit = { ...coordinator.state.unit, invocationId: "b".repeat(32), mainPID: self.pid,
      activeState: "active", subState: "running", notifyAccess: "main" };
    const service = { self, manager, unit };
    const identity = { hostInstanceId: "original-C", pid: self.pid, processIdentity: bootId + ":" + self.startTime, pidNamespace: self.pidNamespace };
    const transfer = { kind: "original-bootstrap", schema: 1, operationId: "first", attempt: "attempt", transferId: randomUUID(),
      stage: "ownership-committed", previous: null, selected: active, ownerHostInstanceId: identity.hostInstanceId,
      mutator: { epoch: 1, transferId: "first-delegation", identity }, helper: { identity, manager: {
        unit: unit.id, invocationId: unit.invocationId, controlGroup: unit.controlGroup, ...manager,
      } }, bootstrap: { topology: "managed-service-child", bootTargetDigest: hash("d"),
        service: { unit: unit.id, invocationId: unit.invocationId, controlGroup: unit.controlGroup },
        command: process.execPath, entry: path.join(core, "managed-bootstrap-entry.mjs"), configurationFile: startupFile } };
    transfer.mutator.transferId = transfer.transferId;
    const localTrees = ["broker", "lifecycle", "web"].map((role, index) => ({
      controlGroup: "/fixture-roles/cloudx-" + role + ".scope", device: "385", inode: String(index + 304),
    }));
    const machineId = await managedHostKernelIO.machineId();
    journal.withDatabase(db => {
      db.prepare("INSERT INTO metadata(id,payload) VALUES('active',?)").run(JSON.stringify(active));
      const record = db.prepare("INSERT INTO records(collection,id,payload) VALUES(?,?,?)");
      record.run("handoffs", "original-bootstrap", JSON.stringify(transfer));
      record.run("operations", "first", JSON.stringify({ id: "first", attempt: "attempt", stage: "active", manifest }));
      record.run("leases", "unknown-remote", JSON.stringify({ id: "unknown-remote", kind: "remote-hardware-unknown",
        components: [hash("e")], consumer: { unresolved: true } }));
      record.run("pendingRebinds", "unknown-account", JSON.stringify({ stage: "unknown", hold: true }));
      db.prepare("INSERT INTO protection_roots VALUES(?,?,?)").run("unknown", "original-root", hash("e"));
    });
    const received = new WeakMap();
    const custody = Object.freeze({ root: journal.root, identity, assertHeld() {
      assert.equal(received.get(this), journal);
    }, async assertCurrent() { this.assertHeld(); } });
    received.set(custody, journal);
    class ModeledArtifactStore {
      root = path.join(journal.root, "artifacts");
      componentPath(digest) { assert([hash("a"), hash("b")].includes(digest)); return digest === hash("a") ? core : path.dirname(process.execPath); }
      async verify() { return true; }
    }
    const store = new ModeledArtifactStore();
    class ModeledRuntime {
      bridge() { return { observeService: async () => structuredClone(service) }; }
      async assertSelection(selectedStore, selection) { assert.equal(selectedStore, store); assert.equal(selection.digest, active.manifestDigest); }
    }
    class ModeledStartup {
      get configuration() { return { host: { root: journal.root, socketPath: path.join(journal.root, "control.sock") } }; }
      get file() { return startupFile; }
      get bootTargetDigest() { return transfer.bootstrap.bootTargetDigest; }
      async assertCurrent() {}
    }
    class ModeledRoleIO {
      #proofs = new WeakMap();
      journal = journal;
      store = store;
      hostInstanceId = identity.hostInstanceId;
      async observeManagedLocalTrees(selection) {
        assert.deepEqual(selection, active);
        const proof = Object.freeze({});
        this.#proofs.set(proof, journal.readExisting(manifestSource.canonicalJson));
        return proof;
      }
      assertManagedLocalTrees(state, proof) {
        assert.equal(this.#proofs.get(proof), manifestSource.canonicalJson(state));
        return structuredClone(localTrees);
      }
    }
    const imports = new Map([
      ["node:process", { default: { pid: self.pid, ppid: manager.pid, execPath: process.execPath,
        argv: [process.execPath, transfer.bootstrap.entry, startupFile], getuid: () => self.uid, geteuid: () => self.uid } }],
      ["./manifest.mjs", manifestSource],
      ["./installation-lock.mjs", { assertReceivedInstallationJournal: (original, retainedJournal) => {
        assert.equal(received.get(original), retainedJournal);
      }, readOriginalManagedParent: () => { throw Error("No original-parent helper execution is permitted."); },
      assertOriginalManagedParent: () => { throw Error("No original-parent helper execution is permitted."); } }],
      ["./artifact-store.mjs", { ArtifactStore: ModeledArtifactStore }],
      ["./managed-host-runtime.mjs", { ManagedHostRuntime: ModeledRuntime, managedBootstrapComponents: value => value.components }],
      ["./managed-startup-config.mjs", { ManagedStartupConfig: ModeledStartup }],
      ["./managed-host-kernel-io.mjs", { managedControlGroup, managedHostKernelIO: {
        observeProcess: async pid => { assert.equal(pid, self.pid); return structuredClone(self); },
        machineId: async () => machineId, assertLocalRoot: root => { assert.equal(root, journal.root); return managedHostKernelIO.assertLocalRoot(root); },
      } }],
      ["./role-launches.mjs", { OriginalRoleLaunches: ModeledRoleIO,
        observeOriginalEndpoint: async () => ({ device: 1, inode: 2, uid: self.uid, socketInode: "3" }) }],
    ]);
    for (const name of ["node:path", "node:url", "node:crypto"]) imports.set(name, await import(name));
    const module = new SourceTextModule(await fs.readFile(sourceFile, "utf8"), { identifier: sourceFile.href,
      initializeImportMeta: meta => { meta.url = sourceFile.href; },
      importModuleDynamically: () => { throw Error("Dynamic executable imports are forbidden in this source fixture."); } });
    await module.link(specifier => {
      assert(imports.has(specifier), "Unreviewed producer import: " + specifier);
      const values = imports.get(specifier);
      return new SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
      });
    });
    await module.evaluate();
    const host = new module.namespace.ManagedInstallationHost({ custody, journal, store,
      runtime: Object.freeze(new ModeledRuntime()), startup: Object.freeze(new ModeledStartup()) });
    const observation = await host.observe(active);
    const proof = await host.observeCheckpoint(observation, new ModeledRoleIO());
    const checkpoint = journal.readExisting(state => host.assertCheckpoint(state, observation, proof));
    const producedJson = JSON.stringify(checkpoint);
    journal.withDatabase(db => {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO records(collection,id,payload) VALUES('handoffs','managed-host',?)").run(producedJson);
      db.prepare("UPDATE records SET payload=?,stage='complete' WHERE collection='handoffs' AND id='original-bootstrap'")
        .run(JSON.stringify({ ...transfer, stage: "complete" }));
      db.exec("COMMIT");
    });
    assert.equal(journal.withDatabase(db => db.prepare("SELECT payload FROM records WHERE collection='handoffs' AND id='managed-host'").get().payload), producedJson);
    const io = { ...managedHostKernelIO, processIdentity: async pid => pid === self.pid ? null : managedHostKernelIO.processIdentity(pid),
      observeLocalTree: async group => {
        const tree = localTrees.find(value => value.controlGroup === group);
        assert(tree);
        return { device: tree.device, inode: tree.inode, populated: false };
      } };
    const reconciler = new InstallationRestartReconciler({ io });
    const acquire = async () => {
      const original = OriginalInstallationLock.acquire;
      OriginalInstallationLock.acquire = async function (input) {
        const originalCustody = await Reflect.apply(original, this, [input]);
        resources.push({ custody: originalCustody });
        return originalCustody;
      };
      try { return await reconciler.acquire({ root: journal.root, hostInstanceId: "new-original-A", placement: coordinator.placement,
        invocation: coordinator.invocation, bootTargetDigest: checkpoint.bootTargetDigest }); }
      finally { OriginalInstallationLock.acquire = original; }
    };
    return { journal, checkpoint, producedJson, acquire, close, resources, io };
  } catch (primary) {
    try { await close(); } catch (cleanup) { throw new AggregateError([primary, cleanup], "Checkpoint composition and cleanup failed.", { cause: primary }); }
    throw primary;
  }
}

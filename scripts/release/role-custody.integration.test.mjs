import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { create } from "tar";
import { expect, it } from "vitest";
import { retainedRoleActors } from "./fixtures/retained-role-source.mjs";
import { originalRolePlacementSource } from "./fixtures/original-role-placement-source.mjs";

const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const retainedAllocations = [];

// Start at an explicit selected-state fixture. This does not implement initial host adoption.
async function retainedLifecycle() {
  const actors = retainedRoleActors();
  const old = actors.actor(process.pid, process.ppid);
  const helper = actors.actor(888, process.pid);
  const role = actors.actor(999, process.pid);
  for (const actor of [old, helper, role])
    for (const name of ["systemd-original-placement.mjs", "systemd-manager-io.mjs", "original-placement-io.mjs"])
      actor.entryFiles.add(new URL(`./${name}`, import.meta.url).href);
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "retained-role-"));
  const root = path.join(parent, "installation");
  const { OriginalInstaller, assertOriginalInstallerGrant } = await old.source("original-installer.mjs");
  const allocated = await OriginalInstaller.allocate({ root, domains: ["lifecycle"], hostInstanceId: "old-host" });
  retainedAllocations.push(allocated);
  await assertOriginalInstallerGrant(allocated.grant, {
    root, domains: ["lifecycle"], custody: allocated.custody, consume: true,
  });
  const { ReleaseJournal } = await old.source("journal.mjs");
  const journal = new ReleaseJournal(root);
  journal.bindOriginalMutator(allocated.custody, { epoch: 0 });
  const { ArtifactStore } = await old.source("artifact-store.mjs");
  const store = new ArtifactStore({ root: path.join(parent, "artifacts") });
  const { canonicalJson } = await old.source("manifest.mjs");
  const entry = await fs.readFile(new URL("./fixtures/source-role-entry.mjs", import.meta.url));
  const contents = [entry, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("// inert bootstrap artifact\n")];
  const components = [];
  await fs.mkdir(store.root, { recursive: true, mode: 0o700 });
  for (const [index, id] of ["lifecycle", "node", "bootstrap"].entries()) {
    const directory = path.join(parent, `component-${id}`);
    const file = { path: index === 1 ? "node" : `${id}.mjs`, digest: hash(contents[index]), size: contents[index].length, mode: 0o600 };
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, file.path), contents[index], { mode: file.mode });
    const archive = path.join(parent, `${id}.tar`);
    await create({ file: archive, cwd: directory, portable: true, noMtime: true }, [file.path]);
    const bytes = await fs.readFile(archive);
    const component = { id, digest: hash(bytes), size: bytes.length,
      dependencies: index ? [] : ["node", "bootstrap"], files: [file] };
    const installed = store.componentPath(component.digest);
    await fs.rename(directory, installed);
    await fs.writeFile(path.join(installed, ".receipt.json"), canonicalJson({
      schema: 1, digest: component.digest, size: component.size, files: component.files,
    }), { mode: 0o600 });
    components.push(component);
  }
  role.entryFiles.add(pathToFileURL(path.join(store.componentPath(components[0].digest), "lifecycle.mjs")).href);
  const manifestDigest = hash("retained-lifecycle-manifest");
  const manifest = { components, entrypoints: {
    lifecycle: { componentId: "lifecycle", path: "lifecycle.mjs" },
    node: { componentId: "node", path: "node" },
    "role-bootstrap": { componentId: "bootstrap", path: "bootstrap.mjs" },
  } };
  const previous = {
    operationId: "original", generation: 1, manifestDigest,
    components: components.map((c) => c.digest).sort(),
    runtimes: { lifecycle: { generation: 1, manifestDigest, componentDigest: components[0].digest } },
  };
  await journal.withTransaction((state) => {
    state.active = structuredClone(previous);
    state.operations.original = { id: "original", stage: "committed", attempt: "first", manifestDigest, manifest };
    state.handoffs["original-bootstrap"] = {
      schema: 1, kind: "original-bootstrap", stage: "selection-committed",
      operationId: "original", attempt: "first", transferId: "initial",
      ownerHostInstanceId: "old-host", selected: structuredClone(previous),
      mutator: { epoch: 0, identity: allocated.custody.identity, transferId: "initial" },
    };
  });
  const roleChild = actors.child(role);
  old.dispatches.push(roleChild);
  const bootstrap = await role.source("role-bootstrap.mjs");
  const starting = bootstrap.runRoleBootstrap(role.parent);
  void starting.catch(error => roleChild.emit("error", error));
  const placementSource = originalRolePlacementSource();
  placementSource.starts.set(process.pid, String(process.pid));
  const { SystemdOriginalPlacement } = await old.source("systemd-original-placement.mjs");
  const rolePlacement = new SystemdOriginalPlacement({ io: placementSource.io });
  const { OriginalRoleLaunches } = await old.source("role-launches.mjs");
  const launches = new OriginalRoleLaunches({ journal, store, parent: old.parent,
    placement: rolePlacement, hostInstanceId: "old-host", configurations: {
    lifecycle: { endpoint: "/inert/lifecycle.sock", env: {} },
  } });
  const observed = await launches.launch("original", "lifecycle");
  const runtime = await starting;

  const groups = new Map([
    [process.pid, "/system.slice/old.service"],
    [888, "/system.slice/old.service"],
  ]);
  const transferId = randomUUID();
  const io = {
    uid: () => 0,
    readlink: async (file) => file.endsWith("/mnt") ? "mnt:[fixture]" : "pid:[304]",
    readFile: async (file) => {
      if (file.endsWith("/boot_id")) return actors.identity(888).split(":")[0];
      if (file.endsWith("/cgroup.procs")) return "888\n";
      const pid = Number(file.split("/")[2]);
      if (file.endsWith("/cgroup")) return `0::${groups.get(pid)}\n`;
      if (file.endsWith("/stat")) {
        const fields = Array(20).fill("0");
        fields[0] = "S"; fields[1] = String(process.pid); fields[19] = String(pid);
        return `${pid} (inert actor) ${fields.join(" ")}`;
      }
      throw Error(`Unplanned inert manager read: ${file}`);
    },
    exec: async (file, args) => {
      if (file === "/usr/bin/busctl") {
        groups.set(888, `/system.slice/cloudx-bootstrap-${transferId}.scope`);
        return 'o "/fixture/job/1"';
      }
      if (args.includes("--property=Version")) return "Version=257\n";
      const unit = args[2];
      return `LoadState=loaded\nActiveState=active\nInvocationID=${"a".repeat(32)}\nControlGroup=/system.slice/${unit}\n`;
    },
  };
  const placement = new SystemdOriginalPlacement({ io });
  const scopes = [await placement.captureOriginalScope()];
  const helperChild = actors.child(helper);
  old.dispatches.push(helperChild);
  const cancellation = new AbortController();
  const invocation = await placement.launchBootstrap({ signal: cancellation.signal, stopScopes: scopes,
    allocation: { command: "/inert/fixed-node", args: ["/inert/bootstrap-entry.mjs", "/inert/private-host.json"], entry: "/inert/bootstrap-entry.mjs", configurationFile: "/inert/private-host.json", root,
      transferId, topology: "original-host-child", stopOwners: { old: scopes[0].execution } },
  });
  const target = { hostInstanceId: transferId, pid: 888, processIdentity: actors.identity(888), pidNamespace: "pid:[304]" };
  const selection = await journal.read();
  const selected = { ...structuredClone(selection.active), operationId: "next", generation: 2 };
  const reference = { operationId: "next", attempt: "second", transferId };
  await journal.withTransaction((state) => {
    state.operations.next = { id: "next", attempt: "second", stage: "ready", manifestDigest, manifest };
    state.handoffs["original-bootstrap"] = {
      schema: 1, kind: "original-bootstrap", stage: "reserved", ...reference,
      ownerHostInstanceId: "old-host", previous: structuredClone(state.active), selected,
      deadlineMs: 1000, roleCustody: {},
      helper: { stage: "placed", identity: target, manager: { unit: invocation.unit, ...invocation.binding } },
      mutator: { epoch: 0, identity: allocated.custody.identity, transferId: "initial" },
    };
    state.leases[`bootstrap:${transferId}`] = { id: `bootstrap:${transferId}`, kind: "bootstrap", components: selected.components };
  });
  const offer = await launches.reserveCustody(observed.launchRef, { transferId, placement, invocation, signal: cancellation.signal });
  const { OriginalInstallationLock } = await helper.source("installation-lock.mjs");
  const receiving = OriginalInstallationLock.receive();
  const offering = allocated.custody.offer({ placement, invocation, transfer: reference,
    target, signal: cancellation.signal, timeoutMs: 1000 });
  const { custody } = await receiving;
  await custody.acknowledge();
  const lockReceipt = await offering;
  const { assertOriginalLockReceipt } = await old.source("installation-lock.mjs");
  await assertOriginalLockReceipt(lockReceipt, { custody: allocated.custody, transfer: reference, target });
  const next = { epoch: 1, identity: target, transferId };
  // Exercise the journal's actual FULL delegation. Complete InstallationOwner
  // orchestration and the selected passive ReleaseHost remain outside this fixture.
  await journal.delegateOriginalMutator(next, (state) => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = next;
  });
  const { ReleaseJournal: HelperJournal } = await helper.source("journal.mjs");
  const helperJournal = new HelperJournal(root);
  await custody.confirmDelegation(helperJournal, next);
  helperJournal.bindOriginalMutator(custody, { epoch: 1 });
  const { OriginalRoleLaunches: HelperLaunches } = await helper.source("role-launches.mjs");
  const { SystemdOriginalPlacement: HelperPlacement } = await helper.source("systemd-original-placement.mjs");
  const recipientPlacement = new HelperPlacement({ io: placementSource.io });
  const recipient = new HelperLaunches({ journal: helperJournal, store, placement: recipientPlacement,
    hostInstanceId: transferId, parent: helper.parent });
  return { actors, journal, helperJournal, launches, recipient, runtime, observed,
    transferId, offer, roleChild, helperChild, custody, placementSource, recipientPlacement };
}

it("delivers an original passive lifecycle through durable helper custody before selection without granting ownership", async () => {
  const f = await retainedLifecycle();
  const before = await f.journal.read();
  await expect(f.journal.withTransaction(() => {})).rejects.toThrow(/revoked/);
  await f.launches.offerCustody(f.observed.launchRef, f.transferId);
  const accepted = await f.recipient.acceptCustody(f.observed.launchRef, f.transferId);
  await f.recipient.assertCustodyAccepted(accepted);
  await expect(f.recipient.observeForOwnership(f.observed.launchRef)).rejects.toThrow(/selection|ownership/i);
  await expect(f.recipient.admit(f.observed.launchRef)).rejects.toThrow(/selection|ownership|original role/i);
  const after = await f.helperJournal.read();
  expect(after.active).toEqual(before.active);
  expect(after.operations.next.stage).toBe("ready");
  expect(after.handoffs["original-bootstrap"].stage).toBe("helper-custody");
  expect(after.handoffs["original-bootstrap"].roleCustody[f.observed.launchRef.allocationId]).toEqual(f.offer);
  expect(after.leases).toEqual(before.leases);
  expect(f.runtime.identity().admission).toBe("passive");
  expect(f.roleChild.sends.map(({ message }) => message.type)).toEqual(["cloudx-role-start", "cloudx-role-custody-offer"]);
  expect(f.helperChild.sends.map(({ message }) => message.type)).toEqual(["cloudx-bootstrap-lock-offer", "cloudx-role-custody-receive"]);
  expect(f.actors.network.servers).toHaveLength(1);
  expect(f.actors.network.sockets.every((socket) => !socket.destroyed)).toBe(true);
  expect(f.actors.locks).toHaveLength(1);
  expect(f.actors.locks[0].listening).toBe(true);
  await f.custody.assertCurrent();
  await expect(f.recipient.acceptCustody(f.observed.launchRef, f.transferId)).rejects.toThrow(/replayed|another host|delivery/i);
});

it.each(["ready operation", "previous active selection"])("refuses a changed durable %s after delivery and preserves every remaining root", async (boundary) => {
  const f = await retainedLifecycle();
  await f.launches.offerCustody(f.observed.launchRef, f.transferId);
  await f.helperJournal.withTransaction((state) => {
    if (boundary === "ready operation") state.operations.next.stage = "committed";
    else state.active.generation++;
  });
  const before = await f.helperJournal.read();
  await expect(f.recipient.acceptCustody(f.observed.launchRef, f.transferId)).rejects.toThrow(/durable bootstrap offer/i);
  const after = await f.helperJournal.read();
  expect(after).toEqual(before);
  expect(after.handoffs["original-bootstrap"].roleCustody[f.observed.launchRef.allocationId].stage).toBe("offered");
  expect(f.runtime.identity().admission).toBe("passive");
  expect(f.actors.network.sockets.every((socket) => !socket.destroyed)).toBe(true);
  expect(f.actors.locks[0].listening).toBe(true);
});

it("cannot reconstruct recipient custody from durable rows without its original delivered counterpart", async () => {
  const f = await retainedLifecycle();
  await f.launches.offerCustody(f.observed.launchRef, f.transferId);
  const before = await f.helperJournal.read();
  const reconstructed = new f.recipient.constructor({
    journal: f.helperJournal, store: {}, hostInstanceId: f.transferId,
    placement: f.recipientPlacement,
    parent: Object.assign(new EventEmitter(), { connected: true, pid: 888, ppid: process.pid }),
  });
  await expect(reconstructed.acceptCustody(f.observed.launchRef, f.transferId)).rejects.toThrow(/original parent sendHandle delivery/i);
  expect(await f.helperJournal.read()).toEqual(before);
  expect(f.actors.network.servers).toHaveLength(1);
  expect(f.actors.network.sockets.every((socket) => !socket.destroyed)).toBe(true);
  await f.custody.assertCurrent();
});

it.each(["manager invocation", "process group", "membership"])(
  "refuses transferred role %s drift before a peer ACK without granting ownership or releasing roots",
  async (boundary) => {
    const subject = await retainedLifecycle();
    await subject.launches.offerCustody(subject.observed.launchRef, subject.transferId);
    const before = await subject.helperJournal.read();
    const scope = before.operations.original.roleLaunches.lifecycle.placement;
    const writes = subject.actors.network.writes.length;
    if (boundary === "manager invocation")
      subject.placementSource.units.get(scope.unit).invocationId = "b".repeat(32);
    if (boundary === "process group")
      subject.placementSource.groups.set(999, "/system.slice/old.service");
    if (boundary === "membership") {
      const readFile = subject.placementSource.io.readFile;
      subject.placementSource.io.readFile = async (file) =>
        file.endsWith("/cgroup.procs") ? "" : readFile(file);
    }
    await expect(subject.recipient.acceptCustody(subject.observed.launchRef, subject.transferId))
      .rejects.toThrow(/role.*placement|role.*invocation|membership/i);
    expect(subject.actors.network.writes).toHaveLength(writes);
    expect(await subject.helperJournal.read()).toEqual(before);
    expect(subject.runtime.identity().admission).toBe("passive");
    expect(subject.actors.network.sockets.every((socket) => !socket.destroyed)).toBe(true);
  },
);

it("rechecks transferred placement after the genuine role peer ACK and retains every root on drift", async () => {
  const subject = await retainedLifecycle();
  await subject.launches.offerCustody(subject.observed.launchRef, subject.transferId);
  const before = await subject.helperJournal.read();
  const scope = before.operations.original.roleLaunches.lifecycle.placement;
  const counterpart = subject.helperChild.sends.find(({ message }) => message.type === "cloudx-role-custody-receive").handle;
  counterpart.on("data", () => {
    subject.placementSource.units.get(scope.unit).invocationId = "b".repeat(32);
  });
  const writes = subject.actors.network.writes.length;
  await expect(subject.recipient.acceptCustody(subject.observed.launchRef, subject.transferId))
    .rejects.toThrow(/role.*invocation|role.*placement/i);
  const exchange = subject.actors.network.writes.slice(writes).map(({ bytes }) => JSON.parse(bytes.toString()));
  expect(exchange.map(({ type }) => type)).toEqual(["cloudx-role-custody-ack", "cloudx-role-custody-receipt"]);
  expect(exchange[1].identity.instanceId).toBe(subject.runtime.identity().instanceId);
  expect(await subject.helperJournal.read()).toEqual(before);
  expect(subject.runtime.identity().admission).toBe("passive");
  expect(subject.actors.network.sockets.every((socket) => !socket.destroyed)).toBe(true);
});

it("does not turn received placement observation into original stop-scope authority", async () => {
  const subject = await retainedLifecycle();
  await subject.launches.offerCustody(subject.observed.launchRef, subject.transferId);
  const accepted = await subject.recipient.acceptCustody(subject.observed.launchRef, subject.transferId);
  await subject.recipient.assertCustodyAccepted(accepted);
  const state = await subject.helperJournal.read();
  const scope = state.operations.original.roleLaunches.lifecycle.placement;
  const observed = await subject.recipientPlacement.observeRoleScope(scope);
  expect(observed).toEqual(scope);
  await expect(subject.recipientPlacement.assertOriginalScope(observed)).rejects.toThrow(/reconstructed/i);
  await expect(subject.recipientPlacement.assertRoleInvocation({ child: subject.roleChild, scope: observed, failure: null }))
    .rejects.toThrow(/exact original/i);
  expect(await subject.helperJournal.read()).toEqual(state);
});

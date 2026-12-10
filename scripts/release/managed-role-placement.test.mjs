import fs from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { managedHostKernelIO } from "./managed-host-kernel-io.mjs";
import { originalHostChild, temporaryInstallation, releaseFixture, processFacts } from "./fixtures/managed-placement-source.mjs";

const resources = [];
afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) {
    if (resource.handle) await resource.handle.close();
    else await releaseFixture(resource);
  }
});

async function fixtureForTest() {
  const { ManagedRolePlacement } = await import("./managed-role-placement.mjs");
  const temporary = await temporaryInstallation();
  resources.push(temporary);
  const launch = await originalHostChild();
  resources.push(launch);
  const request = { allocationId: randomUUID(), role: "broker", allocationDigest: `sha256:${"b".repeat(64)}`,
    child: launch.child, command: launch.command, args: launch.args };
  const origin = "/app.slice/cloudx-managed.service";
  const group = `/app.slice/cloudx-role-broker-${request.allocationId}.scope`;
  const directory = temporary.root;
  await fs.mkdir(directory);
  await fs.writeFile(`${directory}/cgroup.procs`, `${launch.child.pid}\n`);
  await fs.writeFile(`${directory}/cgroup.stat`, "nr_descendants 0\nnr_dying_descendants 0\n");
  const identity = await fs.stat(directory, { bigint: true });
  const self = { ...await processFacts(), controlGroup: origin };
  const manager = await processFacts(process.ppid);
  const host = { self, manager: { pid: manager.pid, uid: manager.uid, uniqueName: ":1.385", version: "259",
    startTime: manager.startTime, executable: manager.executable },
    unit: { id: "cloudx-managed.service", invocationId: "a".repeat(32), controlGroup: origin,
      mainPID: process.pid, notifyAccess: "main", activeState: "activating", subState: "start" } };
  const scope = { unit: `cloudx-role-broker-${request.allocationId}.scope`, invocationId: "b".repeat(32),
    controlGroup: group, activeState: "active", subState: "running", killMode: "control-group", sendSIGKILL: true,
    device: String(identity.dev), inode: String(identity.ino) };
  const state = { placed: false };
  const bridge = { observeService: vi.fn(async () => structuredClone(host)),
    observeRoleScope: vi.fn(async () => ({ host: structuredClone(host), scope: structuredClone(scope) })) };
  const io = { ...managedHostKernelIO, async observeProcess(pid) {
    const observed = await managedHostKernelIO.observeProcess(pid);
    return { ...observed, controlGroup: pid === process.pid || !state.placed ? origin : group };
  } };
  const mapped = file => file === `/sys/fs/cgroup${group}` ? directory : file;
  const filesystem = { ...fs,
    async realpath(file) { return file === `/sys/fs/cgroup${group}` ? file : fs.realpath(file); },
    async statfs(file) { return { ...await fs.statfs(mapped(file)), type: 0x63677270 }; },
    lstat: (file, options) => fs.lstat(mapped(file), options),
    async open(file, flags) {
      const handle = await fs.open(mapped(file), flags);
      if (flags & constants.O_DIRECTORY) resources.push({ handle });
      return handle;
    } };
  const owner = new ManagedRolePlacement({ bridge, io, filesystem });
  const candidate = () => owner.retainChild(request);
  const accept = async () => {
    const retained = await candidate();
    state.placed = true;
    const grant = await owner.acceptScope(retained);
    return { retained, grant };
  };
  return { owner, candidate, accept, bridge, io, filesystem, request, state, host, scope, directory, group, launch };
}

it("independently accepts the actual original child and scope, not its receipt or pending candidate", async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  await expect(fixture.owner.assertCurrent(candidate)).rejects.toThrow(/opaque|accepted|original/);
  await expect(fixture.owner.acceptScope({ ...candidate })).rejects.toThrow(/opaque|original/);
  fixture.state.placed = true;
  const grant = await fixture.owner.acceptScope(candidate);
  const observed = await fixture.owner.assertCurrent(grant);
  expect(observed.execution.pid).toBe(fixture.launch.child.pid);
  expect(observed.execution.parentPID).toBe(process.pid);
  expect(observed.scope).toEqual(fixture.scope);
  expect(fixture.bridge.observeRoleScope).toHaveBeenCalledWith({ allocationId: fixture.request.allocationId, role: "broker" });
  await expect(fixture.owner.assertCurrent({ ...grant })).rejects.toThrow(/opaque|original/);
  await expect(fixture.owner.acceptScope(candidate)).rejects.toThrow(/once|attempt/);
});

it("rechecks the original pending child before the parent offers self placement", async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  await expect(fixture.owner.assertRetained(candidate)).resolves.toBeUndefined();
  expect(fixture.bridge.observeRoleScope).not.toHaveBeenCalled();
  fixture.state.placed = true;
  const scope = await fixture.owner.acceptScope(candidate);
  await expect(fixture.owner.assertCurrent(scope)).resolves.toMatchObject({ execution: { pid: fixture.launch.child.pid } });
});

it("does not turn a copied candidate into pre-placement custody", async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  const reads = fixture.bridge.observeService.mock.calls.length;
  await expect(fixture.owner.assertRetained({ ...candidate })).rejects.toThrow(/opaque|original/);
  expect(fixture.bridge.observeService).toHaveBeenCalledTimes(reads);
  await expect(fixture.owner.assertRetained(candidate)).resolves.toBeUndefined();
});

it.each(["manager", "service", "child scope", "child command"])(
  "retains pre-placement failure after %s facts are restored", async changed => {
    const fixture = await fixtureForTest();
    const candidate = await fixture.candidate();
    const manager = fixture.host.manager.uniqueName;
    const invocation = fixture.host.unit.invocationId;
    const commandLine = fixture.io.commandLine;
    if (changed === "manager") fixture.host.manager.uniqueName = ":1.999";
    if (changed === "service") fixture.host.unit.invocationId = "c".repeat(32);
    if (changed === "child scope") fixture.state.placed = true;
    if (changed === "child command") fixture.io.commandLine = async () => "/foreign/node\0";
    let failure;
    try { await fixture.owner.assertRetained(candidate); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    fixture.host.manager.uniqueName = manager;
    fixture.host.unit.invocationId = invocation;
    fixture.state.placed = false;
    fixture.io.commandLine = commandLine;
    await expect(fixture.owner.assertRetained(candidate)).rejects.toBe(failure);
    await expect(fixture.owner.acceptScope(candidate)).rejects.toBe(failure);
    expect(fixture.bridge.observeRoleScope).not.toHaveBeenCalled();
  },
);

it("does not reuse the pending phase after independent acceptance or poison the accepted scope", async () => {
  const fixture = await fixtureForTest();
  const { retained, grant } = await fixture.accept();
  await expect(fixture.owner.assertRetained(retained)).rejects.toThrow(/pending|attempt|started/);
  await expect(fixture.owner.assertCurrent(grant)).resolves.toMatchObject({ execution: { pid: fixture.launch.child.pid } });
});

for (const change of [
  request => ({ ...request, child: { ...request.child } }),
  request => ({ ...request, pid: 0 }),
  request => ({ ...request, allocationId: "latest" }),
  request => ({ ...request, allocationDigest: "approved" }),
  request => ({ ...request, role: "host" }),
  request => ({ ...request, command: "/wrong/node" }),
  request => ({ ...request, args: [...request.args, "foreign"] }),
]) it("refuses fabricated original child or changed launch intent before accepting any scope", async () => {
  const fixture = await fixtureForTest();
  await expect(fixture.owner.retainChild(change(fixture.request))).rejects.toThrow();
  expect(fixture.bridge.observeRoleScope).not.toHaveBeenCalled();
});

for (const change of [
  host => { host.unit.mainPID = 0; },
  host => { host.unit.mainPID = process.ppid; },
  host => { host.unit.notifyAccess = "all"; },
  host => { host.unit.invocationId = "0".repeat(32); },
  host => { host.manager.version = "255"; },
]) it("requires C's actual service MainPID and manager before retaining a role", async () => {
  const fixture = await fixtureForTest();
  change(fixture.host);
  await expect(fixture.candidate()).rejects.toThrow();
  expect(fixture.bridge.observeRoleScope).not.toHaveBeenCalled();
});

for (const [name, change] of [
  ["manager", fixture => { fixture.host.manager.uniqueName = ":1.999"; }],
  ["service invocation", fixture => { fixture.host.unit.invocationId = "c".repeat(32); }],
  ["scope unit", fixture => { fixture.scope.unit = "foreign.scope"; }],
  ["scope invocation", fixture => { fixture.scope.invocationId = "0".repeat(32); }],
  ["scope cgroup", fixture => { fixture.scope.controlGroup = "/foreign.scope"; }],
  ["scope kill policy", fixture => { fixture.scope.killMode = "process"; }],
  ["SIGKILL policy", fixture => { fixture.scope.sendSIGKILL = false; }],
  ["scope device", fixture => { fixture.scope.device = "0"; }],
  ["scope inode", fixture => { fixture.scope.inode = String(BigInt(fixture.scope.inode) + 1n); }],
]) it(`rejects independently observed ${name} drift despite matching child JSON labels`, async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  fixture.state.placed = true;
  change(fixture);
  await expect(fixture.owner.acceptScope(candidate)).rejects.toThrow();
  await expect(fixture.owner.acceptScope(candidate)).rejects.toThrow();
});

for (const [name, file, contents] of [
  ["extra member", "cgroup.procs", () => `${process.pid}\n`],
  ["visible descendant", "cgroup.stat", () => "nr_descendants 1\nnr_dying_descendants 0\n"],
  ["dying descendant", "cgroup.stat", () => "nr_descendants 0\nnr_dying_descendants 1\n"],
  ["oversized inventory", "cgroup.procs", () => "1\n".repeat(5000)],
]) it(`refuses an initial scope with ${name}`, async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  fixture.state.placed = true;
  await fs.writeFile(`${fixture.directory}/${file}`, contents());
  await expect(fixture.owner.acceptScope(candidate)).rejects.toThrow();
});

it("allows later descendants but does not adopt a replacement cgroup inode", async () => {
  const fixture = await fixtureForTest();
  const { grant } = await fixture.accept();
  await fs.writeFile(`${fixture.directory}/cgroup.procs`, `${fixture.launch.child.pid}\n${process.pid}\n`);
  await fs.writeFile(`${fixture.directory}/cgroup.stat`, "nr_descendants 1\nnr_dying_descendants 0\n");
  await expect(fixture.owner.assertCurrent(grant)).resolves.toMatchObject({ scope: fixture.scope });
  await fs.rename(fixture.directory, `${fixture.directory}-original`);
  await fs.mkdir(fixture.directory);
  await expect(fixture.owner.assertCurrent(grant)).rejects.toThrow(/inode|directory|identity/);
  await fs.rm(fixture.directory, { recursive: true });
  await fs.rename(`${fixture.directory}-original`, fixture.directory);
  await expect(fixture.owner.assertCurrent(grant)).rejects.toThrow();
});

it("rejects actual child exit during the last awaited parent scope observation", async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  fixture.state.placed = true;
  const observe = fixture.bridge.observeRoleScope;
  let observations = 0;
  fixture.bridge.observeRoleScope = vi.fn(async () => {
    if (++observations === 2) await releaseFixture(fixture.launch);
    return observe();
  });
  await expect(fixture.owner.acceptScope(candidate)).rejects.toThrow();
  await expect(fixture.owner.acceptScope(candidate)).rejects.toThrow();
});

it("preserves even a falsy observation failure and refuses retaining an already placed child", async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  fixture.state.placed = true;
  fixture.bridge.observeRoleScope.mockRejectedValue(0);
  await expect(fixture.owner.acceptScope(candidate)).rejects.toBe(0);
  await expect(fixture.owner.acceptScope(candidate)).rejects.toBe(0);
  expect(fixture.bridge.observeRoleScope).toHaveBeenCalledOnce();
  const another = await fixtureForTest();
  another.state.placed = true;
  await expect(another.candidate()).rejects.toThrow();
});

it("keeps the original role placement when the same C service reaches active state", async () => {
  const fixture = await fixtureForTest();
  const { grant } = await fixture.accept();
  fixture.host.unit.activeState = "active";
  fixture.host.unit.subState = "running";
  expect((await fixture.owner.assertCurrent(grant)).host.unit.activeState).toBe("active");
});

for (const [field, value] of [
  ["pid", 0], ["uid", -1], ["version", "260"], ["startTime", "999999999999"], ["executable", "/foreign/systemd"],
]) it(`retains failure after manager ${field} changes following scope acceptance`, async () => {
  const fixture = await fixtureForTest();
  const { grant } = await fixture.accept();
  const original = fixture.host.manager[field];
  fixture.host.manager[field] = value;
  await expect(fixture.owner.assertCurrent(grant)).rejects.toThrow();
  fixture.host.manager[field] = original;
  await expect(fixture.owner.assertCurrent(grant)).rejects.toThrow();
});

for (const field of ["startTime", "parentPID", "pidNamespace", "mountNamespace", "networkNamespace", "executable"]) it(`rejects independent child ${field} drift after the placement gate`, async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  fixture.state.placed = true;
  const observe = fixture.io.observeProcess;
  fixture.io.observeProcess = async pid => {
    const value = await observe(pid);
    return pid === fixture.launch.child.pid ? { ...value, [field]: field === "parentPID" ? process.ppid : "foreign" } : value;
  };
  await expect(fixture.owner.acceptScope(candidate)).rejects.toThrow();
});

it("rejects unknown filesystems and duplicate child/allocation retention without scope effects", async () => {
  const fixture = await fixtureForTest();
  const candidate = await fixture.candidate();
  await expect(fixture.candidate()).rejects.toThrow(/once/);
  fixture.state.placed = true;
  fixture.filesystem.statfs = async () => ({ type: 0x01021994 });
  await expect(fixture.owner.acceptScope(candidate)).rejects.toThrow(/filesystem|identity/);
});

it("never substitutes surviving descendants for an exited original role", async () => {
  const fixture = await fixtureForTest();
  const { grant } = await fixture.accept();
  await fs.writeFile(`${fixture.directory}/cgroup.procs`, `${process.pid}\n`);
  await releaseFixture(fixture.launch);
  await expect(fixture.owner.assertCurrent(grant)).rejects.toThrow(/exited|ended|disconnected/);
});

it("cannot rebuild accepted placement in a new owner from unchanged labels and the already placed child", async () => {
  const fixture = await fixtureForTest();
  const { grant } = await fixture.accept();
  const { ManagedRolePlacement } = await import("./managed-role-placement.mjs");
  const another = new ManagedRolePlacement({ bridge: fixture.bridge, io: fixture.io, filesystem: fixture.filesystem });
  await expect(another.assertCurrent(grant)).rejects.toThrow(/opaque|original/);
  await expect(another.retainChild(fixture.request)).rejects.toThrow(/before.*gate/);
  await expect(fixture.owner.assertCurrent(grant)).resolves.toMatchObject({ scope: fixture.scope });
});

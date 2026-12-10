import { afterEach, expect, it } from "vitest";
import { modeledPlacement, originalHostChild, releaseFixture } from "./fixtures/managed-placement-source.mjs";

const resources = [];
afterEach(async () => {
  for (const resource of resources.splice(0)) await releaseFixture(resource);
});

it("retains an original coordinator in its persistent service without dispatching a scope", async () => {
  const { placement, invocation, state } = await modeledPlacement();
  await expect(placement.assertCoordinator(invocation)).resolves.toEqual(state);
  await expect(placement.assertCoordinator(structuredClone(invocation))).rejects.toThrow(/original|opaque/);
});

for (const [name, change] of [
  ["zero MainPID", state => { state.unit.mainPID = 0; }],
  ["wrong invocation", state => { state.unit.invocationId = "b".repeat(32); }],
  ["changed manager", state => { state.manager.uniqueName = ":1.386"; }],
  ["changed executable", state => { state.self.executable = "/wrong/node"; }],
  ["wrong cgroup", state => { state.unit.controlGroup = "/other.service"; }],
  ["premature active", state => { state.unit.activeState = "active"; }],
  ["manager version", state => { state.manager.version = "255"; }],
]) it(`revokes coordinator authority after ${name}`, async () => {
  const { placement, invocation, state } = await modeledPlacement();
  const original = structuredClone(state);
  change(state);
  await expect(placement.assertCoordinator(invocation)).rejects.toThrow();
  Object.assign(state, original);
  await expect(placement.assertCoordinator(invocation)).rejects.toThrow();
});

it("binds exact original Node IPC child, executable and arguments before MainPID acceptance", async () => {
  const { placement, invocation, state } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  const host = await placement.retainHost(invocation, launch);
  const facts = await placement.assertHost(host);
  expect(facts.pid).toBe(launch.child.pid);
  expect(facts.parentPID).toBe(process.pid);
  await expect(placement.assertMainAccepted(host)).rejects.toThrow(/MainPID|accepted/);
  state.unit.mainPID = launch.child.pid;
  state.unit.notifyAccess = "main";
  await expect(placement.assertMainAccepted(host)).rejects.toThrow(/revoked|MainPID|accepted/);
});

it("accepts only the actual child as MainPID and never sends READY on behalf of it", async () => {
  const { placement, invocation, state } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  const host = await placement.retainHost(invocation, launch);
  state.unit.mainPID = launch.child.pid;
  state.unit.notifyAccess = "main";
  const accepted = await placement.assertMainAccepted(host);
  expect(accepted.pid).toBe(launch.child.pid);
  await expect(placement.assertHost({ ...host })).rejects.toThrow(/original|opaque/);
  await expect(placement.assertCoordinator(invocation)).rejects.toThrow();
});

for (const change of [
  launch => ({ ...launch, child: { ...launch.child } }),
  launch => ({ ...launch, command: "/wrong/node" }),
  launch => ({ ...launch, args: [...launch.args, "wrong"] }),
  launch => ({ ...launch, pid: 0 }),
]) it("rejects reconstructed child labels or changed launch intent", async () => {
  const { placement, invocation } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  await expect(placement.retainHost(invocation, change(launch))).rejects.toThrow();
});

it("retains only one host child per original coordinator", async () => {
  const { placement, invocation } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  await placement.retainHost(invocation, launch);
  await expect(placement.retainHost(invocation, launch)).rejects.toThrow(/one|already/);
});

it("cannot recapture an original coordinator or supply caller process facts", async () => {
  const { placement } = await modeledPlacement();
  await expect(placement.captureCoordinator()).rejects.toThrow(/one|capture/);
  await expect(placement.captureCoordinator({ pid: 0 })).rejects.toThrow(/caller|facts/);
});

it("rejects a malformed initial manager observation before minting authority", async () => {
  const fixture = await modeledPlacement();
  const { SystemdManagedHostPlacement } = await import("./systemd-managed-host-placement.mjs");
  for (const change of [
    state => { state.unit.mainPID = 0; },
    state => { state.unit.invocationId = "0".repeat(32); },
    state => { state.unit.notifyAccess = "main"; },
    state => { state.manager.pid = 0; },
    state => { state.self.pid = 0; },
  ]) {
    const state = structuredClone(fixture.state);
    change(state);
    const placement = new SystemdManagedHostPlacement({ bridge: { async observeService() { return state; } } });
    await expect(placement.captureCoordinator()).rejects.toThrow();
  }
});

it("revokes the retained invocation when its real original child exits", async () => {
  const { placement, invocation } = await modeledPlacement();
  const launch = await originalHostChild();
  const host = await placement.retainHost(invocation, launch);
  await releaseFixture(launch);
  await expect(placement.assertHost(host)).rejects.toThrow(/ended|disconnected/);
  await expect(placement.assertMainAccepted(host)).rejects.toThrow();
});

it("snapshots launch intent before awaiting original manager observation", async () => {
  const { placement, invocation, bridge } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  const observe = bridge.observeService;
  bridge.observeService = async () => {
    launch.args = ["mutated"];
    launch.command = "/wrong/after-await";
    return observe();
  };
  const host = await placement.retainHost(invocation, launch);
  expect((await placement.assertHost(host)).pid).toBe(launch.child.pid);
});

it("rejects MainPID acceptance when the actual child exits during the final manager observation", async () => {
  const { placement, invocation, state, bridge } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  const host = await placement.retainHost(invocation, launch);
  state.unit.mainPID = launch.child.pid;
  state.unit.notifyAccess = "main";
  const observe = bridge.observeService;
  let observations = 0;
  bridge.observeService = async () => {
    if (++observations === 2) await releaseFixture(launch);
    return observe();
  };
  await expect(placement.assertMainAccepted(host)).rejects.toThrow(/ended|disconnected|process/);
  await expect(placement.assertMainAccepted(host)).rejects.toThrow();
});

it("returns the original retained host service and all actual manager fields without caller labels", async () => {
  const { placement, invocation, state } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  const host = await placement.retainHost(invocation, launch);
  const service = await placement.assertHostService(host);
  expect(service).toEqual(state);
  service.manager.uniqueName = ":1.foreign";
  expect((await placement.assertHostService(host)).manager).toEqual(state.manager);
  state.unit.mainPID = launch.child.pid;
  state.unit.notifyAccess = "main";
  await placement.assertMainAccepted(host);
  expect(await placement.assertHostService(host)).toEqual(state);
  await expect(placement.assertHostService({ ...host })).rejects.toThrow(/original|opaque/);
});

for (const [field, value] of [
  ["pid", 0], ["uid", -1], ["uniqueName", ":1.999"], ["version", "260"],
  ["startTime", "999999999999"], ["executable", "/foreign/systemd"],
]) it(`revokes host service observation after actual manager ${field} drift`, async () => {
  const { placement, invocation, state } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  const host = await placement.retainHost(invocation, launch);
  const original = state.manager[field];
  state.manager[field] = value;
  await expect(placement.assertHostService(host)).rejects.toThrow();
  state.manager[field] = original;
  await expect(placement.assertHostService(host)).rejects.toThrow();
});

it("refuses a host service result when its actual original child exits during manager observation", async () => {
  const { placement, invocation, bridge } = await modeledPlacement();
  const launch = await originalHostChild();
  resources.push(launch);
  const host = await placement.retainHost(invocation, launch);
  const observe = bridge.observeService;
  let observations = 0;
  bridge.observeService = async () => {
    if (++observations === 2) await releaseFixture(launch);
    return observe();
  };
  await expect(placement.assertHostService(host)).rejects.toThrow(/ended|disconnected|process/);
  await expect(placement.assertHostService(host)).rejects.toThrow();
});

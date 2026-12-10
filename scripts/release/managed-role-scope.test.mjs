import { expect, it } from "vitest";
import * as placement from "./managed-role-placement.mjs";

function fixture() {
  const self = { pid: 700, parentPID: 600, uid: 1000, bootId: "11111111-1111-1111-1111-111111111111", startTime: "10",
    controlGroup: "/app.slice/cloudx.service", executable: "/managed/node", pidNamespace: "pid:[41]", mountNamespace: "mnt:[42]", networkNamespace: "net:[43]" };
  return { kind: "managed-role-scope", observation: {
    host: { self, manager: { pid: 500, uid: 1000, uniqueName: ":1.304", version: "259.9-0ubuntu0.1", startTime: "5", executable: "/usr/lib/systemd/systemd" },
      unit: { id: "cloudx.service", invocationId: "a".repeat(32), controlGroup: self.controlGroup,
        activeState: "activating", subState: "start", notifyAccess: "main", mainPID: self.pid } },
    execution: { ...self, pid: 701, parentPID: self.pid, startTime: "11", controlGroup: "/app.slice/role.scope" },
    scope: { unit: "cloudx-role-broker-11111111-1111-1111-1111-111111111112.scope", invocationId: "b".repeat(32),
      controlGroup: "/app.slice/role.scope", activeState: "active", subState: "running", killMode: "control-group", sendSIGKILL: true, device: "1", inode: "2" },
  } };
}

it("reads closed managed placement metadata without granting an original scope", async () => {
  expect(placement.readManagedRoleScope).toBeTypeOf("function");
  const original = fixture();
  const read = placement.readManagedRoleScope(original);
  expect(read).toEqual(original);
  read.observation.host.self.parentPID++;
  expect(original.observation.host.self.parentPID).toBe(600);
  await expect(new placement.ManagedRolePlacement().assertCurrent(read)).rejects.toThrow(/opaque|original/);
});

it("keeps the real service phase and C parent in metadata without making them role birth identity", () => {
  expect(placement.readManagedRoleScope).toBeTypeOf("function");
  const value = fixture();
  value.observation.host.self.parentPID = value.observation.host.manager.pid;
  Object.assign(value.observation.host.unit, { activeState: "active", subState: "running" });
  expect(placement.readManagedRoleScope(value)).toEqual(value);
});

it.each([
  value => { value.schema = 1; },
  value => { value.kind = "original-scope"; },
  value => { value.observation.approved = true; },
  value => { value.observation.host.ready = true; },
  value => { value.observation.host.self.pid = 0; },
  value => { value.observation.host.self.uid = 0; },
  value => { value.observation.host.self.mountNamespace = "pid:[42]"; },
  value => { value.observation.host.self.executable = "../node"; },
  value => { value.observation.host.self.startTime = "0"; },
  value => { value.observation.host.manager.pid = value.observation.host.self.pid; },
  value => { value.observation.host.manager.uid++; },
  value => { value.observation.host.manager.uniqueName = "manager"; },
  value => { value.observation.host.manager.version = "255"; },
  value => { value.observation.host.manager.startTime = "0"; },
  value => { value.observation.host.unit.mainPID++; },
  value => { value.observation.host.unit.notifyAccess = "all"; },
  value => { value.observation.host.unit.subState = "running"; },
  value => { value.observation.host.unit.invocationId = "0".repeat(32); },
  value => { value.observation.execution.parentPID++; },
  value => { value.observation.execution.pid = value.observation.host.self.pid; },
  value => { value.observation.execution.uid++; },
  value => { value.observation.execution.bootId = "22222222-2222-2222-2222-222222222222"; },
  value => { value.observation.execution.networkNamespace = "net:[99]"; },
  value => { value.observation.scope.unit = "foreign.scope"; },
  value => { value.observation.scope.controlGroup = "/foreign.scope"; },
  value => { value.observation.execution.controlGroup = value.observation.scope.controlGroup = value.observation.host.self.controlGroup + "/role"; },
  value => { value.observation.scope.killMode = "process"; },
  value => { value.observation.scope.sendSIGKILL = false; },
  value => { value.observation.scope.inode = "0"; },
  value => { Object.defineProperty(value.observation.scope, "inode", { get: () => "2", enumerable: true }); },
  value => { value.observation.host.self[Symbol("copied")] = true; },
])("rejects foreign, incomplete or non-data placement records", change => {
  expect(placement.readManagedRoleScope).toBeTypeOf("function");
  const value = fixture();
  change(value);
  expect(() => placement.readManagedRoleScope(value)).toThrow();
});

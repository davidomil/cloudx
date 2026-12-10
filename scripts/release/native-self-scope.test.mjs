import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const request = { allocationId: "11111111-1111-4111-8111-111111111111", role: "broker" };
async function fixture() {
  const { NativeSelfScope } = await import("./native-self-scope.mjs");
  const stat = (await fs.readFile("/proc/self/stat", "utf8")).split(") ").at(-1).split(" ");
  const self = {
    pid: process.pid, parentPID: process.ppid, uid: process.getuid(),
    bootId: (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    startTime: stat[19], controlGroup: "/app.slice/cloudx-managed.service",
    executable: process.execPath, pidNamespace: await fs.readlink("/proc/self/ns/pid"),
    mountNamespace: await fs.readlink("/proc/self/ns/mnt"), networkNamespace: await fs.readlink("/proc/self/ns/net"),
  };
  const parentStat = (await fs.readFile(`/proc/${process.ppid}/stat`, "utf8")).split(") ").at(-1).split(" ");
  const manager = { pid: Number(parentStat[1]), uid: process.getuid(), uniqueName: ":1.385",
    version: "259", startTime: "385", executable: "/usr/lib/systemd/systemd" };
  const service = { self, manager, unit: { id: "cloudx-managed.service", invocationId: "a".repeat(32),
    controlGroup: self.controlGroup, mainPID: process.ppid, notifyAccess: "main", activeState: "activating", subState: "start" } };
  const scope = {
    self: { ...self, controlGroup: `/app.slice/cloudx-role-broker-${request.allocationId}.scope` }, manager: { ...manager },
    origin: { unit: service.unit.id, invocationId: service.unit.invocationId, controlGroup: self.controlGroup,
      parentPID: process.ppid, parentStartTime: parentStat[19] },
    scope: { unit: `cloudx-role-broker-${request.allocationId}.scope`, invocationId: "b".repeat(32),
      controlGroup: `/app.slice/cloudx-role-broker-${request.allocationId}.scope`, activeState: "active",
      subState: "running", killMode: "control-group", sendSIGKILL: true, device: "385", inode: "304" },
  };
  const bridge = { observeService: vi.fn(async () => structuredClone(service)),
    placeSelfScope: vi.fn(async () => structuredClone(scope)), observeSelfScope: vi.fn(async () => structuredClone(scope)) };
  return { owner: new NativeSelfScope({ bridge }), bridge, service, scope };
}

it("retains a genuine in-process self-scope grant, not serialized scope labels", async () => {
  const { owner, bridge, scope } = await fixture();
  const grant = await owner.enter(request);
  expect(bridge.placeSelfScope).toHaveBeenCalledExactlyOnceWith(request);
  expect(await owner.assertCurrent(grant)).toEqual(scope);
  await expect(owner.assertCurrent({ ...grant })).rejects.toThrow(/original|opaque/);
  await expect(owner.enter(request)).rejects.toThrow(/once|attempt/);
});

for (const input of [undefined, {}, { ...request, pid: 0 }, { ...request, role: "host" },
  { ...request, allocationId: "latest" }, { ...request, properties: { PIDs: [0] } }])
  it("rejects malformed or caller-PID placement requests before bridge effects", async () => {
    const { owner, bridge } = await fixture();
    await expect(owner.enter(input)).rejects.toThrow();
    expect(bridge.observeService).not.toHaveBeenCalled();
    expect(bridge.placeSelfScope).not.toHaveBeenCalled();
  });

for (const change of [
  service => { service.unit.mainPID = 0; },
  service => { service.unit.mainPID = process.pid; },
  service => { service.unit.notifyAccess = "all"; },
  service => { service.unit.controlGroup = "/other.service"; },
]) it("requires an actual original parent MainPID before self-placement", async () => {
  const { owner, bridge, service } = await fixture();
  change(service);
  await expect(owner.enter(request)).rejects.toThrow();
  expect(bridge.placeSelfScope).not.toHaveBeenCalled();
});

for (const change of [
  scope => { scope.self.pid = 0; },
  scope => { scope.self.parentPID++; },
  scope => { scope.self.startTime = "foreign"; },
  scope => { scope.manager.uniqueName = ":1.999"; },
  scope => { scope.origin.invocationId = "c".repeat(32); },
  scope => { scope.scope.invocationId = "0".repeat(32); },
  scope => { scope.scope.killMode = "process"; },
  scope => { scope.scope.sendSIGKILL = false; },
  scope => { scope.scope.controlGroup = "/unobserved"; },
]) it("refuses a foreign native scope observation without adopting or retrying it", async () => {
  const { owner, scope, bridge } = await fixture();
  change(scope);
  await expect(owner.enter(request)).rejects.toThrow();
  await expect(owner.enter(request)).rejects.toThrow();
  expect(bridge.placeSelfScope).toHaveBeenCalledOnce();
});

it("revokes the original scope grant after drift and retains even a falsy native failure", async () => {
  const { owner, bridge, scope } = await fixture();
  const grant = await owner.enter(request);
  scope.scope.inode = "305";
  await expect(owner.assertCurrent(grant)).rejects.toThrow();
  scope.scope.inode = "304";
  await expect(owner.assertCurrent(grant)).rejects.toThrow();
  const next = await fixture();
  next.bridge.placeSelfScope.mockRejectedValue(0);
  await expect(next.owner.enter(request)).rejects.toBe(0);
  await expect(next.owner.enter(request)).rejects.toBe(0);
  expect(next.bridge.placeSelfScope).toHaveBeenCalledOnce();
  expect(bridge.observeSelfScope).toHaveBeenCalledOnce();
});

it("requires actual Node IPC rather than a caller-supplied parent flag", async () => {
  const file = fileURLToPath(new URL("./fixtures/native-self-scope-disconnected.mjs", import.meta.url));
  const output = await new Promise((resolve, reject) => execFile(process.execPath, [file],
    { timeout: 5000, maxBuffer: 8192 }, (failure, stdout) => failure ? reject(failure) : resolve(stdout)));
  expect(JSON.parse(output)).toEqual({ refused: true, nativeCalls: 0 });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({ state: null as any, start: vi.fn(), stop: vi.fn(), activate: vi.fn(), open: false, load: vi.fn(), shutdown: vi.fn() }));
vi.mock("../config.js", () => ({ loadConfig: fake.load }));
vi.mock("../../../../scripts/release/journal.mjs", () => ({ ReleaseJournal: class { async read() { return structuredClone(fake.state); } } }));
vi.mock("./NodePtyTerminalProcess.js", () => ({ NodePtyTerminalProcessFactory: class {} }));
vi.mock("./TerminalBrokerProtocol.js", () => ({ terminalSocketPath: (dataDir: string) => `${dataDir}/broker.sock` }));
vi.mock("./TerminalBroker.js", () => ({ TerminalBroker: class {
  constructor(_path: string, _factory: unknown, _bytes: number, options: { passive: boolean }) { if (!options.passive) throw new Error("passive required"); }
  identity() { return { instanceId: "original-generated-broker", admissionOpen: fake.open }; }
  async start() { await fake.start(); }
  activateAdmission() { fake.activate(); fake.open = true; }
  async stop() { await fake.stop(); }
} }));
vi.mock("../lifecycle/LifecycleRuntime.js", () => ({ runtimeIdentity: (component: string, binding: object) => ({ component, ...binding, pid: process.pid, instanceId: "different-process-identity" }) }));
vi.mock("../lifecycle/ProcessShutdownController.js", () => ({ ProcessShutdownController: class { start() { fake.shutdown(); } } }));
import type { RoleAllocation } from "../../../../scripts/release/role-launches.mjs";
import { startReleaseRole } from "./broker.js";
function fixture(): RoleAllocation {
  const allocation: RoleAllocation = { schema: 1, allocationId: "original-allocation", components: [], componentDirectories: [],
    entrypoint: { componentId: "component", path: "role.mjs" }, interpreter: { componentId: "node", path: "node" },
    bootstrap: { componentId: "bootstrap", path: "bootstrap.mjs" }, command: "/owned/node", args: [], entry: "/owned/role.mjs",
    observationHost: "original", configurationDigest: "configuration", stage: "accepted", role: "broker", installationRoot: "/owned/install", operationId: "initial", attempt: "attempt", hostInstanceId: "original",
    generation: 1, manifestDigest: `sha256:${"a".repeat(64)}`, componentDigest: `sha256:${"b".repeat(64)}`,
    allocationDigest: `sha256:${"c".repeat(64)}`, endpoint: "/owned/data/broker.sock" };
  const selected = { generation: 1, manifestDigest: allocation.manifestDigest, componentDigest: allocation.componentDigest };
  fake.state = { operations: { initial: { attempt: "attempt", roleLaunches: { broker: { ...allocation, execution: { pid: process.pid } } } } },
    active: { runtimes: { broker: selected } }, handoffs: { "original-bootstrap": { schema: 1, kind: "original-bootstrap", operationId: "initial",
      attempt: "attempt", stage: "selection-committed", ownerHostInstanceId: "original", selected: { runtimes: { broker: selected } } } } };
  fake.load.mockReturnValue({ dataDir: "/owned/data", terminalReplayBytes: 1024 });
  vi.stubEnv("CLOUDX_RELEASE_ROOT", allocation.installationRoot);
  vi.stubEnv("CLOUDX_BROKER_SOCKET", allocation.endpoint);
  return allocation;
}
beforeEach(() => { vi.clearAllMocks(); fake.open = false; });
afterEach(() => vi.unstubAllEnvs());
it("uses the actual passive broker instance and waits for original ownership before binding or producer admission", async () => {
  const role = await startReleaseRole(fixture());
  expect(role.identity()).toMatchObject({ component: "broker", instanceId: "original-generated-broker", admission: "passive" });
  expect(fake.start).not.toHaveBeenCalled();
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  await role.admit();
  expect(fake.start).toHaveBeenCalledTimes(1);
  expect(fake.activate).toHaveBeenCalledTimes(1);
  expect(role.identity().admission).toBe("active");
  await expect(role.admit()).rejects.toThrow(/cannot be replayed/i);
});
it("refuses saved broker labels with no original installer or transferred ownership", async () => {
  const allocation = fixture();
  delete fake.state.handoffs["original-bootstrap"];
  await expect(startReleaseRole(allocation)).rejects.toThrow(/selection commit/i);
  expect(fake.start).not.toHaveBeenCalled();
});

it("stops the new passive broker when ownership changes after binding and installs no shutdown observers", async () => {
  const allocation = fixture();
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  fake.start.mockImplementationOnce(() => { fake.state.handoffs["original-bootstrap"].stage = "selection-committed"; });
  const role = await startReleaseRole(allocation);
  await expect(role.admit()).rejects.toThrow(/ownership commit/);
  expect(fake.stop).toHaveBeenCalledOnce();
  expect(fake.activate).not.toHaveBeenCalled();
  expect(fake.shutdown).not.toHaveBeenCalled();
  expect(role.identity().admission).toBe("passive");
  await expect(role.admit()).rejects.toThrow(/replayed/);
});

it.each([undefined, null, false, 0, "", new Error("binding failed")])("joins original broker cleanup after startup rejection %s", async primary => {
  const allocation = fixture();
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  fake.start.mockRejectedValueOnce(primary);
  let finish!: () => void;
  fake.stop.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const role = await startReleaseRole(allocation);
  let settled = false;
  const result = role.admit().then(() => ({ accepted: true }), reason => ({ accepted: false, reason })).finally(() => { settled = true; });
  await vi.waitFor(() => expect(fake.stop).toHaveBeenCalledOnce());
  expect(settled).toBe(false);
  finish();
  expect(await result).toEqual({ accepted: false, reason: primary });
  expect(fake.activate).not.toHaveBeenCalled();
  expect(fake.shutdown).not.toHaveBeenCalled();
  await expect(role.admit()).rejects.toThrow(/replayed/);
});

it.each([undefined, null, false, 0, "", new Error("stop failed")])("retains final broker admission and cleanup failures in order: %s", async cleanup => {
  const allocation = fixture();
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  const primary = new Error("final broker admission failed");
  fake.activate.mockImplementationOnce(() => { throw primary; });
  fake.stop.mockRejectedValueOnce(cleanup);
  const role = await startReleaseRole(allocation);
  await expect(role.admit()).rejects.toMatchObject({ errors: [primary, cleanup], cause: primary });
  expect(fake.shutdown).not.toHaveBeenCalled();
  expect(role.identity().admission).toBe("passive");
});

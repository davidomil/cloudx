import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstallationState } from "../../../scripts/release/journal.mjs";
const fake = vi.hoisted(() => ({ state: null as any, load: vi.fn(), start: vi.fn(), close: vi.fn(), admission: vi.fn(), shutdown: vi.fn(), runtime: null as any }));
vi.mock("./config.js", () => ({ loadConfig: fake.load }));
vi.mock("../../../scripts/release/application-dependency-channel.mjs", () => ({
  OriginalApplicationDependencyClient: class {
    static receive() { return new this(); }
  },
}));
vi.mock("../../../scripts/release/journal.mjs", () => ({ ReleaseJournal: class { readExisting<Result>(read: (state: InstallationState) => Result): Result { return read(structuredClone(fake.state)); } } }));
vi.mock("./lifecycle/LifecycleServer.js", () => ({ startLifecycleServer: fake.start }));
vi.mock("./lifecycle/ProcessShutdownController.js", () => ({ ProcessShutdownController: class { start() { fake.shutdown(); } } }));
vi.mock("./lifecycle/LifecycleRuntime.js", () => ({ LifecycleRuntime: class {
  admission = "passive";
  constructor(readonly options: any) { fake.runtime = this; }
  identity() { return { generation: this.options.generation, manifestDigest: this.options.manifestDigest, admission: this.admission }; }
  async openAdmission() { await fake.admission(); await this.options.assertOwnership(); this.admission = "active"; }
} }));
import type { RoleAllocation } from "../../../scripts/release/role-launches.mjs";
import { startReleaseRole as startLifecycleRole } from "./lifecycle-generation.js";
import { OriginalApplicationDependencyClient } from "../../../scripts/release/application-dependency-channel.mjs";
function startReleaseRole(allocation: RoleAllocation) {
  return startLifecycleRole(allocation, { applicationDependencies: OriginalApplicationDependencyClient.receive(allocation) });
}
function fixture(): RoleAllocation {
  const allocation: RoleAllocation = { schema: 1, allocationId: "original-allocation", components: [], componentDirectories: [],
    entrypoint: { componentId: "component", path: "role.mjs" }, interpreter: { componentId: "node", path: "node" },
    bootstrap: { componentId: "bootstrap", path: "bootstrap.mjs" }, command: "/owned/node", args: [], entry: "/owned/role.mjs",
    observationHost: "original", configurationDigest: "configuration", stage: "accepted", role: "lifecycle", installationRoot: "/owned/install", operationId: "initial", attempt: "attempt",
    hostInstanceId: "original", generation: 1, manifestDigest: `sha256:${"a".repeat(64)}`, componentDigest: `sha256:${"b".repeat(64)}`,
    allocationDigest: `sha256:${"c".repeat(64)}`, endpoint: "/owned/lifecycle.sock" };
  const selected = { generation: 1, manifestDigest: allocation.manifestDigest, componentDigest: allocation.componentDigest };
  fake.state = { operations: { initial: { attempt: "attempt", roleLaunches: { lifecycle: { ...allocation, execution: { pid: process.pid } } } } },
    active: { runtimes: { lifecycle: selected } }, handoffs: { "original-bootstrap": { schema: 1, kind: "original-bootstrap",
      operationId: "initial", attempt: "attempt", stage: "selection-committed", ownerHostInstanceId: "original", selected: { runtimes: { lifecycle: selected } } } } };
  vi.stubEnv("CLOUDX_RELEASE_ROOT", allocation.installationRoot);
  vi.stubEnv("CLOUDX_LIFECYCLE_SOCKET", allocation.endpoint);
  fake.load.mockReturnValue({});
  fake.start.mockImplementation(async (_config, options) => ({ runtime: options.runtime, app: { close: fake.close } }));
  return allocation;
}
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());
it("starts only original lifecycle identity before ownership and constructs services once after explicit admission", async () => {
  const allocation = fixture();
  const role = await startReleaseRole(allocation);
  expect(role.identity().admission).toBe("passive");
  expect(fake.load).not.toHaveBeenCalled();
  expect(fake.start).not.toHaveBeenCalled();
  expect(fake.runtime.options.applicationDependencies).toBeInstanceOf(OriginalApplicationDependencyClient);
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  await role.admit();
  expect(fake.start).toHaveBeenCalledTimes(1);
  expect(fake.shutdown).toHaveBeenCalledTimes(1);
  expect(role.identity().admission).toBe("active");
  await expect(role.admit()).rejects.toThrow(/cannot be replayed/i);
});
it.each([undefined, { applicationDependencies: { apply() {} } }])("refuses missing or reconstructed receiving services before lifecycle construction", async services => {
  const allocation = fixture();
  await expect(startLifecycleRole(allocation, services as never)).rejects.toThrow(/original receiving-dependency client/);
  expect(fake.start).not.toHaveBeenCalled();
});
it("does not construct domains when original ownership is absent and keeps the admission attempt closed", async () => {
  const role = await startReleaseRole(fixture());
  await expect(role.admit()).rejects.toThrow(/ownership commit/i);
  expect(fake.load).not.toHaveBeenCalled();
  expect(fake.start).not.toHaveBeenCalled();
  await expect(role.admit()).rejects.toThrow(/cannot be replayed/i);
});
it("refuses matching selected labels with a foreign original child before domain composition", async () => {
  const allocation = fixture();
  fake.state.operations.initial.roleLaunches.lifecycle.execution.pid++;
  await expect(startReleaseRole(allocation)).rejects.toThrow(/exact original parent execution/i);
  expect(fake.start).not.toHaveBeenCalled();
});

it("closes the new passive app when ownership changes after construction and never installs shutdown observers", async () => {
  const allocation = fixture();
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  fake.admission.mockImplementationOnce(() => { fake.state.handoffs["original-bootstrap"].stage = "selection-committed"; });
  const role = await startReleaseRole(allocation);
  await expect(role.admit()).rejects.toThrow(/ownership commit/);
  expect(fake.close).toHaveBeenCalledOnce();
  expect(fake.shutdown).not.toHaveBeenCalled();
  expect(role.identity().admission).toBe("passive");
  await expect(role.admit()).rejects.toThrow(/replayed/);
});

it.each([undefined, null, false, 0, "", new Error("admission failed")])("joins owned app cleanup and preserves primary admission rejection %s", async primary => {
  const allocation = fixture();
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  fake.admission.mockRejectedValueOnce(primary);
  let finish!: () => void;
  fake.close.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const role = await startReleaseRole(allocation);
  let settled = false;
  const result = role.admit().then(() => ({ accepted: true }), reason => ({ accepted: false, reason })).finally(() => { settled = true; });
  await vi.waitFor(() => expect(fake.close).toHaveBeenCalledOnce());
  expect(settled).toBe(false);
  finish();
  expect(await result).toEqual({ accepted: false, reason: primary });
  expect(fake.shutdown).not.toHaveBeenCalled();
  await expect(role.admit()).rejects.toThrow(/replayed/);
});

it.each([undefined, null, false, 0, "", new Error("close failed")])("retains admission and app cleanup failures in order: %s", async cleanup => {
  const allocation = fixture();
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  const primary = new Error("final admission failed");
  fake.admission.mockRejectedValueOnce(primary);
  fake.close.mockRejectedValueOnce(cleanup);
  const role = await startReleaseRole(allocation);
  await expect(role.admit()).rejects.toMatchObject({ errors: [primary, cleanup], cause: primary });
  expect(fake.shutdown).not.toHaveBeenCalled();
  expect(role.identity().admission).toBe("passive");
});

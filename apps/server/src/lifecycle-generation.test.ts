import { afterEach, beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({ state: null as any, load: vi.fn(), start: vi.fn(), shutdown: vi.fn(), runtime: null as any }));
vi.mock("./config.js", () => ({ loadConfig: fake.load }));
vi.mock("../../../scripts/release/journal.mjs", () => ({ ReleaseJournal: class { async read() { return structuredClone(fake.state); } } }));
vi.mock("./lifecycle/LifecycleServer.js", () => ({ startLifecycleServer: fake.start }));
vi.mock("./lifecycle/ProcessShutdownController.js", () => ({ ProcessShutdownController: class { start() { fake.shutdown(); } } }));
vi.mock("./lifecycle/LifecycleRuntime.js", () => ({ LifecycleRuntime: class {
  admission = "passive";
  constructor(readonly options: any) { fake.runtime = this; }
  identity() { return { generation: this.options.generation, manifestDigest: this.options.manifestDigest, admission: this.admission }; }
  async openAdmission() { await this.options.assertOwnership(); this.admission = "active"; }
} }));
import { startReleaseRole } from "./lifecycle-generation.js";
function fixture() {
  const allocation = { role: "lifecycle", installationRoot: "/owned/install", operationId: "initial", attempt: "attempt",
    hostInstanceId: "original", generation: 1, manifestDigest: `sha256:${"a".repeat(64)}`, componentDigest: `sha256:${"b".repeat(64)}`,
    allocationDigest: `sha256:${"c".repeat(64)}`, endpoint: "/owned/lifecycle.sock" };
  const selected = { generation: 1, manifestDigest: allocation.manifestDigest, componentDigest: allocation.componentDigest };
  fake.state = { operations: { initial: { attempt: "attempt", roleLaunches: { lifecycle: { ...allocation, execution: { pid: process.pid } } } } },
    active: { runtimes: { lifecycle: selected } }, handoffs: { "original-bootstrap": { schema: 1, kind: "original-bootstrap",
      operationId: "initial", attempt: "attempt", stage: "selection-committed", ownerHostInstanceId: "original", selected: { runtimes: { lifecycle: selected } } } } };
  vi.stubEnv("CLOUDX_RELEASE_ROOT", allocation.installationRoot);
  vi.stubEnv("CLOUDX_LIFECYCLE_SOCKET", allocation.endpoint);
  fake.load.mockReturnValue({});
  fake.start.mockImplementation(async (_config, options) => ({ runtime: options.runtime, app: { close: async () => {} } }));
  return allocation;
}
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());
it("starts only original lifecycle identity before ownership and constructs services once after explicit admission", async () => {
  const allocation = fixture();
  const role = await startReleaseRole(allocation as never);
  expect(role.identity().admission).toBe("passive");
  expect(fake.load).not.toHaveBeenCalled();
  expect(fake.start).not.toHaveBeenCalled();
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  await role.admit();
  expect(fake.start).toHaveBeenCalledTimes(1);
  expect(fake.shutdown).toHaveBeenCalledTimes(1);
  expect(role.identity().admission).toBe("active");
  await expect(role.admit()).rejects.toThrow(/cannot be replayed/i);
});
it("does not construct domains when original ownership is absent and keeps the admission attempt closed", async () => {
  const role = await startReleaseRole(fixture() as never);
  await expect(role.admit()).rejects.toThrow(/ownership commit/i);
  expect(fake.load).not.toHaveBeenCalled();
  expect(fake.start).not.toHaveBeenCalled();
  await expect(role.admit()).rejects.toThrow(/cannot be replayed/i);
});
it("refuses matching selected labels with a foreign original child before domain composition", async () => {
  const allocation = fixture();
  fake.state.operations.initial.roleLaunches.lifecycle.execution.pid++;
  await expect(startReleaseRole(allocation as never)).rejects.toThrow(/exact original parent execution/i);
  expect(fake.start).not.toHaveBeenCalled();
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({ state: null as any, start: vi.fn(), activate: vi.fn(), open: false, load: vi.fn(), shutdown: vi.fn() }));
vi.mock("../config.js", () => ({ loadConfig: fake.load }));
vi.mock("../../../../scripts/release/journal.mjs", () => ({ ReleaseJournal: class { async read() { return structuredClone(fake.state); } } }));
vi.mock("./NodePtyTerminalProcess.js", () => ({ NodePtyTerminalProcessFactory: class {} }));
vi.mock("./TerminalBrokerProtocol.js", () => ({ terminalSocketPath: (dataDir: string) => `${dataDir}/broker.sock` }));
vi.mock("./TerminalBroker.js", () => ({ TerminalBroker: class {
  constructor(_path: string, _factory: unknown, _bytes: number, options: { passive: boolean }) { if (!options.passive) throw new Error("passive required"); }
  identity() { return { instanceId: "original-generated-broker", admissionOpen: fake.open }; }
  async start() { await fake.start(); }
  activateAdmission() { fake.activate(); fake.open = true; }
  async stop() {}
} }));
vi.mock("../lifecycle/LifecycleRuntime.js", () => ({ runtimeIdentity: (component: string, binding: object) => ({ component, ...binding, pid: process.pid, instanceId: "different-process-identity" }) }));
vi.mock("../lifecycle/ProcessShutdownController.js", () => ({ ProcessShutdownController: class { start() { fake.shutdown(); } } }));
import { startReleaseRole } from "./broker.js";
function fixture() {
  const allocation = { role: "broker", installationRoot: "/owned/install", operationId: "initial", attempt: "attempt", hostInstanceId: "original",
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
  const role = await startReleaseRole(fixture() as never);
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
  await expect(startReleaseRole(allocation as never)).rejects.toThrow(/selection commit/i);
  expect(fake.start).not.toHaveBeenCalled();
});

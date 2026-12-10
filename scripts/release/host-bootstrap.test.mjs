import { expect, it, vi } from "vitest";
vi.mock("./installation-host.mjs", () => ({
  OriginalInstallationHost: class {
    assertOwner = vi.fn();
  },
}));
import { OriginalInstallationHost } from "./installation-host.mjs";
import { ReleaseHost } from "./host.mjs";

function firstStartup(failureAt) {
  const reference = { operationId: "first", attempt: "attempt", transferId: "transfer" };
  const identity = { hostInstanceId: "transfer" };
  const state = {
    active: {
      runtimes: Object.fromEntries(["broker", "lifecycle"].map((role) => [role, { launchRef: { role } }])),
    },
    handoffs: { "original-bootstrap": {
      ...reference, stage: "helper-custody", previous: null, mutator: { identity },
    } },
  };
  const trace = [];
  const failure = new Error("Original startup outcome is unknown");
  const step = (name) => {
    trace.push(name);
    if (name === failureAt) throw failure;
  };
  const host = new ReleaseHost({
    root: "/source/installation",
    socketPath: "/source/installation/host.sock",
    catalog: {},
    journal: { read: async () => structuredClone(state) },
    owner: {
      commitBootstrapSelection: vi.fn(async () => step("select")),
      commitBootstrapOwnership: vi.fn(async () => step("ownership")),
      observe: vi.fn(async () => step("observe")),
      completeBootstrapTransfer: vi.fn(async () => { step("complete"); return "live host roots retained"; }),
    },
    launches: {
      launch: vi.fn(async (_operation, role) => step(`launch:${role}`)),
      admit: vi.fn(async ({ role }) => step(`admit:${role}`)),
    },
  });
  host.custody = { identity, assertCurrent: vi.fn(async () => step("custody")) };
  host.installationHost = new OriginalInstallationHost();
  host.activate = vi.fn(async () => step("activate"));
  return { host, reference, state, trace, failure };
}

const startupOrder = ["custody", "select", "launch:broker", "launch:lifecycle", "launch:web",
  "ownership", "admit:broker", "admit:lifecycle", "activate", "observe", "complete"];

it("orders passive role construction, original ownership, writer admission and observed first-startup completion", async () => {
  const fixture = firstStartup();
  expect(await fixture.host.continueBootstrap(fixture.reference)).toBe("live host roots retained");
  expect(fixture.trace).toEqual(startupOrder);
  expect(fixture.host.installationHost.assertOwner).toHaveBeenCalledWith(fixture.host.custody, fixture.host.journal);
  expect(fixture.host.launches.launch.mock.calls.map(([, role]) => role)).toEqual(["broker", "lifecycle", "web"]);
  expect(fixture.host.owner.completeBootstrapTransfer).toHaveBeenCalledWith(fixture.reference, {
    newHostIdentity: fixture.host.custody.identity,
  });
});

it.each(startupOrder)("does not advance past failed first-startup step %s", async (failed) => {
  const fixture = firstStartup(failed);
  await expect(fixture.host.continueBootstrap(fixture.reference)).rejects.toBe(fixture.failure);
  expect(fixture.trace).toEqual(startupOrder.slice(0, startupOrder.indexOf(failed) + 1));
});

it.each(["existing installation", "foreign reference", "foreign mutator", "already started"])(
  "refuses %s before changing selection or launching roles", async (problem) => {
    const fixture = firstStartup();
    const transfer = fixture.state.handoffs["original-bootstrap"];
    if (problem === "existing installation") transfer.previous = { generation: 1 };
    if (problem === "foreign reference") fixture.reference.transferId = "foreign";
    if (problem === "foreign mutator") transfer.mutator.identity = { hostInstanceId: "foreign" };
    if (problem === "already started") transfer.stage = "selection-committed";
    await expect(fixture.host.continueBootstrap(fixture.reference)).rejects.toThrow(/original received installer custody/);
    expect(fixture.trace).toEqual(["custody"]);
  },
);

it("refuses a ready-labelled host before inspecting or changing the journal", async () => {
  const fixture = firstStartup();
  fixture.host.installationHost = { ready: true, assertOwner: vi.fn() };
  await expect(fixture.host.continueBootstrap(fixture.reference)).rejects.toThrow(/actual received installation host/);
  expect(fixture.trace).toEqual([]);
});

it("retires the old lock copy only after original dispatch, ingress drain and completed new-host readiness", async () => {
  const fixture = firstStartup();
  fixture.host.bootstrap = {
    reserve: vi.fn(async () => { fixture.trace.push("reserve"); return fixture.reference; }),
    start: vi.fn(async () => fixture.trace.push("place original child")),
    delegate: vi.fn(async () => { fixture.trace.push("new host ready"); return "delegated"; }),
  };
  fixture.host.drainEndpoints = vi.fn(async () => fixture.trace.push("drain ingress"));
  fixture.host.custody.closeDelegatedCopy = vi.fn(async () => fixture.trace.push("close old lock copy"));
  expect(await fixture.host.beginBootstrapTransfer({ previous: null }, {})).toBe("delegated");
  expect(fixture.trace).toEqual(["reserve", "place original child", "drain ingress", "new host ready", "close old lock copy"]);
});

it("keeps old lock custody when new-host readiness remains unknown", async () => {
  const fixture = firstStartup();
  fixture.host.bootstrap = {
    reserve: vi.fn(async () => fixture.reference),
    start: vi.fn(async () => {}),
    delegate: vi.fn(async () => { throw fixture.failure; }),
  };
  fixture.host.drainEndpoints = vi.fn(async () => {});
  fixture.host.custody.closeDelegatedCopy = vi.fn();
  await expect(fixture.host.beginBootstrapTransfer({ previous: null }, {})).rejects.toBe(fixture.failure);
  expect(fixture.host.custody.closeDelegatedCopy).not.toHaveBeenCalled();
});

it("does not revoke existing installation ownership without a sealed maintenance boundary", async () => {
  const fixture = firstStartup();
  fixture.host.bootstrap = { reserve: vi.fn() };
  await expect(fixture.host.beginBootstrapTransfer({ previous: { generation: 1 } }, {})).rejects.toThrow(/sealed maintenance/);
  expect(fixture.host.bootstrap.reserve).not.toHaveBeenCalled();
  expect(fixture.trace).toEqual([]);
});

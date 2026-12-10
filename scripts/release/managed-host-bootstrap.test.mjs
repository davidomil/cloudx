import { expect, it, vi } from "vitest";

vi.mock("./managed-installation-host.mjs", () => ({
  ManagedInstallationHost: class {
    assertOwner = vi.fn();
    observePrepared = vi.fn(async () => Object.freeze({}));
    assertPreparedObservation = vi.fn();
    observe = vi.fn();
  },
}));
import { ManagedInstallationHost } from "./managed-installation-host.mjs";
import { ReleaseHost } from "./host.mjs";

function fixture(failAt) {
  const reference = { operationId: "managed-first", attempt: "attempt", transferId: "transfer" };
  const identity = { hostInstanceId: "transfer" };
  const state = { active: { operationId: reference.operationId, generation: 1,
    runtimes: Object.fromEntries(["broker", "lifecycle", "web"].map(role => [role, { launchRef: { role } }])) },
    handoffs: { "original-bootstrap": { ...reference, previous: null, stage: "helper-custody",
      bootstrap: { topology: "managed-service-child" }, mutator: { identity: structuredClone(identity) } } } };
  const trace = [];
  const failure = Error("Managed startup became unknown.");
  const step = name => { trace.push(name); if (name === failAt) throw failure; };
  const host = new ReleaseHost({ root: "/source/managed-host", socketPath: "/source/managed-host/control.sock",
    catalog: {}, journal: { read: async () => structuredClone(state), readExisting: change => change(state) },
    owner: {
      commitBootstrapSelection: vi.fn(async () => step("select")),
      commitManagedBootstrapOwnership: vi.fn(async () => {
        step("prepared ownership"); state.handoffs["original-bootstrap"].stage = "ownership-committed";
      }),
      observe: vi.fn(async () => step("final runtime observation")),
      completeManagedBootstrapTransfer: vi.fn(async () => { step("final checkpoint"); return { stage: "complete" }; }),
    }, launches: {
      launch: vi.fn(async (_operation, role) => { step(`launch:${role}`); return { role }; }),
      admit: vi.fn(async ({ role }) => step(`admit:${role}`)),
      observe: vi.fn(async ({ role }) => { step(`observe:${role}`); return { role }; }),
    }, ingress: { select: vi.fn(async () => step("select ingress")) } });
  host.custody = { identity, assertCurrent: vi.fn(async () => step("custody")) };
  host.installationHost = new ManagedInstallationHost();
  host.installationHost.observePrepared.mockImplementation(async () => { step("original preparation"); return Object.freeze({}); });
  host.installationHost.assertPreparedObservation.mockImplementation(() => step("assert preparation"));
  host.activate = vi.fn(async () => step("final activation"));
  return { host, state, reference, trace, failure };
}

const preparation = ["custody", "select", "launch:broker", "launch:lifecycle", "launch:web", "prepared ownership",
  "admit:broker", "admit:lifecycle", "observe:web", "observe:lifecycle", "select ingress", "original preparation", "assert preparation"];

it("prepares the actual managed host without entering final activation or advertising completion", async () => {
  const context = fixture();
  await context.host.prepareManagedBootstrap(context.reference);
  expect(context.trace).toEqual(preparation);
  expect(context.host.activate).not.toHaveBeenCalled();
  expect(context.host.owner.observe).not.toHaveBeenCalled();
  expect(context.host.owner.completeManagedBootstrapTransfer).not.toHaveBeenCalled();
  expect(context.host.installationHost.observe).not.toHaveBeenCalled();
});

it("keeps final activation, runtime/attachment observation and completion separate from preparation", async () => {
  const context = fixture();
  await context.host.prepareManagedBootstrap(context.reference);
  expect(await context.host.completeManagedBootstrap(context.reference)).toEqual({ stage: "complete" });
  expect(context.trace).toEqual([...preparation, "custody", "final activation", "final runtime observation", "final checkpoint"]);
});

it.each(preparation)("does not advance or retry a failed managed preparation at %s", async failed => {
  const context = fixture(failed);
  await expect(context.host.prepareManagedBootstrap(context.reference)).rejects.toBe(context.failure);
  expect(context.trace).toEqual(preparation.slice(0, preparation.indexOf(failed) + 1));
  await expect(context.host.prepareManagedBootstrap(context.reference)).rejects.toThrow();
  await expect(context.host.completeManagedBootstrap(context.reference)).rejects.toThrow();
  expect(context.trace).toEqual(preparation.slice(0, preparation.indexOf(failed) + 1));
});

it.each(["missing preparation", "foreign completion", "replayed preparation", "replayed completion"])(
  "refuses %s without replaying effects", async condition => {
    const context = fixture();
    if (condition !== "missing preparation") await context.host.prepareManagedBootstrap(context.reference);
    if (condition === "replayed completion") await context.host.completeManagedBootstrap(context.reference);
    const before = [...context.trace];
    const action = condition === "replayed preparation" ? "prepareManagedBootstrap" : "completeManagedBootstrap";
    const reference = condition === "foreign completion" ? { ...context.reference, transferId: "foreign" } : context.reference;
    await expect(context.host[action](reference)).rejects.toThrow();
    expect(context.trace).toEqual(before);
  },
);

it.each(["unqualified host", "existing selection", "ordinary topology", "foreign helper", "already selected"])(
  "refuses %s before managed selection or role dispatch", async condition => {
    const context = fixture();
    const transfer = context.state.handoffs["original-bootstrap"];
    if (condition === "unqualified host") context.host.installationHost = { ready: true };
    if (condition === "existing selection") transfer.previous = { generation: 1 };
    if (condition === "ordinary topology") transfer.bootstrap.topology = "original-host-child";
    if (condition === "foreign helper") transfer.mutator.identity.hostInstanceId = "foreign";
    if (condition === "already selected") transfer.stage = "selection-committed";
    await expect(context.host.prepareManagedBootstrap(context.reference)).rejects.toThrow();
    expect(context.host.owner.commitBootstrapSelection).not.toHaveBeenCalled();
    expect(context.host.launches.launch).not.toHaveBeenCalled();
  },
);

it.each(["final activation", "final runtime observation", "final checkpoint"])(
  "retains a failed final continuation at %s without replay", async failed => {
    const context = fixture(failed);
    await context.host.prepareManagedBootstrap(context.reference);
    await expect(context.host.completeManagedBootstrap(context.reference)).rejects.toBe(context.failure);
    const before = [...context.trace];
    await expect(context.host.completeManagedBootstrap(context.reference)).rejects.toThrow();
    expect(context.trace).toEqual(before);
  },
);

async function controlRequest(host, method = "POST", url = "/v1/collect") {
  const response = { code: null, body: null,
    writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } };
  await host.handle({ method, url, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from("{}"); } }, response);
  return response;
}

it("excludes both HTTP and direct control mutations throughout preparation and the prepared gap", async () => {
  const context = fixture();
  let selected, proceed;
  const arrived = new Promise(resolve => { selected = resolve; });
  const gate = new Promise(resolve => { proceed = resolve; });
  context.host.owner.collect = vi.fn(async () => ({}));
  context.host.owner.commitBootstrapSelection.mockImplementationOnce(async () => { selected(); await gate; });
  const preparing = context.host.prepareManagedBootstrap(context.reference);
  await arrived;
  for (const action of ["prepare", "update", "initialize"])
    await expect(context.host[action]({})).rejects.toMatchObject({ statusCode: 409 });
  expect((await controlRequest(context.host)).code).toBe(409);
  proceed();
  await preparing;
  expect((await controlRequest(context.host)).code).toBe(409);
  expect(context.host.owner.collect).not.toHaveBeenCalled();
  context.host.status = vi.fn(async () => ({ phase: "prepared" }));
  expect((await controlRequest(context.host, "GET", "/v1/status")).code).toBe(200);
});

it("keeps control excluded during final activation and releases it only after successful completion", async () => {
  const context = fixture();
  await context.host.prepareManagedBootstrap(context.reference);
  let activating, proceed;
  const arrived = new Promise(resolve => { activating = resolve; });
  const gate = new Promise(resolve => { proceed = resolve; });
  context.host.activate.mockImplementationOnce(async () => { activating(); await gate; });
  context.host.owner.collect = vi.fn(async () => ({}));
  const completing = context.host.completeManagedBootstrap(context.reference);
  await arrived;
  expect((await controlRequest(context.host)).code).toBe(409);
  proceed();
  await completing;
  expect((await controlRequest(context.host)).code).toBe(200);
  expect(context.host.owner.collect).toHaveBeenCalledOnce();
});

it.each(["select", "final activation"])("does not reopen competing work after failed startup at %s", async failed => {
  const context = fixture(failed);
  context.host.owner.collect = vi.fn(async () => ({}));
  if (failed === "select") await expect(context.host.prepareManagedBootstrap(context.reference)).rejects.toBe(context.failure);
  else {
    await context.host.prepareManagedBootstrap(context.reference);
    await expect(context.host.completeManagedBootstrap(context.reference)).rejects.toBe(context.failure);
  }
  expect((await controlRequest(context.host)).code).toBe(409);
  await expect(context.host.update({})).rejects.toMatchObject({ statusCode: 409 });
  expect(context.host.owner.collect).not.toHaveBeenCalled();
});

it("refuses an existing background job before taking managed startup admission", async () => {
  const context = fixture();
  context.host.job = { kind: "update" };
  await expect(context.host.prepareManagedBootstrap(context.reference)).rejects.toThrow(/competing|operation/);
  expect(context.trace).toEqual([]);
});

it("refuses managed startup while an admitted HTTP control action is still running", async () => {
  const context = fixture();
  let collecting, proceed;
  const arrived = new Promise(resolve => { collecting = resolve; });
  const gate = new Promise(resolve => { proceed = resolve; });
  context.host.owner.collect = vi.fn(async () => { collecting(); await gate; return {}; });
  const collectingRequest = controlRequest(context.host);
  await arrived;
  const refused = expect(context.host.prepareManagedBootstrap(context.reference)).rejects.toThrow(/competing|operation/);
  proceed();
  await refused;
  expect((await collectingRequest).code).toBe(200);
  expect(context.trace).toEqual([]);
});

it("does not reopen control from a non-complete final owner response", async () => {
  const context = fixture();
  await context.host.prepareManagedBootstrap(context.reference);
  context.host.owner.completeManagedBootstrapTransfer.mockResolvedValueOnce({ stage: "ownership-committed" });
  context.host.owner.collect = vi.fn(async () => ({}));
  await expect(context.host.completeManagedBootstrap(context.reference)).rejects.toThrow(/completed ownership/);
  expect((await controlRequest(context.host)).code).toBe(409);
  expect(context.host.owner.collect).not.toHaveBeenCalled();
});

import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  identity: vi.fn(),
  imports: vi.fn(),
  state: null,
  initializingReads: vi.fn(),
  existingReads: vi.fn(),
  receiveDependencies: vi.fn(),
}));
vi.mock("./application-dependency-channel.mjs", () => ({
  OriginalApplicationDependencyClient: { receive: fake.receiveDependencies },
}));
vi.mock("./journal.mjs", () => ({
  ReleaseJournal: class {
    async read() {
      fake.initializingReads();
      return structuredClone(fake.state);
    }
    readExisting(read) {
      fake.existingReads();
      return read(structuredClone(fake.state));
    }
  },
  findOperationByDigest: () => undefined,
}));
vi.mock("./process-identity.mjs", () => ({ processIdentity: fake.identity }));
vi.mock("./role-imports.mjs", () => ({
  installRoleImportBoundary: fake.imports,
}));
vi.mock("node:net", async () => {
  const { EventEmitter } = await import("node:events");
  return { default: { Socket: class extends EventEmitter {
    readable = true;
    writable = true;
    destroyed = false;
    connecting = false;
    pending = false;
    setEncoding() {}
    resume() { return this; }
    write(data, done) {
      queueMicrotask(() => { done(); this.peer.emit("data", data); });
    }
  } } };
});
import net from "node:net";
import { RoleCustodyChannel } from "./role-custody.mjs";
import { runPublisherRoleBootstrap as runRoleBootstrap } from "./role-bootstrap.mjs";

function fixture() {
  const parent = new EventEmitter();
  Object.assign(parent, { pid: 999, connected: true });
  parent.send = vi.fn((_message, done) => done());
  const allocation = {
    schema: 1,
    role: "web",
    generation: 2,
    manifestDigest: `sha256:${"a".repeat(64)}`,
    allocationDigest: `sha256:${"b".repeat(64)}`,
    endpoint: "/owned/web.sock",
    componentDirectories: ["/original-verified-source-fixture"],
    entry: fileURLToPath(
      new URL("./fixtures/source-role-entry.mjs", import.meta.url),
    ),
  };
  const message = {
    type: "cloudx-role-start",
    allocation,
    execution: {
      pid: 999,
      pidNamespace: "pid:[304]",
      identity: "11111111-1111-1111-1111-111111111111:10",
    },
  };
  return { parent, message };
}
beforeEach(() => {
  fake.imports.mockReset();
  fake.state = null;
  fake.initializingReads.mockClear();
  fake.existingReads.mockClear();
  fake.identity.mockResolvedValue("11111111-1111-1111-1111-111111111111:10");
  fake.receiveDependencies.mockReset();
  fake.receiveDependencies.mockReturnValue(Object.freeze({ application: "inert original child client" }));
});
it("accepts only the original parent invocation before calling its explicit synthetic role entry", async () => {
  const f = fixture();
  const pending = runRoleBootstrap(f.parent);
  f.parent.emit("message", f.message);
  const role = await pending;
  expect(role.identity().component).toBe("web");
  expect(fake.imports).toHaveBeenCalledWith(
    f.message.allocation.componentDirectories,
  );
  expect(f.parent.send).toHaveBeenCalledWith(
    {
      type: "cloudx-role-ready",
      allocationDigest: f.message.allocation.allocationDigest,
      endpoint: "/owned/web.sock",
      instanceId: "22222222-2222-2222-2222-222222222222",
      pid: 999,
      processIdentity: f.message.execution.identity,
    },
    expect.any(Function),
  );
});
it.each(["missing-channel", "disconnected"])(
  "refuses %s before any role import",
  async (reason) => {
    const f = fixture();
    if (reason === "missing-channel") delete f.parent.send;
    else f.parent.connected = false;
    await expect(runRoleBootstrap(f.parent)).rejects.toThrow(
      /original parent IPC/i,
    );
  },
);
it.each(["pid", "start"])(
  "refuses a foreign original %s identity before importing a role",
  async (changed) => {
    const f = fixture();
    f.message.allocation.entry = "/never-import-a-service.mjs";
    if (changed === "pid") f.message.execution.pid++;
    else
      f.message.execution.identity = "11111111-1111-1111-1111-111111111111:11";
    const pending = runRoleBootstrap(f.parent);
    f.parent.emit("message", f.message);
    await expect(pending).rejects.toThrow(/original role invocation/i);
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(fake.imports).not.toHaveBeenCalled();
  },
);
it("preserves an unknown original parent disconnect without starting another owner", async () => {
  const f = fixture();
  const pending = runRoleBootstrap(f.parent);
  f.parent.emit("disconnect");
  await expect(pending).rejects.toThrow(/original parent disconnected/i);
  expect(f.parent.send).not.toHaveBeenCalled();
});

it("keeps initial lifecycle admission passive until the original parent ownership action", async () => {
  const f = fixture();
  Object.assign(f.message.allocation, {
    role: "lifecycle",
    installationRoot: "/owned/install",
    hostInstanceId: "original-host",
    operationId: "initial",
    attempt: "attempt",
    componentDigest: `sha256:${"c".repeat(64)}`,
  });
  const a = f.message.allocation;
  const selected = {
    generation: a.generation,
    manifestDigest: a.manifestDigest,
    componentDigest: a.componentDigest,
  };
  fake.state = {
    operations: { initial: { attempt: "attempt" } },
    active: { runtimes: { lifecycle: selected } },
    handoffs: {
      "original-bootstrap": {
        schema: 1,
        kind: "original-bootstrap",
        stage: "selection-committed",
        operationId: "initial",
        attempt: "attempt",
        ownerHostInstanceId: "original-host",
        selected: { runtimes: { lifecycle: selected } },
      },
    },
  };
  const pending = runRoleBootstrap(f.parent);
  f.parent.emit("message", f.message);
  const role = await pending;
  expect(role.identity().admission).toBe("passive");
  expect(fake.initializingReads).not.toHaveBeenCalled();
  expect(fake.existingReads).toHaveBeenCalledTimes(1);
  fake.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  f.parent.emit("message", {
    type: "cloudx-role-admit",
    allocationDigest: a.allocationDigest,
  });
  await vi.waitFor(() =>
    expect(f.parent.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "cloudx-role-admitted" }),
      expect.any(Function),
    ),
  );
  expect(role.identity().admission).toBe("active");
});

async function custodyFixture() {
  const f = fixture();
  f.message.allocation.installationRoot = "/owned/install";
  f.message.execution.executionId = "original-execution";
  const nonce = "33333333-3333-4333-8333-333333333333";
  const offer = {
    transferId: "transfer",
    stage: "offered",
    allocationDigest: f.message.allocation.allocationDigest,
    nonce,
    fromHostInstanceId: "original-host",
    toHostInstanceId: "helper",
  };
  Object.assign(f.message.allocation, {
    allocationId: "role-allocation", hostInstanceId: "original-host",
    operationId: "update", attempt: "attempt",
  });
  const allocation = {
    ...structuredClone(f.message.allocation), stage: "live",
    execution: structuredClone(f.message.execution),
    receipt: { instanceId: "original-role" },
  };
  const lease = { hostInstanceId: "original-host", components: ["original-component"] };
  Object.assign(offer, {
    allocation: structuredClone(allocation), lease: structuredClone(lease),
  });
  fake.state = {
    active: { operationId: "update" },
    operations: { update: { attempt: "attempt", roleLaunches: { web: allocation } } },
    leases: { "role:role-allocation": lease },
    handoffs: { "original-bootstrap": {
      schema: 1, kind: "original-bootstrap", stage: "selection-committed",
      transferId: "transfer", operationId: "update", attempt: "attempt",
      roleCustody: { "role-allocation": offer },
    } },
  };
  const starting = runRoleBootstrap(f.parent);
  f.parent.emit("message", f.message);
  const runtime = await starting;
  const role = new net.Socket(), received = new net.Socket();
  role.peer = received; received.peer = role;
  return { ...f, runtime, role, received, offer, control: {
    type: "cloudx-role-custody-offer", transferId: "transfer", nonce,
    allocationDigest: f.message.allocation.allocationDigest,
    offer: structuredClone(offer),
  } };
}

async function preselectionCustodyFixture() {
  const f = await custodyFixture();
  const retained = { generation: 2, launchRef: { operationId: "update", role: "web", allocationId: "role-allocation" } };
  fake.state.active.runtimes = { web: retained };
  const transfer = fake.state.handoffs["original-bootstrap"];
  const source = { hostInstanceId: "original-host", pid: 10 };
  const target = { hostInstanceId: "helper", pid: 20 };
  Object.assign(f.offer, {
    source, target, selected: structuredClone(retained),
    mutator: { epoch: 4, identity: source, transferId: "previous-transfer" },
  });
  Object.assign(transfer, {
    stage: "helper-custody", operationId: "next", attempt: "next-attempt",
    previous: structuredClone(fake.state.active),
    selected: { operationId: "next", runtimes: { web: structuredClone(retained) } },
    helper: { stage: "placed", identity: target },
    mutator: { epoch: 5, identity: target, transferId: "transfer" },
  });
  fake.state.operations.next = { stage: "ready", attempt: "next-attempt" };
  f.control.offer = structuredClone(f.offer);
  return f;
}

it("answers the original helper peer before selection without changing the active role or its roots", async () => {
  const f = await preselectionCustodyFixture();
  const before = structuredClone(fake.state);
  f.parent.emit("message", f.control, f.role);
  await vi.waitFor(() => expect(f.parent.send).toHaveBeenCalledTimes(2));
  const recipient = new RoleCustodyChannel(f.received);
  const ack = await recipient.request({
    type: "cloudx-role-custody-ack", transferId: "transfer", nonce: f.offer.nonce,
    challenge: "44444444-4444-4444-8444-444444444444",
  });
  expect(ack.executionId).toBe("original-execution");
  expect(fake.state).toEqual(before);
  expect(fake.initializingReads).not.toHaveBeenCalled();
});

it("receives the exact complete durable offer through original control and reads without initialization", async () => {
  const f = await custodyFixture();
  f.parent.emit("message", f.control, f.role);
  await vi.waitFor(() => expect(f.parent.send).toHaveBeenCalledWith(
    expect.objectContaining({ type: "cloudx-role-custody-offered" }), expect.any(Function),
  ));
  const recipient = new RoleCustodyChannel(f.received);
  const ack = await recipient.request({
    type: "cloudx-role-custody-ack", transferId: "transfer", nonce: f.offer.nonce,
    challenge: "44444444-4444-4444-8444-444444444444",
  });
  expect(ack.executionId).toBe("original-execution");
  expect(ack.identity.component).toBe("web");
  expect(fake.initializingReads).not.toHaveBeenCalled();
  expect(fake.existingReads).toHaveBeenCalledTimes(5);
});

it.each(["nonce", "target", "missing"])(
  "refuses a %s mismatch against the complete offered row before channel construction",
  async (change) => {
    const f = await custodyFixture();
    if (change === "missing") delete f.control.offer;
    else if (change === "target") f.control.offer.toHostInstanceId = "foreign";
    else f.control.offer.nonce = "foreign";
    f.parent.emit("message", f.control, f.role);
    await vi.waitFor(() => expect(fake.existingReads).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(f.parent.send).toHaveBeenCalledTimes(1);
    expect(f.role.listenerCount("data")).toBe(0);
  },
);

it.each(["execution", "receipt", "lease"])(
  "refuses peer ACK when the current full durable %s changes at the same allocation digest",
  async (change) => {
    const f = await custodyFixture();
    f.parent.emit("message", f.control, f.role);
    await vi.waitFor(() => expect(f.parent.send).toHaveBeenCalledTimes(2));
    vi.spyOn(f.role, "write");
    if (change === "lease") fake.state.leases["role:role-allocation"].components.push("foreign");
    else fake.state.operations.update.roleLaunches.web[change].foreign = true;
    f.role.emit("data", `${JSON.stringify({
      type: "cloudx-role-custody-ack", transferId: "transfer", nonce: f.offer.nonce,
      challenge: "44444444-4444-4444-8444-444444444444",
    })}\n`);
    await vi.waitFor(() => expect(fake.existingReads).toHaveBeenCalledTimes(3));
    // The rejection remains on the original channel. No peer receipt is emitted.
    await Promise.resolve();
    expect(f.received.listenerCount("data")).toBe(0);
    expect(f.parent.send).toHaveBeenCalledTimes(2);
    expect(f.role.write).not.toHaveBeenCalled();
  },
);

function commitRoleCustody(f) {
  fake.state.handoffs["original-bootstrap"].roleCustody["role-allocation"].stage = "committed";
  fake.state.operations.update.roleLaunches.web.custody = {
    hostInstanceId: f.offer.toHostInstanceId, transferId: "transfer",
  };
  fake.state.leases["role:role-allocation"].hostInstanceId = f.offer.toHostInstanceId;
}

it("observes the exact committed allocation and lease after its offered peer ACK", async () => {
  const f = await custodyFixture();
  f.parent.emit("message", f.control, f.role);
  await vi.waitFor(() => expect(f.parent.send).toHaveBeenCalledTimes(2));
  const recipient = new RoleCustodyChannel(f.received);
  await recipient.request({
    type: "cloudx-role-custody-ack", transferId: "transfer", nonce: f.offer.nonce,
    challenge: "44444444-4444-4444-8444-444444444444",
  });
  commitRoleCustody(f);
  const observation = await recipient.request({
    type: "cloudx-role-observe", transferId: "transfer", nonce: f.offer.nonce,
    challenge: "55555555-5555-4555-8555-555555555555",
  });
  expect(observation.executionId).toBe("original-execution");
  expect(observation.identity.component).toBe("web");
  expect(fake.initializingReads).not.toHaveBeenCalled();
  expect(fake.existingReads).toHaveBeenCalledTimes(8);
});

it.each(["execution", "receipt", "lease"])(
  "refuses committed observation when the full current %s changes",
  async (change) => {
    const f = await custodyFixture();
    f.parent.emit("message", f.control, f.role);
    await vi.waitFor(() => expect(f.parent.send).toHaveBeenCalledTimes(2));
    commitRoleCustody(f);
    vi.spyOn(f.role, "write");
    if (change === "lease") fake.state.leases["role:role-allocation"].components.push("foreign");
    else fake.state.operations.update.roleLaunches.web[change].foreign = true;
    f.role.emit("data", `${JSON.stringify({
      type: "cloudx-role-observe", transferId: "transfer", nonce: f.offer.nonce,
      challenge: "44444444-4444-4444-8444-444444444444",
    })}\n`);
    await vi.waitFor(() => expect(fake.existingReads).toHaveBeenCalledTimes(3));
    expect(f.role.write).not.toHaveBeenCalled();
  },
);

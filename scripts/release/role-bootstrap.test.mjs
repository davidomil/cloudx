import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  identity: vi.fn(),
  imports: vi.fn(),
  state: null,
}));
vi.mock("./journal.mjs", () => ({
  ReleaseJournal: class {
    async read() {
      return structuredClone(fake.state);
    }
  },
  findOperationByDigest: () => undefined,
}));
vi.mock("./process-identity.mjs", () => ({ processIdentity: fake.identity }));
vi.mock("./role-imports.mjs", () => ({
  installRoleImportBoundary: fake.imports,
}));
import { runRoleBootstrap } from "./role-bootstrap.mjs";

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
  fake.identity.mockResolvedValue("11111111-1111-1111-1111-111111111111:10");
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

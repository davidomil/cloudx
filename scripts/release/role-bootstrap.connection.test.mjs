import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({ identity: vi.fn(), install: vi.fn(), start: vi.fn() }));
vi.mock("./process-identity.mjs", () => ({ processIdentity: boundary.identity }));
vi.mock("./role-imports.mjs", () => ({ installRoleImportBoundary: boundary.install }));
vi.mock("./fixtures/source-role-entry.mjs", () => ({ startReleaseRole: boundary.start }));
import { runPublisherRoleBootstrap as runRoleBootstrap } from "./role-bootstrap.mjs";

const originalIdentity = "11111111-1111-1111-1111-111111111111:10";
beforeEach(() => {
  boundary.identity.mockReset();
  boundary.identity.mockResolvedValue(originalIdentity);
  boundary.install.mockReset();
  boundary.start.mockReset();
  boundary.start.mockImplementation(async (allocation) => ({ identity: () => ({ component: allocation.role, generation: String(allocation.generation), manifestDigest: allocation.manifestDigest.slice(7), pid: 999, bootId: originalIdentity.split(":")[0], processStarted: "10", instanceId: "22222222-2222-2222-2222-222222222222" }) }));
});

function fixture() {
  const parent = new EventEmitter();
  Object.assign(parent, { pid: 999, connected: true, send: vi.fn((_value, done) => done()) });
  const message = { type: "cloudx-role-start", execution: { pid: 999, identity: originalIdentity }, allocation: { schema: 1, role: "web", generation: 2, manifestDigest: `sha256:${"a".repeat(64)}`, allocationDigest: `sha256:${"b".repeat(64)}`, endpoint: "/owned/web.sock", componentDirectories: ["/verified/web"], entry: new URL("./fixtures/source-role-entry.mjs", import.meta.url).pathname } };
  return { parent, message };
}

it("control: a connected original invocation reaches its one approved startup", async () => {
  const context = fixture();
  const pending = runRoleBootstrap(context.parent);
  context.parent.emit("message", context.message);
  await pending;
  expect(boundary.start).toHaveBeenCalledTimes(1);
  expect(context.parent.send).toHaveBeenCalledTimes(1);
});

it("desired: original IPC loss during the identity await refuses before role startup", async () => {
  const context = fixture();
  let identityRead;
  boundary.identity.mockImplementationOnce(() => new Promise((resolve) => { identityRead = resolve; }));
  const pending = runRoleBootstrap(context.parent);
  context.parent.emit("message", context.message);
  await vi.waitFor(() => expect(identityRead).toBeTypeOf("function"));
  context.parent.connected = false;
  context.parent.emit("disconnect");
  identityRead(originalIdentity);
  await expect(pending).rejects.toThrow(/disconnected during role startup/i);
  expect(context.parent.send).not.toHaveBeenCalled();
  expect(boundary.start).not.toHaveBeenCalled();
});

it("never restores original admission after a disconnect during identity verification", async () => {
  const context = fixture();
  let identityRead;
  boundary.identity.mockImplementationOnce(
    () => new Promise((resolve) => { identityRead = resolve; }),
  );
  const pending = runRoleBootstrap(context.parent);
  context.parent.emit("message", context.message);
  await vi.waitFor(() => expect(identityRead).toBeTypeOf("function"));
  context.parent.connected = false;
  context.parent.emit("disconnect");
  context.parent.connected = true;
  identityRead(originalIdentity);
  await expect(pending).rejects.toThrow(/disconnected during role startup/i);
  expect(boundary.install).not.toHaveBeenCalled();
  expect(boundary.start).not.toHaveBeenCalled();
  expect(context.parent.send).not.toHaveBeenCalled();
});

it("refuses original startup when the channel is lost during the entry import await", async () => {
  const context = fixture();
  boundary.install.mockImplementationOnce(() => queueMicrotask(() => {
    context.parent.connected = false;
    context.parent.emit("disconnect");
    context.parent.connected = true;
  }));
  const pending = runRoleBootstrap(context.parent);
  context.parent.emit("message", context.message);
  await expect(pending).rejects.toThrow(/disconnected during role startup/i);
  expect(boundary.install).toHaveBeenCalledTimes(1);
  expect(boundary.start).not.toHaveBeenCalled();
  expect(context.parent.send).not.toHaveBeenCalled();
});

it("retains unknown startup after original channel loss during its completion await", async () => {
  const context = fixture();
  const start = boundary.start.getMockImplementation();
  let completeStartup;
  boundary.start.mockImplementationOnce(async (allocation) => {
    await new Promise((resolve) => { completeStartup = resolve; });
    return start(allocation);
  });
  const pending = runRoleBootstrap(context.parent);
  context.parent.emit("message", context.message);
  await vi.waitFor(() => expect(completeStartup).toBeTypeOf("function"));
  context.parent.connected = false;
  context.parent.emit("disconnect");
  context.parent.connected = true;
  completeStartup();
  await expect(pending).rejects.toThrow(/disconnected during role startup/i);
  expect(boundary.start).toHaveBeenCalledTimes(1);
  expect(context.parent.send).not.toHaveBeenCalled();
});

it("does not confirm startup after original channel loss during the ready send await", async () => {
  const context = fixture();
  let readySent;
  context.parent.send.mockImplementationOnce((_value, done) => { readySent = done; });
  const pending = runRoleBootstrap(context.parent);
  context.parent.emit("message", context.message);
  await vi.waitFor(() => expect(readySent).toBeTypeOf("function"));
  context.parent.connected = false;
  context.parent.emit("disconnect");
  context.parent.connected = true;
  readySent();
  await expect(pending).rejects.toThrow(/disconnected during role startup/i);
  expect(boundary.start).toHaveBeenCalledTimes(1);
  expect(context.parent.send).toHaveBeenCalledTimes(1);
});

it("removes its admission listeners after an original disconnect before the message", async () => {
  const context = fixture();
  const pending = runRoleBootstrap(context.parent);
  context.parent.connected = false;
  context.parent.emit("disconnect");
  await expect(pending).rejects.toThrow(/disconnected before role admission/i);
  expect(context.parent.listenerCount("message")).toBe(0);
  expect(context.parent.listenerCount("disconnect")).toBe(0);
  expect(boundary.identity).not.toHaveBeenCalled();
  expect(boundary.start).not.toHaveBeenCalled();
});

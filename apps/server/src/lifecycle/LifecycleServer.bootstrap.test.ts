import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({ build: vi.fn(), read: vi.fn(), identity: { generation: "2", manifestDigest: "a".repeat(64), admission: "passive" } }));
vi.mock("../server.js", () => ({ buildServer: fake.build }));
vi.mock("node:fs/promises", () => ({ default: {
  lstat: vi.fn(async (file: string) => {
    if (file.endsWith(".sock")) throw Object.assign(new Error("unoccupied"), { code: "ENOENT" });
    return { isDirectory: () => true, uid: process.getuid!(), mode: 0o700 };
  }), realpath: vi.fn(async (file: string) => file), chmod: vi.fn(async () => {}),
} }));
vi.mock("./LifecycleRuntime.js", () => ({
  LifecycleRuntime: class { identity() { return fake.identity; } },
  assertRuntimeSelection: () => {}, sameRuntime: (left: unknown, right: unknown) =>
    (left as { generation: string }).generation === (right as { generation: string }).generation,
}));
import { startLifecycleServer } from "./LifecycleServer.js";
function fixture() {
  const app = { listen: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  const ownership = vi.fn(async () => {});
  fake.build.mockResolvedValue(app);
  const options = { generation: "2", manifestDigest: "a".repeat(64), socketPath: "/owned/lifecycle.sock",
    assertOwnership: ownership, settle: async () => {}, readSelection: async () => ({ lifecycle: fake.identity, web: fake.identity }) };
  return { app, ownership, options };
}
beforeEach(() => vi.clearAllMocks());
it("keeps the domain server passive until a separate original admission action", async () => {
  const f = fixture();
  const owner = await startLifecycleServer({} as never, f.options);
  expect(owner.runtime.identity().admission).toBe("passive");
  expect(f.ownership).toHaveBeenCalledTimes(4);
  expect(f.app.listen).toHaveBeenCalledWith({ path: "/owned/lifecycle.sock" });
});
it("refuses a revoked ownership commit before domain construction", async () => {
  const f = fixture();
  f.ownership.mockRejectedValueOnce(new Error("ownership revoked"));
  await expect(startLifecycleServer({} as never, f.options)).rejects.toThrow(/ownership revoked/);
  expect(fake.build).not.toHaveBeenCalled();
});
it("keeps ownership and cleanup failures when the commit changes after construction", async () => {
  const f = fixture();
  f.ownership.mockImplementation(async () => { if (f.ownership.mock.calls.length === 4) throw new Error("ownership revoked"); });
  f.app.close.mockRejectedValue(new Error("cleanup failed"));
  await expect(startLifecycleServer({} as never, f.options)).rejects.toMatchObject({
    errors: [expect.objectContaining({ message: "ownership revoked" }), expect.objectContaining({ message: "cleanup failed" })],
  });
  expect(f.app.listen).not.toHaveBeenCalled();
});

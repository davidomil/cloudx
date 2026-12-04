import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  create: vi.fn(),
  fresh: vi.fn(),
  listen: vi.fn(),
}));
vi.mock("./host.mjs", () => ({
  createReleaseHost: fake.create,
  createFreshReleaseHost: fake.fresh,
}));
import { startReleaseHost, startFreshReleaseHost } from "./host-entry.mjs";
const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true });
});
beforeEach(() => {
  fake.create.mockReset();
  fake.fresh.mockReset();
  fake.listen.mockReset();
  fake.listen.mockResolvedValue({ originalHost: true });
  fake.create.mockReturnValue({ listen: fake.listen });
  fake.fresh.mockResolvedValue({ listen: fake.listen });
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "source-release-host-"));
  roots.push(root);
  const file = path.join(root, "host.json");
  const config = {
    root: "/owned/installation",
    socketPath: "/owned/host.sock",
    approvalDirectory: "/owned/approved",
    trustedKeys: { fixture: "source-only" },
    executionProfile: {},
    roleConfigurations: {},
    ingress: {
      host: "127.0.0.1",
      port: 3001,
      trustedOrigins: ["http://localhost:3001"],
    },
  };
  await fs.writeFile(file, JSON.stringify(config), { mode: 0o600 });
  return { file, config };
}
it("loads the closed private host configuration without discovering or adopting a process", async () => {
  const f = await fixture();
  expect(await startReleaseHost(f.file)).toEqual({ originalHost: true });
  expect(fake.create).toHaveBeenCalledWith(f.config);
  expect(fake.listen).toHaveBeenCalledOnce();
});
it("rejects invalid JSON without exposing a private configuration excerpt", async () => {
  const f = await fixture();
  await fs.writeFile(f.file, '{"private-value":"do-not-print", broken');
  await expect(startReleaseHost(f.file)).rejects.toThrow(
    /^Host configuration must be valid JSON\.$/,
  );
  expect(fake.create).not.toHaveBeenCalled();
});
it("requires owner-only mode before reading host configuration", async () => {
  const f = await fixture();
  await fs.chmod(f.file, 0o644);
  await expect(startReleaseHost(f.file)).rejects.toThrow(
    /private owned regular file/i,
  );
  expect(fake.create).not.toHaveBeenCalled();
});
it("refuses a null ingress configuration before composing any original owner", async () => {
  const f = await fixture();
  await fs.writeFile(f.file, JSON.stringify({ ...f.config, ingress: null }));
  await expect(startReleaseHost(f.file)).rejects.toThrow(
    /explicit ingress configuration/i,
  );
  expect(fake.create).not.toHaveBeenCalled();
});

it("routes explicit fresh startup through the original exclusive installer instead of an empty-state flag", async () => {
  const f = await fixture();
  expect(
    await startFreshReleaseHost(f.file, { domains: ["session", "broker"] }),
  ).toEqual({ originalHost: true });
  expect(fake.fresh).toHaveBeenCalledWith(f.config, {
    domains: ["session", "broker"],
  });
  expect(fake.create).not.toHaveBeenCalled();
});
it("preserves an exclusive installer refusal without trying ordinary startup", async () => {
  const f = await fixture();
  fake.fresh.mockRejectedValueOnce(
    new Error("Original installation already exists"),
  );
  await expect(
    startFreshReleaseHost(f.file, { domains: ["session", "broker"] }),
  ).rejects.toThrow(/already exists/);
  expect(fake.create).not.toHaveBeenCalled();
  expect(fake.listen).not.toHaveBeenCalled();
});

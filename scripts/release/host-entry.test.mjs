import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  create: vi.fn(),
  fresh: vi.fn(),
  listen: vi.fn(),
  receive: vi.fn(),
}));
vi.mock("./host.mjs", () => ({
  createReleaseHost: fake.create,
  createFreshReleaseHost: fake.fresh,
}));
vi.mock("./bootstrap-entry.mjs", () => ({ runBootstrapHelper: fake.receive }));
import { startReleaseHost, startFreshReleaseHost } from "./host-entry.mjs";
import * as hostEntry from "./host-entry.mjs";
const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true });
});
beforeEach(() => {
  fake.create.mockReset();
  fake.fresh.mockReset();
  fake.listen.mockReset();
  fake.receive.mockReset();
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
it("forwards the in-process original allocation without serializing it into configuration", async () => {
  const startup = await fixture();
  const allocation = Object.freeze({ custody: Object.freeze({}) });
  expect(await startReleaseHost(startup.file, allocation)).toEqual({
    originalHost: true,
  });
  expect(fake.create).toHaveBeenCalledWith({
    ...startup.config,
    originalAllocation: allocation,
    bootstrapConfigurationFile: startup.file,
  });
  expect(fake.create.mock.calls[0][0].originalAllocation).toBe(allocation);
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
  expect(fake.fresh).toHaveBeenCalledWith({ ...f.config, bootstrapConfigurationFile: f.file }, {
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

it("starts the explicit fresh command through the exclusive installer", async () => {
  const startup = await fixture();
  expect(
    await hostEntry.startReleaseHostCommand([
      "fresh",
      startup.file,
      "session",
      "broker",
    ]),
  ).toEqual({ originalHost: true });
  expect(fake.fresh).toHaveBeenCalledExactlyOnceWith({ ...startup.config, bootstrapConfigurationFile: startup.file }, {
    domains: ["session", "broker"],
  });
  expect(fake.create).not.toHaveBeenCalled();
  expect(fake.listen).toHaveBeenCalledOnce();
});

it.each([
  { args: [] },
  { args: ["configuration.json"] },
  { args: ["fresh", "configuration.json"] },
  { args: ["serve", "configuration.json", "session"] },
])(
  "refuses incomplete or unsupported startup command $args before composition",
  async ({ args }) => {
    await expect(hostEntry.startReleaseHostCommand(args)).rejects.toThrow(
      /^Usage:/,
    );
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.fresh).not.toHaveBeenCalled();
  },
);

it("refuses a serialized allocation even when an in-process allocation is supplied", async () => {
  const startup = await fixture();
  const allocation = { custody: {} };
  await fs.writeFile(
    startup.file,
    JSON.stringify({ ...startup.config, originalAllocation: allocation }),
  );
  await expect(startReleaseHost(startup.file, allocation)).rejects.toThrow(
    /closed installation configuration/,
  );
  expect(fake.create).not.toHaveBeenCalled();
});

it("keeps a fresh-command failure instead of trying to adopt an existing installation", async () => {
  const startup = await fixture();
  const refusal = new Error("Original installation already exists");
  fake.fresh.mockRejectedValueOnce(refusal);
  await expect(
    hostEntry.startReleaseHostCommand(["fresh", startup.file, "session"]),
  ).rejects.toBe(refusal);
  expect(fake.create).not.toHaveBeenCalled();
  expect(fake.listen).not.toHaveBeenCalled();
});

it("starts a received host with the original IPC custody rather than allocating a new installation", async () => {
  const startup = await fixture();
  const original = Object.freeze({ custody: Object.freeze({}), journal: Object.freeze({}), reference: Object.freeze({}) });
  fake.receive.mockResolvedValue(original);
  expect(await hostEntry.startReleaseHostCommand(["received", startup.file])).toEqual({ originalHost: true });
  expect(fake.receive).toHaveBeenCalledExactlyOnceWith();
  expect(fake.create).toHaveBeenCalledExactlyOnceWith({ ...startup.config, originalAllocation: original, bootstrapConfigurationFile: startup.file });
  expect(fake.create.mock.calls[0][0].originalAllocation).toBe(original);
  expect(fake.fresh).not.toHaveBeenCalled();
});

it("validates received-host configuration before acknowledging any original lock", async () => {
  const startup = await fixture();
  await fs.chmod(startup.file, 0o644);
  await expect(hostEntry.startReleaseHostCommand(["received", startup.file])).rejects.toThrow(/private owned regular file/);
  expect(fake.receive).not.toHaveBeenCalled();
  expect(fake.create).not.toHaveBeenCalled();
});

it("retains an original received-host failure without acquiring a fresh lock", async () => {
  const startup = await fixture();
  const failure = new Error("Original parent delegation is unknown");
  fake.receive.mockRejectedValue(failure);
  await expect(hostEntry.startReleaseHostCommand(["received", startup.file])).rejects.toBe(failure);
  expect(fake.create).not.toHaveBeenCalled();
  expect(fake.fresh).not.toHaveBeenCalled();
});

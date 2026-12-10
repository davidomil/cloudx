import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ fresh: vi.fn(), create: vi.fn(), listen: vi.fn(), install: vi.fn() }));
vi.mock("./host.mjs", () => ({ createFreshReleaseHost: fake.fresh, createReleaseHost: fake.create }));
import * as entry from "./host-entry.mjs";

const roots = [];
beforeEach(() => {
  vi.clearAllMocks();
  fake.install.mockResolvedValue({ generation: 1, operationId: "first" });
  fake.listen.mockResolvedValue({ install: fake.install });
  fake.fresh.mockResolvedValue({ listen: fake.listen });
});
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cx-install-entry-"));
  roots.push(directory);
  const configurationFile = path.join(directory, "host.json");
  const configuration = {
    root: path.join(directory, "installation"), socketPath: path.join(directory, "host.sock"),
    approvalDirectory: path.join(directory, "approved"), trustedKeys: { unitDouble: "factory is mocked" },
    executionProfile: {}, roleConfigurations: {}, ingress: { host: "127.0.0.1", port: 0, trustedOrigins: [] },
  };
  await fs.writeFile(configurationFile, JSON.stringify(configuration), { mode: 0o600 });
  const request = { domains: ["session", "broker"], operationId: "first", selection: { digest: `sha256:${"a".repeat(64)}` } };
  return { configurationFile, configuration, request };
}

it("routes the explicit first-install prerequisite through fresh allocation, listening and finite host installation", async () => {
  const context = await fixture();
  expect(await entry.installRelease(context.configurationFile, context.request)).toEqual({ generation: 1, operationId: "first" });
  expect(fake.fresh).toHaveBeenCalledExactlyOnceWith({ ...context.configuration, bootstrapConfigurationFile: context.configurationFile }, { domains: context.request.domains });
  expect(fake.listen).toHaveBeenCalledOnce();
  expect(fake.install).toHaveBeenCalledExactlyOnceWith({ operationId: "first", selection: context.request.selection });
  expect(fake.create).not.toHaveBeenCalled();
});

it("captures domain and request inputs before configuration I/O", async () => {
  const context = await fixture();
  const original = structuredClone(context.request);
  const running = entry.installRelease(context.configurationFile, context.request);
  context.request.domains.push("substituted");
  context.request.operationId = "substituted";
  context.request.selection.digest = "substituted";
  await running;
  expect(fake.fresh.mock.calls[0][1]).toEqual({ domains: original.domains });
  expect(fake.install).toHaveBeenCalledExactlyOnceWith({ operationId: original.operationId, selection: original.selection });
});

it("refuses nonprivate configuration before allocating an installation", async () => {
  const context = await fixture();
  await fs.chmod(context.configurationFile, 0o644);
  await expect(entry.installRelease(context.configurationFile, context.request)).rejects.toThrow(/private owned regular file/i);
  expect(fake.fresh).not.toHaveBeenCalled();
});

it.each(["allocation", "listen", "install"])("preserves %s refusal without another startup path", async phase => {
  const context = await fixture();
  const reason = new Error(`${phase} original outcome is unknown`);
  const operation = { allocation: fake.fresh, listen: fake.listen, install: fake.install }[phase];
  operation.mockRejectedValueOnce(reason);
  await expect(entry.installRelease(context.configurationFile, context.request)).rejects.toBe(reason);
  expect(fake.fresh).toHaveBeenCalledOnce();
  expect(fake.create).not.toHaveBeenCalled();
});

it.each([undefined, {}, { domains: ["session"], operationId: "first", selection: {}, originalAllocation: {} }])(
  "refuses missing or caller-supplied first-install authority %j", async request => {
    const context = await fixture();
    await expect(entry.installRelease(context.configurationFile, request)).rejects.toThrow(/first installation/i);
    expect(fake.fresh).not.toHaveBeenCalled();
  },
);

it.each([
  { operationId: "" }, { operationId: "bad/id" }, { operationId: "__proto__" },
  { operationId: "constructor" }, { operationId: "prototype" }, { operationId: 1 },
  { operationId: "a".repeat(129) }, { selection: undefined }, { selection: null },
  { selection: {} }, { selection: [] }, { selection: { channel: "Main" } },
  { selection: { channel: "a".repeat(33) } }, { selection: { channel: 1 } },
  { selection: { digest: "sha256:missing" } }, { selection: { digest: 1 } },
  { selection: { digest: `sha256:${"a".repeat(64)}`, channel: "main" } },
  { domains: undefined }, { domains: null }, { domains: [] }, { domains: "session" },
  { domains: ["session", "session"] }, { domains: ["../session"] }, { domains: ["Session"] },
  { domains: [null] }, { domains: ["a".repeat(65)] },
  { domains: Array.from({ length: 65 }, (_, index) => `domain-${index}`) },
])("refuses malformed first-install semantics before configuration I/O or allocation: %j", async changed => {
  const context = await fixture();
  await expect(entry.installRelease("/missing/private-configuration", { ...context.request, ...changed }))
    .rejects.toThrow(/first installation/i);
  expect(fake.fresh).not.toHaveBeenCalled();
  expect(fake.listen).not.toHaveBeenCalled();
  expect(fake.install).not.toHaveBeenCalled();
});

it("accepts an explicit approved channel and maximum valid domain and operation identities", async () => {
  const context = await fixture();
  const request = { operationId: "a".repeat(128), domains: ["a".repeat(64)], selection: { channel: "main" } };
  await entry.installRelease(context.configurationFile, request);
  expect(fake.fresh.mock.calls[0][1]).toEqual({ domains: request.domains });
  expect(fake.install).toHaveBeenCalledExactlyOnceWith({ operationId: request.operationId, selection: request.selection });
});

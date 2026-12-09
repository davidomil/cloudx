import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_ACCOUNT_HOOKS } from "@cloudx/shared";
import { ArtifactStore } from "../../../../scripts/release/artifact-store.mjs";
import { createReleaseHost, type ReleaseHost } from "../../../../scripts/release/host.mjs";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { InstallationOwner } from "../../../../scripts/release/release-owner.mjs";
import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { loadConfig } from "../config.js";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { buildServices, type AppServices } from "../server.js";

const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-account-composition-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("CODEX_HOME", path.join(root, "codex"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude"));
  const config = loadConfig({
    CLOUDX_DATA_DIR: path.join(root, "data"),
    CLOUDX_ALLOWED_ROOTS: root,
    CLOUDX_APP_SERVER_ENABLED: "false",
    CLOUDX_AUTOMATION_START_DISABLED: "true",
    CLOUDX_LOG_LEVEL: "silent",
  });
  const options: Parameters<typeof createReleaseHost>[0] = {
    root: path.join(root, "installation"),
    socketPath: path.join(root, "host.sock"),
    approvalDirectory: path.join(root, "approvals"),
    trustedKeys: {
      test: String(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" })),
    },
    executionProfile: {
      id: "inert-account-composition",
      rootfsComponentId: "rootfs",
      rootfsDigest: `sha256:${"a".repeat(64)}`,
      pythonPath: "/usr/bin/python3",
      runnerPath: "/runner.py",
      memoryBytes: 64 * 1024 ** 2,
      maxProcesses: 8,
      cpuQuotaPercent: 25,
      cpuTimeMs: 1000,
      wallTimeMs: 100,
      stopTimeoutMs: 10,
      fixtureBytes: 8192,
      fixtureInodes: 16,
      maxOutputBytes: 4096,
      ioReadBytes: 1024,
      ioWriteBytes: 1024,
      ioBytesPerSecond: 1024,
      ioOperationsPerSecond: 10,
      ioDevices: [{ path: "/dev/fixture", id: "8:0" }],
      pollIntervalMs: 10,
    },
  };
  const track = (services: AppServices) => {
    cleanup.push(async () => {
      await services.pluginContributionsReady;
      await services.disposeRulesSkillsUpdates?.();
      await services.voice.dispose();
      await services.sessions.dispose();
      await services.disposeCodexLaunchCaches?.();
      await services.disposeAgentUsage?.();
      await services.codexStateSources?.dispose();
    });
    return services;
  };
  const owner = () => new InstallationOwner({
    journal: new ReleaseJournal(options.root),
    store: new ArtifactStore({ root: path.join(options.root, "artifacts") }),
  });
  return { root, config, options, track, owner };
}

it("binds the actual service account store to its original host before publishing account hooks", async () => {
  const setup = await fixture();
  let host!: ReleaseHost;
  let accountStore!: AgentAccountStore;
  const compose = vi.fn((accounts: AgentAccountStore) => {
    accountStore = accounts;
    host = createReleaseHost({ ...setup.options, accountStore: accounts });
    return host.owner;
  });
  const services = setup.track(buildServices(setup.config, undefined, undefined, compose));
  expect(compose).toHaveBeenCalledOnce();
  expect(services.agentAccounts).toBe(accountStore);
  expect(host.owner).toBeInstanceOf(InstallationOwner);
  expect(() => accountStore.assertInstallationOwner(host.owner)).not.toThrow();
  expect(() => accountStore.bindInstallationOwner(setup.owner())).toThrow(/already bound/);
  const result = await services.hooks!.call(AGENT_ACCOUNT_HOOKS.create, {
    providerId: "codex", label: "Original account", kind: "subscription",
  }, { caller: { kind: "ui" } });
  const accountId = (result.account as { id: string }).id;
  expect((await accountStore.get(accountId)).label).toBe("Original account");
  await expect(services.hooks!.call(AGENT_ACCOUNT_HOOKS.delete, { accountId }, { caller: { kind: "ui" } }))
    .resolves.toEqual({ deleted: true });
  expect((await new ReleaseJournal(setup.options.root).read()).handoffs[`account-authority:${accountId}`])
    .toMatchObject({ credentialWriter: "unresolved-deletion" });
  await expect(accountStore.get(accountId)).rejects.toMatchObject({ statusCode: 404 });
  const checkpoint = await accountStore.closeAccountPersistence();
  expect(accountStore.readAccountDocumentCheckpoint(checkpoint).accounts).toEqual([]);
  accountStore.assertInstallationOwner(host.owner);
  expect((await new ReleaseJournal(setup.options.root).read()).handoffs[`account-authority:${accountId}`])
    .toMatchObject({ credentialWriter: "unresolved-deletion" });
});

it.each(["unbound", "another account store", "reconstructed owner", "serialized owner"] as const)(
  "refuses %s composition before service initialization or account effects",
  async kind => {
    const setup = await fixture();
    const compose = (accounts: AgentAccountStore) => {
      if (kind === "unbound") return setup.owner();
      if (kind === "another account store") {
        const other = new AgentAccountStore(setup.config.dataDir);
        return createReleaseHost({ ...setup.options, accountStore: other }).owner;
      }
      createReleaseHost({ ...setup.options, accountStore: accounts });
      return kind === "reconstructed owner" ? setup.owner() : JSON.parse('{"owner":"serialized"}');
    };
    expect(() => setup.track(buildServices(setup.config, undefined, undefined, compose)))
      .toThrow(/original.*account.*installation|original.*installation.*account/i);
    await expect(fs.stat(setup.config.dataDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(setup.options.root)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("propagates the original composition failure without constructing account consumers", async () => {
  const setup = await fixture();
  const failure = new Error("Original host composition refused");
  expect(() => setup.track(buildServices(setup.config, undefined, undefined, () => { throw failure; })))
    .toThrow(failure);
  await expect(fs.stat(setup.config.dataDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("checks lifecycle admission before constructing the account owner", async () => {
  const setup = await fixture();
  const lifecycle = { generation: "original-lifecycle", manifestDigest: "a".repeat(64) };
  const runtime = new LifecycleRuntime({
    ...lifecycle,
    readSelection: () => ({ lifecycle, web: { generation: "web", manifestDigest: "b".repeat(64) } }),
    settle: async () => {},
  });
  runtime.domain("sessions").close();
  const compose = vi.fn(setup.owner);
  expect(() => setup.track(buildServices(setup.config, undefined, runtime, compose))).toThrow(/admission is closed/);
  expect(compose).not.toHaveBeenCalled();
  await expect(fs.stat(setup.config.dataDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not treat owner composition as a credential or native-policy grant", async () => {
  const setup = await fixture();
  const services = setup.track(buildServices(setup.config, undefined, undefined, accounts =>
    createReleaseHost({ ...setup.options, accountStore: accounts }).owner));
  const accounts = services.agentAccounts!;
  const account = await accounts.create({ providerId: "claude", label: "No context grant", kind: "subscription" });
  const view = await accounts.conversationContextView(account.id);
  expect(view.blockedReason).toBe("B1 conversation context requires original credential/principal and native-policy authority producers.");
  const file = path.join(setup.config.dataDir, "agent-accounts.json");
  const before = await fs.readFile(file, "utf8");
  await expect(accounts.setConversationContextPermission({
    accountId: account.id, purpose: "conversation-context", decision: "allow", expectedView: view.viewRevision,
  })).rejects.toThrow(/original Codex account authority|credential|principal|policy|authority/i);
  expect(await fs.readFile(file, "utf8")).toBe(before);
});

it("does not grant legacy credential mutation when no original host is composed", async () => {
  const setup = await fixture();
  const services = setup.track(buildServices(setup.config));
  const accounts = services.agentAccounts!;
  const account = await accounts.create({ providerId: "codex", label: "Unbound", kind: "subscription" });
  await expect(accounts.delete(account.id)).rejects.toThrow(/original installation owner is required/);
  expect((await accounts.get(account.id)).id).toBe(account.id);
  await expect(fs.stat(accounts.home(account))).resolves.toBeDefined();
  await expect(fs.stat(setup.options.root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps original credential-writer holds after store and host reconstruction", async () => {
  const setup = await fixture();
  const services = setup.track(buildServices(setup.config, undefined, undefined, accounts =>
    createReleaseHost({ ...setup.options, accountStore: accounts }).owner));
  const accounts = services.agentAccounts!;
  const account = await accounts.create({ providerId: "codex", label: "Retained", kind: "subscription" });
  const failure = new Error("Original owned-home removal failed");
  const remove = fs.rm;
  vi.spyOn(fs, "rm").mockImplementation((target, options) =>
    String(target) === accounts.home(account) ? Promise.reject(failure) : remove(target, options));
  await expect(accounts.delete(account.id)).rejects.toBe(failure);
  const before = await new ReleaseJournal(setup.options.root).read();
  expect(before.handoffs[`account-authority:${account.id}`]).toMatchObject({ credentialWriter: "unresolved-deletion" });
  const reopened = new AgentAccountStore(setup.config.dataDir);
  const host = createReleaseHost({ ...setup.options, accountStore: reopened });
  reopened.assertInstallationOwner(host.owner);
  await expect(reopened.delete(account.id)).rejects.toThrow(/credential writer remains unresolved/);
  expect((await new ReleaseJournal(setup.options.root).read()).handoffs).toEqual(before.handoffs);
  expect((await reopened.get(account.id)).id).toBe(account.id);
  await expect(fs.stat(accounts.home(account))).resolves.toBeDefined();
  await expect(accounts.delete(account.id)).rejects.toBe(failure);
});

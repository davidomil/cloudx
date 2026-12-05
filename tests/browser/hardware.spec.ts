import {
  expect,
  test,
  type Page,
  type TestInfo,
  type WebSocketRoute,
} from "@playwright/test";
import react from "@vitejs/plugin-react";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import type { HardwareAgentReadiness } from "@cloudx/shared";
import { AgentHardwareContext } from "../../apps/server/src/hardware/AgentHardwareContext.js";
import { registerHardwareRoutes } from "../../apps/server/src/hardware/HardwareRoutes.js";
import type { HardwareService } from "../../apps/server/src/hardware/HardwareService.js";
import { HardwareSshPasswords } from "../../apps/server/src/hardware/HardwareSshPasswords.js";
import { ConfigSecretStore } from "../../apps/server/src/configSecretStore.js";
import {
  HardwareBrowserService,
  operator,
  worker,
} from "./fixtures/hardwareService.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
let api: FastifyInstance;
let web: ViteDevServer;
let lab: HardwareBrowserService;
let root: string;
let browserUrl: string;
let caseNumber = 0;
let agentReadiness: HardwareAgentReadiness[] = [];
let sshPasswords: HardwareSshPasswords;
test.use({
  launchOptions: {
    args: [
      "--host-resolver-rules=MAP hardware.test 127.0.0.1",
      "--no-proxy-server",
    ],
  },
});

test.beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-hardware-browser-"));
  api = Fastify();
  sshPasswords = new HardwareSshPasswords(root);
  const hardware = {
    snapshot: (...args: Parameters<HardwareService["snapshot"]>) =>
      lab.service.snapshot(...args),
    execute: (...args: Parameters<HardwareService["execute"]>) =>
      lab.service.execute(...args),
  } as HardwareService;
  const contexts = new AgentHardwareContext({
    dataDir: root,
    endpoint: () => "http://127.0.0.1/api/hardware/agent",
    binding: () => (worker.kind === "agent" ? worker : undefined),
  });
  await registerHardwareRoutes(api, hardware, contexts, {
    agentReadiness: async () => agentReadiness,
    sshPasswords,
  });
  await api.listen({ host: "127.0.0.1", port: 0 });
  const address = api.server.address();
  if (!address || typeof address === "string")
    throw new Error("Hardware API fixture has no port.");
  web = await createServer({
    configFile: false,
    root: repoRoot,
    plugins: [react()],
    resolve: {
      alias: {
        "@cloudx/shared": path.join(repoRoot, "packages/shared/src/index.ts"),
      },
    },
    optimizeDeps: { entries: ["tests/browser/fixtures/hardware.html"] },
    server: {
      host: "127.0.0.1",
      allowedHosts: ["hardware.test"],
      port: 0,
      strictPort: false,
      proxy: { "/api": `http://127.0.0.1:${address.port}` },
      watch: { ignored: ["**/debug_tooling/**"] },
    },
  });
  await web.listen();
  const webAddress = web.httpServer!.address();
  if (!webAddress || typeof webAddress === "string")
    throw new Error("Hardware web fixture has no port.");
  browserUrl = `http://hardware.test:${webAddress.port}/tests/browser/fixtures/hardware.html`;
});
test.afterAll(async () => {
  await web?.close();
  await api?.close();
  if (root) await fs.rm(root, { recursive: true, force: true });
});
test.beforeEach(async ({ page }) => {
  agentReadiness = [];
  lab = new HardwareBrowserService(
    path.join(root, `case-${++caseNumber}`),
    sshPasswords,
  );
  await lab.init();
  await page.goto(browserUrl);
  await expect(
    page.getByRole("button", { name: "Select Atlas SSH", exact: true }),
  ).toBeVisible();
});
test.afterEach(async () => {
  await lab?.service.dispose();
});

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const label = (page: Page, name: string) =>
  page.getByLabel(name, { exact: true });

async function newSsh(
  page: Page,
  name: string,
  { automaticChecks = false } = {},
) {
  await button(page, "Add hardware").click();
  await label(page, "Hardware name").fill(name);
  await label(page, "Physical resource group").selectOption(
    lab.ssh.physicalResourceId,
  );
  await label(page, "SSH host").fill("password.example");
  await label(page, "SSH username").fill("tester");
  if (!automaticChecks)
    await label(page, "Enable automatic SSH login checks").uncheck();
}

async function waitForSshLoginCheck(hardwareId: string, revision: number) {
  await expect
    .poll(async () => {
      const summary = (await lab.service.snapshot(operator)).items.find(
        (value) => value.item.id === hardwareId,
      );
      return {
        revision: summary?.item.revision,
        checkedRevision: summary?.connectionCheck?.itemRevision,
        online: summary?.connectionCheck?.online,
        held: Boolean(summary?.checkHold || summary?.reservation),
      };
    })
    .toEqual({
      revision,
      checkedRevision: revision,
      online: true,
      held: false,
    });
}

test("SSH legacy password metadata: annotate and disable an offline machine without key setup", async ({
  page,
}, info) => {
  const credentialRefId = "ssh-password-22222222-2222-4333-8444-555555555555";
  await new ConfigSecretStore(root).update({
    global: {},
    plugins: { hardware: { [credentialRefId]: "offline fixture password" } },
  });
  const seeded = await lab.mutate("hardware.items.update", {
    hardwareId: lab.ssh.id,
    expectedItemRevision: lab.ssh.revision,
    patch: {
      config: {
        ...lab.ssh.config,
        host: "offline.example",
        auth: { kind: "password", credentialRefId },
      },
    },
  });
  expect(seeded.receipt.state).toBe("succeeded");
  const original = (await lab.service.snapshot(operator)).items.find(
    (entry) => entry.item.id === lab.ssh.id,
  )!;
  expect(original.availability).toBe("ineligible");
  await refresh(page);
  const actions: { action: string; input: Record<string, unknown> }[] = [];
  let passwordWrites = 0;
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().includes("/api/hardware/ssh-passwords/")
    )
      passwordWrites++;
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/hardware/actions")
    )
      actions.push(request.postDataJSON());
  });
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await label(page, "Hardware description").fill(
    "Offline; waiting for a repair",
  );
  await label(page, "Notes for agents").fill("Keep this machine powered off.");
  await label(page, "Enabled for new reservations").uncheck();
  await expect(button(page, "Save hardware")).toBeEnabled();
  await label(page, "SSH host").fill("changed.example");
  await expect(button(page, "Save hardware")).toBeDisabled();
  await label(page, "SSH host").fill("offline.example");
  await label(page, "SSH password").fill("replacement fixture password");
  await expect(button(page, "Save hardware")).toBeDisabled();
  await label(page, "SSH password").clear();
  await expect(button(page, "Save hardware")).toBeEnabled();
  await screenshot(page, info, "24-legacy-password-metadata", "SSH host");
  await button(page, "Save hardware").click();
  await expect(label(page, "Hardware description")).toHaveCount(0);
  const saved = (await lab.service.snapshot(operator)).items.find(
    (entry) => entry.item.id === lab.ssh.id,
  )!.item;
  expect(saved).toEqual({
    ...original.item,
    revision: original.item.revision + 1,
    notesRevision: original.item.notesRevision + 1,
    description: "Offline; waiting for a repair",
    notes: "Keep this machine powered off.",
    enabled: false,
  });
  const updates = actions.filter(
    (entry) => entry.action === "hardware.items.update",
  );
  expect(updates).toHaveLength(1);
  expect(updates[0]!.input.patch).toEqual({
    name: original.item.name,
    description: saved.description,
    notes: saved.notes,
    tagIds: original.item.tagIds,
    enabled: false,
  });
  expect(lab.connectionChecks).toHaveLength(0);
  expect(lab.keySetups).toHaveLength(0);
  expect(passwordWrites).toBe(0);
  expect(await sshPasswords.resolve(credentialRefId)).toBe(
    "offline fixture password",
  );
});

test("SSH connection checks: test an edited IP and replacement password without saving the machine", async ({
  page,
}, info) => {
  const originalRef = "ssh-password-11111111-2222-4333-8444-555555555555";
  await new ConfigSecretStore(root).update({
    global: {},
    plugins: { hardware: { [originalRef]: "original fixture password" } },
  });
  await lab.mutate("hardware.items.update", {
    hardwareId: lab.ssh.id,
    expectedItemRevision: lab.ssh.revision,
    patch: {
      config: {
        ...lab.ssh.config,
        auth: { kind: "password", credentialRefId: originalRef },
      },
    },
  });
  await refresh(page);
  const actions: { action: string; input: Record<string, unknown> }[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/hardware/actions")
    )
      actions.push(request.postDataJSON());
  });
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await expect(label(page, "SSH password")).toHaveValue("");
  await label(page, "SSH host").fill("192.0.2.42");
  await label(page, "SSH password").fill("replacement fixture password");
  let release!: () => void;
  lab.connectionCheckGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await button(page, "Test connection").click();
    await expect.poll(() => lab.connectionChecks.length).toBe(1);
    await expect(button(page, "Testing connection…")).toBeDisabled();
    await expect(label(page, "SSH host")).toBeDisabled();
    const tested = lab.connectionChecks[0]!;
    expect(tested.host).toBe("192.0.2.42");
    const testedRef = String(
      (tested.auth as { credentialRefId: string }).credentialRefId,
    );
    expect(testedRef).not.toBe(originalRef);
    expect(await sshPasswords.resolve(testedRef)).toBe(
      "replacement fixture password",
    );
    const unchanged = (await lab.service.snapshot(operator)).items.find(
      (value) => value.item.id === lab.ssh.id,
    )!.item;
    expect(unchanged.config.host).toBe("atlas.example");
    expect(unchanged.config.auth).toEqual({
      kind: "password",
      credentialRefId: originalRef,
    });
    expect(
      actions.filter((value) => value.action === "hardware.items.update"),
    ).toHaveLength(0);
    release();
    await expect(label(page, "SSH connection test")).toContainText(
      "Connection succeeded",
    );
    await expect(label(page, "SSH connection test")).toContainText(
      "192.0.2.42",
    );
    await expect(label(page, "SSH password")).toHaveValue("");
    await screenshot(
      page,
      info,
      "11-ssh-draft-connection",
      "SSH connection test",
    );
    await expect(button(page, "Save hardware")).toBeDisabled();
    expect(testedRef).toMatch(/^ssh-registration-/);
    expect(lab.keySetups).toHaveLength(0);
    expect(JSON.stringify(actions)).not.toContain("fixture password");
    expect(JSON.stringify(await lab.service.snapshot(operator))).not.toContain(
      "fixture password",
    );
  } finally {
    release?.();
  }
});

test("SSH connection checks: report authentication failure and invalidate the result after an edit", async ({
  page,
}, info) => {
  lab.connectionCheckOutcome = {
    state: "completed",
    value: {
      online: false,
      error: {
        code: "SSH_AUTH_FAILED",
        message:
          "SSH authentication was rejected. Check the username and password.",
      },
    },
  };
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await button(page, "Test connection").click();
  await expect(label(page, "SSH connection test")).toContainText(
    "SSH authentication was rejected",
  );
  await expect(label(page, "SSH connection test")).toContainText(
    "atlas.example",
  );
  await expect
    .poll(async () => (await lab.service.snapshot(operator)).checkHolds.length)
    .toBe(0);
  await screenshot(
    page,
    info,
    "12-ssh-authentication-failure",
    "SSH connection test",
  );
  await label(page, "SSH host").fill("192.0.2.43");
  await expect(label(page, "SSH connection test")).toContainText(
    "Connection settings changed since this test",
  );
  await expect(label(page, "SSH connection test")).not.toContainText(
    "SSH authentication was rejected",
  );
  lab.connectionCheckOutcome = { state: "completed", value: { online: true } };
  await button(page, "Test connection").click();
  await expect(label(page, "SSH connection test")).toContainText(
    "Connection succeeded",
  );
  await expect(label(page, "SSH connection test")).toContainText("192.0.2.43");
  expect(lab.connectionChecks).toHaveLength(2);
});

test("SSH connection checks: new machines default to periodic login and can disable it", async ({
  page,
}, info) => {
  await newSsh(page, "Periodic SSH", { automaticChecks: true });
  await expect(label(page, "Enable automatic SSH login checks")).toBeChecked();
  await expect(label(page, "SSH login check interval")).toHaveValue("60");
  await expect(button(page, "Test connection")).toBeDisabled();
  await label(page, "Enable automatic SSH login checks").uncheck();
  await button(page, "Save hardware").click();
  await expect(button(page, "Select Periodic SSH")).toBeVisible();
  const item = (await lab.service.snapshot(operator)).items.find(
    (value) => value.item.name === "Periodic SSH",
  )!.item;
  expect(item.config.onlineCheckIntervalMs).toBeNull();
  await button(page, "Select Periodic SSH").click();
  await button(page, "Edit hardware").click();
  await expect(
    label(page, "Enable automatic SSH login checks"),
  ).not.toBeChecked();
  await label(page, "Enable automatic SSH login checks").check();
  await label(page, "SSH login check interval").fill("2");
  await button(page, "Save hardware").click();
  await expect
    .poll(
      async () =>
        (await lab.service.snapshot(operator)).items.find(
          (value) => value.item.id === item.id,
        )!.connectionCheck?.online,
    )
    .toBe(true);
  await refresh(page);
  await expect(
    label(page, "SSH login status").filter({ hasText: "Online" }).first(),
  ).toBeVisible();
  await button(page, "Select Periodic SSH").click();
  await screenshot(page, info, "13-ssh-periodic-status");
});

test("SSH connection checks: a held editor opens the exact hold instead of bypassing its owner", async ({
  page,
}) => {
  await lab.mutate(
    "hardware.reserve",
    {
      hardwareId: lab.ssh.id,
      expectedItemRevision: lab.ssh.revision,
      purpose: "Other tab is using this machine",
    },
    worker,
  );
  const claim = (await lab.service.snapshot(operator)).reservations[0]!;
  await refresh(page);
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await expect(label(page, "SSH host")).toBeDisabled();
  await expect(button(page, "Test connection")).toBeDisabled();
  await button(page, "Inspect hold").click();
  await expect(
    page.getByRole("region", { name: "Hold details", exact: true }),
  ).toContainText(claim.reservationId);
  expect(lab.connectionChecks).toHaveLength(0);
  expect((await lab.service.snapshot(operator)).reservations[0]!.owner).toEqual(
    worker,
  );
});

test("SSH connection checks: a lost response inspects the original test without replay", async ({
  page,
}) => {
  let dispatched = 0;
  await page.route("**/api/hardware/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action !== "hardware.connection.check") return route.continue();
    dispatched++;
    const response = await route.fetch({
      url: route.request().url().replace("hardware.test", "127.0.0.1"),
    });
    const result = await response.json();
    await lab.settled(result.result.receipt);
    await route.abort("connectionfailed");
  });
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await button(page, "Test connection").click();
  await expect(page.getByRole("alert").first()).toContainText(
    "OUTCOME_UNKNOWN",
  );
  await button(page, "Inspect original receipt").click();
  await expect(
    page.getByRole("article", { name: "Operation receipt" }),
  ).toContainText("succeeded");
  await button(page, "Reconnect").click();
  expect(dispatched).toBe(1);
  expect(lab.connectionChecks).toHaveLength(1);
});

for (const actionButton of ["Test connection", "Set up SSH key"]) {
  test(`SSH connection checks: ${actionButton} cannot dispatch after disconnect during password storage`, async ({
    page,
  }) => {
    const actions: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url().endsWith("/api/hardware/actions")
      )
        actions.push(request.postDataJSON().action);
    });
    let release!: () => void;
    const passwordGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writing = false;
    await page.route("**/api/hardware/ssh-passwords/*", async (route) => {
      writing = true;
      await passwordGate;
      await route.continue();
    });
    await button(page, "Select Atlas SSH").click();
    await button(page, "Edit hardware").click();
    await label(page, "SSH authentication").selectOption("password");
    await label(page, "SSH password").fill("deferred fixture password");
    try {
      await button(page, actionButton).click();
      await expect.poll(() => writing).toBe(true);
      await page.route("**/api/hardware/state", (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            code: "SERVICE_UNAVAILABLE",
            message: "Fixture disconnected while storing the password.",
          }),
        }),
      );
      await expect(button(page, "Reconnect")).toBeEnabled();
      release();
      await expect(label(page, "SSH password")).toHaveValue("");
      await expect
        .poll(() =>
          button(page, "Back to inventory").evaluate(
            (element) => (element as HTMLButtonElement).disabled,
          ),
        )
        .toBe(false);
      expect(actions).toEqual([]);
      expect(lab.connectionChecks).toHaveLength(0);
      const item = (await lab.service.snapshot(operator)).items.find(
        (value) => value.item.id === lab.ssh.id,
      )!.item;
      expect(item.config.auth).toEqual({ kind: "agent" });
    } finally {
      release?.();
    }
  });
}

test("SSH authentication: default agent needs no socket or known-hosts path", async ({
  page,
}) => {
  await newSsh(page, "Default-agent SSH");
  await expect(label(page, "SSH authentication")).toHaveValue("agent");
  await expect(label(page, "SSH agent socket")).toHaveCount(0, {
    timeout: 2000,
  });
  await expect(label(page, "Known hosts file")).toHaveCount(0);
  await button(page, "Save hardware").click();
  await expect(button(page, "Select Default-agent SSH")).toBeVisible();
  const item = (await lab.service.snapshot(operator)).items.find(
    (value) => value.item.name === "Default-agent SSH",
  )!.item;
  expect(item.config.auth).toEqual({ kind: "agent" });
  expect(item.config.knownHostsFile).toBeUndefined();
});

test("SSH authentication: one-time setup verifies a key for the edited endpoint before explicit save", async ({
  page,
}, info) => {
  const writes: string[] = [];
  const actions: { action: string; input: Record<string, unknown> }[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().includes("/api/hardware/ssh-passwords/")
    )
      writes.push(request.url());
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/hardware/actions")
    )
      actions.push(request.postDataJSON());
  });
  await newSsh(page, "Key setup SSH");
  await expect(
    label(page, "SSH authentication").locator('option[value="password"]'),
  ).toHaveAttribute("disabled", "");
  await expect(
    page.getByText(
      "Save this hardware item before setting up a key with a one-time password.",
      { exact: true },
    ),
  ).toBeVisible();
  await button(page, "Save hardware").click();
  await expect(button(page, "Select Key setup SSH")).toBeVisible();
  await button(page, "Select Key setup SSH").click();
  await button(page, "Edit hardware").click();
  await label(page, "SSH authentication").selectOption("password");
  await label(page, "SSH password").fill("discarded fixture password");
  await label(page, "SSH authentication").selectOption("agent");
  await label(page, "SSH authentication").selectOption("password");
  await expect(label(page, "SSH password")).toHaveValue("");
  await label(page, "SSH password").fill("discarded fixture password");
  await button(page, "Back to inventory").click();
  await button(page, "Edit hardware").click();
  await expect(label(page, "SSH password")).toHaveValue("");
  await label(page, "SSH host").fill("192.0.2.44");
  await label(page, "SSH password").fill("bootstrap fixture password");
  await expect(button(page, "Save hardware")).toBeDisabled();
  let release!: () => void;
  lab.keySetupGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await button(page, "Set up SSH key").click();
    await expect.poll(() => lab.keySetups.length).toBe(1);
    await expect(button(page, "Setting up SSH key…")).toBeDisabled();
    await expect(label(page, "SSH host")).toBeDisabled();
    expect(lab.keySetups[0]!.host).toBe("192.0.2.44");
    const setup = actions.find(
      (value) => value.action === "hardware.ssh.setupKey",
    )!;
    expect(setup.input.credentialRefId).toMatch(/^ssh-registration-/);
    const before = (await lab.service.snapshot(operator)).items.find(
      (value) => value.item.name === "Key setup SSH",
    )!.item;
    expect(before.config.auth).toEqual({ kind: "agent" });
    expect(before.config.host).toBe("password.example");
    release();
    await expect(label(page, "SSH connection test")).toContainText(
      "SSH key installed and login verified. Save hardware to use it.",
    );
    await expect(label(page, "SSH authentication")).toHaveValue(
      "identity_file",
    );
    await expect(label(page, "Identity file reference")).toHaveValue(
      `${lab.root}/managed-ssh-key`,
    );
    await screenshot(
      page,
      info,
      "08-ssh-key-editor",
      "Identity file reference",
    );
    await button(page, "Save hardware").click();
    await expect(button(page, "Select Key setup SSH")).toBeVisible();
    const saved = (await lab.service.snapshot(operator)).items.find(
      (value) => value.item.id === before.id,
    )!.item;
    expect(saved.config.host).toBe("192.0.2.44");
    expect(saved.config.auth).toEqual({
      kind: "identity_file",
      path: `${lab.root}/managed-ssh-key`,
    });
    await button(page, "Select Key setup SSH").click();
    await button(page, "Edit hardware").click();
    await button(page, "Test connection").click();
    await expect(label(page, "SSH connection test")).toContainText(
      "Connection succeeded",
    );
    expect(lab.connectionChecks.at(-1)!.auth).toEqual(saved.config.auth);
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(actions)).not.toContain("fixture password");
    expect(JSON.stringify(await lab.service.snapshot(operator))).not.toContain(
      "fixture password",
    );
    const secrets = await fs
      .readFile(path.join(root, "secrets/config-secrets.json"), "utf8")
      .catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
    expect(secrets).not.toContain("bootstrap fixture password");
  } finally {
    release?.();
  }
});

test("SSH authentication: failed key setup keeps the original configuration and prevents password save", async ({
  page,
}) => {
  lab.keySetupOutcome = {
    state: "failed",
    effects: "none",
    error: {
      code: "AUTHENTICATION_FAILED",
      message: "The one-time password was rejected.",
    },
  };
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await label(page, "SSH authentication").selectOption("password");
  await label(page, "SSH password").fill("rejected setup fixture");
  await button(page, "Set up SSH key").click();
  await expect(label(page, "SSH connection test")).toContainText(
    "The one-time password was rejected.",
  );
  await expect(button(page, "Save hardware")).toBeDisabled();
  await expect(label(page, "SSH authentication")).toHaveValue("password");
  const current = (await lab.service.snapshot(operator)).items.find(
    (value) => value.item.id === lab.ssh.id,
  )!.item;
  expect(current.config.auth).toEqual({ kind: "agent" });
  expect(lab.keySetups).toHaveLength(1);
});

test("SSH authentication: registration is explicit and available before opening access", async ({
  page,
}, info) => {
  await reserve(page, "Atlas SSH");
  await button(page, "Open access screen").click();
  await expect(button(page, "Register SSH key…")).toBeVisible({
    timeout: 2000,
  });
  await button(page, "Register SSH key…").click();
  await expect(
    page.getByRole("dialog", { name: "Register SSH key" }),
  ).toBeVisible();
  await label(page, "SSH registration password").fill(
    "registration fixture only",
  );
  await button(page, "Cancel registration").click();
  expect(lab.registrations).toHaveLength(0);
  expect(
    (await lab.service.snapshot(operator)).receipts.some(
      (value) => value.result?.registered === true,
    ),
  ).toBe(false);
  await button(page, "Register SSH key…").click();
  await expect(label(page, "SSH registration password")).toHaveValue("");
  await label(page, "SSH registration password").fill(
    "registration fixture only",
  );
  await screenshot(page, info, "09-ssh-key-registration");
  await button(page, "Register key").click();
  await expect(
    page.getByRole("dialog", { name: "Register SSH key" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("article", { name: "Operation receipt" }),
  ).toContainText("succeeded");
  const snapshot = await lab.service.snapshot(operator);
  expect(
    snapshot.items.find((value) => value.item.id === lab.ssh.id)!.item.config
      .auth,
  ).toMatchObject({ kind: "agent" });
  expect(snapshot.reservations[0]!.accessState).toBe("closed");
  expect(JSON.stringify(snapshot)).not.toContain("registration fixture only");
  expect(lab.registrations).toHaveLength(1);
  expect(lab.registrations[0]).toMatchObject({
    reservationId: snapshot.reservations[0]!.reservationId,
    generation: snapshot.reservations[0]!.generation,
  });
  const temporaryRef = String(lab.registrations[0]!.input.credentialRefId);
  expect(temporaryRef).toMatch(/^ssh-registration-/);
  await expect
    .poll(async () => {
      try {
        await sshPasswords.resolve(temporaryRef);
        return true;
      } catch {
        return false;
      }
    })
    .toBe(false);
  await label(page, "Fixture theme").selectOption("minimalist-dark");
  await button(page, "Register SSH key…").click();
  await screenshot(page, info, "10-ssh-key-registration-minimal");
  await page.keyboard.press("Escape");
  await expect(button(page, "Register SSH key…")).toBeFocused();
});

test("SSH authentication: a lost password response retries only the same immutable reference explicitly", async ({
  page,
}) => {
  const writes: string[] = [];
  const actions: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/hardware/actions")
    )
      actions.push(request.postDataJSON());
  });
  await page.route("**/api/hardware/ssh-passwords/*", async (route) => {
    writes.push(route.request().url());
    const response = await route.fetch({
      url: route.request().url().replace("hardware.test", "127.0.0.1"),
    });
    if (writes.length === 1) await route.abort("connectionfailed");
    else await route.fulfill({ response });
  });
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await label(page, "SSH authentication").selectOption("password");
  await label(page, "SSH password").fill("lost-response fixture");
  await button(page, "Test connection").click();
  await expect(page.getByRole("alert")).toContainText(
    "one-time password response was lost",
  );
  await expect(label(page, "SSH password")).toHaveValue(
    "lost-response fixture",
  );
  expect(actions).toHaveLength(0);
  expect(writes).toHaveLength(1);
  await button(page, "Test connection").click();
  await expect(label(page, "SSH connection test")).toContainText(
    "Connection succeeded",
  );
  expect(writes).toHaveLength(2);
  expect(new Set(writes).size).toBe(1);
  expect(actions).toHaveLength(1);
  expect(JSON.stringify(actions)).not.toContain("lost-response fixture");
});

test("SSH authentication: a confirmed password reference survives an item validation failure", async ({
  page,
}) => {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().includes("/api/hardware/ssh-passwords/")
    )
      writes.push(request.url());
  });
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await label(page, "SSH host").fill("bad host");
  await label(page, "SSH authentication").selectOption("password");
  await label(page, "SSH password").fill("staged fixture only");
  await button(page, "Test connection").click();
  await expect(page.getByRole("alert")).toContainText(
    "SSH configuration /host",
  );
  await expect(label(page, "SSH password")).toHaveValue("");
  await expect(
    page.getByText("Leave blank to use the staged password until it expires.", {
      exact: true,
    }),
  ).toBeVisible();
  await label(page, "SSH host").fill("valid.example");
  await button(page, "Test connection").click();
  await expect(label(page, "SSH connection test")).toContainText(
    "Connection succeeded",
  );
  expect(writes).toHaveLength(1);
});

test("SSH authentication: lost registration responses inspect the original operation without replay", async ({
  page,
}) => {
  await reserve(page, "Atlas SSH");
  await button(page, "Open access screen").click();
  let requestId = "";
  let dispatched = 0;
  await page.route("**/api/hardware/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action !== "hardware.ssh.registerKey") return route.continue();
    requestId = body.input.requestId;
    dispatched++;
    expect(JSON.stringify(body)).not.toContain("lost registration fixture");
    const response = await route.fetch({
      url: route.request().url().replace("hardware.test", "127.0.0.1"),
    });
    const result = await response.json();
    await lab.settled(result.result.receipt);
    await route.abort("connectionfailed");
  });
  await button(page, "Register SSH key…").click();
  await label(page, "SSH registration password").fill(
    "lost registration fixture",
  );
  await button(page, "Register key").click();
  await expect(
    page.getByRole("dialog", { name: "Register SSH key" }),
  ).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("OUTCOME_UNKNOWN");
  await button(page, "Inspect original receipt").click();
  const receipt = page.getByRole("article", { name: "Operation receipt" });
  await expect(receipt.locator("header code")).toHaveText(requestId);
  await expect(receipt).toContainText("succeeded");
  await button(page, "Reconnect").click();
  await expect(button(page, "Register SSH key…")).toBeEnabled();
  expect(dispatched).toBe(1);
  expect(lab.registrations).toHaveLength(1);
});

test("SSH authentication: registration never retargets a replacement reservation during password storage", async ({
  page,
}) => {
  await reserve(page, "Atlas SSH");
  await button(page, "Open access screen").click();
  const original = (await lab.service.snapshot(operator)).reservations[0]!;
  let releaseWrite!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let entered = false;
  const registrations: Record<string, unknown>[] = [];
  await page.route("**/api/hardware/ssh-passwords/*", async (route) => {
    entered = true;
    await gate;
    await route.continue();
  });
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/hardware/actions")
    ) {
      const body = request.postDataJSON();
      if (body.action === "hardware.ssh.registerKey")
        registrations.push(body.input);
    }
  });
  await button(page, "Register SSH key…").click();
  await label(page, "SSH registration password").fill(
    "original reservation fixture",
  );
  await button(page, "Register key").click();
  await expect.poll(() => entered).toBe(true);
  await lab.settled(
    (
      await lab.mutate("hardware.release", {
        reservationId: original.reservationId,
        generation: original.generation,
      })
    ).receipt,
  );
  const replacement = await lab.mutate("hardware.reserve", {
    hardwareId: lab.ssh.id,
    expectedItemRevision: lab.ssh.revision,
    purpose: "Replacement reservation",
  });
  await lab.settled(replacement.receipt);
  await expect(
    page.getByRole("dialog", { name: "Register SSH key" }),
  ).toHaveCount(0);
  await button(page, "Register SSH key…").click();
  await expect(label(page, "SSH registration password")).toHaveValue("");
  await button(page, "Cancel registration").click();
  releaseWrite();
  await expect.poll(() => registrations.length).toBe(1);
  expect(registrations[0]).toMatchObject({
    reservationId: original.reservationId,
    generation: original.generation,
  });
  expect(lab.registrations).toHaveLength(0);
  const current = (await lab.service.snapshot(operator)).reservations[0]!;
  expect(current.reservationId).not.toBe(original.reservationId);
  expect(current.accessState).toBe("closed");
});

test("SSH authentication: pending registration blocks duplicate clicks and a known failure keeps access closed", async ({
  page,
}) => {
  let finishRegistration!: () => void;
  lab.registrationGate = new Promise<void>((resolve) => {
    finishRegistration = resolve;
  });
  lab.registrationOutcome = {
    state: "failed",
    effects: "none",
    error: {
      code: "AUTHENTICATION_FAILED",
      message: "The registration password was rejected.",
    },
  };
  await reserve(page, "Atlas SSH");
  await button(page, "Open access screen").click();
  await button(page, "Register SSH key…").click();
  await label(page, "SSH registration password").fill("rejected fixture only");
  await button(page, "Register key").click();
  await expect(button(page, "Registering SSH key…")).toBeDisabled();
  expect(lab.registrations).toHaveLength(1);
  finishRegistration();
  await expect(
    page.getByRole("article", { name: "Operation receipt" }),
  ).toContainText("AUTHENTICATION_FAILED");
  await expect(button(page, "Register SSH key…")).toBeEnabled();
  const state = await lab.service.snapshot(operator);
  expect(state.reservations[0]!.accessState).toBe("closed");
  expect(state.reservations[0]!.state).toBe("active");
  expect(JSON.stringify(state)).not.toContain("rejected fixture only");
});

test("SSH authentication: existing key login can register without any password write", async ({
  page,
}) => {
  let passwordWrites = 0;
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().includes("/api/hardware/ssh-passwords/")
    )
      passwordWrites++;
  });
  await reserve(page, "Atlas SSH");
  await button(page, "Open access screen").click();
  await button(page, "Register SSH key…").click();
  await expect(label(page, "SSH registration password")).not.toHaveAttribute(
    "required",
    "",
  );
  await button(page, "Register key").click();
  await expect(
    page.getByRole("dialog", { name: "Register SSH key" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("article", { name: "Operation receipt" }),
  ).toContainText("succeeded");
  expect(passwordWrites).toBe(0);
  expect(lab.registrations).toHaveLength(1);
  expect(lab.registrations[0]!.input.credentialRefId).toBeUndefined();
});
async function idle(page: Page) {
  await expect(page.locator(".hardware-content")).toBeEnabled();
}
async function refresh(page: Page) {
  await button(page, "Refresh inventory").click();
  await idle(page);
}
async function reserve(page: Page, name: string) {
  await button(page, `Select ${name}`).click();
  await label(page, "Reservation purpose").fill("Browser validation");
  await button(page, "Reserve hardware").click();
  await expect(button(page, "Open access screen")).toBeEnabled();
}
async function openAccess(page: Page, name: string) {
  await reserve(page, name);
  await button(page, "Open access screen").click();
  await expect(
    button(page, name.includes("SSH") ? "Run script" : "Read bytes"),
  ).toBeDisabled();
  await button(page, "Open access").click();
  await expect(
    page.getByText("Managed connection confirmed open", { exact: true }),
  ).toBeVisible();
}
async function screenshot(
  page: Page,
  info: TestInfo,
  name: string,
  focusLabel?: string,
) {
  if (focusLabel) await label(page, focusLabel).scrollIntoViewIfNeeded();
  else
    await page.locator(".hardware-panel").evaluate((element) => {
      element.scrollTop = 0;
    });
  const target = info.outputPath(`${name}.png`);
  await page.screenshot({ path: target, fullPage: true });
  await info.attach(name, { path: target, contentType: "image/png" });
}

test("inventory filters, sorting, inspector views and theme tokens work", async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  expect(
    await page.evaluate(() => ({
      secure: isSecureContext,
      uuid: typeof crypto.randomUUID,
    })),
  ).toEqual({ secure: false, uuid: "undefined" });
  await label(page, "Find hardware").fill("reboot");
  await expect(button(page, "Select Orion UART")).toHaveCount(0);
  await button(page, "Clear filters").click();
  await label(page, "Filter type").selectOption("hardware.uart");
  await expect(button(page, "Select Atlas SSH")).toHaveCount(0);
  await button(page, "Clear filters").click();
  await label(page, "Filter enabled").selectOption("false");
  await expect(
    page.getByText("No hardware matches these filters", { exact: true }),
  ).toBeVisible();
  await button(page, "Clear filters").click();
  await label(page, "Filter owner").selectOption("me");
  await expect(button(page, "Select Atlas SSH")).toHaveCount(0);
  await button(page, "Clear filters").click();
  await label(page, "Filter availability").selectOption("available");
  await page
    .getByText("Capability and status filters", { exact: true })
    .click();
  const state = await lab.service.snapshot(operator);
  await label(page, "Filter capability tags").selectOption([state.tags[0]!.id]);
  await expect(button(page, "Select Orion UART")).toHaveCount(0);
  await label(page, "Tag matching").selectOption("none");
  await expect(button(page, "Select Atlas SSH")).toHaveCount(0);
  await label(page, "Tag matching").selectOption("any");
  await label(page, "Filter status").selectOption(
    state.statusDefinitions[1]!.id,
  );
  await label(page, "Filter status value").selectOption("false");
  await expect(button(page, "Select Atlas SSH")).toBeVisible();
  await button(page, "Clear filters").click();
  await page.getByRole("button", { name: "Hardware", exact: true }).click();
  await expect(page.locator(".hardware-row-button").first()).toHaveText(
    "Orion UART",
  );
  await button(page, "Select Atlas SSH").click();
  await button(page, "Notes").click();
  await expect(page.locator(".hardware-notes")).toContainText("Do not reboot");
  await button(page, "Activity").click();
  await expect(
    page.getByText("No activity recorded.", { exact: true }),
  ).toBeVisible();
  await button(page, "Overview").click();
  await button(page, "Refresh statuses").click();
  await idle(page);
  await screenshot(page, info, "01-inventory");
  await label(page, "Fixture theme").selectOption("minimalist-dark");
  await expect(page.locator(".hardware-panel")).toHaveCSS(
    "color",
    "rgb(250, 250, 250)",
  );
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await button(page, "Close item details").click();
  await expect(button(page, "Select Atlas SSH")).toBeFocused();
});

test("catalog create, rename, cancel, delete, schemas and keyboard focus work", async ({
  page,
}, info) => {
  await button(page, "Tags & types").click();
  await button(page, "New tag").click();
  const dialog = page.getByRole("dialog");
  await expect(label(page, "Catalog name")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(button(page, "Close dialog")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(button(page, "Save tag")).toBeFocused();
  await label(page, "Catalog name").fill("GPU");
  await label(page, "Tag description").fill("Graphics capability");
  await button(page, "Save tag").click();
  await expect(dialog).toHaveCount(0);
  const id = (await lab.service.snapshot(operator)).tags.find(
    (tag) => tag.label === "GPU",
  )!.id;
  await button(page, "Edit tag GPU").click();
  await label(page, "Catalog name").fill("Graphics");
  await button(page, "Save tag").click();
  await expect(button(page, "Edit tag Graphics")).toBeVisible();
  expect(
    (await lab.service.snapshot(operator)).tags.find((tag) => tag.id === id)!
      .label,
  ).toBe("Graphics");
  await button(page, "Edit tag Graphics").click();
  await button(page, "Delete tag").click();
  await button(page, "Keep record").click();
  await button(page, "Delete tag").click();
  await button(page, "Confirm deletion").click();
  await expect(dialog).toHaveCount(0);
  await button(page, "Add group").click();
  await label(page, "Catalog name").fill("Spare rack");
  await button(page, "Save group").click();
  await button(page, "Edit group Spare rack").click();
  await label(page, "Catalog name").fill("Spare lab");
  await button(page, "Save group").click();
  await button(page, "Edit group Spare lab").click();
  await button(page, "Delete group").click();
  await button(page, "Confirm deletion").click();
  await expect(dialog).toHaveCount(0);
  await button(page, "New status definition").click();
  await label(page, "Catalog name").fill("Power");
  await label(page, "Status value type").selectOption("text");
  await label(page, "Status value type").selectOption("enum");
  await label(page, "Enum values").fill("on\noff");
  await button(page, "Save status definition").click();
  await button(page, "Edit status Power").click();
  await label(page, "Catalog name").fill("Power mode");
  await button(page, "Save status definition").click();
  await button(page, "Edit status Power mode").click();
  await button(page, "Delete status definition").click();
  await button(page, "Confirm deletion").click();
  await expect(dialog).toHaveCount(0);
  await button(page, "UART").click();
  await page.getByText("Configuration schema", { exact: true }).click();
  await page
    .getByText("uart.read · input and output schemas", { exact: true })
    .click();
  await expect(
    page.getByText('"durationMs": {', { exact: false }).last(),
  ).toBeVisible();
  await screenshot(page, info, "06-tags-types");
  await button(page, "New tag").click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(button(page, "New tag")).toBeFocused();
});

test("SSH editor creates, retains, saves and deletes a revision-guarded item", async ({
  page,
}, info) => {
  await button(page, "Add hardware").click();
  await label(page, "Hardware name").fill("New SSH");
  await label(page, "Hardware description").fill("New validation node");
  await label(page, "New group name").fill("New physical target");
  await label(page, "SSH host").fill("new.example");
  await label(page, "SSH port").fill("2222");
  await label(page, "SSH username").fill("tester");
  await label(page, "SSH authentication").selectOption("identity_file");
  await label(page, "Identity file reference").fill(`${lab.root}/identity`);
  await label(page, "SSH connection timeout").fill("4000");
  await label(page, "Capability ARM64").check();
  await label(page, "Notes for agents").fill(
    "Do not reboot. Validate I2C first.",
  );
  await screenshot(page, info, "02-ssh-editor");
  await button(page, "Back to inventory").click();
  await button(page, "Add hardware").click();
  await expect(label(page, "Hardware name")).toHaveValue("New SSH");
  await expect(label(page, "Enable automatic SSH login checks")).toBeChecked();
  await button(page, "Save hardware").click();
  await expect(button(page, "Select New SSH")).toBeVisible();
  const created = (await lab.service.snapshot(operator)).items.find(
    (value) => value.item.name === "New SSH",
  )!.item;
  expect(created.config).toMatchObject({
    host: "new.example",
    port: 2222,
    auth: { kind: "identity_file" },
  });
  await waitForSshLoginCheck(created.id, created.revision);
  await refresh(page);
  await button(page, "Select New SSH").click();
  await button(page, "Edit hardware").click();
  await label(page, "SSH authentication").selectOption("agent");
  await label(page, "Hardware name").fill("Renamed SSH");
  await button(page, "Save hardware").click();
  await expect(button(page, "Select Renamed SSH")).toBeVisible();
  const renamed = (await lab.service.snapshot(operator)).items.find(
    (value) => value.item.id === created.id,
  )!.item;
  expect(renamed).toMatchObject({
    name: "Renamed SSH",
    revision: created.revision + 1,
  });
  expect(renamed.config.auth).toEqual({ kind: "agent" });
  await waitForSshLoginCheck(renamed.id, renamed.revision);
  await refresh(page);
  await button(page, "Select Renamed SSH").click();
  await button(page, "Edit hardware").click();
  await button(page, "Delete hardware").click();
  await button(page, "Keep hardware").click();
  await button(page, "Delete hardware").click();
  await button(page, "Confirm hardware deletion").click();
  await expect(button(page, "Select Renamed SSH")).toHaveCount(0);
});

test("UART editor exposes explicit serial settings and cancel discards the draft", async ({
  page,
}) => {
  await button(page, "Add hardware").click();
  await label(page, "Hardware type").selectOption("hardware.uart");
  await label(page, "Hardware name").fill("New UART");
  await label(page, "New group name").fill("UART rack");
  await label(page, "UART device path").fill(`${lab.root}/new-uart`);
  await label(page, "UART baud rate").fill("9600");
  for (const [name, value] of [
    ["UART data bits", "7"],
    ["UART stop bits", "2"],
    ["UART parity", "even"],
    ["UART flow control", "rtscts"],
  ])
    await label(page, name!).selectOption(value!);
  await label(page, "Enabled for new reservations").uncheck();
  await label(page, "Capability Serial").check();
  await button(page, "Save hardware").click();
  await expect(button(page, "Select New UART")).toBeVisible();
  const item = (await lab.service.snapshot(operator)).items.find(
    (value) => value.item.name === "New UART",
  )!.item;
  expect(item.config).toMatchObject({
    baudRate: 9600,
    dataBits: 7,
    stopBits: 2,
    parity: "even",
    flowControl: "rtscts",
  });
  expect(item.enabled).toBe(false);
  await button(page, "Select New UART").click();
  await button(page, "Edit hardware").click();
  await label(page, "Hardware name").fill("Discard me");
  await button(page, "Cancel").click();
  await button(page, "Edit hardware").click();
  await expect(label(page, "Hardware name")).toHaveValue("New UART");
});

test("SSH access executes exact scripts, transfers both directions, reloads open access and releases", async ({
  page,
}, info) => {
  await openAccess(page, "Atlas SSH");
  await label(page, "Remote Bash script").fill("exit 7");
  await label(page, "Script deadline").fill("1500");
  await label(page, "Script output limit").fill("2048");
  await button(page, "Run script").click();
  await expect(
    page.getByRole("article", { name: "Operation receipt" }),
  ).toContainText('"exitCode": 7');
  expect(lab.invocations[0]).toEqual({
    operationId: "ssh.exec",
    input: { script: "exit 7", timeoutMs: 1500, maxOutputBytes: 2048 },
  });
  await label(page, "Local file").fill(`${lab.root}/image.bin`);
  await label(page, "Remote path").fill("/srv/image.bin");
  await label(page, "Transfer deadline").fill("2000");
  await label(page, "Overwrite if file exists").check();
  await button(page, "Upload file").click();
  await expect(
    page.getByRole("article", { name: "Operation receipt" }),
  ).toContainText('"completed": true');
  await button(page, "Download").click();
  await button(page, "Download file").click();
  await expect
    .poll(
      () =>
        lab.invocations.filter((value) => value.operationId === "ssh.download")
          .length,
    )
    .toBe(1);
  await screenshot(page, info, "07-ssh-access");
  await page.reload();
  await button(page, "Select Atlas SSH").click();
  await button(page, "Open access screen").click();
  await expect(button(page, "Run script")).toBeEnabled();
  await button(page, "Close access").click();
  await expect(button(page, "Run script")).toBeDisabled();
  expect((await lab.service.snapshot(operator)).reservations).toHaveLength(1);
  await button(page, "Open access").click();
  await expect(button(page, "Run script")).toBeEnabled();
  await button(page, "Release hardware").click();
  await expect(
    page.getByText("No active reservation", { exact: true }),
  ).toBeVisible();
  expect((await lab.service.snapshot(operator)).reservations).toEqual([]);
});

test("UART reads bounded windows, writes exact bytes, controls lines, and clears its transcript", async ({
  page,
}, info) => {
  await openAccess(page, "Orion UART");
  await label(page, "Read window").fill("100");
  await label(page, "Read max bytes").fill("64");
  await button(page, "Read bytes").click();
  await expect(label(page, "UART transcript")).toContainText("Boot ready");
  await label(page, "Transmit data").fill("µ help");
  await label(page, "Line ending").selectOption("CRLF");
  await button(page, "Send bytes").click();
  await expect
    .poll(
      () =>
        lab.invocations.filter((value) => value.operationId === "uart.write")
          .length,
    )
    .toBe(1);
  expect(
    Buffer.from(
      String(
        lab.invocations.find((value) => value.operationId === "uart.write")!
          .input.dataBase64,
      ),
      "base64",
    ).toString(),
  ).toBe("µ help\r\n");
  await button(page, "Base64").click();
  await expect(button(page, "Base64")).toHaveClass(/is-selected/);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.mouse.move(0, 0);
  for (const theme of ["cloudx-neon", "minimalist-dark"]) {
    await label(page, "Fixture theme").selectOption(theme);
    const colors = await button(page, "Base64").evaluate((element) => {
      const style = getComputedStyle(element);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      const rgba = (color: string) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
      };
      return {
        text: rgba(style.color),
        background: rgba(style.backgroundColor),
      };
    });
    expect(
      colors.text,
      `The selected UART format label is visible in ${theme}`,
    ).not.toEqual(colors.background);
  }
  await label(page, "Fixture theme").selectOption("cloudx-neon");
  await expect(label(page, "Line ending")).toBeDisabled();
  await label(page, "Transmit data").fill("AAE=");
  await button(page, "Send bytes").click();
  await expect
    .poll(
      () =>
        lab.invocations.filter((value) => value.operationId === "uart.write")
          .length,
    )
    .toBe(2);
  expect(
    lab.invocations.filter((value) => value.operationId === "uart.write")[1]!
      .input.dataBase64,
  ).toBe("AAE=");
  await page.getByText("Serial control lines", { exact: true }).click();
  await expect(button(page, "Set lines")).toBeDisabled();
  await label(page, "RTS").selectOption("true");
  await label(page, "DTR").selectOption("false");
  await button(page, "Set lines").click();
  await expect
    .poll(
      () =>
        lab.invocations.filter(
          (value) => value.operationId === "uart.set-lines",
        ).length,
    )
    .toBe(1);
  expect(lab.invocations.at(-1)!.input).toEqual({
    rts: true,
    dtr: false,
    timeoutMs: 5000,
  });
  await screenshot(page, info, "03-uart-access");
  await button(page, "Clear transcript").click();
  await expect(label(page, "UART transcript")).toContainText(
    "No received bytes",
  );
  await label(page, "Transmit data").fill("invalid!");
  await button(page, "Send bytes").click();
  await expect(page.getByRole("alert")).toBeVisible();
  expect(
    lab.invocations.filter((value) => value.operationId === "uart.write"),
  ).toHaveLength(2);
  await button(page, "Text").click();
  await button(page, "Close access").click();
  await expect(button(page, "Read bytes")).toBeDisabled();
});

for (const check of [
  {
    name: "empty success",
    script: "true",
    exitCode: 0,
    stdout: "",
    value: true,
  },
  {
    name: "empty false result",
    script: "false",
    exitCode: 1,
    stdout: "",
    value: false,
  },
  {
    name: "printed false with success",
    script: "printf false",
    exitCode: 0,
    stdout: "false",
    value: true,
  },
  {
    name: "noisy exit 7",
    script: "printf 'probe offline\\n'; exit 7",
    exitCode: 7,
    stdout: "probe offline\n",
    value: false,
  },
  {
    name: "noisy success",
    script: "printf 'probe completed\\n'",
    exitCode: 0,
    stdout: "probe completed\n",
    value: true,
  },
]) {
  test(`boolean status commands use their exit code: ${check.name}`, async ({
    page,
  }, info) => {
    await button(page, "Statuses & hooks").click();
    await label(page, "Configure hardware statuses").selectOption(lab.ssh.id);
    await label(page, "Up source").selectOption("command");
    await label(page, "Up status command").fill(check.script);
    await label(page, "Up status command working directory").fill(lab.root);
    await button(page, "Save configuration").click();
    await button(page, "Refresh Up").click();
    await expect(
      page
        .locator(".hardware-observation-row")
        .filter({ hasText: "Up" })
        .locator(".hardware-observation"),
    ).toHaveText(`${check.value} · fresh`);
    const state = await lab.service.snapshot(operator);
    const observation = state.items
      .find((value) => value.item.id === lab.ssh.id)!
      .observations.find(
        (value) => value.definitionId === lab.ssh.statuses[0]!.definitionId,
      )!;
    expect(observation).toMatchObject({ state: "known", value: check.value });
    const receipt = state.receipts.find(
      (value) => value.runId === observation.runId,
    )!;
    expect(receipt).toMatchObject({
      state: "succeeded",
      result: {
        diagnostics: [
          expect.objectContaining({
            exitCode: check.exitCode,
            stdout: check.stdout,
          }),
        ],
      },
    });
    expect(state.checkHolds).toEqual([]);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(button(page, "Save configuration")).toBeEnabled();
    if (check.exitCode === 7) {
      await screenshot(page, info, "boolean-exit7-editor", "Up status command");
      await screenshot(
        page,
        info,
        "boolean-exit7-receipt",
        "Operation receipt",
      );
    }
  });
}

test("a fresh false command result satisfies an exact false reservation requirement", async ({
  page,
}) => {
  await button(page, "Statuses & hooks").click();
  await label(page, "Configure hardware statuses").selectOption(lab.ssh.id);
  await label(page, "Up source").selectOption("command");
  await label(page, "Up status command").fill("false");
  await label(page, "Up status command working directory").fill(lab.root);
  await label(page, "Require Up for reservation").check();
  await label(page, "Up required value").selectOption("false");
  await button(page, "Save configuration").click();
  await idle(page);
  await button(page, "Inventory").click();
  await label(page, "Reservation purpose").fill("Check exact false admission");
  await expect(button(page, "Reserve hardware")).toBeDisabled();
  await button(page, "Statuses & hooks").click();
  await button(page, "Refresh Up").click();
  await expect(
    page
      .locator(".hardware-observation-row")
      .filter({ hasText: "Up" })
      .locator(".hardware-observation"),
  ).toHaveText("false · fresh");
  await button(page, "Inventory").click();
  await label(page, "Reservation purpose").fill(
    "Use the observed false result",
  );
  await expect(button(page, "Reserve hardware")).toBeEnabled();
  await button(page, "Reserve hardware").click();
  await expect(button(page, "Open access screen")).toBeEnabled();
  await button(page, "Reservations").click();
  await button(page, "Details").click();
  await button(page, "Release own reservation").click();
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).reservations.length,
    )
    .toBe(0);
});

test("text and enum command statuses retain zero-exit typed JSON results", async ({
  page,
}) => {
  await button(page, "Statuses & hooks").click();
  await label(page, "Configure hardware statuses").selectOption(lab.ssh.id);
  const definitions = (await lab.service.snapshot(operator)).statusDefinitions;
  for (const check of [
    {
      label: "OS",
      script: "printf '\"Linux\"'",
      guidance: "Exit zero and output one JSON string, including quotes.",
    },
    {
      label: "Health",
      script: "printf '\"ready\"'",
      guidance:
        "Exit zero and output one JSON string matching an allowed enum value.",
    },
  ]) {
    await label(page, "Status definition to add").selectOption(
      definitions.find((value) => value.label === check.label)!.id,
    );
    await button(page, "Add status").click();
    await label(page, `${check.label} source`).selectOption("command");
    await expect(
      page
        .locator(".hardware-status-editor")
        .filter({ has: label(page, `${check.label} source`) }),
    ).toContainText(check.guidance);
    await label(page, `${check.label} status command`).fill(check.script);
    await label(page, `${check.label} status command working directory`).fill(
      lab.root,
    );
  }
  await button(page, "Save configuration").click();
  for (const check of [
    { label: "OS", value: "Linux" },
    { label: "Health", value: "ready" },
  ]) {
    await button(page, `Refresh ${check.label}`).click();
    await expect(
      page
        .locator(".hardware-observation-row")
        .filter({
          has: page.locator("strong", {
            hasText: new RegExp(`^${check.label}$`),
          }),
        })
        .locator(".hardware-observation"),
    ).toHaveText(`${check.value} · fresh`);
  }
  await label(page, "Health status command").fill("printf ready");
  await button(page, "Save configuration").click();
  await button(page, "Refresh Health").click();
  await expect(
    page
      .locator(".hardware-observation-row")
      .filter({ has: page.locator("strong", { hasText: /^Health$/ }) })
      .locator(".hardware-observation"),
  ).toHaveText("Error");
  await expect(page.getByRole("alert")).toContainText("STATUS_CHECK_FAILED");
  expect((await lab.service.snapshot(operator)).checkHolds).toEqual([]);
});

test("status hardware selection shows resource context and keeps each draft", async ({
  page,
}, info) => {
  await button(page, "Statuses & hooks").click();
  const picker = page.getByRole("combobox", {
    name: "Configure hardware statuses",
    exact: true,
  });
  const target = page.getByRole("region", {
    name: "Hardware configuration target",
    exact: true,
  });
  await expect(target).toBeVisible();
  await picker.focus();
  await picker.press("ArrowDown");
  await expect(picker).toHaveValue(lab.ssh.id);
  const details = page.getByLabel("Selected hardware details", { exact: true });
  await expect(details).toContainText("SSH");
  await expect(details).toContainText("Rack A");
  await expect(details).toContainText("atlas.example");
  await label(page, "Up manual value").selectOption("false");
  await picker.selectOption(lab.uart.id);
  await expect(details).toContainText("UART");
  await expect(details).toContainText("Rack B");
  await expect(details).not.toContainText("atlas.example");
  await label(page, "Status definition to add").selectOption(
    lab.ssh.statuses[0]!.definitionId,
  );
  await button(page, "Add status").click();
  await label(page, "Up manual value").selectOption("true");
  await picker.selectOption(lab.ssh.id);
  await expect(label(page, "Up manual value")).toHaveValue("false");
  await picker.selectOption(lab.uart.id);
  await expect(label(page, "Up manual value")).toHaveValue("true");
  await picker.selectOption(lab.ssh.id);
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const theme of ["cloudx-neon", "minimalist-dark"]) {
    await label(page, "Fixture theme").selectOption(theme);
    await picker.focus();
    await expect(picker).toBeFocused();
    await expect(target).toBeVisible();
    const colors = await picker.evaluate((element) => {
      const style = getComputedStyle(element);
      return { color: style.color, background: style.backgroundColor };
    });
    expect(colors.color).not.toEqual(colors.background);
    expect(
      await page
        .locator(".hardware-panel")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true);
    await screenshot(page, info, `status-target-${theme}`);
  }
});

test("status editor identifies the selected alias hold and keeps reservations locked", async ({
  page,
}, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const alias = await lab.addItem({
    name: "Atlas console",
    physicalResourceId: lab.ssh.physicalResourceId,
    typeId: "hardware.uart",
    config: { ...lab.uart.config, devicePath: `${lab.root}/atlas-console` },
  });
  await lab.mutate("hardware.reserve", {
    hardwareId: lab.uart.id,
    expectedItemRevision: lab.uart.revision,
    purpose: "Separate board validation",
  });
  await lab.mutate(
    "hardware.reserve",
    {
      hardwareId: lab.ssh.id,
      expectedItemRevision: lab.ssh.revision,
      purpose: "Worker status validation",
    },
    worker,
  );
  await refresh(page);
  await button(page, "Statuses & hooks").click();
  await label(page, "Configure hardware statuses").selectOption(alias.id);
  const banner = page
    .locator(".hardware-panel")
    .getByRole("status")
    .filter({ hasText: "Reserved by" });
  await expect(banner).toContainText("Claude");
  await expect(banner).toContainText("Worker status validation");
  await expect(banner).toContainText("Held through Atlas SSH");
  await expect(label(page, "Enable Before reserve")).toBeDisabled();
  await expect(button(page, "Save configuration")).toBeDisabled();
  const claims = (await lab.service.snapshot(operator)).reservations;
  const claim = claims.find((value) => value.hardwareId === lab.ssh.id)!;
  for (const theme of ["cloudx-neon", "minimalist-dark"]) {
    await label(page, "Fixture theme").selectOption(theme);
    await screenshot(page, info, `status-held-${theme}`);
  }
  await button(page, "Inspect hold").click();
  const hold = page.getByRole("region", { name: "Hold details", exact: true });
  await expect(hold).toContainText(claim.reservationId);
  await expect(hold).toContainText("Atlas SSH");
  await expect(hold).toBeFocused();
  await expect(button(page, "Release own reservation")).toBeDisabled();
  expect((await lab.service.snapshot(operator)).reservations).toEqual(claims);
  await button(page, "Statuses & hooks").click();
  await expect(label(page, "Configure hardware statuses")).toHaveValue(
    alias.id,
  );
  await label(page, "Configure hardware statuses").selectOption(lab.uart.id);
  await expect(
    page.locator(".hardware-panel").getByRole("status"),
  ).toContainText("Reserved by you");
  await button(page, "Inspect hold").click();
  await expect(hold).toContainText(
    claims.find((value) => value.hardwareId === lab.uart.id)!.reservationId,
  );
  await expect(button(page, "Release own reservation")).toBeEnabled();
});

test("status editor explains check recovery and restores editing after explicit release", async ({
  page,
}, info) => {
  await lab.mutate("hardware.items.update", {
    hardwareId: lab.ssh.id,
    expectedItemRevision: lab.ssh.revision,
    patch: {
      statuses: [
        {
          revision: 2,
          definitionId: lab.ssh.statuses[0]!.definitionId,
          source: "command",
          script: {
            source: "sleep 5; true",
            cwd: lab.root,
            timeoutMs: 100,
            maxOutputBytes: 4096,
            credentialRefIds: [],
          },
          maxAgeMs: 60000,
          intervalMs: null,
        },
      ],
    },
  });
  await refresh(page);
  await button(page, "Statuses & hooks").click();
  await label(page, "Configure hardware statuses").selectOption(lab.ssh.id);
  await button(page, "Refresh Up").click();
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).checkHolds[0]?.state,
    )
    .toBe("recovery_required");
  await expect(
    page.locator(".hardware-panel").getByRole("status"),
  ).toContainText("Status check needs recovery");
  await expect(
    page.locator(".hardware-panel").getByRole("status"),
  ).toContainText("uncertain outcome");
  await expect(label(page, "Up source")).toBeDisabled();
  await expect(button(page, "Save configuration")).toBeDisabled();
  await screenshot(page, info, "status-check-recovery");
  const check = (await lab.service.snapshot(operator)).checkHolds[0]!;
  await button(page, "Inspect hold").click();
  const hold = page.getByRole("region", { name: "Hold details", exact: true });
  await expect(hold).toContainText(check.runId);
  await button(page, "Force release…").click();
  await label(page, "Force release reason").fill(
    "Inspect ended local check before editing",
  );
  await expect(button(page, "Confirm force release")).toBeDisabled();
  await label(page, "I accept unresolved external activity.").check();
  await button(page, "Confirm force release").click();
  await expect
    .poll(async () => (await lab.service.snapshot(operator)).checkHolds.length)
    .toBe(0);
  await button(page, "Statuses & hooks").click();
  await expect(label(page, "Up source")).toBeEnabled();
  await expect(button(page, "Save configuration")).toBeEnabled();
  await expect(button(page, "Inspect hold")).toHaveCount(0);
});

test("new status and reservation hooks save and run from the default root directory", async ({
  page,
}, info) => {
  const latestResult = async () => {
    const receipt = page.getByRole("article", {
      name: "Operation receipt",
      exact: true,
    });
    await expect(receipt.locator("header > strong")).toHaveText("succeeded");
    return JSON.parse(await receipt.locator("pre").innerText());
  };
  await button(page, "Statuses & hooks").click();
  await label(page, "Configure hardware statuses").selectOption(lab.ssh.id);
  await label(page, "Up source").selectOption("command");
  await expect(label(page, "Up status command working directory")).toHaveValue(
    "/",
  );
  await label(page, "Up status command").fill("pwd");
  await label(page, "Require Up for reservation").check();
  for (const hook of ["Before reserve", "On release"]) {
    await label(page, `Enable ${hook}`).check();
    await expect(
      label(page, `${hook} Bash script working directory`),
    ).toHaveValue("/");
    await label(page, `${hook} Bash script`).fill("pwd");
  }
  await screenshot(
    page,
    info,
    "default-root-fields",
    "Up status command working directory",
  );
  await button(page, "Save configuration").click();
  await latestResult();
  const saved = (await lab.service.snapshot(operator)).items.find(
    (value) => value.item.id === lab.ssh.id,
  )!.item;
  expect(saved.statuses[0]).toMatchObject({
    source: "command",
    script: { source: "pwd", cwd: "/" },
  });
  expect(saved.hooks).toMatchObject({
    beforeReserve: { source: "pwd", cwd: "/" },
    onRelease: { source: "pwd", cwd: "/" },
  });
  await button(page, "Refresh Up").click();
  await expect(
    page
      .locator(".hardware-observation-row")
      .filter({ hasText: "Up" })
      .locator(".hardware-observation"),
  ).toHaveText("true · fresh");
  expect(await latestResult()).toMatchObject({
    diagnostics: [expect.objectContaining({ exitCode: 0, stdout: "/\n" })],
  });
  await button(page, "Inventory").click();
  await reserve(page, "Atlas SSH");
  expect(await latestResult()).toMatchObject({
    diagnostics: { exitCode: 0, stdout: "/\n" },
  });
  await button(page, "Reservations").click();
  await button(page, "Details").click();
  await button(page, "Release own reservation").click();
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).reservations.length,
    )
    .toBe(0);
  expect(await latestResult()).toMatchObject({
    diagnostics: { exitCode: 0, stdout: "/\n" },
  });
  expect((await lab.service.snapshot(operator)).checkHolds).toEqual([]);
});

test("status configuration rejects a disallowed directory without holding hardware or losing the draft", async ({
  page,
}) => {
  const outsideDirectory = path.dirname(lab.root);
  await button(page, "Statuses & hooks").click();
  await label(page, "Configure hardware statuses").selectOption(lab.ssh.id);
  await label(page, "Up source").selectOption("command");
  await label(page, "Up status command").fill("true");
  await label(page, "Up status command working directory").fill(
    outsideDirectory,
  );
  await button(page, "Save configuration").click();
  await expect(page.getByRole("alert")).toContainText("CloudX allowed roots");
  await expect(label(page, "Up source")).toBeEnabled();
  await expect(label(page, "Up status command")).toHaveValue("true");
  await expect(label(page, "Up status command working directory")).toHaveValue(
    outsideDirectory,
  );
  const rejected = await lab.service.snapshot(operator);
  expect(rejected.checkHolds).toEqual([]);
  expect(rejected.reservations).toEqual([]);
  expect(
    rejected.items.find((value) => value.item.id === lab.ssh.id)!.item
      .statuses[0]!.source,
  ).toBe("manual");
  await label(page, "Up status command working directory").fill(lab.root);
  await button(page, "Save configuration").click();
  await button(page, "Refresh Up").click();
  await expect(
    page
      .locator(".hardware-observation-row")
      .filter({ hasText: "Up" })
      .locator(".hardware-observation"),
  ).toHaveText("true · fresh");
  await expect(button(page, "Save configuration")).toBeEnabled();
  expect((await lab.service.snapshot(operator)).checkHolds).toEqual([]);
});

test("status bindings, exact manual values and real Bash reservation hooks work", async ({
  page,
}, info) => {
  await button(page, "Statuses & hooks").click();
  await label(page, "Configure hardware statuses").selectOption(lab.ssh.id);
  await label(page, "Up value").selectOption("false");
  await page
    .locator(".hardware-observation-row")
    .filter({ has: label(page, "Up value") })
    .getByRole("button", { name: "Set manual value", exact: true })
    .click();
  await idle(page);
  await expect
    .poll(
      async () =>
        (await lab.service.snapshot(operator)).items
          .find((value) => value.item.id === lab.ssh.id)!
          .observations.find(
            (value) => value.definitionId === lab.ssh.statuses[0]!.definitionId,
          )!.value,
    )
    .toBe(false);
  await button(page, "Discard draft and load current configuration").click();
  await label(page, "Up source").selectOption("command");
  await expect(page.locator(".hardware-status-editor").first()).toContainText(
    "Exit 0 means true; a normal nonzero exit means false.",
  );
  await expect(page.locator(".hardware-status-editor").first()).toContainText(
    "The working directory defaults to /. Other directories must exist inside a CloudX allowed root.",
  );
  await label(page, "Up status command").fill("true");
  await label(page, "Up status command working directory").fill(lab.root);
  await label(page, "Up status command deadline").fill("1000");
  await page
    .getByText("Up status command execution limits", { exact: true })
    .click();
  await label(page, "Up status command output limit").fill("4096");
  await label(page, "Up status command credential references").fill("");
  await label(page, "Up maximum age").fill("60000");
  await label(page, "Up check interval").fill("0");
  await label(page, "Require Up for reservation").check();
  await label(page, "Up required value").selectOption("true");
  await page
    .locator(".hardware-status-editor")
    .filter({ hasText: "Busy · manual · boolean" })
    .locator("summary")
    .first()
    .click();
  await button(page, "Remove Busy binding").click();
  const definitions = (await lab.service.snapshot(operator)).statusDefinitions;
  await label(page, "Status definition to add").selectOption(
    definitions.find((value) => value.label === "OS")!.id,
  );
  await button(page, "Add status").click();
  await label(page, "OS manual value").fill("Linux");
  await label(page, "Status definition to add").selectOption(
    definitions.find((value) => value.label === "Health")!.id,
  );
  await button(page, "Add status").click();
  await label(page, "Health manual value").selectOption("ready");
  await label(page, "Enable Before reserve").check();
  await label(page, "Before reserve Bash script").fill(
    "printf prepared > prepared",
  );
  await label(page, "Before reserve Bash script working directory").fill(
    lab.root,
  );
  await label(page, "Before reserve Bash script deadline").fill("1000");
  await page
    .getByText("Before reserve Bash script execution limits", { exact: true })
    .click();
  await label(page, "Before reserve Bash script output limit").fill("2048");
  await label(page, "Enable On release").check();
  await label(page, "On release Bash script").fill(
    "printf released > released",
  );
  await label(page, "On release Bash script working directory").fill(lab.root);
  await button(page, "Inventory").click();
  await button(page, "Statuses & hooks").click();
  await expect(label(page, "Up status command")).toHaveValue("true");
  await screenshot(page, info, "04-statuses-hooks");
  await button(page, "Save configuration").click();
  await idle(page);
  await expect(button(page, "Refresh Up")).toBeEnabled();
  await button(page, "Refresh Up").click();
  await expect(
    page
      .locator(".hardware-observation-row")
      .filter({ hasText: "Up" })
      .locator(".hardware-observation"),
  ).toHaveText("true · fresh");
  await button(page, "Inventory").click();
  await reserve(page, "Atlas SSH");
  await expect
    .poll(() => fs.readFile(path.join(lab.root, "prepared"), "utf8"))
    .toBe("prepared");
  await button(page, "Reservations").click();
  await button(page, "Details").click();
  await button(page, "Release own reservation").click();
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).reservations.length,
    )
    .toBe(0);
  expect(await fs.readFile(path.join(lab.root, "released"), "utf8")).toBe(
    "released",
  );
});

test("owner titles and workspaces identify the exact tab while manual operator reservations stay independent", async ({
  page,
}, info) => {
  const owner = {
    kind: "agent" as const,
    tabId: "fixture-codex",
    providerId: "codex" as const,
    executionId: "reserved-codex-execution",
  };
  await lab.mutate(
    "hardware.reserve",
    {
      hardwareId: lab.ssh.id,
      expectedItemRevision: lab.ssh.revision,
      purpose: "Camera bring-up validation",
    },
    owner,
  );
  const reserved = (await lab.service.snapshot(operator)).reservations[0]!;
  agentReadiness = [
    {
      tabId: owner.tabId,
      providerId: owner.providerId,
      executionId: "current-codex-execution",
      state: "ready",
    },
  ];
  await refresh(page);
  const row = page
    .locator(".hardware-inventory-list tbody tr")
    .filter({ hasText: "Atlas SSH" });
  await expect(row).toContainText("Codex · Camera bring-up");
  await expect(row).toContainText("Camera lab");
  await row
    .getByRole("button", { name: "Open owner tab", exact: true })
    .click();
  await expect(page.locator("output")).toHaveText(
    "Opened owner: fixture-codex",
  );
  await button(page, "Select Atlas SSH").click();
  const inspector = page.getByRole("complementary", {
    name: "Atlas SSH details",
    exact: true,
  });
  await expect(inspector).toContainText("Codex · Camera bring-up");
  await expect(inspector).toContainText("Camera lab");
  await inspector
    .getByRole("button", { name: "Open owner tab", exact: true })
    .click();
  await button(page, "Close item details").click();
  await button(page, "Reservations").click();
  const hold = page
    .locator(".hardware-panel tbody tr")
    .filter({ hasText: "Camera bring-up validation" });
  for (const theme of ["cloudx-neon", "minimalist-dark"]) {
    await label(page, "Fixture theme").selectOption(theme);
    await expect(hold).toContainText("Codex · Camera bring-up");
    await expect(hold).toContainText("Camera lab");
    await hold
      .getByRole("button", { name: "Open owner tab", exact: true })
      .click();
    await screenshot(page, info, `owner-tab-${theme}`);
  }
  const afterNavigation = (await lab.service.snapshot(operator))
    .reservations[0]!;
  expect(afterNavigation.owner).toEqual(owner);
  expect(afterNavigation.generation).toBe(reserved.generation);
  expect(lab.connections).toHaveLength(0);
  await hold.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", {
    name: "Hold details",
    exact: true,
  });
  await expect(details).toContainText("Reservation execution");
  await expect(details).toContainText(owner.executionId);
  await expect(details).toContainText("Current tab execution");
  await expect(details).toContainText("current-codex-execution");
  await expect(details).toContainText(owner.tabId);
  await button(page, "Force release…").click();
  await label(page, "Force release reason").fill(
    "Operator inspected the original owner and settled its work.",
  );
  await button(page, "Confirm force release").click();
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).reservations.length,
    )
    .toBe(0);
  await button(page, "Inventory").click();
  await button(page, "Select Atlas SSH").click();
  await label(page, "Reservation purpose").fill("Manual operator inspection");
  await button(page, "Reserve hardware").click();
  await expect(inspector.locator(".hardware-owner")).toHaveText("You");
  await expect(
    inspector.getByRole("button", { name: "Open owner tab", exact: true }),
  ).toHaveCount(0);
  expect((await lab.service.snapshot(operator)).reservations[0]!.owner).toEqual(
    operator,
  );
  await button(page, "Release hardware").click();
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).reservations.length,
    )
    .toBe(0);
});

test("monitor navigates to a Forge worker and requires explicit recovery override", async ({
  page,
}, info) => {
  await lab.mutate(
    "hardware.reserve",
    {
      hardwareId: lab.ssh.id,
      expectedItemRevision: lab.ssh.revision,
      purpose: "Worker validation",
    },
    worker,
  );
  const claim = (await lab.service.snapshot(operator)).reservations[0]!;
  await lab.settled(
    (
      await lab.mutate(
        "hardware.access.open",
        { reservationId: claim.reservationId, generation: claim.generation },
        worker,
      )
    ).receipt,
    worker,
  );
  await lab.settled(
    (
      await lab.mutate(
        "hardware.access.invoke",
        {
          reservationId: claim.reservationId,
          generation: claim.generation,
          operationId: "ssh.exec",
          input: { script: "uncertain", timeoutMs: 1000, maxOutputBytes: 1024 },
        },
        worker,
      )
    ).receipt,
    worker,
  );
  await refresh(page);
  await button(page, "Statuses & hooks").click();
  await label(page, "Configure hardware statuses").selectOption(lab.ssh.id);
  const recoveryBanner = page.locator(".hardware-panel").getByRole("status");
  await expect(recoveryBanner).toContainText("Reservation needs recovery");
  const recovered = (await lab.service.snapshot(operator)).reservations[0]!;
  await expect(recoveryBanner).toContainText(recovered.recoveryReason!);
  await button(page, "Inspect hold").click();
  await expect(
    page.getByRole("region", { name: "Hold details", exact: true }),
  ).toContainText(recovered.reservationId);
  await label(page, "Reservation state filter").selectOption(
    "recovery_required",
  );
  await label(page, "Owned by me").check();
  await expect(
    page.getByText("No matching live reservations", { exact: true }),
  ).toBeVisible();
  await label(page, "Owned by me").uncheck();
  await page
    .getByRole("region", { name: "Hold details", exact: true })
    .getByRole("button", { name: "Open owner tab", exact: true })
    .first()
    .click();
  await expect(page.locator("output")).toHaveText(
    "Opened owner: fixture-claude",
  );
  await button(page, "Details").click();
  await expect(button(page, "Release own reservation")).toBeDisabled();
  await expect(label(page, "Hardware retention")).toContainText("30 days");
  await expect(label(page, "Hardware retention")).toContainText(
    "16 MiB result budget",
  );
  await screenshot(page, info, "05-reservations");
  await button(page, "Force release…").click();
  await expect(button(page, "Confirm force release")).toBeDisabled();
  await label(page, "Force release reason").fill(
    "Target inspected; terminate uncertain worker access.",
  );
  await expect(button(page, "Confirm force release")).toBeDisabled();
  await label(page, "I accept unresolved external activity.").check();
  await button(page, "Cancel override").click();
  await button(page, "Force release…").click();
  await label(page, "Force release reason").fill(
    "Target inspected; access revoked.",
  );
  await label(page, "I accept unresolved external activity.").check();
  await button(page, "Confirm force release").click();
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).reservations.length,
    )
    .toBe(0);
  await refresh(page);
  await expect(
    page.getByText("No matching live reservations", { exact: true }),
  ).toBeVisible();
  await page
    .locator(".hardware-content details")
    .first()
    .locator("summary")
    .click();
  await expect(
    page.locator(".hardware-content [aria-label='Operation receipt']").first(),
  ).toBeVisible();
});

test("automatic node recovery shows the original failure and owner while safe work continues without force release", async ({
  page,
}, info) => {
  const actions: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/hardware/actions")
    )
      actions.push(request.postDataJSON().action);
  });
  lab.connectOutcome = {
    state: "failed",
    effects: "none",
    error: {
      code: "SSH_CONNECTION_FAILED",
      message: "The node refused SSH before command dispatch.",
    },
  };
  const reserved = await lab.mutate(
    "hardware.reserve",
    {
      hardwareId: lab.ssh.id,
      expectedItemRevision: lab.ssh.revision,
      purpose: "Resume safe validation",
    },
    worker,
  );
  const ref = {
    reservationId: reserved.reservation!.reservationId,
    generation: reserved.reservation!.generation,
  };
  const opening = await lab.mutate("hardware.access.open", ref, worker);
  expect(await lab.settled(opening.receipt, worker)).toMatchObject({
    state: "failed",
    error: { code: "SSH_CONNECTION_FAILED" },
  });
  await refresh(page);
  await button(page, "Select Atlas SSH").click();
  const recovery = page.getByRole("region", {
    name: "Node recovery",
    exact: true,
  });
  await expect(recovery.getByRole("status")).toHaveText("Offline; waiting");
  await expect(recovery).toContainText(
    "The node refused SSH before command dispatch.",
  );
  await expect(recovery).toContainText("Claude worker");
  await expect(recovery).toContainText("No successful contact recorded");
  const originalLink = recovery.getByRole("link", {
    name: opening.receipt.requestId,
    exact: true,
  });
  await originalLink.click();
  const originalReceipt = recovery
    .locator("details")
    .filter({
      has: page.getByText("Original operation receipt", { exact: true }),
    })
    .getByRole("article", {
      name: "Operation receipt",
      exact: true,
    });
  await expect(originalReceipt).toBeVisible();
  await expect(originalReceipt).toContainText("SSH_CONNECTION_FAILED");
  await recovery.getByRole("status").scrollIntoViewIfNeeded();
  await screenshot(page, info, "automatic-node-offline-waiting");

  let continueJob!: () => void;
  lab.invokeGate = new Promise<void>((resolve) => {
    continueJob = resolve;
  });
  try {
    const queued = await lab.mutate(
      "hardware.access.invoke",
      {
        ...ref,
        operationId: "ssh.job",
        input: {
          script: "uname -m",
          timeoutMs: 60_000,
          maxOutputBytes: 4096,
          recovery: { interrupted: "manual" },
        },
      },
      worker,
    );
    lab.connectOutcome = undefined;
    await lab.scheduleRecovery();
    await expect
      .poll(
        () =>
          lab.invocations.filter((value) => value.operationId === "ssh.job")
            .length,
      )
      .toBe(1);
    await refresh(page);
    await expect(recovery.getByRole("status")).toHaveText(
      "Online; reconciling",
    );
    await expect(recovery).toContainText(
      "The node refused SSH before command dispatch.",
    );
    await expect(recovery).toContainText("Claude worker");
    await recovery.getByRole("status").scrollIntoViewIfNeeded();
    await screenshot(page, info, "automatic-node-online-reconciling");
    continueJob();
    await expect
      .poll(
        async () =>
          (await lab.service.snapshot(operator)).reservations[0]?.recovery
            ?.phase,
      )
      .toBe("continued");
    await refresh(page);
    await expect(recovery.getByRole("status")).toHaveText(
      "Recovered; continued",
    );
    await expect(recovery).toContainText(
      "The node refused SSH before command dispatch.",
    );
    await expect(recovery).toContainText("No automatic check scheduled");
    await originalLink.click();
    await expect(originalReceipt).toContainText("SSH_CONNECTION_FAILED");
    await expect(
      originalReceipt.getByRole("region", {
        name: "Verified reconciliation",
        exact: true,
      }),
    ).toContainText("accessRestored");
    expect(await lab.settled(queued.receipt, worker)).toMatchObject({
      state: "succeeded",
      result: { exitCode: 0, stdout: "aarch64\n" },
    });
    expect(
      (await lab.service.snapshot(operator)).reservations[0],
    ).toMatchObject({
      ...ref,
      owner: worker,
      state: "active",
      accessState: "open",
    });
    expect(
      lab.invocations.filter((value) => value.operationId === "ssh.job"),
    ).toHaveLength(1);
    expect(actions).not.toContain("hardware.forceRelease");
    expect(actions).not.toContain("hardware.reserve");
    await recovery.getByRole("status").scrollIntoViewIfNeeded();
    await screenshot(page, info, "automatic-node-recovered-continued");
  } finally {
    continueJob();
  }
});

test("owning terminal keeps expanded recovery receipts scrollable and terminal input usable", async ({
  page,
}, info) => {
  await verifyExpandedRecoveryTerminal(page, info, false);
});

test("owning terminal keeps expanded recovery receipts scrollable and terminal input usable with native work details", async ({
  page,
}, info) => {
  await verifyExpandedRecoveryTerminal(page, info, true);
});

async function verifyExpandedRecoveryTerminal(
  page: Page,
  info: TestInfo,
  nativeFailure: boolean,
) {
  const capture = async (name: string) => {
    const target = info.outputPath(`${name}.png`);
    await page.screenshot({ path: target, fullPage: true });
    await info.attach(name, { path: target, contentType: "image/png" });
  };
  lab.connectOutcome = {
    state: "failed",
    effects: "none",
    error: {
      code: "SSH_CONNECTION_FAILED",
      message: "The node refused SSH before command dispatch.",
    },
  };
  const reserved = await lab.mutate(
    "hardware.reserve",
    {
      hardwareId: lab.ssh.id,
      expectedItemRevision: lab.ssh.revision,
      purpose: "Resume safe validation",
    },
    worker,
  );
  const opening = await lab.mutate(
    "hardware.access.open",
    {
      reservationId: reserved.reservation!.reservationId,
      generation: reserved.reservation!.generation,
    },
    worker,
  );
  await lab.settled(opening.receipt, worker);
  const state = await lab.service.snapshot(worker);
  const reservation = state.reservations[0];
  reservation.owner = {
    kind: "agent",
    tabId: "copy-tab",
    executionId: "recovery-execution",
    providerId: "codex",
  };
  const original = state.receipts.find(
    (receipt) => receipt.runId === opening.receipt.runId,
  )!;
  original.reconciliation = {
    at: "2026-12-03T08:00:00Z",
    state: "completed",
    evidence: { accessRestored: true, machineId: "fixture-machine" },
    result: {
      exitCode: 0,
      stdout: Array.from(
        { length: 80 },
        (_, index) => `verified line ${index}`,
      ).join("\n"),
      stderr: "Final retained diagnostic.",
    },
  };
  await page.route("**/api/hardware/state", (route) =>
    route.fulfill({ json: state }),
  );
  await page.route("**/api/tabs/*/terminal-capabilities", (route) =>
    route.fulfill({
      json: {
        tabId: "copy-tab",
        executionId: "recovery-execution",
        providerId: "codex",
        commandCapture: false,
      },
    }),
  );
  const input: string[] = [];
  let socket: WebSocketRoute;
  await page.routeWebSocket("**/ws/terminal/*", (connection) => {
    socket = connection;
    connection.onMessage((message) => {
      const event = JSON.parse(String(message));
      if (event.type === "input") input.push(event.data);
    });
  });
  await page.goto(
    `${browserUrl.replace("hardware.html", "terminal-copy.html")}${nativeFailure ? "?native=failed" : ""}`,
  );
  const pane = page.getByRole("region", { name: "Source pane", exact: true });
  await pane.evaluate((element) => {
    element.classList.add("pane-body");
    element.style.height = "600px";
  });
  const nativeWork = pane.getByRole("region", {
    name: "Native work for Codex",
  });
  if (nativeFailure) {
    await expect(nativeWork).toBeVisible();
    await expect(nativeWork.locator("details").first()).toHaveAttribute(
      "open",
      "",
    );
  }
  const recovery = page.getByRole("complementary", {
    name: "Workflow hardware recovery",
  });
  await expect(recovery).toContainText("Offline; waiting");
  await recovery.locator("summary").first().click();
  await recovery
    .getByRole("link", { name: original.requestId, exact: true })
    .click();
  const reconciliation = recovery.getByRole("region", {
    name: "Verified reconciliation",
    exact: true,
  });
  await expect(reconciliation).toContainText("Final retained diagnostic.");
  const bounds = await pane.evaluate((element) => {
    const pane = element.getBoundingClientRect();
    const recovery = element.querySelector("aside")!;
    const context =
      element.querySelector(".terminal-context-panels") ?? recovery;
    const terminal = element
      .querySelector(".terminal-panel")!
      .getBoundingClientRect();
    return {
      paneHeight: pane.height,
      recoveryHeight: recovery.getBoundingClientRect().height,
      recoveryClient: recovery.clientHeight,
      recoveryScroll: recovery.scrollHeight,
      contextHeight: context.getBoundingClientRect().height,
      contextClient: context.clientHeight,
      contextScroll: context.scrollHeight,
      terminalHeight: terminal.height,
      terminalBottom: terminal.bottom,
      paneBottom: pane.bottom,
      nativeHeight:
        element.querySelector(".codex-native-work")?.getBoundingClientRect()
          .height ?? 0,
    };
  });
  await info.attach("expanded-recovery-layout", {
    body: JSON.stringify(bounds),
    contentType: "application/json",
  });
  expect(bounds.contextHeight).toBeLessThanOrEqual(bounds.paneHeight / 2);
  expect(bounds.contextScroll).toBeGreaterThan(bounds.contextClient);
  expect(bounds.terminalHeight).toBeGreaterThanOrEqual(180);
  expect(bounds.terminalBottom).toBeLessThanOrEqual(bounds.paneBottom + 1);
  if (nativeFailure) {
    const finalNativeDiagnostic = nativeWork.getByText(
      "native-final-diagnostic",
      { exact: true },
    );
    await finalNativeDiagnostic.scrollIntoViewIfNeeded();
    await expect(finalNativeDiagnostic).toBeInViewport();
    await capture("workflow-expanded-native-diagnostics");
  }
  await recovery.focus();
  await page.keyboard.press("Control+End");
  await expect
    .poll(() =>
      recovery.evaluate((element) => {
        const output = element.querySelectorAll("pre");
        const text = output[output.length - 1].firstChild!;
        const diagnostic = "Final retained diagnostic.";
        const offset = text.textContent!.indexOf(diagnostic);
        const range = document.createRange();
        range.setStart(text, offset);
        range.setEnd(text, offset + diagnostic.length);
        const line = range.getBoundingClientRect();
        const context = element.closest(".terminal-context-panels") ?? element;
        const panel = context.getBoundingClientRect();
        return line.top >= panel.top && line.bottom <= panel.bottom;
      }),
    )
    .toBe(true);
  await capture("workflow-expanded-recovery-diagnostics");
  await page.locator(".terminal-panel").click();
  await page.keyboard.type("status");
  await expect.poll(() => input.join("")).toContain("status");
  socket!.send(
    JSON.stringify({ type: "data", data: "\r\nTerminal remains usable.\r\n" }),
  );
  await expect(page.locator(".xterm-rows")).toContainText(
    "Terminal remains usable.",
  );
  await capture("workflow-expanded-recovery-terminal");
}

test("stale item drafts stay on their original revision and held identity fields remain locked", async ({
  page,
}) => {
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await label(page, "Hardware name").fill("Draft name");
  await lab.mutate("hardware.items.update", {
    hardwareId: lab.ssh.id,
    expectedItemRevision: lab.ssh.revision,
    patch: { notes: "Changed elsewhere" },
  });
  await refresh(page);
  await expect(label(page, "Hardware name")).toHaveValue("Draft name");
  await expect(button(page, "Save hardware")).toBeDisabled();
  await expect(button(page, "Test connection")).toBeDisabled();
  await button(page, "Discard draft and load current item").click();
  await expect(label(page, "Notes for agents")).toHaveValue(
    "Changed elsewhere",
  );
  const item = (await lab.service.snapshot(operator)).items.find(
    (value) => value.item.id === lab.ssh.id,
  )!.item;
  await lab.mutate("hardware.reserve", {
    hardwareId: item.id,
    expectedItemRevision: item.revision,
    purpose: "Lock identity",
  });
  await refresh(page);
  await expect(label(page, "SSH host")).toBeDisabled();
  await expect(button(page, "Test connection")).toBeDisabled();
  await expect(label(page, "Physical resource group")).toBeDisabled();
  await expect(button(page, "Delete hardware")).toBeDisabled();
  await label(page, "Notes for agents").fill("Changed while reserved");
  await button(page, "Save hardware").click();
  await expect(page.locator(".hardware-notes")).toContainText(
    "Changed while reserved",
  );
  expect((await lab.service.snapshot(operator)).reservations).toHaveLength(1);
});

test("lost mutation responses require reconnect and receipt inspection without replay", async ({
  page,
}) => {
  let releaseObservation!: () => void;
  const observationGate = new Promise<void>((resolve) => {
    releaseObservation = resolve;
  });
  let observing = false;
  await page.route("**/api/hardware/state", async (route) => {
    observing = true;
    await observationGate;
    await route.continue();
  });
  await expect.poll(() => observing).toBe(true);
  await button(page, "Select Atlas SSH").click();
  await label(page, "Reservation purpose").fill("Lost response validation");
  let dispatched = 0;
  await page.route("**/api/hardware/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action !== "hardware.reserve") {
      await route.continue();
      return;
    }
    dispatched++;
    await route.fetch({
      url: route.request().url().replace("hardware.test", "127.0.0.1"),
    });
    await route.abort("connectionfailed");
  });
  await button(page, "Reserve hardware").click();
  await expect(page.getByRole("alert")).toContainText("OUTCOME_UNKNOWN");
  await expect(button(page, "Reconnect")).toBeEnabled();
  await expect(button(page, "Add hardware")).toBeDisabled();
  expect((await lab.service.snapshot(operator)).reservations).toHaveLength(1);
  const lateObservation = page.waitForResponse((response) =>
    response.url().endsWith("/api/hardware/state"),
  );
  releaseObservation();
  await lateObservation;
  await button(page, "Inspect original receipt").click();
  await expect(
    page.getByRole("article", { name: "Operation receipt" }),
  ).toContainText("succeeded");
  await expect(button(page, "Reconnect")).toBeEnabled();
  await button(page, "Reconnect").click();
  await expect(button(page, "Open access screen")).toBeEnabled();
  expect(dispatched).toBe(1);
  await expect(button(page, "Dismiss hardware error")).toHaveCount(0);
  await button(page, "Open access screen").click();
  await expect(button(page, "Run script")).toBeDisabled();
});

test("failed reads preserve inventory and never fabricate an empty writable state", async ({
  page,
}) => {
  await page.route("**/api/hardware/state", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        code: "SERVICE_UNAVAILABLE",
        message: "Fixture maintenance",
      }),
    }),
  );
  await button(page, "Refresh inventory").click();
  await expect(page.getByRole("alert")).toContainText("Fixture maintenance");
  await expect(button(page, "Select Atlas SSH")).toBeVisible();
  await expect(button(page, "Select Atlas SSH")).toBeDisabled();
  await expect(button(page, "Add hardware")).toBeDisabled();
  await page.unroute("**/api/hardware/state");
  await button(page, "Reconnect").click();
  await expect(button(page, "Select Atlas SSH")).toBeEnabled();
  await page.route("**/api/hardware/state", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ revision: 99 }),
    }),
  );
  await page.reload();
  await expect(page.getByRole("alert")).toContainText(
    "Hardware state is invalid",
  );
  await expect(button(page, "Add hardware")).toBeDisabled();
  await expect(
    page.getByText("Hardware inventory unavailable", { exact: true }),
  ).toBeVisible();
});

test("storage failure keeps evidence and reconciliation available while hardware effects stay blocked", async ({
  page,
}, info) => {
  await openAccess(page, "Atlas SSH");
  const original = (await lab.service.snapshot(operator)).reservations[0]!;
  const open = fs.open;
  let storageFull = true;
  fs.open = async (...args: Parameters<typeof fs.open>) => {
    const file = await open(...args);
    if (String(args[0]).includes("/.state-")) {
      const write = file.writeFile.bind(file);
      file.writeFile = async (
        ...writeArgs: Parameters<typeof file.writeFile>
      ) => {
        if (storageFull)
          throw Object.assign(new Error("Injected disk exhaustion"), {
            code: "ENOSPC",
          });
        return write(...writeArgs);
      };
    }
    return file;
  };
  try {
    await expect(
      lab.mutate("hardware.groups.create", { name: "Must not persist" }),
    ).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
    await button(page, "Refresh inventory").click();
    const recovery = page.getByRole("region", {
      name: "Hardware storage recovery",
    });
    await expect(recovery).toContainText("ENOSPC");
    await expect(page.locator(".hardware-content")).toHaveAttribute(
      "disabled",
      "",
    );
    await expect(button(page, "Add hardware")).toBeDisabled();
    await expect(button(page, "Run script")).toBeDisabled();
    await expect(button(page, "Reconcile storage")).toBeEnabled();
    await expect(button(page, "Download evidence")).toBeEnabled();
    const downloadPromise = page.waitForEvent("download");
    await button(page, "Download evidence").click();
    const download = await downloadPromise;
    const evidencePath = info.outputPath("hardware-storage-evidence.json");
    await download.saveAs(evidencePath);
    await info.attach("hardware-storage-evidence", {
      path: evidencePath,
      contentType: "application/json",
    });
    const evidence = JSON.parse(await fs.readFile(evidencePath, "utf8"));
    expect(evidence.readiness.recovery).toMatchObject({
      errno: "ENOSPC",
      durability: "unchanged",
      authorityReplaced: false,
    });
    expect(evidence.state.reservations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reservationId: original.reservationId,
          generation: original.generation,
        }),
      ]),
    );
    expect(evidence.state.receipts.length).toBeGreaterThan(0);
    expect(evidence.state.history.length).toBeGreaterThan(0);
    await recovery
      .getByText("Host recovery procedure", { exact: true })
      .click();
    await expect(recovery).toContainText(
      "Do not delete state.json or .writer-lock",
    );
    await screenshot(page, info, "hardware-storage-recovery");

    const beforeRecovery = lab.invocations.length;
    await button(page, "Reconcile storage").click();
    await expect(page.getByRole("alert")).toContainText("STORE_UNAVAILABLE");
    await expect(button(page, "Reconcile storage")).toBeEnabled();
    await expect(page.locator(".hardware-content")).toHaveAttribute(
      "disabled",
      "",
    );
    expect(lab.invocations).toHaveLength(beforeRecovery);

    storageFull = false;
    await button(page, "Refresh inventory").click();
    await expect(page.locator(".hardware-content")).toHaveAttribute(
      "disabled",
      "",
    );
    await button(page, "Reconcile storage").click();
    await expect(recovery).toHaveCount(0);
    await expect(page.locator(".hardware-content")).toBeEnabled();
    const reconciled = (await lab.service.snapshot(operator)).reservations[0]!;
    expect(reconciled).toMatchObject({
      reservationId: original.reservationId,
      generation: original.generation,
    });
    expect(lab.invocations).toHaveLength(beforeRecovery);
    await button(page, "Release hardware").click();
    await expect
      .poll(
        async () => (await lab.service.snapshot(operator)).reservations.length,
      )
      .toBe(0);
  } finally {
    fs.open = open;
  }
});

test("a retained panel exposes corrupt-startup recovery despite a lower server revision", async ({
  page,
}, info) => {
  const statePath = path.join(lab.root, "hardware", "state.json");
  const repairSource = await fs.readFile(statePath, "utf8");
  await lab.mutate("hardware.items.update", {
    hardwareId: lab.ssh.id,
    expectedItemRevision: lab.ssh.revision,
    patch: { name: "Retained Atlas SSH" },
  });
  for (let index = 0; index < 3; index++)
    await lab.mutate("hardware.groups.create", {
      name: `Later revision ${index}`,
    });
  await refresh(page);
  await expect(button(page, "Select Retained Atlas SSH")).toBeEnabled();
  const retainedRevision = (await lab.service.snapshot(operator)).revision;
  const serviceRoot = lab.root;
  await lab.service.dispose();
  await fs.writeFile(statePath, "{corrupt-state");
  lab = new HardwareBrowserService(serviceRoot, sshPasswords);
  await expect(lab.service.init()).rejects.toMatchObject({
    code: "STORE_UNAVAILABLE",
  });
  expect(await lab.service.snapshot(operator)).toMatchObject({
    revision: 0,
    readiness: { state: "unavailable" },
  });

  await button(page, "Refresh inventory").click();
  const recovery = page.getByRole("region", {
    name: "Hardware storage recovery",
  });
  await expect(recovery).toContainText("state_validate");
  await expect(button(page, "Select Retained Atlas SSH")).toBeVisible();
  await expect(button(page, "Select Retained Atlas SSH")).toBeDisabled();
  await expect(button(page, "Add hardware")).toBeDisabled();
  await expect(page.locator(".hardware-content")).toHaveAttribute(
    "disabled",
    "",
  );
  await expect(page.locator(".hardware-footer")).toContainText(
    `Retained inventory · revision ${retainedRevision}`,
  );
  await expect(button(page, "Inspect diagnostics")).toBeEnabled();
  await expect(button(page, "Reconcile storage")).toBeEnabled();
  const downloadPromise = page.waitForEvent("download");
  await button(page, "Download evidence").click();
  const download = await downloadPromise;
  const evidencePath = info.outputPath("corrupt-startup-evidence.json");
  await download.saveAs(evidencePath);
  await info.attach("corrupt-startup-evidence", {
    path: evidencePath,
    contentType: "application/json",
  });
  expect(JSON.parse(await fs.readFile(evidencePath, "utf8"))).toMatchObject({
    lastConfirmedState: false,
    state: { revision: 0, items: [] },
    readiness: { state: "unavailable", recovery: { phase: "state_validate" } },
  });
  await screenshot(page, info, "retained-panel-corrupt-startup");
  await button(page, "Reconcile storage").click();
  await expect(page.getByRole("alert")).toContainText("STORE_UNAVAILABLE");
  await expect(button(page, "Reconcile storage")).toBeEnabled();
  await button(page, "Refresh inventory").click();
  await expect(recovery).toBeVisible();
  await expect(button(page, "Select Retained Atlas SSH")).toBeDisabled();

  await fs.writeFile(statePath, repairSource);
  await button(page, "Refresh inventory").click();
  await expect(recovery).toBeVisible();
  await expect(button(page, "Add hardware")).toBeDisabled();
  await button(page, "Reconcile storage").click();
  await expect(recovery).toHaveCount(0);
  const recovered = await lab.service.snapshot(operator);
  expect(recovered.readiness.state).toBe("ready");
  expect(recovered.revision).toBeLessThan(retainedRevision);
  await expect(button(page, "Select Atlas SSH")).toBeEnabled();
  await expect(button(page, "Select Retained Atlas SSH")).toHaveCount(0);
  await expect(page.locator(".hardware-footer")).toContainText(
    `Current snapshot · revision ${recovered.revision}`,
  );
  expect(lab.invocations).toHaveLength(0);
});

test("a stale ready reconciliation cannot supersede a newer unavailable snapshot", async ({
  page,
}, info) => {
  const serviceRoot = lab.root;
  const statePath = path.join(serviceRoot, "hardware", "state.json");
  const repairSource = await fs.readFile(statePath, "utf8");
  const retainedRevision = (await lab.service.snapshot(operator)).revision;
  await lab.service.dispose();
  await fs.writeFile(statePath, "{corrupt-state");
  lab = new HardwareBrowserService(serviceRoot, sshPasswords);
  await expect(lab.service.init()).rejects.toMatchObject({
    code: "STORE_UNAVAILABLE",
  });
  await button(page, "Refresh inventory").click();
  const recovery = page.getByRole("region", {
    name: "Hardware storage recovery",
  });
  await expect(recovery).toBeVisible();
  await fs.writeFile(statePath, repairSource);

  let releaseResponse!: () => void;
  const heldResponse = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  let capturedResponse!: () => void;
  const captured = new Promise<void>((resolve) => {
    capturedResponse = resolve;
  });
  let delayed = false;
  await page.route("**/api/hardware/actions", async (route) => {
    if (
      route.request().postDataJSON().action !== "hardware.reconcile" ||
      delayed
    ) {
      await route.continue();
      return;
    }
    delayed = true;
    const response = await route.fetch({
      url: route.request().url().replace("hardware.test", "127.0.0.1"),
    });
    const body = await response.json();
    expect(body.result.readiness.state).toBe("ready");
    expect(body.result.revision).toBeGreaterThan(retainedRevision);
    const evidencePath = info.outputPath("stale-ready-response.json");
    await fs.writeFile(evidencePath, JSON.stringify(body, null, 2));
    await info.attach("stale-ready-response", {
      path: evidencePath,
      contentType: "application/json",
    });
    capturedResponse();
    await heldResponse;
    await route.fulfill({ response });
  });
  try {
    await button(page, "Reconcile storage").click();
    await captured;
    await lab.service.dispose();
    await fs.writeFile(statePath, "{corrupt-again");
    lab = new HardwareBrowserService(serviceRoot, sshPasswords);
    await expect(lab.service.init()).rejects.toMatchObject({
      code: "STORE_UNAVAILABLE",
    });
    await page.waitForResponse(
      async (response) =>
        response.url().endsWith("/api/hardware/state") &&
        response.status() === 200 &&
        (await response.json()).revision === 0,
    );
    await expect(recovery).toBeVisible();
    const oldResponse = page.waitForResponse((response) =>
      response.url().endsWith("/api/hardware/actions"),
    );
    releaseResponse();
    await oldResponse;
    await expect(button(page, "Refresh inventory")).toBeEnabled();
    expect(await recovery.isVisible()).toBe(true);
    await expect(button(page, "Add hardware")).toBeDisabled();
    await expect(button(page, "Select Atlas SSH")).toBeDisabled();
    await expect(button(page, "Reconcile storage")).toBeEnabled();
    await screenshot(page, info, "stale-ready-response-rejected");
    await fs.writeFile(statePath, repairSource);
    await button(page, "Reconcile storage").click();
    await expect(recovery).toHaveCount(0);
    await expect(button(page, "Select Atlas SSH")).toBeEnabled();
  } finally {
    releaseResponse();
  }
});

test("an external catalog reference cannot be deleted through the UI", async ({
  page,
}) => {
  await button(page, "Tags & types").click();
  await button(page, "Edit tag ARM64").click();
  await button(page, "Delete tag").click();
  await button(page, "Confirm deletion").click();
  await expect(page.getByRole("alert")).toContainText("IN_USE");
  await button(page, "Cancel").click();
  await button(page, "Inspect original receipt").click();
  await expect(page.getByRole("alert")).toContainText(
    "No receipt is recorded for this request.",
  );
  expect(
    (await lab.service.snapshot(operator)).tags.some(
      (tag) => tag.label === "ARM64",
    ),
  ).toBe(true);
  await button(page, "Dismiss hardware error").click();
});

test("AI helper readiness explains relaunch needs and only opens available owners", async ({
  page,
}) => {
  agentReadiness = [
    {
      tabId: "fixture-claude",
      providerId: "claude",
      executionId: "execution-1",
      state: "relaunch_required",
      reason: "Existing process has no Hardware helper environment.",
    },
    {
      tabId: "removed-tab",
      providerId: "codex",
      state: "unavailable",
      reason: "Execution identity is unavailable.",
    },
    {
      tabId: "ready-tab",
      providerId: "codex",
      executionId: "ready-1",
      state: "ready",
    },
  ];
  await refresh(page);
  await page
    .getByText("2 AI executions need Hardware attention", { exact: true })
    .click();
  const readiness = page.locator(".hardware-agent-readiness");
  await expect(readiness).toContainText(
    "Existing process has no Hardware helper environment.",
  );
  await expect(readiness).toContainText("Relaunch required");
  await expect(
    readiness.getByRole("button", { name: "Open owner", exact: true }).nth(1),
  ).toBeDisabled();
  await readiness
    .getByRole("button", { name: "Open owner", exact: true })
    .first()
    .click();
  await expect(page.locator("output")).toHaveText(
    "Opened owner: fixture-claude",
  );
  await expect(button(page, "Add hardware")).toBeEnabled();
  agentReadiness = [];
  await refresh(page);
  await expect(readiness).toHaveCount(0);
});

test("checking holds show exact targets and stale force-release dialogs cannot clear replacement claims", async ({
  page,
}) => {
  const definitionId = lab.ssh.statuses[0]!.definitionId;
  await lab.mutate("hardware.items.update", {
    hardwareId: lab.ssh.id,
    expectedItemRevision: lab.ssh.revision,
    patch: {
      statuses: [
        {
          revision: 2,
          definitionId,
          source: "command",
          script: {
            source: "while [ ! -f check-finish ]; do sleep 0.02; done; true",
            cwd: lab.root,
            timeoutMs: 10000,
            maxOutputBytes: 4096,
            credentialRefIds: [],
          },
          maxAgeMs: 60000,
          intervalMs: null,
        },
      ],
    },
  });
  await refresh(page);
  await button(page, "Select Atlas SSH").click();
  await button(page, "Refresh statuses").click();
  await expect
    .poll(async () => (await lab.service.snapshot(operator)).checkHolds.length)
    .toBe(1);
  await expect(button(page, "Reserve hardware")).toBeDisabled();
  await button(page, "Statuses & hooks").click();
  await expect(
    page.locator(".hardware-panel").getByRole("status"),
  ).toContainText("Status check is running");
  await expect(label(page, "Up source")).toBeDisabled();
  await expect(button(page, "Save configuration")).toBeDisabled();
  const checking = (await lab.service.snapshot(operator)).checkHolds[0]!;
  await button(page, "Inspect hold").click();
  await expect(
    page.getByRole("region", { name: "Hold details", exact: true }),
  ).toContainText(checking.runId);
  await expect(
    page.getByRole("cell", { name: "System check", exact: true }),
  ).toBeVisible();
  await button(page, "Force release…").click();
  await label(page, "Force release reason").fill(
    "Inspect completed check before override",
  );
  const oldHold = (await lab.service.snapshot(operator)).checkHolds[0]!;
  await expect(page.getByRole("dialog")).toContainText(oldHold.runId);
  await fs.writeFile(path.join(lab.root, "check-finish"), "done");
  await expect(page.getByRole("dialog")).toContainText("This hold changed.");
  await expect(button(page, "Confirm force release")).toBeDisabled();
  await button(page, "Cancel override").click();
  await button(page, "Inventory").click();
  await reserve(page, "Atlas SSH");
  await button(page, "Reservations").click();
  await label(page, "Reservation state filter").selectOption("active");
  await button(page, "Details").click();
  await button(page, "Force release…").click();
  await label(page, "Force release reason").fill(
    "Operator completed local validation",
  );
  await expect(
    label(page, "I accept unresolved external activity."),
  ).toHaveCount(0);
  await button(page, "Confirm force release").click();
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).reservations.length,
    )
    .toBe(0);
});

test("preparation and release remain visibly held until their Bash hooks complete", async ({
  page,
}) => {
  await lab.mutate("hardware.items.update", {
    hardwareId: lab.ssh.id,
    expectedItemRevision: lab.ssh.revision,
    patch: {
      hooks: {
        beforeReserve: {
          source: "while [ ! -f prepare-finish ]; do sleep 0.02; done",
          cwd: lab.root,
          timeoutMs: 10000,
          maxOutputBytes: 4096,
          credentialRefIds: [],
        },
        onRelease: {
          source: "while [ ! -f release-finish ]; do sleep 0.02; done",
          cwd: lab.root,
          timeoutMs: 10000,
          maxOutputBytes: 4096,
          credentialRefIds: [],
        },
      },
    },
  });
  await refresh(page);
  await button(page, "Select Atlas SSH").click();
  await label(page, "Reservation purpose").fill(
    "Wait for controlled preparation",
  );
  await button(page, "Reserve hardware").click();
  await expect(
    page.locator(".hardware-badge.state-preparing").first(),
  ).toBeVisible();
  await expect(button(page, "Open access screen")).toBeDisabled();
  await button(page, "Statuses & hooks").click();
  await expect(
    page.locator(".hardware-panel").getByRole("status"),
  ).toContainText("Reservation preparation is running");
  await button(page, "Inspect hold").click();
  await expect(button(page, "Release own reservation")).toBeDisabled();
  await fs.writeFile(path.join(lab.root, "prepare-finish"), "done");
  await label(page, "Reservation state filter").selectOption("active");
  await expect(button(page, "Release own reservation")).toBeEnabled();
  await button(page, "Release own reservation").click();
  await button(page, "Statuses & hooks").click();
  await expect(
    page.locator(".hardware-panel").getByRole("status"),
  ).toContainText("Reservation release is running");
  await expect(button(page, "Save configuration")).toBeDisabled();
  await fs.writeFile(path.join(lab.root, "release-finish"), "done");
  await expect
    .poll(
      async () => (await lab.service.snapshot(operator)).reservations.length,
    )
    .toBe(0);
  await expect(button(page, "Save configuration")).toBeEnabled();
});

test("shared group aliases open the originally reserved type and never issue mismatched access operations", async ({
  page,
}) => {
  await lab.mutate("hardware.items.update", {
    hardwareId: lab.uart.id,
    expectedItemRevision: lab.uart.revision,
    patch: { physicalResourceId: lab.ssh.physicalResourceId },
  });
  await refresh(page);
  await reserve(page, "Atlas SSH");
  await button(page, "Close item details").click();
  await button(page, "Select Orion UART").click();
  await expect(page.locator(".hardware-inspector")).toContainText(
    "This group is held through Atlas SSH.",
  );
  await button(page, "Open access screen").click();
  await expect(
    page.getByRole("heading", { name: "Atlas SSH / SSH", exact: true }),
  ).toBeVisible();
  await expect(button(page, "Read bytes")).toHaveCount(0);
  await button(page, "Open access").click();
  await expect(button(page, "Run script")).toBeEnabled();
  await label(page, "Remote Bash script").fill("uname -m");
  await button(page, "Run script").click();
  await expect
    .poll(() => lab.invocations.map((value) => value.operationId))
    .toEqual(["ssh.exec"]);
});

test("review: deleting the selected status definition reconciles Inventory without a crash or stale filter", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const definition = (
    await lab.service.snapshot(operator)
  ).statusDefinitions.find((value) => value.label === "Health")!;
  await page
    .getByText("Capability and status filters", { exact: true })
    .click();
  await label(page, "Filter status").selectOption(definition.id);
  await expect(label(page, "Filter status value")).toHaveValue("ready");
  await lab.mutate("hardware.statuses.delete", {
    id: definition.id,
    expectedRevision: definition.revision,
  });
  await button(page, "Refresh inventory").click();
  await page.waitForFunction(
    () =>
      !document.querySelector(".hardware-panel") ||
      (
        document.querySelector(
          '[aria-label="Filter status"]',
        ) as HTMLSelectElement | null
      )?.value === "",
  );
  expect(errors).toEqual([]);
  await expect(label(page, "Filter status")).toHaveValue("");
  await expect(label(page, "Filter status value")).toHaveCount(0);
  await expect(button(page, "Select Atlas SSH")).toBeVisible();
  await expect(button(page, "Select Orion UART")).toBeVisible();
  await label(page, "Find hardware").fill("Orion");
  await expect(button(page, "Select Orion UART")).toBeVisible();
});

test("review: editing existing hardware creates and assigns a new group in one revision-guarded update", async ({
  page,
}) => {
  const before = await lab.service.snapshot(operator);
  const writes: Array<{ action: string; input: Record<string, unknown> }> = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/hardware/actions")
    )
      writes.push(request.postDataJSON());
  });
  await button(page, "Select Atlas SSH").click();
  await button(page, "Edit hardware").click();
  await label(page, "Physical resource group").selectOption("");
  await label(page, "New group name").fill("Dedicated Atlas");
  const response = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/hardware/actions") &&
      response.request().postDataJSON().action === "hardware.items.update",
  );
  await button(page, "Save hardware").click();
  expect(await (await response).json()).toMatchObject({
    result: { receipt: { state: "succeeded" } },
  });
  await expect(button(page, "Select Atlas SSH")).toBeVisible();
  const after = await lab.service.snapshot(operator);
  const group = after.groups.find((value) => value.name === "Dedicated Atlas")!;
  const item = after.items.find((value) => value.item.id === lab.ssh.id)!.item;
  expect(after.groups).toHaveLength(before.groups.length + 1);
  expect(group.id).not.toBe(lab.ssh.physicalResourceId);
  expect(item).toMatchObject({
    physicalResourceId: group.id,
    revision: lab.ssh.revision + 1,
  });
  expect(
    after.groups.some((value) => value.id === lab.ssh.physicalResourceId),
  ).toBe(true);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    action: "hardware.items.update",
    input: {
      hardwareId: lab.ssh.id,
      expectedItemRevision: lab.ssh.revision,
      newGroupName: "Dedicated Atlas",
    },
  });
  expect(writes[0]!.input.patch).not.toHaveProperty("physicalResourceId");
});

test("review: inspected lost SSH invoke receipts replace the older result in Access without replay", async ({
  page,
}) => {
  await openAccess(page, "Atlas SSH");
  await label(page, "Remote Bash script").fill("exit 7");
  await button(page, "Run script").click();
  const receipt = page.getByRole("article", { name: "Operation receipt" });
  await expect(receipt).toContainText('"exitCode": 7');
  const previousId = await receipt.locator("header code").textContent();
  let finishInvoke!: () => void;
  lab.invokeGate = new Promise<void>((resolve) => {
    finishInvoke = resolve;
  });
  let lostRequestId = "";
  let dispatched = 0;
  await page.route("**/api/hardware/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (
      body.action !== "hardware.access.invoke" ||
      body.input.input.script !== "uname -m"
    ) {
      await route.continue();
      return;
    }
    lostRequestId = body.input.requestId;
    dispatched++;
    const response = await route.fetch({
      url: route.request().url().replace("hardware.test", "127.0.0.1"),
    });
    const result = await response.json();
    const pending = await lab.service.snapshot(operator);
    await expect(page.locator(".hardware-footer")).toContainText(
      `revision ${pending.revision}`,
    );
    finishInvoke();
    await lab.settled(result.result.receipt);
    await route.abort("connectionfailed");
  });
  await label(page, "Remote Bash script").fill("uname -m");
  await button(page, "Run script").click();
  await expect(page.getByRole("alert")).toContainText("OUTCOME_UNKNOWN");
  await expect(receipt).toHaveCount(0);
  await button(page, "Inspect original receipt").click();
  await expect(receipt.locator("header code")).toHaveText(lostRequestId);
  await expect(receipt).toContainText('"exitCode": 0');
  await expect(receipt).toContainText("aarch64");
  await expect(receipt).not.toContainText(previousId!);
  expect(dispatched).toBe(1);
  expect(lab.invocations).toHaveLength(2);
  await button(page, "Reconnect").click();
  await expect(button(page, "Run script")).toBeEnabled();
  await label(page, "Remote Bash script").fill("exit 7");
  await button(page, "Run script").click();
  await expect(receipt).toContainText('"exitCode": 7');
  await expect(receipt.locator("header code")).not.toHaveText(lostRequestId);
  expect(dispatched).toBe(1);
  expect(lab.invocations).toHaveLength(3);
});

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { TabContextService } from "../context/TabContextService.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import { buildServer, type AppServices } from "../server.js";
import { loadConfig } from "../config.js";

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-purpose-route-"),
  );
  const config = loadConfig({
    CLOUDX_DATA_DIR: root,
    CLOUDX_ALLOWED_ROOTS: root,
    CLOUDX_HOST: "127.0.0.1",
  });
  config.trustedOrigins = ["http://localhost"];
  config.webDistDir = path.join(root, "missing-web");
  const file = path.join(root, "agent-accounts.json");
  const account = {
    id: "explicit-account",
    providerId: "codex" as const,
    label: "Selected account",
    kind: "subscription" as const,
    isDefault: true,
    createdAt: "synthetic",
  };
  await fs.writeFile(
    file,
    JSON.stringify({ version: 1, accounts: [account], importedProviders: [] }),
  );
  const accounts = new AgentAccountStore(
    root,
    {},
    {
      conversationContextAuthority: {
        inspect: async () => ({
          accountId: account.id,
          principalId: "controlled-principal",
          credentialRevision: "controlled-credential",
          sourceId: "controlled-source",
          sourceRevision: "controlled-source-revision",
          nativePolicyRevision: "controlled-policy",
          meaning: {
            principalId: "controlled-principal",
            sourceId: "controlled-source",
            dataAccess: "codex-recent-conversations",
          },
          summary: [
            "Read recent conversation metadata from the selected source.",
          ],
          signal: new AbortController().signal,
          assertCurrent() {},
        }),
      },
    },
  );
  const plugins = new PluginRegistry();
  const pathPolicy = new PathPolicy([root]);
  const sessions = new SessionStore(
    plugins,
    pathPolicy,
    new TabContextService(path.join(root, "contexts")),
  );
  const app = await buildServer(config, {
    plugins,
    sessions,
    pathPolicy,
    agentAccounts: accounts,
    voice: {},
    asr: {},
  } as unknown as AppServices);
  const url = `/api/agent-accounts/${account.id}/conversation-context`;
  return {
    root,
    file,
    app,
    accounts,
    url,
    cleanup: async () => {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

it("B1 dedicated purpose route requires the explicit trusted browser origin", async () => {
  const f = await fixture();
  try {
    const before = await fs.readFile(f.file, "utf8");
    for (const headers of [{}, { origin: "http://untrusted.example" }]) {
      const response = await f.app.inject({
        method: "PUT",
        url: f.url,
        headers,
        payload: {
          accountId: "explicit-account",
          purpose: "conversation-context",
          decision: "allow",
          expectedView: "invented",
        },
      });
      expect(response.statusCode).toBe(403);
    }
    expect(await fs.readFile(f.file, "utf8")).toBe(before);
  } finally {
    await f.cleanup();
  }
});

it("B1 dedicated purpose route rejects retargeting, raw authority fields and missing installation authority", async () => {
  const f = await fixture();
  try {
    const read = await f.app.inject({ method: "GET", url: f.url });
    expect(read.statusCode).toBe(200);
    expect(read.headers["cache-control"]).toBe("no-store");
    const view = read.json();
    const body = {
      accountId: "explicit-account",
      purpose: "conversation-context",
      decision: "allow",
      expectedView: view.viewRevision,
    };
    for (const payload of [
      { ...body, accountId: "other-account" },
      { ...body, runtimeId: "ui-chosen-runtime" },
    ]) {
      expect(
        (
          await f.app.inject({
            method: "PUT",
            url: f.url,
            headers: { origin: "http://localhost" },
            payload,
          })
        ).statusCode,
      ).toBe(400);
    }
    const confirmed = await f.app.inject({
      method: "PUT",
      url: f.url,
      headers: { origin: "http://localhost" },
      payload: body,
    });
    expect(confirmed.statusCode).toBe(409);
    expect(confirmed.json().message).toMatch(/original installation owner/i);
    expect(
      JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0],
    ).not.toHaveProperty("conversationContextPermission");
    const stale = await f.app.inject({
      method: "PUT",
      url: f.url,
      headers: { origin: "http://localhost" },
      payload: body,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.body).toMatch(/installation owner/i);
  } finally {
    await f.cleanup();
  }
});

it("B1 generic agent, Forge, voice and automation hooks do not issue purpose permission", async () => {
  const f = await fixture();
  try {
    const before = await fs.readFile(f.file, "utf8");
    for (const hook of [
      "agent-accounts.conversation-context",
      "agent-accounts.allow-context",
      "voice.conversation-context",
      "forge.conversation-context",
      "automation.conversation-context",
    ]) {
      const response = await f.app.inject({
        method: "POST",
        url: `/api/hooks/${hook}`,
        headers: { origin: "http://localhost" },
        payload: {
          input: {
            accountId: "explicit-account",
            purpose: "conversation-context",
            decision: "allow",
          },
        },
      });
      expect(response.statusCode).not.toBe(200);
    }
    expect(await fs.readFile(f.file, "utf8")).toBe(before);
  } finally {
    await f.cleanup();
  }
});

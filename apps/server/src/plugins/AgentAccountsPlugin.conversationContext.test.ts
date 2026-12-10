import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { CreatePluginSessionInput } from "@cloudx/plugin-api";
import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import type { TerminalExit } from "../terminal/TerminalSupervisor.js";
import { AgentAccountsPlugin } from "./AgentAccountsPlugin.js";

it("B1 keeps native login exit unresolved instead of treating successful status as credential authority", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-login-purpose-"),
  );
  const account = {
    id: "explicit-account",
    providerId: "codex" as const,
    label: "Selected",
    kind: "subscription" as const,
    isDefault: true,
    createdAt: "synthetic",
  };
  await fs.writeFile(
    path.join(root, "agent-accounts.json"),
    JSON.stringify({
      version: 1,
      accounts: [account],
      importedProviders: ["codex", "claude"],
    }),
  );
  const accounts = new AgentAccountStore(root, {
    HOME: root,
    SHELL: "/bin/sh",
    CLOUDX_ASSISTANT_BIN: "/synthetic/codex",
  });
  const invalidated = vi.spyOn(accounts, "invalidateConversationContext");
  const verify = vi
    .spyOn(accounts, "verify")
    .mockResolvedValue({ ...account, loggedIn: true });
  const exits: Array<(event: TerminalExit) => void> = [];
  const terminal = {
    onData: () => () => {},
    onExit: (listener: (event: TerminalExit) => void) => {
      exits.push(listener);
      return () => {};
    },
    write() {},
    resize() {},
    kill() {},
    terminate: async () => {},
  };
  const spawn = vi.fn(async () => {
    expect(invalidated).toHaveBeenCalled();
    return terminal;
  });
  const plugin = new AgentAccountsPlugin(accounts, { spawn });
  try {
    const input: CreatePluginSessionInput = {
      tab: {
        id: "login-tab",
        pluginId: plugin.id,
        title: "Login",
        status: "running",
        cwd: root,
        contextPath: path.join(root, "context"),
        createdAt: "synthetic",
        updatedAt: "synthetic",
        indicator: { color: "green", label: "Running", updatedAt: "synthetic" },
      },
      cwd: root,
      controls: { setTabIndicator() {}, closeTab() {} },
      initialInput: { accountId: account.id },
    };
    const session = await plugin.createSession(input);
    const beforeExit = invalidated.mock.calls.length;
    exits[0]!({ exitCode: 0 });
    expect(invalidated).toHaveBeenCalledTimes(beforeExit + 1);
    expect(invalidated.mock.calls.at(-1)?.[1]).toBeInstanceOf(Error);
    await session.terminate!();
    expect(verify).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    expect(
      (await accounts.conversationContextView(account.id)).blockedReason,
    ).toMatch(/B1|credential|native.policy/i);
    expect(
      JSON.parse(
        await fs.readFile(path.join(root, "agent-accounts.json"), "utf8"),
      ).accounts[0],
    ).not.toHaveProperty("conversationContextPermission");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

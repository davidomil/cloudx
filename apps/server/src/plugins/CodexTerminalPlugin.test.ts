import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "smol-toml";
import { Terminal } from "@xterm/headless";

import { CODEX_REASONING_EFFORTS, type TabIndicatorUpdate, type WorkspaceTab } from "@cloudx/shared";
import { PluginSessionNotStartedError, PluginSessionOwnershipError } from "@cloudx/plugin-api";

import { CLOUDX_CODEX_DEFAULT_ARGS, CODEX_CLOSE_ON_EXIT_GRACE_MS, CODEX_TERMINAL_ACTIONS, CodexTerminalPlugin, CodexTerminalSession, DEFAULT_TERMINAL_REPLAY_BYTES, TERMINAL_ACTIONS, TerminalIntegrationParser, buildCodexLaunchArgs, materializeCodexTemplate } from "./CodexTerminalPlugin.js";
import { codexResumeInput } from "../agents/resumeInput.js";
import type { TerminalProcess, TerminalProcessFactory } from "../terminal/TerminalProcess.js";
import type { TerminalExit } from "../terminal/TerminalSupervisor.js";
import type { TerminalScreenSnapshot } from "../terminal/TerminalScreen.js";
import { CodexStateSources } from "./CodexStateSources.js";
import { hardwareLaunchEnv } from "../hardware/AgentHardwareContext.js";
import { CodexConversationRecovery } from "./CodexConversationRecovery.js";
import { CodexConversationForks } from "./CodexConversationForks.js";
import { codexNativeWorkPath } from "./CodexNativeWork.js";
import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { readCodexLaunchPreferences, writeCodexLaunchPreferences, type CodexLaunchPreferences } from "./CodexLaunchPreferences.js";
import { ForgeExecutionRecovery } from "../forge/ForgeExecution.js";
import { ArtifactStore } from "../../../../scripts/release/artifact-store.mjs";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { InstallationOwner } from "../../../../scripts/release/release-owner.mjs";

class FakeTerminalProcess implements TerminalProcess {
  written = "";
  killed = false;
  readonly resizes: Array<[cols: number, rows: number]> = [];
  private readonly dataListeners = new Set<(data: string) => void>();
  private exitListener: ((event: TerminalExit) => void) | undefined;

  onData(listener: (data: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: (event: TerminalExit) => void): () => void {
    this.exitListener = listener;
    return () => {
      this.exitListener = undefined;
    };
  }

  write(data: string): void {
    this.written += data;
  }

  resize(cols: number, rows: number): void {
    this.resizes.push([cols, rows]);
  }

  kill(): void {
    this.killed = true;
    this.exitListener?.({ exitCode: 130 });
  }

  async terminate(): Promise<void> { this.kill(); }

  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  exit(exitCode: number, reason?: "broker-shutdown", signal?: number): void {
    this.exitListener?.({ exitCode, ...(reason ? { reason } : {}), ...(signal ? { signal } : {}) });
  }
}

class CapturingFactory implements TerminalProcessFactory {
  spawns = 0;
  command: string | undefined;
  args: string[] | undefined;
  env: NodeJS.ProcessEnv | undefined;
  process: FakeTerminalProcess | undefined;

  bridgeLaunch(): { command: string; serverArgs: string[]; tuiArgs: string[]; selection: { tabId: string; executionId: string; receiptPath: string }; workHealth: { expectedThreadId?: string; recovery?: boolean; previousError?: unknown }; permissions: { yoloMode: boolean; additionalWritableRoots: string[] } } {
    const command = this.args!.at(-1)!;
    return JSON.parse(command.slice(command.indexOf("'{") + 1, -1).replaceAll("'\\''", "'"));
  }

  async spawn(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }): Promise<TerminalProcess> {
    this.spawns += 1;
    this.command = command;
    this.args = args;
    this.env = options.env;
    this.process = new FakeTerminalProcess();
    return this.process;
  }
}

const tab: WorkspaceTab = {
  id: "tab-1",
  pluginId: "codex-terminal",
  title: "Test",
  cwd: "/tmp",
  status: "running",
  indicator: { color: "green", label: "OK", updatedAt: new Date(0).toISOString() },
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString()
};

describe("CodexTerminalPlugin", () => {
  it("owns configuration and provider probes before the final terminal dispatch", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const binary = path.join(root, "codex-fixture");
      await fs.writeFile(binary, '#!/bin/sh\nprintf "codex-cli 0.116.0\\n"\n', { mode: 0o755 });
      await fs.writeFile(path.join(home, "config.toml"), '[features]\nghost_commit = true\n');
      vi.stubEnv("CLOUDX_ASSISTANT_BIN", binary);
      const recovery = new ForgeExecutionRecovery(path.join(root, "data"));
      const executions: Awaited<ReturnType<ForgeExecutionRecovery["prepare"]>>[] = [];
      const order: string[] = [];
      await plugin.createSession({
        tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() },
        prepareExecution: async () => {
          expect(factory.spawns).toBe(0);
          order.push("probe");
          const execution = await recovery.prepare();
          executions.push(execution);
          return execution;
        },
        prepareAgentSession: async () => { order.push("conversation"); return "01a08470-d118-7b72-b1df-439e72e5c744"; },
        prepareTerminalExecution: async () => { order.push("terminal"); return recovery.prepare(); },
      });
      expect(order).toEqual(["probe", "conversation", "probe", "terminal"]);
      expect(factory.spawns).toBe(1);
      for (const execution of executions) await recovery.assertEnded(execution);
    });
  });

  it("preserves uncertain configuration-probe ownership without dispatching the terminal", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      await fs.writeFile(path.join(home, "config.toml"), '[features]\nghost_commit = true\n');
      const failure = new PluginSessionOwnershipError("Configuration probe ownership is unresolved.");
      await expect(plugin.createSession({
        tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() },
        prepareExecution: async () => { throw failure; },
      })).rejects.toBe(failure);
      expect(factory.spawns).toBe(0);
    });
  });

  it("launches each Codex execution with its own Hardware helper context and enforces it through the login shell", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const runtimeContext = { pluginRuntime: { hardware: { directory: path.join(root, "hardware-agent"), helperPath: path.join(root, "hardware-helper.mjs") } } };
      const controls = { setTabIndicator: vi.fn(), closeTab: vi.fn(), setRestoreInput: vi.fn() };
      const first = await plugin.createSession({ tab, cwd: root, runtimeContext, controls });
      const firstId = first.restoreInput?.()?.codexExecutionId as string;
      const firstPath = hardwareLaunchEnv(runtimeContext, firstId).CLOUDX_HARDWARE_CONTEXT;
      expect(factory.env).toMatchObject(hardwareLaunchEnv(runtimeContext, firstId));
      expect(factory.env?.CLOUDX_ENFORCED_CLOUDX_HARDWARE_CONTEXT).toBe(firstPath);
      first.stop?.();
      const second = await plugin.createSession({ tab, cwd: root, runtimeContext, controls });
      const secondId = second.restoreInput?.()?.codexExecutionId as string;
      expect(secondId).not.toBe(firstId);
      expect(factory.env).toMatchObject(hardwareLaunchEnv(runtimeContext, secondId));
      expect(factory.env?.CLOUDX_HARDWARE_CONTEXT).not.toBe(firstPath);
      second.stop?.();
    });
  });

  it("provides source-grounded writing and its resources without a personality template", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      vi.stubEnv("CLOUDX_PERSONALITY_TEMPLATE_ID", undefined);
      await plugin.createSession({
        tab, cwd: root,
        controls: { setTabIndicator: () => undefined, closeTab: () => undefined }
      });

      expect(factory.env?.CLOUDX_PERSONALITY_TEMPLATE_ID).toBeUndefined();
      const surfaceDir = path.join(factory.env!.CODEX_HOME!, "skills", "cloudx-system", "source-grounded-writing");
      const skillDir = path.join(factory.env!.CLOUDX_RULES_SKILLS_DIR!, "system-skills", "source-grounded-writing");
      const config = parse(await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8"));
      expect(config.skills).toMatchObject({
        config: expect.arrayContaining([{ path: path.join(surfaceDir, "SKILL.md"), enabled: true }])
      });
      const surface = await fs.readFile(path.join(surfaceDir, "SKILL.md"), "utf8");
      expect(surface).toContain(`Read the original instructions at ${JSON.stringify(path.join(skillDir, "SKILL.md"))}`);
      expect(surface).toContain(`against ${JSON.stringify(skillDir)}`);
      const instructions = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8");
      expect(instructions).toContain('name: "source-grounded-writing"');
      expect(instructions).toContain("references/evidence-policy.md");
      expect(instructions).toContain("scripts/compile_doc.py");
      const schema = JSON.parse(await fs.readFile(path.join(skillDir, "references", "intermediate-schema.json"), "utf8"));
      expect(schema.properties.schema_version).toEqual({ const: 2 });
      for (const resource of [
        "README.md", "requirements.txt", "package.json", "package-lock.json",
        "scripts/compile_doc.py", "scripts/sgw_common.py", "scripts/render_visual.mjs",
        "references/evidence-policy.md", "assets/quarto/source-grounded.css", "assets/fixtures/minimal-ir.json"
      ]) {
        expect((await fs.stat(path.join(skillDir, resource))).isFile()).toBe(true);
      }
      await expect(fs.stat(path.join(skillDir, ".venv"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(path.join(skillDir, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("enables the built-in once when a saved template still selects an existing user copy", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const dataDir = path.join(root, "data");
      await seedSkill(dataDir, "source-grounded-writing", "User Writer", "Local writing skill.", "Preserve this local workflow.");
      const userSkill = path.join(dataDir, "rules-skills", "skills", "source-grounded-writing", "SKILL.md");
      const original = await fs.readFile(userSkill, "utf8");
      await plugin.createSession({
        tab, cwd: root,
        controls: { setTabIndicator: () => undefined, closeTab: () => undefined },
        runtimeContext: { pluginRuntime: { "rules-skills": { personalityTemplate: {
          source: "tab",
          template: { id: "writer", name: "Writer", color: "green", ruleIds: [], skillIds: ["source-grounded-writing"] },
          rules: [],
          skills: [{ id: "source-grounded-writing", name: "User Writer", description: "Local writing skill.", instructions: "Preserve this local workflow." }]
        } } } }
      });

      const codexHome = factory.env!.CODEX_HOME!;
      const config = parse(await fs.readFile(path.join(codexHome, "config.toml"), "utf8"));
      const skills = (config.skills as { config: Array<{ path: string; enabled: boolean }> }).config;
      expect(skills.filter(skill => skill.enabled && skill.path.endsWith("/source-grounded-writing/SKILL.md"))).toEqual([
        { path: path.join(codexHome, "skills", "cloudx-system", "source-grounded-writing", "SKILL.md"), enabled: true }
      ]);
      const skillFile = path.join(factory.env!.CLOUDX_RULES_SKILLS_DIR!, "system-skills", "source-grounded-writing", "SKILL.md");
      const surface = await fs.readFile(path.join(codexHome, "skills", "cloudx-system", "source-grounded-writing", "SKILL.md"), "utf8");
      expect(surface).toContain(`Read the original instructions at ${JSON.stringify(skillFile)}`);
      await expect(fs.stat(path.join(codexHome, "skills", "cloudx", "source-grounded-writing"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(userSkill, "utf8")).toBe(original);
    });
  });

  it.each(["codex", "claude"] as const)("reports live %s capture and execution capabilities from session options", providerId => {
    let executionId = "first-execution";
    const session = new CodexTerminalSession(tab, new FakeTerminalProcess(), undefined, {
      closeOnExit: false, providerId, restoreInput: () => ({ codexExecutionId: executionId }),
      ...(providerId === "codex" ? { commandDetails: async () => ({ version: 1 as const, tabId: tab.id, executionId, status: "available" as const, commands: [] }) } : {})
    });
    expect(session.snapshot().state?.terminalCapabilities).toEqual({ tabId: tab.id, providerId, executionId, commandCapture: providerId === "codex" });
    executionId = "second-execution";
    expect(session.snapshot().state?.terminalCapabilities).toMatchObject({ executionId });
  });

  it.each([false, true])("checks ownership availability without changing an attached terminal when ended=%s", async ended => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-ownership-availability-"));
    const sources = new CodexStateSources(root);
    const availability = vi.spyOn(sources, "ownershipAvailability").mockResolvedValue({ status: "available", reason: "Saved device changed." });
    const terminal = new FakeTerminalProcess();
    const detach = vi.fn();
    Object.assign(terminal, { detach });
    vi.spyOn(terminal, "onExit").mockImplementation(listener => {
      if (ended) queueMicrotask(() => listener({ exitCode: 0 }));
      return () => {};
    });
    const factory = { spawn: vi.fn(), attach: vi.fn(async () => terminal) };
    try {
      const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, root, sources);
      const result = await plugin.ownershipAvailability({ tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });
      expect(result.status).toBe(ended ? "available" : "unavailable");
      expect(availability).toHaveBeenCalledTimes(ended ? 1 : 0);
      expect(detach).toHaveBeenCalledOnce();
      expect(terminal.killed).toBe(false);
      expect(terminal.written).toBe("");
      expect(factory.spawn).not.toHaveBeenCalled();
    } finally { await sources.dispose(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it("binds an owned native bridge to the prepared reviewer thread and attempt", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
      const agentTurn = { workerId: "worker", attemptId: "attempt", receiptPath: path.join(root, "turn.json") };
      const sessionId = "01a08470-d118-7b72-b1df-439e72e5c744";
      await plugin.createSession({
        tab: { ...tab, ownerPluginId: "forge" }, cwd: root, agentTurn,
        prepareAgentSession: async () => sessionId,
        initialInput: { prompt: "Continue the review." },
        controls: { setTabIndicator: () => undefined, closeTab: () => undefined }
      });
      const command = factory.args?.at(-1);
      expect(command).toContain("codex-worker-bridge.mjs");
      expect(command).toContain('"attemptId":"attempt"');
      expect(command).toContain(`"expectedThreadId":"${sessionId}"`);
      expect(command).toContain('"app-server","--listen","stdio://"');
      expect(command).toContain(`"resume","${sessionId}","--","Continue the review."`);
      expect(factory.bridgeLaunch().workHealth).toMatchObject({ workerId: agentTurn.workerId, attemptId: agentTurn.attemptId });
    });
  });

  it("waits for the host's prepared conversation before resuming its exact thread", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
      let release!: (id: string) => void;
      const ready = new Promise<string>(resolve => { release = resolve; });
      const prepareAgentSession = vi.fn(async launch => {
        expect(factory.spawns).toBe(0);
        expect(launch).toMatchObject({ tabId: tab.id, cwd: root, command: "/usr/bin/codex" });
        expect(await fs.realpath(path.join(launch.env.CODEX_HOME!, "sessions"))).toBe(path.join(home, "sessions"));
        expect(launch.configurationArgs).toContain("skills.bundled.enabled=false");
        expect(launch.configurationArgs).not.toContain("--disable");
        expect(launch.configurationArgs).not.toContain("--yolo");
        expect(launch.configurationArgs).not.toContain("--add-dir");
        return ready;
      });
      const creation = plugin.createSession({
        tab, cwd: root, prepareAgentSession,
        controls: { setTabIndicator: () => undefined, closeTab: () => undefined },
        initialInput: { prompt: "Review the next commit.", model: "gpt-6-astra", reasoningEffort: "max" }
      });
      void creation.catch(() => undefined);
      await vi.waitFor(() => expect(prepareAgentSession).toHaveBeenCalledOnce());
      expect(factory.spawns).toBe(0);
      release("01a08470-d118-7b72-b1df-439e72e5c744");
      await creation;
      expect(factory.bridgeLaunch().tuiArgs.slice(-4)).toEqual(["resume", "01a08470-d118-7b72-b1df-439e72e5c744", "--", "Review the next commit."]);
      expect(factory.bridgeLaunch().tuiArgs).toContain("gpt-6-astra");
      expect(factory.bridgeLaunch().tuiArgs).toContain('model_reasoning_effort="max"');
    });
  });

  it("preserves an unresolved host conversation error without starting the TUI", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const failure = new Error("Conversation process ownership is unresolved.");
      await expect(plugin.createSession({
        tab, cwd: root, prepareAgentSession: async () => { throw failure; },
        controls: { setTabIndicator: () => undefined, closeTab: () => undefined }
      })).rejects.toBe(failure);
      expect(factory.spawns).toBe(0);
    });
  });

  it.each([
    [17, undefined, "failed", "Terminal exited with code 17."],
    [0, 9, "failed", "Terminal exited from signal 9."],
    [0, undefined, "completed", "Terminal exited cleanly."]
  ] as const)("retains exit code %s (signal %s) and its detail before status observers subscribe", async (exitCode, signal, status, statusMessage) => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process);
    process.exit(exitCode, undefined, signal);

    expect(session.snapshot()).toMatchObject({ status, statusMessage });
    const observer = vi.fn();
    session.onStatusChange(observer);
    await session.handleAction("stop", {});
    expect(observer).toHaveBeenCalledWith("stopped", "Terminal was stopped.");
    expect(session.snapshot()).toMatchObject({ status: "stopped", statusMessage: "Terminal was stopped." });
  });

  it.each([0, 1])("retains an owned session after exit code %s until its owner verifies termination", async (exitCode) => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const closeTab = vi.fn();
      const session = await plugin.createSession({
        tab: { ...tab, ownerPluginId: "forge" }, cwd: root,
        controls: { setTabIndicator: () => undefined, closeTab }
      });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + CODEX_CLOSE_ON_EXIT_GRACE_MS + 1);
      factory.process!.exit(exitCode);

      expect(closeTab).not.toHaveBeenCalled();
      expect(session.snapshot().status).toBe(exitCode === 0 ? "completed" : "failed");
      const terminate = vi.spyOn(factory.process!, "terminate");
      await expect(session.handleAction("stop", {})).resolves.toEqual({ stopped: true });
      expect(terminate).toHaveBeenCalledOnce();
      expect(session.snapshot().status).toBe("stopped");
      expect(closeTab).not.toHaveBeenCalled();
    });
  });

  it("automatically closes a public Codex session after normal exit", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const closeTab = vi.fn();
      await plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab } });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + CODEX_CLOSE_ON_EXIT_GRACE_MS + 1);
      factory.process!.exit(0);

      await vi.waitFor(() => expect(closeTab).toHaveBeenCalledExactlyOnceWith("Codex exited cleanly."));
    });
  });

  it.each([
    ["createSession", 0, 1, undefined],
    ["createSession", CODEX_CLOSE_ON_EXIT_GRACE_MS + 1, 1, undefined],
    ["restoreSession", CODEX_CLOSE_ON_EXIT_GRACE_MS + 1, 17, undefined],
    ["createSession", CODEX_CLOSE_ON_EXIT_GRACE_MS + 1, 0, 9]
  ] as const)("retains failed %s output after %s ms (code %s, signal %s)", async (method, elapsedMs, exitCode, signal) => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const attached = new FakeTerminalProcess();
      Object.assign(factory, { attach: async () => attached });
      const closeTab = vi.fn();
      if (method === "restoreSession") {
        const previous = await plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab } });
        previous.stop?.();
      }
      const session = await plugin[method]({ tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab } });
      const process = method === "createSession" ? factory.process! : attached;
      process.emitData("CloudX native worker bridge: startup failed.\r\n");
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + elapsedMs);
      process.exit(exitCode, undefined, signal);

      expect(closeTab).not.toHaveBeenCalled();
      expect(session.snapshot()).toMatchObject({
        status: "failed",
        statusMessage: (signal ? `Codex exited from signal ${signal}.` : `Codex exited with code ${exitCode}.`) + " startup failed.",
        recentOutput: "CloudX native worker bridge: startup failed.\r\n"
      });
      session.stop?.();
    });
  });

  it.each(["createSession", "restoreSession"] as const)("preserves a public Codex panel on broker shutdown after %s and the startup grace period", async method => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const terminal = new FakeTerminalProcess();
      Object.assign(factory, { attach: async () => terminal });
      const closeTab = vi.fn();
      if (method === "restoreSession") {
        const previous = await plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab } });
        previous.stop?.();
      }
      const session = await plugin[method]({ tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab } });
      const process = method === "createSession" ? factory.process! : terminal;
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + CODEX_CLOSE_ON_EXIT_GRACE_MS + 1);
      process.exit(0, "broker-shutdown");

      expect(session.hasExited?.()).toBe(true);
      expect(session.snapshot()).toMatchObject({ status: "failed", statusMessage: "The terminal broker stopped the process. Recover this panel to continue." });
      expect(closeTab).not.toHaveBeenCalled();
    });
  });

  it("trusts only the authorized project in its overlay and reauthorizes template updates", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const authorizeProjectTrust = vi.fn(async () => root);
      const original = stringify({ projects: { "/other-project": { trust_level: "untrusted" } } });
      await fs.writeFile(path.join(home, "config.toml"), original);
      const session = await plugin.createSession({ tab, cwd: root, authorizeProjectTrust, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });
      const configPath = path.join(factory.env!.CODEX_HOME!, "config.toml");
      const expectedProjects = { "/other-project": { trust_level: "untrusted" }, [root]: { trust_level: "trusted" } };
      expect(parse(await fs.readFile(configPath, "utf8")).projects).toEqual(expectedProjects);
      await session.applyRuntimeContext!({});
      expect(authorizeProjectTrust).toHaveBeenCalledTimes(2);
      expect(parse(await fs.readFile(configPath, "utf8")).projects).toEqual(expectedProjects);
      expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(original);
      expect(factory.spawns).toBe(1);
      expect(factory.bridgeLaunch().tuiArgs).not.toContain("--yolo");
      expect(factory.bridgeLaunch().serverArgs).not.toContain('sandbox_mode="danger-full-access"');
      authorizeProjectTrust.mockRejectedValueOnce(new Error("Repository consent was revoked."));
      await expect(session.applyRuntimeContext!({})).rejects.toThrow("Repository consent was revoked.");
      session.stop?.();
    });
  });

  it.each(["untrusted", "invalid-table", "invalid-project", "invalid-trust"])("refuses project trust when source policy is %s", async (policy) => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const project = policy === "invalid-project" ? "invalid" : { trust_level: policy === "invalid-trust" ? "invalid" : "untrusted" };
      const original = stringify({ projects: policy === "invalid-table" ? "invalid" : { [root]: project } });
      await fs.writeFile(path.join(home, "config.toml"), original);
      const creation = plugin.createSession({ tab, cwd: root, authorizeProjectTrust: async () => root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });
      await expect(creation).rejects.toThrow(policy === "untrusted" || policy === "invalid-trust" ? /untrusted/ : /TOML table/);
      await expect(creation).rejects.toBeInstanceOf(PluginSessionNotStartedError);
      expect(factory.spawns).toBe(0);
      expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(original);
    });
  });

  it("identifies a rejected trust grant as a session that never started", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const cause = new Error("Repository consent is required.");
      const creation = plugin.createSession({ tab, cwd: root, authorizeProjectTrust: async () => { throw cause; }, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });
      await expect(creation).rejects.toBeInstanceOf(PluginSessionNotStartedError);
      await expect(creation).rejects.toMatchObject({ message: cause.message, cause });
      expect(factory.spawns).toBe(0);
    });
  });

  it("rejects a trust grant for a different directory before starting Codex", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      await expect(plugin.createSession({ tab, cwd: root, authorizeProjectTrust: async () => path.dirname(root), controls: { setTabIndicator: () => undefined, closeTab: () => undefined } })).rejects.toThrow(/working directory/);
      expect(factory.spawns).toBe(0);
    });
  });

  it("leaves ordinary and spoofed Codex launches without a project trust grant", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const session = await plugin.createSession({
        tab: { ...tab, pluginMetadata: { "forge-workers": { workerId: "spoofed", trustedProjectPath: root } } },
        cwd: root, initialInput: { trustedProjectPath: root, authorizeProjectTrust: root },
        controls: { setTabIndicator: () => undefined, closeTab: () => undefined }
      });
      expect(parse(await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8")).projects).toBeUndefined();
      session.stop?.();
    });
  });

  it("requires an isolated Codex overlay to authorize project trust", async () => {
    await expect(materializeCodexTemplate(undefined, {}, { cwd: "/tmp", authorizeProjectTrust: async () => "/tmp" })).rejects.toThrow(/overlay/);
  });

  it.each([true, false])("uses the saved YOLO launch choice %s without changing native permissions", async (yoloMode) => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const original = withLaunchPreferences(stringify({ approval_policy: "on-request", sandbox_mode: "workspace-write", cloudx: { unrelated: "keep" } }), { yoloMode });
      await fs.writeFile(path.join(home, "config.toml"), original);
      const session = await plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() } });
      expect(factory.bridgeLaunch().tuiArgs).not.toContain("--yolo");
      expect(factory.bridgeLaunch().serverArgs).not.toContain('sandbox_mode="danger-full-access"');
      expect(factory.bridgeLaunch().serverArgs).not.toContain('approval_policy="never"');
      expect(factory.bridgeLaunch().tuiArgs).not.toContain("--add-dir");
      expect(factory.bridgeLaunch().permissions).toEqual({ yoloMode, additionalWritableRoots: [path.join(root, "data", "rules-skills")] });
      const config = parse(await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8"));
      expect(config).toMatchObject({ approval_policy: "on-request", sandbox_mode: "workspace-write" });
      expect(config.cloudx).toEqual({ unrelated: "keep" });
      expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(original);
      session.stop?.();
    });
  });

  it("automatically trusts only the canonical launched workspace in its overlay", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const alias = path.join(root, "workspace-alias");
      await fs.symlink(root, alias);
      const original = withLaunchPreferences(stringify({ projects: { "/other": { trust_level: "untrusted" } } }), { autoTrustWorkspace: true });
      await fs.writeFile(path.join(home, "config.toml"), original);
      const session = await plugin.createSession({ tab, cwd: alias, controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() } });
      expect(parse(await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8")).projects).toEqual({
        "/other": { trust_level: "untrusted" }, [root]: { trust_level: "trusted" }
      });
      expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(original);
      session.stop?.();
    });
  });

  it("does not override an explicitly untrusted workspace when automatic trust is enabled", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      await fs.writeFile(path.join(home, "config.toml"), withLaunchPreferences(stringify({ projects: { [root]: { trust_level: "untrusted" } } }), { autoTrustWorkspace: true }));
      await expect(plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() } })).rejects.toThrow(/untrusted/);
      expect(factory.spawns).toBe(0);
    });
  });

  it.each(["canonical", "alias"])("refuses to automatically trust a child of an untrusted repository recorded by its %s path", async (recordedPath) => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const cwd = path.join(root, "packages", "app");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(path.join(root, ".git"));
      const alias = path.join(root, "repository-alias");
      await fs.symlink(root, alias);
      const deniedPath = recordedPath === "canonical" ? root : alias;
      const original = withLaunchPreferences(stringify({ projects: { [deniedPath]: { trust_level: "untrusted" } } }), { autoTrustWorkspace: true });
      await fs.writeFile(path.join(home, "config.toml"), original);
      await expect(plugin.createSession({ tab, cwd, controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() } })).rejects.toThrow(/ancestor as untrusted/);
      expect(factory.spawns).toBe(0);
      expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(original);
    });
  });

  it("still enforces Forge trust authorization when automatic workspace trust is enabled", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      await fs.writeFile(path.join(home, "config.toml"), withLaunchPreferences("", { autoTrustWorkspace: true }));
      await expect(plugin.createSession({
        tab, cwd: root, authorizeProjectTrust: async () => { throw new Error("Repository consent was revoked."); },
        controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() }
      })).rejects.toThrow("Repository consent was revoked.");
      expect(factory.spawns).toBe(0);
    });
  });

  it("copies only enabled built-in skills and removes disabled copies on the next overlay", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      await seedExternalSkill(path.join(home, "skills", ".system"), "skill-creator");
      const session = await plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() } });
      const skillRoot = path.join(factory.env!.CODEX_HOME!, "skills", "cloudx-exceptions");
      await expect(fs.stat(path.join(skillRoot, "imagegen", "SKILL.md"))).resolves.toBeDefined();
      await expect(fs.stat(path.join(skillRoot, "skill-creator", "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });

      await fs.writeFile(path.join(home, "config.toml"), withLaunchPreferences("", { defaultSkills: { imagegen: false, "skill-creator": true } }));
      await session.applyRuntimeContext!({});
      await expect(fs.stat(path.join(skillRoot, "imagegen", "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(path.join(skillRoot, "skill-creator", "SKILL.md"))).resolves.toBeDefined();

      await fs.writeFile(path.join(home, "config.toml"), withLaunchPreferences("", { defaultSkills: { imagegen: false, "skill-creator": false } }));
      await fs.rm(path.join(home, "skills", ".system"), { recursive: true });
      await session.applyRuntimeContext!({});
      await expect(fs.stat(skillRoot)).rejects.toMatchObject({ code: "ENOENT" });
      const config = parse(await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8"));
      expect(config.skills).toMatchObject({ bundled: { enabled: false } });
      expect(JSON.stringify(config.skills)).not.toContain("cloudx-exceptions");
      session.stop?.();
    });
  });

  it.each(["config", "binding"])("settles a launch deadline while %s open is held, without later writes or spawn", async (stage) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-held-launch-"));
    const home = path.join(root, "home");
    const data = path.join(root, "data");
    await seedImagegenSkill(home);
    const configPath = path.join(await fs.realpath(home), "config.toml");
    const sourceConfig = 'model_provider = "openai"\nmodel_reasoning_effort = "xhigh"\n';
    await fs.writeFile(configPath, sourceConfig);
    vi.stubEnv("CODEX_HOME", home);
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    let closed = 0;
    const write = vi.fn();
    const rename = vi.fn(fs.rename);
    const mkdir = vi.fn(fs.mkdir);
    const sources = new CodexStateSources(data, { CODEX_HOME: home }, { fs: { ...fs, rename, mkdir: mkdir as typeof fs.mkdir, open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      if ((stage === "config" && args[0] === configPath) || (stage === "binding" && String(args[0]).includes(".cloudx-binding-"))) {
        const close = handle.close.bind(handle);
        const writeFile = handle.writeFile.bind(handle);
        handle.close = async () => { closed += 1; await close(); };
        handle.writeFile = async (...values: Parameters<typeof handle.writeFile>) => { write(); return writeFile(...values); };
        held = true;
        enter();
        await gate;
        held = false;
      }
      return handle;
    } } });
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, data, sources);
    vi.useFakeTimers();
    let outcome: string | undefined;
    const creation = plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } }).then(() => { outcome = "accepted"; }, (error: Error) => { outcome = error.message; });
    try {
      await entered;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toMatch(/cancelled or timed out/);
      expect(held).toBe(true);
      const directories = mkdir.mock.calls.length;
      release();
      await creation;
      await sources.dispose();
      expect(closed).toBe(1);
      expect(write).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(mkdir).toHaveBeenCalledTimes(directories);
      expect(factory.spawns).toBe(0);
      expect(await fs.readFile(configPath, "utf8")).toBe(sourceConfig);
      if (stage === "binding") expect(await fs.readdir(sources.viewPath(tab.id))).toEqual([]);
      else await expect(fs.stat(sources.viewPath(tab.id))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release();
      await creation;
      await sources.dispose().catch(() => undefined);
      vi.useRealTimers();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([undefined, "", " \t", "/explicit/state", " relative/state "])("defaults SQLite state only for absent/blank environment %j at the real factory", async (override) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-shared-factory-"));
    const home = path.join(root, "home", ".codex");
    await seedImagegenSkill(home);
    vi.stubEnv("HOME", path.dirname(home));
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("CODEX_SQLITE_HOME", override);
    const factory = new CapturingFactory();
    const data = path.join(root, "data");
    const sources = new CodexStateSources(data, process.env);
    const open = vi.spyOn(fs, "open");
    try {
      const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, data, sources);
      await plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });
      expect(factory.env?.CODEX_SQLITE_HOME).toBe(override?.trim() ? override : await fs.realpath(home));
      expect(factory.env?.CODEX_HOME).toBe(path.join(data, "codex-launches", tab.id));
      expect(open.mock.calls.some(([file]) => /\.sqlite(?:$|[-_])/u.test(String(file)))).toBe(false);
      expect(await fs.readdir(factory.env!.CODEX_HOME!)).not.toContain("state_5.sqlite");
      for (const name of ["sessions", "archived_sessions", "session_index.jsonl", "thread-writer-locks", ".tmp/rollout-maintenance.lock"]) {
        expect(await fs.realpath(path.join(factory.env!.CODEX_HOME!, name))).toBe(await fs.realpath(path.join(home, name)));
      }
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each(["shared", "legacy:b2xkLWE"])("rejects removed source selection %s before creating a launch or child", async (sourceId) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-removed-source-"));
    const data = path.join(root, "data");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, data);
    try {
      await expect(plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined }, initialInput: { resume: { mode: "last", sourceId } } })).rejects.toThrow(/no longer supported/);
      expect(factory.spawns).toBe(0);
      await expect(fs.stat(data)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it("keeps shared history and native index replacement across factory restart and isolated runtime updates", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-selected-factory-"));
    const home = path.join(root, "home");
    const data = path.join(root, "data");
    await seedImagegenSkill(home);
    await fs.mkdir(path.join(home, "sessions"), { recursive: true });
    await fs.writeFile(path.join(home, "sessions", "private.jsonl"), "private synthetic history\n");
    await fs.writeFile(path.join(home, "state_5.sqlite"), "opaque synthetic bytes: never opened\n");
    await fs.writeFile(path.join(home, "session_index.jsonl"), "home index\n");
    await fs.writeFile(path.join(home, "config.toml"), 'model = "explicit-home-model"\n');
    vi.stubEnv("CODEX_HOME", home);
    vi.stubEnv("CODEX_SQLITE_HOME", "");
    const factory = new CapturingFactory();
    const sources = new CodexStateSources(data, process.env);
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, data, sources);
    const controls = { setTabIndicator: () => undefined, closeTab: () => undefined };
    try {
      const first = await plugin.createSession({ tab, cwd: root, controls, initialInput: { resume: { mode: "session", sessionId: "synthetic-stable-thread" } } });
      const selectedProcess = factory.process;
      const view = factory.env!.CODEX_HOME!;
      expect(factory.env?.CODEX_SQLITE_HOME).toBe(await fs.realpath(home));
      expect(parse(await fs.readFile(path.join(view, "config.toml"), "utf8")).model).toBe("explicit-home-model");
      const binding = await fs.readFile(path.join(view, ".cloudx-source.json"), "utf8");
      const writer = await fs.stat(path.join(view, "thread-writer-locks"));
      const nativeIndex = path.join(view, "native-index.tmp");
      await fs.writeFile(nativeIndex, "native renamed index\n");
      await fs.rename(nativeIndex, path.join(view, "session_index.jsonl"));
      await fs.writeFile(path.join(view, "native.log"), "retain native output\n");
      await plugin.createSession({ tab: { ...tab, id: "tab-2" }, cwd: root, controls });
      const otherView = factory.env!.CODEX_HOME!;
      const otherConfig = await fs.readFile(path.join(otherView, "config.toml"), "utf8");
      expect((await fs.stat(path.join(otherView, "thread-writer-locks"))).ino).toBe(writer.ino);
      const strictLinks = vi.spyOn(fs, "symlink");
      await first.applyRuntimeContext?.({ pluginRuntime: { "rules-skills": { personalityTemplate: { source: "tab", template: { id: "changed", name: "Changed", color: "green", ruleIds: ["one"], skillIds: [] }, rules: [{ id: "one", description: "One", text: "Apply this synthetic rule." }], skills: [] } } } });
      expect(factory.spawns).toBe(2);
      expect(selectedProcess?.killed).toBe(false);
      expect(strictLinks.mock.calls.some(([, destination]) => /(?:sessions|thread-writer-locks|session_index|maintenance)/u.test(String(destination)))).toBe(false);
      expect(await fs.readFile(path.join(otherView, "config.toml"), "utf8")).toBe(otherConfig);
      await plugin.createSession({ tab, cwd: root, controls });
      expect(factory.env?.CODEX_SQLITE_HOME).toBe(await fs.realpath(home));
      expect(await fs.readFile(path.join(view, ".cloudx-source.json"), "utf8")).toBe(binding);
      expect(await fs.readFile(path.join(view, "session_index.jsonl"), "utf8")).toBe("native renamed index\n");
      expect(await fs.readFile(path.join(home, "session_index.jsonl"), "utf8")).toBe("home index\n");
      expect(await fs.readFile(path.join(home, "state_5.sqlite"), "utf8")).toBe("opaque synthetic bytes: never opened\n");
      expect(await fs.readFile(path.join(view, "native.log"), "utf8")).toBe("retain native output\n");
      expect((await fs.stat(path.join(view, "thread-writer-locks"))).ino).toBe(writer.ino);
      expect(factory.spawns).toBe(3);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each(["../state/./db", "state", "/absolute/state", "~", "~/state"])("preserves native path meaning for source sqlite_home %s", async (sqliteHome) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-sqlite-config-"));
    const home = path.join(root, "home");
    await seedImagegenSkill(home);
    const original = `sqlite_home = ${JSON.stringify(sqliteHome)}\n`;
    await fs.writeFile(path.join(home, "config.toml"), original);
    try {
      const launch = await materializeCodexTemplate(undefined, { CODEX_HOME: home, CODEX_SQLITE_HOME: " caller-relative " }, { dataDir: path.join(root, "data"), tabId: "selected" });
      expect(launch.env.CODEX_SQLITE_HOME).toBe(" caller-relative ");
      const expected = sqliteHome === "~" ? os.homedir() : sqliteHome.startsWith("~/") ? path.resolve(os.homedir(), sqliteHome.slice(2)) : path.resolve(await fs.realpath(home), sqliteHome);
      expect(parse(await fs.readFile(path.join(launch.overlay!.codexHome, "config.toml"), "utf8")).sqlite_home).toBe(expected);
      expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(original);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it("keeps the diagnosed binding on spawn failure and rejects wrong durable links before another spawn", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-spawn-failure-"));
    const home = path.join(root, "home");
    const data = path.join(root, "data");
    await seedImagegenSkill(home);
    vi.stubEnv("CODEX_HOME", home);
    const factory = new CapturingFactory();
    const spawn = vi.spyOn(factory, "spawn").mockRejectedValue(new Error("synthetic spawn failure"));
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, data);
    const input = { tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } };
    try {
      await expect(plugin.createSession(input)).rejects.toThrow("synthetic spawn failure");
      const view = path.join(data, "codex-launches", tab.id);
      expect(JSON.parse(await fs.readFile(path.join(view, ".cloudx-source.json"), "utf8"))).toMatchObject({ version: 1, sourceId: "shared", home: await fs.realpath(home) });
      expect((await fs.readdir(view)).filter((name) => name.startsWith(".cloudx-generated-"))).toEqual([]);
      await fs.unlink(path.join(view, "sessions"));
      await fs.mkdir(path.join(view, "sessions"));
      await expect(plugin.createSession(input)).rejects.toThrow(/durable view/);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it("creates simultaneous first views with the same state and coordination inodes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-concurrent-views-"));
    const home = path.join(root, "home");
    await seedImagegenSkill(home);
    const dataDir = path.join(root, "data");
    try {
      const launches = await Promise.all(["one", "two"].map((tabId) => materializeCodexTemplate(undefined, { CODEX_HOME: home }, { dataDir, tabId })));
      for (const name of ["sessions", "archived_sessions", "session_index.jsonl", "thread-writer-locks", ".tmp/rollout-maintenance.lock"]) {
        const stats = await Promise.all(launches.map((launch) => fs.stat(path.join(launch.overlay!.codexHome, name))));
        expect(stats.map((stat) => [stat.dev, stat.ino])).toEqual([[stats[0]!.dev, stats[0]!.ino], [stats[0]!.dev, stats[0]!.ino]]);
      }
      const privateTmp = await Promise.all(launches.map((launch) => fs.stat(path.join(launch.overlay!.codexHome, ".tmp"))));
      expect(privateTmp[0]!.ino).not.toBe(privateTmp[1]!.ino);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each(["EPERM", "ENOSPC"])("fails strict durable-link creation without copying after %s", async (code) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-link-failure-"));
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    await seedImagegenSkill(home);
    const originalSymlink = fs.symlink.bind(fs);
    const link = vi.spyOn(fs, "symlink").mockImplementation(async (...args) => {
      if (String(args[1]).endsWith("/sessions")) throw Object.assign(new Error("synthetic strict link failure"), { code });
      return originalSymlink(...args);
    });
    const copy = vi.spyOn(fs, "cp");
    try {
      await expect(materializeCodexTemplate(undefined, { CODEX_HOME: home }, { dataDir, tabId: "failure" })).rejects.toMatchObject({ code });
      expect(link).toHaveBeenCalled();
      expect(copy).not.toHaveBeenCalled();
      expect(await fs.readdir(path.join(dataDir, "codex-launches", "failure"))).toEqual([".cloudx-source.json"]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it("keeps real New launch discovery outside 100 and 100000 ordinary-file project trees", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-project-discovery-"));
    const home = path.join(root, "home", ".codex");
    const data = path.join(root, "data");
    await seedImagegenSkill(home);
    vi.stubEnv("CODEX_HOME", home);
    vi.stubEnv("HOME", path.dirname(home));
    vi.stubEnv("CODEX_SQLITE_HOME", "");
    const sources = new CodexStateSources(data, process.env);
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, data, sources);
    try {
      for (const count of [100, 100_000]) {
        const project = path.join(root, `project-${count}`);
        const ordinary = path.join(project, "ordinary");
        await fs.mkdir(ordinary, { recursive: true });
        await fs.mkdir(path.join(project, ".git"));
        const skill = path.join(project, ".agents", "skills", "visible");
        await fs.mkdir(skill, { recursive: true });
        await fs.writeFile(path.join(skill, "SKILL.md"), "---\nname: visible\ndescription: Same skill topology.\n---\nSynthetic skill.\n");
        let next = 0;
        await Promise.all(Array.from({ length: 32 }, async () => {
          while (next < count) await fs.writeFile(path.join(ordinary, `file-${next++}`), "");
        }));
        expect(await fs.readdir(ordinary)).toHaveLength(count);
        const readdir = vi.spyOn(fs, "readdir");
        const opendir = vi.spyOn(fs, "opendir");
        await plugin.createSession({ tab: { ...tab, id: `project-${count}` }, cwd: project, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });
        expect([...readdir.mock.calls, ...opendir.mock.calls].some(([directory]) => String(directory).includes("/ordinary") || String(directory).endsWith("/codex-homes"))).toBe(false);
        expect(await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8")).toContain(await fs.realpath(path.join(skill, "SKILL.md")));
        readdir.mockRestore();
        opendir.mockRestore();
      }
      expect(factory.spawns).toBe(2);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 120_000);

  it("launches Codex through the user's login shell", async () => {
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory);

    await plugin.createSession({ tab, cwd: "/tmp", controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });

    expect(factory.command).toBe("/bin/bash");
    expect(factory.args).toEqual(["-lc", `exec /usr/bin/codex ${CLOUDX_CODEX_DEFAULT_ARGS.join(" ")} --cd /tmp`]);
  });

  it("launches Codex resume for requested sessions", async () => {
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory);

    await plugin.createSession({
      tab,
      cwd: "/tmp",
      controls: { setTabIndicator: () => undefined, closeTab: () => undefined },
      initialInput: { resume: { mode: "last", all: true, includeNonInteractive: true } }
    });

    expect(factory.args).toEqual(["-lc", `exec /usr/bin/codex ${CLOUDX_CODEX_DEFAULT_ARGS.join(" ")} --cd /tmp resume --last --all --include-non-interactive`]);
  });

  it("quotes Codex resume session names through the login shell", async () => {
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory);

    await plugin.createSession({
      tab,
      cwd: "/tmp",
      controls: { setTabIndicator: () => undefined, closeTab: () => undefined },
      initialInput: { resume: { mode: "session", sessionId: "release fix thread" } }
    });

    expect(factory.args).toEqual(["-lc", `exec /usr/bin/codex ${CLOUDX_CODEX_DEFAULT_ARGS.join(" ")} --cd /tmp resume 'release fix thread'`]);
  });

  it("launches resolved template rules and skills through a Codex home overlay", async () => {
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-codex-overlay-"));
    const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-base-codex-home-"));
    vi.stubEnv("CODEX_HOME", codexHome);
    await seedImagegenSkill(codexHome);
    await fs.writeFile(path.join(codexHome, "AGENTS.md"), [
      "Prefer direct answers.",
      "",
      "## CloudX System Rules",
      "",
      "- Stale generated system rule.",
      "",
      "## CloudX Template: Old",
      "",
      "- Stale generated template rule.",
      "",
      "## Local Notes",
      "",
      "Keep local notes."
    ].join("\n"), "utf8");
    await fs.writeFile(path.join(codexHome, "auth.json"), "{\"auth\":\"linked\"}\n", "utf8");
    await fs.writeFile(path.join(codexHome, ".credentials.json"), "{\"mcp\":\"linked\"}\n", "utf8");
    await fs.mkdir(path.join(codexHome, "sessions", "2026", "05", "15"), { recursive: true });
    await fs.writeFile(path.join(codexHome, "sessions", "2026", "05", "15", "rollout-session.jsonl"), "session\n", "utf8");
    await seedSkill(dataDir, "code-review", "Code Review", "Review code.", "Code review skill instructions.");
    await seedSystemRule(dataDir, "documentation-ingest-evidence", "Ingest evidence.", "Download evidence into the documentation archive.");
    await seedSystemSkill(dataDir, "documentation-search", "Documentation Search", "Search documentation.", "Documentation search skill instructions.");
    await fs.mkdir(path.join(dataDir, "rules-skills", "system-skills", "documentation-search", "scripts"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "rules-skills", "system-skills", "documentation-search", "scripts", "cloudx-doc.mjs"), "console.log('helper');\n", "utf8");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, dataDir);

    await plugin.createSession({
      tab,
      cwd: "/tmp",
      controls: { setTabIndicator: () => undefined, closeTab: () => undefined },
      runtimeContext: {
        pluginRuntime: {
          "rules-skills": {
            personalityTemplate: {
              source: "tab",
              template: {
                id: "review",
                name: "Review",
                color: "yellow",
                ruleIds: ["review-carefully"],
                skillIds: ["code-review"]
              },
              rules: [{ id: "review-carefully", description: "Review carefully.", text: "Review carefully." }],
              skills: [{ id: "code-review", name: "Code Review", description: "Review code.", instructions: "Code review skill instructions." }]
            }
          }
        }
      }
    });

    expect(factory.args?.[0]).toBe("-lc");
    expect(factory.bridgeLaunch().command).toBe("/usr/bin/codex");
    expect(factory.bridgeLaunch().tuiArgs).not.toContain("--add-dir");
    expect(factory.bridgeLaunch().permissions.additionalWritableRoots).toEqual([path.join(dataDir, "rules-skills")]);
    expect(factory.args?.[1]).not.toContain("Review carefully.");
    expect(factory.args?.[1]).not.toContain("Code review skill instructions.");
    expect(factory.env).toMatchObject({
      CLOUDX_PERSONALITY_TEMPLATE_ID: "review",
      CLOUDX_PERSONALITY_TEMPLATE_NAME: "Review",
      CLOUDX_PERSONALITY_INJECTION: "codex-home-overlay",
      CLOUDX_SYSTEM_RULE_IDS: "documentation-ingest-evidence",
      CLOUDX_ENABLED_RULE_IDS: "review-carefully",
      CLOUDX_ENABLED_SKILL_IDS: "code-review"
    });
    expect(factory.env?.CODEX_HOME).toContain(path.join(dataDir, "codex-launches", "tab-1"));
    expect(factory.env?.CLOUDX_RULES_SKILLS_DIR).toBe(path.join(dataDir, "rules-skills"));
    const overlayConfig = await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8");
    expect(overlayConfig).toContain("skills/cloudx/code-review/SKILL.md");
    expect(overlayConfig).toContain("skills/cloudx-system/create-cloudx-skill/SKILL.md");
    expect(overlayConfig).toContain("skills/cloudx-system/documentation-search/SKILL.md");
    expect(overlayConfig).toContain("skills/cloudx-exceptions/imagegen/SKILL.md");
    await expect(fs.readFile(path.join(factory.env!.CODEX_HOME!, "skills", "cloudx", "code-review", "SKILL.md"), "utf8")).resolves.toContain("rules-skills/skills/code-review/SKILL.md");
    await expect(fs.readFile(path.join(factory.env!.CODEX_HOME!, "skills", "cloudx-system", "create-cloudx-skill", "SKILL.md"), "utf8")).resolves.toContain("Create CloudX Skill");
    await expect(fs.readFile(path.join(factory.env!.CODEX_HOME!, "skills", "cloudx-system", "documentation-search", "SKILL.md"), "utf8")).resolves.toContain("rules-skills/system-skills/documentation-search/SKILL.md");
    await expect(fs.readFile(path.join(dataDir, "rules-skills", "system-skills", "documentation-search", "scripts", "cloudx-doc.mjs"), "utf8")).resolves.toContain("helper");
    await expect(fs.readFile(path.join(factory.env!.CODEX_HOME!, "skills", "cloudx-exceptions", "imagegen", "SKILL.md"), "utf8")).resolves.toContain("skills/.system/imagegen/SKILL.md");
    const overlayInstructions = await fs.readFile(path.join(factory.env!.CODEX_HOME!, "AGENTS.override.md"), "utf8");
    expect(overlayInstructions).toContain("Prefer direct answers.");
    expect(overlayInstructions).toContain("Keep local notes.");
    expect(overlayInstructions).toContain("CloudX System Rules");
    expect(overlayInstructions).toContain("Download evidence into the documentation archive.");
    expect(overlayInstructions).toContain("Review carefully.");
    expect(overlayInstructions).not.toContain("Stale generated system rule.");
    expect(overlayInstructions).not.toContain("Stale generated template rule.");
    await expect(fs.readFile(path.join(factory.env!.CODEX_HOME!, "auth.json"), "utf8")).resolves.toBe("{\"auth\":\"linked\"}\n");
    await expect(fs.readFile(path.join(factory.env!.CODEX_HOME!, ".credentials.json"), "utf8")).resolves.toBe("{\"mcp\":\"linked\"}\n");
    await expect(fs.readFile(path.join(factory.env!.CODEX_HOME!, "sessions", "2026", "05", "15", "rollout-session.jsonl"), "utf8")).resolves.toBe("session\n");
  });

  it.each([undefined, "gpt-5.3-codex"])("projects the default or explicit model %j and valid provider/effort preferences through the factory", async (model) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-default-model-"));
    const codexHome = path.join(root, "base");
    await seedImagegenSkill(codexHome);
    const sourceConfig = [
      ...(model ? [`model = "${model}"`] : []),
      'model_reasoning_effort = "xhigh"',
      'model_provider = "openai"',
      '[tui]',
      'animations = false',
    ].join("\n");
    await fs.writeFile(path.join(codexHome, "config.toml"), sourceConfig);
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, path.join(root, "data"));
    try {
      await plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });
      const generated = parse(await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8"));
      expect(generated).toMatchObject({
        ...parse(sourceConfig),
        model: model ?? "gpt-6.1-sol",
        model_reasoning_effort: "xhigh",
      });
      // CapturingFactory proves projection, not native loading or model availability.
      expect(factory.args?.join(" ")).not.toMatch(/--profile|--model|(?:^| )-m(?: |$)/u);
      await expect(fs.readFile(path.join(codexHome, "config.toml"), "utf8")).resolves.toBe(sourceConfig);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["xhigh", "max"])("launches the selected model with %s effort above inherited Codex preferences", async (reasoningEffort) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-codex-model-selection-"));
    const home = path.join(root, "home");
    await seedImagegenSkill(home);
    const inherited = 'model = "gpt-5.3-codex"\nmodel_reasoning_effort = "medium"\n';
    await fs.writeFile(path.join(home, "config.toml"), inherited);
    vi.stubEnv("CODEX_HOME", home);
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, path.join(root, "data"));
    try {
      const session = await plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined }, initialInput: { model: "gpt-6-astra", reasoningEffort, prompt: "Inspect the assigned work." } });
      expect(factory.spawns).toBe(1);
      expect(factory.command).toBe("/bin/bash");
      expect(factory.bridgeLaunch().tuiArgs.slice(-6)).toEqual(["--model", "gpt-6-astra", "--config", `model_reasoning_effort="${reasoningEffort}"`, "--", "Inspect the assigned work."]);
      expect(parse(await fs.readFile(path.join(factory.env!.CODEX_HOME!, "config.toml"), "utf8"))).toMatchObject({ model: "gpt-5.3-codex", model_reasoning_effort: "medium" });
      expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(inherited);
      session.stop?.();
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each([
    { model: "" }, { model: "bad model" }, { model: "-model" }, { model: "a".repeat(129) }, { model: "bad\0model" }, { model: "x;command" }, { model: 42 }, { model: null },
    { reasoningEffort: "" }, { reasoningEffort: "MAX" }, { reasoningEffort: "none" }, { reasoningEffort: "bad\0effort" }, { reasoningEffort: 42 }, { reasoningEffort: null }
  ])("rejects invalid model preferences %j before overlay work or spawning", async (initialInput) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-invalid-model-selection-"));
    const data = path.join(root, "data");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, data);
    const authorizeProjectTrust = vi.fn(async () => { throw new Error("Unexpected overlay work"); });
    try {
      const creation = plugin.createSession({ tab, cwd: root, authorizeProjectTrust, controls: { setTabIndicator: () => undefined, closeTab: () => undefined }, initialInput });
      await expect(creation).rejects.toBeInstanceOf(PluginSessionNotStartedError);
      await expect(creation).rejects.toThrow(/Codex (model|reasoning effort)/);
      await expect(creation).rejects.toMatchObject({ cause: expect.any(Error) });
      expect(authorizeProjectTrust).not.toHaveBeenCalled();
      expect(factory.spawns).toBe(0);
      await expect(fs.stat(data)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it("preserves a legacy profile selector in projection only, without claiming native acceptance", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-profile-projection-"));
    const codexHome = path.join(root, "base");
    await seedImagegenSkill(codexHome);
    const source = 'profile = "project"\n[profiles.project]\nmodel = "gpt-5.3-codex"\n';
    await fs.writeFile(path.join(codexHome, "config.toml"), source);
    try {
      const launch = await materializeCodexTemplate(undefined, { CODEX_HOME: codexHome }, { dataDir: path.join(root, "data"), tabId: "legacy-selector" });
      expect(parse(await fs.readFile(path.join(launch.overlay!.codexHome, "config.toml"), "utf8"))).toMatchObject(parse(source));
      expect(launch.args.join(" ")).not.toContain("--profile");
      expect(await fs.readFile(path.join(codexHome, "config.toml"), "utf8")).toBe(source);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([undefined, "", " \n"])("defaults the model with missing or empty source config %j", async (source) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-empty-model-"));
    const codexHome = path.join(root, "base");
    await seedImagegenSkill(codexHome);
    if (source !== undefined) {
      await fs.writeFile(path.join(codexHome, "config.toml"), source);
    }
    try {
      const launch = await materializeCodexTemplate(undefined, { CODEX_HOME: codexHome }, { dataDir: path.join(root, "data"), tabId: "empty" });
      const config = parse(await fs.readFile(path.join(launch.overlay!.codexHome, "config.toml"), "utf8"));
      expect(config.model).toBe("gpt-6.1-sol");
      expect(config.model_reasoning_effort).toBeUndefined();
      if (source === undefined) {
        await expect(fs.stat(path.join(codexHome, "config.toml"))).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await expect(fs.readFile(path.join(codexHome, "config.toml"), "utf8")).resolves.toBe(source);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid source TOML before spawning the terminal", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-invalid-model-"));
    const codexHome = path.join(root, "base");
    await seedImagegenSkill(codexHome);
    const source = 'model = "unterminated';
    await fs.writeFile(path.join(codexHome, "config.toml"), source);
    vi.stubEnv("CODEX_HOME", codexHome);
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, path.join(root, "data"));
    try {
      await expect(plugin.createSession({ tab, cwd: root, controls: { setTabIndicator: () => undefined, closeTab: () => undefined } })).rejects.toThrow();
      expect(factory.process).toBeUndefined();
      await expect(fs.readFile(path.join(codexHome, "config.toml"), "utf8")).resolves.toBe(source);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("materializes resolved template fields into a Codex home overlay", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-materialized-overlay-"));
    const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-materialized-base-"));
    await seedImagegenSkill(codexHome);
    await seedSkill(dataDir, "reviewer", "Reviewer", "Reviewer skill.", "Reviewer skill instructions.");
    await seedSkill(dataDir, "testing", "Testing", "Testing skill.", "Testing skill instructions.");
    await fs.writeFile(path.join(codexHome, "config.toml"), [
      "model = \"gpt-5.3-codex\"",
      'model_reasoning_effort = "high"',
      "",
      "# CloudX generated skill enablement for this Codex tab.",
      "",
      "[[skills.config]]",
      'path = "/stale/cloudx-system/documentation-answer/SKILL.md"',
      "enabled = true"
    ].join("\n"), "utf8");
    const launch = await materializeCodexTemplate(
      {
        source: "window",
        template: {
          id: "review",
          name: "Review",
          color: "red",
          ruleIds: ["correctness"],
          skillIds: ["reviewer", "testing"]
        },
        rules: [{ id: "correctness", description: "Find correctness issues.", text: "Find correctness issues." }],
        skills: [
          { id: "reviewer", name: "Reviewer", description: "Reviewer skill.", instructions: "Reviewer skill instructions." },
          { id: "testing", name: "Testing", description: "Testing skill.", instructions: "Testing skill instructions." }
        ]
      },
      { CLOUDX_ASSISTANT_BIN: "/usr/bin/codex", CUSTOM_ENV: "1", CODEX_HOME: codexHome },
      { dataDir, tabId: "tab-99" }
    );

    expect(launch.command).toBe("/usr/bin/codex");
    expect(launch.args).toEqual([...CLOUDX_CODEX_DEFAULT_ARGS, "--add-dir", path.join(dataDir, "rules-skills")]);
    expect(launch.overlay?.codexHome).toBe(path.join(dataDir, "codex-launches", "tab-99"));
    const overlayConfig = await fs.readFile(path.join(launch.overlay!.codexHome, "config.toml"), "utf8");
    expect(overlayConfig).toContain("model = \"gpt-5.3-codex\"");
    expect(parse(overlayConfig).model_reasoning_effort).toBe("high");
    expect(overlayConfig).toContain("skills/cloudx/reviewer/SKILL.md");
    expect(overlayConfig).toContain("skills/cloudx/testing/SKILL.md");
    expect(overlayConfig).toContain('/stale/cloudx-system/documentation-answer/SKILL.md');
    await expect(fs.readFile(path.join(launch.overlay!.codexHome, "skills", "cloudx", "reviewer", "SKILL.md"), "utf8")).resolves.toContain("rules-skills/skills/reviewer/SKILL.md");
    await expect(fs.readFile(path.join(launch.overlay!.codexHome, "skills", "cloudx", "testing", "SKILL.md"), "utf8")).resolves.toContain("rules-skills/skills/testing/SKILL.md");
    expect(launch.env).toMatchObject({
      CUSTOM_ENV: "1",
      CLOUDX_PERSONALITY_TEMPLATE_ID: "review",
      CLOUDX_PERSONALITY_TEMPLATE_NAME: "Review",
      CLOUDX_PERSONALITY_INJECTION: "codex-home-overlay",
      CLOUDX_ENABLED_RULE_IDS: "correctness",
      CLOUDX_ENABLED_SKILL_IDS: "reviewer,testing"
    });
    expect(launch.voiceSummary).toContain("Review");
  });

  it("can update a materialized Codex home overlay without deleting existing runtime state", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-live-overlay-"));
    const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-live-base-"));
    await seedImagegenSkill(codexHome);
    await seedSkill(dataDir, "reviewer", "Reviewer", "Reviewer skill.", "Reviewer skill instructions.");
    await seedSkill(dataDir, "tester", "Tester", "Tester skill.", "Tester skill instructions.");
    const first = await materializeCodexTemplate(
      {
        source: "default",
        template: { id: "review", name: "Review", color: "yellow", ruleIds: [], skillIds: ["reviewer"] },
        rules: [],
        skills: [{ id: "reviewer", name: "Reviewer", description: "Reviewer skill.", instructions: "Reviewer skill instructions." }]
      },
      { CLOUDX_ASSISTANT_BIN: "/usr/bin/codex", CODEX_HOME: codexHome },
      { dataDir, tabId: "tab-live" }
    );
    const sessionState = path.join(first.overlay!.codexHome, "sessions", "current.jsonl");
    const firstConfig = parse(await fs.readFile(path.join(first.overlay!.codexHome, "config.toml"), "utf8"));
    expect(firstConfig.model).toBe("gpt-6.1-sol");
    expect(firstConfig.model_reasoning_effort).toBeUndefined();
    await fs.mkdir(path.dirname(sessionState), { recursive: true });
    await fs.writeFile(sessionState, "keep me\n", "utf8");
    await fs.writeFile(path.join(codexHome, "config.toml"), 'model = "gpt-5.3-codex"\nmodel_reasoning_effort = "xhigh"\n');

    const second = await materializeCodexTemplate(
      {
        source: "default",
        template: { id: "test", name: "Test", color: "green", ruleIds: [], skillIds: ["tester"] },
        rules: [],
        skills: [{ id: "tester", name: "Tester", description: "Tester skill.", instructions: "Tester skill instructions." }]
      },
      { CLOUDX_ASSISTANT_BIN: "/usr/bin/codex", CODEX_HOME: codexHome },
      { dataDir, tabId: "tab-live", resetOverlay: false }
    );

    await expect(fs.readFile(sessionState, "utf8")).resolves.toBe("keep me\n");
    expect(parse(await fs.readFile(path.join(second.overlay!.codexHome, "config.toml"), "utf8"))).toMatchObject({
      model: "gpt-5.3-codex",
      model_reasoning_effort: "xhigh",
    });
    await expect(fs.readFile(path.join(second.overlay!.codexHome, "skills", "cloudx", "tester", "SKILL.md"), "utf8")).resolves.toContain("rules-skills/skills/tester/SKILL.md");
    await expect(fs.stat(path.join(second.overlay!.codexHome, "skills", "cloudx", "reviewer", "SKILL.md"))).rejects.toThrow();
    await expect(fs.readFile(path.join(second.overlay!.codexHome, "config.toml"), "utf8")).resolves.not.toContain("skills/cloudx/reviewer/SKILL.md");
  });

  it("does not create an overlay when no data directory is provided", async () => {
    const launch = await materializeCodexTemplate(undefined, { CLOUDX_ASSISTANT_BIN: "/usr/bin/codex" });

    expect(launch.command).toBe("/usr/bin/codex");
    expect(launch.args).toEqual(CLOUDX_CODEX_DEFAULT_ARGS);
    expect(launch.overlay).toBeUndefined();
    expect(launch.env.CLOUDX_PERSONALITY_TEMPLATE_ID).toBeUndefined();
  });

  it("builds Codex resume args from tab initial input", () => {
    expect(buildCodexLaunchArgs(["--add-dir", "/tmp/rules"], { resume: { mode: "picker", all: true } })).toEqual(["--add-dir", "/tmp/rules", "resume", "--all"]);
    expect(buildCodexLaunchArgs([], { resume: { mode: "session", sessionId: "session-example" } })).toEqual([
      "resume",
      "session-example"
    ]);
    expect(codexResumeInput({ resume: { mode: "new" } })).toBeUndefined();
    expect(() => codexResumeInput({ resume: { mode: "session", sessionId: " " } })).toThrow("Codex resume session id is required.");
    expect(() => codexResumeInput({ resume: { mode: "picker", all: "true" } })).toThrow("Codex resume all must be a boolean.");
    expect(() => codexResumeInput({ resume: { mode: "last", includeNonInteractive: "true" } })).toThrow("Codex resume includeNonInteractive must be a boolean.");
    expect(codexResumeInput({ resume: { mode: "picker" } })).toEqual({ mode: "picker", sessionId: undefined, all: false, includeNonInteractive: false });
    for (const sourceId of ["shared", "legacy:b2xkLWE", "", null]) {
      expect(() => codexResumeInput({ resume: { mode: "picker", sourceId } })).toThrow(/no longer supported/);
    }
  });

  it("passes an initial prompt as one positional argument without interpreting control text", () => {
    const prompt = "Review this change\nKeep `literal` and $(text) intact.";
    expect(buildCodexLaunchArgs(["--yolo"], { prompt })).toEqual(["--yolo", "--", prompt]);
    expect(buildCodexLaunchArgs([], { prompt, resume: { mode: "session", sessionId: "owned-session" } })).toEqual(["resume", "owned-session", "--", prompt]);
    expect(() => buildCodexLaunchArgs([], { prompt: "\0bad" })).toThrow("without null bytes");
    expect(() => buildCodexLaunchArgs([], { prompt: 123 })).toThrow("non-empty string");
    expect(() => buildCodexLaunchArgs([], { prompt, resume: { mode: "last" } })).toThrow("exact session id");
  });

  it.each(CODEX_REASONING_EFFORTS)("puts explicit %s effort and model before resume and prompt arguments", (reasoningEffort) => {
    const base = ["--add-dir", "/tmp/rules"];
    const options = { model: "gpt-6-astra", reasoningEffort };
    const flags = ["--model", "gpt-6-astra", "--config", `model_reasoning_effort="${reasoningEffort}"`];
    expect(buildCodexLaunchArgs(base, options)).toEqual([...base, ...flags]);
    expect(buildCodexLaunchArgs(base, { ...options, prompt: "Do the work" })).toEqual([...base, ...flags, "--", "Do the work"]);
    expect(buildCodexLaunchArgs(base, { ...options, resume: { mode: "last" } })).toEqual([...base, ...flags, "resume", "--last"]);
    expect(buildCodexLaunchArgs(base, { ...options, resume: { mode: "session", sessionId: "owned-session" }, prompt: "Continue" })).toEqual([...base, ...flags, "resume", "owned-session", "--", "Continue"]);
    expect(base).toEqual(["--add-dir", "/tmp/rules"]);
  });

  it("leaves omitted preferences inherited and supports independent model or effort choices", () => {
    expect(buildCodexLaunchArgs(["--yolo"])).toEqual(["--yolo"]);
    expect(buildCodexLaunchArgs([], { model: "provider/model:version-1.0" })).toEqual(["--model", "provider/model:version-1.0"]);
    expect(buildCodexLaunchArgs([], { model: "a".repeat(128) })).toEqual(["--model", "a".repeat(128)]);
    expect(buildCodexLaunchArgs([], { reasoningEffort: "max" })).toEqual(["--config", 'model_reasoning_effort="max"']);
  });

  it("does not acknowledge stop until the terminal process tree is quiescent", async () => {
    const process = new FakeTerminalProcess();
    let finish!: () => void;
    process.terminate = () => new Promise<void>((resolve) => { finish = resolve; });
    const session = new CodexTerminalSession(tab, process);
    let completed = false;
    const stopped = Promise.resolve(session.handleAction("stop", {})).then((result) => { completed = true; return result; });
    await Promise.resolve();
    expect(completed).toBe(false);
    finish();
    await expect(stopped).resolves.toEqual({ stopped: true });
    expect(session.snapshot().status).toBe("stopped");
  });

  it("exposes Codex readiness waiting only on Codex terminal actions", () => {
    expect(CODEX_TERMINAL_ACTIONS.find((action) => action.name === "wait_until_ready")).toMatchObject({
      automationExposed: true,
      automationSafety: "read"
    });
    expect(TERMINAL_ACTIONS.find((action) => action.name === "wait_until_ready")).toBeUndefined();
  });

  it("injects updated rules and skills into a running Codex terminal without stopping it", async () => {
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", "/usr/bin/codex");
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-codex-live-update-"));
    const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-codex-live-home-"));
    vi.stubEnv("CODEX_HOME", codexHome);
    await seedImagegenSkill(codexHome);
    await seedSkill(dataDir, "tester", "Tester", "Tester skill.", "Tester skill instructions.");
    await seedSystemRule(dataDir, "documentation-ingest-evidence", "Ingest evidence.", "Download evidence into the documentation archive.");
    await seedSystemSkill(dataDir, "documentation-search", "Documentation Search", "Search documentation.", "Documentation search skill instructions.");
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory, DEFAULT_TERMINAL_REPLAY_BYTES, dataDir);

    const session = await plugin.createSession({ tab, cwd: "/tmp", controls: { setTabIndicator: () => undefined, closeTab: () => undefined } });
    factory.process!.written = "";
    const result = await session.applyRuntimeContext?.({
      pluginRuntime: {
        "rules-skills": {
          personalityTemplate: {
            source: "default",
            template: { id: "test", name: "Test", color: "green", ruleIds: ["be-specific"], skillIds: ["tester"] },
            rules: [{ id: "be-specific", description: "Be specific.", text: "Be specific about changed files." }],
            skills: [{ id: "tester", name: "Tester", description: "Tester skill.", instructions: "Tester skill instructions." }]
          }
        }
      }
    });

    expect(factory.process!.killed).toBe(false);
    expect(result).toMatchObject({ applied: true, templateId: "test", templateName: "Test" });
    expect(factory.process!.written).toContain("\u001b[200~CloudX rules/skills update");
    expect(factory.process!.written).toContain("Be specific about changed files.");
    expect(factory.process!.written).toContain("CloudX system rules:");
    expect(factory.process!.written).toContain("Download evidence into the documentation archive.");
    expect(factory.process!.written).toContain("$tester: Tester - Tester skill.");
    expect(factory.process!.written).toContain("supersedes all earlier CloudX rules/skills update messages");
    expect(factory.process!.written).toContain("ignore CloudX rules or skills from earlier updates when they are not listed below");
    expect(factory.process!.written).toContain("prefer using the listed CloudX skills whenever they fit the user's task");
    expect(factory.process!.written).toContain(path.join(dataDir, "rules-skills", "skills", "tester", "SKILL.md"));
    expect(factory.process!.written).toContain("$create-cloudx-skill");
    expect(factory.process!.written).toContain("$documentation-search");
    expect(factory.process!.written).toContain("before answering any factual, research, recipe, recommendation, troubleshooting, summary, or source-grounded question");
    expect(factory.process!.written.endsWith("\u001b[201~\r")).toBe(true);
    await expect(fs.readFile(path.join(factory.env!.CODEX_HOME!, "skills", "cloudx", "tester", "SKILL.md"), "utf8")).resolves.toContain("rules-skills/skills/tester/SKILL.md");
  });

  it("shares locked-down Codex defaults and disables non-CloudX discovered skills", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-defaults-data-"));
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-defaults-home-"));
    const codexHome = path.join(homeDir, ".codex");
    const repoRoot = path.join(homeDir, "repo");
    const cwd = path.join(repoRoot, "packages", "app");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    await seedImagegenSkill(codexHome);
    const homeSkill = await seedExternalSkill(path.join(homeDir, ".agents", "skills"), "home-skill");
    const repoSkill = await seedExternalSkill(path.join(repoRoot, ".agents", "skills"), "repo-skill");
    const nestedSkill = await seedExternalSkill(path.join(repoRoot, "packages", ".agents", "skills"), "nested-skill");
    const projectConfigSkill = await seedExternalSkill(path.join(repoRoot, ".codex", "skills"), "project-config-skill");
    await fs.writeFile(path.join(codexHome, "config.toml"), [
      'model = "gpt-5.6"',
      "",
      "[features]",
      "apps = true",
      "memories = true",
      "plugins = true",
      "",
      "[memories]",
      "generate_memories = true",
      "use_memories = true",
      "",
      "[skills.bundled]",
      "enabled = true",
      "",
      "[[skills.config]]",
      'name = "unwanted"',
      "enabled = true"
    ].join("\n"), "utf8");

    const launch = await materializeCodexTemplate(
      undefined,
      { CLOUDX_ASSISTANT_BIN: "/usr/bin/codex", CODEX_HOME: codexHome, HOME: homeDir },
      { dataDir, tabId: "locked-down", cwd }
    );

    expect(launch.args).toEqual([...CLOUDX_CODEX_DEFAULT_ARGS, "--add-dir", path.join(dataDir, "rules-skills")]);
    const config = parse(await fs.readFile(launch.overlay!.configPath, "utf8"));
    expect(config.model).toBe("gpt-5.6");
    expect(config.features).toMatchObject({ apps: true, memories: true, plugins: true });
    expect(config.memories).toMatchObject({ generate_memories: true, use_memories: true });
    expect(config.skills).toMatchObject({ bundled: { enabled: false } });
    const skillConfig = (config.skills as { config: Array<{ path: string; enabled: boolean }> }).config;
    expect(skillConfig).toEqual(expect.arrayContaining([
      { path: await fs.realpath(homeSkill), enabled: false },
      { path: await fs.realpath(repoSkill), enabled: false },
      { path: await fs.realpath(nestedSkill), enabled: false },
      { path: await fs.realpath(projectConfigSkill), enabled: false },
      { path: path.join(launch.overlay!.codexHome, "skills", "cloudx-exceptions", "imagegen", "SKILL.md"), enabled: true }
    ]));
    expect(skillConfig).toContainEqual(expect.objectContaining({ name: "unwanted", enabled: true }));
    await expect(fs.readFile(path.join(codexHome, "skills", ".system", "imagegen", "scripts", "image_gen.py"), "utf8")).resolves.toContain("imagegen helper");
  });

  it("fails clearly when the required imagegen exception is unavailable", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-missing-imagegen-data-"));
    const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-missing-imagegen-home-"));

    await expect(materializeCodexTemplate(
      undefined,
      { CLOUDX_ASSISTANT_BIN: "/usr/bin/codex", CODEX_HOME: codexHome },
      { dataDir, tabId: "missing-imagegen", cwd: "/tmp" }
    )).rejects.toThrow("Required Codex imagegen skill is missing");
  });
});

describe("CodexTerminalSession", () => {
  it("types text and submits when requested", () => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process);

    session.handleAction("enter_text", { text: "run tests", submit: true });

    expect(process.written).toBe("run tests\r");
  });

  it("keeps the submit key separate for Codex TUI input", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, submitDelayMs: 25 });

      session.handleAction("enter_text", { text: "run tests", submit: true });

      expect(process.written).toBe("run tests");
      await vi.advanceTimersByTimeAsync(25);
      expect(process.written).toBe("run tests\r");
    } finally {
      vi.useRealTimers();
    }
  });

  it("frames submitted Codex input as a paste so a busy reader cannot consume Enter as text", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, voiceKind: "codex-terminal", submitDelayMs: 25 });

      session.handleAction("enter_text", { text: "line one\r\nline two\n", submit: true });

      expect(process.written).toBe("\u001b[200~line one\nline two\u001b[201~");
      await vi.advanceTimersByTimeAsync(25);
      expect(process.written).toBe("\u001b[200~line one\nline two\u001b[201~\r");
    } finally { vi.useRealTimers(); }
  });

  it("waits for initial Codex terminal output to become quiet", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, readyQuietMs: 20 });
      const ready = session.handleAction("wait_until_ready", { timeoutMs: 1000, quietMs: 20 }) as Promise<Record<string, unknown>>;

      process.emitData("Codex ready screen");
      await vi.advanceTimersByTimeAsync(19);
      await expect(Promise.race([ready.then(() => "ready"), Promise.resolve("pending")])).resolves.toBe("pending");

      await vi.advanceTimersByTimeAsync(1);
      await expect(ready).resolves.toMatchObject({ ready: true, state: "ready", reason: "Terminal output became quiet." });
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks submitted Codex input busy until later output quiets", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, readyQuietMs: 30 });

      process.emitData("loaded");
      await vi.advanceTimersByTimeAsync(30);
      session.handleAction("enter_text", { text: "run tests", submit: true });
      expect(session.snapshot().state?.readiness).toMatchObject({ state: "busy" });

      const ready = session.handleAction("wait_until_ready", { timeoutMs: 1000, quietMs: 30 }) as Promise<Record<string, unknown>>;
      process.emitData("working");
      await vi.advanceTimersByTimeAsync(30);

      await expect(ready).resolves.toMatchObject({ ready: true, state: "ready" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for native Codex completion after the backend finishes and output becomes quiet", async () => {
    vi.useFakeTimers();
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, readyQuietMs: 30, turnState: () => "idle" });
    try {
      process.emitData("\u001b]7501;state=working:app=codex\u001b\\The conversation is saved.");
      const resolved = vi.fn();
      const rejected = vi.fn();
      const ready = Promise.resolve(session.handleAction("wait_until_ready", { timeoutMs: 1000, quietMs: 30 })).then(resolved, rejected);
      await vi.advanceTimersByTimeAsync(60);
      expect(resolved).not.toHaveBeenCalled();
      expect(session.snapshot().state?.readiness).toMatchObject({ state: "busy" });
      process.emitData("\u001b]133;D;0\u0007\u001b]7501;state=done:app=other\u001b\\\u001b]7501;state=clear\u001b\\");
      await vi.advanceTimersByTimeAsync(60);
      expect(resolved).not.toHaveBeenCalled();
      process.emitData("\u001b]7501;state=do");
      await vi.advanceTimersByTimeAsync(60);
      expect(resolved).not.toHaveBeenCalled();
      process.emitData("ne:app=codex\u001b");
      await vi.advanceTimersByTimeAsync(60);
      expect(resolved).not.toHaveBeenCalled();
      process.emitData("\\");
      await vi.advanceTimersByTimeAsync(29);
      expect(resolved).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await ready;
      expect(resolved).toHaveBeenCalledWith(expect.objectContaining({ ready: true, state: "ready" }));
      expect(rejected).not.toHaveBeenCalled();
    } finally { session.stop(); vi.useRealTimers(); }
  });

  it.each(["permission", "question", "auth"])("keeps native Codex %s blocking distinct from readiness", async kind => {
    vi.useFakeTimers();
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, readyQuietMs: 10 });
    try {
      process.emitData(`\u001b]7501;state=blocked:app=codex:kind=${kind}\u001b\\`);
      const resolved = vi.fn();
      const ready = Promise.resolve(session.handleAction("wait_until_ready", { timeoutMs: 1000, quietMs: 10 })).then(resolved, () => undefined);
      await vi.advanceTimersByTimeAsync(20);
      expect(resolved).not.toHaveBeenCalled();
      process.emitData("\u001b]7501;state=idle:app=codex\u001b\\");
      await vi.advanceTimersByTimeAsync(10);
      await ready;
      expect(resolved).toHaveBeenCalledWith(expect.objectContaining({ ready: true }));
    } finally { session.stop(); vi.useRealTimers(); }
  });

  it.each(["idle", "done", "error"])("accepts native Codex %s as ready after a working turn", async state => {
    vi.useFakeTimers();
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, readyQuietMs: 10 });
    try {
      process.emitData("\u001b]7501;state=working:app=codex\u001b\\");
      process.emitData(`\u001b]7501;state=${state}:app=codex\u001b\\`);
      const ready = session.handleAction("wait_until_ready", { timeoutMs: 1000, quietMs: 10 });
      await vi.advanceTimersByTimeAsync(10);
      await expect(ready).resolves.toMatchObject({ ready: true, state: "ready" });
      session.handleAction("enter_text", { text: "/help", submit: true });
      process.emitData("Codex help");
      await vi.advanceTimersByTimeAsync(10);
      await expect(session.handleAction("wait_until_ready", { timeoutMs: 1000, quietMs: 10 })).resolves.toMatchObject({ ready: true });
    } finally { session.stop(); vi.useRealTimers(); }
  });

  it.each(["working", "done"])("uses the last native Codex status in a burst ending in %s", async state => {
    vi.useFakeTimers();
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, readyQuietMs: 10 });
    try {
      const first = state === "working" ? "done" : "working";
      process.emitData(`\u001b]7501;state=${first}:app=codex\u001b\\\u001b]7501;state=${state}:app=codex\u001b\\`);
      await vi.advanceTimersByTimeAsync(10);
      expect(session.snapshot().state?.readiness).toMatchObject({ state: state === "working" ? "busy" : "ready" });
    } finally { session.stop(); vi.useRealTimers(); }
  });

  it("times out when Codex readiness never arrives", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, readyQuietMs: 10 });
      const ready = session.handleAction("wait_until_ready", { timeoutMs: 50, quietMs: 10 }) as Promise<Record<string, unknown>>;
      const expectation = expect(ready).rejects.toThrow("Timed out waiting for Codex readiness after 50 ms");

      await vi.advanceTimersByTimeAsync(50);

      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pending Codex readiness waits through the action context signal", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, readyQuietMs: 10 });
      const controller = new AbortController();
      const ready = session.handleAction("wait_until_ready", { timeoutMs: 1000, quietMs: 10 }, { signal: controller.signal }) as Promise<Record<string, unknown>>;
      const expectation = expect(ready).rejects.toThrow("Wait for Codex readiness was cancelled.");

      controller.abort();

      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels delayed submit keys when the terminal stops", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, submitDelayMs: 25 });

      session.handleAction("enter_text", { text: "run tests", submit: true });
      session.stop();

      await vi.advanceTimersByTimeAsync(25);

      expect(process.killed).toBe(true);
      expect(process.written).toBe("run tests");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels delayed submit keys when the terminal exits", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, submitDelayMs: 25 });

      session.handleAction("enter_text", { text: "run tests", submit: true });
      process.exit(0);

      await vi.advanceTimersByTimeAsync(25);

      expect(process.written).toBe("run tests");
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes trailing line breaks before adding the submit key", () => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process);

    const result = session.handleAction("enter_text", { text: "run tests\n\n", submit: true });

    expect(process.written).toBe("run tests\r");
    expect(result).toEqual({ typed: 9, submitted: true });
  });

  it("maps supported keys to terminal sequences", () => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process);

    session.handleAction("send_key", { key: "ctrl-c" });

    expect(process.written).toBe("\u0003");
  });

  it("keeps recent output within the configured replay buffer", () => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, replayBytes: 6 });

    process.emitData("alpha");
    process.emitData("beta");

    expect(session.snapshot().recentOutput).toBe("habeta");
  });

  it("keeps terminal replay trimming on UTF-8 character boundaries", () => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, replayBytes: 1025 });

    process.emitData("🙂".repeat(400));

    expect(session.snapshot().recentOutput).toBe("🙂".repeat(256));
    expect(session.snapshot().recentOutput).not.toContain("\uFFFD");
  });

  it("rejects invalid terminal dimensions before resizing", () => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process);

    expect(session.handleAction("resize", { cols: 120, rows: 40 })).toEqual({ cols: 120, rows: 40 });
    expect(process.resizes).toEqual([[120, 40]]);
    expect(() => session.handleAction("resize", { cols: 0, rows: 24 })).toThrow("cols must be a positive integer.");
    expect(() => session.handleAction("resize", { cols: 80.5, rows: 24 })).toThrow("cols must be a positive integer.");
    expect(() => session.handleAction("resize", { cols: 80, rows: -1 })).toThrow("rows must be a positive integer.");
    expect(process.resizes).toEqual([[120, 40]]);
  });

  it.each(["exit", "stop", "awaited stop"])("retains terminal replay without resizing the process after %s", async (end) => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process);
    process.emitData("Finished work.\n");
    if (end === "exit") process.exit(0);
    else if (end === "stop") session.stop();
    else await session.handleAction("stop", {});
    const resize = vi.spyOn(process, "resize").mockImplementation(() => { throw new Error("ioctl(2) failed, ENOTTY"); });

    expect(() => session.resize(120, 40)).not.toThrow();
    expect(resize).not.toHaveBeenCalled();
    expect(session.snapshot().recentOutput).toBe("Finished work.\n");
    expect(session.snapshot().status).toBe(end === "exit" ? "completed" : "stopped");
    expect(() => session.resize(0, 40)).toThrow("cols must be a positive integer.");
  });

  it("exposes terminal output through standardized voice context", () => {
    const process = new FakeTerminalProcess();
    const session = new CodexTerminalSession(tab, process, undefined, {
      closeOnExit: false,
      voiceKind: "codex-terminal",
      voiceSummary: "Codex terminal"
    });

    process.emitData("running tests\nall green");

    expect(session.voiceContext()).toMatchObject({
      kind: "codex-terminal",
      cwd: "/tmp",
      status: "running",
      summary: "Codex terminal",
      visibleText: "running tests\nall green",
      recentOutput: "running tests\nall green"
    });
  });

  it("marks successful and failed shell-integrated commands", () => {
    const process = new FakeTerminalProcess();
    const indicators: TabIndicatorUpdate[] = [];
    new CodexTerminalSession(tab, process, {
      setTabIndicator: (indicator) => indicators.push(indicator),
      closeTab: () => undefined
    });

    process.emitData("\u001b]633;D;0\u0007");
    process.emitData("\u001b]133;D;2\u001b\\");

    expect(indicators).toMatchObject([
      { color: "green", label: "Command completed" },
      { color: "red", label: "Command failed" }
    ]);
  });

  it("closes Codex tabs when the Codex process exits cleanly", () => {
    const process = new FakeTerminalProcess();
    const closed: string[] = [];
    new CodexTerminalSession(
      tab,
      process,
      {
        setTabIndicator: () => undefined,
        closeTab: (reason) => closed.push(reason ?? "")
      },
      { closeOnExit: true }
    );

    process.exit(0);

    expect(closed).toEqual(["Codex exited cleanly."]);
  });

  it("keeps immediately failed Codex tabs open long enough to show the failure", () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const closed: string[] = [];
      const statuses: Array<{ status: WorkspaceTab["status"]; message?: string }> = [];
      const session = new CodexTerminalSession(
        tab,
        process,
        {
          setTabIndicator: () => undefined,
          closeTab: (reason) => closed.push(reason ?? "")
        },
        { closeOnExit: true, closeOnExitAfterMs: 2000 }
      );
      session.onStatusChange((status, message) => statuses.push({ status, message }));

      process.exit(1);

      expect(closed).toEqual([]);
      expect(statuses).toEqual([{ status: "failed", message: "Codex exited with code 1." }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still closes Codex tabs after the startup grace period", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeTerminalProcess();
      const closed: string[] = [];
      new CodexTerminalSession(
        tab,
        process,
        {
          setTabIndicator: () => undefined,
          closeTab: (reason) => closed.push(reason ?? "")
        },
        { closeOnExit: true, closeOnExitAfterMs: 2000 }
      );

      await vi.advanceTimersByTimeAsync(2000);
      process.exit(0);

      expect(closed).toEqual(["Codex exited cleanly."]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TerminalIntegrationParser", () => {
  it("parses chunked OSC command-finished events", () => {
    const parser = new TerminalIntegrationParser();

    expect(parser.push("before \u001b]133;D;")).toEqual([]);
    expect(parser.push("1\u0007 after")).toEqual([{ sequence: 133, exitCode: 1 }]);
  });

  it("accepts VS Code OSC 633 command-finished events without exit code", () => {
    const parser = new TerminalIntegrationParser();

    expect(parser.push("\u001b]633;D\u001b\\")).toEqual([{ sequence: 633 }]);
  });

  it("recovers after an overlong unterminated OSC sequence", () => {
    const parser = new TerminalIntegrationParser();

    expect(parser.push(`\u001b]633;${"x".repeat(5000)}`)).toEqual([]);
    expect(parser.push("\u001b]633;D;0\u0007")).toEqual([{ sequence: 633, exitCode: 0 }]);
  });

  it("parses fragmented native Codex status and preserves event order", () => {
    const parser = new TerminalIntegrationParser();
    const events = [..."\u001b]7501;state=working:app=codex\u001b\\"].flatMap(character => parser.push(character));
    expect(events).toEqual([{ sequence: 7501, state: "working" }]);
    expect(parser.push("\u001b]7501;state=done:app=codex\u0007\u001b]133;D;0\u0007\u001b]7501;state=blocked:app=codex:kind=permission\u001b\\"))
      .toEqual([{ sequence: 7501, state: "done" }, { sequence: 133, exitCode: 0 }, { sequence: 7501, state: "blocked" }]);
  });

  it.each(["7501;state=done:app=other", "7501;state=done", "7501;state=clear", "7501;state=unknown:app=codex", "7501;state=done:app=codex:kind=auth", "7501;state=blocked:app=codex:kind=unknown"])("ignores unsupported native status %s", payload => {
    const parser = new TerminalIntegrationParser();
    expect(parser.push(`\u001b]${payload}\u001b\\`)).toEqual([]);
  });
});

async function seedSkill(dataDir: string, id: string, name: string, description: string, body: string): Promise<void> {
  const skillDir = path.join(dataDir, "rules-skills", "skills", id);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    `---\nname: "${id}"\ndescription: "${description}"\ncloudx_name: "${name}"\n---\n\n${body}\n`,
    "utf8"
  );
}

async function seedSystemRule(dataDir: string, id: string, description: string, text: string): Promise<void> {
  const ruleDir = path.join(dataDir, "rules-skills", "system-rules");
  await fs.mkdir(ruleDir, { recursive: true });
  await fs.writeFile(path.join(ruleDir, `${id}.md`), `---\nid: ${id}\ndescription: ${description}\n---\n${text}\n`, "utf8");
}

async function seedSystemSkill(dataDir: string, id: string, name: string, description: string, body: string): Promise<void> {
  const skillDir = path.join(dataDir, "rules-skills", "system-skills", id);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    `---\nname: "${id}"\ndescription: "${description}"\ncloudx_name: "${name}"\n---\n\n${body}\n`,
    "utf8"
  );
}

function withLaunchPreferences(text: string, preferences: Partial<CodexLaunchPreferences>): string {
  return writeCodexLaunchPreferences(text, { ...readCodexLaunchPreferences(undefined), ...preferences });
}

async function seedImagegenSkill(codexHome: string): Promise<void> {
  const skillDir = path.join(codexHome, "skills", ".system", "imagegen");
  await fs.mkdir(path.join(skillDir, "scripts"), { recursive: true });
  await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: imagegen\ndescription: Generate images.\n---\n\nImage generation instructions.\n", "utf8");
  await fs.writeFile(path.join(skillDir, "scripts", "image_gen.py"), "# imagegen helper\n", "utf8");
}

async function withProjectTrustFixture(run: (fixture: { root: string; home: string; factory: CapturingFactory; plugin: CodexTerminalPlugin }) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudx-project."trust-'));
  const home = path.join(root, "codex-home");
  const data = path.join(root, "data");
  await seedImagegenSkill(home);
  vi.stubEnv("CODEX_HOME", home);
  const sources = new CodexStateSources(data, { CODEX_HOME: home });
  const factory = new CapturingFactory();
  try {
    await run({ root, home, factory, plugin: new CodexTerminalPlugin(factory, undefined, data, sources) });
  } finally {
    factory.process?.kill();
    await sources.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function seedExternalSkill(skillsRoot: string, id: string): Promise<string> {
  const skillDir = path.join(skillsRoot, id);
  await fs.mkdir(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  await fs.writeFile(skillPath, `---\nname: ${id}\ndescription: External test skill.\n---\n`, "utf8");
  return skillPath;
}

describe("Codex terminal update recovery", () => {
  it.each([12, 32 * 1024 * 1024])("restores the authoritative screen separately from %i bytes of retained Unicode history", async (replayBytes) => {
    const terminal = new FakeTerminalProcess();
    const beforeSubscription = " BEFORE \x1b[31";
    const history = "😀".repeat((replayBytes - Buffer.byteLength(beforeSubscription)) / 4) + beforeSubscription;
    const subscribe = terminal.onData.bind(terminal);
    vi.spyOn(terminal, "onData").mockImplementationOnce((listener) => {
      const unsubscribe = subscribe(listener);
      listener(history);
      return unsubscribe;
    });
    Object.assign(terminal, {
      onScreen: (listener: (screen: TerminalScreenSnapshot) => void) => {
        listener({ data: `\x1b[?1049h\x1b[?1h\x1b[?2004hSNAPSHOT${beforeSubscription}`, cols: 80, rows: 24 });
        return () => {};
      }
    });
    const restored = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    let session: CodexTerminalSession | undefined;
    try {
      session = new CodexTerminalSession(tab, terminal, undefined, { closeOnExit: false, replayBytes });
      expect(session.snapshot().recentOutput).toBe(history);
      terminal.emitData("mRED");
      const live = vi.fn();
      const attachment = await session.attachTerminal(live);
      expect(attachment.screen).toMatchObject({ cols: 80, rows: 24 });
      await new Promise<void>((resolve) => restored.write(attachment.screen.data, resolve));
      expect(restored.buffer.active.type).toBe("alternate");
      expect(restored.buffer.active.getLine(0)?.translateToString(true)).toBe("SNAPSHOT BEFORE RED");
      expect(restored.buffer.active.getLine(0)?.getCell(16)?.getFgColor()).toBe(1);
      expect(restored.modes).toMatchObject({ applicationCursorKeysMode: true, bracketedPasteMode: true });
      expect(session.snapshot().recentOutput).toBe(Buffer.from(history + "mRED").subarray(-replayBytes).toString());
      terminal.emitData(" AFTER");
      await vi.waitFor(() => expect(live).toHaveBeenCalledExactlyOnceWith(" AFTER"));
      expect(session.snapshot().status).toBe("running");
      attachment.dispose();
    } finally {
      await session?.terminate();
      restored.dispose();
    }
  });

  it("reattaches the exact tab without preparing a conversation or submitting the initial prompt again", async () => {
    const terminal = new FakeTerminalProcess();
    const detach = vi.fn();
    Object.assign(terminal, { detach });
    const factory = { spawn: vi.fn(), attach: vi.fn(async () => terminal) };
    const prepareAgentSession = vi.fn();
    const plugin = new CodexTerminalPlugin(factory);
    const session = await plugin.restoreSession({
      tab, cwd: tab.cwd, initialInput: { prompt: "Do not repeat this work" }, prepareAgentSession,
      controls: { setTabIndicator: vi.fn(), closeTab: vi.fn() }
    });
    expect(factory.attach).toHaveBeenCalledWith(tab.id);
    expect(factory.spawn).not.toHaveBeenCalled();
    expect(prepareAgentSession).not.toHaveBeenCalled();
    expect(terminal.written).toBe("");
    terminal.emitData("Still working");
    expect(session.snapshot().recentOutput).toBe("Still working");
    session.detach!();
    terminal.emitData("After detach");
    expect(detach).toHaveBeenCalledOnce();
    expect(terminal.killed).toBe(false);
    expect(session.snapshot().recentOutput).toBe("Still working");
  });

  it("keeps broker disconnection visible without closing the tab or reporting terminal exit", () => {
    const terminal = new FakeTerminalProcess();
    let disconnect!: (error: Error) => void;
    Object.assign(terminal, { onDisconnect: (listener: (error: Error) => void) => { disconnect = listener; return () => {}; } });
    const closeTab = vi.fn();
    const session = new CodexTerminalSession(tab, terminal, { closeTab, setTabIndicator: vi.fn() }, { closeOnExit: true });
    disconnect(new Error("Broker connection lost"));
    expect(session.snapshot()).toMatchObject({ status: "failed", statusMessage: "Broker connection lost" });
    expect(session.hasExited()).toBe(false);
    expect(closeTab).not.toHaveBeenCalled();
    expect(terminal.killed).toBe(false);
  });

  it("keeps a recovered conversation panel open after a web-only restart and later process failure", async () => {
    const terminal = new FakeTerminalProcess();
    const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
    const plugin = new CodexTerminalPlugin({ spawn: vi.fn(), attach: async () => terminal });
    const session = await plugin.restoreSession({ tab, cwd: tab.cwd, controls, initialInput: { codexRecovered: true } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + CODEX_CLOSE_ON_EXIT_GRACE_MS + 1);
    try {
      terminal.exit(1);
      expect(session.hasExited?.()).toBe(true);
      expect(session.snapshot().status).toBe("failed");
      expect(controls.closeTab).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it("still closes an original restored conversation panel after normal exit beyond the grace period", async () => {
    const terminal = new FakeTerminalProcess();
    const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
    const plugin = new CodexTerminalPlugin({ spawn: vi.fn(), attach: async () => terminal });
    await plugin.restoreSession({ tab, cwd: tab.cwd, controls });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + CODEX_CLOSE_ON_EXIT_GRACE_MS + 1);
    try {
      terminal.exit(0);
      expect(controls.closeTab).toHaveBeenCalledExactlyOnceWith("Codex exited cleanly.");
    } finally { clock.mockRestore(); }
  });

  it("waits for confirmed termination before completing a terminal stop", async () => {
    const terminal = new FakeTerminalProcess();
    let finish!: () => void;
    vi.spyOn(terminal, "terminate").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const session = new CodexTerminalSession(tab, terminal);
    let stopped = false;
    const stopping = session.terminate().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(session.snapshot().status).toBe("stopped");
  });

  it("preserves terminal output and normal exit handling when termination is rejected", async () => {
    const terminal = new FakeTerminalProcess();
    vi.spyOn(terminal, "terminate").mockRejectedValue(new Error("Shutdown rejected."));
    const session = new CodexTerminalSession(tab, terminal);
    await expect(session.terminate()).rejects.toThrow("Shutdown rejected.");
    terminal.emitData("Still running");
    expect(session.snapshot().recentOutput).toBe("Still running");
    terminal.exit(0);
    expect(session.snapshot().status).toBe("completed");
  });
});

describe("Codex conversation recovery after process loss", () => {
  const conversationId = "01a08470-d118-7b72-b1df-439e72e5c744";
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("opens a confirmed fork once with its cwd and runtime while preserving the parent binding", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const openSiblingTab = vi.fn(async () => undefined);
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn(), openSiblingTab };
      const runtimeContext = { activeWindowId: "original-window" };
      const session = await plugin.createSession({ tab, cwd: root, controls, runtimeContext,
        initialInput: { prompt: "Do not replay", model: "gpt-6-astra", reasoningEffort: "max" } });
      const selection = factory.bridgeLaunch().selection;
      const child = "01a08470-d118-7b72-b1df-439e72e5c745";
      const receipt = new CodexConversationRecovery(factory.env!.CODEX_HOME!);
      const forks = new CodexConversationForks(factory.env!.CODEX_HOME!);
      await fs.writeFile(receipt.receiptPath, JSON.stringify({ version: 2, authority: "selected", ...selection, sessionId: conversationId, cwd: root }));
      await vi.waitFor(() => expect(session.restoreInput?.()).toMatchObject({ resume: { sessionId: conversationId } }));
      const value = { version: 1, tabId: tab.id, executionId: selection.executionId, forks: [{ sessionId: child, cwd: root }] };
      await fs.writeFile(`${forks.receiptPath}.tmp`, JSON.stringify(value));
      await fs.rename(`${forks.receiptPath}.tmp`, forks.receiptPath);
      await vi.waitFor(() => expect(openSiblingTab).toHaveBeenCalledExactlyOnceWith({ key: child, cwd: root,
        initialInput: { resume: { mode: "session", sessionId: child }, agent: undefined, codexForkSourceTabId: tab.id, codexRuntimeContext: runtimeContext,
          codexNativeSkillOverrides: expect.any(Array) } }));
      expect(session.restoreInput?.()).toMatchObject({ resume: { sessionId: conversationId }, codexOpenedForks: [child] });
      expect(factory.process!.written).toBe("");
      Object.assign(factory.process!, { detach: vi.fn() });
      Object.assign(factory, { attach: async () => factory.process! });
      const initialInput = session.restoreInput?.();
      session.detach?.();
      const restored = await plugin.restoreSession({ tab, cwd: root, controls, runtimeContext, initialInput });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(openSiblingTab).toHaveBeenCalledOnce();
      expect(restored.restoreInput?.()).toMatchObject({ resume: { sessionId: conversationId } });
      restored.stop?.();
    });
  });

  it("surfaces failed fork placement without clearing the source's recoverable identity or retrying", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn(),
        openSiblingTab: vi.fn(async () => { throw new Error("Source pane closed"); }) };
      const session = await plugin.createSession({ tab, cwd: root, controls, initialInput: { resume: { mode: "session", sessionId: conversationId } } });
      const selection = factory.bridgeLaunch().selection;
      const child = "01a08470-d118-7b72-b1df-439e72e5c745";
      const forks = new CodexConversationForks(factory.env!.CODEX_HOME!);
      const value = { version: 1, tabId: tab.id, executionId: selection.executionId, forks: [{ sessionId: child, cwd: root }] };
      await fs.writeFile(`${forks.receiptPath}.tmp`, JSON.stringify(value));
      await fs.rename(`${forks.receiptPath}.tmp`, forks.receiptPath);
      await vi.waitFor(() => expect(controls.setTabIndicator).toHaveBeenCalledWith(expect.objectContaining({ label: "Fork needs attention" })));
      expect(session.restoreInput?.()).toMatchObject({ resume: { sessionId: conversationId }, codexOpenedForks: [child], codexForkError: expect.stringContaining("Source pane closed") });
      await fs.writeFile(`${forks.receiptPath}.tmp`, JSON.stringify(value));
      await fs.rename(`${forks.receiptPath}.tmp`, forks.receiptPath);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(controls.openSiblingTab).toHaveBeenCalledOnce();
      session.stop?.();
    });
  });

  it("launches a fork with the source template and its own exact resume without inheriting the old prompt or model override", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const runtimeContext = { pluginRuntime: { "rules-skills": { personalityTemplate: { source: "tab", template: { id: "source-template", name: "Source", color: "green", ruleIds: [], skillIds: [] }, rules: [], skills: [] } } } };
      const source = await plugin.createSession({ tab, cwd: root, controls, runtimeContext,
        initialInput: { prompt: "Do not replay", model: "gpt-6-astra", reasoningEffort: "max" } });
      const childId = "01a08470-d118-7b72-b1df-439e72e5c745";
      const child = await plugin.createSession({ tab: { ...tab, id: "child-tab" }, cwd: root, controls,
        runtimeContext: {}, initialInput: { resume: { mode: "session", sessionId: childId }, codexForkSourceTabId: tab.id, codexRuntimeContext: runtimeContext } });
      expect(factory.bridgeLaunch().tuiArgs.slice(-2)).toEqual(["resume", childId]);
      expect(factory.bridgeLaunch().tuiArgs).not.toContain("gpt-6-astra");
      expect(factory.bridgeLaunch().tuiArgs).not.toContain("Do not replay");
      expect(factory.env!.CLOUDX_PERSONALITY_TEMPLATE_ID).toBe("source-template");
      expect(child.restoreInput?.()).toMatchObject({ resume: { sessionId: childId }, codexRuntimeContext: runtimeContext });
      expect(child.restoreInput?.()?.codexExecutionId).not.toBe(source.restoreInput?.()?.codexExecutionId);
      child.stop?.();
      source.stop?.();
    });
  });

  it("opens a confirmed fork once across source exit and recovery before the journal poll", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn(), openSiblingTab: vi.fn(async () => undefined) };
      const session = await plugin.createSession({ tab, cwd: root, controls, initialInput: { resume: { mode: "session", sessionId: conversationId } } });
      await fs.writeFile(path.join(home, "sessions", `rollout-${conversationId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: conversationId, cwd: root } }) + "\n");
      await new Promise(resolve => setImmediate(resolve));
      const selection = factory.bridgeLaunch().selection;
      const forks = new CodexConversationForks(factory.env!.CODEX_HOME!);
      const child = "01a08470-d118-7b72-b1df-439e72e5c745";
      await fs.writeFile(`${forks.receiptPath}.tmp`, JSON.stringify({ version: 1, tabId: tab.id, executionId: selection.executionId,
        forks: [{ sessionId: child, cwd: root }] }));
      await fs.rename(`${forks.receiptPath}.tmp`, forks.receiptPath);
      factory.process!.exit(1);
      await vi.waitFor(() => expect(controls.openSiblingTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: child })));
      expect(session.restoreInput?.()).toMatchObject({ codexOpenedForks: [child] });
      const recovered = await plugin.recoverSession({ tab, cwd: root, controls, initialInput: session.restoreInput?.() });
      expect(controls.openSiblingTab).toHaveBeenCalledOnce();
      expect(recovered.restoreInput?.()).toMatchObject({ codexOpenedForks: [child], resume: { sessionId: conversationId } });
      expect(factory.process!.written).toBe("");
      recovered.stop?.();
      session.stop?.();
    });
  });

  it("opens an unread previous-execution fork before recovery resets its journal", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn(), openSiblingTab: vi.fn(async () => undefined) };
      const session = await plugin.createSession({ tab, cwd: root, controls, initialInput: { resume: { mode: "session", sessionId: conversationId } } });
      const oldInput = session.restoreInput?.();
      const oldExecution = factory.bridgeLaunch().selection.executionId;
      const forks = new CodexConversationForks(factory.env!.CODEX_HOME!);
      session.stop?.();
      await fs.writeFile(path.join(home, "sessions", `rollout-${conversationId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: conversationId, cwd: root } }) + "\n");
      const child = "01a08470-d118-7b72-b1df-439e72e5c745";
      await fs.writeFile(forks.receiptPath, JSON.stringify({ version: 1, tabId: tab.id, executionId: oldExecution,
        forks: [{ sessionId: child, cwd: root }] }));
      const recovered = await plugin.recoverSession({ tab, cwd: root, controls, initialInput: oldInput });
      expect(controls.openSiblingTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: child }));
      expect(recovered.restoreInput?.()).toMatchObject({ codexOpenedForks: [child], resume: { sessionId: conversationId } });
      expect(recovered.restoreInput?.()?.codexExecutionId).not.toBe(oldExecution);
      expect(forks.read(tab.id, oldExecution)).toEqual([]);
      recovered.stop?.();
    });
  });

  it("persists native conversation changes while keeping the launch model and runtime", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const setRestoreInput = vi.fn();
      const runtimeContext = { pluginRuntime: { "rules-skills": { personalityTemplate: { source: "tab", template: { id: "original", name: "Original", color: "green", ruleIds: [], skillIds: [] }, rules: [], skills: [] } } } };
      const session = await plugin.createSession({
        tab, cwd: root, runtimeContext,
        initialInput: { model: "gpt-6-astra", reasoningEffort: "max", resume: { mode: "last" } },
        controls: { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput }
      });
      const identity = new CodexConversationRecovery(factory.env!.CODEX_HOME!);
      await fs.writeFile(identity.receiptPath, JSON.stringify({ version: 2, authority: "selected", ...factory.bridgeLaunch().selection, sessionId: conversationId, cwd: root }));
      await vi.waitFor(() => expect(setRestoreInput).toHaveBeenLastCalledWith(expect.objectContaining({
        model: "gpt-6-astra", reasoningEffort: "max", codexRuntimeContext: runtimeContext,
        resume: { mode: "session", sessionId: conversationId }
      })));
      expect(session.restoreInput?.()).toMatchObject({ resume: { mode: "session", sessionId: conversationId } });
      session.stop?.();
    });
  });

  it("recovers the durable selected conversation when the web observer did not save its last change", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      const initialInput = structuredClone(previous.restoreInput?.());
      const selection = factory.bridgeLaunch().selection;
      expect(initialInput).toMatchObject({ codexExecutionId: selection.executionId });
      Object.assign(factory.process!, { detach: vi.fn() });
      previous.detach?.();
      await fs.writeFile(selection.receiptPath, JSON.stringify({ version: 2, authority: "selected", ...selection, sessionId: conversationId, cwd: root }));
      await fs.writeFile(path.join(home, "sessions", `rollout-${conversationId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: conversationId } }) + "\n");
      const description = await plugin.describeRecovery({ tab, cwd: root, controls, initialInput });
      expect(description).toMatchObject({ canResume: true, conversationId });
      expect(factory.spawns).toBe(1);
      await expect(plugin.describeRecovery({ tab, cwd: root, controls, initialInput: { ...initialInput, codexExecutionId: "old-execution" } })).resolves.toMatchObject({
        canResume: false, message: expect.stringContaining("different tab or execution")
      });
      previous.stop?.();
    });
  });

  it.each([false, true])("clears stale recovery input when cached navigation becomes unconfirmed, including reconnect: %s", reconnect => {
    return withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      const selection = factory.bridgeLaunch().selection;
      const stale = { ...previous.restoreInput?.(), resume: { mode: "session", sessionId: conversationId } };
      if (reconnect) {
        Object.assign(factory.process!, { detach: vi.fn() });
        previous.detach?.();
      }
      await fs.writeFile(selection.receiptPath, JSON.stringify({ version: 2, authority: "unconfirmed", reason: "cached-navigation", tabId: tab.id, executionId: selection.executionId }));
      Object.assign(factory, { attach: vi.fn(async () => factory.process!) });
      const session = reconnect ? await plugin.restoreSession({ tab, cwd: root, controls, initialInput: stale }) : previous;
      await vi.waitFor(() => expect(session.restoreInput?.()).toHaveProperty("codexIdentityError", expect.stringContaining("Select a saved session")));
      expect(session.restoreInput?.()).not.toHaveProperty("resume");
      expect(controls.setRestoreInput).toHaveBeenLastCalledWith(session.restoreInput?.());
      const description = await plugin.describeRecovery({ tab, cwd: root, controls, initialInput: stale });
      expect(description).toEqual({ canResume: false, message: expect.stringContaining("Select a saved session") });
      session.stop?.();
    });
  });

  it("keeps the durable invalidation when restore-input persistence fails", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const setRestoreInput = vi.fn();
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput };
      const session = await plugin.createSession({ tab, cwd: root, controls });
      const selection = factory.bridgeLaunch().selection;
      setRestoreInput.mockRejectedValue(new Error("Persistence unavailable"));
      await fs.writeFile(selection.receiptPath, JSON.stringify({ version: 2, authority: "unconfirmed", reason: "cached-navigation", tabId: tab.id, executionId: selection.executionId }));
      await vi.waitFor(() => expect(session.restoreInput?.()).toHaveProperty("codexIdentityError", expect.stringContaining("Persistence unavailable")));
      expect(session.restoreInput?.()).not.toHaveProperty("resume");
      expect(await plugin.describeRecovery({ tab, cwd: root, controls, initialInput: session.restoreInput?.() })).toEqual({ canResume: false, message: expect.stringContaining("Select a saved session") });
      session.stop?.();
    });
  });

  it("refreshes legacy skills through web reconnection without another launch or prompt", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      const initialInput = structuredClone(previous.restoreInput?.());
      const selection = factory.bridgeLaunch().selection;
      Object.assign(factory.process!, { detach: vi.fn() });
      previous.detach?.();
      await fs.writeFile(selection.receiptPath, JSON.stringify({ version: 2, authority: "selected", ...selection, sessionId: conversationId, cwd: root }));
      const legacySkill = path.join(factory.env!.CODEX_HOME!, "skills/cloudx-exceptions/imagegen");
      await fs.rm(legacySkill, { recursive: true });
      await fs.symlink(path.join(home, "skills/.system/imagegen"), legacySkill, "dir");
      const runtimeContext = { activeWindowId: "restored-window" };
      Object.assign(factory, { attach: vi.fn(async () => factory.process!) });
      const restored = await plugin.restoreSession({ tab, cwd: root, controls, initialInput, runtimeContext });
      expect((await fs.lstat(legacySkill)).isSymbolicLink()).toBe(false);
      expect(await fs.readFile(path.join(legacySkill, "SKILL.md"), "utf8")).toContain(JSON.stringify(path.join(home, "skills/.system/imagegen/SKILL.md")));
      expect(restored.restoreInput?.()).toMatchObject({ codexExecutionId: selection.executionId, resume: { mode: "session", sessionId: conversationId }, codexRuntimeContext: runtimeContext });
      expect(factory.spawns).toBe(1);
      expect(factory.process!.written).toBe("");
      restored.stop?.();
    });
  });

  it.each(["missing-binding", "invalid-skill", "persistence"])("detaches without stopping the surviving process when restore refresh fails: %s", async failure => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      const initialInput = structuredClone(previous.restoreInput?.());
      const terminal = factory.process!;
      const detach = vi.fn();
      Object.assign(terminal, { detach });
      previous.detach?.();
      detach.mockClear();
      Object.assign(factory, { attach: vi.fn(async () => terminal) });
      const generated = factory.env!.CODEX_HOME!;
      const originalConfig = await fs.readFile(path.join(generated, "config.toml"), "utf8");
      let message: string;
      if (failure === "missing-binding") {
        await fs.unlink(path.join(generated, ".cloudx-source.json"));
        message = "Codex launch source binding is missing or invalid.";
      } else if (failure === "invalid-skill") {
        await fs.writeFile(path.join(home, "skills/.system/imagegen/SKILL.md"), "Invalid skill");
        message = "SKILL.md must have YAML frontmatter";
      } else {
        controls.setRestoreInput.mockRejectedValue(new Error("Restore-state persistence failed."));
        message = "Restore-state persistence failed.";
      }
      const outcome = await plugin.restoreSession({ tab, cwd: root, controls, initialInput, runtimeContext: {} }).then(
        session => { session.detach?.(); return "restored"; },
        error => error.message
      );
      expect(outcome).toContain(message);
      expect(detach).toHaveBeenCalledOnce();
      expect(factory.spawns).toBe(1);
      expect(terminal.killed).toBe(false);
      expect(terminal.written).toBe("");
      expect(controls.closeTab).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(generated, "config.toml"), "utf8")).toBe(originalConfig);
      expect((await fs.readdir(generated)).filter(name => name.startsWith(".cloudx-generated-"))).toEqual([]);
    });
  });

  it("explains a missing exact identity and refuses last during recovery", async () => {
    const factory = new CapturingFactory();
    const plugin = new CodexTerminalPlugin(factory);
    const input = { tab, cwd: tab.cwd, initialInput: { resume: { mode: "last" } }, controls: { closeTab: vi.fn(), setTabIndicator: vi.fn() } };
    await expect(plugin.describeRecovery(input)).resolves.toMatchObject({ canResume: false, message: expect.stringContaining("exact conversation ID was not saved") });
    await expect(plugin.recoverSession(input)).rejects.toThrow("Select a saved session");
    expect(factory.spawns).toBe(0);
  });

  it("identifies startup without a selected receipt without offering a nonexistent conversation", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const session = await plugin.createSession({ tab, cwd: root, controls });
      factory.process!.exit(1);
      const recovery = await plugin.describeRecovery({ tab, cwd: root, controls, initialInput: session.restoreInput?.() });

      expect(recovery).toEqual({
        message: "Codex exited before a selected conversation was confirmed. Review the retained terminal output for startup or connection errors. Check Settings → Codex or select a saved session.",
        canResume: false, startupFailed: true
      });
      expect(factory.spawns).toBe(1);
      session.stop?.();
    });
  });

  it("validates the user's exact choice before binding a legacy tab with no saved source", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const input = { tab, cwd: root, controls, initialInput: { resume: { mode: "session", sessionId: conversationId } } };
      await expect(plugin.describeRecovery(input)).resolves.toMatchObject({ canResume: false, message: expect.stringContaining("launch context is unavailable") });
      await expect(plugin.recoverSession(input)).rejects.toThrow("transcript");
      expect(factory.spawns).toBe(0);
      await fs.mkdir(path.join(home, "sessions"), { recursive: true });
      await fs.writeFile(path.join(home, "sessions", `rollout-${conversationId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: conversationId } }) + "\n");
      const session = await plugin.recoverSession(input);
      expect(session.restoreInput?.()).toMatchObject({ resume: { mode: "session", sessionId: conversationId } });
      expect(controls.setRestoreInput).toHaveBeenLastCalledWith(expect.objectContaining({ resume: { mode: "session", sessionId: conversationId } }));
      expect(factory.bridgeLaunch().tuiArgs.slice(-2)).toEqual(["resume", conversationId]);
      expect(JSON.parse(await fs.readFile(path.join(factory.env!.CODEX_HOME!, ".cloudx-source.json"), "utf8"))).toMatchObject({ home });
      session.stop?.();
    });
  });

  it.each(["receipt", "launch input"])("requires explicit selection when the last identity comes from %s", async source => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      const selectedId = "01a08470-d118-7b72-b1df-439e72e5c745";
      for (const id of [conversationId, selectedId]) {
        await fs.writeFile(path.join(home, "sessions", `rollout-${id}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id, cwd: root } }) + "\n");
      }
      if (source === "receipt") {
        const identity = new CodexConversationRecovery(factory.env!.CODEX_HOME!);
        await fs.writeFile(identity.receiptPath, JSON.stringify({ sessionId: conversationId, cwd: root }));
      }
      previous.stop?.();
      const initialInput = source === "launch input" ? { resume: { mode: "session", sessionId: conversationId } } : undefined;
      const recovery = await plugin.describeRecovery({ tab, cwd: root, controls, initialInput });
      expect(recovery).toMatchObject({ canResume: false, message: expect.stringContaining("cannot be confirmed") });
      expect(recovery.conversationId).toBeUndefined();
      expect(factory.spawns).toBe(1);

      const recovered = await plugin.recoverSession({ tab, cwd: root, controls, initialInput: { resume: { mode: "session", sessionId: selectedId } } });
      expect(factory.bridgeLaunch().tuiArgs.slice(-2)).toEqual(["resume", selectedId]);
      expect(factory.args?.at(-1)).not.toContain(conversationId);
      recovered.stop?.();
    });
  });

  it("resumes the selected exact conversation with saved launch context and without replaying its prompt", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const runtimeContext = { pluginRuntime: { "rules-skills": { personalityTemplate: { source: "tab", template: { id: "original", name: "Original", color: "green", ruleIds: [], skillIds: [] }, rules: [], skills: [] } } } };
      const previous = await plugin.createSession({ tab, cwd: root, controls, runtimeContext, initialInput: { prompt: "Do not replay", model: "gpt-6-astra", reasoningEffort: "max" } });
      previous.stop?.();
      await fs.writeFile(path.join(home, "sessions", `rollout-${conversationId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: conversationId, cwd: root } }) + "\n");
      const initialInput = { ...previous.restoreInput?.(), resume: { mode: "session", sessionId: conversationId } };
      await expect(plugin.describeRecovery({ tab, cwd: root, controls, initialInput })).resolves.toMatchObject({ canResume: false, message: expect.stringContaining("cannot be confirmed") });
      const recovered = await plugin.recoverSession({ tab, cwd: root, controls, initialInput, prepareAgentSession: async () => { throw new Error("Must not prepare another conversation"); } });
      expect(factory.bridgeLaunch().tuiArgs.slice(-2)).toEqual(["resume", conversationId]);
      expect(factory.args?.at(-1)).toContain("--cd");
      expect(factory.bridgeLaunch().tuiArgs).toContain("gpt-6-astra");
      expect(factory.args?.at(-1)).not.toContain("Do not replay");
      expect(factory.env?.CLOUDX_PERSONALITY_TEMPLATE_ID).toBe("original");
      expect(recovered.restoreInput?.()).not.toHaveProperty("prompt");
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + CODEX_CLOSE_ON_EXIT_GRACE_MS + 1);
      factory.process!.exit(1);
      expect(recovered.hasExited?.()).toBe(true);
      expect(recovered.snapshot().status).toBe("failed");
      expect(controls.closeTab).not.toHaveBeenCalled();
    });
  });

  it("reports an unavailable exact transcript without starting a replacement", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      previous.stop?.();
      const input = { tab, cwd: root, controls, initialInput: { resume: { mode: "session", sessionId: conversationId } } };
      const recovery = await plugin.describeRecovery(input);
      expect(recovery).toMatchObject({ canResume: false, message: expect.stringContaining("transcript") });
      expect(recovery.conversationId).toBeUndefined();
      await expect(plugin.recoverSession(input)).rejects.toThrow("transcript");
      expect(factory.spawns).toBe(1);
    });
  });

  it("persists an explicitly selected identity before spawn acknowledgement can fail", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn(async (_input: Record<string, unknown>) => undefined) };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      previous.stop?.();
      await fs.writeFile(path.join(home, "sessions", `rollout-${conversationId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: conversationId } }) + "\n");
      controls.setRestoreInput.mockClear();
      vi.spyOn(factory, "spawn").mockImplementation(async () => {
        expect(controls.setRestoreInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resume: { mode: "session", sessionId: conversationId } }));
        expect(controls.setRestoreInput.mock.calls[0]![0]).not.toHaveProperty("prompt");
        throw new Error("Spawn acknowledgement lost");
      });
      await expect(plugin.recoverSession({ tab, cwd: root, controls, initialInput: { prompt: "Old work", resume: { mode: "session", sessionId: conversationId } } })).rejects.toThrow("Spawn acknowledgement lost");
    });
  });
});


it.each([false, true].flatMap(publicTab => [false, true].map(noisyShutdown => ({ publicTab, noisyShutdown }))))("surfaces a split bridge recovery blocker on terminal failure (public tab $publicTab, noisy shutdown $noisyShutdown)", ({ publicTab, noisyShutdown }) => {
  const process = new FakeTerminalProcess();
  const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
  const session = new CodexTerminalSession(tab, process, controls, { closeOnExit: publicTab, replayBytes: 1 });
  process.emitData("CloudX native worker bri");
  process.emitData("dge: Native app-server message exceeds the 128 MiB output limit.\r\n" + (noisyShutdown ? "late native stderr\r\n".repeat(300) : ""));
  process.exit(1);
  expect(session.snapshot()).toMatchObject({ status: "failed", statusMessage: expect.stringContaining("Native app-server message exceeds the 128 MiB output limit.") });
  expect(session.snapshot().statusMessage).toContain("code 1");
  expect(controls.closeTab).not.toHaveBeenCalled();
});

it("keeps the latest bridge blocker bounded after later shutdown output", () => {
  const process = new FakeTerminalProcess();
  const session = new CodexTerminalSession(tab, process, undefined, { closeOnExit: false, replayBytes: 1 });
  process.emitData("CloudX native worker bridge: Previous failure.\r\n");
  process.emitData("CloudX native worker bridge: " + "x".repeat(5000) + "\r\n");
  process.emitData("late native stderr\r\n".repeat(300));
  process.exit(1);
  expect(session.snapshot().statusMessage).toBe("Terminal exited with code 1. " + "x".repeat(1024));
});

describe("targeted native client recovery", () => {
  const threadId = "01a08470-d118-7b72-b1df-439e72e5c744";
  const lastError = { message: "The provider reported an internal processing error.", kind: "terminal" as const, code: "internalServerError", requestId: "c7b3f67f-64a0-9617-b3e2-049f9ae48d79", httpStatusCode: 200 };

  it("restarts the exact conversation and saved workspace without replaying the original prompt", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn(), setRestoreInput: vi.fn() };
      const runtimeContext = { activeWindowId: "saved-window" };
      const previous = await plugin.createSession({ tab, cwd: root, controls, runtimeContext, initialInput: { prompt: "Never replay this prompt", model: "gpt-6-astra", reasoningEffort: "max" } });
      const selection = factory.bridgeLaunch().selection;
      const work = { version: 1 as const, tabId: tab.id, executionId: selection.executionId, threadId, updatedAt: new Date().toISOString(), turnId: "turn-1", turnStatus: "failed" as const, goalStatus: "blocked" as const, lastError };
      const transcript = path.join(home, "sessions", `rollout-${threadId}.jsonl`);
      const transcriptContent = JSON.stringify({ type: "session_meta", payload: { id: threadId, cwd: root } }) + "\n";
      await fs.writeFile(transcript, transcriptContent);
      await fs.writeFile(path.join(root, "working-file.txt"), "Preserve work");
      await fs.writeFile(selection.receiptPath, JSON.stringify({ version: 2, authority: "selected", ...selection, sessionId: threadId, cwd: root }));
      await fs.writeFile(codexNativeWorkPath(factory.env!.CODEX_HOME!), JSON.stringify(work));
      await vi.waitFor(() => expect(previous.nativeWork?.()).toEqual(work));
      expect(previous.snapshot().status).toBe("running");
      const prepared = await plugin.prepareNativeRecovery({ tab: { ...tab, nativeWork: work }, cwd: root, controls, initialInput: previous.restoreInput?.() }, { action: "restart-native", executionId: selection.executionId, sessionId: threadId });
      expect(factory.process!.killed).toBe(false);
      expect(factory.process!.written).toBe("");
      await previous.terminate?.();
      const recovered = await plugin.recoverSession(prepared);
      try {
        const launch = factory.bridgeLaunch();
        expect(launch.tuiArgs.slice(-2)).toEqual(["resume", threadId]);
        expect(launch.tuiArgs).toContain("gpt-6-astra");
        expect(launch.workHealth).toMatchObject({ expectedThreadId: threadId, recovery: true, previousError: lastError });
        expect(launch.selection.executionId).not.toBe(selection.executionId);
        expect(factory.args!.at(-1)).not.toContain("Never replay");
        expect(recovered.restoreInput?.()).toMatchObject({ codexRuntimeContext: runtimeContext, resume: { mode: "session", sessionId: threadId } });
        expect(recovered.restoreInput?.()).not.toHaveProperty("prompt");
        expect(recovered.restoreInput?.()).not.toHaveProperty("codexNativeRecovery");
        expect(recovered.nativeWork?.()).toMatchObject({ executionId: launch.selection.executionId, threadId, goalStatus: "blocked", lastError, recoveryStatus: "awaiting_goal_resume" });
        expect(await fs.readFile(transcript, "utf8")).toBe(transcriptContent);
        expect(await fs.readFile(path.join(root, "working-file.txt"), "utf8")).toBe("Preserve work");
        expect(factory.process!.written).toBe("");
        expect(controls.closeTab).not.toHaveBeenCalled();
      } finally { await recovered.terminate?.(); }
    });
  });

  it.each(["missing-selection", "stale-selection", "stale-work", "missing-transcript", "workspace-mismatch", "running-turn", "completed-turn"])("rejects %s before touching the live client", async failure => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      const selection = factory.bridgeLaunch().selection;
      const work = { version: 1, tabId: tab.id, executionId: selection.executionId, threadId, updatedAt: new Date().toISOString(), turnStatus: "failed", goalStatus: "blocked", lastError };
      if (failure !== "missing-transcript") await fs.writeFile(path.join(home, "sessions", `rollout-${threadId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: threadId, cwd: root } }) + "\n");
      if (failure !== "missing-selection") await fs.writeFile(selection.receiptPath, JSON.stringify({ version: 2, authority: "selected", ...selection, sessionId: threadId, cwd: failure === "workspace-mismatch" ? home : root, ...(failure === "stale-selection" ? { executionId: threadId } : {}) }));
      await fs.writeFile(codexNativeWorkPath(factory.env!.CODEX_HOME!), JSON.stringify({ ...work,
        ...(failure === "stale-work" ? { executionId: threadId } : {}),
        ...(failure === "running-turn" ? { turnStatus: "running" } : {}),
        ...(failure === "completed-turn" ? { turnStatus: "completed", goalStatus: "active" } : {})
      }));
      await expect(plugin.prepareNativeRecovery({ tab, cwd: root, controls, initialInput: previous.restoreInput?.() }, { action: "restart-native", executionId: selection.executionId, sessionId: threadId })).rejects.toThrow();
      expect(factory.spawns).toBe(1);
      expect(factory.process!.killed).toBe(false);
      expect(factory.process!.written).toBe("");
      previous.stop?.();
    });
  });

  it("keeps the live client when its saved account was deleted", async () => {
    await withProjectTrustFixture(async ({ root, home, factory }) => {
      const data = path.join(root, "data");
      const accounts = new AgentAccountStore(data, { CODEX_HOME: home });
      accounts.bindInstallationOwner(new InstallationOwner({
        journal: new ReleaseJournal(path.join(root, "installation")),
        store: new ArtifactStore({ root: path.join(root, "artifacts") }),
      }));
      const account = await accounts.create({ providerId: "codex", label: "Saved account", kind: "subscription" });
      const sources = new CodexStateSources(data, { CODEX_HOME: home });
      const plugin = new CodexTerminalPlugin(factory, undefined, data, sources, process.env, { accounts, claudeSettings: { read: vi.fn() } });
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls, initialInput: { agent: { providerId: "codex", accountId: account.id } } });
      try {
        const selection = factory.bridgeLaunch().selection;
        await fs.writeFile(path.join(home, "sessions", `rollout-${threadId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: threadId, cwd: root } }) + "\n");
        await fs.writeFile(selection.receiptPath, JSON.stringify({ version: 2, authority: "selected", ...selection, sessionId: threadId, cwd: root }));
        await fs.writeFile(codexNativeWorkPath(factory.env!.CODEX_HOME!), JSON.stringify({ version: 1, tabId: tab.id, executionId: selection.executionId, threadId, updatedAt: new Date().toISOString(), turnStatus: "failed", goalStatus: "blocked" }));
        await accounts.delete(account.id);
        await expect(plugin.prepareNativeRecovery({ tab, cwd: root, controls, initialInput: previous.restoreInput?.() }, { action: "restart-native", executionId: selection.executionId, sessionId: threadId })).rejects.toThrow("selected agent account no longer exists");
        expect(factory.process!.killed).toBe(false);
        expect(factory.spawns).toBe(1);
      } finally { previous.stop?.(); await sources.dispose(); }
    });
  });

  it("rechecks source receipt authority after asynchronous transcript validation", async () => {
    await withProjectTrustFixture(async ({ root, home, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      const selection = factory.bridgeLaunch().selection;
      const work = { version: 1, tabId: tab.id, executionId: selection.executionId, threadId, updatedAt: new Date().toISOString(), turnId: "failed-turn", turnStatus: "failed", goalStatus: "blocked" };
      const workPath = codexNativeWorkPath(factory.env!.CODEX_HOME!);
      await fs.writeFile(path.join(home, "sessions", `rollout-${threadId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: threadId, cwd: root } }) + "\n");
      await fs.writeFile(selection.receiptPath, JSON.stringify({ version: 2, authority: "selected", ...selection, sessionId: threadId, cwd: root }));
      await fs.writeFile(workPath, JSON.stringify(work));
      const requireTranscript = CodexConversationRecovery.prototype.requireTranscript;
      vi.spyOn(CodexConversationRecovery.prototype, "requireTranscript").mockImplementation(async function (this: CodexConversationRecovery, sessionId, sourceHome) {
        await fs.writeFile(workPath, JSON.stringify({ ...work, turnId: "new-turn", turnStatus: "running", goalStatus: "active" }));
        return requireTranscript.call(this, sessionId, sourceHome);
      });
      await expect(plugin.prepareNativeRecovery({ tab, cwd: root, controls, initialInput: previous.restoreInput?.() }, { action: "restart-native", executionId: selection.executionId, sessionId: threadId })).rejects.toThrow("changed while recovery was prepared");
      expect(factory.process!.killed).toBe(false);
      expect(factory.spawns).toBe(1);
      previous.stop?.();
    });
  });

  it("restores durable native diagnostics while reattaching the same live execution", async () => {
    await withProjectTrustFixture(async ({ root, factory, plugin }) => {
      const controls = { closeTab: vi.fn(), setTabIndicator: vi.fn() };
      const previous = await plugin.createSession({ tab, cwd: root, controls });
      const selection = factory.bridgeLaunch().selection;
      const work = { version: 1, tabId: tab.id, executionId: selection.executionId, threadId, updatedAt: new Date().toISOString(), turnStatus: "failed", goalStatus: "blocked", lastError };
      await fs.writeFile(codexNativeWorkPath(factory.env!.CODEX_HOME!), JSON.stringify(work));
      const initialInput = previous.restoreInput?.();
      Object.assign(factory.process!, { detach: vi.fn() });
      previous.detach?.();
      Object.assign(factory, { attach: vi.fn(async () => factory.process!) });
      const restored = await plugin.restoreSession({ tab, cwd: root, controls, initialInput });
      try {
        expect(restored.nativeWork?.()).toEqual(work);
        expect(restored.snapshot().nativeWork).toEqual(work);
        expect(restored.hasExited?.()).toBe(false);
        expect(factory.spawns).toBe(1);
      } finally { restored.stop?.(); }
    });
  });
});

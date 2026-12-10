import { randomUUID } from "node:crypto";

import type {
  CreatePluginSessionInput,
  PluginSession,
} from "@cloudx/plugin-api";
import type {
  AgentSwitchRequest,
  DirectoryOwnershipReconciliation,
  WorkspaceTab,
} from "@cloudx/shared";
import { afterEach, expect, it, vi } from "vitest";

import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import type {
  TerminalProcess,
  TerminalProcessFactory,
} from "../terminal/TerminalProcess.js";
import type { TerminalExit } from "../terminal/TerminalSupervisor.js";
import type { CodexLaunchCacheLifecycle } from "./CodexLaunchCacheLifecycle.js";
import type { CodexStateSources } from "./CodexStateSources.js";
import {
  CodexTerminalPlugin,
  CodexTerminalSession,
} from "./CodexTerminalPlugin.js";

class FakeTerminalProcess implements TerminalProcess {
  readonly write = vi.fn<(data: string) => void>();
  readonly resize = vi.fn<(cols: number, rows: number) => void>();
  readonly kill = vi.fn();
  readonly terminate = vi.fn(async () => {});
  readonly detach = vi.fn();
  private readonly dataListeners = new Set<(data: string) => void>();

  onData(listener: (data: string) => void) {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(_listener: (event: TerminalExit) => void) {
    return () => {};
  }

  emitData(data: string) {
    for (const listener of this.dataListeners) listener(data);
  }
}

class CapturingFactory implements TerminalProcessFactory {
  readonly terminal = new FakeTerminalProcess();
  readonly spawn = vi.fn(async () => this.terminal);
  readonly attach = vi.fn(async (_tabId: string) => this.terminal);
}

const tab: WorkspaceTab = {
  id: "provider-lifecycle-tab",
  pluginId: "codex-terminal",
  title: "Synthetic provider",
  cwd: "/synthetic-provider",
  status: "running",
  indicator: {
    color: "green",
    label: "OK",
    updatedAt: new Date(0).toISOString(),
  },
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

function admission(domainId = "sessions") {
  return new LifecycleDomainAdmission({
    domainId,
    ownerInstanceId: randomUUID(),
    generation: "synthetic-provider",
  });
}

function input(): CreatePluginSessionInput {
  return {
    tab,
    cwd: tab.cwd,
    controls: { closeTab: vi.fn(), setTabIndicator: vi.fn() },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const sessions: CodexTerminalSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.stop();
  vi.useRealTimers();
});

function sessionFixture(
  options: {
    submitDelayMs?: number;
    applyRuntimeContext?: () => Promise<{
      prompt: string;
      voiceSummary: string;
    }>;
  } = {},
) {
  const domain = admission();
  const terminal = new FakeTerminalProcess();
  const session = new CodexTerminalSession(tab, terminal, input().controls, {
    closeOnExit: false,
    lifecycleAdmission: domain,
    ...options,
  });
  sessions.push(session);
  return { domain, terminal, session };
}

it("binds the provider only once to sessions before producer work starts", async () => {
  const factory = new CapturingFactory();
  const plugin = new CodexTerminalPlugin(factory);
  expect(() => plugin.setLifecycleAdmission(admission("workspace"))).toThrow(
    "sessions domain",
  );
  plugin.setLifecycleAdmission(admission());
  expect(() => plugin.setLifecycleAdmission(admission())).toThrow(
    "once before",
  );
  const unbound = new CodexTerminalPlugin(factory);
  const restored = await unbound.restoreSession(input());
  expect(() => unbound.setLifecycleAdmission(admission())).toThrow(
    "once before",
  );
  restored.stop!();
});

it("refuses every provider producer before cache, account, source or terminal work", async () => {
  const factory = new CapturingFactory();
  const sourceEffect = vi.fn(async () => {
    throw new Error("Source must not run.");
  });
  const sources = {
    readBinding: sourceEffect,
    resolve: sourceEffect,
    viewPath: sourceEffect,
    reconcileOwnership: sourceEffect,
  } as unknown as CodexStateSources;
  const withProfile = vi.fn(
    async (_tabId: string, operation: () => Promise<PluginSession>) =>
      operation(),
  );
  const cache = { withProfile } as unknown as CodexLaunchCacheLifecycle;
  const plugin = new CodexTerminalPlugin(
    factory,
    undefined,
    undefined,
    sources,
    {},
    undefined,
    cache,
  );
  const domain = admission();
  plugin.setLifecycleAdmission(domain);
  domain.close();
  const producerCalls = [
    () => plugin.createSession(input()),
    () => plugin.restoreSession(input()),
    () =>
      plugin.recoverSession({
        ...input(),
        initialInput: { resume: { mode: "picker" } },
      }),
    () =>
      plugin.prepareNativeRecovery(input(), {
        action: "restart-native",
        executionId: "old-execution",
        sessionId: "old-session",
      }),
    () =>
      plugin.reconcileOwnership(
        input(),
        {} as DirectoryOwnershipReconciliation,
      ),
    () => plugin.prepareAgentSwitch(input(), {} as AgentSwitchRequest),
  ];
  for (const call of producerCalls)
    await expect(call()).rejects.toMatchObject({ statusCode: 503 });
  expect(withProfile).not.toHaveBeenCalled();
  expect(sourceEffect).not.toHaveBeenCalled();
  expect(factory.attach).not.toHaveBeenCalled();
  expect(factory.spawn).not.toHaveBeenCalled();
  expect(domain.snapshot().pending).toBe(0);
  expect(plugin.descriptor().id).toBe("codex-terminal");
  expect(plugin.defaultTitleContext({})).toBeUndefined();
});

it("keeps an accepted restore pending through closure and guards its returned raw session", async () => {
  const factory = new CapturingFactory();
  const entered = deferred();
  const release = deferred();
  factory.attach.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return factory.terminal;
  });
  const plugin = new CodexTerminalPlugin(factory);
  const domain = admission();
  plugin.setLifecycleAdmission(domain);
  const restoring = plugin.restoreSession(input());
  await entered.promise;
  expect(domain.snapshot().pending).toBe(1);
  domain.close();
  await expect(plugin.restoreSession(input())).rejects.toMatchObject({
    statusCode: 503,
  });
  release.resolve();
  const restored = await restoring;
  sessions.push(restored as CodexTerminalSession);
  expect(() => restored.write?.("late input")).toThrow("admission is closed");
  expect(factory.terminal.write).not.toHaveBeenCalled();
  await domain.drain();
});

it("refuses raw input, resize, runtime updates and mutating actions before effects", async () => {
  const applyRuntimeContext = vi.fn(async () => ({
    prompt: "update",
    voiceSummary: "updated",
  }));
  const { domain, terminal, session } = sessionFixture({ applyRuntimeContext });
  domain.close();
  expect(() => session.write("late input")).toThrow("admission is closed");
  expect(() => session.resize(100, 30)).toThrow("admission is closed");
  await expect(session.applyRuntimeContext()).rejects.toMatchObject({
    statusCode: 503,
  });
  for (const [action, value] of [
    ["enter_text", { text: "late", submit: true }],
    ["send_key", { key: "enter" }],
    ["resize", { cols: 100, rows: 30 }],
    ["stop", {}],
    ["finish", { threadId: "thread", turnId: "turn" }],
  ] as const)
    await expect(
      Promise.resolve().then(() => session.handleAction(action, value)),
    ).rejects.toMatchObject({ statusCode: 503 });
  expect(terminal.write).not.toHaveBeenCalled();
  expect(terminal.resize).not.toHaveBeenCalled();
  expect(terminal.kill).not.toHaveBeenCalled();
  expect(applyRuntimeContext).not.toHaveBeenCalled();
});

it("leaves retained commands, readiness and snapshots readable after closure", async () => {
  const { domain, terminal, session } = sessionFixture();
  terminal.emitData("\u001b]633;D;0\u0007");
  domain.close();
  expect(session.snapshot().tabId).toBe(tab.id);
  expect(session.voiceContext().cwd).toBe(tab.cwd);
  await expect(
    session.handleAction("command_details", {}),
  ).resolves.toMatchObject({ tabId: tab.id });
  await expect(
    session.handleAction("wait_until_ready", { timeoutMs: 20, quietMs: 1 }),
  ).resolves.toMatchObject({ ready: true });
  expect(terminal.write).not.toHaveBeenCalled();
});

it("lets an accepted runtime update finish its input after closure", async () => {
  const entered = deferred();
  const release = deferred();
  const { domain, terminal, session } = sessionFixture({
    applyRuntimeContext: async () => {
      entered.resolve();
      await release.promise;
      return { prompt: "accepted update", voiceSummary: "updated" };
    },
  });
  const updating = session.applyRuntimeContext();
  await entered.promise;
  domain.close();
  release.resolve();
  await expect(updating).resolves.toMatchObject({ applied: true });
  expect(terminal.write).toHaveBeenCalledExactlyOnceWith(
    "\u001b[200~accepted update\u001b[201~\r",
  );
  await domain.drain();
});

it("tracks delayed submit independently after the submitting action ends", async () => {
  vi.useFakeTimers();
  const { domain, terminal, session } = sessionFixture({ submitDelayMs: 100 });
  await session.handleAction("enter_text", {
    text: "accepted input",
    submit: true,
  });
  expect(domain.snapshot().pending).toBe(1);
  domain.close();
  expect(() => session.write("new input")).toThrow("admission is closed");
  await vi.advanceTimersByTimeAsync(100);
  await domain.drain();
  expect(terminal.write.mock.calls).toEqual([["accepted input"], ["\r"]]);
  expect(domain.snapshot().pending).toBe(0);
});

it("does not let an ended parent borrow authority from its delayed submit", async () => {
  const later = deferred();
  const release = deferred();
  const { domain, terminal, session } = sessionFixture({
    submitDelayMs: 60_000,
  });
  let callback!: Promise<void>;
  await domain.run(async () => {
    await session.handleAction("enter_text", {
      text: "accepted input",
      submit: true,
    });
    callback = later.promise.then(() => {
      session.write("expired parent");
    });
  });
  const child = domain.run(async () => {
    await release.promise;
  });
  domain.close();
  later.resolve();
  await expect(callback).rejects.toMatchObject({ statusCode: 503 });
  expect(terminal.write.mock.calls).toEqual([["accepted input"]]);
  session.stop();
  release.resolve();
  await child;
  await domain.drain();
});

it.each(["stop", "terminate", "detach"] as const)(
  "clears accepted delayed input through explicit %s cleanup after closure",
  async (cleanup) => {
    vi.useFakeTimers();
    const { domain, terminal, session } = sessionFixture({
      submitDelayMs: 100,
    });
    await session.handleAction("enter_text", {
      text: "accepted input",
      submit: true,
    });
    domain.close();
    await session[cleanup]();
    await domain.drain();
    await vi.advanceTimersByTimeAsync(100);
    expect(
      terminal[cleanup === "stop" ? "kill" : cleanup],
    ).toHaveBeenCalledOnce();
    expect(terminal.write.mock.calls).toEqual([["accepted input"]]);
    expect(domain.snapshot().pending).toBe(0);
  },
);

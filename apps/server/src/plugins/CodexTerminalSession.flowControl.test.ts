import fs from "node:fs/promises";
import type { Terminal } from "@xterm/headless";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexNativeWork, WorkspaceTab } from "@cloudx/shared";

import { CodexTerminalPlugin, CodexTerminalSession } from "./CodexTerminalPlugin.js";
import { DurableTerminalProcessFactory } from "../terminal/DurableTerminalProcess.js";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import type { TerminalProducer } from "../terminal/TerminalProcess.js";
import { TerminalScreen, type TerminalScreenSnapshot } from "../terminal/TerminalScreen.js";
import { retainTerminalDiagnostics } from "../terminal/testing/TerminalDiagnostics.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const tab: WorkspaceTab = {
  id: "owned-output", pluginId: "codex-terminal", ownerPluginId: "forge", title: "Owned terminal",
  cwd: "/tmp", status: "running", indicator: { color: "green", label: "Running", updatedAt: new Date(0).toISOString() },
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString()
};

describe("directly owned terminal output", () => {
  it("pauses pending UTF-8 bytes and resumes parsing without a browser attachment", async () => {
    const { terminal, session } = fixture();
    const original = await session.attachTerminal(() => {});
    original.dispose();
    const chunk = "😀".repeat(16 * 1024);
    for (let index = 0; index < 3; index++) terminal.data(chunk);
    expect(terminal.pauseOutput).not.toHaveBeenCalled();
    terminal.data(chunk);
    expect(terminal.pauseOutput).toHaveBeenCalledOnce();
    expect(terminal.resumeOutput).not.toHaveBeenCalled();

    const restored = await session.attachTerminal(() => {});
    expect(terminal.resumeOutput).toHaveBeenCalledOnce();
    expect(restored.screen.data).toContain("😀");
    terminal.data("x".repeat(256 * 1024));
    expect(terminal.pauseOutput).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(terminal.resumeOutput).toHaveBeenCalledTimes(2));
    expect(Buffer.byteLength(session.snapshot().recentOutput!)).toBeLessThanOrEqual(1024);
  });

  it("tracks 5,000 tiny chunks through shared parse progress without per-chunk flush barriers", async () => {
    const { terminal, session } = fixture();
    const flush = vi.spyOn(TerminalScreen.prototype, "flush");
    const received: string[] = [];
    const original = await session.attachTerminal(data => received.push(data));
    const chunk = "x".repeat(64);
    try {
      for (let index = 0; index < 5000; index++) terminal.data(chunk);
      expect(flush).not.toHaveBeenCalled();
      expect(terminal.pauseOutput).toHaveBeenCalledOnce();
      expect(session.terminalDiagnostics().screen).toMatchObject({ pendingBytes: 320_000, pendingChunks: 5000, pendingOperations: 10 });
      const restored = await session.attachTerminal(() => undefined);
      restored.dispose();
      expect(terminal.resumeOutput).toHaveBeenCalledOnce();
      expect(received.join("")).toBe(chunk.repeat(5000));
      expect(session.terminalDiagnostics().screen).toMatchObject({ pendingBytes: 0, pendingChunks: 0, parsedBytes: 320_000, parsedBatches: 10 });
    } finally {
      flush.mockRestore();
      original.dispose();
    }
  });

  it("pauses one-byte chunks before they reach the pending chunk bound", async () => {
    const { terminal, session } = fixture();
    for (let index = 0; index < 4095; index++) terminal.data("x");
    expect(terminal.pauseOutput).not.toHaveBeenCalled();
    terminal.data("x");
    expect(terminal.pauseOutput).toHaveBeenCalledOnce();
    expect(session.terminalDiagnostics().screen.pendingBytes).toBe(4096);
    const attached = await session.attachTerminal(() => {});
    attached.dispose();
    expect(terminal.resumeOutput).toHaveBeenCalledOnce();
  });

  it.each([
    { turnStatus: "running", kind: "retry", expected: "retrying" },
    { turnStatus: "completed", kind: "retry", goalStatus: "blocked", expected: "historical" },
    { turnStatus: "failed", kind: "terminal", expected: "unresolved" },
    { turnStatus: "running", kind: "terminal", incidentResolvedByTurnId: "recovered-turn", expected: "resolved" },
    { turnStatus: "running", kind: "retry", errorTurnId: "earlier-turn", expected: "historical" },
    { turnStatus: "running", expected: "none" },
  ] as const)("projects native error state $expected independently of the mirror queue", async example => {
    const terminal = new TestProducer("");
    const work: CodexNativeWork = { version: 1, tabId: tab.id, executionId: "execution", threadId: "private-thread", turnId: "turn",
      updatedAt: new Date(0).toISOString(), turnStatus: example.turnStatus,
      goalStatus: "goalStatus" in example ? example.goalStatus : "active",
      ...("kind" in example && example.kind !== undefined ? { lastError: { message: "private native response and credentials", kind: example.kind, code: "serverOverloaded", turnId: "errorTurnId" in example ? example.errorTurnId : "turn" } } : {}),
      ...("incidentResolvedByTurnId" in example ? { incidentResolvedByTurnId: example.incidentResolvedByTurnId } : {}) };
    const session = new CodexTerminalSession(tab, terminal, undefined, { closeOnExit: false, initialNativeWork: work });
    cleanups.push(() => session.terminate());
    terminal.data("private conversation output");
    const diagnostics = session.terminalDiagnostics();
    expect(diagnostics.native.errorState).toBe(example.expected);
    expect(diagnostics.screen.pendingBytes).toBeGreaterThan(0);
    expect(JSON.stringify(diagnostics)).not.toMatch(/private|credentials/u);
    expect(session.nativeWork()).toBe(work);
    expect(session.snapshot().status).toBe("running");
    expect(terminal.write).not.toHaveBeenCalled();
    expect(terminal.kill).not.toHaveBeenCalled();
  });

  it("accounts for output delivered synchronously when the native consumer subscribes", async () => {
    const { terminal, session } = fixture("x".repeat(256 * 1024));
    expect(terminal.pauseOutput).toHaveBeenCalledOnce();
    const restored = await session.attachTerminal(() => {});
    expect(terminal.resumeOutput).toHaveBeenCalledOnce();
    expect(restored.screen.data).toContain("x".repeat(100));
  });

  it.each(["terminate", "stop action"] as const)("keeps paused output recoverable when %s is rejected", async (close) => {
    const { terminal, session } = fixture();
    terminal.terminate.mockRejectedValueOnce(new Error("Descendants are still running."));
    terminal.data("x".repeat(256 * 1024));
    expect(terminal.pauseOutput).toHaveBeenCalledOnce();
    await expect(close === "terminate" ? session.terminate() : session.handleAction("stop", {}))
      .rejects.toThrow("Descendants are still running.");
    const restored = await session.attachTerminal(() => {});
    expect(terminal.resumeOutput).toHaveBeenCalledOnce();
    expect(session.snapshot().status).toBe("running");
    expect(restored.screen.data).toContain("x".repeat(100));
    session.write("NEXT_COMMAND\n");
    expect(terminal.write).toHaveBeenCalledWith("NEXT_COMMAND\n");
    terminal.data("\r\nAFTER_REJECTED_STOP");
    expect((await session.attachTerminal(() => {})).screen.data).toContain("AFTER_REJECTED_STOP");
  });

  it.each(["terminate", "stop action", "stop", "exit"] as const)("does not resume an exited producer during %s", async (close) => {
    const { terminal, session } = fixture();
    const received: string[] = [];
    await session.attachTerminal(data => { received.push(data); });
    const data = "x".repeat(256 * 1024);
    terminal.data(data);
    expect(terminal.pauseOutput).toHaveBeenCalledOnce();
    if (close === "terminate") await session.terminate();
    else if (close === "stop action") await session.handleAction("stop", {});
    else if (close === "stop") session.stop();
    else terminal.exit();
    await vi.waitFor(() => expect(received.join("")).toBe(data));
    expect(terminal.resumeOutput).not.toHaveBeenCalled();
    expect(session.snapshot().status).toBe(close === "exit" ? "completed" : "stopped");
    if (close === "stop action") {
      expect((await session.attachTerminal(() => {})).screen.data).toContain("x".repeat(100));
    } else if (close === "terminate") {
      await expect(session.attachTerminal(() => {})).rejects.toThrow("disposed");
    }
  });

  it("keeps native accounting and raw output alive after an asynchronous mirror parser failure", async () => {
    const terminal = new TestProducer("");
    const onEnded = vi.fn();
    const session = new CodexTerminalSession(tab, terminal, undefined, { closeOnExit: false, onEnded });
    cleanups.push(() => session.terminate());
    const screen = (session as unknown as { screen: TerminalScreen }).screen;
    const parser = (screen as unknown as { terminal: Terminal }).terminal;
    vi.spyOn(parser, "write").mockImplementationOnce(() => { throw new Error("sensitive native output"); });
    terminal.data("x".repeat(256 * 1024));
    expect(terminal.pauseOutput).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(session.terminalDiagnostics().screen.failure).toContain("Rebuild this terminal mirror"));
    expect(terminal.resumeOutput).toHaveBeenCalledOnce();
    terminal.data("AFTER_MIRROR_FAILURE");
    expect(session.snapshot().status).toBe("running");
    expect(session.snapshot().recentOutput).toContain("AFTER_MIRROR_FAILURE");
    expect(session.hasExited()).toBe(false);
    expect(onEnded).not.toHaveBeenCalled();
    expect(terminal.kill).not.toHaveBeenCalled();
    expect(terminal.terminate).not.toHaveBeenCalled();
    expect(terminal.write).not.toHaveBeenCalled();
    expect(JSON.stringify(session.terminalDiagnostics())).not.toContain("sensitive native output");
    await expect(session.attachTerminal(() => undefined)).rejects.toThrow("Rebuild this terminal mirror");
  });

  it("releases paused producer output when the mirror parser stops making progress", async () => {
    vi.useFakeTimers();
    const { terminal, session } = fixture();
    const screen = (session as unknown as { screen: TerminalScreen }).screen;
    const parser = (screen as unknown as { terminal: Terminal }).terminal;
    vi.spyOn(parser, "write").mockImplementationOnce(() => undefined);
    try {
      terminal.data("x".repeat(256 * 1024));
      expect(terminal.pauseOutput).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5000);
      expect(terminal.resumeOutput).toHaveBeenCalledOnce();
      expect(session.snapshot().status).toBe("running");
      expect(session.hasExited()).toBe(false);
      expect(session.terminalDiagnostics().screen.failure).toContain("Rebuild this terminal mirror");
    } finally {
      screen.discard();
      vi.useRealTimers();
    }
  });

  it("reports a producer resume failure and still confirms explicit termination", async () => {
    const { terminal, session } = fixture();
    terminal.resumeOutput.mockImplementationOnce(() => { throw new Error("Native output resume failed."); });
    terminal.data("x".repeat(256 * 1024));
    await vi.waitFor(() => expect(session.terminalDiagnostics().screen.failure).toContain("Rebuild this terminal mirror"));
    expect(session.snapshot().status).toBe("running");
    await expect(session.handleAction("stop", {})).resolves.toEqual({ stopped: true });
    expect(terminal.terminate).toHaveBeenCalledOnce();
    expect(session.snapshot().status).toBe("stopped");
  });
});

describe("broker mirror recovery flow control", () => {
  it.each([
    { size: "above the resume watermark", cols: 100, pairs: 12, pausedAtHandoff: false },
    { size: "above the pause watermark", cols: 300, pairs: 50, pausedAtHandoff: true },
  ])("bounds sustained output after rebuilding a paused mirror from a screen $size", async ({ cols, pairs, pausedAtHandoff }) => {
    const authoritative = new TerminalScreen(cols, 30);
    const rendered = new TerminalScreen(cols, 30);
    const initial = "\x1b[?2004h" + Array.from({ length: 900 }, (_, index) => `${index}: ${"界🙂".repeat(pairs)}\r\n`).join("");
    authoritative.write(initial);
    const snapshot = await authoritative.snapshot();
    expect(Buffer.byteLength(snapshot.data)).toBeGreaterThan(64 * 1024);
    const terminal = new RecoveringProducer(snapshot);
    const session = new CodexTerminalSession(tab, terminal, undefined, { closeOnExit: false, replayBytes: 1024 });
    const received: string[] = [];
    const attached = await session.attachTerminal(data => { received.push(data); rendered.write(data); }, screen => rendered.restore(screen));
    const oldParser = ((session as unknown as { screen: TerminalScreen }).screen as unknown as { terminal: Terminal }).terminal;
    vi.spyOn(oldParser, "write").mockImplementationOnce(() => undefined);
    let timer: ReturnType<typeof setInterval> | undefined;
    vi.useFakeTimers();
    try {
      terminal.data("stalled".repeat(40 * 1024));
      expect(terminal.pauseOutput).toHaveBeenCalledOnce();
      expect(terminal.paused).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(oldParser.write).toHaveBeenCalledOnce();
      terminal.afterRestore = () => {
        const parser = ((session as unknown as { screen: TerminalScreen }).screen as unknown as { terminal: Terminal }).terminal;
        const write = parser.write.bind(parser);
        vi.spyOn(parser, "write").mockImplementation((data, callback) => write(data, () => { setTimeout(() => callback?.(), 10); }));
      };
      let delivered = 0;
      let deliveredAtRecoveryCompletion = -1;
      const rebuilding = session.rebuildTerminalMirror().then(() => { deliveredAtRecoveryCompletion = delivered; });
      const pausedAtReplacement = terminal.paused;
      const pausesAtReplacement = terminal.pauseOutput.mock.calls.length;
      const chunks = Array.from({ length: 128 }, (_, index) => {
        const prefix = `\x1b[31mLIVE_${index}_界🙂\x1b[0m `;
        return prefix + ".".repeat(32 * 1024 - Buffer.byteLength(prefix) - 2) + "\r\n";
      });
      let pauseStateMismatches = 0;
      let maxPendingBytes = session.terminalDiagnostics().screen.pendingBytes;
      timer = setInterval(() => {
        if (!terminal.paused && delivered < chunks.length) terminal.data(chunks[delivered++]!);
        maxPendingBytes = Math.max(maxPendingBytes, session.terminalDiagnostics().screen.pendingBytes);
        if ((session as unknown as { outputPaused: boolean }).outputPaused !== terminal.paused) pauseStateMismatches++;
        if (delivered === chunks.length) clearInterval(timer);
      }, 1);
      await vi.advanceTimersByTimeAsync(2000);
      await rebuilding;
      console.info("MIRROR_RECOVERY_FLOW_CONTROL " + JSON.stringify({ snapshotBytes: Buffer.byteLength(snapshot.data),
        deliveredChunks: delivered, deliveredAtRecoveryCompletion, deliveredBytes: delivered * 32 * 1024, maxPendingBytes, pauseStateMismatches,
        pausedAtReplacement, pausesAtReplacement, pauses: terminal.pauseOutput.mock.calls.length, resumes: terminal.resumeOutput.mock.calls.length,
        diagnostics: session.terminalDiagnostics().screen }));
      expect(pausedAtReplacement).toBe(pausedAtHandoff);
      expect(pausesAtReplacement).toBe(pausedAtHandoff ? 2 : 1);
      expect(pauseStateMismatches).toBe(0);
      expect(terminal.pauseOutput.mock.calls.length).toBeGreaterThan(1);
      expect(maxPendingBytes).toBeLessThanOrEqual(Math.max(Buffer.byteLength(snapshot.data) + 2, 256 * 1024 + 32 * 1024 - 1));
      expect(delivered).toBe(chunks.length);
      expect(deliveredAtRecoveryCompletion).toBeLessThan(delivered);
      authoritative.write(chunks.join(""));
      const expected = authoritative.snapshot();
      const actual = session.attachTerminal(() => undefined);
      const browser = rendered.snapshot();
      await vi.advanceTimersByTimeAsync(1000);
      const current = await actual;
      expect(current.screen).toEqual(await expected);
      expect(await browser).toEqual(current.screen);
      expect(received.join("")).toBe(chunks.join(""));
      expect(session.terminalDiagnostics().screen).toMatchObject({ pendingBytes: 0, pendingChunks: 0 });
      expect(session.terminalDiagnostics().screen.failure).toBeUndefined();
      expect(terminal.paused).toBe(false);
      expect((session as unknown as { outputPaused: boolean }).outputPaused).toBe(terminal.paused);
      expect(session.snapshot().status).toBe("running");
      expect(terminal.write).not.toHaveBeenCalled();
      expect(terminal.kill).not.toHaveBeenCalled();
      expect(terminal.terminate).not.toHaveBeenCalled();
      current.dispose();
    } finally {
      if (timer) clearInterval(timer);
      attached.dispose();
      (session as unknown as { screen: TerminalScreen }).screen.discard();
      authoritative.discard();
      rendered.discard();
      vi.useRealTimers();
      await session.terminate();
    }
  });
});

describe.skipIf(process.platform !== "linux")("native Forge-owned terminal output", () => {
  it("delivers a 64 MiB burst with 1024 replay bytes, snapshots, subsequent input, and confirmed termination", async context => {
    const diagnostics = retainTerminalDiagnostics(context, "native-owned-output-burst");
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-owned-output-"));
    cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
    const shell = path.join(directory, "codex-fixture");
    await fs.writeFile(shell, "#!/bin/sh\nexec /bin/bash --noprofile --norc\n", { mode: 0o700 });
    vi.stubEnv("SHELL", "/bin/sh");
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", shell);
    const native = new NodePtyTerminalProcessFactory();
    const spawnNative = native.spawn.bind(native);
    const spawn = vi.spyOn(native, "spawn").mockImplementation(async (...args) => diagnostics.observe(await spawnNative(...args)));
    const factory = new DurableTerminalProcessFactory(path.join(directory, "absent-broker.sock"), native);
    const plugin = new CodexTerminalPlugin(factory, 1024);
    const closeTab = vi.fn();
    const session = await plugin.createSession({
      tab: { ...tab, cwd: directory }, cwd: directory, controls: { closeTab, setTabIndicator: vi.fn() }
    });
    cleanups.push(() => session.terminate!());
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0][2]).not.toHaveProperty("sessionId");
    const producer = await spawn.mock.results[0].value;
    const pause = vi.spyOn(producer, "pauseOutput");
    let output = "";
    let printableBytes = 0;
    await session.attachTerminal!((data) => {
      printableBytes += data.length - data.replaceAll("@", "").length;
      output = (output + data).slice(-4096);
    });
    try {
      diagnostics.enterPhase("wait for shell readiness");
      session.write!("stty -echo; PS1=''; printf '\\nREADY_PID=%s\\n' \"$$\"\n");
      await vi.waitFor(() => expect(output).toMatch(/READY_PID=\d+/u));
      const pid = Number(/READY_PID=(\d+)/u.exec(output)![1]);
      diagnostics.enterPhase("receive 64 MiB and BURST_DONE");
      session.write!("python3 -c \"import os; [os.write(1, b'@' * 65536) for _ in range(1024)]\"; printf '\\nBURST_DONE=%s\\n' \"$$\"\n");
      // Match the broker burst budget while coverage workers share CPU time.
      await vi.waitFor(() => expect(session.snapshot().recentOutput).toContain(`BURST_DONE=${pid}`), { timeout: 120_000 });
      diagnostics.enterPhase("restore screen after burst");
      const restored = await session.attachTerminal!(() => {});
      expect(printableBytes).toBe(64 * 1024 * 1024);
      expect(restored.screen.data).toContain(`BURST_DONE=${pid}`);
      expect(pause).toHaveBeenCalled();
      expect(session.snapshot().status).toBe("running");
      expect(Buffer.byteLength(session.snapshot().recentOutput!)).toBeLessThanOrEqual(1024);
      diagnostics.enterPhase("send input after burst");
      await session.handleAction("enter_text", { text: "printf '\\nAFTER_BURST=%s\\n' \"$$\"", submit: true });
      await vi.waitFor(() => expect(output).toContain(`AFTER_BURST=${pid}`));
      expect((await session.attachTerminal!(() => {})).screen.data).toContain(`AFTER_BURST=${pid}`);
      diagnostics.enterPhase("terminate shell and retain screen");
      await expect(session.handleAction("stop", {})).resolves.toEqual({ stopped: true });
      expect(() => process.kill(pid, 0)).toThrow();
      expect(session.snapshot().status).toBe("stopped");
      expect((await session.attachTerminal!(() => {})).screen.data).toContain(`AFTER_BURST=${pid}`);
      expect(closeTab).not.toHaveBeenCalled();
    } catch (error) {
      diagnostics.fail(error);
      throw error;
    }
  }, 135_000);
});

function fixture(initialOutput = "") {
  const terminal = new TestProducer(initialOutput);
  const session = new CodexTerminalSession(tab, terminal, undefined, { closeOnExit: false, replayBytes: 1024 });
  cleanups.push(() => session.terminate());
  return { terminal, session };
}

class TestProducer implements TerminalProducer {
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: { exitCode: number }) => void>();
  readonly pauseOutput = vi.fn();
  readonly resumeOutput = vi.fn();
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly kill = vi.fn(() => this.exit());
  readonly terminate = vi.fn(async () => this.exit());

  constructor(private readonly initialOutput: string) {}

  onData(listener: (data: string) => void) {
    this.dataListeners.add(listener);
    if (this.initialOutput) listener(this.initialOutput);
    return () => { this.dataListeners.delete(listener); };
  }

  onExit(listener: (event: { exitCode: number }) => void) {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  data(data: string) { for (const listener of this.dataListeners) listener(data); }
  exit() { for (const listener of this.exitListeners) listener({ exitCode: 0 }); }
}

class RecoveringProducer extends TestProducer {
  paused = false;
  afterRestore?: () => void;
  override readonly pauseOutput = vi.fn(() => { this.paused = true; });
  override readonly resumeOutput = vi.fn(() => { this.paused = false; });
  readonly canRecoverScreen = () => true;

  constructor(private readonly recoveryScreen: TerminalScreenSnapshot) { super(""); }

  async recoverScreen(restore: (screen: TerminalScreenSnapshot) => void): Promise<void> {
    this.resumeOutput();
    restore(this.recoveryScreen);
    this.afterRestore?.();
  }
}

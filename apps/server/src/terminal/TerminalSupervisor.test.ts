import fs from "node:fs/promises";
import nativeFs from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import type { IPty } from "node-pty";
import type { TerminalExecutionBinding } from "@cloudx/plugin-api";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TerminalSupervisor } from "./TerminalSupervisor.js";

const directories: string[] = [];
const serviceOwner = {
  kind: "service" as const, serviceId: "voice-context" as const,
  lifecycleInstanceId: "11111111-1111-4111-8111-111111111111", lifecycleGeneration: "lifecycle-7",
  taskId: "22222222-2222-4222-8222-222222222222", voiceRequestId: "33333333-3333-4333-8333-333333333333"
};

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe("TerminalSupervisor ownership receipts", () => {
  it.each(["confirmed", "missing", "tampered", "retained-directory", "cleanup-error"])("binds an observation diagnostic to original %s cleanup evidence", async evidence => {
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    vi.spyOn(nativeFs, "watch").mockReturnValue(watcher as never);
    syncBuiltinESMExports();
    const fixture = await supervisorFixture();
    const observationFailure = new Error("Injected receipt observation failure");
    if (evidence !== "missing") {
      await fixture.receipt("complete", { pid: evidence === "tampered" ? 2_147_483_647 : process.pid, exitCode: 23 });
    }
    watcher.emit("error", observationFailure);
    expect(fixture.supervisor.isConfirmedCleanupDiagnostic(observationFailure)).toBe(false);
    if (evidence !== "missing") await fixture.acknowledged();
    if (evidence !== "retained-directory") await fs.rm(fixture.directory, { recursive: true });
    if (evidence === "cleanup-error") vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("Receipt cleanup failed"));
    fixture.exit();

    const result = await fixture.supervisor.completion;
    expect(result.error).toBeInstanceOf(Error);
    await expect(fixture.supervisor.terminate()).rejects.toBe(result.error);
    expect(fixture.supervisor.isConfirmedCleanupDiagnostic(result.error)).toBe(evidence === "confirmed");
    expect(fixture.supervisor.isConfirmedCleanupDiagnostic(new Error(result.error!.message))).toBe(false);
    expect(fixture.supervisor.isConfirmedCleanupDiagnostic(undefined)).toBe(false);
    if (evidence === "confirmed") {
      expect(result.error).toMatchObject({ message: "Terminal receipt observation failed; descendant cleanup was confirmed.", cause: { cause: observationFailure } });
      const other = await supervisorFixture(true);
      other.exit();
      await other.supervisor.completion;
      expect(other.supervisor.isConfirmedCleanupDiagnostic(result.error)).toBe(false);
    }
  });

  it.each([
    { ...serviceOwner, lifecycleGeneration: "" },
    { ...serviceOwner, lifecycleGeneration: "a".repeat(129) },
    { ...serviceOwner, lifecycleGeneration: "not a generation" },
    { ...serviceOwner, lifecycleInstanceId: "not-a-uuid" },
    { ...serviceOwner, taskId: "not-a-uuid" },
    { ...serviceOwner, voiceRequestId: "not-a-uuid" },
    { ...serviceOwner, serviceId: "other" },
    { ...serviceOwner, tabId: "fake-tab" }
  ])("rejects an invalid service binding before observing its process: %j", owner => {
    const onExit = vi.fn();
    expect(() => new TerminalSupervisor({ pid: process.pid, onExit, kill: vi.fn() }, "/unopened", {
      owner, executionId: "execution", bootId: "boot", pidNamespace: "pid:[1]", directory: "/unopened"
    } as TerminalExecutionBinding)).toThrow("Terminal execution owner is invalid");
    expect(onExit).not.toHaveBeenCalled();
  });

  it("accepts original service receipts without a tab or Forge owner", async () => {
    const fixture = await supervisorFixture(true, serviceOwner);
    await fixture.receipt("ready", fixture.identity);
    await fixture.supervisor.ready();
    await fixture.receipt("complete", { ...fixture.identity, exitCode: 0 });
    fixture.exit();
    await expect(fixture.supervisor.terminate()).resolves.toBeUndefined();
    expect(await fs.readdir(fixture.directory)).toEqual(["complete.json", "ready.json"]);
  });

  it.each([
    undefined, { ...serviceOwner, serviceId: "other-service" },
    { ...serviceOwner, lifecycleGeneration: "lifecycle-6" },
    { ...serviceOwner, lifecycleInstanceId: "44444444-4444-4444-8444-444444444444" },
    { ...serviceOwner, taskId: "44444444-4444-4444-8444-444444444444" },
    { ...serviceOwner, voiceRequestId: "44444444-4444-4444-8444-444444444444" },
    { ...serviceOwner, tabId: "invented-tab" },
    { workerId: "worker", attemptId: "attempt", tabId: "tab" }
  ])("rejects missing, foreign or expired service ownership: %j", async owner => {
    const fixture = await supervisorFixture(true, serviceOwner);
    await fixture.receipt("ready", { ...fixture.identity, owner });
    await expect(fixture.supervisor.ready()).rejects.toThrow("invalid ownership receipt");
    await fixture.receipt("ready", fixture.identity);
    await fixture.receipt("complete", { ...fixture.identity, owner, exitCode: 0 });
    fixture.exit();
    await expect(fixture.supervisor.terminate()).rejects.toThrow("without confirming its descendants stopped");
    expect(await fs.readdir(fixture.directory)).toEqual(["complete.json", "ready.json"]);
  });

  it("pins service ownership independently of a caller mutating its binding", async () => {
    const owner = { ...serviceOwner };
    const fixture = await supervisorFixture(true, owner);
    owner.lifecycleGeneration = "lifecycle-8";
    await fixture.receipt("ready", { ...fixture.identity, owner });
    await expect(fixture.supervisor.ready()).rejects.toThrow("invalid ownership receipt");
    fixture.exit();
    await fixture.supervisor.completion;
  });

  it("retains execution-bound evidence after a command exits before startup is observed", async () => {
    const fixture = await supervisorFixture(true);
    await fixture.receipt("ready", fixture.identity);
    await fixture.receipt("complete", { ...fixture.identity, exitCode: 23 });
    fixture.exit();

    await expect(fixture.supervisor.ready()).resolves.toBeUndefined();
    await expect(fixture.supervisor.terminate()).resolves.toBeUndefined();
    expect(await fixture.supervisor.completion).toEqual({ event: { exitCode: 23 } });
    expect(await fs.readdir(fixture.directory)).toEqual(["complete.json", "ready.json"]);
  });

  it.each([
    { executionId: "another-execution" },
    { owner: undefined }, { owner: { workerId: "worker", attemptId: "other", tabId: "tab" } },
    { bootId: "another-boot" },
    { pidNamespace: "pid:[another-namespace]" },
    { started: "0" },
    { started: 123 },
    { started: undefined }
  ])("rejects startup and completion evidence with a changed binding: %j", async (changed) => {
    const fixture = await supervisorFixture(true);
    await fixture.receipt("ready", { ...fixture.identity, ...changed });
    await expect(fixture.supervisor.ready()).rejects.toThrow("invalid ownership receipt");
    await fixture.receipt("ready", fixture.identity);
    await fixture.receipt("complete", { ...fixture.identity, exitCode: 0, ...changed });
    fixture.exit();

    await expect(fixture.supervisor.terminate()).rejects.toThrow("without confirming its descendants stopped");
    expect(await fs.readdir(fixture.directory)).toEqual(["complete.json", "ready.json"]);
  });

  it("requires matching startup evidence before accepting durable completion", async () => {
    const fixture = await supervisorFixture(true);
    await fixture.receipt("complete", { ...fixture.identity, exitCode: 0 });
    fixture.exit();

    await expect(fixture.supervisor.terminate()).rejects.toThrow("without confirming its descendants stopped");
    await expect(fs.access(fixture.directory)).resolves.toBeUndefined();
  });

  it("retains the execution's error receipt when completion cannot be proven", async () => {
    const fixture = await supervisorFixture(true);
    await fixture.receipt("error", { ...fixture.identity, message: "Execution binding is invalid" });
    fixture.exit();

    await expect(fixture.supervisor.terminate()).rejects.toThrow("Execution binding is invalid");
    expect(await fs.readdir(fixture.directory)).toEqual(["error.json"]);
  });

  it("includes the supervisor's diagnostic in the startup message and preserves its cause", async () => {
    const fixture = await supervisorFixture(true);
    const message = "Terminal supervisor execution JSON is invalid; a stale broker/server is using incompatible supervisor arguments";
    await fixture.receipt("error", { ...fixture.identity, message });
    fixture.exit();

    await expect(fixture.supervisor.ready()).rejects.toMatchObject({
      message: expect.stringContaining(message),
      cause: expect.objectContaining({ message: `Terminal supervision failed: ${message}` })
    });
    expect(await fs.readdir(fixture.directory)).toEqual(["error.json"]);
  });

  it("accepts completed ownership when the command exits before startup is observed", async () => {
    const fixture = await supervisorFixture();
    await fixture.receipt("complete", { pid: process.pid, exitCode: 23 });
    await fixture.acknowledged();
    await fs.rm(fixture.directory, { recursive: true });
    fixture.exit();

    await expect(fixture.supervisor.ready()).resolves.toBeUndefined();
    await expect(fixture.supervisor.terminate()).resolves.toBeUndefined();
    expect(await fixture.supervisor.completion).toEqual({ event: { exitCode: 23 } });
    await expect(fs.access(fixture.directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    undefined,
    { pid: 2_147_483_647, exitCode: 0 },
    { pid: process.pid, exitCode: "0" },
    { pid: process.pid, exitCode: -1 },
    { pid: process.pid, exitCode: 256 },
    { pid: process.pid, exitCode: 0, signal: 0 },
    { pid: process.pid, exitCode: 0, signal: 65 },
    { pid: process.pid, exitCode: 17, signal: 9 },
    []
  ])("refuses missing or invalid completion evidence: %j", async (receipt) => {
    const fixture = await supervisorFixture();
    if (receipt !== undefined) await fixture.receipt("complete", receipt);
    fixture.exit();

    await expect(fixture.supervisor.terminate()).rejects.toThrow();
    expect(await fixture.supervisor.completion).toMatchObject({ event: { exitCode: 125 }, error: expect.any(Error) });
  });

  it("resolves a failed ownership result if receipt cleanup fails", async () => {
    const fixture = await supervisorFixture();
    await fixture.receipt("complete", { pid: process.pid, exitCode: 0 });
    vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("Receipt directory cannot be removed"));
    fixture.exit();

    await expect(fixture.supervisor.terminate()).rejects.toThrow("Receipt directory cannot be removed");
    expect(await fixture.supervisor.completion).toMatchObject({ event: { exitCode: 125 }, error: expect.any(Error) });
  });

  it("rejects successful completion when the helper leaves its acknowledged directory behind", async () => {
    const fixture = await supervisorFixture();
    await fixture.receipt("complete", { pid: process.pid, exitCode: 0 });
    await fixture.acknowledged();
    fixture.exit();

    await expect(fixture.supervisor.terminate()).rejects.toMatchObject({
      message: "Terminal supervisor exited before removing its ephemeral receipt directory.",
      cause: expect.objectContaining({ pid: process.pid, phase: "receipt-cleanup" })
    });
    await expect(fs.access(fixture.directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("acknowledges rejected evidence for cleanup without accepting the command", async () => {
    const fixture = await supervisorFixture();
    await fixture.receipt("complete", { pid: process.pid, exitCode: -1 });
    await fixture.acknowledged();
    await fs.rm(fixture.directory, { recursive: true });
    fixture.exit();

    await expect(fixture.supervisor.terminate()).rejects.toThrow("without confirming its descendants stopped");
  });

  for (const operation of ["write", "rename"] as const) {
    it.each(["ENOSPC", "EDQUOT"])(`reconciles an acknowledgement ${operation} failure with %s only on explicit shutdown`, async code => {
      const fixture = await supervisorFixture();
      const failure = Object.assign(new Error("Acknowledgement storage is full"), { code });
      let capacityAvailable = false;
      let attempts = 0;
      const originalWrite = fs.writeFile.bind(fs);
      const originalRename = fs.rename.bind(fs);
      vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
        if (operation === "write" && String(args[0]).endsWith("acknowledged.tmp")) {
          attempts++;
          if (!capacityAvailable) throw failure;
        }
        return originalWrite(...args);
      });
      vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
        if (operation === "rename" && String(args[1]).endsWith("acknowledged.json")) {
          attempts++;
          if (!capacityAvailable) throw failure;
        }
        return originalRename(...args);
      });
      let stopping: Promise<void> | undefined;
      try {
        await fixture.receipt("complete", { pid: process.pid, exitCode: 23 });
        await vi.waitFor(() => expect(attempts).toBe(1));
        capacityAvailable = true;
        await fixture.receipt("unrelated", {});
        await new Promise(resolve => setImmediate(resolve));
        expect(attempts).toBe(1);
        stopping = fixture.supervisor.terminate();
        void stopping.catch(() => {});
        await fixture.acknowledged();
        expect(attempts).toBe(2);
        await fs.rm(fixture.directory, { recursive: true });
        fixture.exit();
        await expect(stopping).resolves.toBeUndefined();
        expect(await fixture.supervisor.completion).toEqual({ event: { exitCode: 23 } });
      } finally {
        fixture.exit();
        await fixture.supervisor.completion;
        await stopping?.catch(() => {});
      }
    });
  }

  it.each(["ENOSPC", "EDQUOT", "EACCES"])("preserves failed acknowledgement after %s when explicit reconciliation is unsafe", async code => {
    const fixture = await supervisorFixture();
    const failure = Object.assign(new Error("Acknowledgement unavailable"), { code });
    const originalWrite = fs.writeFile.bind(fs);
    let attempts = 0;
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (String(args[0]).endsWith("acknowledged.tmp")) { attempts++; throw failure; }
      return originalWrite(...args);
    });
    await fixture.receipt("complete", { pid: process.pid, exitCode: 23 });
    await vi.waitFor(() => expect(attempts).toBe(1));
    if (code !== "EACCES") fixture.native.pid = 2_147_483_647;
    vi.useFakeTimers();
    const stopped = expect(fixture.supervisor.terminate()).rejects.toThrow("shutdown deadline");
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;
    expect(attempts).toBe(1);
    if (code !== "EACCES") expect(fixture.native.kill).not.toHaveBeenCalled();
    fixture.exit();
    expect(await fixture.supervisor.completion).toMatchObject({ event: { exitCode: 125 }, error: failure });
  });

  it("rechecks completion ownership before accepting a retried acknowledgement", async () => {
    const fixture = await supervisorFixture();
    const originalWrite = fs.writeFile.bind(fs);
    const failure = Object.assign(new Error("Acknowledgement storage is full"), { code: "ENOSPC" });
    let attempts = 0;
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (String(args[0]).endsWith("acknowledged.tmp") && attempts++ === 0) throw failure;
      return originalWrite(...args);
    });
    await fixture.receipt("complete", { pid: process.pid, exitCode: 23 });
    await vi.waitFor(() => expect(attempts).toBe(1));
    await fixture.receipt("complete", { pid: 2_147_483_647, exitCode: 0 });
    const stopping = expect(fixture.supervisor.terminate()).rejects.toThrow("without confirming its descendants stopped");
    await fixture.acknowledged();
    await fs.rm(fixture.directory, { recursive: true });
    fixture.exit();
    await stopping;
    expect(await fixture.supervisor.completion).toMatchObject({ event: { exitCode: 125 }, error: expect.any(Error) });
  });

  it("refuses startup evidence from a different process", async () => {
    const fixture = await supervisorFixture();
    await fixture.receipt("ready", { pid: 2_147_483_647 });

    await expect(fixture.supervisor.ready()).rejects.toThrow("invalid ownership receipt");
    fixture.exit();
    await fixture.supervisor.completion;
  });

  it("fails the stop deadline without declaring a living supervisor quiescent", async () => {
    const fixture = await supervisorFixture();
    vi.useFakeTimers();
    const stopped = expect(fixture.supervisor.terminate()).rejects.toThrow("shutdown deadline");
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;
    expect(fixture.native.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    fixture.exit();
    await fixture.supervisor.completion;
  });

  it("allows an explicit completion recheck after an earlier stop deadline without signaling again", async () => {
    const fixture = await supervisorFixture();
    vi.useFakeTimers();
    const stopped = expect(fixture.supervisor.terminate()).rejects.toThrow("shutdown deadline");
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;
    await fixture.receipt("complete", { pid: process.pid, exitCode: 0 });
    await fixture.acknowledged();
    await fs.rm(fixture.directory, { recursive: true });
    fixture.exit();

    await expect(fixture.supervisor.terminate()).resolves.toBeUndefined();
    expect(fixture.native.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("allows a later explicit shutdown request after a deadline while the supervisor remains alive", async () => {
    const fixture = await supervisorFixture();
    vi.useFakeTimers();
    const first = expect(fixture.supervisor.terminate()).rejects.toThrow("shutdown deadline");
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.native.kill).toHaveBeenCalledTimes(1);

    const second = fixture.supervisor.terminate();
    expect(fixture.supervisor.terminate()).toBe(second);
    expect(fixture.native.kill).toHaveBeenCalledTimes(2);
    await fixture.receipt("complete", { pid: process.pid, exitCode: 0 });
    await fixture.acknowledged();
    await fs.rm(fixture.directory, { recursive: true });
    fixture.exit();
    await expect(second).resolves.toBeUndefined();
  });
});

async function supervisorFixture(durable = false, owner: TerminalExecutionBinding["owner"] = { workerId: "worker", attemptId: "attempt", tabId: "tab" }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-receipt-test-"));
  directories.push(directory);
  let exit!: () => void;
  const native = {
    pid: process.pid,
    onExit: (listener: () => void) => { exit = listener; return { dispose() {} }; },
    kill: vi.fn()
  };
  const execution = { owner, executionId: "test-execution", bootId: "test-boot", pidNamespace: "pid:[test-namespace]", directory };
  const stat = await fs.readFile(`/proc/${process.pid}/stat`, "utf8");
  const identity = {
    executionId: execution.executionId, bootId: execution.bootId, pidNamespace: execution.pidNamespace, owner: execution.owner,
    pid: process.pid, started: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]!
  };
  const supervisor = new TerminalSupervisor(native as unknown as IPty, directory, durable ? execution : undefined);
  return {
    directory, native, supervisor, identity, exit: () => exit(),
    receipt: async (name: string, value: unknown) => {
      await fs.writeFile(path.join(directory, `${name}.tmp`), JSON.stringify(value));
      await fs.rename(path.join(directory, `${name}.tmp`), path.join(directory, `${name}.json`));
    },
    acknowledged: async () => {
      // Await real filesystem I/O even in tests controlling the shutdown clock.
      for (let checks = 0; checks < 1_000; checks += 1) {
        const receipt = await fs.readFile(path.join(directory, "acknowledged.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (receipt) {
          expect(JSON.parse(receipt)).toEqual({ pid: native.pid });
          return;
        }
      }
      throw new Error("Terminal completion was not acknowledged");
    }
  };
}

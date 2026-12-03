import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HardwareJobIdentity, JsonObject } from "@cloudx/shared";
import { BoundedProcessSet } from "./BoundedProcess.js";
import { SshManagedJob } from "./SshManagedJob.js";

describe("durable SSH job receipts on Linux", () => {
  let home: string;
  const identity: HardwareJobIdentity = { id: "original-request", binding: "reservation:7" };
  const input = (script = "printf 'result'; exit 255", extra: JsonObject = {}): JsonObject => ({ script, timeoutMs: 1500, maxOutputBytes: 4096, recovery: { interrupted: "manual" }, ...extra });
  const jobPath = (job: SshManagedJob) => path.join(home, ".local/state/cloudx/hardware-jobs", job.directoryName);

  beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-durable-job-")); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  async function exchange(job: SshManagedJob, action: "launch" | "inspect", timeoutMs = 3000) {
    const command = job.command(action);
    return new BoundedProcessSet().run({ executable: "/bin/bash", args: ["--noprofile", "--norc", "-c", command.remoteCommand], stdin: command.stdin, environment: { HOME: home }, timeoutMs, maxOutputBytes: command.maxOutputBytes, signal: new AbortController().signal });
  }

  async function evidence(job: SshManagedJob, action: "launch" | "inspect") {
    const result = await exchange(job, action);
    expect(result).toMatchObject({ state: "exited", exitCode: 0, interrupted: false, stderr: "" });
    return job.evidence(result.stdout, result.truncated);
  }

  async function changeJson(file: string, change: (value: Record<string, unknown>) => void) {
    const value = JSON.parse(await fs.readFile(file, "utf8"));
    change(value);
    await fs.writeFile(file, JSON.stringify(value));
  }

  it("binds a completed result to the original request, owner generation and script digest", async () => {
    const job = new SshManagedJob(identity, input());
    const result = await evidence(job, "launch");
    expect(result).toMatchObject({ state: "completed", machineId: expect.stringMatching(/^[a-f0-9]{32}$/), bootId: expect.stringMatching(/^[a-f0-9-]{36}$/), result: { exitCode: 255, stdout: "result", stderr: "", truncated: false, timedOut: false } });
    expect(result.job).toEqual({ ...identity, scriptDigest: job.scriptDigest, jobDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(result.outputDigests).toEqual({ stdout: createHash("sha256").update("result").digest("hex"), stderr: createHash("sha256").update("").digest("hex") });
    const { result: _output, ...proof } = result;
    expect(JSON.stringify(proof)).not.toContain("printf");
    expect(JSON.stringify(proof)).not.toContain('"stdout":"result"');
    expect(new SshManagedJob({ ...identity, binding: "reservation:8" }, input()).directoryName).not.toBe(job.directoryName);
    expect(await evidence(job, "inspect")).toEqual(result);
    const mismatched = new SshManagedJob(identity, input("touch should-not-execute"));
    expect(await evidence(mismatched, "launch")).toMatchObject({ state: "unknown", reason: expect.stringContaining("identity does not match") });
    await expect(fs.stat(path.join(jobPath(job), "should-not-execute"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("inspects identity without creating durable state and refuses a changed environment before dispatch", async () => {
    const command = SshManagedJob.environmentCommand();
    const result = await new BoundedProcessSet().run({ executable: "/bin/bash", args: ["--noprofile", "--norc", "-c", command.remoteCommand], stdin: command.stdin, environment: { HOME: home }, timeoutMs: 3000, maxOutputBytes: command.maxOutputBytes, signal: new AbortController().signal });
    const environment = SshManagedJob.environmentEvidence(result.stdout, result.truncated);
    expect(environment).toEqual({ machineId: expect.stringMatching(/^[a-f0-9]{32}$/), bootId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    expect(await fs.readdir(home)).toEqual([]);
    for (const changed of [{ expectedBootId: "00000000-0000-4000-8000-000000000000" }, { expectedMachineId: "0".repeat(32) }]) {
      const job = new SshManagedJob({ ...identity, expectedMachineId: environment.machineId, expectedBootId: environment.bootId, ...changed }, input("touch MUST_NOT_RUN"));
      const rejected = await exchange(job, "launch");
      expect(() => job.evidence(rejected.stdout, rejected.truncated)).toThrow(/changed before dispatch/);
      expect(JSON.parse(rejected.stdout)).toMatchObject({ error: "SSH_JOB_ENVIRONMENT_CHANGED", ...environment });
      expect(await fs.readdir(home)).toEqual([]);
    }
    const accepted = new SshManagedJob({ ...identity, expectedMachineId: environment.machineId, expectedBootId: environment.bootId }, input());
    const contractDigest = (job: SshManagedJob) => JSON.parse(job.command("launch").stdin).jobDigest;
    expect(contractDigest(accepted)).not.toBe(contractDigest(new SshManagedJob(identity, input())));
    expect(contractDigest(accepted)).not.toBe(contractDigest(new SshManagedJob({ ...identity, expectedMachineId: "0".repeat(32), expectedBootId: environment.bootId }, input())));
    expect(contractDigest(accepted)).not.toBe(contractDigest(new SshManagedJob({ ...identity, expectedMachineId: environment.machineId, expectedBootId: "00000000-0000-4000-8000-000000000000" }, input())));
    expect(await evidence(accepted, "launch")).toMatchObject({ state: "completed", ...environment });
    for (const malformed of ["null", "[]", "{}", "invalid"]) expect(() => SshManagedJob.environmentEvidence(malformed, false)).toThrow();
    expect(() => SshManagedJob.environmentEvidence(result.stdout, true)).toThrow();
    expect(() => new SshManagedJob({ ...identity, expectedBootId: "invalid" }, input())).toThrow(/valid expected/);
  });

  it("retains a bounded prefix while draining both output streams and verifies raw byte digests", async () => {
    const job = new SshManagedJob(identity, input("head -c 20000 /dev/zero; printf '\\377' >&2; head -c 20000 /dev/zero >&2", { maxOutputBytes: 257 }));
    const result = await evidence(job, "launch");
    expect(result).toMatchObject({ state: "completed", result: { exitCode: 0, truncated: true } });
    const stdout = await fs.readFile(path.join(jobPath(job), "stdout"));
    const stderr = await fs.readFile(path.join(jobPath(job), "stderr"));
    expect(stdout.length + stderr.length).toBe(257);
    await fs.appendFile(path.join(jobPath(job), "stdout"), "tamper");
    expect(await evidence(job, "inspect")).toMatchObject({ state: "unknown", reason: expect.stringContaining("digest is invalid") });
  });

  it("reattaches after a lost client and never starts another copy of a running job", async () => {
    const counter = path.join(home, "executions");
    const job = new SshManagedJob(identity, input(`printf x >> '${counter}'; printf started; sleep 0.6; printf finished`));
    const disconnected = await exchange(job, "launch", 150);
    expect(disconnected.interrupted).toBe(true);
    expect(await evidence(job, "inspect")).toMatchObject({ state: "running", result: { stdout: "started" } });
    expect(await evidence(job, "launch")).toMatchObject({ state: "running" });
    await new Promise(resolve => setTimeout(resolve, 650));
    expect(await evidence(job, "inspect")).toMatchObject({ state: "completed", result: { stdout: "startedfinished", exitCode: 0 } });
    expect(await fs.readFile(counter, "utf8")).toBe("x");
  });

  it("serializes concurrent launches by the durable identity", async () => {
    const counter = path.join(home, "executions");
    const job = new SshManagedJob(identity, input(`printf x >> '${counter}'; sleep 0.2`));
    const results = await Promise.all([evidence(job, "launch"), evidence(job, "launch")]);
    expect(results.some(result => result.state === "completed")).toBe(true);
    expect(await evidence(job, "inspect")).toMatchObject({ state: "completed" });
    expect(await fs.readFile(counter, "utf8")).toBe("x");
  });

  it("records an enforced remote deadline even when the client no longer waits", async () => {
    const job = new SshManagedJob(identity, input("printf started; sleep 10", { timeoutMs: 250 }));
    await exchange(job, "launch", 100);
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(await evidence(job, "inspect")).toMatchObject({ state: "completed", result: { exitCode: 124, timedOut: true, stdout: "started" } });
  });

  it("requires runner start time and token, and never accepts a bare live PID", async () => {
    const job = new SshManagedJob(identity, input("sleep 0.35"));
    await exchange(job, "launch", 100);
    await changeJson(path.join(jobPath(job), "running.json"), value => { value.startTime = "0"; value.pid = process.pid; });
    expect(await evidence(job, "inspect")).toMatchObject({ state: "unknown", reason: expect.stringContaining("runner identity is no longer live") });
    await new Promise(resolve => setTimeout(resolve, 400));
  });

  it("does not treat output presence or a missing launch receipt as completion", async () => {
    const job = new SshManagedJob(identity, input());
    expect(await evidence(job, "inspect")).toMatchObject({ state: "unknown", reason: expect.stringContaining("No durable launch receipt") });
    await evidence(job, "launch");
    await fs.unlink(path.join(jobPath(job), "completed.json"));
    expect(await evidence(job, "inspect")).toMatchObject({ state: "unknown" });
    const existing = await fs.readFile(path.join(jobPath(job), "stdout"), "utf8");
    expect(existing).toBe("result");
  });

  it("uses changed boot evidence only for interruption, and preserves verified results across boots", async () => {
    const job = new SshManagedJob(identity, input());
    const original = await evidence(job, "launch");
    const oldBoot = "00000000-0000-4000-8000-000000000000";
    await changeJson(path.join(jobPath(job), "manifest.json"), value => { value.bootId = oldBoot; });
    await changeJson(path.join(jobPath(job), "completed.json"), value => { value.bootId = oldBoot; });
    expect(await evidence(job, "inspect")).toMatchObject({ state: "completed", bootId: original.bootId, jobBootId: oldBoot });
    await fs.unlink(path.join(jobPath(job), "completed.json"));
    expect(await evidence(job, "inspect")).toMatchObject({ state: "interrupted", bootId: original.bootId, jobBootId: oldBoot, reason: expect.stringContaining("Earlier writes and external effects remain possible") });
    expect(await evidence(job, "launch")).toMatchObject({ state: "interrupted" });
  });

  it("rejects results from a changed machine even when the completion receipt remains", async () => {
    const job = new SshManagedJob(identity, input());
    await evidence(job, "launch");
    await changeJson(path.join(jobPath(job), "manifest.json"), value => { value.machineId = "0".repeat(32); });
    expect(await evidence(job, "inspect")).toMatchObject({ state: "unknown", reason: expect.stringContaining("machine identity changed") });
  });

  it("fails closed when storage is full or the durable state path is a symlink", async () => {
    const job = new SshManagedJob(identity, input());
    const root = path.dirname(jobPath(job));
    await evidence(job, "inspect");
    await Promise.all(Array.from({ length: 128 }, (_, index) => fs.mkdir(path.join(root, `retained-${index}`))));
    const full = await exchange(job, "launch");
    expect(() => job.evidence(full.stdout, full.truncated)).toThrow(/128 jobs/);
    await fs.symlink(home, jobPath(job));
    const linked = await exchange(job, "launch");
    expect(() => job.evidence(linked.stdout, linked.truncated)).toThrow(/private writable state/);
  });

  it("rejects malformed, truncated, mismatched or fabricated completion evidence", async () => {
    const job = new SshManagedJob(identity, input());
    const result = await exchange(job, "launch");
    for (const value of ["invalid", "null", "[]", JSON.stringify({ ...JSON.parse(result.stdout), id: "another-operation" })]) expect(() => job.evidence(value, false)).toThrow();
    expect(() => job.evidence(result.stdout, true)).toThrow(/exceeded its bound/);
    const receipt = JSON.parse(result.stdout);
    receipt.result.exitCode = null;
    expect(() => job.evidence(JSON.stringify(receipt), false)).toThrow(/completion receipt/);
    receipt.result.exitCode = 0;
    receipt.result.stdout = "invalid-base64!";
    expect(() => job.evidence(JSON.stringify(receipt), false)).toThrow(/encoding is invalid/);
    expect(() => new SshManagedJob({ id: "", binding: "" }, input())).toThrow();
    expect(() => new SshManagedJob(identity, input("", { maxOutputBytes: 0 }))).toThrow();
  });
});

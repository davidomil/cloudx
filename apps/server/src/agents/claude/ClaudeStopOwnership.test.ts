import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

const HELPER = fileURLToPath(new URL("../../../helpers/claude-hook-receipt.mjs", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./fixtures/stop-ownership-preload.mjs", import.meta.url));
const SESSION = "a5570c58-978a-4694-84f9-c67756be3acd";
const EXECUTION = "0b8a3c1e-1111-4222-8333-944455556666";
const SUMMARY = { type: "system", subtype: "stop_hook_summary", hookCount: 1, hookAdditionalContext: [] };

interface Result { code: number | null; stderr: string }
interface HelperProcess { child: ChildProcessWithoutNullStreams; completion: Promise<Result> }
const fixtures: StopFixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(fixture => fixture.dispose()));
});

class StopFixture {
  readonly transcript: string;
  readonly receiptPath: string;
  readonly turnPath: string;
  readonly pendingPath: string;
  readonly processes: HelperProcess[] = [];
  private constructor(readonly root: string) {
    this.transcript = path.join(root, "transcript.jsonl");
    this.receiptPath = path.join(root, "attempt.json");
    this.turnPath = path.join(root, ".cloudx-turn.json");
    this.pendingPath = path.join(root, ".cloudx-turn-stop.json");
  }
  static async create() {
    const fixture = new StopFixture(await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-stop-ownership-")));
    fixtures.push(fixture);
    await fixture.write(fixture.transcript, "");
    await fixture.bindForge();
    return fixture;
  }
  async write(file: string, value: unknown) {
    await fs.writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  }
  async json(file: string) { return JSON.parse(await fs.readFile(file, "utf8")); }
  async turn() { return this.json(this.turnPath); }
  async forge(file = this.receiptPath) { return this.json(file); }
  async append(...records: unknown[]) {
    await fs.appendFile(this.transcript, records.map(record => `${JSON.stringify(record)}\n`).join(""));
  }
  async bindForge(attemptId = "attempt-1", receiptPath = this.receiptPath) {
    await this.write(path.join(this.root, ".cloudx-forge-turn.json"), {
      workerId: "worker-1", attemptId, receiptPath, expectedThreadId: SESSION
    });
  }
  start(args: string[], payload?: unknown, env: NodeJS.ProcessEnv = {}): HelperProcess {
    const child = spawn(process.execPath, ["--import", PRELOAD, HELPER, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CLOUDX_STOP_TEST_MANUAL: "1", CLOUDX_STOP_TEST_TRANSCRIPT: this.transcript, CLOUDX_STOP_TEST_TURN: this.turnPath, ...env }
    });
    let stderr = "";
    child.stdout.resume();
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const completion = new Promise<Result>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => resolve({ code, stderr }));
    });
    child.stdin.end(payload === undefined ? undefined : JSON.stringify(payload));
    const helper = { child, completion };
    this.processes.push(helper);
    return helper;
  }
  hookProcess(event: string, promptId = "p1", extra = {}, env: NodeJS.ProcessEnv = {}) {
    return this.start([this.root, "tab-1", EXECUTION, event], {
      session_id: SESSION, cwd: this.root, transcript_path: this.transcript, prompt_id: promptId, ...extra
    }, env);
  }
  async hook(event: string, promptId = "p1", extra = {}) {
    expect(await this.hookProcess(event, promptId, extra).completion).toMatchObject({ code: 0, stderr: "" });
  }
  async prompt(promptId = "p1") {
    await this.hook("UserPromptSubmit", promptId);
    await this.append({ type: "user", sessionId: SESSION, promptId, message: { role: "user", content: `Prompt ${promptId}` } });
  }
  async stop(promptId = "p1", text = `Answer ${promptId}`) {
    await this.hook("Stop", promptId, { last_assistant_message: text });
    return String((await this.json(this.pendingPath)).stopId);
  }
  ownPending(stopId: string) { return path.join(this.root, `.cloudx-turn-stop.${stopId}.json`); }
  settle(stopId: string, phase?: string) {
    const barrier = path.join(this.root, `${stopId}-${phase}`);
    const helper = this.start(["--settle", this.root, stopId], undefined,
      phase ? { CLOUDX_STOP_TEST_PHASE: phase, CLOUDX_STOP_TEST_BARRIER: barrier } : {});
    return { ...helper, barrier };
  }
  async paused(barrier: string) {
    await vi.waitFor(() => fs.access(`${barrier}.ready`), { timeout: 3_000 });
  }
  async release(barrier: string) { await this.write(`${barrier}.release`, "continue"); }
  async complete(stopId: string) {
    expect(await this.settle(stopId).completion).toMatchObject({ code: 0, stderr: "" });
  }
  async dispose() {
    for (const { child } of this.processes) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled(this.processes.map(process => process.completion));
    await fs.rm(this.root, { recursive: true, force: true });
  }
}

describe("Claude Stop completion ownership", () => {
  it("an older settler preserves a newer Stop and still completes its own Forge first turn", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const oldStop = await f.stop("p1", "First answer");
    await f.append(SUMMARY);
    const old = f.settle(oldStop, "scan");
    await f.paused(old.barrier);

    await f.prompt("p2");
    const newStop = await f.stop("p2", "Second answer");
    await f.append(SUMMARY);
    await f.release(old.barrier);
    expect(await old.completion).toMatchObject({ code: 0, stderr: "" });

    expect(await f.json(f.pendingPath)).toMatchObject({ stopId: newStop });
    expect(await f.turn()).toMatchObject({ turnId: "p2", status: "running" });
    expect(await f.forge()).toMatchObject({ turnId: "p1", status: "completed" });
    expect(await f.json(`${f.receiptPath}.final.json`)).toMatchObject({ text: "First answer" });
    await f.complete(newStop);
    expect(await f.turn()).toMatchObject({ turnId: "p2", status: "completed" });
  });

  it("keeps a queued submission running when its hook repeats the preceding native prompt ID", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const oldStop = await f.stop("p1", "Original answer");
    await f.append(SUMMARY);
    const old = f.settle(oldStop, "scan");
    await f.paused(old.barrier);

    // Enter submits the queued draft before Claude assigns its native p2 ID.
    await f.hook("UserPromptSubmit", "p1");
    await f.append({ type: "user", sessionId: SESSION, promptId: "p2", message: { role: "user", content: "Queued draft" } });
    const queuedStop = await f.stop("p2", "Draft answer");
    await f.append(SUMMARY);
    await f.release(old.barrier);
    expect(await old.completion).toMatchObject({ code: 0, stderr: "" });

    expect(await f.turn()).toMatchObject({ turnId: "p1", status: "running" });
    expect(await f.json(f.pendingPath)).toMatchObject({ stopId: queuedStop });
    expect(await f.forge()).toMatchObject({ turnId: "p1", status: "completed" });
    await f.complete(queuedStop);
    expect(await f.turn()).toMatchObject({ turnId: "p2", status: "completed" });
  });

  it("keeps a draft queued before the active Stop running until its own native prompt completes", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const active = await f.turn();
    await f.hook("UserPromptSubmit", "p1");
    const queued = await f.turn();
    expect(queued.promptGeneration).not.toBe(active.promptGeneration);

    const activeStop = await f.stop("p1", "Active answer");
    await f.append(SUMMARY);
    await f.complete(activeStop);
    expect(await f.turn()).toMatchObject({ turnId: "p1", status: "running", promptGeneration: queued.promptGeneration });
    expect(await f.forge()).toMatchObject({ turnId: "p1", status: "completed" });

    await f.append({ type: "user", sessionId: SESSION, promptId: "p2", message: { role: "user", content: "Queued draft" } });
    const draftStop = await f.stop("p2", "Draft answer");
    await f.append(SUMMARY);
    await f.complete(draftStop);
    expect(await f.turn()).toMatchObject({ turnId: "p2", status: "completed", promptGeneration: queued.promptGeneration });
  });

  it("retains the active Stop sequence when a queued draft precedes a blocking hook", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    await f.hook("UserPromptSubmit", "p1");
    const queued = await f.turn();
    const blocked = await f.stop("p1", "Interim answer");
    await f.append(
      { type: "user", message: { role: "user", content: "Stop hook feedback: continue once" } }, SUMMARY,
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Continued answer" }] } }
    );
    await f.complete(blocked);
    const activeStop = await f.stop("p1", "Final active answer");
    await f.append(SUMMARY);
    await f.complete(activeStop);
    expect(await f.turn()).toMatchObject({ status: "running", promptGeneration: queued.promptGeneration });
    expect(await f.json(`${f.receiptPath}.final.json`)).toMatchObject({ text: "Final active answer" });

    await f.append({ type: "user", sessionId: SESSION, promptId: "p2", message: { role: "user", content: "Queued draft" } });
    const draftStop = await f.stop("p2");
    await f.append(SUMMARY);
    await f.complete(draftStop);
    expect(await f.turn()).toMatchObject({ turnId: "p2", status: "completed", promptGeneration: queued.promptGeneration });
  });

  it("keeps a draft queued during feedback running when its user row is published after Enter", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const firstStop = await f.stop();
    await f.append(SUMMARY);
    await f.complete(firstStop);

    await f.hook("UserPromptSubmit", "feedback");
    const active = await f.turn();
    await f.hook("UserPromptSubmit", "feedback");
    const queued = await f.turn();
    expect(queued.promptGeneration).not.toBe(active.promptGeneration);
    await f.append({ type: "user", sessionId: SESSION, promptId: "feedback", message: { role: "user", content: "Board feedback" } });

    const feedbackStop = await f.stop("feedback");
    await f.append(SUMMARY);
    await f.complete(feedbackStop);
    expect(await f.turn()).toMatchObject({ turnId: "feedback", status: "running", promptGeneration: queued.promptGeneration });
    expect(await f.forge()).toMatchObject({ turnId: "p1", status: "completed" });

    await f.append({ type: "user", sessionId: SESSION, promptId: "draft", message: { role: "user", content: "Queued draft" } });
    const draftStop = await f.stop("draft");
    await f.append(SUMMARY);
    await f.complete(draftStop);
    expect(await f.turn()).toMatchObject({ turnId: "draft", status: "completed", promptGeneration: queued.promptGeneration });
  });

  it("keeps feedback without a submission hook distinct from a draft queued during its response", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const firstStop = await f.stop();
    await f.append(SUMMARY);
    await f.complete(firstStop);
    await f.append({ type: "user", sessionId: SESSION, promptId: "feedback", message: { role: "user", content: "Board feedback" } });

    await f.hook("UserPromptSubmit", "feedback");
    const queued = await f.turn();
    const feedbackStop = await f.stop("feedback");
    await f.append(SUMMARY);
    await f.complete(feedbackStop);
    expect(await f.turn()).toMatchObject({ turnId: "feedback", status: "running", promptGeneration: queued.promptGeneration });

    await f.append({ type: "user", sessionId: SESSION, promptId: "draft", message: { role: "user", content: "Queued draft" } });
    const draftStop = await f.stop("draft");
    await f.append(SUMMARY);
    await f.complete(draftStop);
    expect(await f.turn()).toMatchObject({ turnId: "draft", status: "completed", promptGeneration: queued.promptGeneration });
  });

  it("publishes once when two helper processes settle the same Stop", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const stop = await f.stop("p1", "Single final answer");
    await f.append(SUMMARY);
    const first = f.settle(stop, "publish");
    await f.paused(first.barrier);
    const requested = path.join(f.root, "duplicate-settler-lock-requested");
    const second = f.start(["--settle", f.root, stop], undefined, { CLOUDX_STOP_TEST_LOCK_REQUEST: requested });
    await vi.waitFor(() => fs.access(requested), { timeout: 3_000 });
    expect(second.child.exitCode).toBeNull();

    await f.release(first.barrier);
    expect(await first.completion).toMatchObject({ code: 0, stderr: "" });
    expect(await second.completion).toMatchObject({ code: 0, stderr: "" });
    expect(await f.turn()).toMatchObject({ turnId: "p1", status: "completed" });
    expect(await f.forge()).toMatchObject({ attemptId: "attempt-1", status: "completed" });
    expect(await f.json(`${f.receiptPath}.final.json`)).toMatchObject({ text: "Single final answer" });
    await expect(fs.access(f.ownPending(stop))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(f.pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes completion publication with a newer prompt submission", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const stop = await f.stop();
    await f.append(SUMMARY);
    const old = f.settle(stop, "publish");
    await f.paused(old.barrier);
    const requested = path.join(f.root, "new-prompt-lock-requested");
    const newer = f.hookProcess("UserPromptSubmit", "p2", {}, { CLOUDX_STOP_TEST_LOCK_REQUEST: requested });
    await vi.waitFor(() => fs.access(requested), { timeout: 3_000 });
    expect(newer.child.exitCode).toBeNull();
    expect(await f.turn()).toMatchObject({ turnId: "p1", status: "running" });

    await f.release(old.barrier);
    expect(await old.completion).toMatchObject({ code: 0, stderr: "" });
    expect(await newer.completion).toMatchObject({ code: 0, stderr: "" });
    expect(await f.turn()).toMatchObject({ turnId: "p2", status: "running" });
  });

  it.each(["publish", "cleanup"])("resumes the same durable Stop after its owner is killed at %s", async phase => {
    const f = await StopFixture.create();
    await f.prompt();
    const stop = await f.stop("p1", "Durable answer");
    await f.append(SUMMARY);
    const interrupted = f.settle(stop, phase);
    await f.paused(interrupted.barrier);
    interrupted.child.kill("SIGKILL");
    await interrupted.completion;
    await expect(fs.access(f.ownPending(stop))).resolves.toBeUndefined();

    await f.complete(stop);
    expect(await f.turn()).toMatchObject({ status: "completed" });
    expect(await f.forge()).toMatchObject({ attemptId: "attempt-1", status: "completed" });
    expect(await f.json(`${f.receiptPath}.final.json`)).toMatchObject({ text: "Durable answer" });
    await expect(fs.access(f.ownPending(stop))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains completion ownership when receipt publication fails", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const stop = await f.stop();
    await f.append(SUMMARY);
    const failed = await f.settle(stop, "fail-publish").completion;
    expect(failed.stderr).toContain("CloudX receipt delivery failed");
    await expect(fs.access(f.ownPending(stop))).resolves.toBeUndefined();
    expect(await f.turn()).toMatchObject({ status: "running" });
    expect(await f.forge()).toMatchObject({ status: "running" });

    await f.complete(stop);
    expect(await f.turn()).toMatchObject({ status: "completed" });
    expect(await f.forge()).toMatchObject({ status: "completed" });
  });

  it("lets a newer Stop of the same prompt own its final response", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const oldStop = await f.stop("p1", "Interim answer");
    await f.append(SUMMARY);
    const newStop = await f.stop("p1", "Final answer");
    await f.append(SUMMARY);

    await f.complete(oldStop);
    expect(await f.turn()).toMatchObject({ status: "running" });
    expect(await f.forge()).toMatchObject({ status: "running" });
    expect(await f.json(f.pendingPath)).toMatchObject({ stopId: newStop });
    await f.complete(newStop);
    expect(await f.turn()).toMatchObject({ status: "completed" });
    expect(await f.json(`${f.receiptPath}.final.json`)).toMatchObject({ text: "Final answer" });
  });

  it.each([false, true])("keeps a replacement Forge attempt distinct even with matching native IDs and reused receipt path: %s", async reusePath => {
    const f = await StopFixture.create();
    await f.prompt();
    const newerPath = reusePath ? f.receiptPath : path.join(f.root, "replacement-attempt.json");
    await f.bindForge("attempt-2", newerPath);
    await f.write(newerPath, { workerId: "worker-1", attemptId: "attempt-2", threadId: SESSION, turnId: "p1", status: "running" });
    // The old prompt can deliver its Stop after the launch binding changes.
    const stop = await f.stop("p1", "First attempt answer");
    await f.append(SUMMARY);

    await f.complete(stop);
    expect(await f.forge(newerPath)).toMatchObject({ attemptId: "attempt-2", status: "running" });
    if (reusePath) await expect(fs.access(`${newerPath}.final.json`)).rejects.toMatchObject({ code: "ENOENT" });
    else {
      expect(await f.forge()).toMatchObject({ attemptId: "attempt-1", status: "completed" });
      expect(await f.json(`${f.receiptPath}.final.json`)).toMatchObject({ text: "First attempt answer" });
    }
  });

  it("does not overwrite an API failure with delayed Stop success", async () => {
    const f = await StopFixture.create();
    await f.prompt();
    const stop = await f.stop();
    await f.append(SUMMARY);
    await f.hook("StopFailure", "p1", { error: "rate_limit" });
    await f.complete(stop);

    expect(await f.turn()).toMatchObject({ status: "failed" });
    expect(await f.forge()).toMatchObject({ status: "failed", error: "rate_limit" });
    await expect(fs.access(`${f.receiptPath}.final.json`)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

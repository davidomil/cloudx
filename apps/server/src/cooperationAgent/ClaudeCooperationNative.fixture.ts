import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { expect } from "vitest";
import type { AgentFeedbackDelivery } from "./NativeAgentFeedbackPort.js";

const RECEIPT_BYTES = 64 * 1024;
const TRANSCRIPT_BYTES = 256 * 1024;
const receiptNames = [".cloudx-conversation.json", ".cloudx-turn.json", ".cloudx-turn-stop.json", ".cloudx-turn-stops.json"] as const;

interface ReadError { code?: string; message: string }
interface FileEvidence {
  path?: string;
  state: "readable" | "pending" | "failed" | "unavailable";
  size?: number;
  offset?: number;
  readError?: ReadError;
  text?: string;
}
interface JsonEvidence extends Omit<FileEvidence, "text"> { value?: Record<string, any> }
interface OriginalTurn {
  identity: { tabId: string; executionId: string; sessionId: string; transcriptPath: string };
  turnId: string;
}

function errorEvidence(error: unknown): ReadError {
  return { code: (error as NodeJS.ErrnoException)?.code, message: String(error instanceof Error ? error.message : error).slice(0, 2000) };
}

async function readBounded(file: string | undefined, limit: number, segment: "whole" | "head" | "tail" = "whole"): Promise<FileEvidence> {
  if (!file) return { state: "unavailable" };
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("Expected a regular file.");
      if (segment === "whole" && stat.size > limit) throw new Error(`Receipt exceeds ${limit} bytes.`);
      const offset = segment === "tail" ? Math.max(0, stat.size - limit) : 0;
      const buffer = Buffer.alloc(Math.min(stat.size, limit));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      return { path: file, state: "readable", size: stat.size, offset, text: buffer.subarray(0, bytesRead).toString("utf8") };
    } finally { await handle.close(); }
  } catch (error) {
    return { path: file, state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "pending" : "failed", readError: errorEvidence(error) };
  }
}

async function readJson(file: string | undefined): Promise<JsonEvidence> {
  const { text, ...evidence } = await readBounded(file, RECEIPT_BYTES);
  if (text === undefined) return evidence;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
    return { ...evidence, value };
  } catch (error) { return { ...evidence, state: "failed", readError: errorEvidence(error) }; }
}

async function directoryEvidence(directory: string | undefined) {
  if (!directory) return { state: "unavailable" };
  try {
    const stat = await fs.lstat(directory);
    return { path: directory, state: "present", isDirectory: stat.isDirectory(), isSymbolicLink: stat.isSymbolicLink() };
  } catch (error) {
    return { path: directory, state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "pending" : "failed", readError: errorEvidence(error) };
  }
}

export class ClaudeCooperationNativeProbe {
  original?: OriginalTurn;
  startupEvidence?: Awaited<ReturnType<ClaudeCooperationNativeProbe["snapshot"]>>;
  admission: { state: "notSubmitted" | "submitting" | "returned"; delivery?: AgentFeedbackDelivery } = { state: "notSubmitted" };

  constructor(private readonly paths: { launchDir: string; nativePath?: string }) {}

  async bindOriginal() {
    const identityReceipt = await readJson(path.join(this.paths.launchDir, ".cloudx-conversation.json"));
    const turnReceipt = await readJson(path.join(this.paths.launchDir, ".cloudx-turn.json"));
    expect(identityReceipt.state, JSON.stringify(identityReceipt)).toBe("readable");
    expect(turnReceipt.state, JSON.stringify(turnReceipt)).toBe("readable");
    const identity = identityReceipt.value as OriginalTurn["identity"];
    const turn = turnReceipt.value!;
    expect(identity).toMatchObject({ tabId: expect.any(String), executionId: expect.any(String), sessionId: expect.any(String), transcriptPath: expect.any(String) });
    expect(path.isAbsolute(identity.transcriptPath)).toBe(true);
    expect(turn.sessionId).toBe(identity.sessionId);
    expect(turn.turnId).toBeTypeOf("string");
    expect(turn.turnId).not.toBe("");
    this.original = { identity, turnId: turn.turnId };
    return identity;
  }

  async snapshot() {
    const receipts = Object.fromEntries(await Promise.all(receiptNames.map(async name => [name, await readJson(path.join(this.paths.launchDir, name))])));
    const nativeState = await readJson(this.paths.nativePath);
    const recordedPath = this.original?.identity.transcriptPath ?? receipts[".cloudx-conversation.json"].value?.transcriptPath;
    const transcriptPath = typeof recordedPath === "string" && path.isAbsolute(recordedPath) ? recordedPath : undefined;
    const { text, ...transcript } = await readBounded(transcriptPath, TRANSCRIPT_BYTES, "tail");
    // Native request blobs can push the initial prompt outside the diagnostic tail.
    const head = await readBounded(transcriptPath, RECEIPT_BYTES, "head");
    const initialPrompt = head.text?.split("\n").slice(0, -1).flatMap(line => {
      try {
        const record = JSON.parse(line);
        return record.type === "user" && record.isSidechain !== true
          ? [{ sessionId: record.sessionId, promptId: record.promptId }] : [];
      } catch { return []; }
    }).find(record => record.promptId === this.original?.turnId);
    const lines = text?.split("\n") ?? [];
    // Discard partial boundary lines, but retain their presence as evidence.
    if (transcript.offset) lines.shift();
    const partialLastLine = Boolean(lines.pop());
    const records = lines.filter(Boolean).slice(-40).map(line => {
      try {
        const record = JSON.parse(line);
        return { type: record.type, subtype: record.subtype, sessionId: record.sessionId, promptId: record.promptId,
          uuid: record.uuid, timestamp: record.timestamp, operation: record.operation, role: record.message?.role,
          text: JSON.stringify(record.message?.content ?? record.content ?? "").slice(0, 1000),
          hookSummary: record.subtype === "stop_hook_summary" ? line.slice(0, 4000) : undefined };
      } catch { return { invalidLine: true }; }
    });
    return { receipts, nativeState, transcript: { ...transcript, initialPrompt, partialLastLine, records },
      projectDirectory: await directoryEvidence(transcriptPath ? path.dirname(transcriptPath) : undefined) };
  }

  async startup() {
    const evidence = this.startupEvidence = await this.snapshot();
    const original = this.original;
    if (!original) return false;
    const { identity, turnId } = original;
    const current = evidence.receipts[".cloudx-conversation.json"].value;
    const turn = evidence.receipts[".cloudx-turn.json"].value;
    const native = evidence.nativeState.value;
    return current?.tabId === identity.tabId && current.executionId === identity.executionId &&
      current.sessionId === identity.sessionId && current.transcriptPath === identity.transcriptPath &&
      turn?.sessionId === identity.sessionId && turn.turnId === turnId && turn.status === "completed" &&
      native?.providerId === "claude" && native.tabId === identity.tabId && native.executionId === identity.executionId &&
      native.status === "ready" && native.currentTurn?.providerTurnId === turnId && native.currentTurn.status === "completed" &&
      evidence.transcript.state === "readable" && evidence.transcript.initialPrompt?.promptId === turnId &&
      evidence.transcript.initialPrompt.sessionId === identity.sessionId;
  }

  async waitForStartup(timeout = 10000) {
    await expect.poll(() => this.startup(), { timeout, message: "Original Claude turn settled and transcript readable before feedback" }).toBe(true);
  }

  expectDelivery(delivery: AgentFeedbackDelivery, inbound: "default" | "hold" | "refuse") {
    this.admission = { state: "returned", delivery };
    expect(delivery.state, JSON.stringify({ delivery })).toBe(inbound === "default" ? "nativeAccepted" : "unknown");
  }

  async fail(error: unknown, input: { directory?: string; inbound: string; terminal: string }) : Promise<never> {
    if (input.directory) {
      try {
        const evidence = { capturedAt: new Date().toISOString(), inbound: input.inbound,
          failure: errorEvidence(error), original: this.original, admission: this.admission,
          startup: this.startupEvidence, current: await this.snapshot(), terminal: input.terminal.slice(-12000) };
        await fs.mkdir(input.directory, { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(input.directory, `claude-${input.inbound}-${Date.now()}.json`), JSON.stringify(evidence, null, 2), { mode: 0o600 });
      } catch (diagnosticError) {
        console.error("Claude native diagnostic capture failed:", errorEvidence(diagnosticError));
      }
    }
    throw error;
  }
}

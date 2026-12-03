#!/usr/bin/env node
// Claude Code hook that records which conversation a CloudX tab runs and the
// state of its latest turn. Receipts use the same shapes as the Codex worker
// bridge so recovery and switching read one format.
//
// Usage: claude-hook-receipt.mjs <configDir> <tabId> <executionId> <event>
// The hook payload arrives as JSON on stdin. SessionStart remains observational.
// Owned execution-policy and Forge prompt failures exit 2, blocking native model
// work whose conversation policy or required receipt cannot be verified.
//
// Claude runs Stop hooks in parallel, and another hook can block the stop and
// continue the same prompt. So Stop only records a pending stop and starts
// `claude-hook-receipt.mjs --settle <configDir> <stopId>`, which completes the
// turn once the transcript shows that Stop's hooks ended it.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXECUTION_POLICY, guardConversationEvent } from "./claude-conversation-policy.mjs";

const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
// File names match AGENT_TURN_RECEIPT and CLAUDE_FORGE_TURN_BINDING in the
// server, and the receipt CodexConversationRecovery reads.
const CONVERSATION_RECEIPT = ".cloudx-conversation.json";
const TURN_RECEIPT = ".cloudx-turn.json";
const FORGE_TURN_BINDING = ".cloudx-forge-turn.json";
const PENDING_STOP = ".cloudx-turn-stop.json";
const TURN_LOCK = ".cloudx-turn.lock";
// The active native prompt's transcript offset, Stop count and queued submission.
const TURN_STOPS = ".cloudx-turn-stops.json";
const MAX_INPUT_BYTES = 1_048_576;
const MAX_FINAL_TEXT_BYTES = 1024 * 1024;
const SETTLE_POLL_MS = 200;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
// Longer than Claude Code's default 10-minute hook timeout. If no summary
// appears by then, the Stop that did fire completes the turn.
const SETTLE_TIMEOUT_MS = 15 * 60_000;
// Claude Code writes this user record when a Stop hook blocks and the turn continues.
const STOP_FEEDBACK_PREFIX = "Stop hook feedback";
// Attachments Claude Code writes when Stop hook output continues the turn.
const CONTINUING_ATTACHMENTS = new Set(["hook_additional_context", "hook_blocking_error"]);
// Claude Code ends the turn anyway once Stop hooks continue it more than
// this many consecutive times (CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, default 8; 0 or
// less disables the cap).
const DEFAULT_STOP_CONTINUATION_CAP = 8;

export function receiptsForEvent(event, payload, binding) {
  if (!payload || typeof payload !== "object" || !CONVERSATION_ID.test(String(payload.session_id ?? ""))) return [];
  const sessionId = payload.session_id;
  const updatedAt = new Date().toISOString();
  const receipts = [];
  if (event === "SessionStart" || event === "UserPromptSubmit") {
    if (typeof payload.cwd === "string" && path.isAbsolute(payload.cwd)) {
      receipts.push({
        name: CONVERSATION_RECEIPT,
        value: {
          version: 2, authority: "selected", tabId: binding.tabId, executionId: binding.executionId,
          sessionId, cwd: payload.cwd,
          ...(typeof binding.historical === "boolean" ? { historicalClaudeConversation: binding.historical } : {}),
          ...(typeof payload.transcript_path === "string" && path.isAbsolute(payload.transcript_path) ? { transcriptPath: payload.transcript_path } : {})
        }
      });
    }
  }
  const turnId = typeof payload.prompt_id === "string" && payload.prompt_id ? payload.prompt_id : undefined;
  if (event === "UserPromptSubmit") receipts.push({ name: TURN_RECEIPT, value: { version: 1, sessionId, ...(turnId ? { turnId } : {}), status: "running", updatedAt } });
  if (event === "Stop") receipts.push({ name: TURN_RECEIPT, value: { version: 1, sessionId, ...(turnId ? { turnId } : {}), status: "completed", updatedAt } });
  if (event === "StopFailure") receipts.push({ name: TURN_RECEIPT, value: { version: 1, sessionId, ...(turnId ? { turnId } : {}), status: "failed", updatedAt } });
  return receipts;
}

// A Forge attempt owns exactly one turn: the first prompt after launch. Later
// prompts typed into the same tab do not replace its receipt.
export function forgeReceiptsForEvent(event, payload, binding, current) {
  if (!binding || !payload || typeof payload !== "object" || !CONVERSATION_ID.test(String(payload.session_id ?? ""))) return [];
  const threadId = payload.session_id;
  if (binding.expectedThreadId && threadId !== binding.expectedThreadId) return [];
  const turnId = typeof payload.prompt_id === "string" && payload.prompt_id ? payload.prompt_id : "turn-1";
  const identity = { workerId: binding.workerId, attemptId: binding.attemptId, threadId, turnId };
  if (event === "UserPromptSubmit") {
    if (current) return [];
    return [{ path: binding.receiptPath, value: { ...identity, status: "running" } }];
  }
  if (!current || current.workerId !== binding.workerId || current.attemptId !== binding.attemptId ||
      current.status !== "running" || current.threadId !== threadId || current.turnId !== turnId) return [];
  if (event === "Stop") {
    const receipts = [{ path: binding.receiptPath, value: { ...current, status: "completed" } }];
    if (typeof payload.last_assistant_message === "string" && Buffer.byteLength(payload.last_assistant_message) <= MAX_FINAL_TEXT_BYTES)
      receipts.unshift({ path: `${binding.receiptPath}.final.json`, value: { ...current, status: "completed", text: payload.last_assistant_message } });
    return receipts;
  }
  if (event === "StopFailure") {
    const error = typeof payload.error === "string" ? payload.error : typeof payload.error?.message === "string" ? payload.error.message : "Claude Code stopped the turn after an API error.";
    return [{ path: binding.receiptPath, value: { ...current, status: "failed", error: error.slice(0, 10_000) } }];
  }
  return [];
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

function readForgeBinding(configDir) {
  const binding = readJson(path.join(configDir, FORGE_TURN_BINDING));
  if (!binding) return undefined;
  if (typeof binding.workerId !== "string" || typeof binding.attemptId !== "string" || typeof binding.receiptPath !== "string" || !path.isAbsolute(binding.receiptPath))
    throw new Error("Forge turn binding is invalid.");
  return binding;
}

function writeAtomicFile(target, value) {
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  const file = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(file, JSON.stringify(value));
    fsyncSync(file);
  } finally { closeSync(file); }
  renameSync(temporary, target);
  const directory = openSync(path.dirname(target), constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

// All receipt writers share this permanent inode. Numeric fd mode keeps the
// kernel lock on our inherited open file description after flock exits. A
// killed helper releases ownership without stale-lock deletion or recovery.
function withTurnLock(configDir, action) {
  const descriptor = openSync(path.join(configDir, TURN_LOCK), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error("Claude turn ownership requires a regular lock file.");
    const result = spawnSync("flock", ["--exclusive", "--timeout", "10", "3"], { stdio: ["ignore", "ignore", "pipe", descriptor], timeout: 11_000 });
    if (result.error || result.status !== 0) throw new Error("Claude turn receipt ownership could not be acquired.");
    return action();
  } finally { closeSync(descriptor); }
}

function stopRecordPath(configDir, stopId) {
  if (!CONVERSATION_ID.test(stopId ?? "")) throw new Error("An exact Stop identity is required.");
  return path.join(configDir, `.cloudx-turn-stop.${stopId}.json`);
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new Error("Hook payload exceeds the size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function applyEvent(configDir, binding, event, payload, { tab = true, forge = readForgeBinding(configDir), promptGeneration } = {}) {
  if (tab) for (const receipt of receiptsForEvent(event, payload, binding)) writeAtomicFile(path.join(configDir, receipt.name), {
    ...receipt.value, ...(receipt.name === TURN_RECEIPT && promptGeneration ? { promptGeneration } : {})
  });
  if (forge) for (const receipt of forgeReceiptsForEvent(event, payload, forge, readJson(forge.receiptPath))) writeAtomicFile(receipt.path, receipt.value);
}

// Follows a turn's transcript records for its stopIndex-th Stop (from 1).
// `outcome` becomes "continued" when that Stop's hooks blocked or added
// context and Claude did not hit its cap, or "settled" when they ended the
// turn; `followed` tells whether Claude wrote a response after it. Claude
// counts consecutive continuations and resets the count when a response
// calls a tool.
export class StopScanner {
  constructor(stopIndex, cap) {
    this.stopIndex = stopIndex;
    this.cap = cap;
    this.summaries = 0;
    this.consecutive = 0;
    this.continued = false;
    this.outcome = undefined;
    this.followed = false;
  }

  record(record) {
    if (this.outcome) {
      if (record?.type === "assistant") this.followed = true;
      return;
    }
    if (record?.type === "assistant" && Array.isArray(record.message?.content) && record.message.content.some(part => part?.type === "tool_use")) this.consecutive = 0;
    if (record?.type === "user" && messageText(record).startsWith(STOP_FEEDBACK_PREFIX)) this.continued = true;
    if (record?.type === "attachment" && CONTINUING_ATTACHMENTS.has(record.attachment?.type)) this.continued = true;
    if (record?.type === "system" && record.subtype === "stop_hook_summary") {
      this.summaries += 1;
      if (Array.isArray(record.hookAdditionalContext) && record.hookAdditionalContext.length) this.continued = true;
      this.consecutive = this.continued ? this.consecutive + 1 : 0;
      if (this.summaries === this.stopIndex)
        this.outcome = this.continued && !(this.cap > 0 && this.consecutive > this.cap) ? "continued" : "settled";
      this.continued = false;
    }
  }

  lines(text) {
    for (const line of text.split("\n")) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      this.record(record);
    }
    return this;
  }
}

// Reads a transcript forward from an offset in bounded chunks, keeping a
// partial last line and multi-byte characters for the next read.
export class TranscriptReader {
  constructor(file, offset) {
    this.file = file;
    this.offset = offset;
    this.pending = "";
    this.decoder = new StringDecoder("utf8");
  }

  // Calls onLine for each complete line added since the last read.
  read(onLine) {
    if (!this.file) return;
    let size;
    try { size = statSync(this.file).size; }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (size <= this.offset) return;
    const descriptor = openSync(this.file, "r");
    try {
      const buffer = Buffer.alloc(READ_CHUNK_BYTES);
      while (this.offset < size) {
        const bytes = readSync(descriptor, buffer, 0, Math.min(buffer.length, size - this.offset), this.offset);
        if (!bytes) break;
        this.offset += bytes;
        const lines = (this.pending + this.decoder.write(buffer.subarray(0, bytes))).split("\n");
        this.pending = lines.pop() ?? "";
        // A line that never ends is not a transcript record.
        if (this.pending.length > MAX_LINE_BYTES) this.pending = "";
        for (const line of lines) onLine(line);
      }
    } finally { closeSync(descriptor); }
  }
}

function messageText(record) {
  const content = record.message?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map(part => typeof part?.text === "string" ? part.text : "").join("") : "";
}


function transcriptSize(transcriptPath) {
  try { return transcriptPath ? statSync(transcriptPath).size : 0; }
  catch (error) { if (error.code === "ENOENT") return 0; throw error; }
}

function transcriptPathOf(payload) {
  return typeof payload?.transcript_path === "string" && path.isAbsolute(payload.transcript_path) ? payload.transcript_path : undefined;
}

function sameTurnExecution(turn, binding, payload) {
  return turn?.binding?.tabId === binding.tabId && turn.binding.executionId === binding.executionId && turn.sessionId === payload?.session_id;
}

function transcriptHasPrompt(payload) {
  let found = false;
  new TranscriptReader(transcriptPathOf(payload), 0).read(line => {
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (record.type === "user" && record.isSidechain !== true && record.promptId === payload.prompt_id &&
      (!record.sessionId || record.sessionId === payload.session_id)) found = true;
  });
  return found;
}

// A queued submission has its own receipt generation. It does not replace
// the native prompt that is still responding or counting its Stop hooks.
function recordPrompt(configDir, binding, payload) {
  if (!CONVERSATION_ID.test(String(payload?.session_id ?? ""))) return;
  const promptGeneration = randomUUID();
  const turnPath = path.join(configDir, TURN_STOPS);
  const known = readJson(turnPath);
  const sameExecution = sameTurnExecution(known, binding, payload);
  const submitted = {
    binding, forge: readForgeBinding(configDir) ?? null, promptGeneration,
    sessionId: payload.session_id, turnId: payload.prompt_id, offset: transcriptSize(transcriptPathOf(payload)), stops: 0
  };
  let active;
  if (sameExecution && known.turnId === payload.prompt_id) active = known;
  // Native inbox feedback can start without a submission hook. Its recorded
  // native prompt already owns the response when Enter submits a draft.
  else if (sameExecution && transcriptHasPrompt(payload)) active = {
    ...submitted, promptGeneration: randomUUID(), offset: undefined
  };
  writeAtomicFile(turnPath, active ? { ...active, queued: { promptGeneration } } : submitted);
  return promptGeneration;
}

// The turn stays running until the settle process sees this Stop's hooks
// finish. Each Stop is matched to its own summary by its position in the turn.
function recordStop(configDir, binding, payload) {
  const transcriptPath = transcriptPathOf(payload);
  const turnPath = path.join(configDir, TURN_STOPS);
  const known = readJson(turnPath);
  const sameExecution = sameTurnExecution(known, binding, payload);
  const turn = sameExecution && known.sessionId === payload?.session_id && known.turnId === payload?.prompt_id
    ? known
    // Without the turn's prompt, this Stop's summary is the first after now.
    : { binding, forge: sameExecution ? known.forge : null, promptGeneration: sameExecution ? known.queued?.promptGeneration ?? known.promptGeneration : randomUUID(),
      sessionId: payload?.session_id, turnId: payload?.prompt_id, offset: transcriptSize(transcriptPath), stops: 0 };
  // Hookless native prompts start summary tracking at their first Stop.
  if (turn.offset === undefined) turn.offset = transcriptSize(transcriptPath);
  const stopIndex = turn.stops + 1;
  writeAtomicFile(turnPath, { ...turn, stops: stopIndex });
  const cap = Number(process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP ?? DEFAULT_STOP_CONTINUATION_CAP);
  const stopId = randomUUID();
  const pending = {
    stopId, binding, forge: turn.forge, promptGeneration: turn.promptGeneration,
    transcriptPath, offset: turn.offset, stopIndex, cap: Number.isFinite(cap) ? cap : DEFAULT_STOP_CONTINUATION_CAP, payload
  };
  writeAtomicFile(stopRecordPath(configDir, stopId), pending);
  // This latest-Stop projection is diagnostic. Settlers own only their unique record.
  writeAtomicFile(path.join(configDir, PENDING_STOP), pending);
  spawn(process.execPath, [fileURLToPath(import.meta.url), "--settle", configDir, stopId], { detached: true, stdio: "ignore" }).unref();
}

function tabTurnCanComplete(current, pending) {
  if (!current) return true;
  if (current.status !== "running") return false;
  if (current.promptGeneration !== pending.promptGeneration) return false;
  if (current.sessionId !== pending.payload.session_id) return false;
  if (current.turnId === pending.payload.prompt_id) return true;
  // Enter during another turn can submit a queued prompt with that turn's
  // hook ID. The dequeued native prompt and its Stop get a new ID. Only the
  // original transcript can prove this receipt precedes the settled prompt.
  if (!current.turnId || !pending.payload.prompt_id) return false;
  let currentSeen = false;
  let latestPromptId;
  new TranscriptReader(pending.transcriptPath, 0).read(line => {
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (record.type !== "user" || record.isSidechain === true || typeof record.promptId !== "string" ||
      record.sessionId && record.sessionId !== pending.payload.session_id) return;
    if (record.promptId === current.turnId) currentSeen = true;
    latestPromptId = record.promptId;
  });
  return currentSeen && latestPromptId === pending.payload.prompt_id;
}

function stopWasReplaced(configDir, pending) {
  const latest = readJson(path.join(configDir, TURN_STOPS));
  return latest?.binding?.tabId === pending.binding.tabId && latest.binding.executionId === pending.binding.executionId &&
    latest.promptGeneration === pending.promptGeneration && latest.sessionId === pending.payload.session_id &&
    latest.turnId === pending.payload.prompt_id && latest.stops > pending.stopIndex;
}

// Completes the turn once its Stop settled. A continued Stop leaves the turn
// to the next Stop; if Claude writes no response after it before the
// timeout, Claude ended the turn after all, and this Stop completes it.
async function settle(configDir, stopId) {
  const pendingPath = stopRecordPath(configDir, stopId);
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let scanner;
  let reader;
  while (true) {
    const pending = readJson(pendingPath);
    if (pending?.stopId !== stopId) return;
    if (!scanner) {
      scanner = new StopScanner(pending.stopIndex, pending.cap);
      reader = new TranscriptReader(pending.transcriptPath, pending.offset);
    }
    reader.read(line => scanner.lines(line));
    const continued = scanner.outcome === "continued" && scanner.followed;
    const completed = scanner.outcome === "settled" || Date.now() > deadline;
    if (!continued && !completed && !stopWasReplaced(configDir, pending)) {
      await sleep(SETTLE_POLL_MS);
      continue;
    }
    const finished = withTurnLock(configDir, () => {
      if (readJson(pendingPath)?.stopId !== stopId) return true;
      const replaced = stopWasReplaced(configDir, pending);
      if (!continued && !completed && !replaced) return false;
      if (completed && !replaced && !continued) {
        // A newer prompt can own the tab while the captured Forge attempt
        // still needs its own first turn. Never reread a replacement binding.
        const selected = readJson(path.join(configDir, CONVERSATION_RECEIPT));
        const executionMatches = !selected || selected.tabId === pending.binding.tabId && selected.executionId === pending.binding.executionId;
        const tab = executionMatches && tabTurnCanComplete(readJson(path.join(configDir, TURN_RECEIPT)), pending);
        applyEvent(configDir, pending.binding, "Stop", pending.payload, { tab, forge: pending.forge ?? null, promptGeneration: pending.promptGeneration });
      }
      // Keep ownership replayable if publication fails or this process dies.
      rmSync(pendingPath, { force: true });
      const projection = path.join(configDir, PENDING_STOP);
      if (readJson(projection)?.stopId === stopId) rmSync(projection, { force: true });
      return true;
    });
    if (finished) return;
    await sleep(SETTLE_POLL_MS);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--settle") {
    const [, configDir, stopId] = args;
    if (configDir && path.isAbsolute(configDir) && stopId) await settle(configDir, stopId);
    return;
  }
  const [configDir, tabId, executionId, event] = args;
  if (!configDir || !path.isAbsolute(configDir) || !tabId || !CONVERSATION_ID.test(executionId ?? "") || !event) return;
  const payload = JSON.parse(await readStdin());
  return withTurnLock(configDir, () => {
    const binding = { tabId, executionId };
    const navigation = guardConversationEvent(configDir, executionId, event, payload);
    if (event === "Stop") return recordStop(configDir, binding, payload);
    let promptGeneration;
    if (event === "UserPromptSubmit") {
      const forge = readForgeBinding(configDir);
      if (forge && (!CONVERSATION_ID.test(String(payload?.session_id ?? "")) || forge.expectedThreadId && forge.expectedThreadId !== payload.session_id))
        throw new Error("Forge prompt belongs to a different conversation.");
      promptGeneration = recordPrompt(configDir, binding, payload);
    }
    applyEvent(configDir, { ...binding, ...(navigation ? { historical: navigation.historical } : {}) }, event, payload, { promptGeneration });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => process.exit(0), () => {
    const [configDir, , , event] = process.argv.slice(2);
    let forgePrompt = false;
    let policyPrompt = false;
    if (event === "UserPromptSubmit" && configDir && path.isAbsolute(configDir)) {
      try { forgePrompt = statSync(path.join(configDir, FORGE_TURN_BINDING)).isFile(); } catch { /* No owned Forge turn. */ }
      try { lstatSync(path.join(configDir, EXECUTION_POLICY)); policyPrompt = true; } catch { /* No execution policy. */ }
    }
    process.stderr.write("CloudX receipt delivery failed. Check the configured receipt directory and native hook policy. No hook payload or configuration values were included in this diagnostic.\n");
    if (policyPrompt) process.stderr.write("CloudX blocked this prompt because its conversation policy could not be verified. Resume with the recorded mode, account and workspace, or start a new conversation.\n");
    process.exit(forgePrompt || policyPrompt ? 2 : 0);
  });
}

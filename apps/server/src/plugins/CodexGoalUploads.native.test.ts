import { createServer, type ServerResponse } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Terminal } from "@xterm/headless";
import { expect, it } from "vitest";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import type { TerminalExit } from "../terminal/TerminalSupervisor.js";

const codex = process.env.CLOUDX_NATIVE_CODEX;
const helper = new URL("../../helpers/codex-worker-bridge.mjs", import.meta.url);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC", "base64");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const { CodexNativeWorkObservation } = await import(new URL("../../helpers/codex-native-work.mjs", import.meta.url).href);
const uploadThreadId = "01a08470-d118-7b72-b1df-439e72e5c745";

function rejectedGoalUpload(existing = false) {
  const receipts: any[] = [];
  const health = new CodexNativeWorkObservation({
    tabId: "upload-producer", executionId: "01a08470-d118-7b72-b1df-439e72e5c744", receiptPath: "/unused"
  }, (value: object) => receipts.push(value), { selectedThreadId: uploadThreadId });
  if (existing) {
    health.fromServer({ method: "turn/started", params: { threadId: uploadThreadId, turn: { id: "saved-turn" } } });
    health.fromServer({ method: "turn/completed", params: { threadId: uploadThreadId, turn: { id: "saved-turn", status: "completed" } } });
  }
  health.rejectAttachment({ encodedBytes: 139_810_352, maxEncodedBytes: 32 * 1024 * 1024 });
  return { health, last: () => receipts.at(-1) };
}

it.each([
  { existing: false, notificationFirst: false },
  { existing: false, notificationFirst: true },
  { existing: true, notificationFirst: false },
  { existing: true, notificationFirst: true }
])("clears an accepted goal draft's rejection before its turn starts (saved history $existing, notification first $notificationFirst)", ({ existing, notificationFirst }) => {
  const { health, last } = rejectedGoalUpload(existing);
  const goal = { threadId: uploadThreadId, status: "active" };
  const notification = { method: "thread/goal/updated", params: { threadId: uploadThreadId, goal } };
  health.fromClient({ id: 1, method: "thread/goal/set", params: { threadId: uploadThreadId, objective: "Corrected goal draft", status: "active" } });
  if (notificationFirst) health.fromServer(notification);
  expect(last().attachmentRejection).toBeDefined();
  health.fromServer({ id: 1, result: { goal } });
  expect(last().goalStatus).toBe("active");
  expect(last().attachmentRejection).toBeUndefined();
  expect(last().turnStatus).toBe(existing ? "completed" : undefined);
  if (!notificationFirst) health.fromServer(notification);
  expect(last().attachmentRejection).toBeUndefined();
});

it.each([
  { method: "thread/goal/get", params: {} },
  { method: "thread/goal/set", params: { status: "active", objective: null } },
  { method: "thread/goal/set", params: { tokenBudget: 100 } }
])("retains the rejected draft during $method with $params", ({ method, params }) => {
  const { health, last } = rejectedGoalUpload();
  const rejection = last().attachmentRejection;
  const goal = { threadId: uploadThreadId, status: "active" };
  health.fromServer({ method: "thread/goal/updated", params: { threadId: uploadThreadId, goal } });
  health.fromClient({ id: 1, method, params: { threadId: uploadThreadId, ...params } });
  health.fromServer({ id: 1, result: { goal } });
  expect(last().attachmentRejection).toEqual(rejection);
});

it.each([
  { outcome: "failed", reply: { id: 1, error: { code: -32602, message: "Synthetic goal rejection" } } },
  { outcome: "empty", reply: { id: 1, result: { goal: null } } },
  { outcome: "wrong thread", reply: { id: 1, result: { goal: { threadId: "01a08470-d118-7b72-b1df-439e72e5c746", status: "active" } } } },
  { outcome: "invalid status", reply: { id: 1, result: { goal: { threadId: uploadThreadId, status: "invalid" } } } },
  { outcome: "unmatched", reply: { id: 2, result: { goal: { threadId: uploadThreadId, status: "active" } } } }
])("retains the rejected draft after a $outcome goal reply", ({ reply }) => {
  const { health, last } = rejectedGoalUpload();
  const rejection = last().attachmentRejection;
  health.fromClient({ id: 1, method: "thread/goal/set", params: { threadId: uploadThreadId, objective: "Corrected goal draft", status: "active" } });
  health.fromServer(reply);
  expect(last().attachmentRejection).toEqual(rejection);
});

it("does not clear a newer attachment rejection when an older goal submission succeeds", () => {
  const { health, last } = rejectedGoalUpload();
  health.fromClient({ id: 1, method: "thread/goal/set", params: { threadId: uploadThreadId, objective: "Earlier goal draft", status: "active" } });
  const earlierRejection = last().attachmentRejection;
  health.rejectAttachment({ encodedBytes: 139_810_352, maxEncodedBytes: 32 * 1024 * 1024 });
  const newerRejection = last().attachmentRejection;
  expect(newerRejection.id).not.toBe(earlierRejection.id);
  health.fromServer({ id: 1, result: { goal: { threadId: uploadThreadId, status: "active" } } });
  expect(last().attachmentRejection).toEqual(newerRejection);
});

function completeSeed(response: ServerResponse, text: string) {
  const item = { type: "message", id: "msg_seed", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  for (const event of [
    { type: "response.created", response: { id: "resp_seed", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_seed", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
  ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}

it.skipIf(!codex).each([
  { scenario: "measured", existing: false, firstImageBytes: 4_873_877, holdTurnStart: false },
  { scenario: "reject", existing: false, firstImageBytes: 25 * 1024 * 1024, holdTurnStart: false },
  { scenario: "reject", existing: true, firstImageBytes: 25 * 1024 * 1024, holdTurnStart: false },
  { scenario: "reject", existing: false, firstImageBytes: 100 * 1024 * 1024, holdTurnStart: false },
  { scenario: "reject", existing: true, firstImageBytes: 100 * 1024 * 1024, holdTurnStart: false },
  { scenario: "text", existing: false, firstImageBytes: 4_873_877, holdTurnStart: false },
  { scenario: "reject", existing: false, firstImageBytes: 100 * 1024 * 1024, holdTurnStart: true }
])("creates a native $scenario goal with $firstImageBytes original bytes through the production bridge and preserves the draft (saved history $existing, hold turn start $holdTurnStart)", async ({ scenario, existing, firstImageBytes, holdTurnStart }) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-goal-upload-"));
  const home = path.join(root, "home");
  const receipt = path.join(root, "selected.json");
  const healthPath = path.join(root, "health.json");
  const command = holdTurnStart ? path.join(root, "hold-turn-start.mjs") : codex!;
  if (holdTurnStart) await fs.writeFile(command, `#!/usr/bin/env node
import { spawn } from "node:child_process";
import readline from "node:readline";
const backend = process.argv.includes("app-server");
const native = spawn(${JSON.stringify(codex)}, process.argv.slice(2), { stdio: backend ? ["pipe", "pipe", "inherit"] : "inherit" });
native.on("error", error => { throw error; });
native.on("exit", code => process.exit(code ?? 1));
if (backend) {
  process.stdin.pipe(native.stdin);
  for await (const line of readline.createInterface({ input: native.stdout })) {
    if (JSON.parse(line).method === "turn/started") await new Promise(() => {});
    process.stdout.write(line + "\\n");
  }
}
`, { mode: 0o700 });
  const images = [path.join(root, "first.png"), path.join(root, "second.png")];
  const originals = [firstImageBytes, 9_460_174].map(bytes => {
    const image = Buffer.alloc(bytes);
    png.copy(image);
    return image;
  });
  const providerCalls: string[] = [];
  const provider = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (JSON.parse(body).text?.format?.schema?.properties?.title) return completeSeed(response, '{"title":"Saved goal history"}');
      providerCalls.push(body);
      if (body.includes("Seed saved history")) return completeSeed(response, "Saved history is available.");
      response.write(": hold synthetic goal turn\n\n");
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const port = (provider.address() as { port: number }).port;
  await fs.mkdir(home, { mode: 0o700 });
  await fs.writeFile(path.join(home, "config.toml"), [
    'check_for_update_on_startup = false', 'model = "cloudx-native"', 'model_provider = "cloudx-native"',
    'approval_policy = "never"', 'sandbox_mode = "danger-full-access"', '[features]', 'goals = true',
    '[model_providers.cloudx-native]', 'name = "CloudX native goal upload test"', `base_url = "http://127.0.0.1:${port}/v1"`,
    'wire_api = "responses"', 'requires_openai_auth = false', 'request_max_retries = 0', 'stream_max_retries = 0',
    `[projects.${JSON.stringify(root)}]`, 'trust_level = "trusted"', ''
  ].join("\n"));
  await Promise.all(images.map((image, index) => fs.writeFile(image, originals[index]!)));
  const terminal = await new NodePtyTerminalProcessFactory().spawn(process.execPath, [fileURLToPath(helper), JSON.stringify({
    command, serverArgs: ["app-server", "--listen", "stdio://"],
    tuiArgs: ["--no-alt-screen"],
    selection: { tabId: "native-upload", executionId: "01a08470-d118-7b72-b1df-439e72e5c744", receiptPath: receipt },
    workHealth: { tabId: "native-upload", executionId: "01a08470-d118-7b72-b1df-439e72e5c744", receiptPath: healthPath }
  })], { cwd: root, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TERM: "xterm-256color" }, cols: 120, rows: 40 });
  const screen = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  const text = () => Array.from({ length: screen.buffer.active.length }, (_, index) => screen.buffer.active.getLine(index)?.translateToString(true) ?? "").join("\n");
  let exited: TerminalExit | undefined;
  terminal.onExit(event => { exited = event; });
  terminal.onData(chunk => {
    screen.write(chunk);
    if (chunk.includes("\u001b[6n")) terminal.write("\u001b[1;1R");
  });
  const readHealth = async () => { try { return JSON.parse(await fs.readFile(healthPath, "utf8")); } catch { return {}; } };
  const pngFiles = async () => {
    const files: string[] = [];
    const walk = async (directory: string) => {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(file);
        else if (entry.name.endsWith(".png")) files.push(file);
      }
    };
    await walk(path.join(home, "attachments"));
    return files.sort();
  };
  try {
    await expect.poll(async () => { try { return JSON.parse(await fs.readFile(receipt, "utf8")).sessionId; } catch { return text(); } }, { timeout: 15_000 }).toMatch(/^[a-f0-9-]{36}$/u);
    if (existing) {
      terminal.write("\u001b[200~Seed saved history before the attachment test.\u001b[201~\r");
      await expect.poll(readHealth, { timeout: 10_000 }).toMatchObject({ turnStatus: "completed" });
    }
    const selected = JSON.parse(await fs.readFile(receipt, "utf8"));
    const readHistory = async () => {
      try { return await fs.readFile(selected.transcriptPath, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    };
    const savedHistory = await readHistory();
    if (existing) expect(savedHistory).toContain("Seed saved history");
    const callsBeforeGoal = providerCalls.length;
    for (const [index, image] of (scenario === "text" ? [] : images).entries()) {
      terminal.write(`\u001b[200~${image}\u001b[201~`);
      await expect.poll(text, { timeout: 5_000 }).toContain(`Image #${index + 1}`);
    }
    terminal.write("\u0001");
    terminal.write("\u001b[200~/goal Verify synthetic image attachments remain available \u001b[201~");
    terminal.write("\r");
    if (scenario === "reject") {
      await expect.poll(readHealth, { timeout: 15_000 }).toMatchObject({ attachmentRejection: { maxEncodedBytes: 32 * 1024 * 1024 } });
      if (firstImageBytes === 100 * 1024 * 1024) expect((await readHealth()).attachmentRejection.encodedBytes).toBeGreaterThan(128 * 1024 * 1024);
      expect(exited).toBeUndefined();
      expect(providerCalls).toHaveLength(callsBeforeGoal);
      expect(await readHistory()).toBe(savedHistory);
      // Native Up recalls rich history, including both attached images.
      terminal.write("\u001b[A");
      await expect.poll(text, { timeout: 5_000 }).toContain("Verify synthetic image attachments remain available");
      await Promise.all(images.map(image => fs.writeFile(image, png)));
      terminal.write("\r");
    }
    await expect.poll(async () => ({ ...await readHealth(), screen: text() }), { timeout: 15_000 }).toMatchObject({ goalStatus: "active" });
    expect(exited).toBeUndefined();
    await expect.poll(() => providerCalls.length, { timeout: 10_000 }).toBeGreaterThan(callsBeforeGoal);
    const attachments = scenario === "text" ? [] : await pngFiles();
    expect(attachments).toHaveLength(scenario === "text" ? 0 : 2);
    const actual = await Promise.all(attachments.map(async file => digest(await fs.readFile(file))));
    expect(actual.sort()).toEqual((scenario === "text" ? [] : scenario === "reject" ? [png, png] : originals).map(digest).sort());
    if (holdTurnStart) expect((await readHealth()).turnStatus).toBeUndefined();
    expect((await readHealth()).attachmentRejection).toBeUndefined();
  } finally {
    await terminal.terminate();
    screen.dispose();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}, 60_000);

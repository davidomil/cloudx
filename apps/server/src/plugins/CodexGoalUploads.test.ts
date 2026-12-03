import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import type { TerminalExit } from "../terminal/TerminalSupervisor.js";

const helper = new URL("../../helpers/codex-worker-bridge.mjs", import.meta.url);
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true }))); });

it.each([false, true])("uploads both measured images, rejects the exact encoded boundary, and continues in the same client (picker handoff %s)", async picker => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-goal-uploads-"));
  directories.push(root);
  const command = path.join(root, "native.mjs");
  const history = path.join(root, "history.jsonl");
  const report = path.join(root, "report.json");
  const receipt = path.join(root, "selected.json");
  const threadId = "01a08470-d118-7b72-b1df-439e72e5c745";
  const executionId = "01a08470-d118-7b72-b1df-439e72e5c744";
  await fs.writeFile(history, "Existing saved history must stay byte-identical.\n");
  const ws = pathToFileURL(createRequire(import.meta.url).resolve("ws")).href;
  await fs.writeFile(command, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import WebSocket from ${JSON.stringify(ws)};
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
if (process.argv.includes('app-server')) {
  // Hold stdin long enough for the client's pipelined uploads to apply pressure.
  await new Promise(resolve => setTimeout(resolve, 250));
  const uploaded = [];
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    let result = {};
    if (message.method === 'thread/start') result = { thread: { id: ${JSON.stringify(threadId)}, cwd: process.cwd(), path: ${JSON.stringify(path.join(root, "not-yet-created.jsonl"))} } };
    else if (message.method === 'fs/writeFile') {
      const bytes = Buffer.from(message.params.dataBase64, 'base64');
      uploaded.push({ bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') });
      if (message.params.path.includes('rejected')) throw new Error('Rejected upload reached native backend');
    } else if (message.method === 'thread/goal/set') result = { goal: { threadId: ${JSON.stringify(threadId)}, status: 'active' }, uploaded };
    else if (message.method === 'shutdown-picker') { process.stdin.resume(); await new Promise(resolve => setTimeout(resolve, 300)); process.exit(0); }
    send({ id: message.id, result });
  }
} else {
  const connect = async () => {
    const socket = new WebSocket(process.argv[process.argv.indexOf('--remote') + 1], { headers: { Authorization: 'Bearer ' + process.env.CLOUDX_CODEX_WORKER_TOKEN } });
    await once(socket, 'open');
    const replies = new Map();
    socket.on('message', data => { const message = JSON.parse(data.toString()); replies.get(message.id)?.(message); replies.delete(message.id); });
    const request = message => new Promise(resolve => { replies.set(message.id, resolve); socket.send(JSON.stringify(message)); });
    return { socket, request };
  };
  if (${picker}) {
    const first = await connect();
    await first.request({ id: 1, method: 'initialize' });
    void first.request({ id: 2, method: 'shutdown-picker' });
    const closed = once(first.socket, 'close'); first.socket.close(); await closed;
  }
  const { socket, request } = await connect();
  // These enter the handoff queue while the old picker backend retires.
  const initialize = request({ id: 1, method: 'initialize' });
  const measured = [4_873_877, 9_460_174];
  const uploads = measured.map((bytes, index) => request({ id: index + 2, method: 'fs/writeFile', params: { path: '/goal/' + index, dataBase64: Buffer.alloc(bytes, index).toString('base64') } }));
  await initialize;
  assert((await Promise.all(uploads)).every(reply => !reply.error));
  await request({ id: 4, method: 'thread/start', params: {} });
  const limit = 32 * 1024 * 1024;
  const boundary = { id: 5, method: 'fs/writeFile', params: { path: '/goal/boundary-🙂', dataBase64: '' }, padding: '' };
  const boundaryBytes = 3 * Math.floor((limit - Buffer.byteLength(JSON.stringify(boundary))) / 4);
  boundary.params.dataBase64 = Buffer.alloc(boundaryBytes).toString('base64');
  boundary.padding = ' '.repeat(limit - Buffer.byteLength(JSON.stringify(boundary)));
  assert.equal(Buffer.byteLength(JSON.stringify(boundary)), limit);
  assert(!(await request(boundary)).error);
  boundary.id = 6;
  boundary.params.path = '/goal/rejected-🙂';
  boundary.padding += ' ';
  const rejectedBytes = Buffer.byteLength(JSON.stringify(boundary));
  assert.equal(rejectedBytes, limit + 1);
  const rejected = await request(boundary);
  assert.equal(rejected.error.code, -32602);
  assert.match(rejected.error.message, /Resize or remove/);
  const health = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root, "health.json"))}, 'utf8'));
  assert.equal(typeof health.attachmentRejection.id, 'string');
  assert.equal(health.attachmentRejection.encodedBytes, rejectedBytes);
  assert.equal(health.attachmentRejection.maxEncodedBytes, limit);
  assert.equal(health.turnStatus, undefined);
  assert.equal(health.recoveryStatus, undefined);
  assert.equal(fs.existsSync(${JSON.stringify(path.join(root, "not-yet-created.jsonl"))}), false);
  const goal = await request({ id: 7, method: 'thread/goal/set', params: { threadId: ${JSON.stringify(threadId)}, objective: 'Corrected editable goal', status: 'active' } });
  assert.equal(goal.result.goal.status, 'active');
  assert.deepEqual(goal.result.uploaded.map(value => value.bytes), [...measured, boundaryBytes]);
  assert.deepEqual(goal.result.uploaded.slice(0, 2).map(value => value.digest), measured.map((bytes, index) => createHash('sha256').update(Buffer.alloc(bytes, index)).digest('hex')));
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ uploaded: goal.result.uploaded, rejectedBytes, activeGoal: true }));
  const closed = once(socket, 'close'); socket.close(); await closed;
  process.exit(0);
}
`, { mode: 0o755 });
  const terminal = await new NodePtyTerminalProcessFactory().spawn(process.execPath, [fileURLToPath(helper), JSON.stringify({
    command, serverArgs: ["app-server"], tuiArgs: [], startupPicker: picker,
    selection: { tabId: "uploads", executionId, receiptPath: receipt },
    workHealth: { tabId: "uploads", executionId, receiptPath: path.join(root, "health.json") }
  })], { cwd: root, env: { PATH: process.env.PATH }, cols: 100, rows: 30 });
  let exited: TerminalExit | undefined;
  let output = "";
  terminal.onData(chunk => { output = (output + chunk).slice(-4096); });
  terminal.onExit(event => { exited = event; });
  try {
    await expect.poll(() => exited ?? output, { timeout: 15_000 }).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(await fs.readFile(report, "utf8"))).toMatchObject({ activeGoal: true, rejectedBytes: 32 * 1024 * 1024 + 1 });
    expect(await fs.readFile(history, "utf8")).toBe("Existing saved history must stay byte-identical.\n");
  } finally { await terminal.terminate(); }
}, 20_000);

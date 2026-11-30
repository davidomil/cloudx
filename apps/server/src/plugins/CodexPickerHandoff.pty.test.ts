import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import type { TerminalExit } from "../terminal/TerminalSupervisor.js";

const bridge = new URL(
  "../../helpers/codex-worker-bridge.mjs",
  import.meta.url,
);
const savedThread = "01a08470-d118-7b72-b1df-439e72e5c744";
const execution = "01a08470-d118-7b72-b1df-439e72e5c745";
const newThread = "01a08470-d118-7b72-b1df-439e72e5c746";
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

it.each(["resume", "new", "picker-disconnect"])(
  "selects a displayed conversation or starts a new one during pending picker work: %s",
  async (scenario) => {
    const result = await runPicker(scenario);
    expect(result.exit, result.output).toMatchObject({ exitCode: 0 });
    expect(result.report).toEqual({
      authenticated: true,
      metadataBeforeSelection: true,
      serialized: true,
      receiptBeforeRender: true,
    });
    expect(result.receipt).toMatchObject({
      authority: "selected",
      tabId: "picker",
      executionId: execution,
      sessionId: scenario === "new" ? newThread : savedThread,
    });
    const backends = result.events.filter(
      (event) => event.event === "started" && event.backend,
    );
    expect(backends).toHaveLength(2);
    const selection = result.events.find(
      (event) =>
        event.message?.method ===
        (scenario === "new" ? "thread/start" : "thread/resume"),
    );
    expect(selection?.message?.params).toMatchObject({
      model: "saved-model",
      modelProvider: "saved-account",
      approvalPolicy: null,
      sandbox: null,
      permissions: null,
    });
    expect(
      result.events.some((event) => event.message?.method === "turn/start"),
    ).toBe(false);
    expect(
      result.events
        .filter((event) => event.event === "pending")
        .map((event) => event.method),
    ).toEqual(["thread/list", "thread/read"]);
  },
  15_000,
);

it("rejects unsafe, unknown and mismatched candidates without retiring the usable picker", async () => {
  const result = await runPicker("rejected-candidates");
  expect(result.exit, result.output).toMatchObject({ exitCode: 0 });
  expect(result.report).toEqual({
    rejectedCandidates: 4,
    pickerStillUsable: true,
  });
  expect(
    result.events.filter((event) => event.event === "started" && event.backend),
  ).toHaveLength(1);
  expect(result.receipt).toBeUndefined();
}, 15_000);

it("keeps the picker usable after its staged successor disconnects", async () => {
  const result = await runPicker("candidate-disconnect");
  expect(result.exit, result.output).toMatchObject({ exitCode: 0 });
  expect(result.report).toEqual({ pickerStillUsable: true });
  expect(result.receipt).toBeUndefined();
}, 15_000);

it("bounds an abandoned successor without retiring the picker", async () => {
  const result = await runPicker("abandoned-candidate");
  expect(result.exit, result.output).toMatchObject({ exitCode: 0 });
  expect(result.report).toEqual({ pickerStillUsable: true });
  expect(result.receipt).toBeUndefined();
}, 15_000);

it.each(["hung-retirement", "hung-bootstrap", "backend-exit"])(
  "bounds failed picker handoff and reaps its native processes: %s",
  async (scenario) => {
    const result = await runPicker(scenario);
    expect(result.exit, result.output).toMatchObject({ exitCode: 1 });
    expect(result.output).toContain("CloudX native worker bridge:");
    expect(result.receipt).toBeUndefined();
    expect(result.diagnostics).toContain("picker");
    if (scenario === "backend-exit") expect(result.output).toContain("9");
    else
      expect(result.output).toContain("Native picker handoff did not finish");
  },
  15_000,
);

type Event = {
  event: string;
  pid?: number;
  backend?: boolean;
  method?: string;
  message?: { method: string; params: Record<string, unknown> };
};

async function runPicker(scenario: string) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-picker-handoff-"),
  );
  directories.push(directory);
  const command = path.join(directory, "codex.mjs");
  const eventsPath = path.join(directory, "events.jsonl");
  const reportPath = path.join(directory, "observed.json");
  const receiptPath = path.join(directory, "conversation.json");
  const provenanceDirectory = path.join(directory, "provenance");
  await fs.mkdir(provenanceDirectory);
  await fs.writeFile(
    path.join(provenanceDirectory, `${savedThread}.json`),
    JSON.stringify({
      version: 1,
      sessionId: savedThread,
      workspaceId: "picker-workspace",
      cwd: directory,
      owned: false,
    }),
  );
  const ws = pathToFileURL(createRequire(import.meta.url).resolve("ws")).href;
  await fs.writeFile(
    command,
    nativeCommand({
      scenario,
      directory,
      eventsPath,
      reportPath,
      receiptPath,
      ws,
    }),
    { mode: 0o755 },
  );
  const terminal = await new NodePtyTerminalProcessFactory().spawn(
    process.execPath,
    [
      fileURLToPath(bridge),
      JSON.stringify({
        selection: { tabId: "picker", executionId: execution, receiptPath },
        startupPicker: true,
        workspace: {
          cwd: directory,
          workspaceId: "picker-workspace",
          provenanceDirectory,
          all: false,
          includeNonInteractive: false,
          owned: false,
        },
        permissions: { yoloMode: false, additionalWritableRoots: [] },
        command,
        serverArgs: ["app-server"],
        tuiArgs: [],
      }),
    ],
    { cwd: directory, env: { PATH: process.env.PATH }, cols: 100, rows: 30 },
  );
  let exit: TerminalExit | undefined;
  let output = "";
  terminal.onExit((value) => {
    exit = value;
  });
  terminal.onData((chunk) => {
    output = (output + chunk).slice(-8192);
  });
  try {
    await expect
      .poll(() => exit ?? output, { timeout: 12_000 })
      .toMatchObject({ exitCode: expect.any(Number) });
    const events: Event[] = (await fs.readFile(eventsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    for (const event of events.filter((event) => event.event === "started")) {
      await expect(fs.access(`/proc/${event.pid}`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    return {
      exit,
      output,
      events,
      report: await readOptionalJson(reportPath),
      receipt: await readOptionalJson(receiptPath),
      diagnostics: await fs.readFile(
        path.join(directory, "cloudx-codex-backend.log"),
        "utf8",
      ),
    };
  } finally {
    await terminal.terminate();
  }
}

async function readOptionalJson(file: string) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function nativeCommand(config: {
  scenario: string;
  directory: string;
  eventsPath: string;
  reportPath: string;
  receiptPath: string;
  ws: string;
}) {
  return `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import WebSocket from ${JSON.stringify(config.ws)};
const { scenario, directory, eventsPath, reportPath, receiptPath } = ${JSON.stringify(config)};
const savedThread = ${JSON.stringify(savedThread)};
const newThread = ${JSON.stringify(newThread)};
const backend = process.argv.includes('app-server');
const records = () => fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, 'utf8').trim().split('\\n').map(JSON.parse) : [];
const record = value => fs.appendFileSync(eventsPath, JSON.stringify({ ...value, pid: process.pid }) + '\\n');
const priorBackends = records().filter(event => event.event === 'started' && event.backend);
if (backend) for (const entry of priorBackends) {
  try { process.kill(entry.pid, 0); throw new Error('Concurrent backend: ' + entry.pid); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
record({ event: 'started', backend });
if (backend) {
  const successor = priorBackends.length > 0;
  let initialized = false;
  let notified = false;
  const pending = [];
  const reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + '\\n');
  const reader = readline.createInterface({ input: process.stdin });
  reader.on('line', line => {
    const message = JSON.parse(line);
    record({ event: 'request', message });
    if (message.method === 'initialize') {
      if (successor && scenario === 'hung-bootstrap') return;
      initialized = true;
      reply(message.id, { userAgent: 'picker-test', pid: process.pid });
    } else if (message.method === 'initialized') {
      assert(initialized); notified = true;
    } else if (message.method === 'thread/list') {
      assert(initialized && notified);
      if (message.params.useStateDbOnly) reply(message.id, { data: [{ id: savedThread, cwd: directory }], nextCursor: null });
      else { pending.push(message); record({ event: 'pending', method: message.method }); }
    } else if (message.method === 'thread/read') {
      pending.push(message); record({ event: 'pending', method: message.method });
    } else if (message.method === 'model/list') reply(message.id, { data: [{ id: 'saved-model' }], pid: process.pid });
    else if (message.method === 'thread/resume' || message.method === 'thread/start') {
      assert(initialized && notified, 'Selection preceded hidden backend initialization');
      if (scenario === 'backend-exit') { process.exit(9); return; }
      reply(message.id, { thread: { id: message.method === 'thread/resume' ? savedThread : newThread, cwd: directory }, runtimeWorkspaceRoots: [directory] });
    } else throw new Error('Unexpected native input: ' + message.method);
  });
  let retiring = false;
  const retire = () => {
    if (retiring) return;
    retiring = true;
    record({ event: 'retiring' });
    for (const message of pending) reply(message.id, { data: 'STALE_INVALID_PAGE', thread: { id: 'STALE_INVALID_THREAD' } });
    if (scenario === 'hung-retirement' && !successor) setInterval(() => {}, 1000);
    else setTimeout(() => process.exit(0), 75);
  };
  reader.on('close', retire);
  process.on('SIGTERM', retire);
} else {
  const url = process.argv[process.argv.indexOf('--remote') + 1];
  const authorization = 'Bearer ' + process.env.CLOUDX_CODEX_WORKER_TOKEN;
  const initialize = { clientInfo: { name: 'codex_tui', version: '0.160.0' }, capabilities: { experimentalApi: true } };
  const connect = async (headers = { Authorization: authorization }) => {
    const socket = new WebSocket(url, { headers });
    socket.messages = [];
    socket.pending = new Map();
    socket.on('error', () => {});
    socket.on('message', data => {
      const message = JSON.parse(data.toString()); socket.messages.push(message);
      const pending = socket.pending.get(message.id);
      if (pending) { socket.pending.delete(message.id); pending(message); }
    });
    await once(socket, 'open');
    return socket;
  };
  const send = (socket, message) => socket.send(JSON.stringify(message));
  const request = (socket, message) => new Promise(resolve => { socket.pending.set(message.id, resolve); send(socket, message); });
  const close = async socket => {
    if (socket.readyState === WebSocket.CLOSED) return;
    const closed = once(socket, 'close'); socket.close(); await closed;
  };
  const rejected = async headers => {
    try { const socket = await connect(headers); await close(socket); throw new Error('Unauthorized socket accepted'); }
    catch (error) { assert.match(error.message, /401/); }
  };
  const waitForPending = async () => {
    while (records().filter(event => event.event === 'pending').length < 2) await new Promise(resolve => setTimeout(resolve, 5));
  };
  await rejected({});
  await rejected({ Authorization: 'Bearer invalid' });
  await rejected({ Authorization: authorization, Origin: 'http://localhost' });
  const picker = await connect();
  const first = await request(picker, { id: 1, method: 'initialize', params: initialize });
  send(picker, { method: 'initialized' });
  const page = await request(picker, { id: 2, method: 'thread/list', params: { cwd: directory, limit: 25 } });
  assert.equal(page.result.data[0].id, savedThread);
  send(picker, { id: 3, method: 'thread/list', params: { cwd: directory, limit: 25, cursor: page.result.nextCursor } });
  send(picker, { id: 4, method: 'thread/read', params: { threadId: savedThread, includeTurns: true } });
  await waitForPending();
  const stage = async () => {
    const candidate = await connect();
    await rejected({ Authorization: authorization });
    await rejected({ Authorization: 'Bearer invalid' });
    await rejected({ Authorization: authorization, Origin: 'http://localhost' });
    const initialized = await request(candidate, { id: 10, method: 'initialize', params: initialize });
    assert.equal(initialized.result.pid, first.result.pid);
    send(candidate, { method: 'initialized' });
    const metadata = await request(candidate, { id: 11, method: 'model/list' });
    assert.equal(metadata.result.pid, first.result.pid);
    assert.equal(records().filter(event => event.event === 'started' && event.backend).length, 1);
    assert.equal(picker.readyState, WebSocket.OPEN);
    assert.equal(fs.existsSync(receiptPath), false);
    return candidate;
  };
  const assertPickerUsable = async () => {
    const metadata = await request(picker, { id: 30, method: 'model/list' });
    assert.equal(metadata.result.pid, first.result.pid);
    assert.equal(fs.existsSync(receiptPath), false);
  };
  if (scenario === 'rejected-candidates') {
    const invalidRequests = [
      { id: 20, method: 'turn/start', params: { threadId: savedThread } },
      { id: 21, method: 'thread/resume', params: { threadId: newThread } },
      { id: 22, method: 'thread/start', params: { ephemeral: true, threadSource: 'system' } },
    ];
    for (const message of invalidRequests) {
      const candidate = await stage();
      const closed = once(candidate, 'close'); send(candidate, message); await closed;
      await assertPickerUsable();
    }
    const mismatched = await connect();
    const closed = once(mismatched, 'close');
    send(mismatched, { id: 10, method: 'initialize', params: { ...initialize, clientInfo: { name: 'unrelated-client', version: '0.160.0' } } });
    await closed;
    await assertPickerUsable();
    fs.writeFileSync(reportPath, JSON.stringify({ rejectedCandidates: 4, pickerStillUsable: true }));
    await close(picker); process.exit(0);
  }
  const selected = await stage();
  if (scenario === 'candidate-disconnect' || scenario === 'abandoned-candidate') {
    if (scenario === 'candidate-disconnect') await close(selected);
    else await once(selected, 'close');
    await assertPickerUsable();
    fs.writeFileSync(reportPath, JSON.stringify({ pickerStillUsable: true }));
    await close(picker); process.exit(0);
  }
  if (scenario === 'picker-disconnect') await close(picker);
  const method = scenario === 'new' ? 'thread/start' : 'thread/resume';
  const resumed = request(selected, { id: 100, method, params: {
    ...(method === 'thread/resume' ? { threadId: savedThread } : {}),
    model: 'saved-model', modelProvider: 'saved-account', approvalPolicy: null, sandbox: null, permissions: null,
  } });
  if (['hung-retirement', 'hung-bootstrap', 'backend-exit'].includes(scenario)) setInterval(() => {}, 1000);
  else {
    const response = await resumed;
    assert.equal(response.result.thread.id, scenario === 'new' ? newThread : savedThread);
    assert.equal(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).sessionId, response.result.thread.id);
    assert.equal(selected.messages.some(message => [3, 4].includes(message.id) || JSON.stringify(message).includes('STALE_INVALID')), false);
    const backends = records().filter(event => event.event === 'started' && event.backend);
    assert.equal(backends.length, 2);
    assert.notEqual(backends[0].pid, backends[1].pid);
    assert(records().findIndex(event => event.event === 'retiring') < records().findIndex(event => event.event === 'started' && event.pid === backends[1].pid));
    fs.writeFileSync(reportPath, JSON.stringify({ authenticated: true, metadataBeforeSelection: true, serialized: true, receiptBeforeRender: true }));
    await close(selected); process.exit(0);
  }
}
`;
}

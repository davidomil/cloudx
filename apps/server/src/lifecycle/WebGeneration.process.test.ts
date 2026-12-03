import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalBroker } from "../terminal/TerminalBroker.js";
import { DurableTerminalProcessFactory } from "../terminal/DurableTerminalProcess.js";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const owner = { generation: "owner-1", manifestDigest: "a".repeat(64) };
const first = { generation: "web-1", manifestDigest: "b".repeat(64) };
const second = { generation: "web-2", manifestDigest: "c".repeat(64) };

describe.skipIf(process.platform !== "linux")(
  "web process replacement with a retained lifecycle owner",
  () => {
    it("reattaches the same broker-owned shell after killing the old gateway without replaying input", async () => {
      const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "cloudx-generation-process-"),
      );
      cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
      const selectionFile = path.join(root, "selection.json");
      const select = async (web: typeof first) => {
        const temporary = selectionFile + ".next";
        await fs.writeFile(
          temporary,
          JSON.stringify({ web, lifecycle: owner }),
        );
        await fs.rename(temporary, selectionFile);
      };
      await select(first);
      const brokerSocket = path.join(root, "broker.sock");
      const factory = new NodePtyTerminalProcessFactory();
      const broker = new TerminalBroker(brokerSocket, factory);
      await broker.start();
      cleanup.push(() => broker.stop());
      const terminal = await new DurableTerminalProcessFactory(
        brokerSocket,
        factory,
      ).spawn("/bin/bash", ["--noprofile", "--norc"], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: root, TERM: "xterm-256color" },
        cols: 100,
        rows: 30,
        sessionId: "retained-shell",
      });
      let output = "";
      terminal.onData((data) => {
        output = (output + data).slice(-4096);
      });
      terminal.write("stty -echo; PS1=''; printf '\\nSHELL=%s\\n' \"$$\"\n");
      await vi.waitFor(() => expect(output).toMatch(/SHELL=\d+/u));
      const shellPid = Number(/SHELL=(\d+)/u.exec(output)![1]);
      terminal.detach!();

      const lifecycleSocket = path.join(root, "lifecycle.sock");
      const backend = await child(
        root,
        "lifecycle",
        `
      import Fastify from ${JSON.stringify(import.meta.resolve("fastify"))};
      import websocket from ${JSON.stringify(import.meta.resolve("@fastify/websocket"))};
      import { LifecycleRuntime, registerLifecycleControl } from ${moduleUrl("./LifecycleRuntime.ts")};
      import { DurableTerminalProcessFactory } from ${moduleUrl("../terminal/DurableTerminalProcess.ts")};
      import { NodePtyTerminalProcessFactory } from ${moduleUrl("../terminal/NodePtyTerminalProcess.ts")};
      const app = Fastify();
      const readSelection = async () => JSON.parse(await fs.readFile(${JSON.stringify(selectionFile)}, 'utf8'));
      const runtime = new LifecycleRuntime({ ...${JSON.stringify(owner)}, readSelection, settle: async () => {} });
      await runtime.openAdmission();
      registerLifecycleControl(app, runtime);
      await app.register(websocket);
      app.addHook('onRequest', async (request, reply) => {
        if (request.url.startsWith('/internal/')) return;
        try { await runtime.admit({ generation: request.headers['x-cloudx-web-generation'], manifestDigest: request.headers['x-cloudx-web-manifest'] }); }
        catch { return reply.code(503).send({ error: 'Lifecycle admission is closed.' }); }
      });
      app.get('/ws/terminal/retained-shell', { websocket: true }, (ws) => {
        const attach = new DurableTerminalProcessFactory(${JSON.stringify(brokerSocket)}, new NodePtyTerminalProcessFactory()).attach('retained-shell');
        ws.on('message', async data => {
          try { await runtime.admit(); (await attach).write(data.toString()); }
          catch { ws.close(1013, 'Lifecycle admission is closed.'); }
        });
        attach.then(session => {
          session.onData(data => { if (ws.readyState === 1) ws.send(data); });
          ws.on('close', () => session.detach());
        });
      });
      await app.listen({ path: ${JSON.stringify(lifecycleSocket)} });
      await fs.chmod(${JSON.stringify(lifecycleSocket)}, 0o600);
      process.on('SIGTERM', () => void app.close().then(() => process.exit(0)));
      process.send({ pid: process.pid });
    `,
      );
      const dist = path.join(root, "web");
      await fs.mkdir(dist);
      await fs.writeFile(
        path.join(dist, "index.html"),
        "<h1>immutable web</h1>",
      );
      const gateway = async (binding: typeof first) =>
        child(
          root,
          binding.generation,
          `
      import { buildWebGeneration } from ${moduleUrl("./WebGeneration.ts")};
      const trustedOrigins = [];
      const app = await buildWebGeneration({ ...${JSON.stringify(binding)}, lifecycleSocketPath: ${JSON.stringify(lifecycleSocket)}, webDistDir: ${JSON.stringify(dist)}, trustedOrigins,
        readSelection: async () => JSON.parse(await fs.readFile(${JSON.stringify(selectionFile)}, 'utf8')) });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const origin = 'http://127.0.0.1:' + app.server.address().port;
      trustedOrigins.push(origin);
      process.on('SIGTERM', () => void app.close().then(() => process.exit(0)));
      process.send({ pid: process.pid, origin });
    `,
        );
      const old = await gateway(first);
      const candidate = await gateway(second);
      let native = "";
      const original = await connect(old.ready.origin!, (data) => {
        native += data;
      });
      cleanup.push(async () => {
        original.terminate();
      });
      original.send("printf '\\nINPUT_ONCE=%s\\n' \"$$\"\n");
      await vi.waitFor(() =>
        expect(native).toContain(`INPUT_ONCE=${shellPid}`),
      );
      const before = await (
        await fetch(old.ready.origin + "/api/runtime")
      ).json();
      expect(before).toMatchObject({
        ...first,
        component: "web",
        pid: old.process.pid,
      });
      expect(
        (await fetch(candidate.ready.origin + "/api/ready/terminals")).status,
      ).toBe(503);

      await select(second);
      await stop(old.process, "SIGKILL");
      let resumed = "";
      const replacement = await connect(candidate.ready.origin!, (data) => {
        resumed += data;
      });
      cleanup.push(async () => {
        replacement.terminate();
      });
      replacement.send("printf '\\nREATTACHED=%s\\n' \"$$\"\n");
      await vi.waitFor(() =>
        expect(resumed).toContain(`REATTACHED=${shellPid}`),
      );
      expect(
        resumed.match(new RegExp(`INPUT_ONCE=${shellPid}`, "gu")),
      ).toHaveLength(1);
      expect(
        (await (await fetch(candidate.ready.origin + "/api/ready")).json())
          .lifecycle,
      ).toMatchObject({
        ...owner,
        component: "lifecycle",
        pid: backend.process.pid,
      });
      expect(
        (await (await fetch(candidate.ready.origin + "/api/runtime")).json())
          .pid,
      ).toBe(candidate.process.pid);
      expect(backend.process.exitCode).toBeNull();
      process.kill(shellPid, 0);
    }, 30_000);
  },
);

function moduleUrl(relative: string): string {
  return JSON.stringify(new URL(relative, import.meta.url).href);
}

async function child(
  root: string,
  name: string,
  body: string,
): Promise<{ process: ChildProcess; ready: { pid: number; origin?: string } }> {
  const script = path.join(root, name + ".mjs");
  await fs.writeFile(script, `import fs from 'node:fs/promises';\n${body}`);
  const process = fork(script, [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  cleanup.push(() => stop(process));
  let errors = "";
  process.stderr!.on("data", (data) => {
    errors = (errors + data).slice(-4096);
  });
  const ready = await new Promise<{ pid: number; origin?: string }>(
    (resolve, reject) => {
      const timeout = setTimeout(
        () =>
          reject(new Error(`Fixture ${name} did not become ready. ${errors}`)),
        10_000,
      );
      process.once("message", (message) => {
        clearTimeout(timeout);
        resolve(message as { pid: number; origin?: string });
      });
      process.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Fixture ${name} exited (${code}). ${errors}`));
      });
      process.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    },
  );
  return { process, ready };
}

async function stop(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  child.kill(signal);
  const timeout = setTimeout(() => child.kill("SIGKILL"), 2000);
  try {
    await closed;
  } finally {
    clearTimeout(timeout);
  }
}

async function connect(
  origin: string,
  onData?: (data: string) => void,
): Promise<WebSocket> {
  const ws = new WebSocket(
    origin.replace(/^http/u, "ws") + "/ws/terminal/retained-shell",
  );
  if (onData) ws.on("message", (data) => onData(data.toString()));
  await once(ws, "open");
  return ws;
}

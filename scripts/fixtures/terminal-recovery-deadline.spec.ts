import { expect, type TestInfo } from "@playwright/test";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { terminalSocketPath } from "../../apps/server/src/terminal/TerminalBrokerProtocol.js";
import { startTerminalBroker } from "../test-terminal-broker.mjs";
import {
  cleanupTerminalRecovery,
  type TerminalRecoveryOperations,
} from "../test-terminal-recovery.mjs";
import { createTerminalRecoveryTest } from "../../tests/browser/fixtures/terminal-recovery.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const evidence = process.env.CLOUDX_TERMINAL_DEADLINE_EVIDENCE!;

function deadlineProbe(scenario: string) {
  let root: string;
  let socketPath: string;
  let server: ChildProcess;
  let broker: ChildProcess;
  let baseUrl: string;
  const journal = path.join(evidence, `${scenario}.jsonl`);
  const record = (phase: string, details = {}) =>
    appendFileSync(journal, `${JSON.stringify({ phase, ...details })}\n`);

  const test = createTerminalRecoveryTest({
    async setup(operations) {
      root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-deadline-"));
      record("fixture created", { root });
      const serverScript = path.join(root, "server.cjs");
      await fs.writeFile(
        serverScript,
        `
const fs = require('node:fs');
const server = require('node:http').createServer((request, response) => response.end('terminal deadline probe'));
process.once('SIGTERM', () => {
  fs.appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ phase: 'server received SIGTERM' }) + '\\n');
  server.close(() => process.exit(0));
});
server.listen(0, '127.0.0.1', () => process.send({ type: 'ready', port: server.address().port }));
`,
      );
      server = await startTerminalBroker(serverScript, {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        onSpawn(child: ChildProcess) {
          server = child;
          record("server spawned", { pid: child.pid });
          child.on("message", (message: { port?: number }) => {
            if (message.port) baseUrl = `http://127.0.0.1:${message.port}`;
          });
        },
      });
      const dataDir = path.join(root, "data");
      socketPath = terminalSocketPath(dataDir);
      broker = await startTerminalBroker("apps/server/src/terminal/broker.ts", {
        cwd: repoRoot,
        env: {
          ...process.env,
          CLOUDX_DATA_DIR: dataDir,
          CLOUDX_ALLOWED_ROOTS: root,
        },
        execArgv: ["--import", "tsx"],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        onSpawn(child: ChildProcess) {
          broker = child;
          record("broker spawned", { pid: child.pid, socketPath });
        },
      });
      const socket = net.createConnection(socketPath);
      try {
        await once(socket, "connect", { signal: operations.signal });
        socket.write('{"type":"attach","sessionId":"missing"}\n');
        const [response] = await once(socket, "data", {
          signal: operations.signal,
        });
        expect(JSON.parse(response.toString())).toEqual({ type: "missing" });
      } finally {
        socket.destroy();
      }
      record("resources ready");

      if (scenario === "startup-deadline") {
        record("startup waiting");
        test.info().setTimeout(1);
        await waitUntilCancelled(operations, record);
        record("late startup success");
      }
      if (scenario === "startup-budget") {
        const started = performance.now();
        await delay(2_500, undefined, { signal: operations.signal });
        record("startup delay complete", {
          durationMs: Math.round(performance.now() - started),
        });
      }
    },
    async cleanup(operations, info) {
      record("cleanup started", { pending: operations.pending.size });
      let failure: string | undefined;
      try {
        await cleanupTerminalRecovery({
          server,
          broker,
          root,
          attachLogs: () =>
            info.attach("terminal-deadline-journal", {
              body: JSON.stringify(operations.events),
              contentType: "application/json",
            }),
          onStep(phase: string, state: string) {
            record(phase, { state });
          },
        });
        expect(operations.pending.size).toBe(0);
        expect(server.exitCode).toBe(0);
        expect(broker.exitCode).toBe(0);
        for (const child of [server, broker]) {
          expect(() => process.kill(child.pid!, 0)).toThrow(
            expect.objectContaining({ code: "ESRCH" }),
          );
        }
        expect(existsSync(socketPath)).toBe(false);
        expect(existsSync(root)).toBe(false);
        record("cleanup verified");
      } catch (error) {
        failure = String(error);
        throw error;
      } finally {
        await fs.writeFile(
          path.join(evidence, `${scenario}.json`),
          JSON.stringify({
            scenario,
            status: info.status,
            root,
            socketPath,
            serverPid: server?.pid,
            brokerPid: broker?.pid,
            pending: operations.pending.size,
            events: operations.events,
            failure,
          }),
        );
      }
    },
  });
  return { test, record, baseUrl: () => baseUrl };
}

async function waitUntilCancelled(
  operations: TerminalRecoveryOperations,
  record: (phase: string) => void,
) {
  try {
    await delay(60_000, undefined, { signal: operations.signal });
  } finally {
    await delay(75);
    record("operation finally settled");
  }
}

const host = deadlineProbe("host-deadline");
host.test(
  "host await keeps its deadline failure after cancellation settles",
  async ({ recoveryOperations }) => {
    await recoveryOperations.run("host await", async () => {
      host.record("body waiting");
      host.test.info().setTimeout(1);
      await waitUntilCancelled(recoveryOperations, host.record);
      host.record("late body success");
    });
  },
);

const page = deadlineProbe("page-deadline");
page.test(
  "page wait settles before its real resources stop",
  async ({ page: browserPage, recoveryOperations }) => {
    await recoveryOperations.run("page wait", async () => {
      try {
        await browserPage.goto(page.baseUrl());
        page.record("body waiting");
        page.test.info().setTimeout(1);
        await browserPage.waitForFunction(() => false);
        page.record("late body success");
      } finally {
        await delay(75);
        page.record("operation finally settled");
      }
    });
  },
);

const startup = deadlineProbe("startup-deadline");
startup.test("startup deadline cancels setup before use", async () => {
  startup.record("late body success");
});

const budget = deadlineProbe("startup-budget");
budget.test(
  "fixture startup does not consume the recovery body budget",
  async ({ recoveryOperations }, info: TestInfo) => {
    info.setTimeout(2_000);
    expect(info.timeout).toBe(2_000);
    await recoveryOperations.run("body completed", async () => {
      budget.record("body completed");
    });
  },
);

import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { requestReleaseHost } from "../host.mjs";
import { installationLockAddress } from "../installation-lock.mjs";

export async function withStartupChild(scenario, inspect) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cx-startup-"));
  const root = path.join(directory, "installation");
  const socketPath = path.join(directory, "control.sock");
  const child = fork(
    new URL("./host-startup-child.mjs", import.meta.url),
    [directory, scenario],
    {
      execArgv: ["--max-old-space-size=1536"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  let exit;
  let joined = false;
  let failure;
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (bytes) => {
      output += bytes.toString("utf8");
      if (Buffer.byteLength(output) > 65536) {
        output = output.slice(0, 65536);
        failure = new Error(
          "Control-host startup child exceeded its output bound.",
        );
        child.kill("SIGKILL");
      }
    });
  child.once("error", (error) => {
    failure = error;
  });
  child.once("exit", (code, signal) => {
    exit = { code, signal };
  });
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      joined = true;
      resolve({ code, signal });
    });
  });
  let timer;
  const completion = Promise.race([
    closed,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Child close was not joined; retain ${directory}.`));
      }, 25_000);
    }),
  ]);
  async function childReport() {
    const message = await Promise.race([
      once(child, "message").then(([message]) => message),
      completion.then(() => {
        throw new Error(`Startup child closed before its report: ${output}`, {
          cause: failure,
        });
      }),
    ]);
    expect(message.managerCalls).toEqual([]);
    expect(message.placementMode).toBe("modeled");
    expect(message.placementCalls).toBeGreaterThan(0);
    return message;
  }
  function childSend(command) {
    return new Promise((resolve, reject) => {
      child.send(command, (error) => (error ? reject(error) : resolve()));
    });
  }
  async function childCommand(command) {
    expect([
      "finish",
      "trace",
      "move-channel",
      "second-host",
      "hold-channel",
      "wait-concurrent",
      "release-channel",
    ]).toContain(command);
    const [message] = await Promise.all([childReport(), childSend(command)]);
    expect(message.type).toBe(command);
    return message;
  }
  try {
    const message = await childReport();
    try {
      await inspect({
        child,
        directory,
        root,
        socketPath,
        message,
        command: childCommand,
        request: (method, url, body) =>
          requestReleaseHost(socketPath, method, url, body),
      });
    } finally {
      if (message.type === "ready" && !joined) await childSend("stop");
      await completion;
    }
    expect(failure, output).toBeUndefined();
    expect(exit, output).toEqual({ code: 0, signal: null });
    expect(await closed, output).toEqual(exit);
    await expect(fs.lstat(socketPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const probe = net.createConnection(
      installationLockAddress(message.allocation.root),
    );
    try {
      await expect(once(probe, "connect")).rejects.toMatchObject({
        code: "ECONNREFUSED",
      });
    } finally {
      probe.destroy();
    }
  } finally {
    if (!joined) child.kill("SIGKILL");
    try {
      await completion;
    } finally {
      clearTimeout(timer);
    }
    expect(joined, `Child close was not joined; retain ${directory}.`).toBe(
      true,
    );
    expect(
      exit,
      `Child exit was not joined; retain ${directory}.`,
    ).toBeDefined();
    await fs.rm(directory, { recursive: true });
    await expect(fs.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  }
}

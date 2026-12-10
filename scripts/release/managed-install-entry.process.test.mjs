import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("the actual installer refuses standalone startup before reading trust or allocating an installation", async () => {
  const entry = fileURLToPath(new URL("./managed-install-entry.mjs", import.meta.url));
  const result = await promisify(execFile)(process.execPath, [entry, "/cloudx-no-such-startup.json"], {
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC" }, timeout: 5000, maxBuffer: 16384,
  }).then(() => { throw Error("Standalone managed installation unexpectedly succeeded."); }, error => error);
  expect(result.code).toBe(1);
  expect(result.killed).toBe(false);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Original managed installation stopped; retain its attempt and all possibly-live roots.");
  expect(result.stderr).toContain("original notification endpoint, without caller arguments or replay");
  expect(result.stderr).not.toMatch(/ENOENT|ERR_DLOPEN|undefined symbol/);
});

it.each(["prepared", "delegation-failure", "false-prepared", "foreign-reference"])("the actual CLI joins %s before retiring its own process", async mode => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-installer-retirement-"));
  const evidence = path.join(directory, "unknown-evidence");
  await fs.writeFile(evidence, "Retain unknown work.", { mode: 0o600 });
  const child = spawn(process.execPath, ["--max-old-space-size=1536", "--experimental-vm-modules",
    fileURLToPath(new URL("./fixtures/managed-installer-retirement-child.mjs", import.meta.url)), directory, mode], {
    stdio: ["ignore", "pipe", "pipe", "ipc"], env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC" },
  });
  const frames = [], waiters = new Map();
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; if (stdout.length > 16384) child.kill("SIGKILL"); });
  child.stderr.on("data", bytes => { stderr += bytes; if (stderr.length > 16384) child.kill("SIGKILL"); });
  child.on("message", message => { frames.push(message); waiters.get(message.type)?.(message); });
  const finished = new Promise((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 4000);
  const frame = async type => frames.find(message => message.type === type) ?? Promise.race([
    new Promise(resolve => waiters.set(type, resolve)),
    finished.then(result => { throw Error(`A retired before ${type}: ${JSON.stringify(result)}\n${stderr}`); }),
  ]);
  const send = message => new Promise((resolve, reject) => child.send(message, error => error ? reject(error) : resolve()));
  try {
    const awaiting = await frame("fixture-awaiting-prepared");
    expect(awaiting).toMatchObject({ pid: child.pid, listening: true,
      trace: ["inert-listener-live", "dispatch-original-child-model", "delegate-awaiting-prepared-model"] });
    await send({ type: "fixture-check-pending" });
    expect(await frame("fixture-still-pending")).toMatchObject({ listening: true });
    expect(child.exitCode).toBeNull();
    await send({ type: "fixture-release" });
    expect(await finished).toEqual({ code: mode === "prepared" ? 0 : 1, signal: null });
    expect(stdout).toBe("");
    expect((await fs.lstat(path.join(directory, "inert.sock"))).isSocket()).toBe(true);
    expect(await fs.readFile(evidence, "utf8")).toBe("Retain unknown work.");
    expect(stderr).not.toContain("The direct original CLI returned");
    if (mode === "prepared") expect(stderr).not.toContain("Original managed installation stopped");
    else expect(stderr).toContain("Original managed installation stopped; retain its attempt and all possibly-live roots.");
    if (mode === "delegation-failure") expect(stderr).toContain("Inert original delegation failed");
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    try { await finished; } finally { await fs.rm(directory, { recursive: true, force: true }); }
  }
});

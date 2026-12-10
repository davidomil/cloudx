import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("the actual managed entry refuses standalone execution before custody, native loading or installation", async () => {
  const entry = fileURLToPath(new URL("./managed-bootstrap-entry.mjs", import.meta.url));
  const result = await promisify(execFile)(process.execPath, [entry, "/cloudx-no-such-startup.json"], {
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC" },
    timeout: 5000,
    maxBuffer: 16384,
  }).then(() => { throw Error("Standalone managed startup unexpectedly succeeded."); }, error => error);
  expect(result.code).toBe(1);
  expect(result.killed).toBe(false);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Original managed startup stopped; retain its attempt and all possibly-live roots.");
  expect(result.stderr).toContain("original IPC, without caller arguments or replay");
  expect(result.stderr).not.toMatch(/ENOENT|ERR_DLOPEN|undefined symbol/);
});

it("the actual CLI reports failure to its process manager when final ownership fails after readiness", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-entry-failure-"));
  const evidence = path.join(directory, "unknown-evidence");
  await fs.writeFile(evidence, "Retain unknown work.", { mode: 0o600 });
  const child = spawn(process.execPath, ["--experimental-vm-modules",
    fileURLToPath(new URL("./fixtures/managed-entry-failure-child.mjs", import.meta.url)), path.join(directory, "control.sock")], {
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC" }, stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "", ended = false, timedOut = false;
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => { ended = true; resolve({ code, signal }); });
  });
  const deadline = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 3000);
  child.stderr.on("data", bytes => {
    stderr += bytes;
    if (stderr.length > 16384) child.kill("SIGKILL");
  });
  child.on("message", message => { if (message?.type === "cloudx-managed-host-prepared") child.disconnect(); });
  try {
    expect(await exited).toEqual({ code: 1, signal: null });
    expect(timedOut).toBe(false);
    expect(stderr).toContain("Original managed startup stopped; retain its attempt and all possibly-live roots.");
    expect(stderr).toContain("INERT_FINAL_CHECKPOINT_FAILURE ready=true listening=true");
    expect(await fs.readFile(evidence, "utf8")).toBe("Retain unknown work.");
  } finally {
    clearTimeout(deadline);
    if (!ended) { child.kill("SIGKILL"); await exited; }
    await fs.rm(directory, { recursive: true, force: true });
  }
});

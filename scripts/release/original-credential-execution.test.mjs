import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { OriginalCredentialExecution } from "./original-credential-execution.mjs";

async function observe(mode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-execution-observation-"));
  const child = fork(new URL("./fixtures/credential-execution-child.mjs", import.meta.url), [root, mode],
    { execArgv: ["--max-old-space-size=1536"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const closed = once(child, "close");
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => { output = (output + bytes).slice(-4096); });
  let deadline;
  try {
    const result = await Promise.race([
      once(child, "message").then(([message]) => message),
      closed.then(([code]) => { throw new Error(`Original execution fixture exited ${code}: ${output}`); }),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("Original execution observation deadline.")), 10000); }),
    ]);
    await closed;
    expect(child.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    expect(result.pid).not.toBe(process.pid);
    return result;
  } finally {
    clearTimeout(deadline);
    if (child.connected) child.disconnect();
    if (child.exitCode !== null) await fs.rm(root, { recursive: true, force: true });
  }
}

it("observes the actual retained original execution directory without caller identities", async () => {
  const result = await observe("baseline");
  expect(result.original).toEqual({ device: expect.stringMatching(/^\d+$/), inode: expect.stringMatching(/^\d+$/), uid: process.getuid(), mode: 0o700 });
  expect(result.failure).toBeUndefined();
  expect(Object.keys(result.original).sort()).toEqual(["device", "inode", "mode", "uid"]);
});

it.each(["replacement", "permissions", "linked-parent"])("refuses the %s directory after original reservation", async mode => {
  expect((await observe(mode)).failure).toMatch(/original|directory|changed/i);
});

it("refuses a copied execution prototype before a filesystem observation", async () => {
  await expect(Object.create(OriginalCredentialExecution.prototype).describeDirectory()).rejects.toThrow();
});

it("captures a one-use original private environment without sending its values or content hash", async () => {
  const result = await observe("environment-baseline");
  expect(result.failure).toBeUndefined();
  expect(result.environment).toMatchObject({ kind: "owned-launch-environment-v1", basename: "launch-environment.json", identity: { mode: 0o600, uid: process.getuid() } });
  expect(result.privateValueMatched).toBe(true);
  expect(result.replayRefused).toBe(true);
  expect(JSON.stringify(result)).not.toContain("scoped-private-test-value");
  expect(Object.keys(result.environment).sort()).toEqual(["basename", "identity", "kind"]);
});

it.each(["tamper", "link", "hardlink", "permissions", "invalid"])("retains the original execution after environment %s", async target => {
  const result = await observe(`environment-${target}`);
  expect(result.failure).toBeTruthy();
  expect(JSON.stringify(result)).not.toContain("scoped-private-test-value");
  expect(JSON.stringify(result)).not.toContain("private-fixture-invalid-input");
});

it("refuses forged private environment producers before file access", async () => {
  const forged = Object.create(OriginalCredentialExecution.prototype);
  await expect(forged.captureLaunchEnvironment()).rejects.toThrow();
  await expect(forged.readLaunchEnvironment()).rejects.toThrow();
  await expect(forged.assertLaunchEnvironmentCurrent()).rejects.toThrow();
});

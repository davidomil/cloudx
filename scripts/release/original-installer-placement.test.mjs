import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { expect, it } from "vitest";

it.each([
  "contained", "user-manager", "unchanged-membership", "changed-start", "changed-boot",
  "changed-namespace", "missing-member", "foreign-member", "descendant-group", "nested-scope",
  "inactive-scope", "weak-kill-mode", "no-group-kill", "old-manager", "foreign-manager-namespace",
  "unknown-dispatch", "identity-during-membership", "missing-placement", "placement-lookalike",
  "caller-pid", "duplicate", "custody-drift", "copied-invocation", "original-placement", "existing-root",
  "custody-membership", "custody-namespace", "unknown-reason-undefined", "unknown-reason-false",
  "unknown-reason-zero", "unknown-reason-null",
])("contains the actual original allocator before state creation: %s (modeled manager only)", async scenario => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "installer-placement-"));
  const child = spawn(process.execPath, ["--max-old-space-size=1536", new URL("./fixtures/original-installer-containment-child.mjs", import.meta.url).pathname, directory, scenario], {
    stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin" },
  });
  let joined = false;
  let output = "";
  let error;
  child.once("error", failure => { error = failure; });
  const closed = new Promise(resolve => child.once("close", (code, signal) => {
    joined = true;
    resolve({ code, signal });
  }));
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => {
    output += bytes;
    if (Buffer.byteLength(output) > 65536) child.kill("SIGKILL");
  });
  try {
    expect(await closed, output).toEqual({ code: 0, signal: null });
    expect(error).toBeUndefined();
    expect(output).toContain('"modeledManagerOnly":true');
  } finally {
    if (!joined) child.kill("SIGKILL");
    await closed;
    clearTimeout(timer);
    await fs.rm(directory, { recursive: true });
  }
});

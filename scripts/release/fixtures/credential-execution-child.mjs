import fs from "node:fs/promises";
import path from "node:path";
import { OriginalCredentialExecution } from "../original-credential-execution.mjs";

const [root, mode] = process.argv.slice(2);
async function run() {
try {
  const execution = await OriginalCredentialExecution.reserve(root, {
    bootId: (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    pidNamespace: await fs.readlink("/proc/self/ns/pid"),
  });
  const binding = execution.binding();
  const original = await execution.describeDirectory();
  if (mode.startsWith("environment-")) {
    const file = path.join(binding.directory, "launch-environment.json");
    await fs.writeFile(file, JSON.stringify({ schema: 1, environment: { HOME: root, SOURCE_FIXTURE_SECRET: "scoped-private-test-value" } }), { mode: 0o600, flag: "wx" });
    if (mode === "environment-link") { await fs.rename(file, `${file}.original`); await fs.symlink(`${file}.original`, file); }
    if (mode === "environment-hardlink") await fs.link(file, `${file}.second`);
    if (mode === "environment-permissions") await fs.chmod(file, 0o644);
    if (mode === "environment-invalid") await fs.writeFile(file, "private-fixture-invalid-input");
    let environment, failure, replayRefused = false, privateValueMatched = false;
    try {
      environment = await execution.captureLaunchEnvironment();
      privateValueMatched = (await execution.readLaunchEnvironment()).SOURCE_FIXTURE_SECRET === "scoped-private-test-value";
      if (mode === "environment-tamper") await fs.writeFile(file, JSON.stringify({ schema: 1, environment: { HOME: root } }));
      await execution.assertLaunchEnvironmentCurrent();
      try { await execution.captureLaunchEnvironment(); } catch { replayRefused = true; }
    } catch (error) { failure = error.message; }
    process.send({ binding, original, environment, failure, replayRefused, privateValueMatched, pid: process.pid }, error => {
      if (error) throw error;
      process.disconnect();
    });
    return;
  }
  let failure;
  if (mode === "replacement") {
    await fs.rename(binding.directory, `${binding.directory}.original`);
    await fs.mkdir(binding.directory, { mode: 0o700 });
  }
  if (mode === "permissions") await fs.chmod(binding.directory, 0o750);
  if (mode === "linked-parent") {
    const parent = path.dirname(binding.directory);
    await fs.rename(parent, `${parent}.original`);
    await fs.symlink(`${parent}.original`, parent);
  }
  if (mode !== "baseline") {
    try { await execution.describeDirectory(); }
    catch (error) { failure = error.message; }
  }
  process.send({ binding, original, failure, pid: process.pid }, error => {
    if (error) throw error;
    process.disconnect();
  });
} catch (error) {
  process.send({ error: error.message, pid: process.pid }, failure => {
    if (failure) throw failure;
    process.disconnect();
  });
}
}
await run();

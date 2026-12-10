import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { constants, watch } from "node:fs";
import path from "node:path";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

export function managerFixtureNames(allocationId) {
  assert(typeof allocationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(allocationId), "An exact fixture allocation is required.");
  return { service: `cloudx-native-handoff-${allocationId}.service`, scope: `cloudx-role-lifecycle-${allocationId}.scope` };
}

function message(sender, type) {
  return new Promise((resolve, reject) => {
    const finish = (error, value) => {
      clearTimeout(timer);
      sender.removeListener("message", received);
      sender.removeListener("error", failed);
      sender.removeListener("exit", ended);
      sender.removeListener("disconnect", ended);
      if (error) reject(error); else resolve(value);
    };
    const received = value => {
      if (value?.type === "fixture-failed") finish(Error(value.error));
      else if (value?.type === type) finish(undefined, value);
    };
    const failed = error => finish(error);
    const ended = () => finish(Error("Original fixture child ended before its expected message."));
    const timer = setTimeout(() => finish(Error(`Fixture ${type} deadline exceeded.`)), 30000);
    sender.on("message", received);
    sender.once("error", failed);
    sender.once("exit", ended);
    sender.once("disconnect", ended);
  });
}

function send(sender, value) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Original fixture IPC send deadline exceeded.")), 5000);
    sender.send(value, error => { clearTimeout(timer); if (error) reject(error); else resolve(); });
  });
}

export async function readManagerResultFile(file) {
  let handle;
  try { handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  const errors = [];
  let result;
  try {
    const info = await handle.stat({ bigint: true });
    assert(info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid()) && info.size <= 65536n, "Fixture result must remain bounded and owned.");
    const bytes = Buffer.alloc(Number(info.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    const current = await handle.stat({ bigint: true });
    const named = await fs.lstat(file, { bigint: true });
    assert(BigInt(length) === info.size && ["dev", "ino", "uid", "mode", "nlink", "size", "mtimeNs", "ctimeNs"]
      .every(key => info[key] === current[key] && current[key] === named[key]), "Fixture result changed during its bounded read.");
    result = JSON.parse(bytes.subarray(0, length).toString("utf8"));
  } catch (error) { errors.push(error); }
  try { await handle.close(); } catch (error) { errors.push(error); }
  if (errors.length > 1) throw new AggregateError(errors, "Reading the original fixture result and closing its handle both failed.", { cause: errors[0] });
  if (errors.length) throw errors[0];
  return result;
}

async function readResult(directory) {
  return new Promise((resolve, reject) => {
    let reading = false, finished = false;
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      observer.close();
      if (error) reject(error); else resolve(result);
    };
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const result = await readManagerResultFile(path.join(directory, "result.json"));
        if (result !== undefined) finish(undefined, result);
      } catch (error) { finish(error); }
      finally { reading = false; }
    };
    const observer = watch(directory, (_event, name) => { if (name === "result.json") void read(); });
    observer.once("error", error => finish(error));
    const timer = setTimeout(() => finish(Error("Final fixture result deadline exceeded.")), 15000);
    void read();
  });
}

async function run(mode, directory, allocationId) {
  assert(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
    process.getuid() > 0 && process.getuid() === process.geteuid() && process.versions.node === "22.23.1",
  "The native manager fixture runs only as its disposable GitHub-hosted user.");
  const release = await fs.readFile(await fs.realpath("/etc/os-release"), "utf8");
  assert(/^ID=ubuntu$/m.test(release) && /^VERSION_ID="26\.04"$/m.test(release), "The fixture requires actual Ubuntu26.04.");
  assert(directory === "/home/cloudx-manager-ci/smoke" && await fs.realpath(directory) === directory &&
    (await fs.lstat(directory)).uid === process.getuid(), "The original disposable fixture directory is required.");
  const names = managerFixtureNames(allocationId);
  if (mode === "read-result") { process.stdout.write(JSON.stringify(await readResult(directory))); return; }
  const native = createRequire(import.meta.url)(path.join(directory, "managed-host-bridge.node"));
  assert(native.contract === "cloudx-managed-host-bridge-v2", "The actual coordinated native contract is required.");
  const fixture = fileURLToPath(import.meta.url);
  if (mode === "coordinator") {
    const initial = native.observeService();
    assert(initial.unit.id === names.service && initial.unit.mainPID === process.pid && initial.unit.notifyAccess === "all", "The actual coordinator must start as MainPID.");
    const child = fork(fixture, ["host", directory, allocationId], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const prepared = await message(child, "host-prepared");
    const afterClaim = native.observeService();
    assert(prepared.restricted.self.pid === child.pid && prepared.restricted.self.parentPID === process.pid &&
      afterClaim.unit.mainPID === child.pid && afterClaim.unit.notifyAccess === "main" &&
      afterClaim.unit.invocationId === initial.unit.invocationId, "The original child MainPID/notification handoff was not observed independently.");
    await fs.writeFile(path.join(directory, "coordinator.json"), JSON.stringify({ initial, afterClaim }), { flag: "wx", mode: 0o600 });
    process.exit(0);
  }
  if (mode === "role") {
    assert(process.connected, "The original role IPC is required.");
    const before = native.placeSelfScope({ allocationId, role: "lifecycle" });
    const request = message(process, "observe-role");
    await send(process, { type: "role-placed", before });
    await request;
    const after = native.observeSelfScope();
    await send(process, { type: "role-observed", after });
    setInterval(() => {}, 1000);
    return;
  }
  assert(mode === "host" && process.connected, "The fixed host child and original IPC are required.");
  const disconnected = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Original coordinator retirement deadline exceeded.")), 30000);
    process.once("disconnect", () => { clearTimeout(timer); resolve(); });
  });
  void disconnected.catch(() => {});
  native.claimMain();
  const restricted = native.restrictNotifications();
  const role = fork(fixture, ["role", directory, allocationId], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const placed = await message(role, "role-placed");
  assert(placed.before.self.pid === role.pid && placed.before.self.parentPID === process.pid && placed.before.scope.unit === names.scope,
    "The original role child was not independently matched to its native scope.");
  await send(process, { type: "host-prepared", restricted });
  await disconnected;
  const retired = await native.waitParentRetirement();
  assert(retired.self.parentPID === retired.manager.pid && retired.unit.mainPID === process.pid &&
    retired.unit.notifyAccess === "main" && retired.unit.activeState === "activating" && retired.unit.subState === "start",
  "The original retained coordinator pidfd must join actual retirement before readiness.");
  const ready = native.ready();
  assert(ready.self.parentPID === ready.manager.pid && ready.unit.mainPID === process.pid &&
    ready.unit.notifyAccess === "main" && ready.unit.activeState === "active" && ready.unit.subState === "running",
  "Final readiness requires actual manager reparenting and activation.");
  const observed = message(role, "role-observed");
  await send(role, { type: "observe-role" });
  const after = (await observed).after;
  const coordinator = JSON.parse(await fs.readFile(path.join(directory, "coordinator.json"), "utf8"));
  const result = { schema: 1, kind: "native-manager-fixture-not-production-authority", allocationId,
    coordinator, host: { restricted, retired, ready }, role: { before: placed.before, after } };
  await fs.writeFile(path.join(directory, "result.tmp"), JSON.stringify(result), { flag: "wx", mode: 0o600 });
  await fs.rename(path.join(directory, "result.tmp"), path.join(directory, "result.json"));
  setInterval(() => {}, 1000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(...process.argv.slice(2)); }
  catch (error) {
    if (process.connected) {
      try { await send(process, { type: "fixture-failed", error: String(error.message).slice(0, 4096) }); }
      catch (delivery) { error = new AggregateError([error, delivery], "The fixture failed and its failure notification was not delivered."); }
    }
    console.error(String(error.message).slice(0, 4096));
    process.exitCode = 1;
  }
}

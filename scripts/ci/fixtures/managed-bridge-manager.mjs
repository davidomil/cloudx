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

const managerProcessPhases = ["manager-ns-pid", "manager-ns-mnt", "manager-ns-net", "manager-executable", "manager-stat-open", "manager-stat-read"];
let admittedFixture;

export function managerDiagnosticError(error, depth = 0) {
  const result = { message: String(error?.message ?? error).slice(0, 2048) };
  for (const key of ["name", "code", "errno", "syscall", "phase"])
    if (["string", "number"].includes(typeof error?.[key])) result[key] = typeof error[key] === "string" ? error[key].slice(0, 256) : error[key];
  if (error?.busOwner && Number.isSafeInteger(error.busOwner.pid) && Number.isSafeInteger(error.busOwner.uid) && typeof error.busOwner.uniqueName === "string")
    result.busOwner = { pid: error.busOwner.pid, uid: error.busOwner.uid, uniqueName: error.busOwner.uniqueName.slice(0, 255) };
  if (error instanceof AggregateError && depth < 3)
    result.errors = error.errors.slice(0, 8).map(value => managerDiagnosticError(value, depth + 1));
  return result;
}

async function boundedProcText(file, io) {
  const handle = await io.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const errors = [];
  let result;
  try {
    const bytes = Buffer.alloc(16384);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    result = { text: bytes.subarray(0, length).toString("utf8"), bytesRead: length, complete: length < bytes.length };
  } catch (error) { errors.push(error); }
  try { await handle.close(); } catch (error) { errors.push(error); }
  if (errors.length > 1) throw new AggregateError(errors, "Original proc read and handle close failed.", { cause: errors[0] });
  if (errors.length) throw errors[0];
  return result;
}

function assertManagerDiagnostic(value, allocationId) {
  managerFixtureNames(allocationId);
  const busOwner = value?.busOwner;
  assert(managerProcessPhases.includes(value?.phase) && Number.isSafeInteger(value?.errno) && value.errno > 0 &&
    busOwner && Object.keys(busOwner).sort().join(",") === "pid,uid,uniqueName" &&
    Number.isSafeInteger(busOwner.pid) && busOwner.pid > 1 && busOwner.uid === process.getuid() && busOwner.uid > 0 &&
    typeof busOwner.uniqueName === "string" && /^:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(busOwner.uniqueName) && busOwner.uniqueName.length <= 255,
  "The existing native error must retain its authenticated non-root bus owner and proc phase, not a qualified manager identity.");
}

export async function collectManagerProcessFailure(error, allocationId, io = fs) {
  assertManagerDiagnostic(error, allocationId);
  const diagnosticErrors = [];
  const capture = async (read, operation) => {
    try { return { value: await operation() }; }
    catch (error) {
      const failure = managerDiagnosticError(error);
      diagnosticErrors.push({ read, error: failure });
      return { error: failure };
    }
  };
  const status = async file => {
    const { text, ...extent } = await boundedProcText(file, io);
    const lines = text.split("\n");
    if (!extent.complete) lines.pop();
    return { ...extent, fields: Object.fromEntries(lines
      .filter(line => /^(?:Pid|PPid|Tgid|NSpid|Uid|Gid|Groups|CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs|Seccomp|Seccomp_filters|CoreDumping):/.test(line))
      .map(line => { const delimiter = line.indexOf(":"); return [line.slice(0, delimiter), line.slice(delimiter + 1).trim()]; })) };
  };
  const managerRoot = `/proc/${error.busOwner.pid}`;
  const result = { schema: 1, kind: "manager-process-diagnostic-not-authority", allocationId,
    observedAt: new Date().toISOString(), phase: error.phase, errno: error.errno, busOwner: { ...error.busOwner },
    error: managerDiagnosticError(error), self: { pid: process.pid, parentPID: process.ppid, uid: process.getuid(),
      euid: process.geteuid(), gid: process.getgid(), egid: process.getegid() }, diagnosticErrors };
  result.status = { self: await capture("self-status", () => status("/proc/self/status")),
    manager: await capture("manager-status", () => status(`${managerRoot}/status`)) };
  result.labels = { self: await capture("self-label", () => boundedProcText("/proc/self/attr/current", io)),
    manager: await capture("manager-label", () => boundedProcText(`${managerRoot}/attr/current`, io)) };
  result.procMounts = await capture("self-proc-mounts", async () => {
    const value = await boundedProcText("/proc/self/mountinfo", io);
    const lines = value.text.split("\n");
    if (!value.complete) lines.pop();
    return { ...value, text: lines.filter(line => / - proc /.test(line)).join("\n") };
  });
  result.proc = {};
  for (const [name, suffix] of [["directory", ""], ["status", "/status"], ["namespaces", "/ns"], ["pidNamespace", "/ns/pid"], ["executable", "/exe"]]) {
    result.proc[name] = await capture(`manager-${name}-lstat`, async () => {
      const info = await io.lstat(managerRoot + suffix, { bigint: true });
      return { device: String(info.dev), inode: String(info.ino), uid: Number(info.uid), gid: Number(info.gid),
        mode: Number(info.mode), kind: info.isSymbolicLink() ? "link" : info.isDirectory() ? "directory" : "other" };
    });
  }
  return result;
}

export async function writeManagerProcessFailure(directory, value, original, io = fs) {
  const current = await io.lstat(directory, { bigint: true });
  assert(original && current.isDirectory() && await io.realpath(directory) === directory &&
    current.uid === BigInt(process.getuid()) && (current.mode & 0o777n) === 0o700n &&
    ["dev", "ino", "uid", "mode"].every(key => current[key] === original[key]), "The original private fixture directory changed; retain failure metadata.");
  const bytes = Buffer.from(JSON.stringify(value));
  assert(bytes.length <= 65536, "The original failure metadata must remain bounded.");
  const handle = await io.open(path.join(directory, "failure.json"),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const errors = [];
  try { await handle.writeFile(bytes); } catch (error) { errors.push(error); }
  try { await handle.close(); } catch (error) { errors.push(error); }
  if (errors.length > 1) throw new AggregateError(errors, "Original failure metadata write and close failed.", { cause: errors[0] });
  if (errors.length) throw errors[0];
}

export async function readManagerProcessFailure(directory, allocationId) {
  const value = await readManagerResultFile(path.join(directory, "failure.json"), false);
  assert(value?.schema === 1 && value.kind === "manager-process-diagnostic-not-authority" && value.allocationId === allocationId,
    "The original failure allocation and diagnostic schema are required.");
  assertManagerDiagnostic(value, allocationId);
  assert(value.self?.uid === process.getuid() && Number.isSafeInteger(value.self.pid) && value.self.pid > 1,
    "The original failed caller identity is required; diagnostics are not native acceptance.");
  return value;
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

export async function readManagerResultFile(file, missingIsPending = true) {
  let handle;
  try { handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (missingIsPending && error.code === "ENOENT") return; throw error; }
  const errors = [];
  let result;
  try {
    const info = await handle.stat({ bigint: true });
    assert(info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid()) && (info.mode & 0o777n) === 0o600n && info.size <= 65536n, "Fixture result must remain bounded, private and owned.");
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
  admittedFixture = { directory, allocationId, mode, original: await fs.lstat(directory, { bigint: true }) };
  const names = managerFixtureNames(allocationId);
  if (mode === "read-result") { process.stdout.write(JSON.stringify(await readResult(directory))); return; }
  if (mode === "read-failure") { process.stdout.write(JSON.stringify(await readManagerProcessFailure(directory, allocationId))); return; }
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
    if (admittedFixture?.mode === "coordinator" && error.busOwner) {
      try {
        const failure = await collectManagerProcessFailure(error, admittedFixture.allocationId);
        await writeManagerProcessFailure(admittedFixture.directory, failure, admittedFixture.original);
      } catch (diagnostic) { error = new AggregateError([error, diagnostic], "Original fixture failure and diagnostic collection failed.", { cause: error }); }
    }
    if (process.connected) {
      try { await send(process, { type: "fixture-failed", error: String(error.message).slice(0, 4096) }); }
      catch (delivery) { error = new AggregateError([error, delivery], "The fixture failed and its failure notification was not delivered."); }
    }
    console.error(JSON.stringify(managerDiagnosticError(error)));
    process.exitCode = 1;
  }
}

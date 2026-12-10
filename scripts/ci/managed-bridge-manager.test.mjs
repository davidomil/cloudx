import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseDocument } from "yaml";

const allocationId = "12345678-1234-4234-8234-123456789abc";
const runner = () => import("./managed-bridge-manager.mjs");

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("derives only the two exact disposable fixture unit names", async () => {
  const { managerFixtureNames } = await runner();
  expect(managerFixtureNames(allocationId)).toEqual({
    service: `cloudx-native-handoff-${allocationId}.service`,
    scope: `cloudx-role-lifecycle-${allocationId}.scope`,
  });
});

it("retains the bounded original command exit, signal and output instead of hiding setup failures", async () => {
  const { managerCommandFailure } = await runner();
  const failure = Object.assign(Error("bounded failure"), { code: 7, signal: "SIGTERM", killed: true,
    stdout: "o".repeat(9000), stderr: "e".repeat(9000) });
  expect(managerCommandFailure(failure)).toEqual({ message: "bounded failure", code: 7, signal: "SIGTERM", killed: true,
    stdout: "o".repeat(8192), stderr: "e".repeat(8192) });
  expect(managerCommandFailure(Error("No command facts."))).toEqual({ message: "No command facts.", code: null,
    signal: null, killed: false, stdout: null, stderr: null });
});

it("closes the original noninteractive command input instead of waiting for an unused open pipe", async () => {
  const { command } = await runner();
  const result = await command(process.execPath, ["-e",
    'process.stdin.resume(); process.stdin.once("end", () => process.stdout.write("input-closed"));'], 5000);
  expect(result.stdout).toBe("input-closed");
}, 10000);

it("preserves the original spawn failure when there is no child input handle", async () => {
  const { command } = await runner();
  await expect(command(path.join(os.tmpdir(), "cloudx-absent-command", "not-installed"), [], 1000))
    .rejects.toMatchObject({ code: "ENOENT" });
});

it("selects only the explicit empty test skeleton rather than copying ambient hosted tools", async () => {
  const { managerUserCreationArgs } = await runner();
  expect(managerUserCreationArgs("/private/manager-evidence/empty-skeleton")).toEqual([
    "--create-home", "--skel", "/private/manager-evidence/empty-skeleton", "--shell", "/bin/bash", "cloudx-manager-ci"]);
  expect(() => managerUserCreationArgs("/etc/skel")).toThrow();
});

it("creates its original empty skeleton exclusively without copying any adjacent state", async () => {
  const { createEmptyManagerSkeleton } = await runner();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "manager-empty-skeleton-"));
  try {
    const skeleton = await createEmptyManagerSkeleton(directory);
    expect(skeleton).toBe(path.join(directory, "empty-skeleton"));
    expect(await fs.readdir(skeleton)).toEqual([]);
    expect((await fs.lstat(skeleton)).mode & 0o777).toBe(0o700);
    await expect(createEmptyManagerSkeleton(directory)).rejects.toMatchObject({ code: "EEXIST" });
  } finally { await fs.rm(directory, { recursive: true }); }
});

it("refuses a preexisting skeleton containing unowned test input instead of adopting it", async () => {
  const { createEmptyManagerSkeleton } = await runner();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "manager-existing-skeleton-"));
  const skeleton = path.join(directory, "empty-skeleton");
  await fs.mkdir(skeleton);
  await fs.writeFile(path.join(skeleton, "retained.txt"), "keep");
  try {
    await expect(createEmptyManagerSkeleton(directory)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(path.join(skeleton, "retained.txt"), "utf8")).toBe("keep");
  } finally { await fs.rm(directory, { recursive: true }); }
});

it("starts the original fresh user manager with UID-correct environment after PAM without replacing its manager protocol", async () => {
  const { managerEnvironmentProfile } = await runner();
  const value = managerEnvironmentProfile(1002);
  expect(value.directory).toBe("/run/systemd/system/user@1002.service.d");
  expect(value.file).toBe(`${value.directory}/90-cloudx-disposable-environment.conf`);
  expect(value.generators).toBe("/run/cloudx-manager-ci-1002-environment-generators");
  expect(value.content).toBe("[Service]\nExecStart=\nExecStart=/usr/bin/env -i " +
    "HOME=/home/cloudx-manager-ci USER=cloudx-manager-ci LOGNAME=cloudx-manager-ci SHELL=/bin/bash PATH=/usr/bin:/bin " +
    "XDG_RUNTIME_DIR=/run/user/1002 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1002/bus " +
    `SYSTEMD_ENVIRONMENT_GENERATOR_PATH=${value.generators} ` +
    "NOTIFY_SOCKET=${NOTIFY_SOCKET} INVOCATION_ID=${INVOCATION_ID} SYSTEMD_EXEC_PID=${SYSTEMD_EXEC_PID} JOURNAL_STREAM=${JOURNAL_STREAM} " +
    "/usr/lib/systemd/systemd --user\n");
  expect(value.content).not.toMatch(/PAMName=|User=|Type=|NotifyAccess=|KillMode=|--no-block|\/home\/runner|\/run\/user\/1001/);
});

it.each([0, -1, 1000, 1001.5, "1002", Number.MAX_SAFE_INTEGER + 1])("refuses an invalid fresh manager UID %j", async uid => {
  const { managerEnvironmentProfile } = await runner();
  expect(() => managerEnvironmentProfile(uid)).toThrow(/UID/);
});

it("checks actual manager environment independently rather than claiming native acceptance from supplied flags", async () => {
  const { assertManagerEnvironment } = await runner();
  const selected = { HOME: "/home/cloudx-manager-ci", USER: "cloudx-manager-ci", LOGNAME: "cloudx-manager-ci",
    XDG_RUNTIME_DIR: "/run/user/1002", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1002/bus" };
  expect(assertManagerEnvironment(selected, 1002)).toBeUndefined();
  expect(() => assertManagerEnvironment({ ...selected, HOME: "/home/runner" }, 1002)).toThrow();
  expect(() => assertManagerEnvironment({ ...selected, XDG_RUNTIME_DIR: "/run/user/1001" }, 1002)).toThrow();
  expect(() => assertManagerEnvironment({ ...selected, DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1001/bus" }, 1002)).toThrow();
  expect(() => assertManagerEnvironment({ ...selected, USER: "runner" }, 1002)).toThrow();
});

it.each([true, false])("requires the original root-owned runtime profile identity before cleanup, directory=%s", async directory => {
  const { assertOriginalManagerProfilePath } = await runner();
  const original = { dev: 2n, ino: 3n, uid: 0n, mode: directory ? 0o40755n : 0o100444n,
    isDirectory: () => directory, isFile: () => !directory };
  expect(assertOriginalManagerProfilePath(original, original, directory)).toBeUndefined();
  for (const change of [{ dev: 4n }, { ino: 4n }, { uid: 1002n }, { mode: original.mode | 0o022n },
    { isDirectory: () => false, isFile: () => false }])
    expect(() => assertOriginalManagerProfilePath({ ...original, ...change }, original, directory)).toThrow(/original/);
});

it.each(["", "../other", "a.scope", "0", allocationId + "\n"])("refuses caller unit or malformed allocation %j", async value => {
  const { managerFixtureNames } = await runner();
  expect(() => managerFixtureNames(value)).toThrow(/allocation/);
});

it("starts exactly the qualified notify/main service with bounded resources and no environment expansion", async () => {
  const { managerServiceArgs } = await runner();
  const args = managerServiceArgs({ allocationId, executable: "/sdk/bin/node", fixture: "/home/cloudx-manager-ci/smoke/fixture.mjs", directory: "/home/cloudx-manager-ci/smoke", uid: 1002 });
  expect(args).toEqual([
    "--user", `--unit=cloudx-native-handoff-${allocationId}.service`, "--expand-environment=no",
    "--property=Requires=dbus.service", "--property=After=dbus.service",
    "--property=Type=notify", "--property=ExitType=main", "--property=NotifyAccess=all",
    "--property=Restart=no", "--property=KillMode=control-group", "--property=SendSIGKILL=yes",
    "--property=TimeoutStartSec=45", "--property=TimeoutStopSec=10", "--property=RuntimeMaxSec=90",
    "--property=MemoryMax=256M", "--property=TasksMax=32", "--property=CPUQuota=100%",
    "--setenv=GITHUB_ACTIONS=true", "--setenv=RUNNER_ENVIRONMENT=github-hosted",
    "--setenv=XDG_RUNTIME_DIR=/run/user/1002", "--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1002/bus",
    "/sdk/bin/node", "/home/cloudx-manager-ci/smoke/fixture.mjs", "coordinator", "/home/cloudx-manager-ci/smoke", allocationId,
  ]);
  expect(args.some(value => /--scope|PIDs=|MAINPID=|--no-block|--wait/.test(value))).toBe(false);
});

it("requires one actual non-activating manager-bus version response before native admission", async () => {
  const { assertManagerBusVersion } = await runner();
  expect(assertManagerBusVersion('s "259"\n')).toBeUndefined();
  expect(assertManagerBusVersion('s "259.4-1ubuntu1"\n')).toBeUndefined();
  for (const value of ['s "258"\n', 's "not-a-version"\n', 'u 259\n', 's "259"\nforeign', undefined])
    expect(() => assertManagerBusVersion(value)).toThrow(/manager.*bus|bus.*manager/);
});

it.each([
  { executable: "node" }, { fixture: "relative.mjs" }, { directory: "/tmp/../foreign" },
  { uid: 0 }, { uid: -1 }, { allocationId: "foreign.service" },
])("refuses an invalid managed fixture launch before dispatch: %j", async change => {
  const { managerServiceArgs } = await runner();
  expect(() => managerServiceArgs({ allocationId, executable: "/sdk/bin/node", fixture: "/home/cloudx-manager-ci/smoke/fixture.mjs", directory: "/home/cloudx-manager-ci/smoke", uid: 1002, ...change })).toThrow();
});

it("refuses local execution before creating output or invoking a manager", async () => {
  vi.stubEnv("GITHUB_ACTIONS", "false");
  const directory = path.join(os.tmpdir(), `must-not-create-manager-smoke-${process.pid}`);
  const { runManagedBridgeManagerSmoke } = await runner();
  await expect(runManagedBridgeManagerSmoke(directory)).rejects.toThrow(/disposable GitHub-hosted/);
  await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
});

function modeledObservations() {
  const names = { service: `cloudx-native-handoff-${allocationId}.service`, scope: `cloudx-role-lifecycle-${allocationId}.scope` };
  const manager = { pid: 42, uid: 1002, uniqueName: ":1.2", version: "259", startTime: "50", executable: "/usr/lib/systemd/systemd" };
  const serviceGroup = `/user.slice/user-1002.slice/user@1002.service/app.slice/${names.service}`;
  const scopeGroup = `/user.slice/user-1002.slice/user@1002.service/app.slice/${names.scope}`;
  const self = (pid, parentPID, controlGroup) => ({ pid, parentPID, controlGroup, uid: 1002, bootId: allocationId,
    startTime: String(pid), executable: "/sdk/bin/node", pidNamespace: "pid:[1]", mountNamespace: "mnt:[2]", networkNamespace: "net:[3]" });
  const unit = { id: names.service, invocationId: "a".repeat(32), controlGroup: serviceGroup, activeState: "activating", subState: "start", notifyAccess: "all", mainPID: 100 };
  const initial = { self: self(100, 42, serviceGroup), manager, unit };
  const afterClaim = { self: self(100, 42, serviceGroup), manager, unit: { ...unit, notifyAccess: "main", mainPID: 101 } };
  const restricted = { self: self(101, 100, serviceGroup), manager, unit: { ...unit, notifyAccess: "main", mainPID: 101 } };
  const retired = { ...restricted, self: self(101, 42, serviceGroup) };
  const ready = { self: self(101, 42, serviceGroup), manager, unit: { ...restricted.unit, activeState: "active", subState: "running" } };
  const role = { self: self(102, 101, scopeGroup), manager,
    origin: { unit: names.service, invocationId: unit.invocationId, controlGroup: serviceGroup, parentPID: 101, parentStartTime: "101" },
    scope: { unit: names.scope, invocationId: "b".repeat(32), controlGroup: scopeGroup, activeState: "active", subState: "running", killMode: "control-group", sendSIGKILL: true, device: "2", inode: "3" } };
  const result = structuredClone({ schema: 1, kind: "native-manager-fixture-not-production-authority", allocationId,
    coordinator: { initial, afterClaim }, host: { restricted, retired, ready }, role: { before: role, after: role } });
  return { result, service: { Id: names.service, ActiveState: "active", SubState: "running", Type: "notify", ExitType: "main", NotifyAccess: "main", MainPID: "101", InvocationID: unit.invocationId, ControlGroup: serviceGroup, Restart: "no", KillMode: "control-group", SendSIGKILL: "yes" },
    scope: { Id: names.scope, ActiveState: "active", SubState: "running", InvocationID: role.scope.invocationId, ControlGroup: scopeGroup, KillMode: "control-group", SendSIGKILL: "yes" }, directory: { dev: 2n, ino: 3n } };
}

it("checks modeled CI observations without creating a production runtime authority", async () => {
  const { assertManagerObservations } = await runner();
  const value = modeledObservations();
  expect(assertManagerObservations(value.result, allocationId, 1002, value.service, value.scope, value.directory)).toBeUndefined();
});

it.each([
  ["premature readiness", value => { value.result.host.ready.unit.activeState = "activating"; }],
  ["unretired parent", value => { value.result.host.ready.self.parentPID = 100; }],
  ["unjoined parent before READY", value => { value.result.host.retired.self.parentPID = 100; }],
  ["invented readiness before retirement", value => { value.result.host.retired.unit.activeState = "active"; }],
  ["changed birth after retirement", value => { value.result.host.retired.self.startTime = "foreign"; }],
  ["changed host birth", value => { value.result.host.ready.self.startTime = "foreign"; }],
  ["foreign manager", value => { value.result.host.ready.manager = { ...value.result.host.ready.manager, uniqueName: ":1.9" }; }],
  ["foreign invocation", value => { value.result.host.restricted.unit.invocationId = "c".repeat(32); }],
  ["wrong original parent", value => { value.result.host.restricted.self.parentPID = 99; }],
  ["foreign role parent", value => { value.result.role.before.self.parentPID = 99; }],
  ["foreign role UID", value => { value.result.role.before.self.uid = 0; }],
  ["independent MainPID mismatch", value => { value.service.MainPID = "999"; }],
  ["independent notification mismatch", value => { value.service.NotifyAccess = "all"; }],
  ["scope policy mismatch", value => { value.scope.KillMode = "process"; }],
  ["scope inode reuse", value => { value.directory.ino = 4n; }],
  ["host UID drift", value => { value.result.host.ready.self.uid = 0; }],
  ["host namespace drift", value => { value.result.host.ready.self.pidNamespace = "pid:[9]"; }],
  ["jointly foreign C UID", value => { value.result.host.restricted.self.uid = 0; value.result.host.ready.self.uid = 0; }],
  ["jointly foreign C mount namespace", value => { value.result.host.restricted.self.mountNamespace = "mnt:[999]"; value.result.host.ready.self.mountNamespace = "mnt:[999]"; }],
  ["role origin mismatch", value => { value.result.role.before.origin.unit = "foreign.service"; }],
])("rejects modeled %s instead of reporting manager success", async (_name, change) => {
  const { assertManagerObservations } = await runner();
  const value = modeledObservations();
  change(value);
  expect(() => assertManagerObservations(value.result, allocationId, 1002, value.service, value.scope, value.directory)).toThrow();
});

it.each([false, true])("waits for the original result handle close and preserves read failure=%s", async invalidJson => {
  const { readManagerResultFile } = await import("./fixtures/managed-bridge-manager.mjs");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "manager-result-close-"));
  const file = path.join(directory, "result.json");
  await fs.writeFile(file, invalidJson ? "invalid JSON" : '{"kind":"inert-result"}', { mode: 0o600 });
  const originalOpen = fs.open.bind(fs);
  const closeFailure = Error("Original handle close failed.");
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await originalOpen(...args);
    return {
      stat: handle.stat.bind(handle), read: handle.read.bind(handle),
      close: async () => { await handle.close(); throw closeFailure; },
    };
  });
  try {
    const result = readManagerResultFile(file);
    if (invalidJson) await expect(result).rejects.toMatchObject({ errors: [expect.any(SyntaxError), closeFailure] });
    else await expect(result).rejects.toBe(closeFailure);
  } finally { await fs.rm(directory, { recursive: true }); }
});

it("treats only initial unpublished-file absence as pending", async () => {
  const { readManagerResultFile } = await import("./fixtures/managed-bridge-manager.mjs");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "manager-result-absent-"));
  try { await expect(readManagerResultFile(path.join(directory, "result.json"))).resolves.toBeUndefined(); }
  finally { await fs.rmdir(directory); }
});

it("rejects disappearance after the original result handle was opened", async () => {
  const { readManagerResultFile } = await import("./fixtures/managed-bridge-manager.mjs");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "manager-result-unlinked-"));
  const file = path.join(directory, "result.json");
  await fs.writeFile(file, '{"kind":"inert-result"}', { mode: 0o600 });
  const originalStat = fs.lstat.bind(fs);
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    if (args[0] === file) await fs.unlink(file);
    return originalStat(...args);
  });
  try { await expect(readManagerResultFile(file)).rejects.toMatchObject({ code: "ENOENT" }); }
  finally { await fs.rmdir(directory); }
});

it("adds a separate required disposable manager job without changing the self-only job", async () => {
  const source = await fs.readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const document = parseDocument(source);
  expect(document.errors).toEqual([]);
  const jobs = document.toJS().jobs;
  expect(jobs["managed-bridge-manager"]["runs-on"]).toBe("ubuntu-26.04");
  expect(jobs["managed-bridge-manager"]["timeout-minutes"]).toBe(10);
  expect(jobs.typescript.needs).toContain("managed-bridge-manager");
  expect(jobs["managed-bridge-manager"].steps.some(step => step.run?.includes("node scripts/ci/managed-bridge-manager.mjs"))).toBe(true);
  expect(jobs["managed-bridge-smoke"].steps.some(step => step.run?.includes("node scripts/ci/managed-bridge-smoke.mjs"))).toBe(true);
});

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runManagedBridgeSmoke, readUbuntuRelease } from "./managed-bridge-smoke.mjs";
import { managerFixtureNames } from "./fixtures/managed-bridge-manager.mjs";

export { managerFixtureNames };
const execute = promisify(execFile);
const username = "cloudx-manager-ci";
const home = `/home/${username}`;
const fixtureDirectory = path.join(home, "smoke");
const absolute = value => typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value && !/[\0\n]/.test(value);

export function managerServiceArgs({ allocationId, executable, fixture, directory, uid }) {
  const names = managerFixtureNames(allocationId);
  assert([executable, fixture, directory].every(absolute) && Number.isSafeInteger(uid) && uid > 0, "The exact non-root fixture interpreter, paths and UID are required.");
  return ["--user", `--unit=${names.service}`, "--expand-environment=no",
    ...["Requires=dbus.service", "After=dbus.service", "Type=notify", "ExitType=main", "NotifyAccess=all", "Restart=no", "KillMode=control-group", "SendSIGKILL=yes",
      "TimeoutStartSec=45", "TimeoutStopSec=10", "RuntimeMaxSec=90", "MemoryMax=256M", "TasksMax=32", "CPUQuota=100%"].map(value => `--property=${value}`),
    "--setenv=GITHUB_ACTIONS=true", "--setenv=RUNNER_ENVIRONMENT=github-hosted",
    `--setenv=XDG_RUNTIME_DIR=/run/user/${uid}`, `--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`,
    executable, fixture, "coordinator", directory, allocationId];
}

export async function command(file, args, timeout = 20000, maxBuffer = 256 * 1024) {
  const pending = execute(file, args, { encoding: "utf8", timeout, maxBuffer, env: { ...process.env, SYSTEMD_PAGER: "cat", SYSTEMD_COLORS: "0" } });
  pending.child.stdin?.end();
  return pending;
}

export function managerCommandFailure(error) {
  return { message: String(error.message).slice(0, 4096), code: error.code ?? null, signal: error.signal ?? null,
    killed: error.killed === true, stdout: typeof error.stdout === "string" ? error.stdout.slice(-8192) : null,
    stderr: typeof error.stderr === "string" ? error.stderr.slice(-8192) : null };
}

export async function collectManagerSupportingDiagnostics(root, asUser, uid, allocationId) {
  assert(Number.isSafeInteger(uid) && uid > 1000, "The original fresh manager UID is required for supporting reads.");
  const names = managerFixtureNames(allocationId);
  const selected = "Id,MainPID,User,Group,SupplementaryGroups,PAMName,FragmentPath,DropInPaths,ProtectProc,ProcSubset,PrivateUsers,PrivateMounts,AppArmorProfile,NoNewPrivileges,CapabilityBoundingSet,AmbientCapabilities";
  const reads = {}, errors = [];
  for (const [name, run, file, args] of [
    ["kernel", root, "/usr/bin/uname", ["-r"]],
    ["packages", root, "/usr/bin/dpkg-query", ["-W", "-f=${binary:Package}\\t${Version}\\n", "systemd", "libsystemd0", "apparmor"]],
    ["managerUnit", root, "/usr/bin/systemctl", ["show", `user@${uid}.service`, `--property=${selected}`]],
    ["serviceUnit", asUser, "/usr/bin/systemctl", ["--user", "show", names.service, `--property=${selected}`]],
    ["lsm", root, "/usr/bin/cat", ["/sys/kernel/security/lsm"]],
    ["apparmorAudit", root, "/usr/bin/cat", ["/sys/module/apparmor/parameters/audit"]],
    ["kernelAudit", root, "/usr/bin/journalctl", ["--kernel", "--no-pager", "--output=short-monotonic", "--since=-2min", "-n", "80", "--grep=apparmor=|avc:|SECCOMP"]],
  ]) {
    try { reads[name] = { value: (await run(file, args, 5000, 16384)).stdout }; }
    catch (error) { reads[name] = { error: managerCommandFailure(error) }; errors.push(error); }
  }
  return { kind: "supporting-manager-diagnostics-not-authority", reads, errors };
}

export async function runManagerHandoff({ root, asUser, uid, allocationId, executable, fixture, directory, report, diagnosticFailures }) {
  try { await asUser("/usr/bin/systemd-run", managerServiceArgs({ allocationId, executable, fixture, directory, uid }), 60000); }
  catch (error) {
    try {
      const diagnostic = await asUser(executable, [fixture, "read-failure", directory, allocationId], 5000, 65536);
      report.managerProcessFailure = JSON.parse(diagnostic.stdout);
    } catch (diagnostic) { diagnosticFailures.push(diagnostic); }
    try {
      const supporting = await collectManagerSupportingDiagnostics(root, asUser, uid, allocationId);
      report.supportingDiagnostics = { ...supporting, errors: supporting.errors.map(managerCommandFailure) };
      diagnosticFailures.push(...supporting.errors);
    } catch (diagnostic) { diagnosticFailures.push(diagnostic); }
    throw error;
  }
}

export function managerUserCreationArgs(skeleton) {
  assert(absolute(skeleton) && path.basename(skeleton) === "empty-skeleton",
    "The original explicit empty test skeleton is required; ambient home files are not inputs.");
  return ["--create-home", "--skel", skeleton, "--shell", "/bin/bash", username];
}

export async function createEmptyManagerSkeleton(directory) {
  assert(absolute(directory) && await fs.realpath(directory) === directory,
    "The original skeleton parent must be an exact private directory.");
  const parent = await fs.lstat(directory);
  assert(parent.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o777) === 0o700,
    "The skeleton parent must remain private and owned.");
  const skeleton = path.join(directory, "empty-skeleton");
  await fs.mkdir(skeleton, { mode: 0o700 });
  return skeleton;
}

export function managerEnvironmentProfile(uid) {
  assert(Number.isSafeInteger(uid) && uid > 1000, "The original fresh manager UID is required.");
  const directory = `/run/systemd/system/user@${uid}.service.d`;
  const generators = `/run/cloudx-manager-ci-${uid}-environment-generators`;
  const environment = { HOME: home, USER: username, LOGNAME: username, SHELL: "/bin/bash", PATH: "/usr/bin:/bin",
    XDG_RUNTIME_DIR: `/run/user/${uid}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`,
    SYSTEMD_ENVIRONMENT_GENERATOR_PATH: generators };
  const protocol = ["NOTIFY_SOCKET", "INVOCATION_ID", "SYSTEMD_EXEC_PID", "JOURNAL_STREAM"]
    .map(key => `${key}=\${${key}}`);
  const args = ["/usr/bin/env", "-i", ...Object.entries(environment).map(([key, value]) => `${key}=${value}`),
    ...protocol, "/usr/lib/systemd/systemd", "--user"];
  return { directory, file: `${directory}/90-cloudx-disposable-environment.conf`, generators, environment,
    content: `[Service]\nExecStart=\nExecStart=${args.join(" ")}\n` };
}

export function assertManagerEnvironment(observed, uid) {
  const expected = managerEnvironmentProfile(uid).environment;
  for (const key of ["HOME", "USER", "LOGNAME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"])
    assert(observed[key] === expected[key], "The actual fresh manager inherited a foreign identity environment.");
}

export function assertManagerBusVersion(value) {
  const version = typeof value === "string" && /^s "([0-9]+)[^"\\\r\n]*"\n?$/.exec(value);
  assert(version && Number(version[1]) >= 259, "The actual manager bus must already expose supported systemd259 or newer.");
}

export function assertOriginalManagerProfilePath(current, original, directory) {
  assert(current.dev === original.dev && current.ino === original.ino && current.uid === original.uid &&
    current.mode === original.mode && current.uid === 0n &&
    (directory ? current.isDirectory() && (current.mode & 0o777n) === 0o755n : current.isFile() && (current.mode & 0o777n) === 0o444n),
  "The original root-owned disposable manager profile changed; do not remove a replacement.");
}

async function absent(file) {
  try { await fs.lstat(file); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  throw Error("The disposable fixture path already exists; do not adopt it.");
}

function properties(stdout) {
  return Object.fromEntries(stdout.trim().split("\n").map(line => {
    const delimiter = line.indexOf("=");
    assert(delimiter > 0, "Malformed actual manager property output.");
    return [line.slice(0, delimiter), line.slice(delimiter + 1)];
  }));
}

export function assertManagerObservations(result, allocationId, uid, service, scope, directory) {
  const names = managerFixtureNames(allocationId);
  assert(result.schema === 1 && result.kind === "native-manager-fixture-not-production-authority" && result.allocationId === allocationId, "The exact original fixture observations are required.");
  const { initial, afterClaim } = result.coordinator;
  const { restricted, retired, ready } = result.host;
  const role = result.role;
  assert(initial.manager.uid === uid && restricted.self.uid === uid && retired.self.uid === uid && ready.self.uid === uid,
    "The actual manager and every host phase must belong to the original fresh user.");
  for (const key of ["bootId", "pidNamespace", "mountNamespace", "networkNamespace", "executable"])
    assert(restricted.self[key] === initial.self[key] && retired.self[key] === initial.self[key] &&
      ready.self[key] === initial.self[key] && role.before.self[key] === initial.self[key],
      "Original A/C/role boot, namespace or executable identity differs.");
  assert.deepEqual(initial.self, afterClaim.self, "The original coordinator identity changed before retirement.");
  assert.deepEqual({ ...restricted.self, parentPID: ready.self.parentPID }, ready.self,
    "The original host changed beyond its one expected parent transition.");
  assert.deepEqual(retired.self, ready.self, "The joined original child changed before readiness.");
  assert(initial.self.uid === uid && initial.self.pid === initial.unit.mainPID && initial.unit.id === names.service &&
    initial.unit.activeState === "activating" && initial.unit.notifyAccess === "all" &&
    restricted.self.pid !== initial.self.pid && restricted.self.parentPID === initial.self.pid && restricted.self.pid === restricted.unit.mainPID &&
    afterClaim.unit.mainPID === restricted.self.pid && afterClaim.unit.notifyAccess === "main" &&
    retired.self.parentPID === retired.manager.pid && retired.unit.mainPID === retired.self.pid &&
    retired.unit.notifyAccess === "main" && retired.unit.activeState === "activating" && retired.unit.subState === "start" &&
    ready.self.pid === restricted.self.pid && ready.self.startTime === restricted.self.startTime &&
    ready.self.parentPID === ready.manager.pid && ready.unit.mainPID === ready.self.pid &&
    ready.unit.notifyAccess === "main" && ready.unit.activeState === "active" && ready.unit.subState === "running",
  "Original A/C retirement, notification restriction or final activation was not observed.");
  for (const value of [afterClaim, restricted, retired, ready])
    assert.deepEqual(value.manager, initial.manager, "The actual manager changed across startup.");
  for (const value of [afterClaim, restricted, retired, ready])
    assert(value.unit.id === initial.unit.id && value.unit.invocationId === initial.unit.invocationId &&
      value.unit.controlGroup === initial.unit.controlGroup, "The original service invocation changed.");
  assert.deepEqual(role.after, role.before, "The original role scope changed after coordinator retirement.");
  assert.deepEqual(role.before.manager, ready.manager, "The role scope belongs to another actual manager.");
  assert(role.before.self.pid !== ready.self.pid && role.before.self.parentPID === ready.self.pid && role.before.self.uid === uid &&
    role.before.origin.unit === ready.unit.id && role.before.origin.invocationId === ready.unit.invocationId &&
    role.before.origin.controlGroup === ready.unit.controlGroup && role.before.origin.parentPID === ready.self.pid &&
    role.before.origin.parentStartTime === ready.self.startTime &&
    role.before.self.controlGroup === role.before.scope.controlGroup &&
    role.before.scope.unit === names.scope && role.before.scope.controlGroup !== ready.unit.controlGroup &&
    role.before.scope.killMode === "control-group" && role.before.scope.sendSIGKILL === true,
  "The role did not retain its original C parent and independent scope.");
  assert(service.Id === names.service && service.ActiveState === "active" && service.SubState === "running" &&
    service.Type === "notify" && service.ExitType === "main" && service.NotifyAccess === "main" &&
    service.MainPID === String(ready.self.pid) && service.InvocationID === ready.unit.invocationId &&
    service.ControlGroup === ready.unit.controlGroup && service.Restart === "no" && service.KillMode === "control-group" && service.SendSIGKILL === "yes",
  "Independent actual service-manager observations disagree with the native fixture.");
  assert(scope.Id === names.scope && scope.ActiveState === "active" && scope.SubState === "running" &&
    scope.InvocationID === role.before.scope.invocationId && scope.ControlGroup === role.before.scope.controlGroup &&
    scope.KillMode === "control-group" && scope.SendSIGKILL === "yes" &&
    String(directory.dev) === role.before.scope.device && String(directory.ino) === role.before.scope.inode,
  "Independent actual scope-manager and directory observations disagree with the native fixture.");
}

export async function runManagedBridgeManagerSmoke(outputDirectory) {
  assert(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted",
    "This manager smoke runs only on a disposable GitHub-hosted CI runner.");
  assert(process.versions.node === "22.23.1" && process.getuid() > 0 && process.getuid() === process.geteuid(), "The pinned unprivileged Node22 CI process is required.");
  await readUbuntuRelease("/etc/os-release");
  const temporary = await fs.realpath(process.env.RUNNER_TEMP);
  assert(outputDirectory === path.join(temporary, "managed-bridge-manager") && await fs.realpath(outputDirectory) === outputDirectory,
    "Use the exact dedicated manager evidence directory.");
  const output = await fs.lstat(outputDirectory);
  assert(output.isDirectory() && output.uid === process.getuid() && (output.mode & 0o777) === 0o700, "Manager evidence must remain private and owned.");
  await absent(home);
  const report = { kind: "native-managed-manager-smoke", result: "failed", phase: "compile", limitations: ["No installed updater, provider, production HostABI, cold-boot or migration qualification."] };
  const failures = [], diagnosticFailures = [], cleanupFailures = [];
  const allocationId = randomUUID();
  const names = managerFixtureNames(allocationId);
  let created = false, uid, originalHome, environmentProfile, managerStopped = false;
  const root = (file, args, timeout, maxBuffer) => command("/usr/bin/sudo", ["--non-interactive", file, ...args], timeout, maxBuffer);
  const asUser = (file, args, timeout, maxBuffer) => command("/usr/bin/sudo", ["--non-interactive", "--user", username, "/usr/bin/env", "-i",
    `HOME=${home}`, `USER=${username}`, "PATH=/usr/bin:/bin", "GITHUB_ACTIONS=true", "RUNNER_ENVIRONMENT=github-hosted",
    `XDG_RUNTIME_DIR=/run/user/${uid}`, `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`, file, ...args], timeout, maxBuffer);
  try {
    const smokeDirectory = path.join(temporary, "managed-bridge-smoke");
    await fs.mkdir(smokeDirectory, { mode: 0o700 });
    report.selfSmoke = await runManagedBridgeSmoke(smokeDirectory);
    report.phase = "fresh-user";
    const skeleton = await createEmptyManagerSkeleton(outputDirectory);
    const skeletonIdentity = await fs.lstat(skeleton, { bigint: true });
    assert((await fs.readdir(skeleton)).length === 0, "The original test skeleton must remain empty.");
    await root("/usr/sbin/useradd", managerUserCreationArgs(skeleton));
    created = true;
    const currentSkeleton = await fs.lstat(skeleton, { bigint: true });
    assert(currentSkeleton.dev === skeletonIdentity.dev && currentSkeleton.ino === skeletonIdentity.ino &&
      currentSkeleton.uid === skeletonIdentity.uid && currentSkeleton.mode === skeletonIdentity.mode &&
      (await fs.readdir(skeleton)).length === 0, "The original empty test skeleton changed during account creation.");
    await fs.rmdir(skeleton);
    const entry = (await command("/usr/bin/getent", ["passwd", username])).stdout.trim().split(":");
    uid = Number(entry[2]);
    assert(entry[0] === username && entry[5] === home && Number.isSafeInteger(uid) && uid > 1000, "The exact newly created non-root CI user is required.");
    originalHome = await fs.lstat(home, { bigint: true });
    assert(originalHome.isDirectory() && originalHome.uid === BigInt(uid), "The original CI home is not owned by the new user.");
    const template = properties((await root("/usr/bin/systemctl", ["show", `user@${uid}.service`,
      "--property=ActiveState,SubState,MainPID,User,PAMName,Type,ExecStart"])).stdout);
    assert(template.ActiveState === "inactive" && template.SubState === "dead" && template.MainPID === "0" &&
      template.User === String(uid) && template.PAMName === "systemd-user" && template.Type === "notify-reload" &&
      template.ExecStart.includes("path=/usr/lib/systemd/systemd ; argv[]=/usr/lib/systemd/systemd --user ;"),
    "Only the original inactive standard user manager may receive the disposable environment profile.");
    report.managerTemplate = template;
    environmentProfile = { ...managerEnvironmentProfile(uid), directories: [], files: [] };
    for (const directory of [environmentProfile.generators, environmentProfile.directory]) {
      await absent(directory);
      await root("/usr/bin/mkdir", ["--mode=755", directory]);
      const original = await fs.lstat(directory, { bigint: true });
      assertOriginalManagerProfilePath(original, original, true);
      assert(await fs.realpath(directory) === directory, "The original runtime profile path must remain canonical.");
      environmentProfile.directories.push({ path: directory, original });
    }
    const profileInput = path.join(outputDirectory, "manager-environment.conf");
    await fs.writeFile(profileInput, environmentProfile.content, { flag: "wx", mode: 0o600 });
    await absent(environmentProfile.file);
    await root("/usr/bin/install", ["--owner=root", "--group=root", "--mode=444", profileInput, environmentProfile.file]);
    const profileFile = await fs.lstat(environmentProfile.file, { bigint: true });
    assertOriginalManagerProfilePath(profileFile, profileFile, false);
    assert(await fs.readFile(environmentProfile.file, "utf8") === environmentProfile.content, "The installed disposable profile bytes changed.");
    environmentProfile.files.push({ path: environmentProfile.file, original: profileFile });
    await root("/usr/bin/systemctl", ["daemon-reload"]);
    assert((await asUser("/usr/bin/ls", ["-A", "--", home])).stdout === "",
      "The fresh fixture home must be empty; ambient hosted tools must not be copied.");
    await asUser("/usr/bin/mkdir", ["--mode=700", fixtureDirectory]);
    await root("/usr/bin/install", ["--owner", username, "--group", username, "--mode=444",
      fileURLToPath(new URL("./fixtures/managed-bridge-manager.mjs", import.meta.url)), path.join(fixtureDirectory, "fixture.mjs")]);
    await root("/usr/bin/install", ["--owner", username, "--group", username, "--mode=555", report.selfSmoke.build.file, path.join(fixtureDirectory, "managed-host-bridge.node")]);
    const copiedDigest = (await asUser("/usr/bin/sha256sum", [path.join(fixtureDirectory, "managed-host-bridge.node")])).stdout.split(" ")[0];
    assert(`sha256:${copiedDigest}` === report.selfSmoke.build.digest, "The exact built addon changed during fixture transport.");
    report.copiedAddonDigest = `sha256:${copiedDigest}`;
    await root("/usr/bin/loginctl", ["enable-linger", username]);
    await root("/usr/bin/systemctl", ["start", `user@${uid}.service`]);
    await root("/usr/bin/systemctl", ["set-property", "--runtime", `user-${uid}.slice`, "MemoryMax=512M", "TasksMax=64", "CPUQuota=200%"]);
    const observedEnvironment = properties((await asUser("/usr/bin/systemctl", ["--user", "show-environment"])).stdout);
    report.managerEnvironment = Object.fromEntries(["HOME", "USER", "LOGNAME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]
      .map(key => [key, observedEnvironment[key]]));
    assertManagerEnvironment(report.managerEnvironment, uid);
    report.phase = "manager-bus";
    await asUser("/usr/bin/systemctl", ["--user", "start", "dbus.service"]);
    report.managerBusVersion = (await asUser("/usr/bin/busctl", ["--user", "--auto-start=no", "--timeout=5s", "get-property",
      "org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager", "Version"])).stdout;
    assertManagerBusVersion(report.managerBusVersion);
    report.phase = "actual-manager-handoff";
    const executable = await fs.realpath(process.execPath);
    const fixture = path.join(fixtureDirectory, "fixture.mjs");
    await asUser("/usr/bin/test", ["-x", executable]);
    await runManagerHandoff({ root, asUser, uid, allocationId, executable, fixture, directory: fixtureDirectory, report, diagnosticFailures });
    const result = await asUser(executable, [fixture, "read-result", fixtureDirectory, allocationId]);
    report.fixture = JSON.parse(result.stdout);
    const service = properties((await asUser("/usr/bin/systemctl", ["--user", "show", names.service,
      "--property=Id,ActiveState,SubState,Type,ExitType,NotifyAccess,MainPID,InvocationID,ControlGroup,Restart,KillMode,SendSIGKILL"])).stdout);
    const scope = properties((await asUser("/usr/bin/systemctl", ["--user", "show", names.scope,
      "--property=Id,ActiveState,SubState,InvocationID,ControlGroup,KillMode,SendSIGKILL"])).stdout);
    assert(scope.ControlGroup.startsWith(`/user.slice/user-${uid}.slice/`) && !scope.ControlGroup.includes(".."), "The actual scope must belong to the fresh CI user slice.");
    const group = path.join("/sys/fs/cgroup", scope.ControlGroup);
    const directory = await fs.lstat(group, { bigint: true });
    assertManagerObservations(report.fixture, allocationId, uid, service, scope, directory);
    report.service = service;
    report.scope = scope;
    report.phase = "owned-cleanup";
  } catch (error) { failures.push(error); }
  if (created && uid) {
    try { report.journal = (await root("/usr/bin/journalctl", ["--no-pager", "--output=short-monotonic", "-n", "80", `_UID=${uid}`])).stdout.slice(-32768); }
    catch (error) { diagnosticFailures.push(error); }
    for (const cleanup of [
      () => asUser("/usr/bin/systemctl", ["--user", "stop", names.scope, names.service]),
      () => root("/usr/bin/loginctl", ["disable-linger", username]),
      async () => { await root("/usr/bin/systemctl", ["stop", `user@${uid}.service`]); managerStopped = true; },
      async () => {
        if (!environmentProfile) return;
        assert(managerStopped, "Retain the original manager profile until its manager has stopped.");
        for (const file of environmentProfile.files) {
          assertOriginalManagerProfilePath(await fs.lstat(file.path, { bigint: true }), file.original, false);
          assert(await fs.readFile(file.path, "utf8") === environmentProfile.content, "The original disposable manager profile bytes changed; retain them.");
          await root("/usr/bin/rm", ["--", file.path]);
        }
        for (const directory of environmentProfile.directories.reverse()) {
          assertOriginalManagerProfilePath(await fs.lstat(directory.path, { bigint: true }), directory.original, true);
          await root("/usr/bin/rmdir", ["--", directory.path]);
        }
        await root("/usr/bin/systemctl", ["daemon-reload"]);
      },
      async () => {
        try {
          const remaining = await command("/usr/bin/ps", ["-u", String(uid), "-o", "pid="]);
          assert(remaining.stdout.trim() === "", "Disposable fixture processes remain after manager shutdown.");
        } catch (error) {
          if (!(error.code === 1 && error.stdout === "")) throw error;
        }
        const current = await fs.lstat(home, { bigint: true });
        assert(originalHome && current.dev === originalHome.dev && current.ino === originalHome.ino && current.uid === originalHome.uid,
          "The original disposable home identity changed; do not remove it.");
        await root("/usr/sbin/userdel", ["--remove", username]);
        await absent(home);
      },
    ]) {
      try { await cleanup(); } catch (error) { cleanupFailures.push(error); }
    }
  }
  const allFailures = [...failures, ...diagnosticFailures, ...cleanupFailures];
  if (!allFailures.length) { report.phase = "complete"; report.result = "passed"; }
  else {
    report.primaryErrors = failures.map(managerCommandFailure);
    report.diagnosticErrors = diagnosticFailures.map(managerCommandFailure);
    report.cleanupErrors = cleanupFailures.map(managerCommandFailure);
    report.errors = allFailures.map(managerCommandFailure);
  }
  await fs.writeFile(path.join(outputDirectory, "report.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  if (allFailures.length) throw new AggregateError(allFailures, "Actual manager smoke or exact owned cleanup failed.");
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runManagedBridgeManagerSmoke(process.argv[2]); console.log("Actual native manager handoff/scope smoke passed; not production updater qualification."); }
  catch (error) { console.error(String(error.message).slice(0, 4096)); process.exitCode = 1; }
}

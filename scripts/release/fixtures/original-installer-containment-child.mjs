import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { OriginalInstaller, assertOriginalInstallerCustody, assertOriginalInstallerGrant } from "../original-installer.mjs";
import { OriginalInstallationLock } from "../installation-lock.mjs";
import { SystemdOriginalPlacement } from "../systemd-original-placement.mjs";
import { processIdentity } from "../process-identity.mjs";
import { originalInstallerPlacementSource } from "./original-installer-placement-source.mjs";

const [directory, scenario] = process.argv.slice(2);
const root = path.join(directory, "installation");
const modeled = originalInstallerPlacementSource({
  identity: await processIdentity(process.pid),
  pidNamespace: await fs.readlink(`/proc/${process.pid}/ns/pid`),
  uid: scenario === "user-manager" ? 1000 : 0,
});
const placement = new SystemdOriginalPlacement({ io: modeled.io });
const input = { root, domains: ["session", "broker"], hostInstanceId: "source-installer", placement };
const mkdir = fs.mkdir.bind(fs);
fs.mkdir = async (directoryName, ...args) => {
  if (directoryName === root) modeled.events.push("mkdir");
  return mkdir(directoryName, ...args);
};
const acquire = OriginalInstallationLock.acquire;
OriginalInstallationLock.acquire = async (...args) => {
  modeled.events.push("lock");
  return acquire.apply(OriginalInstallationLock, args);
};

async function run() {
  const failures = {
    "unchanged-membership": () => { modeled.state.move = false; },
    "changed-start": () => { modeled.state.afterDispatch = () => { modeled.state.started += "1"; }; },
    "changed-boot": () => { modeled.state.afterDispatch = () => { modeled.state.bootId = "22222222-2222-2222-2222-222222222222"; }; },
    "changed-namespace": () => { modeled.state.afterDispatch = () => { modeled.state.pidNamespace = "pid:[changed]"; }; },
    "missing-member": () => { modeled.state.members = "\n"; },
    "foreign-member": () => { modeled.state.members += "123\n"; },
    "descendant-group": () => { modeled.state.descendants = 1; },
    "nested-scope": () => { modeled.state.afterDispatch = () => { modeled.state.currentGroup = modeled.state.scopeGroup = `${modeled.state.callerGroup}/${modeled.state.unit}`; }; },
    "inactive-scope": () => { modeled.state.afterDispatch = () => { modeled.state.active = "activating"; }; },
    "weak-kill-mode": () => { modeled.state.killMode = "process"; },
    "no-group-kill": () => { modeled.state.sendSigkill = "no"; },
    "old-manager": () => { modeled.state.version = "256"; },
    "foreign-manager-namespace": () => { modeled.state.managerNamespace = "mnt:[foreign]"; },
    "unknown-dispatch": () => { modeled.state.afterDispatch = () => { throw new Error("Unknown original scope dispatch"); }; },
    "identity-during-membership": () => { modeled.state.beforeMembership = () => { modeled.state.started += "1"; }; },
  };
  if (failures[scenario]) {
    failures[scenario]();
    let failure;
    await assert.rejects(() => OriginalInstaller.allocate(input), error => { failure = error; return true; });
    assert.ok(!modeled.events.includes("mkdir"));
    assert.ok(!modeled.events.includes("lock"));
    await assert.rejects(fs.lstat(root), { code: "ENOENT" });
    assert.ok(failure.installationAllocationId);
    assert.equal(failure.installerInvocation?.allocationId, failure.installationAllocationId);
    const dispatches = modeled.commands.filter(({ args }) => args.includes("StartTransientUnit")).length;
    assert.equal(dispatches, ["old-manager", "foreign-manager-namespace"].includes(scenario) ? 0 : 1);
    await assert.rejects(() => OriginalInstaller.allocate({ ...input, placement: new SystemdOriginalPlacement({ io: modeled.io }) }), error =>
      error.installerInvocation === failure.installerInvocation);
    assert.equal(modeled.commands.filter(({ args }) => args.includes("StartTransientUnit")).length, dispatches);
    return;
  }
  if (scenario.startsWith("unknown-reason-")) {
    const reasons = { undefined: undefined, false: false, zero: 0, null: null };
    const reason = reasons[scenario.slice("unknown-reason-".length)];
    modeled.state.afterDispatch = () => Promise.reject(reason);
    await assert.rejects(() => OriginalInstaller.allocate(input), error => {
      assert.equal(error.cause, reason);
      assert.equal(error.installerInvocation.allocationId, error.installationAllocationId);
      return true;
    });
    assert.ok(!modeled.events.includes("mkdir"));
    await assert.rejects(() => OriginalInstaller.allocate(input));
    assert.equal(modeled.commands.filter(({ args }) => args.includes("StartTransientUnit")).length, 1);
    return;
  }
  if (scenario === "missing-placement" || scenario === "placement-lookalike" || scenario === "caller-pid") {
    if (scenario === "missing-placement") delete input.placement;
    if (scenario === "placement-lookalike") input.placement = { containInstaller() {}, assertInstallerInvocation() {} };
    if (scenario === "caller-pid") input.pid = process.pid;
    await assert.rejects(() => OriginalInstaller.allocate(input));
    assert.equal(modeled.commands.length, 0);
    await assert.rejects(fs.lstat(root), { code: "ENOENT" });
    return;
  }
  if (scenario === "existing-root") {
    await fs.mkdir(root, { mode: 0o700 });
    modeled.events.length = 0;
    await fs.writeFile(path.join(root, "keep"), "original data");
    await assert.rejects(() => OriginalInstaller.allocate(input), { code: "EEXIST" });
    assert.equal(await fs.readFile(path.join(root, "keep"), "utf8"), "original data");
    assert.ok(!modeled.events.includes("lock"));
    return;
  }
  const allocated = await OriginalInstaller.allocate(input);
  assert.equal(allocated.placement, placement);
  assert.ok(modeled.events.indexOf("dispatch") < modeled.events.indexOf("membership"));
  assert.ok(modeled.events.indexOf("membership") < modeled.events.indexOf("mkdir"));
  assert.ok(modeled.events.indexOf("mkdir") < modeled.events.indexOf("lock"));
  const dispatch = modeled.commands.find(({ args }) => args.includes("StartTransientUnit"));
  assert.equal(dispatch.args[dispatch.args.indexOf("PIDs") + 3], String(process.pid));
  assert.equal(dispatch.args[9], "fail");
  assert.equal(dispatch.args[0], scenario === "user-manager" ? "--user" : "--system");
  assert.equal(modeled.state.unit, `cloudx-installer-${allocated.grant.allocationId}.scope`);
  assert.deepEqual(Object.keys(allocated.grant).sort(), ["allocationId", "domains", "root"]);
  if (scenario === "original-placement") {
    const { originalInstallerPlacement } = await import("../original-installer.mjs");
    const substituted = { ...allocated, placement: new SystemdOriginalPlacement({ io: modeled.io }) };
    assert.equal(originalInstallerPlacement(substituted.grant, substituted.custody), placement);
    assert.notEqual(originalInstallerPlacement(substituted.grant, substituted.custody), substituted.placement);
    assert.throws(() => originalInstallerPlacement(structuredClone(allocated.grant), allocated.custody));
    assert.throws(() => originalInstallerPlacement(allocated.grant, { ...allocated.custody }));
  }
  await assert.rejects(() => assertOriginalInstallerGrant(structuredClone(allocated.grant), {
    root, domains: input.domains, custody: allocated.custody,
  }));
  if (scenario === "duplicate") {
    await assert.rejects(() => OriginalInstaller.allocate({ ...input, root: path.join(directory, "second"), placement: new SystemdOriginalPlacement({ io: modeled.io }) }));
    assert.equal(modeled.commands.filter(({ args }) => args.includes("StartTransientUnit")).length, 1);
    await assert.rejects(fs.lstat(path.join(directory, "second")), { code: "ENOENT" });
  }
  if (scenario.startsWith("custody-")) {
    const restore = { ...modeled.state };
    if (scenario === "custody-drift") modeled.state.invocationId = "b".repeat(32);
    if (scenario === "custody-membership") modeled.state.members = "\n";
    if (scenario === "custody-namespace") modeled.state.pidNamespace = "pid:[changed]";
    await assert.rejects(() => assertOriginalInstallerCustody(allocated.grant, { root, custody: allocated.custody }));
    Object.assign(modeled.state, restore);
    await assert.rejects(() => assertOriginalInstallerCustody(allocated.grant, { root, custody: allocated.custody }));
    allocated.custody.assertHeld();
    assert.ok((await fs.lstat(root)).isDirectory());
  } else {
    await assertOriginalInstallerGrant(allocated.grant, { root, domains: input.domains, custody: allocated.custody, consume: true });
    await assertOriginalInstallerCustody(allocated.grant, { root, custody: allocated.custody });
  }
  if (scenario === "copied-invocation") {
    const another = new SystemdOriginalPlacement({ io: modeled.io });
    await assert.rejects(() => another.assertInstallerInvocation({ allocationId: randomUUID(), unit: modeled.state.unit }));
  }
  assert.ok(modeled.commands.every(({ args }) => !args.includes("StopUnit") && !args.includes("stop")));
}

try {
  await run();
  process.stdout.write(JSON.stringify({ scenario, modeledManagerOnly: true }) + "\n");
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}

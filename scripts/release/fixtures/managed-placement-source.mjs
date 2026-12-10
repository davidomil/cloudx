import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { spawnOriginalChild } from "../original-child.mjs";

export async function processFacts(pid = process.pid) {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  return {
    pid, parentPID: Number(fields[1]), uid: process.getuid(),
    bootId: (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    startTime: fields[19],
    controlGroup: (await fs.readFile(`/proc/${pid}/cgroup`, "utf8")).trim().slice(3),
    executable: await fs.readlink(`/proc/${pid}/exe`),
    pidNamespace: await fs.readlink(`/proc/${pid}/ns/pid`),
    mountNamespace: await fs.readlink(`/proc/${pid}/ns/mnt`),
    networkNamespace: await fs.readlink(`/proc/${pid}/ns/net`),
  };
}

export async function modeledPlacement() {
  const { SystemdManagedHostPlacement } = await import("../systemd-managed-host-placement.mjs");
  const self = await processFacts();
  const manager = await processFacts(process.ppid);
  const state = {
    self,
    manager: { pid: manager.pid, uid: manager.uid, uniqueName: ":1.385", version: "259",
      startTime: manager.startTime, executable: manager.executable },
    unit: { id: "cloudx-managed.service", invocationId: "a".repeat(32),
      controlGroup: self.controlGroup, activeState: "activating", subState: "start",
      notifyAccess: "all", mainPID: self.pid },
  };
  const bridge = { async observeService() { return structuredClone(state); } };
  const placement = new SystemdManagedHostPlacement({ bridge });
  const invocation = await placement.captureCoordinator();
  return { placement, invocation, state, bridge };
}

export async function originalHostChild() {
  const command = process.execPath;
  const args = [fileURLToPath(new URL("./managed-placement-child.mjs", import.meta.url))];
  const child = spawnOriginalChild(command, args, { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  await once(child, "message");
  return { child, command, args, transferId: "managed-transfer" };
}

export async function temporaryInstallation() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-placement-"));
  return { directory, root: path.join(directory, "installation") };
}

export async function releaseFixture({ custody, child, directory } = {}) {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  if (custody) {
    custody.revokeAfterDelegation();
    await custody.closeDelegatedCopy();
  }
  if (directory) await fs.rm(directory, { recursive: true, force: true });
}

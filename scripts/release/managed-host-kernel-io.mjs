import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { assert } from "./manifest.mjs";
import { processIdentity } from "./process-identity.mjs";

const bootPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const managedControlGroup = value => typeof value === "string" && value.startsWith("/") &&
  value.length <= 4096 && !/[\x00-\x20\x7f]/.test(value) && (value === "/" || !value.endsWith("/")) &&
  path.posix.normalize(value) === value;

export async function observeManagedProcess(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647, "A positive original process is required.");
  const read = file => fs.readFile(`/proc/${pid}/${file}`, "utf8");
  const stat = await read("stat");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  const bootId = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  const uid = (await read("status")).match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m);
  const group = (await read("cgroup")).trim().match(/^0::(\/[^\n]*)$/);
  assert(stat.startsWith(`${pid} (`) && !["Z", "X", "x"].includes(fields[0]) &&
    /^[1-9]\d*$/.test(fields[19]) && bootPattern.test(bootId) && uid && uid.slice(1).every(value => value === uid[1]) &&
    group && managedControlGroup(group[1]), "Original live process birth, UID or unified cgroup is unavailable.");
  const facts = {
    pid, parentPID: Number(fields[1]), uid: Number(uid[1]), bootId, startTime: fields[19], controlGroup: group[1],
    executable: await fs.readlink(`/proc/${pid}/exe`),
    pidNamespace: await fs.readlink(`/proc/${pid}/ns/pid`),
    mountNamespace: await fs.readlink(`/proc/${pid}/ns/mnt`),
    networkNamespace: await fs.readlink(`/proc/${pid}/ns/net`),
  };
  const after = await read("stat");
  const afterFields = after.slice(after.lastIndexOf(")") + 2).trim().split(/\s+/);
  assert(after.startsWith(`${pid} (`) && fields[1] === afterFields[1] && fields[19] === afterFields[19] &&
    !["Z", "X", "x"].includes(afterFields[0]), "Original process changed during observation.");
  return facts;
}

async function observeLocalTree(controlGroup) {
  assert(managedControlGroup(controlGroup) && controlGroup !== "/", "An exact original local scope is required.");
  assert((await fs.statfs("/sys/fs/cgroup")).type === 0x63677270, "Recursive tree observation requires actual cgroup v2.");
  const directory = `/sys/fs/cgroup${controlGroup}`;
  let identity;
  try { identity = await fs.lstat(directory, { bigint: true }); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  assert(identity.isDirectory() && await fs.realpath(directory) === directory, "Original cgroup path is not canonical.");
  const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat({ bigint: true });
    const events = await fs.readFile(`${directory}/cgroup.events`, "utf8");
    const populated = events.match(/^populated ([01])$/m);
    const after = await fs.lstat(directory, { bigint: true });
    assert(populated && identity.dev === opened.dev && identity.ino === opened.ino &&
      after.dev === opened.dev && after.ino === opened.ino, "Original cgroup identity changed or recursive population is unknown.");
    return { device: String(opened.dev), inode: String(opened.ino), populated: populated[1] === "1" };
  } finally { await handle.close(); }
}

export const managedHostKernelIO = Object.freeze({
  observeProcess: observeManagedProcess,
  processIdentity,
  commandLine: pid => fs.readFile(`/proc/${pid}/cmdline`, "utf8"),
  machineId: async () => (await fs.readFile("/etc/machine-id", "utf8")).trim(),
  async assertLocalRoot(root) {
    assert([0xef53, 0x58465342, 0x9123683e, 0x01021994].includes((await fs.statfs(root)).type),
      "Managed restart requires a qualified single-host local filesystem; unknown or remote storage is held.");
  },
  observeLocalTree,
});

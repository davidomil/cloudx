import fs from "node:fs/promises";
import path from "node:path";
import { assert } from "./manifest.mjs";
import { sameFileIdentity } from "./artifact-file.mjs";
import { validateExecutionProfile } from "./validation.mjs";
import { readManagedMountInfo } from "./managed-storage-observation.mjs";

const inside = (file, directory) => directory === "/" || file === directory || file.startsWith(directory + path.sep);
function deviceId(value) {
  const major = ((value & 0xfff00n) >> 8n) | ((value & 0xfffff00000000000n) >> 32n);
  const minor = (value & 0xffn) | ((value & 0xffffff00000n) >> 12n);
  return `${major}:${minor}`;
}

export async function observeManagedCandidateStorage(root, template) {
  assert(typeof root === "string" && path.isAbsolute(root) && path.resolve(root) === root && root !== "/" && !root.includes("\0"),
    "Managed candidate storage requires an exact original installation path.");
  const before = await fs.lstat(root, { bigint: true });
  const mountBytes = await readManagedMountInfo();
  const mount = mountBytes.toString("utf8").trim().split("\n").map(line => {
    const [source, filesystem] = line.split(" - ");
    const fields = source.split(" ");
    return { id: fields[2], directory: fields[4], type: filesystem?.split(" ")[0] };
  }).filter(entry => inside(root, entry.directory)).sort((left, right) => right.directory.length - left.directory.length)[0];
  assert(mount && ["ext4", "xfs"].includes(mount.type) && mount.id === deviceId(before.dev),
    "Managed candidate storage requires a directly accounted ext4/xfs block filesystem.");
  const device = await fs.realpath(`/dev/block/${mount.id}`);
  const info = await fs.lstat(device, { bigint: true });
  assert(device.startsWith("/dev/") && info.isBlockDevice() && info.uid === 0n && deviceId(info.rdev) === mount.id,
    "The observed candidate block device is not an exact root-owned device.");
  const profile = validateExecutionProfile({ ...template.profile, ioDevices: [{ path: device, id: mount.id }] });
  assert(sameFileIdentity(before, await fs.lstat(root, { bigint: true })), "Original storage changed during candidate profile admission.");
  return profile;
}

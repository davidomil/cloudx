import path from "node:path";
import { assert } from "./manifest.mjs";

const closed = (value, fields) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).sort().join() === [...fields].sort().join();
const profileLimits = {
  memoryBytes: [16 * 1024 * 1024, 4 * 1024 ** 3], maxProcesses: [2, 1024], cpuQuotaPercent: [1, 100],
  cpuTimeMs: [1, 300000], wallTimeMs: [1, 300000], stopTimeoutMs: [1, 30000], fixtureBytes: [4096, 1024 ** 3],
  fixtureInodes: [8, 65536], maxOutputBytes: [1, 1024 ** 2], ioReadBytes: [1, 1024 ** 3], ioWriteBytes: [1, 1024 ** 3],
  ioBytesPerSecond: [1, 1024 ** 3], ioOperationsPerSecond: [1, 100000], pollIntervalMs: [1, 1000],
};

export function readManagedCandidateProfile(bytes, manifest) {
  assert(bytes instanceof Uint8Array && bytes.byteLength <= 65536, "Candidate profile must be bounded metadata.");
  let template;
  try { template = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Candidate profile template is not valid bounded JSON."); }
  assert(closed(template, ["schema", "kind", "profile"]) && template.schema === 1 && template.kind === "managed-candidate-profile" &&
    closed(template.profile, [...Object.keys(profileLimits), "id", "rootfsComponentId", "rootfsDigest", "pythonPath", "runnerPath"]),
  "The candidate template must be closed and cannot supply caller I/O device authority.");
  for (const [name, [minimum, maximum]] of Object.entries(profileLimits))
    assert(Number.isSafeInteger(template.profile[name]) && template.profile[name] >= minimum && template.profile[name] <= maximum,
      "The candidate profile exceeds a finite execution budget.");
  assert([template.profile.id, template.profile.rootfsComponentId].every(value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) &&
    [template.profile.pythonPath, template.profile.runnerPath].every(value => typeof value === "string" && /^\/[A-Za-z0-9/_.-]+$/.test(value) && path.resolve(value) === value) &&
    template.profile.pythonPath !== template.profile.runnerPath, "The candidate profile must name exact managed interpreter and supervisor paths.");
  const rootfs = manifest.components.find(component => component.id === template.profile.rootfsComponentId);
  assert(rootfs?.digest === template.profile.rootfsDigest && rootfs.dependencies.length === 0,
    "The finite profile must name the exact dependency-free selected rootfs.");
  assert(rootfs.files.some(file => file.path === template.profile.pythonPath.slice(1) && file.mode === 0o555) &&
    rootfs.files.some(file => file.path === template.profile.runnerPath.slice(1)), "The candidate profile lacks its managed interpreter or supervisor.");
  return template;
}

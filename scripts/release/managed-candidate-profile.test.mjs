import { expect, it } from "vitest";
import { readManagedCandidateProfile } from "./managed-candidate-profile.mjs";

const limits = {
  memoryBytes: [16 * 1024 * 1024, 4 * 1024 ** 3], maxProcesses: [2, 1024], cpuQuotaPercent: [1, 100],
  cpuTimeMs: [1, 300000], wallTimeMs: [1, 300000], stopTimeoutMs: [1, 30000], fixtureBytes: [4096, 1024 ** 3],
  fixtureInodes: [8, 65536], maxOutputBytes: [1, 1024 ** 2], ioReadBytes: [1, 1024 ** 3], ioWriteBytes: [1, 1024 ** 3],
  ioBytesPerSecond: [1, 1024 ** 3], ioOperationsPerSecond: [1, 100000], pollIntervalMs: [1, 1000],
};
const rootfs = { id: "rootfs", digest: `sha256:${"a".repeat(64)}`, dependencies: [], files: [
  { path: "bin/python", mode: 0o555 }, { path: "candidate-runner.py", mode: 0o444 },
] };
const manifest = { components: [rootfs] };
const template = () => ({ schema: 1, kind: "managed-candidate-profile", profile: {
  id: "finite-profile", rootfsComponentId: rootfs.id, rootfsDigest: rootfs.digest,
  pythonPath: "/bin/python", runnerPath: "/candidate-runner.py",
  ...Object.fromEntries(Object.entries(limits).map(([name, [minimum]]) => [name, minimum])),
} });
const read = (value, selected = manifest) => readManagedCandidateProfile(Buffer.from(JSON.stringify(value)), selected);

it("returns only detached plain finite metadata, without device or admission authority", () => {
  const input = template();
  const result = read(input);
  expect(result).toEqual(input);
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  expect(result.profile).not.toHaveProperty("ioDevices");
  result.profile.memoryBytes++;
  expect(input.profile.memoryBytes).toBe(limits.memoryBytes[0]);
});

it.each(Object.entries(limits))("retains the exact inclusive finite bounds for %s", (name, [minimum, maximum]) => {
  for (const value of [minimum, maximum]) {
    const input = template();
    input.profile[name] = value;
    expect(read(input).profile[name]).toBe(value);
  }
  for (const value of [minimum - 1, maximum + 1, minimum + 0.5, String(minimum), null]) {
    const input = template();
    input.profile[name] = value;
    expect(() => read(input)).toThrow(/finite|budget/);
  }
});

it.each([
  input => { input.schema = 2; }, input => { input.kind = "approved-profile"; },
  input => { input.approved = true; }, input => { input.profile.ioDevices = [{ path: "/dev/fake", id: "1:1" }]; },
  input => { input.profile.approved = true; }, input => { delete input.profile.wallTimeMs; },
  input => { input.profile.id = "../escape"; }, input => { input.profile.pythonPath = "/bin/../python"; },
  input => { input.profile.runnerPath = input.profile.pythonPath; }, input => { input.profile.runnerPath = "relative.py"; },
  input => { input.profile.rootfsDigest = `sha256:${"b".repeat(64)}`; },
  input => { input.profile.rootfsComponentId = "absent"; },
])("refuses a changed profile schema, authority or selected root reference %#", change => {
  const input = template();
  change(input);
  expect(() => read(input)).toThrow();
});

it.each([
  selected => { selected.components[0].dependencies = ["other"]; },
  selected => { selected.components[0].files[0].mode = 0o444; },
  selected => { selected.components[0].files.pop(); },
])("requires the actual selected dependency-free interpreter and runner inventory %#", change => {
  const selected = structuredClone(manifest);
  change(selected);
  expect(() => read(template(), selected)).toThrow(/rootfs|interpreter|supervisor/);
});

it.each([Buffer.from("{"), Buffer.from([0xff]), Buffer.alloc(65537, 32)])("refuses malformed or over-budget original bytes %#", bytes => {
  expect(() => readManagedCandidateProfile(bytes, manifest)).toThrow(/JSON|bounded|budget/);
});

it("accepts the exact existing 64KiB metadata boundary without expanding its authority", () => {
  const bytes = Buffer.from(JSON.stringify(template()));
  const bounded = Buffer.concat([bytes, Buffer.alloc(65536 - bytes.length, 32)]);
  expect(readManagedCandidateProfile(bounded, manifest)).toEqual(template());
});

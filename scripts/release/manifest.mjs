import { createHash } from "node:crypto";
import path from "node:path";

export const digestPattern = /^sha256:[a-f0-9]{64}$/;
export function canonicalJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  throw new Error("Manifest must contain JSON values.");
}
export function manifestDigest(manifest) {
  return `sha256:${createHash("sha256").update(canonicalJson(manifest)).digest("hex")}`;
}
export function assert(value, message) {
  if (!value) throw new Error(message);
}
export function relativePath(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length < 4096 &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !value.startsWith("/") &&
    value.split("/").every((part) => part && part !== "." && part !== "..") &&
    path.posix.normalize(value) === value
  );
}
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= 4096;
const identifier = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value) &&
  !["__proto__", "constructor", "prototype"].includes(value);
export function runtimeCompatibilityPath(role) {
  assert(["web", "lifecycle"].includes(role), "Runtime compatibility metadata requires a web or lifecycle role.");
  return `runtime-compatibility/${role}.json`;
}
export function validateManifest(
  manifest,
  { approvedDigest, platform = `${process.platform}-${process.arch}` },
) {
  assert(
    process.platform === "linux",
    "Immutable releases require the supported Linux host.",
  );
  assert(
    digestPattern.test(approvedDigest) &&
      manifestDigest(manifest) === approvedDigest,
    "The exact approved manifest digest is required.",
  );
  assert(
    Buffer.byteLength(canonicalJson(manifest)) <= 4 * 1024 * 1024,
    "Manifest exceeds its metadata budget.",
  );
  assert(
    manifest.schema === 2 && text(manifest.release),
    "Unsupported release manifest.",
  );
  assert(
    manifest.platform === platform,
    "Release platform does not match this host.",
  );
  assert(
    Array.isArray(manifest.components) &&
      manifest.components.length > 0 &&
      manifest.components.length <= 256,
    "Release components are required.",
  );
  const ids = new Set(),
    digests = new Set();
  for (const component of manifest.components) {
    assert(
      identifier(component.id) && !ids.has(component.id),
      "Component IDs must be unique.",
    );
    ids.add(component.id);
    assert(
      text(component.version) &&
        digestPattern.test(component.digest) &&
        !digests.has(component.digest),
      "Exact component version and unique digest are required.",
    );
    digests.add(component.digest);
    assert(
      integer(component.size) &&
        component.size > 0 &&
        integer(component.installedBytes) &&
        integer(component.inodes),
      "Component storage budget is invalid.",
    );
    assert(
      text(component.source?.provenance),
      "Component provenance is required.",
    );
    const source = new URL(component.source.url);
    assert(
      ["https:", "file:"].includes(source.protocol) &&
        !source.username &&
        !source.password &&
        !source.hash,
      "Component source must be an approved HTTPS URL.",
    );
    assert(
      Array.isArray(component.files) &&
        component.files.length > 0 &&
        component.files.length <= 100_000,
      "Component file manifest is required.",
    );
    const files = new Set(),
      directories = new Set();
    let bytes = 0;
    for (const file of component.files) {
      assert(
        relativePath(file.path) &&
          !files.has(file.path) &&
          file.path !== ".receipt.json",
        "Component file path is invalid or duplicated.",
      );
      assert(
        digestPattern.test(file.digest) &&
          integer(file.size) &&
          [0o444, 0o555].includes(file.mode),
        "Component file identity is invalid.",
      );
      files.add(file.path);
      bytes += file.size;
      let directory = path.posix.dirname(file.path);
      while (directory !== ".") {
        directories.add(directory);
        directory = path.posix.dirname(directory);
      }
    }
    assert(
      [...files].every((file) => !directories.has(file)),
      "Component file conflicts with a directory.",
    );
    assert(
      Number.isSafeInteger(bytes) &&
        bytes === component.installedBytes &&
        component.inodes >= files.size + directories.size + 2,
      "Component storage budget does not cover its files and receipt.",
    );
    assert(
      Array.isArray(component.dependencies) &&
        component.dependencies.every(identifier) &&
        new Set(component.dependencies).size === component.dependencies.length,
      "Component dependencies are invalid.",
    );
  }
  for (const component of manifest.components)
    resolveComponentClosure(manifest, [component.id]);
  assert(
    manifest.contracts &&
      integer(manifest.contracts.lifecycle) &&
      manifest.contracts.lifecycle > 0 &&
      integer(manifest.contracts.broker) &&
      manifest.contracts.broker > 0 &&
      text(manifest.contracts.state),
    "Release protocol/state contracts are required.",
  );
  for (const key of ["models", "settings"])
    assert(
      Array.isArray(manifest.capabilities?.[key]) &&
        manifest.capabilities[key].every(text),
      `Release ${key} capabilities are required.`,
    );
  for (const key of [
    "fixtureBytes",
    "fixtureInodes",
    "headroomBytes",
    "headroomInodes",
  ])
    assert(
      integer(manifest.budgets?.[key]),
      `Release ${key} budget is invalid.`,
    );
  for (const [name, entry] of Object.entries(manifest.entrypoints ?? {})) {
    const component = manifest.components.find(
      (item) => item.id === entry.componentId,
    );
    assert(
      identifier(name) &&
        component?.files.some(
          (file) => file.path === entry.path && file.mode === 0o555,
        ) &&
        (entry.args === undefined ||
          (Array.isArray(entry.args) &&
            entry.args.every((arg) => typeof arg === "string"))),
      "Release entrypoint must name an executable approved file.",
    );
    if (["web", "lifecycle"].includes(name))
      assert(entry.runtimeMetadata === runtimeCompatibilityPath(name) &&
        component.files.some((file) => file.path === entry.runtimeMetadata && file.mode === 0o444),
      "Runtime entrypoints require their exact approved compatibility metadata file.");
  }
  assert(!manifest.entrypoints?.web || manifest.entrypoints.lifecycle,
    "A web runtime requires an explicit lifecycle runtime.");
  assert(
    Array.isArray(manifest.checks) && manifest.checks.length <= 64,
    "Release checks are invalid.",
  );
  for (const check of manifest.checks) {
    assert(
      manifest.entrypoints?.[check.entrypoint] &&
        Array.isArray(check.args) &&
        check.args.every((arg) => typeof arg === "string"),
      "Candidate check must name an approved entrypoint.",
    );
    assert(
      integer(check.timeoutMs) &&
        check.timeoutMs > 0 &&
        check.timeoutMs <= 300_000 &&
        integer(check.memoryMiB) &&
        check.memoryMiB >= 16 &&
        check.memoryMiB <= 4096 &&
        integer(check.maxOutputBytes) &&
        check.maxOutputBytes > 0 &&
        check.maxOutputBytes <= 16 * 1024 * 1024,
      "Candidate check bounds are invalid.",
    );
  }
  assert(
    manifest.checks.reduce((bytes, check) => bytes + check.maxOutputBytes, 0) <=
      1024 * 1024,
    "Combined candidate diagnostics exceed the release metadata budget.",
  );
  return structuredClone(manifest);
}
export function resolveComponentClosure(manifest, componentIds) {
  const byId = new Map(
    manifest.components.map((component) => [component.id, component]),
  );
  const visiting = new Set(),
    visited = new Set(),
    closure = new Set();
  function visit(id) {
    assert(byId.has(id), `Unknown component dependency: ${id}.`);
    assert(!visiting.has(id), "Component dependency cycle.");
    if (visited.has(id)) return;
    visiting.add(id);
    const component = byId.get(id);
    for (const dependency of component.dependencies) visit(dependency);
    visiting.delete(id);
    visited.add(id);
    closure.add(component.digest);
  }
  for (const id of componentIds) visit(id);
  return [...closure].sort();
}

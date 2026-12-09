import {
  assert,
  digestPattern,
  relativePath,
  runtimeCompatibilityPath,
  validateManifest,
} from "./manifest.mjs";
import { findOperationByDigest } from "./journal.mjs";

function exactObject(value, keys) {
  assert(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === keys.length &&
      keys.every((key) => {
        const property = Object.getOwnPropertyDescriptor(value, key);
        return property?.enumerable && Object.hasOwn(property, "value");
      }),
    "Runtime compatibility requires exact JSON data keys.",
  );
}

export function validateRuntimeCompatibility(
  value,
  { role, entrypoint, files },
) {
  const metadataPath = runtimeCompatibilityPath(role);
  assert(
    relativePath(entrypoint),
    "Runtime compatibility entrypoint is invalid.",
  );
  exactObject(value, [
    "schema",
    "role",
    "entrypoint",
    "terminalOutputProtocol",
    "implementation",
  ]);
  assert(
    value.schema === 1 &&
      value.role === role &&
      value.entrypoint === entrypoint,
    "Runtime compatibility schema, role or entrypoint does not match.",
  );
  assert(
    Number.isSafeInteger(value.terminalOutputProtocol) &&
      value.terminalOutputProtocol > 0,
    "Runtime compatibility terminal-output protocol must be a positive safe integer.",
  );
  assert(
    Array.isArray(files),
    "Runtime compatibility requires component files.",
  );
  const declared = new Map();
  for (const file of files) {
    assert(
      file &&
        relativePath(file.path) &&
        !declared.has(file.path) &&
        typeof file.digest === "string" &&
        digestPattern.test(file.digest) &&
        Number.isSafeInteger(file.size) &&
        file.size >= 0 &&
        [0o444, 0o555].includes(file.mode),
      "Runtime compatibility component file identity is invalid.",
    );
    declared.set(file.path, file);
  }
  assert(
    declared.get(entrypoint)?.mode === 0o555,
    "Runtime compatibility requires its executable entrypoint.",
  );
  const references = value.implementation;
  assert(
    Array.isArray(references) &&
      Object.getPrototypeOf(references) === Array.prototype &&
      references.length > 0 &&
      references.length <= 256 &&
      Reflect.ownKeys(references).length === references.length + 1,
    "Runtime compatibility requires a bounded JSON implementation array.",
  );
  const implementation = [];
  let previous;
  for (let index = 0; index < references.length; index++) {
    const property = Object.getOwnPropertyDescriptor(references, index);
    assert(
      property?.enumerable && Object.hasOwn(property, "value"),
      "Runtime implementation must contain JSON data.",
    );
    const reference = property.value;
    exactObject(reference, ["path", "digest"]);
    assert(
      relativePath(reference.path) &&
        (previous === undefined || previous < reference.path),
      "Runtime implementation paths must be canonical, sorted and unique.",
    );
    assert(
      reference.path !== metadataPath,
      "Runtime implementation must not reference its own metadata.",
    );
    assert(
      typeof reference.digest === "string" &&
        digestPattern.test(reference.digest) &&
        declared.get(reference.path)?.digest === reference.digest,
      "Runtime implementation must match this role component's declared file digests.",
    );
    implementation.push(
      Object.freeze({ path: reference.path, digest: reference.digest }),
    );
    previous = reference.path;
  }
  assert(
    implementation.some((file) => file.path === entrypoint),
    "Runtime implementation must include its actual entrypoint.",
  );
  return Object.freeze({
    schema: 1,
    role,
    entrypoint,
    terminalOutputProtocol: value.terminalOutputProtocol,
    implementation: Object.freeze(implementation),
  });
}

export async function assertSelectedRuntimeCompatibility({
  state,
  runtimes,
  store,
}) {
  const roles = ["web", "lifecycle"].filter((role) =>
    Object.hasOwn(runtimes, role),
  );
  if (roles.length === 0) return;
  assert(
    !roles.includes("web") || roles.includes("lifecycle"),
    "A proposed web runtime requires a lifecycle runtime.",
  );
  const metadata = {};
  for (const role of roles) {
    const runtime = runtimes[role];
    assert(
      runtime &&
        typeof runtime.manifestDigest === "string" &&
        digestPattern.test(runtime.manifestDigest) &&
        Number.isSafeInteger(runtime.generation) &&
        runtime.generation > 0,
      "Selected runtime provenance is invalid.",
    );
    const origin = findOperationByDigest(state, runtime.manifestDigest);
    assert(origin, "Selected runtime provenance is unavailable.");
    const manifest = validateManifest(origin.manifest, {
      approvedDigest: runtime.manifestDigest,
    });
    const entry = manifest.entrypoints?.[role];
    const component = manifest.components.find(
      (component) => component.id === entry?.componentId,
    );
    assert(
      component && component.digest === runtime.componentDigest,
      "Selected runtime component does not match its archived origin.",
    );
    metadata[role] = await store.readRuntimeMetadata(manifest, role);
  }
  if (metadata.web)
    assert(
      metadata.web.terminalOutputProtocol ===
        metadata.lifecycle.terminalOutputProtocol,
      "Proposed web and lifecycle terminal-output protocols are incompatible.",
    );
}

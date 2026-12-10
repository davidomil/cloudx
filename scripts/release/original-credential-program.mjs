import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ArtifactStore } from "./artifact-store.mjs";
import { assert, manifestDigest, relativePath, resolveComponentClosure, runtimeInventoryLimits } from "./manifest.mjs";
import { hashFile } from "./artifact-file.mjs";
import { readManagedRuntime, readPythonRuntime, readHostAbi, verifyRuntimeInventory } from "./runtime-inventory.mjs";

const originalProgram = Symbol("original selected credential program");
const identity = info => [info.dev, info.ino, info.uid, info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].map(String).join(":");

export async function readCredentialEvidence(file, limit = 4096) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    assert(before.isFile() && before.nlink === 1n && before.uid === BigInt(process.getuid()) &&
      before.size <= BigInt(limit), "Original credential evidence must be a bounded owned regular file.");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const result = await handle.read(bytes, length, bytes.length - length, null);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    assert(length === Number(before.size) && identity(before) === identity(await handle.stat({ bigint: true })) &&
      identity(before) === identity(await fs.lstat(file, { bigint: true })), "Original credential evidence changed during observation.");
    return { bytes: bytes.subarray(0, length), identity: identity(before) };
  } finally { await handle.close(); }
}

export class OriginalCredentialProgram {
  #store;
  #manifest;
  #description;
  #identities;

  constructor(token, store, manifest, description, identities) {
    assert(token === originalProgram && Object.getPrototypeOf(this) === OriginalCredentialProgram.prototype,
      "Only verified selected artifact entries can construct a credential program.");
    this.#store = store;
    this.#manifest = structuredClone(manifest);
    this.#description = description;
    this.#identities = identities;
    Object.freeze(this);
  }

  static async fromSelection(store, manifest, selectedDigest, providerId) {
    assert(store instanceof ArtifactStore && Object.getPrototypeOf(store) === ArtifactStore.prototype && manifestDigest(manifest) === selectedDigest,
      "The actual selected manifest and artifact store are required for program verification.");
    assert(["claude", "codex"].includes(providerId), "Only fixed known provider entries may be verified.");
    const entries = [manifest.entrypoints?.[`credential-${providerId}`], manifest.entrypoints?.["credential-supervisor"]];
    assert(entries.every((entry, index) => entry && Object.keys(entry).sort().join() === "componentId,contract,path" && relativePath(entry.path) &&
      entry.contract === ["credential-provider-cli-v1", "execution-json-v3"][index]),
    "The selected manifest lacks exact credential program/helper closure contracts; no account home or key effect is permitted.");
    assert(manifest.schema === 3 && manifest.runtime && Object.keys(manifest.runtime).sort().join() === "hostAbi,python" &&
      Object.values(manifest.runtime).every(reference => reference && Object.keys(reference).sort().join() === "componentId,path" && relativePath(reference.path)),
    "The selected manifest lacks the shared Python and external ABI runtime references.");
    const components = resolveComponentClosure(manifest, [...entries.map(entry => entry.componentId), ...Object.values(manifest.runtime).map(reference => reference.componentId)]);
    assert(components.length > 0 && components.length <= 256, "Credential program closure exceeds its budget.");
    for (const digest of components) {
      const component = manifest.components.find(component => component.digest === digest);
      assert(["tar", "single-file"].includes(component.source?.format) && await store.verify(store.componentPath(digest), component) === true,
        "Every selected program/runtime component must verify true.");
    }
    const pythonEvidence = await readManagedRuntime(store, manifest, manifest.runtime.python, runtimeInventoryLimits.python);
    const hostEvidence = await readManagedRuntime(store, manifest, manifest.runtime.hostAbi, runtimeInventoryLimits.hostAbi);
    const python = readPythonRuntime(pythonEvidence.value), host = readHostAbi(hostEvidence.value);
    const interpreter = await verifyRuntimeInventory(store, manifest, components, manifest.runtime.python, python, host,
      [{ componentId: entries[0].componentId, path: entries[0].path }, { componentId: manifest.runtime.python.componentId, path: python.executable }]);
    const files = [];
    for (const [index, entry] of entries.entries()) {
      const component = manifest.components.find(component => component.id === entry.componentId);
      const declared = component.files.find(file => file.path === entry.path && (index === 0 ? file.mode === 0o555 : [0o444, 0o555].includes(file.mode)));
      assert(declared, "Program/helper entry must name its exact declared immutable file.");
      const file = path.join(store.componentPath(component.digest), entry.path);
      await hashFile(file, declared, { immutable: true });
      files.push({ file, digest: declared.digest, identity: identity(await fs.lstat(file, { bigint: true })) });
    }
    return new OriginalCredentialProgram(originalProgram, store, manifest, {
      providerId, manifestDigest: selectedDigest, command: files[0].file, commandDigest: files[0].digest,
      supervisor: { command: interpreter.command, commandDigest: interpreter.commandDigest, helper: files[1].file,
        helperDigest: files[1].digest, args: python.flags, contract: "execution-json-v3" }, components,
      pythonRuntimeDigest: pythonEvidence.digest, hostAbiDigest: hostEvidence.digest,
    }, files);
  }

  describe() { return structuredClone(this.#description); }

  async assertCurrent() {
    const current = await OriginalCredentialProgram.fromSelection(this.#store, this.#manifest, this.#description.manifestDigest, this.#description.providerId);
    assert(JSON.stringify(current.describe()) === JSON.stringify(this.#description), "The original selected program/runtime changed.");
    for (const expected of this.#identities) {
      assert(identity(await fs.lstat(expected.file, { bigint: true })) === expected.identity,
        "The original credential program or helper changed; retain the mutation.");
    }
  }
}

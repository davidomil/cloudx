import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assert, canonicalJson, digestPattern, relativePath, runtimeInventoryLimits } from "./manifest.mjs";
import { hashFile, sameFileIdentity } from "./artifact-file.mjs";

const elfMetadataBytes = 1024 * 1024;
const closed = (value, fields) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).sort().join() === [...fields].sort().join();
const text = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");
const absolute = value => text(value) && path.isAbsolute(value) && path.normalize(value) === value;
const directory = value => value === "." || relativePath(value);
const list = (value, maximum, predicate) => Array.isArray(value) && value.length <= maximum &&
  value.every(predicate) && new Set(value.map(part => JSON.stringify(part))).size === value.length;
const reference = value => closed(value, ["componentId", "path"]) && text(value.componentId) && relativePath(value.path) ||
  closed(value, ["hostPath"]) && absolute(value.hostPath);
const key = value => canonicalJson(value);

export function readRuntimeJson(bytes, limit) {
  assert(Object.values(runtimeInventoryLimits).includes(limit) && bytes.length <= limit, "Runtime inventory exceeds its metadata budget.");
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Runtime inventory is not valid bounded JSON."); }
}

export function readPythonRuntime(value) {
  assert(closed(value, ["schema", "kind", "platform", "build", "prefix", "executable", "stdlib", "extensions", "importSearch", "absentSearch", "flags"]) &&
    value.schema === 1 && value.kind === "managed-python-prefix-v1" && closed(value.platform, ["os", "arch"]) &&
    value.platform.os === "linux" && ["x64", "arm64"].includes(value.platform.arch) &&
    closed(value.build, ["version", "abi"]) && /^3\.\d+\.\d+$/.test(value.build.version) && text(value.build.abi) &&
    directory(value.prefix) && [value.executable, value.stdlib, value.extensions].every(relativePath) &&
    list(value.importSearch, 128, relativePath) && value.importSearch.length > 0 && list(value.absentSearch, 128, relativePath) &&
    isDeepStrictEqual(value.flags, ["-I", "-S", "-B"]), "A complete closed managed Python prefix contract is required.");
  const within = name => value.prefix === "." || name.startsWith(value.prefix + "/");
  assert([value.executable, value.stdlib, value.extensions, ...value.importSearch, ...value.absentSearch].every(within) &&
    value.importSearch.includes(value.stdlib) && value.importSearch.includes(value.extensions) &&
    !value.absentSearch.some(name => value.importSearch.includes(name)), "Python startup paths must stay inside the selected prefix.");
  return structuredClone(value);
}

export function readHostAbi(value) {
  assert(closed(value, ["schema", "kind", "ownership", "platform", "facilities", "files", "links", "directories", "elf", "runtimeLoads", "resolver"]) &&
    value.schema === 1 && value.kind === "external-host-abi-v1" && value.ownership === "external-no-gc" &&
    closed(value.platform, ["os", "arch", "kernelRelease", "cpuFeatures"]) && value.platform.os === "linux" &&
    ["x64", "arm64"].includes(value.platform.arch) && text(value.platform.kernelRelease) && list(value.platform.cpuFeatures, 1024, text) &&
    isDeepStrictEqual(value.facilities, ["procfs", "subreaper", "parent-death-signal"]) &&
    list(value.files, 16384, file => closed(file, ["path", "size", "digest", "mode", "uid"]) && absolute(file.path) &&
      Number.isSafeInteger(file.size) && file.size >= 0 && digestPattern.test(file.digest) && file.uid === 0 &&
      Number.isInteger(file.mode) && file.mode >= 0 && file.mode <= 0o777 && !(file.mode & 0o022)) &&
    list(value.links, 4096, link => closed(link, ["path", "target"]) && absolute(link.path) && text(link.target)) &&
    list(value.directories, 4096, entry => closed(entry, ["path", "entries"]) && absolute(entry.path) &&
      list(entry.entries, 100000, name => text(name) && name !== "." && name !== ".." && !name.includes("/"))) &&
    list(value.elf, 4096, entry => closed(entry, ["file", "interpreter", "needed", "rpath", "runpath"]) && reference(entry.file) &&
      (entry.interpreter === null || absolute(entry.interpreter)) && list(entry.needed, 4096, dependency =>
        closed(dependency, ["name", "file"]) && text(dependency.name) && !dependency.name.includes("/") && reference(dependency.file)) &&
      [entry.rpath, entry.runpath].every(part => part === null || typeof part === "string" && part.length <= 65536)) &&
    list(value.runtimeLoads, 4096, entry => closed(entry, ["consumer", "files"]) && reference(entry.consumer) && list(entry.files, 16384, reference)) &&
    closed(value.resolver, ["cache", "searchDirectories", "environment"]) && (value.resolver.cache === null || absolute(value.resolver.cache)) &&
    list(value.resolver.searchDirectories, 4096, absolute) && value.resolver.environment === "clean-loader-python-v1",
  "A closed external NoGC host ABI inventory is required.");
  for (const entries of [value.files, value.links, value.directories])
    assert(new Set(entries.map(entry => entry.path)).size === entries.length, "Runtime inventory contains duplicate paths.");
  assert(new Set(value.elf.map(entry => key(entry.file))).size === value.elf.length &&
    (value.resolver.cache === null || value.files.some(file => file.path === value.resolver.cache)) &&
    value.resolver.searchDirectories.every(name => value.directories.some(entry => entry.path === name)),
  "The exact host resolver inputs must be inventoried.");
  return structuredClone(value);
}

export async function observeElf(file, size) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let budget = elfMetadataBytes;
  try {
    const before = await handle.stat({ bigint: true });
    assert(before.isFile() && before.size === BigInt(size), "ELF observation requires the exact declared regular file.");
    const read = async (offset, length) => {
      assert(Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length >= 0 &&
        length <= budget && offset + length <= size, "ELF metadata exceeds its declared file or parser budget.");
      budget -= length;
      const bytes = Buffer.alloc(length);
      let position = 0;
      while (position < length) {
        const result = await handle.read(bytes, position, length - position, offset + position);
        assert(result.bytesRead > 0, "ELF metadata ended unexpectedly.");
        position += result.bytesRead;
      }
      return bytes;
    };
    const header = await read(0, Math.min(64, size));
    if (header.length < 4 || !header.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70]))) return null;
    assert(header.length === 64 && header[4] === 2 && header[5] === 1 &&
      header.readUInt16LE(18) === ({ x64: 62, arm64: 183 })[process.arch], "ELF class, byte order or architecture does not match this runtime.");
    const entrySize = header.readUInt16LE(54), count = header.readUInt16LE(56);
    assert((count === 0 || entrySize >= 56) && count <= 1024, "ELF program table exceeds its parser budget.");
    const table = await read(Number(header.readBigUInt64LE(32)), entrySize * count);
    const segments = [];
    for (let index = 0; index < count; index++) {
      const entry = table.subarray(index * entrySize);
      segments.push({ kind: entry.readUInt32LE(), offset: Number(entry.readBigUInt64LE(8)), address: Number(entry.readBigUInt64LE(16)), size: Number(entry.readBigUInt64LE(32)) });
    }
    const interpreters = segments.filter(entry => entry.kind === 3), dynamic = segments.filter(entry => entry.kind === 2);
    assert(interpreters.length <= 1 && dynamic.length <= 1, "ELF interpreter/dynamic metadata is ambiguous.");
    const string = bytes => {
      const end = bytes.indexOf(0);
      assert(end >= 0, "ELF metadata string is unterminated.");
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
    };
    const interpreter = interpreters.length ? string(await read(interpreters[0].offset, interpreters[0].size)) : null;
    const fields = new Map();
    if (dynamic.length) {
      assert(dynamic[0].size % 16 === 0 && dynamic[0].size / 16 <= 16384, "ELF dynamic table exceeds its parser budget.");
      const bytes = await read(dynamic[0].offset, dynamic[0].size);
      for (let offset = 0; offset < bytes.length; offset += 16) {
        const tag = Number(bytes.readBigInt64LE(offset)), value = Number(bytes.readBigUInt64LE(offset + 8));
        if (tag === 0) break;
        const values = fields.get(tag) ?? [];
        values.push(value);
        fields.set(tag, values);
      }
    }
    let stringOffset = 0, stringLength = 0;
    if ([1, 15, 29].some(tag => fields.has(tag))) {
      assert(fields.get(5)?.length === 1 && fields.get(10)?.length === 1, "ELF dynamic strings are unavailable.");
      const address = fields.get(5)[0], length = fields.get(10)[0];
      const segment = segments.find(entry => entry.kind === 1 && address >= entry.address && address + length <= entry.address + entry.size);
      assert(segment, "ELF dynamic strings are outside their load segment.");
      stringOffset = segment.offset + address - segment.address;
      stringLength = length;
    }
    const fieldString = async offset => {
      assert(Number.isSafeInteger(offset) && offset >= 0 && offset < stringLength, "ELF dynamic string offset is invalid.");
      return string(await read(stringOffset + offset, Math.min(4096, stringLength - offset)));
    };
    const needed = [];
    for (const offset of fields.get(1) ?? []) needed.push(await fieldString(offset));
    assert([15, 29].every(tag => !fields.has(tag) || fields.get(tag).length === 1), "ELF search paths are ambiguous.");
    assert(sameFileIdentity(before, await handle.stat({ bigint: true })) &&
      sameFileIdentity(before, await fs.lstat(file, { bigint: true })), "ELF changed during bounded observation.");
    return { interpreter, needed, rpath: fields.has(15) ? await fieldString(fields.get(15)[0]) : null,
      runpath: fields.has(29) ? await fieldString(fields.get(29)[0]) : null };
  } finally { await handle.close(); }
}

async function trustedHostAncestors(file) {
  let directory = path.dirname(file);
  while (true) {
    const info = await fs.lstat(directory);
    assert(info.isDirectory() && info.uid === 0 && !(info.mode & 0o022), "External runtime search ancestors must remain trusted root-owned directories.");
    if (directory === "/") break;
    directory = path.dirname(directory);
  }
}

async function verifyHostFile(expected) {
  await trustedHostAncestors(expected.path);
  assert(await fs.realpath(expected.path) === expected.path, "External runtime files must use their inventoried canonical path.");
  const handle = await fs.open(expected.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    assert(before.isFile() && before.uid === 0n && before.size === BigInt(expected.size) &&
      Number(before.mode & 0o7777n) === expected.mode, "External runtime file identity drifted.");
    const hash = createHash("sha256"), buffer = Buffer.alloc(65536);
    let position = 0;
    while (position <= expected.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expected.size + 1 - position), position);
      if (!bytesRead) break;
      position += bytesRead;
      assert(position <= expected.size, "External runtime file grew during observation.");
      hash.update(buffer.subarray(0, bytesRead));
    }
    assert(position === expected.size && `sha256:${hash.digest("hex")}` === expected.digest &&
      sameFileIdentity(before, await handle.stat({ bigint: true })) && sameFileIdentity(before, await fs.lstat(expected.path, { bigint: true })),
    "External runtime file bytes changed; refuse new admission and retain existing holds.");
  } finally { await handle.close(); }
}

export async function verifyRuntimeInventory(store, manifest, components, pythonReference, python, host, requiredFiles) {
  assert(python.platform.os === process.platform && python.platform.arch === process.arch && host.platform.os === process.platform &&
    host.platform.arch === process.arch && host.platform.kernelRelease === os.release(), "The selected runtime platform drifted.");
  const cpu = await fs.readFile("/proc/cpuinfo", "utf8");
  const flags = new Set((/^(?:flags|Features)\s*:\s*(.*)$/m.exec(cpu)?.[1] ?? "").split(/\s+/));
  assert(host.platform.cpuFeatures.every(feature => flags.has(feature)), "The selected runtime CPU requirements are unavailable.");
  const resolve = reference => {
    if (reference.hostPath) {
      const file = host.files.find(file => file.path === reference.hostPath);
      assert(file, "Runtime dependency names an uninventoried external file.");
      return { file: file.path, declaration: file };
    }
    const component = manifest.components.find(component => component.id === reference.componentId);
    const declaration = component?.files.find(file => file.path === reference.path);
    assert(declaration && components.includes(component.digest), "Runtime dependency is outside the retained managed closure.");
    return { file: path.join(store.componentPath(component.digest), reference.path), declaration };
  };
  const pythonComponent = manifest.components.find(component => component.id === pythonReference.componentId);
  const pythonRoot = store.componentPath(pythonComponent.digest);
  const interpreter = resolve({ componentId: pythonComponent.id, path: python.executable });
  assert(interpreter.declaration.mode === 0o555, "The selected Python executable must be immutable and executable.");
  for (const directory of [python.stdlib, python.extensions])
    assert(pythonComponent.files.some(file => file.path.startsWith(directory + "/")), "The complete Python prefix lacks a declared import root.");
  for (const name of python.importSearch) {
    const stat = await fs.lstat(path.join(pythonRoot, name));
    assert(stat.isFile() || stat.isDirectory(), "Python startup search input is unavailable.");
  }
  for (const name of python.absentSearch) {
    try { await fs.lstat(path.join(pythonRoot, name)); throw new Error("An undeclared Python import candidate appeared."); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  for (const expected of host.files) await verifyHostFile(expected);
  for (const expected of host.links) {
    const canonicalParent = await fs.realpath(path.dirname(expected.path));
    await trustedHostAncestors(path.join(canonicalParent, path.basename(expected.path)));
    const info = await fs.lstat(expected.path);
    assert(info.isSymbolicLink() && info.uid === 0 && await fs.readlink(expected.path) === expected.target,
      "An external runtime link changed.");
  }
  for (const expected of host.directories) {
    await trustedHostAncestors(path.join(expected.path, ".inventory"));
    assert(await fs.realpath(expected.path) === expected.path && isDeepStrictEqual((await fs.readdir(expected.path)).sort(), [...expected.entries].sort()),
      "An external runtime resolver directory changed.");
  }
  const observed = new Set();
  for (const entry of host.elf) {
    const file = resolve(entry.file);
    const actual = await observeElf(file.file, file.declaration.size);
    assert(actual && isDeepStrictEqual(actual, { interpreter: entry.interpreter, needed: entry.needed.map(dependency => dependency.name), rpath: entry.rpath, runpath: entry.runpath }),
      "Selected ELF observations differ from the qualified runtime inventory.");
    if (entry.interpreter) {
      let cursor = entry.interpreter;
      while (cursor !== "/") {
        const info = await fs.lstat(cursor);
        assert(!info.isSymbolicLink() || host.links.some(link => link.path === cursor && link.target), "The ELF interpreter uses an uninventoried link.");
        cursor = path.dirname(cursor);
      }
      const canonical = await fs.realpath(entry.interpreter);
      assert(host.files.some(file => file.path === canonical), "The ELF interpreter is outside external custody.");
    }
    for (const dependency of entry.needed) resolve(dependency.file);
    observed.add(key(entry.file));
  }
  for (const reference of requiredFiles)
    assert(observed.has(key(reference)), "The selected native/Python entry lacks its qualified ELF inventory.");
  for (const entry of host.elf) for (const dependency of entry.needed)
    assert(observed.has(key(dependency.file)), "A transitive ELF dependency lacks its qualified inventory.");
  for (const component of manifest.components.filter(component => components.includes(component.digest))) for (const file of component.files) {
    const actual = await observeElf(path.join(store.componentPath(component.digest), file.path), file.size);
    if (actual) assert(observed.has(key({ componentId: component.id, path: file.path })), "An ELF in the retained runtime prefix lacks its qualified inventory.");
  }
  for (const entry of host.runtimeLoads) { resolve(entry.consumer); for (const file of entry.files) resolve(file); }
  return { command: interpreter.file, commandDigest: interpreter.declaration.digest };
}

export async function readManagedRuntime(store, manifest, reference, limit) {
  assert(closed(reference, ["componentId", "path"]) && relativePath(reference.path), "An exact shared runtime component/file reference is required.");
  const component = manifest.components.find(component => component.id === reference.componentId);
  const declaration = component?.files.find(file => file.path === reference.path);
  assert(Object.values(runtimeInventoryLimits).includes(limit) && declaration && declaration.mode === 0o444 && declaration.size <= limit,
    "Runtime metadata must be an inventoried immutable bounded file.");
  const evidence = await hashFile(path.join(store.componentPath(component.digest), reference.path), declaration,
    { capture: true, maxBytes: limit, immutable: true });
  return { value: readRuntimeJson(evidence.bytes, limit), digest: declaration.digest };
}

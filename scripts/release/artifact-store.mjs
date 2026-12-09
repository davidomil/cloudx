import fs from "node:fs/promises";
import { constants, createWriteStream } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Transform, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { list, extract } from "tar";
import {
  assert,
  canonicalJson,
  digestPattern,
  manifestDigest,
  relativePath,
  resolveComponentClosure,
  runtimeCompatibilityPath,
  validateManifest,
} from "./manifest.mjs";
import { validateRuntimeCompatibility } from "./runtime-compatibility.mjs";
import {
  syncDirectory,
  trustedDirectory,
  writeDurableJson,
} from "./journal.mjs";

function sameFileIdentity(before, after) {
  return ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every(
    (key) => before[key] === after[key],
  );
}
async function hashFile(
  file,
  expected,
  { capture = false, maxBytes = expected?.size, immutable = false } = {},
) {
  const named = await fs.lstat(file, { bigint: true });
  assert(
    (await fs.realpath(file)) === path.resolve(file),
    "Artifact path must not contain links.",
  );
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat({ bigint: true });
    assert(
      stat.isFile() && stat.nlink === 1n,
      "Artifact must be a regular singly-linked file.",
    );
    assert(
      sameFileIdentity(named, stat),
      "Artifact file identity changed before reading.",
    );
    const limit = Number(stat.size);
    assert(
      Number.isSafeInteger(limit) &&
        limit < Number.MAX_SAFE_INTEGER &&
        Number.isSafeInteger(maxBytes) &&
        limit <= maxBytes &&
        (!expected || limit === expected.size),
      "Artifact file exceeds its size bound or declared size.",
    );
    if (immutable)
      assert(
        Number(stat.mode & 0o7777n) === expected.mode,
        "Installed artifact mode does not match its immutable declaration.",
      );
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(Math.min(64 * 1024, limit + 1)),
      chunks = [];
    let size = 0;
    while (true) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, limit + 1 - size),
        size,
      );
      if (bytesRead === 0) break;
      size += bytesRead;
      assert(size <= limit, "Artifact file grew beyond its declared size.");
      const bytes = buffer.subarray(0, bytesRead);
      hash.update(bytes);
      if (capture) chunks.push(Buffer.from(bytes));
    }
    const digest = `sha256:${hash.digest("hex")}`;
    assert(
      size === limit && (!expected || digest === expected.digest),
      "Artifact file digest or size does not match.",
    );
    assert(
      sameFileIdentity(stat, await handle.stat({ bigint: true })) &&
        sameFileIdentity(stat, await fs.lstat(file, { bigint: true })) &&
        (await fs.realpath(file)) === path.resolve(file),
      "Artifact file identity changed while reading.",
    );
    return {
      digest,
      size,
      ...(capture ? { bytes: Buffer.concat(chunks, size) } : {}),
    };
  } finally {
    await handle.close();
  }
}
function contentReceipt(component) {
  return {
    schema: 1,
    digest: component.digest,
    size: component.size,
    files: component.files
      .map(({ path, digest, size, mode }) => ({ path, digest, size, mode }))
      .sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      ),
  };
}
function directoriesFor(component) {
  const directories = new Set();
  for (const file of component.files) {
    let directory = path.posix.dirname(file.path);
    while (directory !== ".") {
      directories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  return directories;
}
async function removeTree(directory) {
  const stat = await fs.lstat(directory);
  assert(
    stat.isDirectory() && !stat.isSymbolicLink(),
    "Artifact tree must be a real directory.",
  );
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await removeTree(path.join(directory, entry.name));
  await fs.rm(directory, { recursive: true, force: true });
}
export class ArtifactStore {
  constructor({
    root,
    allowLocalSources = false,
    downloadTimeoutMs = 300_000,
  }) {
    this.root = path.resolve(root);
    this.staging = path.join(this.root, ".staging");
    this.allowLocalSources = allowLocalSources;
    this.downloadTimeoutMs = downloadTimeoutMs;
  }
  componentPath(digest) {
    assert(digestPattern.test(digest), "Invalid artifact digest.");
    return path.join(this.root, digest.slice(7));
  }
  async initialize() {
    await trustedDirectory(this.root);
    await trustedDirectory(this.staging);
  }
  async capacity(directory = this.root) {
    const [stat, capacity] = await Promise.all([
      fs.stat(directory),
      fs.statfs(directory, { bigint: true }),
    ]);
    return {
      device: String(stat.dev),
      availableBytes: Number(capacity.bavail * capacity.bsize),
      availableInodes: Number(capacity.ffree),
    };
  }
  async admit(components, budgets) {
    await this.initialize();
    const missing = [];
    for (const component of components)
      if (!(await this.has(component))) missing.push(component);
    const [store, staging] = await Promise.all([
      this.capacity(this.root),
      this.capacity(this.staging),
    ]);
    const requirements = new Map();
    const add = (capacity, bytes, inodes) => {
      const requirement = requirements.get(capacity.device) ?? {
        ...capacity,
        requiredBytes: 0,
        requiredInodes: 0,
      };
      requirement.requiredBytes += bytes;
      requirement.requiredInodes += inodes;
      requirements.set(capacity.device, requirement);
    };
    const installedBytes = missing.reduce(
      (total, component) =>
        total + component.installedBytes + 4096 * component.inodes,
      0,
    );
    const installedInodes = missing.reduce(
      (total, component) => total + component.inodes,
      0,
    );
    const archiveBytes = missing.reduce(
      (total, component) => total + component.size,
      0,
    );
    add(
      store,
      installedBytes + budgets.headroomBytes,
      installedInodes + budgets.headroomInodes,
    );
    add(
      staging,
      archiveBytes + installedBytes + budgets.fixtureBytes,
      missing.length + installedInodes + budgets.fixtureInodes,
    );
    for (const requirement of requirements.values())
      assert(
        requirement.availableBytes >= requirement.requiredBytes &&
          requirement.availableInodes >= requirement.requiredInodes,
        `Insufficient release capacity on filesystem ${requirement.device}: requires ${requirement.requiredBytes} bytes and ${requirement.requiredInodes} inodes.`,
      );
    return { missing, filesystems: [...requirements.values()] };
  }
  async has(component) {
    await this.initialize();
    const directory = this.componentPath(component.digest);
    try {
      await this.verify(directory, component);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }
  async verify(directory, component) {
    const stat = await fs.lstat(directory);
    assert(
      stat.isDirectory() && !stat.isSymbolicLink(),
      "Artifact directory identity is invalid.",
    );
    const receipt = await hashFile(
      path.join(directory, ".receipt.json"),
      undefined,
      { capture: true, maxBytes: 4 * 1024 * 1024 },
    );
    assert(
      canonicalJson(JSON.parse(receipt.bytes.toString("utf8"))) ===
        canonicalJson(contentReceipt(component)),
      "Artifact receipt does not match the declared content descriptor.",
    );
    const files = new Map(component.files.map((file) => [file.path, file])),
      directories = directoriesFor(component),
      found = new Set();
    const visit = async (relative = "") => {
      for (const entry of await fs.readdir(path.join(directory, relative), {
        withFileTypes: true,
      })) {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (name === ".receipt.json") continue;
        if (entry.isDirectory()) {
          assert(directories.has(name), "Undeclared artifact directory.");
          await visit(name);
        } else {
          const expected = files.get(name);
          assert(
            expected && entry.isFile(),
            "Undeclared or linked artifact file.",
          );
          await hashFile(path.join(directory, name), expected, {
            immutable: true,
          });
          found.add(name);
        }
      }
    };
    await visit();
    assert(found.size === files.size, "Installed artifact is incomplete.");
    return true;
  }
  async readRuntimeMetadata(manifest, role) {
    const approved = validateManifest(manifest, {
      approvedDigest: manifestDigest(manifest),
    });
    const metadataPath = runtimeCompatibilityPath(role);
    const entry = approved.entrypoints?.[role];
    assert(
      entry,
      "Runtime compatibility requires an approved role entrypoint.",
    );
    const component = approved.components.find(
      (component) => component.id === entry.componentId,
    );
    const file = component.files.find((file) => file.path === metadataPath);
    assert(
      file.mode === 0o444 && file.size <= 64 * 1024,
      "Runtime metadata exceeds its immutable 64 KiB file budget.",
    );
    for (const digest of resolveComponentClosure(approved, [component.id])) {
      const dependency = approved.components.find(
        (component) => component.digest === digest,
      );
      await this.verify(this.componentPath(digest), dependency);
    }
    const { bytes } = await hashFile(
      path.join(this.componentPath(component.digest), metadataPath),
      file,
      { capture: true, maxBytes: 64 * 1024, immutable: true },
    );
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    return validateRuntimeCompatibility(value, {
      role,
      entrypoint: entry.path,
      files: component.files,
    });
  }
  async download(component, destination) {
    const source = new URL(component.source.url),
      controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("Artifact download deadline exceeded.")),
      this.downloadTimeoutMs,
    );
    let input, handle;
    try {
      if (source.protocol === "file:" && this.allowLocalSources) {
        handle = await fs.open(
          source,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        assert(
          (await handle.stat()).isFile(),
          "Fixture artifact source must be a regular file.",
        );
        input = handle.createReadStream({ autoClose: false });
      } else {
        assert(
          source.protocol === "https:",
          "Local artifact sources require explicit fixture admission.",
        );
        const response = await fetch(source, {
          redirect: "error",
          signal: controller.signal,
          credentials: "omit",
        });
        assert(
          response.ok && response.body,
          `Artifact download failed with status ${response.status}.`,
        );
        const length = response.headers.get("content-length");
        assert(
          length === null || Number(length) === component.size,
          "Artifact download size does not match.",
        );
        input = Readable.fromWeb(response.body);
      }
      const hash = createHash("sha256");
      let size = 0;
      const bounded = new Transform({
        transform(bytes, _, next) {
          size += bytes.length;
          if (size > component.size)
            return next(
              new Error("Artifact download exceeds its approved size."),
            );
          hash.update(bytes);
          next(null, bytes);
        },
      });
      await pipeline(
        input,
        bounded,
        createWriteStream(destination, { flags: "wx", mode: 0o600 }),
        { signal: controller.signal },
      );
      assert(
        size === component.size &&
          `sha256:${hash.digest("hex")}` === component.digest,
        "Artifact download digest or size does not match.",
      );
    } finally {
      clearTimeout(timeout);
      if (handle) await handle.close();
    }
  }
  async install(component, { attempt } = {}) {
    await this.initialize();
    assert(
      typeof attempt === "string" && /^[a-f0-9-]{36}$/.test(attempt),
      "Artifact staging requires an owned operation attempt.",
    );
    const temporary = await fs.mkdtemp(
      path.join(this.staging, `component-${attempt}-`),
    );
    const archive = path.join(temporary, "archive.tar"),
      unpacked = path.join(temporary, "unpacked");
    await fs.mkdir(unpacked, { mode: 0o700 });
    try {
      await this.download(component, archive);
      const expected = new Map(
          component.files.map((file) => [file.path, file]),
        ),
        allowedDirectories = directoriesFor(component),
        seen = new Set();
      let invalid;
      await list({
        file: archive,
        strict: true,
        onReadEntry(entry) {
          const name = entry.path.replace(/\/$/, "");
          const file = expected.get(name);
          const validDirectory =
            entry.type === "Directory" && allowedDirectories.has(name);
          const validFile =
            entry.type === "File" &&
            file &&
            entry.size === file.size &&
            (entry.mode & 0o555) === file.mode &&
            !(entry.mode & 0o7022);
          if (
            !relativePath(name) ||
            seen.has(name) ||
            (!validDirectory && !validFile)
          )
            invalid ??= new Error(`Unapproved archive entry: ${entry.path}.`);
          seen.add(name);
        },
      });
      assert(!invalid, invalid?.message);
      assert(
        [...expected.keys()].every((name) => seen.has(name)),
        "Artifact archive is missing a declared file.",
      );
      await extract({
        file: archive,
        cwd: unpacked,
        strict: true,
        noChown: true,
        noMtime: true,
        preserveOwner: false,
      });
      for (const file of component.files) {
        await hashFile(path.join(unpacked, file.path), file);
        await fs.chmod(path.join(unpacked, file.path), file.mode);
        const handle = await fs.open(
          path.join(unpacked, file.path),
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      await writeDurableJson(
        path.join(unpacked, ".receipt.json"),
        contentReceipt(component),
      );
      await fs.chmod(path.join(unpacked, ".receipt.json"), 0o444);
      for (const directory of [...allowedDirectories].sort(
        (a, b) => b.length - a.length,
      )) {
        await syncDirectory(path.join(unpacked, directory));
        await fs.chmod(path.join(unpacked, directory), 0o555);
      }
      await syncDirectory(unpacked);
      await this.verify(unpacked, component);
      await fs.rename(unpacked, this.componentPath(component.digest));
      await fs.chmod(this.componentPath(component.digest), 0o555);
      await syncDirectory(this.root);
      return this.componentPath(component.digest);
    } finally {
      await removeTree(temporary);
    }
  }
  async collect(protectedDigests, { operations = {} } = {}) {
    await this.initialize();
    const removed = [];
    for (const entry of await fs.readdir(this.root, { withFileTypes: true })) {
      if (entry.name === ".staging") continue;
      assert(
        entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name),
        "Unknown ownership in the artifact store requires repair.",
      );
      const digest = `sha256:${entry.name}`;
      if (!protectedDigests.has(digest)) {
        await removeTree(this.componentPath(digest));
        removed.push(digest);
      }
    }
    const retiredAttempts = new Set(
      Object.values(operations)
        .filter((operation) => ["active", "failed"].includes(operation.stage))
        .map((operation) => operation.attempt),
    );
    for (const entry of await fs.readdir(this.staging, {
      withFileTypes: true,
    })) {
      const match =
        /^(?:component|validation)-([a-f0-9-]{36})-[a-zA-Z0-9]{6}$/.exec(
          entry.name,
        );
      if (entry.isDirectory() && match && retiredAttempts.has(match[1]))
        await removeTree(path.join(this.staging, entry.name));
    }
    await syncDirectory(this.root);
    return removed;
  }
}

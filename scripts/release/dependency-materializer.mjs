import assert from "node:assert/strict";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

const MAX_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 100_000;
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_LOCK_BYTES = 32 * 1024 * 1024;
const RESERVED = new Set([
  ".cloudx",
  ".git",
  ".hg",
  ".svn",
  ".cache",
  ".npm",
  ".yarn",
  ".pnpm-store",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".config",
  ".local",
  ".secrets",
  ".npmrc",
  ".netrc",
  ".pypirc",
  "user-state",
  "user_state",
]);

function boundedLimit(value, maximum) {
  assert(
    Number.isSafeInteger(value) && value > 0 && value <= maximum,
    `A positive integer limit of at most ${maximum} is required.`,
  );
  return value;
}

function canonicalPath(file) {
  assert(
    typeof file === "string" &&
      file.length <= 4096 &&
      path.isAbsolute(file) &&
      path.normalize(file) === file &&
      !/[\u0000-\u001f\u007f\\]/u.test(file),
    "An absolute canonical path without links is required.",
  );
}

function within(root, file) {
  return file === root || file.startsWith(root + path.sep);
}

function safeName(name) {
  assert(
    name.length <= 255 &&
      name.isWellFormed() &&
      !/[\u0000-\u001f\u007f\\:]/u.test(name),
    "A bounded portable package-owned path is required.",
  );
  const lower = name.toLowerCase();
  assert(
    !RESERVED.has(lower) && lower !== ".env" && !lower.startsWith(".env."),
    "Package input contains a reserved state, secret, or cache path.",
  );
}

function packageName(name) {
  assert(
    typeof name === "string" &&
      name.length <= 214 &&
      /^(?:@[a-zA-Z0-9_~][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9_~][a-zA-Z0-9._~-]*$/.test(
        name,
      ) &&
      !name.split("/").includes("node_modules"),
    "An installed package name and canonical node_modules layout are required.",
  );
  for (const segment of name.split("/")) safeName(segment);
  return name;
}

function object(value, message) {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    message,
  );
  return value;
}

function runtimeDependencies(manifest) {
  const edges = new Map();
  const requiredPeers = new Set();
  const metadata =
    manifest.peerDependenciesMeta === undefined
      ? {}
      : object(
          manifest.peerDependenciesMeta,
          "Invalid peer dependency metadata.",
        );
  for (const field of [
    "peerDependencies",
    "dependencies",
    "optionalDependencies",
  ]) {
    const dependencies =
      manifest[field] === undefined
        ? {}
        : object(manifest[field], "Invalid dependency manifest map.");
    for (const [name, specifier] of Object.entries(dependencies)) {
      packageName(name);
      assert(
        typeof specifier === "string" &&
          specifier.length > 0 &&
          specifier.length <= 4096,
        "A bounded dependency specifier is required.",
      );
      const kind = field === "peerDependencies" ? "peer" : "dependency";
      let optional = field === "optionalDependencies";
      if (kind === "peer") {
        const peer = Object.hasOwn(metadata, name)
          ? object(metadata[name], "Invalid peer dependency metadata.")
          : {};
        assert(
          peer.optional === undefined || typeof peer.optional === "boolean",
          "Peer optional metadata must be boolean.",
        );
        optional = peer.optional === true;
        if (!optional) requiredPeers.add(name);
      }
      edges.set(name, {
        name,
        specifier,
        optional: optional && !requiredPeers.has(name),
        kind,
      });
    }
  }
  return [...edges.values()].sort((left, right) =>
    compare(left.name, right.name),
  );
}

function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function unchanged(before, after, file) {
  assert(
    ["dev", "ino", "size", "mode", "nlink", "mtimeNs", "ctimeNs"].every(
      (field) => before[field] === after[field],
    ),
    `Source identity changed: ${file}`,
  );
}

function regular(info) {
  assert(
    info.isFile() && info.nlink === 1n,
    "Package input must be a regular singly-linked file without links.",
  );
  assert(
    !(info.mode & 0o7000n),
    "Package input must not have privileged modes.",
  );
}

async function existing(file) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

class SourceSnapshots {
  directories = new Map();
  files = new Map();
  absent = new Set();
  entries = 0;
  bytes = 0;

  constructor(root, maxBytes, maxFiles) {
    this.root = root;
    this.maxBytes = maxBytes + MAX_LOCK_BYTES;
    this.maxEntries = maxFiles * 4 + 1024;
  }

  async directory(directory, optional = false) {
    canonicalPath(directory);
    assert(
      within(this.root, directory),
      "Source roots must remain inside the repository.",
    );
    if (
      directory !== this.root &&
      !(await this.directory(path.dirname(directory), optional))
    )
      return undefined;
    let info;
    try {
      info = await fs.lstat(directory, { bigint: true });
    } catch (error) {
      if (optional && error.code === "ENOENT") {
        this.absent.add(directory);
        return undefined;
      }
      throw error;
    }
    assert(
      info.isDirectory() && !info.isSymbolicLink(),
      "A canonical source directory without links is required.",
    );
    assert(
      (await fs.realpath(directory)) === directory,
      "A canonical source directory without links is required.",
    );
    const previous = this.directories.get(directory);
    if (previous) unchanged(previous, info, directory);
    else {
      assert(
        this.directories.size < this.maxEntries,
        "Source directory limit exceeded.",
      );
      this.directories.set(directory, info);
    }
    return info;
  }

  async file(file, limit) {
    await this.directory(path.dirname(file));
    const info = await fs.lstat(file, { bigint: true });
    regular(info);
    assert(
      info.size <= BigInt(limit),
      `Source file exceeds its bounded bytes limit: ${file}`,
    );
    const cached = this.files.get(file);
    if (cached) {
      unchanged(cached.info, info, file);
      return cached;
    }
    assert(
      this.bytes + Number(info.size) <= this.maxBytes,
      "Source snapshot bytes limit exceeded.",
    );
    assert(
      this.files.size < this.maxEntries,
      "Source snapshot file limit exceeded.",
    );
    const handle = await fs.open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = await handle.stat({ bigint: true });
      regular(opened);
      unchanged(info, opened, file);
      const bytes = Buffer.alloc(Number(info.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        assert(bytesRead > 0, `Source identity changed while reading: ${file}`);
        offset += bytesRead;
      }
      const { bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, offset);
      assert(bytesRead === 0, `Source identity changed while reading: ${file}`);
      unchanged(info, await handle.stat({ bigint: true }), file);
      unchanged(info, await fs.lstat(file, { bigint: true }), file);
      await this.directory(path.dirname(file));
      const snapshot = { bytes, info };
      this.files.set(file, snapshot);
      this.bytes += bytes.length;
      return snapshot;
    } finally {
      await handle.close();
    }
  }

  async names(directory) {
    await this.directory(directory);
    const reader = await fs.opendir(directory);
    const names = [];
    try {
      for (
        let entry = await reader.read();
        entry;
        entry = await reader.read()
      ) {
        assert(
          ++this.entries <= this.maxEntries,
          "Package entry limit exceeded.",
        );
        safeName(entry.name);
        names.push(entry.name);
      }
    } finally {
      await reader.close();
    }
    await this.directory(directory);
    return names.sort();
  }

  async verify() {
    for (const [file, info] of this.directories)
      unchanged(info, await fs.lstat(file, { bigint: true }), file);
    for (const [file, snapshot] of this.files)
      unchanged(snapshot.info, await fs.lstat(file, { bigint: true }), file);
    for (const file of this.absent) {
      let exists = true;
      try {
        await fs.lstat(file);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        exists = false;
      }
      assert(!exists, `Absent dependency source identity changed: ${file}`);
    }
  }
}

class PackageMaterialization {
  files = new Map();
  directories = new Map();
  packages = new Map();
  pending = [];
  absentOptional = [];
  totalBytes = 0;
  destinationDirectories = new Map();
  createdDirectories = new Set();

  constructor(options, directory) {
    Object.assign(this, options);
    this.directory = directory;
    this.repository = path.dirname(this.lockFile);
    this.snapshots = new SourceSnapshots(
      this.repository,
      this.maxBytes,
      this.maxFiles,
    );
  }

  outputFor(directory) {
    canonicalPath(directory);
    assert(
      directory !== this.dependencyDirectory &&
        within(this.dependencyDirectory, directory),
      "Package source roots must be inside dependencyDirectory.",
    );
    const output = `node_modules/${path.relative(this.dependencyDirectory, directory).split(path.sep).join("/")}`;
    const parts = output.split("/");
    assert(parts.length <= 128, "Package layout depth limit exceeded.");
    let name;
    for (let index = 0; index < parts.length;) {
      assert(
        parts[index++] === "node_modules",
        "Package source must use an installed node_modules layout, not a state root.",
      );
      name = parts[index++];
      if (name?.startsWith("@")) name += `/${parts[index++]}`;
      packageName(name);
    }
    return { output, name };
  }

  enqueue({ directory, output }) {
    const previous = this.packages.get(output);
    assert(
      !previous || previous.directory === directory,
      "Conflicting dependency destination or version.",
    );
    const expected = this.outputFor(directory);
    assert(
      output === expected.output,
      "Package destination must preserve the actual installed Node layout.",
    );
    if (previous) return;
    assert(
      this.packages.size < this.maxFiles,
      "Installed package count limit exceeded.",
    );
    const entry = { directory, output, name: expected.name };
    this.packages.set(output, entry);
    this.pending.push(entry);
  }

  async resolve(directory, { name, optional }) {
    const candidates = [];
    for (
      let current = directory;
      within(this.repository, current);
      current = path.dirname(current)
    ) {
      if (path.basename(current) === "node_modules") continue;
      const candidate = path.join(current, "node_modules", name);
      candidates.push({
        directory: candidate,
        output: path.relative(this.repository, candidate).split(path.sep).join("/"),
      });
    }
    const expected = candidates.find(({ output }) =>
      Object.hasOwn(this.lock.packages, output),
    );
    for (const candidate of candidates) {
      const installed = await this.snapshots.directory(candidate.directory, true);
      assert(
        installed || candidate !== expected || optional,
        `Missing required dependency ${name} at locked location: ${candidate.output}`,
      );
      if (!installed) continue;
      assert(
        !expected || candidate === expected,
        `Installed dependency location differs from lock for ${name}: expected ${expected?.output}, found ${candidate.output}`,
      );
      return candidate.directory;
    }
    return undefined;
  }

  async walk(entry, relative = "") {
    assert(
      relative.split("/").length <= 128,
      "Package-owned layout depth limit exceeded.",
    );
    const source = path.join(entry.directory, relative);
    const output = relative ? `${entry.output}/${relative}` : entry.output;
    const info = await this.snapshots.directory(source);
    this.directories.set(output, Number(info.mode & 0o777n));
    for (const name of await this.snapshots.names(source)) {
      const child = relative ? `${relative}/${name}` : name;
      const file = path.join(entry.directory, child);
      canonicalPath(file);
      const childInfo = await fs.lstat(file, { bigint: true });
      assert(
        !childInfo.isSymbolicLink(),
        "Package-owned inputs must not contain links.",
      );
      if (childInfo.isDirectory()) {
        await this.snapshots.directory(file);
        if (name !== "node_modules") await this.walk(entry, child);
        continue;
      }
      regular(childInfo);
      assert(
        name !== "node_modules",
        "Nested node_modules must be a regular directory without links.",
      );
      assert(
        this.files.size < this.maxFiles,
        "Materialized file limit exceeded.",
      );
      const size = Number(childInfo.size);
      assert(
        this.totalBytes + size <= this.maxBytes,
        "Materialized bytes limit exceeded.",
      );
      const snapshot = await this.snapshots.file(file, MAX_FILE_BYTES);
      unchanged(childInfo, snapshot.info, file);
      const destination = `${entry.output}/${child}`;
      assert(
        !this.files.has(destination),
        "Conflicting dependency file destination.",
      );
      this.files.set(destination, {
        snapshot,
        inventory: {
          path: destination,
          size,
          mode: Number(snapshot.info.mode & 0o777n),
          digest: `sha256:${createHash("sha256").update(snapshot.bytes).digest("hex")}`,
        },
      });
      this.totalBytes += size;
      entry.bytes += size;
      entry.files++;
    }
  }

  async collect(entry) {
    const manifestFile = path.join(entry.directory, "package.json");
    const snapshot = await this.snapshots.file(
      manifestFile,
      MAX_MANIFEST_BYTES,
    );
    const manifest = object(
      JSON.parse(snapshot.bytes.toString("utf8")),
      "An installed dependency manifest is required.",
    );
    const locked = object(
      this.lock.packages[entry.output],
      `Package is missing from lock: ${entry.output}`,
    );
    assert(!locked.link, "Linked lock packages cannot be materialized.");
    assert(
      typeof manifest.version === "string" &&
        /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(manifest.version) &&
        manifest.version === locked.version,
      `Installed package version differs from lock: ${entry.output}`,
    );
    assert(
      manifest.name === (locked.name ?? entry.name),
      `Installed manifest name differs from lock: ${entry.output}`,
    );
    packageName(manifest.name);
    const dependencies = runtimeDependencies(manifest);
    assert(
      JSON.stringify(dependencies) ===
        JSON.stringify(runtimeDependencies(locked)),
      `Installed dependency manifest differs from lock: ${entry.output}`,
    );
    Object.assign(entry, {
      name: manifest.name,
      version: manifest.version,
      bytes: 0,
      files: 0,
    });
    await this.walk(entry);
    for (const dependency of dependencies) {
      const directory = await this.resolve(entry.directory, dependency);
      if (directory)
        this.enqueue({ directory, output: this.outputFor(directory).output });
      else {
        assert(
          dependency.optional,
          `Missing required dependency ${dependency.name} for ${entry.output}`,
        );
        this.absentOptional.push({
          parent: entry.output,
          name: dependency.name,
          specifier: dependency.specifier,
          status: "absent",
          kind: dependency.kind,
        });
      }
    }
  }

  async destinationDirectory(directory, create = false) {
    assert(
      within(this.directory, directory),
      "Dependency destination must remain inside staging.",
    );
    if (
      directory !== this.directory &&
      !(await this.destinationDirectory(path.dirname(directory), create))
    )
      return undefined;
    let info = await existing(directory);
    assert(
      directory !== this.directory || info,
      "Staging destination root identity changed.",
    );
    if (!info && create) {
      await fs.mkdir(directory, { mode: 0o700 });
      info = await fs.lstat(directory, { bigint: true });
      this.createdDirectories.add(directory);
    }
    if (!info) return undefined;
    assert(
      info.isDirectory() && (await fs.realpath(directory)) === directory,
      "Staging destination identity changed or contains a link or file collision.",
    );
    const previous = this.destinationDirectories.get(directory);
    if (previous)
      assert(
        ["dev", "ino", "mode", "uid", "gid"].every(
          (field) => info[field] === previous[field],
        ),
        "Staging destination directory identity changed.",
      );
    else this.destinationDirectories.set(directory, info);
    return info;
  }

  async write() {
    await this.destinationDirectory(this.directory);
    for (const relative of this.directories.keys())
      await this.destinationDirectory(path.join(this.directory, relative));
    for (const relative of this.files.keys()) {
      const file = path.join(this.directory, relative);
      if (await this.destinationDirectory(path.dirname(file)))
        assert(
          !(await existing(file)),
          `Dependency destination collision: ${relative}`,
        );
    }
    for (const relative of [...this.directories.keys()].sort())
      await this.destinationDirectory(
        path.join(this.directory, relative),
        true,
      );
    const written = new Map();
    for (const [relative, { snapshot, inventory }] of [...this.files].sort(
      ([left], [right]) => compare(left, right),
    )) {
      const file = path.join(this.directory, relative);
      const parent = path.dirname(file);
      await this.destinationDirectory(parent);
      const handle = await fs.open(
        file,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
        0o600,
      );
      try {
        regular(await handle.stat({ bigint: true }));
        await handle.writeFile(snapshot.bytes);
        await handle.chmod(inventory.mode);
        const info = await handle.stat({ bigint: true });
        regular(info);
        unchanged(info, await fs.lstat(file, { bigint: true }), file);
        written.set(file, info);
      } finally {
        await handle.close();
      }
      await this.destinationDirectory(parent);
    }
    await this.snapshots.verify();
    for (const [file, info] of written)
      unchanged(info, await fs.lstat(file, { bigint: true }), file);
    for (const [relative, mode] of [...this.directories].sort(
      ([left], [right]) => compare(right, left),
    )) {
      const directory = path.join(this.directory, relative);
      if (this.createdDirectories.has(directory))
        await fs.chmod(directory, mode);
    }
  }

  async run(packages) {
    await this.snapshots.directory(this.repository);
    await this.snapshots.directory(this.dependencyDirectory);
    const lock = await this.snapshots.file(this.lockFile, MAX_LOCK_BYTES);
    this.lock = object(
      JSON.parse(lock.bytes.toString("utf8")),
      "A package lock is required.",
    );
    assert(
      this.lock.lockfileVersion === 3,
      "Dependency materialization requires package-lock schema 3.",
    );
    object(this.lock.packages, "The lock packages inventory is required.");
    canonicalPath(this.directory);
    assert(
      !within(this.dependencyDirectory, this.directory) &&
        !within(this.directory, this.dependencyDirectory),
      "Staging and dependency source roots must not overlap.",
    );
    const stage = await fs.lstat(this.directory, { bigint: true });
    assert(
      stage.isDirectory() &&
        (await fs.realpath(this.directory)) === this.directory,
      "An existing canonical staging directory without links is required.",
    );
    assert(
      (stage.mode & 0o077n) === 0n && stage.uid === BigInt(process.getuid()),
      "A private, owned staging directory is required.",
    );
    this.destinationDirectories.set(this.directory, stage);
    assert(
      Array.isArray(packages) && packages.length <= this.maxFiles,
      "A bounded package seed array is required.",
    );
    for (const seed of packages)
      this.enqueue(object(seed, "A package seed is required."));
    for (let index = 0; index < this.pending.length; index++)
      await this.collect(this.pending[index]);
    await this.snapshots.verify();
    await this.write();
    return {
      files: [...this.files.values()]
        .map((entry) => entry.inventory)
        .sort((left, right) => compare(left.path, right.path)),
      packages: [...this.packages.values()].sort((left, right) =>
        compare(left.output, right.output),
      ),
      absentOptional: this.absentOptional.sort((left, right) =>
        compare(`${left.parent}/${left.name}`, `${right.parent}/${right.name}`),
      ),
      totalBytes: this.totalBytes,
      totalFiles: this.files.size,
    };
  }
}

export class DependencyMaterializer {
  #options;

  constructor({
    dependencyDirectory,
    lockFile,
    maxBytes = MAX_BYTES,
    maxFiles = MAX_FILES,
  }) {
    canonicalPath(dependencyDirectory);
    canonicalPath(lockFile);
    assert(
      path.basename(lockFile) === "package-lock.json" &&
        dependencyDirectory ===
          path.join(path.dirname(lockFile), "node_modules"),
      "dependencyDirectory must be the exact repository node_modules beside package-lock.json.",
    );
    safeName(path.basename(path.dirname(lockFile)));
    this.#options = {
      dependencyDirectory,
      lockFile,
      maxBytes: boundedLimit(maxBytes, MAX_BYTES),
      maxFiles: boundedLimit(maxFiles, MAX_FILES),
    };
  }

  async materialize({ packages, directory }) {
    return new PackageMaterialization(this.#options, directory).run(packages);
  }
}

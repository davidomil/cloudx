import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildManagedHostBridge } from "../release/build-managed-host-bridge.mjs";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const nodeVersion = "22.23.1";
const operations = [
  "observeSelf",
  "observeService",
  "claimMain",
  "restrictNotifications",
  "waitParentRetirement",
  "ready",
  "runtimeDependencies",
  "placeSelfScope",
  "observeSelfScope",
  "observeRoleScope",
];
const libraryNames = ["libc.so.6", "libsystemd.so.0"];

async function boundedText(file, limit) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    assert(
      (await handle.stat()).isFile(),
      "Smoke metadata must be a regular file.",
    );
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    assert(length <= limit, "Smoke metadata exceeds its explicit byte bound.");
    return bytes.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}

export async function nodeSdkHeaders(executable, version) {
  assert(
    version === nodeVersion,
    "The bridge smoke requires the exact Node22.23.1 interpreter and SDK.",
  );
  assert(
    path.isAbsolute(executable) &&
      (await fs.realpath(executable)) === executable &&
      path.basename(executable) === "node" &&
      path.basename(path.dirname(executable)) === "bin",
    "The running Node SDK executable must be canonical.",
  );
  const headers = path.resolve(path.dirname(executable), "../include/node");
  assert(
    (await fs.realpath(headers)) === headers,
    "The adjacent Node SDK headers must be canonical.",
  );
  const versionHeader = await boundedText(
    path.join(headers, "node_version.h"),
    64 * 1024,
  );
  const actual = ["MAJOR", "MINOR", "PATCH"]
    .map((part) => {
      const matches = [
        ...versionHeader.matchAll(
          new RegExp(
            `^#define[ \\t]+NODE_${part}_VERSION[ \\t]+(\\d+)[ \\t]*$`,
            "gm",
          ),
        ),
      ];
      assert(matches.length === 1, "The Node SDK version header is malformed.");
      return matches[0][1];
    })
    .join(".");
  assert(
    actual === version,
    "Adjacent SDK headers differ from the running Node22.23.1 distribution.",
  );
  assert(
    (await boundedText(path.join(headers, "node_api.h"), 64 * 1024)).length > 0,
    "The selected SDK must contain the actual Node-API header.",
  );
  return headers;
}

export async function readUbuntuRelease(file) {
  const text = await boundedText(await fs.realpath(file), 16 * 1024);
  assert(
    /^ID=ubuntu$/m.test(text) && /^VERSION_ID="26\.04"$/m.test(text),
    "The smoke requires actual Ubuntu26.04.",
  );
  return { id: "ubuntu", versionId: "26.04" };
}

export function parseSelfFacts(proc, processFacts) {
  const { pid, parentPID, uid } = processFacts;
  assert(
    Number.isSafeInteger(pid) &&
      pid > 0 &&
      Number.isSafeInteger(parentPID) &&
      parentPID > 0 &&
      Number.isSafeInteger(uid) &&
      uid >= 0,
    "Self process identities must be explicit integers.",
  );
  assert(
    proc.stat.startsWith(`${pid} (`),
    "The proc PID differs from this process.",
  );
  const closing = proc.stat.lastIndexOf(") ");
  assert(closing >= 0, "Malformed self stat command.");
  const fields = proc.stat
    .slice(closing + 2)
    .trim()
    .split(/\s+/);
  assert(
    fields.length >= 20 &&
      Number(fields[1]) === parentPID &&
      /^[1-9]\d*$/.test(fields[19]),
    "Self parent PID or start time differs from proc metadata.",
  );
  assert(
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\n$/.test(proc.bootId),
    "Malformed actual boot ID.",
  );
  const group = /^0::(\/[^\n]*)\n$/.exec(proc.cgroup);
  assert(group, "The smoke requires one actual unified cgroup entry.");
  assert(
    typeof proc.executable === "string" &&
      path.isAbsolute(proc.executable) &&
      !proc.executable.includes("\0"),
    "The self executable must be an absolute path.",
  );
  for (const [name, kind] of [
    ["pidNamespace", "pid"],
    ["mountNamespace", "mnt"],
    ["networkNamespace", "net"],
  ])
    assert(
      new RegExp(`^${kind}:\\[[1-9]\\d*\\]$`).test(proc[name]),
      "Malformed actual self namespace.",
    );
  return {
    pid,
    parentPID,
    uid,
    bootId: proc.bootId.trim(),
    startTime: fields[19],
    controlGroup: group[1],
    executable: proc.executable,
    pidNamespace: proc.pidNamespace,
    mountNamespace: proc.mountNamespace,
    networkNamespace: proc.networkNamespace,
  };
}

export function verifyAddonSelf(native, expectedSelf) {
  assert(
    native && typeof native === "object",
    "The native export contract must be an object.",
  );
  const keys = Reflect.ownKeys(native);
  assert(
    keys.every((key) => typeof key === "string") &&
      keys.sort().join() === ["contract", ...operations].sort().join() &&
      native.contract === "cloudx-managed-host-bridge-v2" &&
      operations.every((name) => typeof native[name] === "function"),
    "The native export contract differs from the fixed bridge contract.",
  );
  const self = native.observeSelf();
  assert.deepEqual(
    self,
    expectedSelf,
    "The native self observation differs from independent process/proc facts.",
  );
  const libraries = native.runtimeDependencies();
  assert(
    libraries &&
      typeof libraries === "object" &&
      Reflect.ownKeys(libraries).every((key) => typeof key === "string") &&
      Reflect.ownKeys(libraries).sort().join() === libraryNames.join() &&
      Object.values(libraries).every(
        (file) =>
          typeof file === "string" &&
          path.isAbsolute(file) &&
          file.length < 4096 &&
          !/[\0\n]/.test(file),
      ),
    "Actual dladdr dependency paths must match the fixed direct dependency set.",
  );
  return { self, libraries };
}

export async function observeLoadedLibraries(libraries, mappedPaths) {
  const observed = {};
  for (const [name, requestedPath] of Object.entries(libraries)) {
    const file = await fs.realpath(requestedPath);
    assert(
      mappedPaths.has(file),
      "The dladdr dependency must be mapped in this exact process.",
    );
    const handle = await fs.open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await handle.stat({ bigint: true });
      const limit = 64n * 1024n ** 2n;
      assert(
        before.isFile() &&
          before.size >= 4n &&
          before.size <= limit &&
          (before.mode & 0o022n) === 0n,
        "Observed libraries must be bounded regular files without group/other write access.",
      );
      const hash = createHash("sha256");
      let length = 0n;
      let header = Buffer.alloc(0);
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        length += BigInt(chunk.length);
        assert(
          length <= limit,
          "Observed library bytes exceed the smoke bound.",
        );
        if (header.length < 4)
          header = Buffer.concat([
            header,
            chunk.subarray(0, 4 - header.length),
          ]);
        hash.update(chunk);
      }
      assert(
        header.equals(Buffer.from([127, 69, 76, 70])),
        "Observed library bytes must be ELF.",
      );
      const identity = (stat) =>
        [
          stat.dev,
          stat.ino,
          stat.size,
          stat.mode,
          stat.uid,
          stat.gid,
          stat.mtimeNs,
          stat.ctimeNs,
        ]
          .map(String)
          .join(":");
      assert(
        length === before.size &&
          identity(before) === identity(await handle.stat({ bigint: true })) &&
          identity(before) === identity(await fs.lstat(file, { bigint: true })),
        "Observed library identity changed during the smoke.",
      );
      observed[name] = {
        requestedPath,
        path: file,
        size: Number(length),
        digest: `sha256:${hash.digest("hex")}`,
        mode: Number(before.mode & 0o777n),
        uid: Number(before.uid),
        device: String(before.dev),
        inode: String(before.ino),
      };
    } finally {
      await handle.close();
    }
  }
  return observed;
}

async function git(args) {
  const { stdout } = await execute("/usr/bin/git", args, {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 256 * 1024,
  });
  return stdout.trim();
}

async function selfFacts() {
  const proc = {};
  for (const [name, file, limit] of [
    ["stat", "/proc/self/stat", 8192],
    ["bootId", "/proc/sys/kernel/random/boot_id", 64],
    ["cgroup", "/proc/self/cgroup", 8192],
  ])
    proc[name] = await boundedText(file, limit);
  for (const [name, file] of [
    ["executable", "/proc/self/exe"],
    ["pidNamespace", "/proc/self/ns/pid"],
    ["mountNamespace", "/proc/self/ns/mnt"],
    ["networkNamespace", "/proc/self/ns/net"],
  ])
    proc[name] = await fs.readlink(file);
  assert(
    proc.executable === (await fs.realpath(process.execPath)),
    "Proc executable differs from the running SDK interpreter.",
  );
  return parseSelfFacts(proc, {
    pid: process.pid,
    parentPID: process.ppid,
    uid: process.getuid(),
  });
}

export async function runManagedBridgeSmoke(outputDirectory) {
  assert(
    process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_ENVIRONMENT === "github-hosted",
    "This full smoke runs only on a disposable GitHub-hosted CI runner.",
  );
  assert(
    process.platform === "linux" &&
      process.arch === "x64" &&
      process.versions.node === nodeVersion &&
      Number(process.versions.napi) >= 8 &&
      process.getuid() > 0 &&
      process.getuid() === process.geteuid(),
    "The smoke requires an unprivileged Linux x64 Node22.23.1/Node-API8 process.",
  );
  assert(
    !["LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT"].some(
      (name) => process.env[name],
    ),
    "Loader injection is not part of this smoke.",
  );
  assert(
    typeof process.env.RUNNER_TEMP === "string" &&
      path.isAbsolute(process.env.RUNNER_TEMP) &&
      outputDirectory ===
        path.join(
          await fs.realpath(process.env.RUNNER_TEMP),
          "managed-bridge-smoke",
        ) &&
      (await fs.realpath(outputDirectory)) === outputDirectory,
    "Use the canonical dedicated runner evidence directory.",
  );
  const directory = await fs.lstat(outputDirectory);
  assert(
    directory.isDirectory() &&
      directory.uid === process.getuid() &&
      (directory.mode & 0o777) === 0o700,
    "The smoke evidence directory must be private and owned.",
  );
  const report = {
    kind: "managed-bridge-self-smoke",
    scope: "build-load-self-only",
    result: "failed",
    phase: "prerequisites",
    node: {
      version: process.version,
      executable: process.execPath,
      napi: process.versions.napi,
    },
    limitations: [
      "No production HostABI approval.",
      "No manager operations or systemd handoff acceptance.",
    ],
  };
  try {
    report.os = await readUbuntuRelease("/etc/os-release");
    assert(
      /^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA ?? ""),
      "The smoke requires an exact workflow source SHA.",
    );
    assert(
      (await git(["rev-parse", "HEAD"])) === process.env.GITHUB_SHA &&
        (await git(["status", "--porcelain=v1", "--untracked-files=all"])) ===
          "",
      "The smoke must compile the exact clean checked-out source.",
    );
    report.source = {
      head: process.env.GITHUB_SHA,
      tree: await git(["rev-parse", "HEAD^{tree}"]),
    };
    const executable = await fs.realpath(process.execPath);
    const nodeIncludeDirectory = await nodeSdkHeaders(
      executable,
      process.versions.node,
    );
    report.phase = "compile";
    report.build = await buildManagedHostBridge({
      compiler: "/usr/bin/cc",
      pkgConfig: "/usr/bin/pkg-config",
      nodeIncludeDirectory,
      outputDirectory: path.join(outputDirectory, "build"),
    });
    assert(
      report.build.nodeApi === 8 &&
        report.build.nativeContract === "cloudx-managed-host-bridge-v2" &&
        Array.isArray(report.build.nativeExports) &&
        [...report.build.nativeExports].sort().join() === [...operations].sort().join() &&
        report.build.arguments.includes("-DNAPI_VERSION=8") &&
        /^\d/.test(report.build.systemdVersion) &&
        Number.parseInt(report.build.systemdVersion, 10) >= 259,
      "The actual addon build must target Node-API8 and use Ubuntu26 libsystemd metadata.",
    );
    report.phase = "direct-load-self";
    const native = require(report.build.file);
    const observation = verifyAddonSelf(native, await selfFacts());
    report.self = observation.self;
    const maps = await boundedText("/proc/self/maps", 1024 * 1024);
    const mappedPaths = new Set(
      maps
        .split("\n")
        .map((line) => /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/.exec(line)?.[1])
        .filter(Boolean),
    );
    const { addon, ...loadedLibraries } = await observeLoadedLibraries(
      { addon: report.build.file, ...observation.libraries },
      mappedPaths,
    );
    assert(
      addon.path ===
        path.join(outputDirectory, "build", "managed-host-bridge.node") &&
        addon.digest === report.build.digest,
      "The actual mapped addon must match the freshly built artifact path and digest.",
    );
    report.loadedAddon = addon;
    report.loadedLibraries = loadedLibraries;
    assert(
      (await git(["status", "--porcelain=v1", "--untracked-files=all"])) === "",
      "The native smoke changed checked source.",
    );
    report.phase = "complete";
    report.result = "passed";
  } catch (error) {
    report.error = String(error.message).slice(0, 4096);
    throw error;
  } finally {
    await fs.writeFile(
      path.join(outputDirectory, "report.json"),
      JSON.stringify(report, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
  return report;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  Promise.resolve()
    .then(() => {
      assert(
        args.length === 1 && path.isAbsolute(args[0]),
        "Usage: managed-bridge-smoke.mjs ABSOLUTE_RUNNER_EVIDENCE_DIRECTORY",
      );
      return runManagedBridgeSmoke(args[0]);
    })
    .then(
      () =>
        console.log(
          "Managed bridge build/load/self smoke passed; no manager or production ABI approval.",
        ),
      (error) => {
        console.error(error.message);
        process.exitCode = 1;
      },
    );
}

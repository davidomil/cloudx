import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { ApprovedReleaseCatalog } from "../catalog.mjs";
import { packComponent } from "../pack.mjs";
import { NativeArtifactProducer } from "../native-artifact-producer.mjs";
import { canonicalJson, manifestDigest } from "../manifest.mjs";

export function inertElf(marker, needed = []) {
  const strings = Buffer.from("\0" + needed.join("\0") + "\0");
  const bytes = Buffer.alloc(512 + strings.length + marker.length);
  bytes.set([127, 69, 76, 70, 2, 1]);
  bytes.writeUInt16LE(process.arch === "arm64" ? 183 : 62, 18);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(2, 56);
  bytes.writeUInt32LE(1, 64);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 96);
  bytes.writeUInt32LE(2, 120);
  bytes.writeBigUInt64LE(256n, 128);
  bytes.writeBigUInt64LE(BigInt((needed.length + 3) * 16), 152);
  const entries = [[5, 512], [10, strings.length]];
  let offset = 1;
  for (const name of needed) {
    entries.push([1, offset]);
    offset += Buffer.byteLength(name) + 1;
  }
  entries.forEach(([tag, value], index) => {
    bytes.writeBigInt64LE(BigInt(tag), 256 + index * 16);
    bytes.writeBigUInt64LE(BigInt(value), 264 + index * 16);
  });
  strings.copy(bytes, 512);
  bytes.write(marker, 512 + strings.length);
  return bytes;
}

export async function managedSeedFixture(root, change = () => {}, changes = {}) {
  const distributionDirectory = path.join(root, "distribution");
  const approvalDirectory = path.join(root, "approvals");
  await fs.mkdir(distributionDirectory, { mode: 0o700 });
  await fs.mkdir(approvalDirectory, { mode: 0o700 });
  const pack = async (id, files, dependencies = []) => {
    if (changes.singleFile === id) {
      if (files.length !== 1) throw new Error("The inert single-file fixture requires exactly one file.");
      const [file, contents, mode = 0o444] = files[0];
      const bytes = Buffer.from(contents);
      const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
      await fs.writeFile(path.join(distributionDirectory, digest.slice(7) + ".bin"), bytes, { mode: 0o444 });
      return new NativeArtifactProducer({ artifactDirectory: distributionDirectory }).produceSingleFile({
        id, version: "1.0.0", path: file, mode, dependencies,
        pin: { digest, size: bytes.length, url: "https://fixture.invalid/inert.bin",
          provenance: "Inert literal parser fixture, not vendor or native qualification" },
      });
    }
    const directory = path.join(root, id);
    await fs.mkdir(directory, { mode: 0o700 });
    for (const [name, bytes, mode = 0o444] of files) {
      await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(directory, name), bytes, { mode });
    }
    return packComponent({ id, version: "1.0.0", directory, outputDirectory: distributionDirectory,
      sourceBaseUrl: "https://fixture.invalid/", provenance: "Inert byte parser fixture; never executable product qualification", dependencies });
  };
  const python = { schema: 1, kind: "managed-python-prefix-v1", platform: { os: "linux", arch: process.arch },
    build: { version: "3.13.1", abi: "inert-fixture-not-executable" }, prefix: ".", executable: "bin/python",
    stdlib: "lib/python", extensions: "lib/python/extensions", importSearch: ["lib/python", "lib/python/extensions"],
    absentSearch: ["lib/python.zip"], flags: ["-I", "-S", "-B"], ...changes.python };
  const rootfs = await pack("rootfs", [["bin/python", inertElf("python"), 0o555],
    ["lib/python/os.py", "inert"], ["lib/python/extensions/empty", "inert"], ["python.json", canonicalJson(python)],
    ["candidate-runner.py", await fs.readFile(new URL("../candidate-runner.py", import.meta.url))]]);
  const node = await pack("node", [["bin/node", inertElf("node"), 0o555]]);
  const bridge = await pack("bridge", [["bridge.node", inertElf("bridge", ["libsystemd.so.0", "libc.so.6"]), 0o555],
    ["lib/libsystemd.so.0", inertElf("libsystemd"), 0o555], ["lib/libc.so.6", inertElf("libc"), 0o555]]);
  const reference = (componentId, file) => ({ componentId, path: file });
  const elf = (file, needed = []) => ({ file, interpreter: null, needed, rpath: null, runpath: null });
  const host = { schema: 1, kind: "external-host-abi-v1", ownership: "external-no-gc",
    platform: { os: "linux", arch: process.arch, kernelRelease: os.release(), cpuFeatures: [] },
    facilities: ["procfs", "subreaper", "parent-death-signal"], files: [], links: [], directories: [],
    elf: [elf(reference("node", "bin/node")), elf(reference("rootfs", "bin/python")),
      elf(reference("bridge", "bridge.node"), [
        { name: "libsystemd.so.0", file: reference("bridge", "lib/libsystemd.so.0") },
        { name: "libc.so.6", file: reference("bridge", "lib/libc.so.6") }]),
      elf(reference("bridge", "lib/libsystemd.so.0")), elf(reference("bridge", "lib/libc.so.6"))],
    runtimeLoads: [], resolver: { cache: null, searchDirectories: [], environment: "clean-loader-python-v1" } };
  Object.assign(host, changes.host);
  const abi = await pack("abi", [["host.json", canonicalJson(host)]]);
  const profile = { id: "fixture-finite", rootfsComponentId: rootfs.id, rootfsDigest: rootfs.digest,
    pythonPath: "/bin/python", runnerPath: "/candidate-runner.py", memoryBytes: 16777216, maxProcesses: 8,
    cpuQuotaPercent: 10, cpuTimeMs: 1000, wallTimeMs: 2000, stopTimeoutMs: 500,
    fixtureBytes: 4096, fixtureInodes: 8, maxOutputBytes: 1024, ioReadBytes: 4096, ioWriteBytes: 4096,
    ioBytesPerSecond: 4096, ioOperationsPerSecond: 16, pollIntervalMs: 10, ...changes.profile };
  const policy = await pack("managed-startup-policy", [["candidate-profile.json",
    canonicalJson({ schema: 1, kind: "managed-candidate-profile", profile })]]);
  const core = await pack("core", [["host.mjs", "throw Error('inert');", 0o555],
    ["bootstrap.mjs", "throw Error('inert bootstrap');", 0o555], ["installer.mjs", "throw Error('inert installer; never executed');", 0o555]], [node.id, bridge.id, policy.id]);
  const manifest = { schema: 3, release: "inert-seed-fixture", platform: `linux-${process.arch}`,
    components: [rootfs, node, bridge, abi, policy, core],
    runtime: { python: reference("rootfs", "python.json"), hostAbi: reference("abi", "host.json") },
    entrypoints: { node: reference("node", "bin/node"), host: reference("core", "host.mjs"), bootstrap: reference("core", "bootstrap.mjs"), installer: reference("core", "installer.mjs"),
      "managed-host-bridge": { ...reference("bridge", "bridge.node"), contract: "cloudx-managed-host-bridge-v2" } },
    contracts: { lifecycle: 1, broker: 1, state: "fixture-only" }, capabilities: { models: [], settings: [] },
    budgets: { fixtureBytes: 4096, fixtureInodes: 8, headroomBytes: 0, headroomInodes: 0 }, checks: [] };
  change(manifest);
  const digest = manifestDigest(manifest);
  const keys = generateKeyPairSync("ed25519");
  const trustedKeys = { "ephemeral-fixture-only": keys.publicKey.export({ format: "pem", type: "spki" }) };
  const approval = { schema: 1, digest, manifest, keyId: "ephemeral-fixture-only",
    signature: sign(null, Buffer.from(`cloudx-release:1:${digest}`), keys.privateKey).toString("base64") };
  await fs.writeFile(path.join(approvalDirectory, digest.slice(7) + ".json"), canonicalJson(approval), { mode: 0o444 });
  const catalogAt = directory => new ApprovedReleaseCatalog({ directory, trustedKeys });
  return { manifest, digest, selection: { digest }, catalog: catalogAt(approvalDirectory), catalogAt,
    distributionDirectory, destinationDirectory: path.join(root, digest.slice(7)), profile };
}

export async function removeManagedSeedFixture(root) {
  const visit = async directory => {
    await fs.chmod(directory, 0o700);
    for (const entry of await fs.readdir(directory, { withFileTypes: true }))
      if (entry.isDirectory()) await visit(path.join(directory, entry.name));
  };
  await visit(root);
  await fs.rm(root, { recursive: true });
}

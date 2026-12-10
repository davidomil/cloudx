import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ReleaseAssembler } from "../assemble.mjs";
import { packComponent } from "../pack.mjs";
import { NativeArtifactProducer } from "../native-artifact-producer.mjs";
import { artifactFilename, canonicalJson } from "../manifest.mjs";

export const byteDigest = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
export const managedComponentIds = ["node", "cloudx-core", "cloudx-broker", "cloudx-lifecycle", "cloudx-web", "cloudx-web-assets",
  "managed-host-bridge", "managed-python-rootfs", "managed-host-abi", "managed-startup-policy", "provider-codex", "provider-claude"];
export const mountTargets = ["control", "work", "proc", "dev", "sys", "home", "root", "run", "tmp", "var/tmp", "dev/shm", "dev/mqueue", "dev/hugepages"];
const productBase = "https://product.invalid/unqualified/";
const hostLibrary = name => `/unqualified-host/lib/${name}`;
const libc = { hostPath: hostLibrary("libc.so.6") };
const libsystemd = { hostPath: hostLibrary("libsystemd.so.0") };
const loader = hostLibrary("ld-linux-x86-64.so.2");

export function inertElf(needed = [], interpreter = null) {
  const bytes = Buffer.alloc(2048);
  bytes.write("\x7fELF", "binary");
  bytes[4] = 2;
  bytes[5] = 1;
  bytes.writeUInt16LE(62, 18);
  if (!needed.length && !interpreter) return bytes;
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(interpreter ? 3 : 2, 56);
  const segment = (index, kind, offset, size) => {
    const start = 64 + index * 56;
    bytes.writeUInt32LE(kind, start);
    bytes.writeBigUInt64LE(BigInt(offset), start + 8);
    bytes.writeBigUInt64LE(BigInt(offset), start + 16);
    bytes.writeBigUInt64LE(BigInt(size), start + 32);
  };
  segment(0, 1, 0, bytes.length);
  const strings = Buffer.from("\0" + needed.join("\0") + "\0");
  strings.copy(bytes, 768);
  const fields = [[5, 768], [10, strings.length]];
  let cursor = 1;
  for (const name of needed) {
    fields.push([1, cursor]);
    cursor += Buffer.byteLength(name) + 1;
  }
  fields.push([0, 0]);
  segment(1, 2, 1024, fields.length * 16);
  for (const [index, [tag, value]] of fields.entries()) {
    bytes.writeBigInt64LE(BigInt(tag), 1024 + index * 16);
    bytes.writeBigUInt64LE(BigInt(value), 1032 + index * 16);
  }
  if (interpreter) {
    const name = Buffer.from(interpreter + "\0");
    name.copy(bytes, 512);
    segment(2, 3, 512, name.length);
  }
  return bytes;
}

export async function makeWritable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await makeWritable(path.join(directory, entry.name));
}

export async function managedReleaseInputs(root, { includeSupervisor = true } = {}) {
  const repository = path.join(root, "source"), acquired = path.join(root, "acquired");
  const assemblyDirectory = path.join(root, "assembly");
  const write = async (directory, relative, bytes, mode = 0o644) => {
    const file = path.join(directory, relative);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, bytes, { mode });
    return file;
  };
  for (const directory of ["node_modules", "packages/shared", "packages/plugin-api", "apps/server/helpers", "apps/web/dist"])
    await fs.mkdir(path.join(repository, directory), { recursive: true, mode: 0o700 });
  for (const directory of [acquired, assemblyDirectory, path.join(root, "assembly-work"), path.join(root, "composition-work")])
    await fs.mkdir(directory, { mode: 0o700 });
  await write(repository, "package.json", '{"type":"module"}');
  const lock = '{"name":"inert-managed-fixture","lockfileVersion":3,"packages":{"":{"name":"inert-managed-fixture"}}}';
  await write(repository, "package-lock.json", lock);
  for (const name of ["shared", "plugin-api"])
    await write(repository, `packages/${name}/package.json`, JSON.stringify({ name: `@cloudx/${name}`, version: "1.0.0", type: "module",
      main: "dist/index.js", ...(name === "shared" ? { exports: { "./terminal-output": "./dist/terminalOutput.js" } } : {}) }));
  await fs.mkdir(path.join(repository, "node_modules/@cloudx"));
  await fs.symlink("../../packages/shared", path.join(repository, "node_modules/@cloudx/shared"));
  await write(repository, "packages/shared/dist/terminalOutput.js", "export const terminalOutputProtocol=2;");
  await write(repository, "scripts/release/protocol.mjs", "export class OriginalProtocol {}\n");
  await write(repository, "scripts/release/managed-host-bridge.mjs", 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url); export const load=file=>require(file);');
  const runner = await fs.readFile(new URL("../candidate-runner.py", import.meta.url));
  await write(repository, "scripts/release/candidate-runner.py", runner);
  for (const name of ["host-entry", "bootstrap-entry", "managed-bootstrap-entry", "managed-install-entry", "role-bootstrap"])
    await write(repository, `scripts/release/${name}.mjs`, 'export {OriginalProtocol} from "./protocol.mjs";' + (name === "host-entry" || name === "managed-bootstrap-entry"
      ? 'export {load} from "./managed-host-bridge.mjs"; export const runner=new URL("./candidate-runner.py",import.meta.url);' : ""));
  await write(repository, "scripts/cloudx-release.mjs", 'export {OriginalProtocol} from "./release/protocol.mjs";');
  const helper = await fs.readFile(new URL("../../../apps/server/helpers/terminal-supervisor.py", import.meta.url));
  await write(repository, "apps/server/helpers/terminal-supervisor.py", helper);
  await write(repository, "apps/server/dist/terminal/broker.js", 'export {OriginalProtocol} from "../../../../scripts/release/protocol.mjs";');
  await write(repository, "apps/server/dist/lifecycle/RuntimeIdentity.js", 'import {terminalOutputProtocol} from "@cloudx/shared/terminal-output"; export function runtimeIdentity(component,binding){return Object.freeze({terminalOutputProtocol,component,generation:binding.generation});}');
  await write(repository, "apps/server/dist/lifecycle/LifecycleRuntime.js", 'import {runtimeIdentity} from "./RuntimeIdentity.js"; export class LifecycleRuntime {constructor(options){this.processIdentity=runtimeIdentity("lifecycle",options);}identity(){return {...this.processIdentity,admission:"passive"};}}');
  await write(repository, "apps/server/dist/lifecycle/WebGeneration.js", 'import {terminalOutputProtocol} from "@cloudx/shared/terminal-output"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value){if(value.terminalOutputProtocol!==terminalOutputProtocol)throw new Error("incompatible");return value;} export function buildWebGeneration(options){const identity=runtimeIdentity("web",options);readLifecycleIdentity(options);return identity;}');
  await write(repository, "apps/server/dist/lifecycle-generation.js", 'export {OriginalProtocol} from "../../../scripts/release/protocol.mjs"; import {LifecycleRuntime} from "./lifecycle/LifecycleRuntime.js";' +
    (includeSupervisor ? 'export const helper=new URL("../helpers/terminal-supervisor.py",import.meta.url);' : "") +
    'export async function startReleaseRole(allocation){const runtime=new LifecycleRuntime(allocation);return {identity:()=>runtime.identity()};}');
  await write(repository, "apps/server/dist/web-generation.js", 'export {OriginalProtocol} from "../../../scripts/release/protocol.mjs"; import {buildWebGeneration} from "./lifecycle/WebGeneration.js"; export async function startReleaseRole(allocation){return await buildWebGeneration(allocation);}');
  await write(repository, "apps/web/dist/index.html", "<html>Inert managed assembly fixture</html>");
  const nodeBytes = inertElf();
  const nodeExecutable = await write(acquired, "unexecuted-node", nodeBytes, 0o555);
  const source = { schema: 1, kind: "unqualified-assembly-source", commit: "a".repeat(40), tree: "c".repeat(40), lockDigest: byteDigest(lock),
    node: { path: nodeExecutable, version: "inert-unexecuted", digest: byteDigest(nodeBytes), size: nodeBytes.length },
    workflow: { sha: "b".repeat(40), runId: "123", runAttempt: "1" } };
  const assembly = await new ReleaseAssembler({ repositoryRoot: repository }).assemble({ version: `unqualified-${source.commit}`,
    provenance: canonicalJson(source), sourceBaseUrl: pathToFileURL(assemblyDirectory + "/").href,
    workDirectory: path.join(root, "assembly-work"), outputDirectory: assemblyDirectory, nodeExecutable });
  for (const component of assembly.components) await fs.chmod(path.join(assemblyDirectory, artifactFilename(component)), 0o444);
  await write(assemblyDirectory, "source.json", canonicalJson(source));
  await write(assemblyDirectory, "assembly.json", canonicalJson(assembly));
  const python = { schema: 1, kind: "managed-python-prefix-v1", platform: { os: "linux", arch: "x64" },
    build: { version: "3.13.1", abi: "inert-not-a-qualified-python" }, prefix: ".", executable: "bin/python3.13", stdlib: "lib/python3.13",
    extensions: "lib/python3.13/lib-dynload", importSearch: ["lib/python3.13", "lib/python3.13/lib-dynload"], absentSearch: ["lib/python313.zip"], flags: ["-I", "-S", "-B"] };
  const rootfsDirectory = path.join(root, "rootfs-source");
  await write(rootfsDirectory, "runtime.json", canonicalJson(python));
  await write(rootfsDirectory, python.executable, inertElf(["libc.so.6"], loader), 0o555);
  await write(rootfsDirectory, "lib/python3.13/os.py", "raise RuntimeError('inert fixture must not execute')");
  await write(rootfsDirectory, "lib/python3.13/lib-dynload/_fixture.so", inertElf(["libc.so.6"]), 0o555);
  await write(rootfsDirectory, "candidate-runner.py", runner);
  for (const target of [...mountTargets, ...managedComponentIds.map(id => `components/${id}`)])
    await write(rootfsDirectory, `${target}/.inert-mount-target`, "Inert archive mount marker, not runtime qualification");
  const pack = async (id, directory) => {
    const component = await packComponent({ id, version: "inert-1", directory, outputDirectory: acquired,
      sourceBaseUrl: productBase, provenance: "Inert owned bytes, not provider/platform qualification" });
    await fs.chmod(path.join(acquired, artifactFilename(component)), 0o444);
    return component;
  };
  const pythonComponent = await pack("managed-python-rootfs", rootfsDirectory);
  const codexDirectory = path.join(root, "codex-source");
  await write(codexDirectory, "bin/codex", inertElf(["libc.so.6"], loader), 0o555);
  await write(codexDirectory, "NOTICE", "Inert fixture, not an acquired vendor package");
  const codex = await pack("provider-codex", codexDirectory);
  const claudeBytes = inertElf(["libc.so.6"], loader);
  claudeBytes[2000] = 1;
  const claudePin = { digest: byteDigest(claudeBytes), size: claudeBytes.length,
    url: "https://downloads.claude.ai/claude-code-releases/inert/linux-x64/claude", provenance: "Inert explicit raw fixture, no vendor authentication" };
  await write(acquired, `${claudePin.digest.slice(7)}.bin`, claudeBytes, 0o444);
  const claude = await new NativeArtifactProducer({ artifactDirectory: acquired }).produceSingleFile({ id: "provider-claude", version: "inert", pin: claudePin, path: "bin/claude", mode: 0o555 });
  const bridgeBytes = inertElf(["libsystemd.so.0", "libc.so.6"]);
  const bridgeFile = await write(acquired, "original-product-bridge.node", bridgeBytes, 0o444);
  const bridgePin = { digest: byteDigest(bridgeBytes), size: bridgeBytes.length, url: productBase + "product-bridge.node", provenance: "Inert product artifact, no vendor or platform approval" };
  const managedElf = (componentId, relative, needed = [], interpreter = null) => ({ file: { componentId, path: relative }, interpreter,
    needed: needed.map(name => ({ name, file: name === "libsystemd.so.0" ? libsystemd : libc })), rpath: null, runpath: null });
  const host = { schema: 1, kind: "external-host-abi-v1", ownership: "external-no-gc",
    platform: { os: "linux", arch: "x64", kernelRelease: "unqualified-target-not-local-kernel", cpuFeatures: ["not-an-observed-cpu-feature"] },
    facilities: ["procfs", "subreaper", "parent-death-signal"],
    files: [loader, libc.hostPath, libsystemd.hostPath].map(file => ({ path: file, digest: byteDigest("Unobserved external declaration"), size: 31, mode: 0o555, uid: 0 })),
    links: [], directories: [{ path: "/unqualified-host/lib", entries: ["ld-linux-x86-64.so.2", "libc.so.6", "libsystemd.so.0"] }],
    elf: [managedElf("node", "bin/node"), managedElf("managed-host-bridge", "managed-host-bridge.node", ["libsystemd.so.0", "libc.so.6"]),
      managedElf("managed-python-rootfs", python.executable, ["libc.so.6"], loader), managedElf("managed-python-rootfs", "lib/python3.13/lib-dynload/_fixture.so", ["libc.so.6"]),
      managedElf("provider-codex", "bin/codex", ["libc.so.6"], loader), managedElf("provider-claude", "bin/claude", ["libc.so.6"], loader),
      ...[loader, libc.hostPath, libsystemd.hostPath].map(file => ({ file: { hostPath: file }, interpreter: null, needed: [], rpath: null, runpath: null }))],
    runtimeLoads: [{ consumer: { componentId: "managed-python-rootfs", path: python.executable }, files: [] }],
    resolver: { cache: null, searchDirectories: ["/unqualified-host/lib"], environment: "clean-loader-python-v1" } };
  const hostFile = await write(acquired, "host-abi.json", canonicalJson(host), 0o444);
  const hostBytes = await fs.readFile(hostFile);
  const input = { assemblyDirectory, bridge: { file: bridgeFile, pin: bridgePin }, pythonRootfs: { component: pythonComponent, artifactDirectory: acquired },
    hostAbi: { file: hostFile, digest: byteDigest(hostBytes), size: hostBytes.length, provenance: "Declared fixture HostABI, not observed target bytes" },
    providers: { codex: { component: codex, artifactDirectory: acquired, entrypoint: { componentId: codex.id, path: "bin/codex", contract: "credential-provider-cli-v1" } },
      claude: { component: claude, artifactDirectory: acquired, entrypoint: { componentId: claude.id, path: "bin/claude", contract: "credential-provider-cli-v1" } } },
    credentialSupervisor: { componentId: "cloudx-lifecycle", path: "apps/server/helpers/terminal-supervisor.py", contract: "execution-json-v3" },
    profile: { id: "inert-finite-profile", memoryBytes: 16777216, maxProcesses: 8, cpuQuotaPercent: 10, cpuTimeMs: 1000, wallTimeMs: 1000,
      stopTimeoutMs: 1000, fixtureBytes: 1048576, fixtureInodes: 128, maxOutputBytes: 4096, ioReadBytes: 1048576, ioWriteBytes: 1048576,
      ioBytesPerSecond: 1048576, ioOperationsPerSecond: 100, pollIntervalMs: 10 },
    manifest: { release: "inert-managed-release", contracts: { lifecycle: 1, broker: 1, state: "inert" }, capabilities: { models: ["intended-fixture-model-not-observed-access"], settings: ["inert-setting"] },
      budgets: { fixtureBytes: 1048576, fixtureInodes: 128, headroomBytes: 1048576, headroomInodes: 128 },
      checks: [{ entrypoint: "cli", args: ["--inert-unexecuted"], timeoutMs: 1000, memoryMiB: 16, maxOutputBytes: 4096 }] },
    sourceBaseUrl: productBase, workDirectory: path.join(root, "composition-work"), outputDirectory: path.join(root, "distribution") };
  return { input, assembly, source, host, python, rootfsDirectory, codexDirectory, write,
    async repackRootfs() { input.pythonRootfs.component = await pack("managed-python-rootfs", rootfsDirectory); },
    async rewriteHost() {
      await fs.chmod(hostFile, 0o600);
      const bytes = Buffer.from(canonicalJson(host));
      await fs.writeFile(hostFile, bytes);
      await fs.chmod(hostFile, 0o444);
      input.hostAbi.digest = byteDigest(bytes);
      input.hostAbi.size = bytes.length;
    },
  };
}

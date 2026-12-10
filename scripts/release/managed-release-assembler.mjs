import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { verifyAssemblyArtifacts } from "../ci/release-assembly.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { hashFile, sameFileIdentity } from "./artifact-file.mjs";
import { NativeArtifactProducer } from "./native-artifact-producer.mjs";
import { packComponent } from "./pack.mjs";
import { syncDirectory } from "./journal.mjs";
import { artifactFilename, assert, canonicalJson, digestPattern, manifestDigest, relativePath,
  resolveComponentClosure, runtimeInventoryLimits, validateComponentSource, validateManifest } from "./manifest.mjs";
import { observeElf, readHostAbi, readManagedRuntime, readPythonRuntime, readRuntimeJson } from "./runtime-inventory.mjs";
import { readManagedCandidateProfile } from "./managed-candidate-profile.mjs";

const closed = (value, fields) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const text = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");
const absolute = value => text(value) && path.isAbsolute(value) && path.resolve(value) === value;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const inside = (file, directory) => file === directory || file.startsWith(directory + path.sep);
const baseIds = ["node", "cloudx-core", "cloudx-broker", "cloudx-lifecycle", "cloudx-web", "cloudx-web-assets"];
const componentIds = [...baseIds, "managed-host-bridge", "managed-python-rootfs", "managed-host-abi", "managed-startup-policy", "provider-codex", "provider-claude"];
const mountTargets = ["control", "work", "proc", "dev", "sys", "home", "root", "run", "tmp", "var/tmp", "dev/shm", "dev/mqueue", "dev/hugepages"];
const nativeRequirement = { module: "scripts/release/managed-host-bridge.mjs", expression: "file", entrypoint: "managed-host-bridge", contract: "cloudx-managed-host-bridge-v2" };

function assertSnapshotData(value, ancestors = new Set()) {
  if (value === null || typeof value !== "object") return;
  const array = Array.isArray(value), keys = Reflect.ownKeys(value);
  assert(!ancestors.has(value) && (array || Object.getPrototypeOf(value) === Object.prototype), "Managed input metadata must contain only acyclic plain data.");
  if (array) assert(keys.length === value.length + 1 && keys.every(key => key === "length" || typeof key === "string" &&
    Number.isInteger(Number(key)) && Number(key) >= 0 && Number(key) < value.length && String(Number(key)) === key), "Managed input arrays must contain only their dense JSON elements.");
  ancestors.add(value);
  for (const key of keys) {
    if (array && key === "length") continue;
    const property = Object.getOwnPropertyDescriptor(value, key);
    assert(typeof key === "string" && property.enumerable && Object.hasOwn(property, "value"), "Managed input metadata requires enumerable own data fields; hidden, symbol and accessor fields are forbidden.");
    assertSnapshotData(property.value, ancestors);
  }
  ancestors.delete(value);
}

function httpsSource(value, base = false) {
  assert(text(value), "An explicit product or provider HTTPS source is required.");
  const url = new URL(value);
  assert(url.protocol === "https:" && !url.username && !url.password && !url.hash &&
    (!base || url.pathname.endsWith("/") && !url.search), "Artifact source must be explicit credential-free HTTPS.");
  return url;
}

async function ownedDirectory(directory) {
  assert(absolute(directory) && await fs.realpath(directory) === directory, "Build directories must be canonical without links.");
  const info = await fs.lstat(directory, { bigint: true });
  assert(info.isDirectory() && info.uid === BigInt(process.getuid()) && !(info.mode & 0o7022n), "Build directories must be privately owned and trusted.");
  return info;
}

class BuildInputs {
  #files = new Map();
  #directories = new Map();

  async directory(directory) {
    const info = await ownedDirectory(directory);
    const original = this.#directories.get(directory);
    assert(!original || sameFileIdentity(original, info), "An original input directory changed identity.");
    if (!original) this.#directories.set(directory, info);
  }

  async file(file, expected, options = {}) {
    assert(absolute(file), "Input files must have exact absolute paths.");
    const info = await fs.lstat(file, { bigint: true });
    assert(!(info.mode & 0o7022n), "Input metadata and payloads must not have untrusted or privileged modes.");
    const original = this.#files.get(file);
    assert(!original || sameFileIdentity(original.info, info), "An original input file changed identity.");
    const evidence = await hashFile(file, expected, options);
    assert(sameFileIdentity(info, await fs.lstat(file, { bigint: true })), "An original input changed while hashing.");
    if (!original) this.#files.set(file, { info, digest: evidence.digest, size: evidence.size });
    return evidence;
  }

  async assertCurrent() {
    for (const [directory, original] of this.#directories)
      assert(sameFileIdentity(original, await ownedDirectory(directory)), "An original input directory changed identity.");
    for (const [file, original] of this.#files) {
      assert(sameFileIdentity(original.info, await fs.lstat(file, { bigint: true })), "An original input file changed identity.");
      await this.file(file, original);
    }
  }
}

function componentShape(component) {
  assert(closed(component, ["id", "version", "digest", "size", "installedBytes", "inodes", "source", "dependencies", "files"]) &&
    componentIds.includes(component.id) && text(component.version) && digestPattern.test(component.digest) && integer(component.size) && component.size > 0 &&
    integer(component.installedBytes) && integer(component.inodes) && closed(component.source, ["format", "url", "provenance"]) && text(component.source.provenance) &&
    Array.isArray(component.dependencies) && component.dependencies.every(id => componentIds.includes(id)) &&
    new Set(component.dependencies).size === component.dependencies.length && Array.isArray(component.files) && component.files.length > 0 && component.files.length <= 100000,
  "Acquired components require closed explicit identities, inventories and dependencies.");
  validateComponentSource(component);
  const names = new Set(), directories = new Set();
  for (const file of component.files) {
    assert(closed(file, ["path", "digest", "size", "mode"]) && relativePath(file.path) && file.path !== ".receipt.json" &&
      !names.has(file.path) && digestPattern.test(file.digest) && integer(file.size) && [0o444, 0o555].includes(file.mode), "Component file inventory is invalid.");
    names.add(file.path);
    for (let directory = path.posix.dirname(file.path); directory !== "."; directory = path.posix.dirname(directory)) directories.add(directory);
  }
  const bytes = component.files.reduce((sum, file) => sum + file.size, 0);
  assert(Number.isSafeInteger(bytes) && bytes === component.installedBytes && component.inodes >= names.size + directories.size + 2 &&
    [...names].every(name => !directories.has(name)), "Component inventory does not cover its bytes and inodes.");
}

function validateInput(input) {
  assert(closed(input, ["assemblyDirectory", "bridge", "pythonRootfs", "hostAbi", "providers", "credentialSupervisor", "profile", "manifest", "sourceBaseUrl", "workDirectory", "outputDirectory"]),
    "Managed assembly requires its exact acquired inputs; callbacks and approval flags are not accepted.");
  assertSnapshotData(input);
  assert(input.profile && Object.getPrototypeOf(input.profile) === Object.prototype &&
    !["rootfsComponentId", "rootfsDigest", "pythonPath", "runnerPath", "ioDevices"].some(name => Object.hasOwn(input.profile, name)),
  "Profile rootfs, paths and I/O devices are derived inputs, not caller overrides.");
  assert(Buffer.byteLength(canonicalJson(input)) <= 24 * 1024 * 1024, "Managed build input metadata exceeds its bound.");
  const snapshot = structuredClone(input);
  assert(closed(snapshot.bridge, ["file", "pin"]) && closed(snapshot.bridge.pin, ["digest", "size", "url", "provenance"]) &&
    digestPattern.test(snapshot.bridge.pin.digest) && integer(snapshot.bridge.pin.size) && snapshot.bridge.pin.size > 0 && text(snapshot.bridge.pin.provenance), "An explicit unqualified product bridge pin is required.");
  httpsSource(snapshot.bridge.pin.url);
  assert(closed(snapshot.pythonRootfs, ["component", "artifactDirectory"]) && snapshot.pythonRootfs.component.id === "managed-python-rootfs" &&
    snapshot.pythonRootfs.component.source.format === "tar" && isDeepStrictEqual(snapshot.pythonRootfs.component.dependencies, []), "The acquired rootfs must be an explicit dependency-free tar.");
  assert(closed(snapshot.hostAbi, ["file", "digest", "size", "provenance"]) && digestPattern.test(snapshot.hostAbi.digest) &&
    integer(snapshot.hostAbi.size) && snapshot.hostAbi.size > 0 && snapshot.hostAbi.size <= runtimeInventoryLimits.hostAbi && text(snapshot.hostAbi.provenance), "A bounded pinned HostABI metadata input is required.");
  assert(closed(snapshot.providers, ["codex", "claude"]), "Both fixed acquired provider slots are required.");
  for (const [provider, slot] of Object.entries(snapshot.providers)) {
    assert(closed(slot, ["component", "artifactDirectory", "entrypoint"]) && slot.component.id === `provider-${provider}` &&
      closed(slot.entrypoint, ["componentId", "path", "contract"]) && slot.entrypoint.componentId === slot.component.id &&
      relativePath(slot.entrypoint.path) && slot.entrypoint.contract === "credential-provider-cli-v1", "A fixed acquired provider entry is required.");
    componentShape(slot.component);
    httpsSource(slot.component.source.url);
    assert(slot.component.files.some(file => file.path === slot.entrypoint.path && file.mode === 0o555), "Provider entry must name its actual immutable executable.");
  }
  assert(snapshot.providers.claude.component.source.format === "single-file", "Direct-vendor Claude requires its explicit original single-file format.");
  componentShape(snapshot.pythonRootfs.component);
  httpsSource(snapshot.pythonRootfs.component.source.url);
  assert(closed(snapshot.credentialSupervisor, ["componentId", "path", "contract"]) && baseIds.slice(1, 5).includes(snapshot.credentialSupervisor.componentId) &&
    snapshot.credentialSupervisor.path === "apps/server/helpers/terminal-supervisor.py" && snapshot.credentialSupervisor.contract === "execution-json-v3", "The original immutable Python supervisor reference is required.");
  assert(closed(snapshot.manifest, ["release", "contracts", "capabilities", "budgets", "checks"]) && text(snapshot.manifest.release) &&
    closed(snapshot.manifest.contracts, ["lifecycle", "broker", "state"]) && closed(snapshot.manifest.capabilities, ["models", "settings"]) &&
    closed(snapshot.manifest.budgets, ["fixtureBytes", "fixtureInodes", "headroomBytes", "headroomInodes"]) && Array.isArray(snapshot.manifest.checks) &&
    snapshot.manifest.checks.every(check => closed(check, ["entrypoint", "args", "timeoutMs", "memoryMiB", "maxOutputBytes"])), "Explicit closed release capabilities, budgets and check plans are required.");
  httpsSource(snapshot.sourceBaseUrl, true);
  return snapshot;
}

function parseJson(bytes) {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Acquired assembly metadata is not valid bounded JSON."); }
}

function sourceShape(source) {
  assert(closed(source, ["schema", "kind", "commit", "tree", "lockDigest", "node", "workflow"]) && source.schema === 1 && source.kind === "unqualified-assembly-source" &&
    /^[a-f0-9]{40}$/.test(source.commit) && /^[a-f0-9]{40}$/.test(source.tree) && digestPattern.test(source.lockDigest) &&
    closed(source.node, ["path", "version", "digest", "size"]) && absolute(source.node.path) && text(source.node.version) &&
    digestPattern.test(source.node.digest) && integer(source.node.size) && source.node.size > 0 &&
    closed(source.workflow, ["sha", "runId", "runAttempt"]) && /^[a-f0-9]{40}$/.test(source.workflow.sha) &&
    [source.workflow.runId, source.workflow.runAttempt].every(value => typeof value === "string" && /^[1-9][0-9]*$/.test(value)), "The original closed CI source identity is required.");
}

async function durableFile(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const errors = [];
  try { await handle.sync(); } catch (error) { errors.push(error); }
  try { await handle.close(); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw Object.assign(new AggregateError(errors, "Original payload sync and close failed; retain both failures and partial output.",
    { cause: errors[0] }), { code: errors[0]?.code });
}

async function verifySealedDistribution({ directory, parent, outputIdentity, parentIdentity, components, metadata }) {
  const expected = new Map(components.map(component => [artifactFilename(component), { ...component, mode: 0o444 }]));
  for (const [file, declaration] of metadata) expected.set(file, declaration);
  const names = [...expected.keys()].sort();
  const assertOriginalDirectories = async () => {
    const currentParent = await ownedDirectory(parent);
    assert(["dev", "ino", "uid", "gid", "mode"].every(key => currentParent[key] === parentIdentity[key]), "The original managed output parent changed identity after durability.");
    const currentOutput = await ownedDirectory(directory);
    assert(["dev", "ino", "uid", "gid"].every(key => currentOutput[key] === outputIdentity[key]) && (currentOutput.mode & 0o7777n) === 0o555n,
      "The original sealed managed output changed identity or immutable mode.");
  };
  await assertOriginalDirectories();
  assert(isDeepStrictEqual((await fs.readdir(directory)).sort(), names), "The sealed managed distribution has missing or extra files.");
  for (const [file, declaration] of expected) await hashFile(path.join(directory, file), declaration, { immutable: true });
  assert(isDeepStrictEqual((await fs.readdir(directory)).sort(), names), "The sealed managed distribution changed its exact file set.");
  await assertOriginalDirectories();
}

async function copyPayload(inputs, source, destination, expected) {
  await inputs.file(source, expected);
  await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
  await fs.chmod(destination, 0o444);
  await hashFile(destination, { digest: expected.digest, size: expected.size, mode: 0o444 }, { immutable: true });
  await durableFile(destination);
}

async function writeJson(file, value) {
  const bytes = Buffer.from(canonicalJson(value) + "\n");
  const expected = { digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length, mode: 0o444 };
  await fs.writeFile(file, bytes, { flag: "wx", mode: 0o444 });
  await hashFile(file, expected, { immutable: true });
  await durableFile(file);
  return expected;
}

function declaredHostFile(host, target) {
  const visited = new Set();
  let current = target;
  while (true) {
    assert(!visited.has(current), "External interpreter link declaration contains a cycle.");
    visited.add(current);
    const parts = current.split("/").slice(1);
    let followed = false;
    for (let count = 1; count <= parts.length; count++) {
      const prefix = "/" + parts.slice(0, count).join("/");
      const link = host.links.find(entry => entry.path === prefix);
      if (!link) continue;
      current = path.posix.resolve(path.posix.dirname(prefix), link.target, ...parts.slice(count));
      followed = true;
      break;
    }
    if (!followed) {
      assert(host.files.some(file => file.path === current), "An external interpreter lacks its declared file inventory.");
      return current;
    }
    assert(visited.size <= host.links.length + 1, "External interpreter link declaration exceeds its bound.");
  }
}

async function checkManagedRuntime(store, manifest, python, host) {
  assert(python.platform.os === "linux" && python.platform.arch === "x64" && host.platform.os === "linux" && host.platform.arch === "x64", "Managed input platform must match the actual linux-x64 assembly.");
  const rootfs = manifest.components.find(component => component.id === manifest.runtime.python.componentId);
  const resolve = reference => {
    if (reference.hostPath) {
      const declaration = host.files.find(file => file.path === reference.hostPath);
      assert(declaration, "A runtime dependency names an uninventoried external file.");
      return { declaration };
    }
    const component = manifest.components.find(component => component.id === reference.componentId);
    const declaration = component?.files.find(file => file.path === reference.path);
    assert(declaration, "A runtime declaration names an uninventoried managed file.");
    return { component, declaration, file: path.join(store.componentPath(component.digest), reference.path) };
  };
  const interpreter = resolve({ componentId: rootfs.id, path: python.executable });
  assert(interpreter.declaration.mode === 0o555, "The selected Python executable must be immutable and executable.");
  for (const directory of [python.stdlib, python.extensions])
    assert(rootfs.files.some(file => file.path.startsWith(directory + "/")), "The complete Python prefix lacks an inventoried import root.");
  for (const name of python.importSearch) {
    const info = await fs.lstat(path.join(store.componentPath(rootfs.digest), name));
    assert(info.isFile() || info.isDirectory(), "A declared Python import root is missing.");
  }
  for (const name of python.absentSearch) {
    try { await fs.lstat(path.join(store.componentPath(rootfs.digest), name)); throw new Error("An undeclared Python import candidate exists."); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const records = new Map(host.elf.map(entry => [canonicalJson(entry.file), entry]));
  const required = [manifest.entrypoints.node, manifest.entrypoints["managed-host-bridge"], manifest.entrypoints["credential-codex"], manifest.entrypoints["credential-claude"],
    { componentId: rootfs.id, path: python.executable }];
  for (const reference of required)
    assert(records.has(canonicalJson({ componentId: reference.componentId, path: reference.path })), "A required ELF entry lacks its runtime inventory declaration.");
  for (const entry of host.elf) {
    const file = resolve(entry.file);
    if (file.component) {
      const actual = await observeElf(file.file, file.declaration.size);
      assert(actual && isDeepStrictEqual(actual, { interpreter: entry.interpreter, needed: entry.needed.map(dependency => dependency.name), rpath: entry.rpath, runpath: entry.runpath }), "Actual managed ELF metadata differs from its runtime declaration.");
    }
    if (entry.interpreter) {
      const canonical = declaredHostFile(host, entry.interpreter);
      assert(records.has(canonicalJson({ hostPath: canonical })), "The external interpreter lacks its recursive ELF declaration.");
    }
    for (const dependency of entry.needed) {
      resolve(dependency.file);
      assert(records.has(canonicalJson(dependency.file)), "A transitive ELF dependency lacks its inventory declaration.");
    }
  }
  for (const component of manifest.components) for (const declaration of component.files) {
    const actual = await observeElf(path.join(store.componentPath(component.digest), declaration.path), declaration.size);
    if (actual) assert(records.has(canonicalJson({ componentId: component.id, path: declaration.path })), "A managed ELF lacks its runtime inventory declaration.");
  }
  for (const entry of host.runtimeLoads) {
    resolve(entry.consumer);
    for (const file of entry.files) resolve(file);
  }
  for (const component of manifest.components) {
    const roots = [component.id];
    if (["provider-codex", "provider-claude"].includes(component.id)) roots.push(manifest.entrypoints["credential-supervisor"].componentId);
    const closure = resolveComponentClosure(manifest, roots), visited = new Set();
    const visit = reference => {
      const key = canonicalJson(reference);
      if (visited.has(key)) return;
      visited.add(key);
      const file = resolve(reference);
      assert(!file.component || closure.includes(file.component.digest), "A managed runtime dependency is outside its retained component closure.");
      const entry = records.get(key);
      if (entry) for (const dependency of entry.needed) visit(dependency.file);
      for (const loads of host.runtimeLoads.filter(entry => canonicalJson(entry.consumer) === key)) for (const dependency of loads.files) visit(dependency);
    };
    for (const entry of host.elf.filter(entry => entry.file.componentId === component.id)) visit(entry.file);
    for (const entry of host.runtimeLoads.filter(entry => entry.consumer.componentId === component.id)) visit(entry.consumer);
  }
  const bridge = records.get(canonicalJson({ componentId: "managed-host-bridge", path: "managed-host-bridge.node" }));
  assert(["libsystemd.so.0", "libc.so.6"].every(name => bridge.needed.some(dependency => dependency.name === name)), "The managed bridge lacks its explicit systemd/libc runtime declarations.");
}

export class ManagedReleaseAssembler {
  async assemble(input) {
    const selected = validateInput(input), inputs = new BuildInputs();
    assert(process.platform === "linux" && process.arch === "x64", "This managed producer requires the assembly's linux-x64 build architecture.");
    const directories = [selected.assemblyDirectory, selected.pythonRootfs.artifactDirectory, ...Object.values(selected.providers).map(slot => slot.artifactDirectory), path.dirname(selected.bridge.file), path.dirname(selected.hostAbi.file)];
    for (const directory of new Set(directories)) await inputs.directory(directory);
    await ownedDirectory(selected.workDirectory);
    assert(absolute(selected.outputDirectory), "An exact absent output directory is required.");
    const parent = path.dirname(selected.outputDirectory), parentIdentity = await ownedDirectory(parent);
    const locations = [selected.workDirectory, selected.outputDirectory];
    assert(!inside(locations[0], locations[1]) && !inside(locations[1], locations[0]) &&
      locations.every(location => directories.every(directory => !inside(location, directory) && !inside(directory, location))), "Build work, output and acquired inputs must not overlap.");
    try { await fs.lstat(selected.outputDirectory); throw new Error("Managed assembly output must be absent; never adopt or replace it."); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const assemblyEvidence = await inputs.file(path.join(selected.assemblyDirectory, "assembly.json"), undefined, { capture: true, maxBytes: 16 * 1024 * 1024 });
    const sourceEvidence = await inputs.file(path.join(selected.assemblyDirectory, "source.json"), undefined, { capture: true, maxBytes: 65536 });
    const assembly = parseJson(assemblyEvidence.bytes), source = parseJson(sourceEvidence.bytes);
    sourceShape(source);
    assert(Array.isArray(assembly.components) && assembly.components.length === 6 && isDeepStrictEqual(assembly.nativeRequirements, [nativeRequirement]), "Managed assembly requires the actual six-component producer and its exact native requirement.");
    const sourceCore = assembly.components.find(component => component.id === "cloudx-core");
    for (const [name, file] of Object.entries({ host: "scripts/release/managed-bootstrap-entry.mjs",
      bootstrap: "scripts/release/managed-bootstrap-entry.mjs", installer: "scripts/release/managed-install-entry.mjs" }))
      assert(isDeepStrictEqual(assembly.entrypoints?.[name], { componentId: "cloudx-core", path: file }) &&
        Array.isArray(sourceCore?.files) && sourceCore.files.some(entry => entry.path === file && entry.mode === 0o555),
      `Managed assembly requires its fixed executable ${name} entry from the original core payload.`);
    for (const component of assembly.components) {
      componentShape(component);
      await inputs.file(path.join(selected.assemblyDirectory, artifactFilename(component)), component);
    }
    await verifyAssemblyArtifacts({ assembly: { ...assembly, components: assembly.components.map(component => ({ ...component,
      source: { ...component.source, url: pathToFileURL(path.join(selected.assemblyDirectory, artifactFilename(component))).href } })) }, source, artifactDirectory: selected.assemblyDirectory });
    const supervisor = assembly.components.find(component => component.id === selected.credentialSupervisor.componentId);
    assert(supervisor?.files.some(file => file.path === selected.credentialSupervisor.path && [0o444, 0o555].includes(file.mode)), "The acquired assembly lacks its selected original supervisor; do not manufacture or repack it.");
    await inputs.file(selected.bridge.file, selected.bridge.pin);
    const hostEvidence = await inputs.file(selected.hostAbi.file, selected.hostAbi, { capture: true, maxBytes: runtimeInventoryLimits.hostAbi });
    const host = readHostAbi(readRuntimeJson(hostEvidence.bytes, runtimeInventoryLimits.hostAbi));
    await fs.mkdir(selected.outputDirectory, { mode: 0o700 });
    const outputIdentity = await ownedDirectory(selected.outputDirectory);
    const stage = await fs.mkdtemp(path.join(selected.workDirectory, "managed-release-"));
    const store = new ArtifactStore({ root: path.join(stage, "artifacts"), allowLocalSources: true });
    const acquired = [...assembly.components.map(component => ({ component, directory: selected.assemblyDirectory })),
      { component: selected.pythonRootfs.component, directory: selected.pythonRootfs.artifactDirectory },
      ...Object.values(selected.providers).map(slot => ({ component: slot.component, directory: slot.artifactDirectory }))];
    for (const { component, directory } of acquired)
      await copyPayload(inputs, path.join(directory, artifactFilename(component)), path.join(selected.outputDirectory, artifactFilename(component)), component);
    const bridgeFilename = selected.bridge.pin.digest.slice(7) + ".bin";
    await copyPayload(inputs, selected.bridge.file, path.join(selected.outputDirectory, bridgeFilename), selected.bridge.pin);
    const bridgeDependencies = new Set();
    const bridgeReference = { componentId: "managed-host-bridge", path: "managed-host-bridge.node" };
    const bridgeRecord = host.elf.find(entry => isDeepStrictEqual(entry.file, bridgeReference));
    for (const reference of [...(bridgeRecord?.needed.map(dependency => dependency.file) ?? []), ...host.runtimeLoads.filter(entry => isDeepStrictEqual(entry.consumer, bridgeReference)).flatMap(entry => entry.files)])
      if (reference.componentId && reference.componentId !== "managed-host-bridge") bridgeDependencies.add(reference.componentId);
    const bridge = await new NativeArtifactProducer({ artifactDirectory: selected.outputDirectory }).produceSingleFile({ id: "managed-host-bridge", version: selected.manifest.release,
      pin: selected.bridge.pin, path: "managed-host-bridge.node", mode: 0o555, dependencies: [...bridgeDependencies].sort() });
    const attempt = randomUUID();
    const install = async components => {
      const transports = components.map(component => ({ ...component, source: { ...component.source, url: pathToFileURL(path.join(selected.outputDirectory, artifactFilename(component))).href } }));
      await store.admit(transports, selected.manifest.budgets);
      for (const component of transports) await store.install(component, { attempt });
      for (const component of components)
        assert(await store.verify(store.componentPath(component.digest), component) === true, "Managed artifact verification did not confirm its actual content.");
    };
    await install([...acquired.map(entry => entry.component), bridge]);
    const partial = { components: acquired.map(entry => entry.component) };
    const pythonReference = { componentId: "managed-python-rootfs", path: "runtime.json" };
    const pythonEvidence = await readManagedRuntime(store, partial, pythonReference, runtimeInventoryLimits.python);
    const python = readPythonRuntime(pythonEvidence.value);
    const rootfs = selected.pythonRootfs.component;
    const runner = rootfs.files.find(file => file.path === "candidate-runner.py");
    const core = assembly.components.find(component => component.id === "cloudx-core");
    const selectedRunner = core.files.find(file => file.path === "scripts/release/candidate-runner.py");
    assert(runner && selectedRunner && runner.digest === selectedRunner.digest && runner.size === selectedRunner.size, "Rootfs runner must match the original selected core runner bytes.");
    for (const target of [...mountTargets, ...componentIds.map(id => `components/${id}`)])
      assert(rootfs.files.some(file => file.path.startsWith(target + "/")) && (await fs.lstat(path.join(store.componentPath(rootfs.digest), target))).isDirectory(), "The acquired rootfs lacks an inventoried mount target.");
    const template = readManagedCandidateProfile(Buffer.from(canonicalJson({ schema: 1, kind: "managed-candidate-profile", profile: {
      ...selected.profile, rootfsComponentId: rootfs.id, rootfsDigest: rootfs.digest, pythonPath: "/" + python.executable, runnerPath: "/candidate-runner.py",
    } })), partial);
    const packMetadata = async (id, name, bytes, dependencies, provenance) => {
      const directory = path.join(stage, id);
      await fs.mkdir(directory, { mode: 0o700 });
      await fs.writeFile(path.join(directory, name), bytes, { flag: "wx", mode: 0o444 });
      const component = await packComponent({ id, version: selected.manifest.release, directory, outputDirectory: selected.outputDirectory, sourceBaseUrl: selected.sourceBaseUrl, provenance, dependencies });
      await fs.chmod(path.join(selected.outputDirectory, artifactFilename(component)), 0o444);
      return component;
    };
    const abi = await packMetadata("managed-host-abi", "host-abi.json", hostEvidence.bytes, [], selected.hostAbi.provenance);
    const policy = await packMetadata("managed-startup-policy", "candidate-profile.json", Buffer.from(canonicalJson(template) + "\n"), [rootfs.id], "Unqualified finite managed candidate metadata");
    const components = [...assembly.components.map(component => ({ ...component, source: { ...component.source, url: new URL(artifactFilename(component), selected.sourceBaseUrl).href },
      dependencies: component.id === "cloudx-core" ? ["node", "managed-host-bridge", "managed-python-rootfs", "managed-host-abi", "managed-startup-policy"] : component.dependencies })),
    bridge, rootfs, abi, policy, selected.providers.codex.component, selected.providers.claude.component];
    const manifest = { schema: 3, platform: assembly.platform, ...selected.manifest, components,
      entrypoints: { ...assembly.entrypoints, "managed-host-bridge": { ...bridgeReference, contract: "cloudx-managed-host-bridge-v2" },
        "credential-codex": selected.providers.codex.entrypoint, "credential-claude": selected.providers.claude.entrypoint, "credential-supervisor": selected.credentialSupervisor },
      runtime: { python: pythonReference, hostAbi: { componentId: abi.id, path: "host-abi.json" } } };
    const digest = manifestDigest(manifest);
    validateManifest(manifest, { approvedDigest: digest });
    await install([abi, policy]);
    await checkManagedRuntime(store, manifest, python, host);
    for (const component of components)
      assert(await store.verify(store.componentPath(component.digest), component) === true, "Final managed artifact verification did not confirm its actual content.");
    const filenames = components.map(artifactFilename).sort();
    assert(isDeepStrictEqual((await fs.readdir(selected.outputDirectory)).sort(), filenames), "Managed distribution has missing or extra payloads.");
    await inputs.assertCurrent();
    const currentParent = await ownedDirectory(parent), currentOutput = await ownedDirectory(selected.outputDirectory);
    assert(parentIdentity.dev === currentParent.dev && parentIdentity.ino === currentParent.ino && outputIdentity.dev === currentOutput.dev && outputIdentity.ino === currentOutput.ino,
      "The original output parent or exclusive directory changed identity.");
    const metadata = new Map();
    metadata.set("manifest.json", await writeJson(path.join(selected.outputDirectory, "manifest.json"), manifest));
    metadata.set("managed-assembly.json", await writeJson(path.join(selected.outputDirectory, "managed-assembly.json"), { schema: 1, kind: "unqualified-managed-assembly", manifestDigest: digest,
      inputs: { assemblyJson: { digest: assemblyEvidence.digest, size: assemblyEvidence.size }, sourceJson: { digest: sourceEvidence.digest, size: sourceEvidence.size } } }));
    for (const file of await fs.readdir(selected.outputDirectory)) {
      const declaration = components.find(component => artifactFilename(component) === file);
      const expected = declaration ? { ...declaration, mode: 0o444 } : metadata.get(file);
      assert(expected, "Managed output contains an undeclared file.");
      await hashFile(path.join(selected.outputDirectory, file), expected, { immutable: true });
      await durableFile(path.join(selected.outputDirectory, file));
    }
    assert(isDeepStrictEqual((await fs.readdir(selected.outputDirectory)).sort(), [...filenames, "manifest.json", "managed-assembly.json"].sort()), "Managed distribution changed its exact file set.");
    await inputs.assertCurrent();
    const finalOutput = await ownedDirectory(selected.outputDirectory), finalParent = await ownedDirectory(parent);
    assert(outputIdentity.dev === finalOutput.dev && outputIdentity.ino === finalOutput.ino && parentIdentity.dev === finalParent.dev && parentIdentity.ino === finalParent.ino,
      "The original managed output directory changed identity before sealing.");
    await fs.chmod(selected.outputDirectory, 0o555);
    await syncDirectory(selected.outputDirectory);
    await syncDirectory(parent);
    await inputs.assertCurrent();
    await verifySealedDistribution({ directory: selected.outputDirectory, parent, outputIdentity, parentIdentity, components, metadata });
    return Object.freeze({ schema: 1, kind: "unqualified-managed-assembly", manifestDigest: digest, manifest, directory: selected.outputDirectory });
  }
}

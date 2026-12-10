import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ManagedReleaseAssembler } from "./managed-release-assembler.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { OriginalCredentialProgram } from "./original-credential-program.mjs";
import { artifactFilename, manifestDigest, canonicalJson, resolveComponentClosure } from "./manifest.mjs";
import { readManagedCandidateProfile } from "./managed-candidate-profile.mjs";
import { managedReleaseInputs, managedComponentIds, makeWritable, byteDigest } from "./fixtures/managed-release-inputs.mjs";

const roots = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    await makeWritable(root);
    await fs.rm(root, { recursive: true });
  }
});
async function fixture(options) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-assembler-"));
  roots.push(root);
  return { root, ...await managedReleaseInputs(root, options) };
}
const assemble = source => new ManagedReleaseAssembler().assemble(source.input);

it("composes the actual six-component producer into twelve verified unsigned payloads without target admission", async () => {
  const source = await fixture();
  const snapshots = new Map();
  for (const component of source.assembly.components)
    snapshots.set(component.id, await fs.readFile(path.join(source.input.assemblyDirectory, artifactFilename(component))));
  const admission = vi.spyOn(OriginalCredentialProgram, "fromSelection").mockRejectedValue(new Error("Target admission must not run during composition"));
  for (const name of ["open", "readFile", "lstat", "realpath", "readdir"]) {
    const original = fs[name].bind(fs);
    vi.spyOn(fs, name).mockImplementation((file, ...args) => {
      expect(String(file)).not.toMatch(/^\/unqualified-host|^\/proc\/cpuinfo/);
      return original(file, ...args);
    });
  }
  const result = await assemble(source);
  expect(admission).not.toHaveBeenCalled();
  expect(result.kind).toBe("unqualified-managed-assembly");
  expect(result.manifestDigest).toBe(manifestDigest(result.manifest));
  expect(result.manifest.components.map(component => component.id)).toEqual(managedComponentIds);
  expect(result.manifest.capabilities).toEqual(source.input.manifest.capabilities);
  const receipt = JSON.parse(await fs.readFile(path.join(result.directory, "managed-assembly.json"), "utf8"));
  expect(receipt).toEqual({ schema: 1, kind: result.kind, manifestDigest: result.manifestDigest, inputs: {
    assemblyJson: { digest: byteDigest(canonicalJson(source.assembly)), size: Buffer.byteLength(canonicalJson(source.assembly)) },
    sourceJson: { digest: byteDigest(canonicalJson(source.source)), size: Buffer.byteLength(canonicalJson(source.source)) },
  } });
  expect((await fs.readdir(result.directory)).sort()).toEqual(["manifest.json", "managed-assembly.json", ...result.manifest.components.map(artifactFilename)].sort());
  expect(JSON.parse(await fs.readFile(path.join(result.directory, "manifest.json"), "utf8"))).toEqual(result.manifest);
  const store = new ArtifactStore({ root: path.join(source.root, "independent-verification"), allowLocalSources: true });
  for (const component of result.manifest.components) {
    const file = path.join(result.directory, artifactFilename(component));
    const directory = await store.install({ ...component, source: { ...component.source, url: pathToFileURL(file).href } }, { attempt: randomUUID() });
    expect(await store.verify(directory, component)).toBe(true);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o444);
    if (snapshots.has(component.id)) expect(await fs.readFile(file)).toEqual(snapshots.get(component.id));
  }
  for (const provider of ["codex", "claude"])
    expect(result.manifest.entrypoints[`credential-${provider}`]).toEqual(source.input.providers[provider].entrypoint);
  expect(result.manifest.entrypoints["credential-supervisor"]).toEqual(source.input.credentialSupervisor);
  expect(result.manifest.entrypoints.host).toEqual({ componentId: "cloudx-core", path: "scripts/release/managed-bootstrap-entry.mjs" });
  expect(result.manifest.entrypoints.bootstrap).toEqual(result.manifest.entrypoints.host);
  expect(result.manifest.entrypoints.installer).toEqual({ componentId: "cloudx-core", path: "scripts/release/managed-install-entry.mjs" });
  expect(result.manifest.components.find(component => component.id === "provider-claude").source).toEqual(source.input.providers.claude.component.source);
  expect(result.manifest.components.find(component => component.id === "managed-host-bridge").source.url).toBe(source.input.bridge.pin.url);
  const policy = result.manifest.components.find(component => component.id === "managed-startup-policy");
  const bytes = await fs.readFile(path.join(store.componentPath(policy.digest), "candidate-profile.json"));
  const template = readManagedCandidateProfile(bytes, result.manifest);
  expect(template.profile).not.toHaveProperty("ioDevices");
  expect(template.profile.rootfsDigest).toBe(source.input.pythonRootfs.component.digest);
  expect(resolveComponentClosure(result.manifest, ["cloudx-core"])).toContain(source.input.pythonRootfs.component.digest);
  expect((await fs.stat(result.directory)).mode & 0o777).toBe(0o555);
});

it("verifies relocated CI input while preserving original core and digest-relative role imports", async () => {
  const source = await fixture();
  const original = source.input.assemblyDirectory;
  const relocated = path.join(source.root, "relocated-ci-artifact");
  await fs.rename(original, relocated);
  source.input.assemblyDirectory = relocated;
  const originalJson = await fs.readFile(path.join(relocated, "assembly.json"));
  const result = await assemble(source);
  expect(await fs.readFile(path.join(relocated, "assembly.json"))).toEqual(originalJson);
  const core = source.assembly.components.find(component => component.id === "cloudx-core");
  expect(result.manifest.components.find(component => component.id === "cloudx-core").digest).toBe(core.digest);
  const store = new ArtifactStore({ root: path.join(source.root, "relocated-store"), allowLocalSources: true });
  const role = result.manifest.components.find(component => component.id === "cloudx-lifecycle");
  const directory = await store.install({ ...role, source: { ...role.source, url: pathToFileURL(path.join(result.directory, artifactFilename(role))).href } }, { attempt: randomUUID() });
  expect(await fs.readFile(path.join(directory, "apps/server/dist/lifecycle-generation.js"), "utf8")).toContain(core.digest.slice(7));
});

it.each(["missing-installer", "old-host", "old-bootstrap", "installer-path", "installer-component", "installer-arguments", "missing-file", "nonexecutable-file"])("refuses acquired fixed-entry mismatch before any output: %s", async change => {
  const source = await fixture();
  const core = source.assembly.components.find(component => component.id === "cloudx-core");
  if (change === "missing-installer") delete source.assembly.entrypoints.installer;
  if (change === "old-host") source.assembly.entrypoints.host = { componentId: core.id, path: "scripts/release/host-entry.mjs" };
  if (change === "old-bootstrap") source.assembly.entrypoints.bootstrap = { componentId: core.id, path: "scripts/release/bootstrap-entry.mjs" };
  if (change === "installer-path") source.assembly.entrypoints.installer = { componentId: core.id, path: "scripts/release/bootstrap-entry.mjs" };
  if (change === "installer-component") source.assembly.entrypoints.installer = { componentId: "cloudx-broker", path: "apps/server/dist/terminal/broker.js" };
  if (change === "installer-arguments") source.assembly.entrypoints.installer = { componentId: core.id, path: "scripts/release/managed-install-entry.mjs", args: [] };
  if (change === "missing-file") {
    expect(core.files.some(file => file.path === "scripts/release/managed-install-entry.mjs")).toBe(true);
    core.files = core.files.filter(file => file.path !== "scripts/release/managed-install-entry.mjs");
  }
  if (change === "nonexecutable-file") {
    const file = core.files.find(file => file.path === "scripts/release/managed-install-entry.mjs");
    expect(file).toBeDefined();
    file.mode = 0o444;
  }
  const bytes = await fs.readFile(path.join(source.input.assemblyDirectory, artifactFilename(core)));
  await fs.writeFile(path.join(source.input.assemblyDirectory, "assembly.json"), canonicalJson(source.assembly));
  await expect(assemble(source)).rejects.toThrow(/entry|installer|bootstrap/i);
  await expect(fs.lstat(source.input.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(source.input.assemblyDirectory, artifactFilename(core)))).toEqual(bytes);
});

it.each([
  input => { delete input.providers.claude; }, input => { input.providers.other = input.providers.codex; },
  input => { input.approved = true; }, input => { input.profile.ioDevices = [{ path: "/dev/fake", id: "1:1" }]; },
  input => { input.profile.wallTimeMs = 0; }, input => { input.bridge.pin.approved = true; },
  input => { input.providers.codex.entrypoint.contract = "execution-json-v3"; },
  input => { input.providers.claude.entrypoint.componentId = "provider-codex"; },
  input => { input.credentialSupervisor.componentId = "cloudx-core"; },
  input => { input.credentialSupervisor.path = "some-other-helper.py"; },
  input => { input.pythonRootfs.component.source.format = "single-file"; },
  input => { input.providers.claude.component.source.format = "tar"; },
  input => { input.providers.codex.component.dependencies = ["unacquired-library"]; },
  input => { input.sourceBaseUrl = "https://secret:password@product.invalid/"; },
])("refuses missing fixed input, invented authority or incomplete closure %#", async change => {
  const source = await fixture();
  change(source.input);
  await expect(assemble(source)).rejects.toThrow();
});

it.each(["bridge", "claude", "base"])("rejects changed original %s bytes", async target => {
  const source = await fixture();
  const file = target === "bridge" ? source.input.bridge.file : target === "claude"
    ? path.join(source.input.providers.claude.artifactDirectory, artifactFilename(source.input.providers.claude.component))
    : path.join(source.input.assemblyDirectory, artifactFilename(source.assembly.components[0]));
  await fs.chmod(file, 0o600);
  const bytes = await fs.readFile(file);
  bytes[bytes.length - 1] ^= 1;
  await fs.writeFile(file, bytes);
  await expect(assemble(source)).rejects.toThrow(/digest|artifact|archive|gzip|checksum/i);
});

it.each(["extra", "missing", "metadata"])("requires genuine exact CI assembly: %s", async change => {
  const source = await fixture();
  if (change === "extra") await fs.writeFile(path.join(source.input.assemblyDirectory, "unexpected"), "retain");
  if (change === "missing") await fs.unlink(path.join(source.input.assemblyDirectory, artifactFilename(source.assembly.components[0])));
  if (change === "metadata") {
    source.assembly.nativeRequirements = [];
    await fs.writeFile(path.join(source.input.assemblyDirectory, "assembly.json"), canonicalJson(source.assembly));
  }
  await expect(assemble(source)).rejects.toThrow();
});

it("rejects false store verification and a no-op install rather than issuing a receipt", async () => {
  const source = await fixture();
  vi.spyOn(ArtifactStore.prototype, "verify").mockResolvedValue(false);
  await expect(assemble(source)).rejects.toThrow(/confirm|verif/);
  vi.restoreAllMocks();
  vi.spyOn(ArtifactStore.prototype, "install").mockResolvedValue(path.join(source.root, "never-materialized"));
  await expect(assemble(source)).rejects.toThrow();
  await expect(fs.lstat(path.join(source.input.outputDirectory, "managed-assembly.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains a preexisting unknown output instead of replacing or adopting it", async () => {
  const source = await fixture();
  await fs.mkdir(source.input.outputDirectory);
  await fs.writeFile(path.join(source.input.outputDirectory, "unknown-hold"), "retain");
  await expect(assemble(source)).rejects.toThrow();
  expect(await fs.readFile(path.join(source.input.outputDirectory, "unknown-hold"), "utf8")).toBe("retain");
});

it.each(["rootfsComponentId", "rootfsDigest", "pythonPath", "runnerPath"])("rejects a caller-derived profile override instead of silently replacing %s", async name => {
  const source = await fixture();
  source.input.profile[name] = "caller-supplied-override";
  await expect(assemble(source)).rejects.toThrow(/profile|derived|input/);
});

it("requires privately acquired archive permissions without mutating the original source", async () => {
  const source = await fixture();
  const file = path.join(source.input.assemblyDirectory, artifactFilename(source.assembly.components[0]));
  await fs.chmod(file, 0o664);
  await expect(assemble(source)).rejects.toThrow(/untrusted|privileged/);
  expect((await fs.stat(file)).mode & 0o777).toBe(0o664);
});

it("refuses an actual six-component assembly with no supervisor instead of copying the checkout helper", async () => {
  const source = await fixture({ includeSupervisor: false });
  expect(source.assembly.components.every(component => !component.files.some(file => file.path.endsWith("terminal-supervisor.py")))).toBe(true);
  await expect(assemble(source)).rejects.toThrow(/lacks.*original supervisor/);
  await expect(fs.lstat(source.input.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("requires true verification in its own managed store, independently of the six-component CI verifier", async () => {
  const source = await fixture();
  const original = ArtifactStore.prototype.verify;
  vi.spyOn(ArtifactStore.prototype, "verify").mockImplementation(function (...args) {
    return this.root.startsWith(source.input.workDirectory + "/") && args[0] === this.componentPath(args[1].digest)
      ? Promise.resolve(false) : original.apply(this, args);
  });
  await expect(assemble(source)).rejects.toThrow(/Managed artifact verification/);
  await expect(fs.lstat(path.join(source.input.outputDirectory, "managed-assembly.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("delegates the actual package inventory check to the independent CI verifier", async () => {
  const source = await fixture();
  source.assembly.dependencies.core.totalFiles++;
  await fs.writeFile(path.join(source.input.assemblyDirectory, "assembly.json"), canonicalJson(source.assembly));
  await expect(assemble(source)).rejects.toThrow(/Materialized dependency/);
});

it.each(["mount", "runner", "python", "extension", "absent-import", "metadata-mode", "metadata-overflow"])("rejects an incomplete acquired rootfs: %s", async change => {
  const source = await fixture();
  if (change === "mount") await fs.rm(path.join(source.rootfsDirectory, "components/provider-codex"), { recursive: true });
  if (change === "runner") await fs.writeFile(path.join(source.rootfsDirectory, "candidate-runner.py"), "wrong runner");
  if (change === "python") {
    source.python.flags = ["-I", "-S"];
    await fs.writeFile(path.join(source.rootfsDirectory, "runtime.json"), canonicalJson(source.python));
  }
  if (change === "extension") await fs.rm(path.join(source.rootfsDirectory, "lib/python3.13/lib-dynload"), { recursive: true });
  if (change === "absent-import") await fs.writeFile(path.join(source.rootfsDirectory, source.python.absentSearch[0]), "undeclared import candidate");
  if (change === "metadata-mode") await fs.chmod(path.join(source.rootfsDirectory, "runtime.json"), 0o755);
  if (change === "metadata-overflow") await fs.writeFile(path.join(source.rootfsDirectory, "runtime.json"), Buffer.alloc(65537, 32));
  await source.repackRootfs();
  await expect(assemble(source)).rejects.toThrow(/mount|rootfs|runner|Python|prefix|inventory|runtime/i);
});

it.each(["source.json", "assembly.json"])("bounds original %s before parsing and rejects links", async name => {
  const source = await fixture();
  const file = path.join(source.input.assemblyDirectory, name);
  const bytes = await fs.readFile(file);
  await fs.rename(file, file + ".retained-original");
  await fs.symlink(file + ".retained-original", file);
  await expect(assemble(source)).rejects.toThrow(/links|Artifact path|regular|untrusted/);
  await fs.unlink(file);
  await fs.writeFile(file, Buffer.alloc((name === "source.json" ? 65536 : 16 * 1024 * 1024) + 1, 32), { mode: 0o600 });
  await expect(assemble(source)).rejects.toThrow(/size bound|metadata/);
  await fs.writeFile(file, bytes);
  await fs.unlink(file + ".retained-original");
});

it.each(["provider", "transitive", "needed", "runtime-load"])("rejects incomplete portable ABI declarations: %s", async change => {
  const source = await fixture();
  if (change === "provider") source.host.elf = source.host.elf.filter(entry => entry.file.componentId !== "provider-claude");
  if (change === "transitive") source.host.elf = source.host.elf.filter(entry => entry.file.hostPath !== "/unqualified-host/lib/libc.so.6");
  if (change === "needed") source.host.elf.find(entry => entry.file.componentId === "provider-codex").needed = [];
  if (change === "runtime-load") source.host.runtimeLoads[0].files = [{ hostPath: "/unqualified-host/uninventoried" }];
  await source.rewriteHost();
  await expect(assemble(source)).rejects.toThrow(/ELF|dependency|inventory|inventoried|runtime|declaration/i);
});

it.each(["link", "overflow", "invalid-json"])("bounds and retains original metadata before parsing: %s", async change => {
  const source = await fixture();
  const file = source.input.hostAbi.file;
  if (change === "link") {
    await fs.rename(file, file + ".original");
    await fs.symlink(file + ".original", file);
  } else {
    await fs.chmod(file, 0o600);
    const bytes = change === "overflow" ? Buffer.alloc(4 * 1024 * 1024 + 1, 32) : Buffer.from("{");
    await fs.writeFile(file, bytes);
    source.input.hostAbi.digest = byteDigest(bytes);
    source.input.hostAbi.size = bytes.length;
  }
  await expect(assemble(source)).rejects.toThrow();
});

it("refuses a byte-identical original inode replacement during composition and retains failure evidence", async () => {
  const source = await fixture();
  const original = fs.copyFile.bind(fs);
  let changed = false;
  vi.spyOn(fs, "copyFile").mockImplementation(async (...args) => {
    await original(...args);
    if (!changed && String(args[1]).startsWith(source.input.outputDirectory + "/")) {
      changed = true;
      const file = source.input.bridge.file;
      const bytes = await fs.readFile(file);
      await fs.rename(file, file + ".retained-original");
      await fs.writeFile(file, bytes, { mode: 0o444 });
    }
  });
  await expect(assemble(source)).rejects.toThrow(/identity|changed/);
  expect(changed).toBe(true);
  expect((await fs.readdir(source.input.outputDirectory)).length).toBeGreaterThan(0);
  await expect(fs.lstat(path.join(source.input.outputDirectory, "managed-assembly.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rechecks original manifest JSON bytes before returning a completed unqualified distribution", async () => {
  const source = await fixture();
  const original = fs.writeFile.bind(fs);
  vi.spyOn(fs, "writeFile").mockImplementation(async (file, ...args) => {
    await original(file, ...args);
    if (file === path.join(source.input.outputDirectory, "managed-assembly.json")) {
      const manifestFile = path.join(source.input.outputDirectory, "manifest.json");
      const bytes = await fs.readFile(manifestFile);
      bytes[2] ^= 32;
      await fs.chmod(manifestFile, 0o600);
      await original(manifestFile, bytes);
      await fs.chmod(manifestFile, 0o444);
    }
  });
  const outcome = await assemble(source).then(() => "unexpected resolution", error => error.message);
  expect(outcome).toMatch(/digest|identity|changed/);
});

it("refuses extra final output and retains the unknown file without a completion receipt", async () => {
  const source = await fixture();
  const original = fs.copyFile.bind(fs);
  let changed = false;
  vi.spyOn(fs, "copyFile").mockImplementation(async (...args) => {
    await original(...args);
    if (!changed && String(args[1]).startsWith(source.input.outputDirectory + "/")) {
      changed = true;
      await fs.writeFile(path.join(source.input.outputDirectory, "unknown-hold"), "retain");
    }
  });
  await expect(assemble(source)).rejects.toThrow(/extra|missing/);
  expect(await fs.readFile(path.join(source.input.outputDirectory, "unknown-hold"), "utf8")).toBe("retain");
  await expect(fs.lstat(path.join(source.input.outputDirectory, "managed-assembly.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["rootfsComponentId", "rootfsDigest", "pythonPath", "runnerPath", "ioDevices"])("rejects a non-enumerable original profile override before cloning: %s", async name => {
  const source = await fixture();
  Object.defineProperty(source.input.profile, name, { value: "forbidden-hidden-override", enumerable: false });
  const failure = await assemble(source).then(() => null, error => error);
  expect(failure).toBeInstanceOf(Error);
  await expect(fs.lstat(source.input.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

const closedInputObjects = {
  input: input => input,
  profile: input => input.profile,
  bridgePin: input => input.bridge.pin,
  providerSource: input => input.providers.codex.component.source,
  manifestBudgets: input => input.manifest.budgets,
  supervisor: input => input.credentialSupervisor,
};
it.each(Object.entries(closedInputObjects))("rejects complete own-key extras before cloning: %s", async (_name, select) => {
  for (const key of ["hiddenApproval", Symbol("hidden approval")]) {
    const source = await fixture();
    Object.defineProperty(select(source.input), key, { value: true, enumerable: false });
    const failure = await assemble(source).then(() => null, error => error);
    expect(failure).toBeInstanceOf(Error);
    await expect(fs.lstat(source.input.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it("does not call metadata accessors while checking the original input representation", async () => {
  const source = await fixture();
  let calls = 0;
  Object.defineProperty(source.input.profile, "wallTimeMs", { enumerable: true, get() { calls++; return 1000; } });
  const failure = await assemble(source).then(() => null, error => error);
  expect(failure).toBeInstanceOf(Error);
  expect(calls).toBe(0);
});

it.each(["models", "checks"])("does not discard non-JSON own array properties during the snapshot: %s", async name => {
  const source = await fixture();
  const array = name === "models" ? source.input.manifest.capabilities.models : source.input.manifest.checks;
  Object.defineProperty(array, "hiddenApproval", { value: true, enumerable: false });
  const failure = await assemble(source).then(() => null, error => error);
  expect(failure).toBeInstanceOf(Error);
});

function duringFinalDirectorySync(source, directory, change) {
  const original = fs.open.bind(fs);
  let changed = false;
  vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
    const handle = await original(file, ...args);
    if (String(file) !== directory || !(args[0] & constants.O_DIRECTORY)) return handle;
    return new Proxy(handle, { get(target, name) {
      if (name === "sync") return async () => {
        await target.sync();
        if (!changed && ((await fs.lstat(source.input.outputDirectory)).mode & 0o7777) === 0o555) {
          changed = true;
          await change();
        }
      };
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  });
  return () => changed;
}

it.each(["manifest.json", "managed-assembly.json"])("rechecks %s after the final sealed-directory sync", async name => {
  const source = await fixture();
  const file = path.join(source.input.outputDirectory, name);
  const changed = duringFinalDirectorySync(source, source.input.outputDirectory, async () => {
    const bytes = await fs.readFile(file);
    bytes[2] ^= 32;
    await fs.chmod(file, 0o600);
    await fs.writeFile(file, bytes);
    await fs.chmod(file, 0o444);
  });
  const failure = await assemble(source).then(() => null, error => error);
  expect(changed()).toBe(true);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toMatch(/digest|identity|changed/);
  expect((await fs.stat(file)).mode & 0o7777).toBe(0o444);
});

it.each(["payload", "extra", "mode"])("rechecks final output after the last parent sync: %s", async change => {
  const source = await fixture();
  const file = path.join(source.input.outputDirectory, artifactFilename(source.assembly.components[0]));
  const changed = duringFinalDirectorySync(source, path.dirname(source.input.outputDirectory), async () => {
    if (change === "payload") {
      const bytes = await fs.readFile(file);
      bytes[bytes.length - 1] ^= 1;
      await fs.chmod(file, 0o600);
      await fs.writeFile(file, bytes);
      await fs.chmod(file, 0o444);
    } else if (change === "extra") {
      await fs.chmod(source.input.outputDirectory, 0o700);
      await fs.writeFile(path.join(source.input.outputDirectory, "late-unknown-hold"), "retain");
      await fs.chmod(source.input.outputDirectory, 0o555);
    } else await fs.chmod(source.input.outputDirectory, 0o755);
  });
  const failure = await assemble(source).then(() => null, error => error);
  expect(changed()).toBe(true);
  expect(failure).toBeInstanceOf(Error);
  expect((await fs.readdir(source.input.outputDirectory)).length).toBeGreaterThan(0);
  if (change === "extra") expect(await fs.readFile(path.join(source.input.outputDirectory, "late-unknown-hold"), "utf8")).toBe("retain");
});

it.each(["empty", "same-bytes"])("refuses a late replacement of the original sealed output: %s", async replacement => {
  const source = await fixture();
  const retained = source.input.outputDirectory + ".retained-original";
  const original = fs.chmod.bind(fs);
  let changed = false;
  vi.spyOn(fs, "chmod").mockImplementation(async (file, mode) => {
    await original(file, mode);
    if (changed || String(file) !== source.input.outputDirectory || mode !== 0o555) return;
    changed = true;
    await fs.rename(file, retained);
    await fs.mkdir(file, { mode: 0o700 });
    if (replacement === "same-bytes") for (const name of await fs.readdir(retained))
      await fs.copyFile(path.join(retained, name), path.join(file, name), constants.COPYFILE_EXCL);
    await original(file, 0o555);
  });
  const failure = await assemble(source).then(() => null, error => error);
  expect(changed).toBe(true);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toMatch(/identity|original/);
  expect(await fs.readdir(retained)).toHaveLength(14);
  expect(await fs.readdir(source.input.outputDirectory)).toHaveLength(replacement === "empty" ? 0 : 14);
});

it("refuses replacement of the original parent during its final sync without adopting either tree", async () => {
  const source = await fixture();
  const retained = source.root + ".retained-original-parent";
  const changed = duringFinalDirectorySync(source, source.root, async () => {
    await fs.rename(source.root, retained);
    roots.push(retained);
    await fs.mkdir(source.root, { mode: 0o700 });
  });
  const failure = await assemble(source).then(() => null, error => error);
  expect(changed()).toBe(true);
  expect(failure).toBeInstanceOf(Error);
  expect(await fs.readdir(source.root)).toEqual([]);
  expect(await fs.readdir(path.join(retained, "distribution"))).toHaveLength(14);
});

it.each(["sync", "close", "both"])("retains original payload durability failures and closes once: %s", async failures => {
  const source = await fixture();
  const file = path.join(source.input.outputDirectory, artifactFilename(source.assembly.components[0]));
  const syncFailure = Object.assign(new Error("Original payload sync failure"), { code: "ESYNC" });
  const closeFailure = Object.assign(new Error("Original payload close failure"), { code: "ECLOSE" });
  const original = fs.open.bind(fs);
  let syncCalls = 0, closeCalls = 0;
  vi.spyOn(fs, "open").mockImplementation(async (opened, ...args) => {
    const handle = await original(opened, ...args);
    if (String(opened) !== file) return handle;
    let synced = false;
    return new Proxy(handle, { get(target, name) {
      if (name === "sync") return async () => {
        synced = true;
        syncCalls++;
        if (failures !== "close") throw syncFailure;
        await target.sync();
      };
      if (name === "close") return async () => {
        if (synced) closeCalls++;
        await target.close();
        if (synced && failures !== "sync") throw closeFailure;
      };
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  });
  const failure = await assemble(source).then(() => null, error => error);
  expect(syncCalls).toBe(1);
  expect(closeCalls).toBe(1);
  if (failures === "both") {
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([syncFailure, closeFailure]);
    expect(failure.cause).toBe(syncFailure);
    expect(failure.code).toBe("ESYNC");
  } else expect(failure).toBe(failures === "sync" ? syncFailure : closeFailure);
  expect(await fs.readdir(source.input.outputDirectory)).toHaveLength(1);
  await expect(fs.lstat(path.join(source.input.outputDirectory, "managed-assembly.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

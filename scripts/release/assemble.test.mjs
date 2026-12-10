import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { ReleaseAssembler } from "./assemble.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { runReleaseAssembly } from "../assemble-release.mjs";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";

const roots = [];
const execute = promisify(execFile);
async function writable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(directory, entry.name));
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-assemble-"));
  roots.push(root);
  const repository = path.join(root, "source");
  const write = async (relative, source) => {
    const file = path.join(repository, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, source);
    return file;
  };
  for (const directory of [
    "node_modules",
    "packages/shared",
    "packages/plugin-api",
    "apps/server/helpers",
    "apps/web/dist",
  ])
    await fs.mkdir(path.join(repository, directory), { recursive: true });
  await write("package.json", '{"type":"module"}');
  await write(
    "package-lock.json",
    JSON.stringify({
      name: "fixture",
      lockfileVersion: 3,
      packages: { "": { name: "fixture" } },
    }),
  );
  for (const name of ["shared", "plugin-api"])
    await write(
      `packages/${name}/package.json`,
      JSON.stringify({
        name: `@cloudx/${name}`,
        version: "1.0.0",
        type: "module",
        main: "dist/index.js",
        ...(name === "shared" ? { exports: { ".": "./dist/index.js", "./terminal-output": "./dist/terminalOutput.js" } } : {}),
      }),
    );
  await write(
    "scripts/release/protocol.mjs",
    "export class OriginalProtocol {}\n",
  );
  for (const name of ["host-entry", "bootstrap-entry", "managed-bootstrap-entry", "managed-install-entry", "role-bootstrap"])
    await write(
      `scripts/release/${name}.mjs`,
      `export {OriginalProtocol} from "./protocol.mjs"; export const entryKind=${JSON.stringify(name)};\n`,
    );
  await write(
    "scripts/cloudx-release.mjs",
    'export {OriginalProtocol} from "./release/protocol.mjs";\n',
  );
  for (const entry of [
    "terminal/broker",
    "lifecycle-generation",
    "web-generation",
  ]) {
    const depth = entry.startsWith("terminal/") ? "../../../../" : "../../../";
    await write(
      `apps/server/dist/${entry}.js`,
      `export {OriginalProtocol} from "${depth}scripts/release/protocol.mjs";\n`,
    );
  }
  await write("apps/web/dist/index.html", "<html>first</html>\n");
  await fs.mkdir(path.join(repository, "node_modules/@cloudx"));
  await fs.symlink("../../packages/shared", path.join(repository, "node_modules/@cloudx/shared"));
  await write("packages/shared/dist/terminalOutput.js", "export const terminalOutputProtocol=2;");
  await write("apps/server/dist/lifecycle/RuntimeIdentity.js", 'import {terminalOutputProtocol} from "@cloudx/shared/terminal-output"; export function runtimeIdentity(component,binding) {return Object.freeze({terminalOutputProtocol,component,generation:binding.generation});}');
  await write("apps/server/dist/lifecycle/WebGeneration.js", 'import {terminalOutputProtocol} from "@cloudx/shared/terminal-output"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value){if(value.terminalOutputProtocol!==terminalOutputProtocol)throw new Error("incompatible");return value;} export function buildWebGeneration(options){const identity=runtimeIdentity("web",options);readLifecycleIdentity(options);return identity;}');
  await write("apps/server/dist/lifecycle/LifecycleRuntime.js", 'import {runtimeIdentity} from "./RuntimeIdentity.js"; export class LifecycleRuntime {constructor(options){this.processIdentity=runtimeIdentity("lifecycle",options);}identity(){return {...this.processIdentity,admission:"passive"};}}');
  for (const [role, source] of Object.entries({
    web: 'import {buildWebGeneration} from "./lifecycle/WebGeneration.js"; export async function startReleaseRole(allocation){return await buildWebGeneration(allocation);}',
    lifecycle: 'import {LifecycleRuntime} from "./lifecycle/LifecycleRuntime.js"; export async function startReleaseRole(allocation){const runtime=new LifecycleRuntime(allocation);return {identity:()=>runtime.identity()};}',
  })) {
    const entry = `apps/server/dist/${role}-generation.js`;
    await write(entry, await fs.readFile(path.join(repository, entry), "utf8") + source);
  }
  await write(".cloudx/credential.json", "must not copy");
  await write("apps/server/dist/unused.test.js", "must not copy");
  const header = Buffer.alloc(64);
  header.write("\x7fELF", "binary");
  header[4] = 2;
  header[5] = 1;
  header.writeUInt16LE(62, 18);
  const nodeExecutable = path.join(
    root,
    "fixture-elf-not-a-qualified-interpreter",
  );
  await fs.writeFile(nodeExecutable, header, { mode: 0o755 });
  const workDirectory = path.join(root, "work");
  const outputDirectory = path.join(root, "output");
  for (const directory of [workDirectory, outputDirectory])
    await fs.mkdir(directory, { mode: 0o700 });
  const options = {
    version: "fixture-1",
    provenance: "Inert assembly regression, not native runtime qualification",
    sourceBaseUrl: pathToFileURL(outputDirectory + "/").href,
    workDirectory,
    outputDirectory,
    nodeExecutable,
  };
  const assemble = (changes = {}) =>
    new ReleaseAssembler({ repositoryRoot: repository }).assemble({
      ...options,
      ...changes,
    });
  return { root, repository, write, options, assemble };
}

it("packs separate verified components with a single relocated protocol identity and no checkout dependency", async () => {
  const fixtureState = await fixture();
  const assembled = await fixtureState.assemble();
  expect(assembled.components.map(({ id }) => id)).toEqual([
    "node",
    "cloudx-core",
    "cloudx-broker",
    "cloudx-lifecycle",
    "cloudx-web",
    "cloudx-web-assets",
  ]);
  const store = new ArtifactStore({
    root: path.join(fixtureState.root, "installed"),
    allowLocalSources: true,
  });
  for (const component of assembled.components) {
    const directory = await store.install(component, { attempt: randomUUID() });
    expect(await store.verify(directory, component)).toBe(true);
    expect(
      component.files.some(({ path: relative }) =>
        /credential|unused\.test|node_modules\/.cache/.test(relative),
      ),
    ).toBe(false);
  }
  const installed = (name) => {
    const entry = assembled.entrypoints[name];
    const component = assembled.components.find(
      ({ id }) => id === entry.componentId,
    );
    return pathToFileURL(
      path.join(store.componentPath(component.digest), entry.path),
    ).href;
  };
  const script = `const urls=${JSON.stringify([installed("host"), installed("bootstrap"), installed("installer"), installed("cli"), installed("lifecycle"), installed("broker"), installed("web"), installed("role-bootstrap")])};const modules=await Promise.all(urls.map(url=>import(url)));console.log(JSON.stringify({oneIdentity:modules.every(module=>module.OriginalProtocol===modules[0].OriginalProtocol)}));`;
  const { stdout } = await execute(
    process.execPath,
    ["--max-old-space-size=1536", "--input-type=module", "-e", script],
    {
      cwd: fixtureState.root,
      env: { PATH: "/usr/bin:/bin", HOME: fixtureState.root },
      timeout: 15000,
      maxBuffer: 65536,
    },
  );
  expect(JSON.parse(stdout)).toEqual({ oneIdentity: true });
  expect(await fs.readdir(fixtureState.options.workDirectory)).toEqual([]);
});

it("packs the fixed managed first-install defaults as real executable files while retaining the role and control entries", async () => {
  const source = await fixture();
  const assembly = await source.assemble();
  const expected = { host: "scripts/release/managed-bootstrap-entry.mjs", bootstrap: "scripts/release/managed-bootstrap-entry.mjs",
    installer: "scripts/release/managed-install-entry.mjs", "role-bootstrap": "scripts/release/role-bootstrap.mjs", cli: "scripts/cloudx-release.mjs" };
  const core = assembly.components.find(component => component.id === "cloudx-core");
  const store = new ArtifactStore({ root: path.join(source.root, "fixed-entry-store"), allowLocalSources: true });
  const directory = await store.install(core, { attempt: randomUUID() });
  expect(await store.verify(directory, core)).toBe(true);
  for (const [name, relative] of Object.entries(expected)) {
    expect(assembly.entrypoints[name]).toEqual({ componentId: "cloudx-core", path: relative });
    expect(core.files.find(file => file.path === relative)?.mode).toBe(0o555);
    expect((await fs.stat(path.join(directory, relative))).mode & 0o777).toBe(0o555);
    expect(await fs.readFile(path.join(directory, relative))).toEqual(await fs.readFile(path.join(source.repository, relative)));
  }
  expect(core.files.some(file => ["scripts/release/host-entry.mjs", "scripts/release/bootstrap-entry.mjs"].includes(file.path))).toBe(false);
});

it.each(["managed-bootstrap-entry", "managed-install-entry"])("refuses missing %s source instead of selecting old entries", async name => {
  const source = await fixture();
  await fs.unlink(path.join(source.repository, `scripts/release/${name}.mjs`));
  await expect(source.assemble()).rejects.toThrow(/ENOENT|entry|resolve/i);
  expect(await fs.readdir(source.options.outputDirectory)).toEqual([]);
});

it("retains the selected native input as an unqualified requirement instead of loading or acquiring it", async () => {
  const value = await fixture();
  await value.write("scripts/release/managed-host-bridge.mjs",
    'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); export const load = file => require(file);');
  await value.write("scripts/release/managed-bootstrap-entry.mjs", 'export { load } from "./managed-host-bridge.mjs";');
  const assembly = await value.assemble();
  expect(assembly.nativeRequirements).toEqual([{ module: "scripts/release/managed-host-bridge.mjs", expression: "file",
    entrypoint: "managed-host-bridge", contract: "cloudx-managed-host-bridge-v2" }]);
  expect(assembly.components).toHaveLength(6);
  expect(assembly.components.find(component => component.id === "cloudx-core").files)
    .toContainEqual(expect.objectContaining({ path: "scripts/release/managed-host-bridge.mjs" }));
  expect(assembly.entrypoints).not.toHaveProperty("managed-host-bridge");
  expect(assembly).not.toHaveProperty("signature");
});

it("does not invalidate runtime code when only web assets change", async () => {
  const fixtureState = await fixture();
  const before = await fixtureState.assemble();
  await fixtureState.write("apps/web/dist/index.html", "<html>second</html>\n");
  const after = await fixtureState.assemble({
    version: "fixture-2",
    provenance: "Changed release transport metadata",
  });
  const hashes = (result) =>
    Object.fromEntries(result.components.map(({ id, digest }) => [id, digest]));
  const oldHashes = hashes(before);
  const newHashes = hashes(after);
  expect(newHashes["cloudx-web-assets"]).not.toBe(
    oldHashes["cloudx-web-assets"],
  );
  for (const id of [
    "node",
    "cloudx-core",
    "cloudx-broker",
    "cloudx-lifecycle",
    "cloudx-web",
  ])
    expect(newHashes[id]).toBe(oldHashes[id]);
});

it("materializes workspace package roots while preserving relative helper imports", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "packages/shared/dist/index.js",
    'export {value} from "../value.mjs";\n',
  );
  await fixtureState.write(
    "packages/shared/value.mjs",
    "export const value = 42;\n",
  );
  await fixtureState.write(
    "apps/server/dist/web-generation.js",
    await fs.readFile(path.join(fixtureState.repository, "apps/server/dist/web-generation.js"), "utf8") + '\nexport {value} from "@cloudx/shared";\n',
  );
  const result = await fixtureState.assemble();
  const component = result.components.find(({ id }) => id === "cloudx-web");
  expect(component.files.map(({ path: relative }) => relative)).toEqual(
    expect.arrayContaining([
      "node_modules/@cloudx/shared/package.json",
      "node_modules/@cloudx/shared/dist/index.js",
      "node_modules/@cloudx/shared/value.mjs",
    ]),
  );
});

it.each(["link", "state"])(
  "refuses a %s web asset before publishing a complete release",
  async (kind) => {
    const fixtureState = await fixture();
    if (kind === "link")
      await fs.symlink(
        "/etc/passwd",
        path.join(fixtureState.repository, "apps/web/dist/leak"),
      );
    else
      await fixtureState.write(
        "apps/web/dist/.cloudx/private.json",
        "must not copy",
      );
    await expect(fixtureState.assemble()).rejects.toThrow(/link|state|cache/);
    expect(await fs.readdir(fixtureState.options.workDirectory)).toEqual([]);
  },
);

it("refuses a non-ELF interpreter instead of manufacturing a runtime identity", async () => {
  const fixtureState = await fixture();
  await fs.writeFile(
    fixtureState.options.nodeExecutable,
    "#!/bin/sh\nexit 0\n",
  );
  await expect(fixtureState.assemble()).rejects.toThrow(/ELF|interpreter/);
});

it("uses the real build command without marking its outputs approved", async () => {
  const fixtureState = await fixture();
  const options = fixtureState.options;
  const result = await runReleaseAssembly([
    fixtureState.repository,
    options.workDirectory,
    options.outputDirectory,
    options.nodeExecutable,
    options.version,
    options.provenance,
    options.sourceBaseUrl,
  ]);
  expect(result).toMatchObject({
    schema: 3,
    kind: "unqualified-assembly",
    platform: "linux-x64",
    assets: { componentId: "cloudx-web-assets", path: "web" },
  });
  expect(
    result.components.find(({ id }) => id === "cloudx-web-assets").files[0]
      .path,
  ).toBe("web/index.html");
  expect(result).not.toHaveProperty("signature");
});

it("emits every declared artifact through the actual standalone assembly command", async () => {
  const fixtureState = await fixture();
  const options = fixtureState.options;
  const { stdout } = await execute(process.execPath, [
    fileURLToPath(new URL("../assemble-release.mjs", import.meta.url)),
    fixtureState.repository, options.workDirectory, options.outputDirectory, options.nodeExecutable,
    options.version, options.provenance, options.sourceBaseUrl,
  ], { cwd: fixtureState.root, timeout: 15000, maxBuffer: 1024 * 1024 });
  const assembled = JSON.parse(stdout);
  expect(assembled).toMatchObject({ schema: 3, kind: "unqualified-assembly", platform: "linux-x64", nativeRequirements: [] });
  expect(assembled.components.map(({ id }) => id)).toEqual([
    "node", "cloudx-core", "cloudx-broker", "cloudx-lifecycle", "cloudx-web", "cloudx-web-assets",
  ]);
  expect(Object.keys(assembled.entrypoints).sort()).toEqual([
    "bootstrap", "broker", "cli", "host", "installer", "lifecycle", "node", "role-bootstrap", "web",
  ]);
  expect(assembled.assets).toEqual({ componentId: "cloudx-web-assets", path: "web" });
  expect((await fs.readdir(options.outputDirectory)).sort()).toEqual(
    assembled.components.map(component => `${component.digest.slice(7)}.tgz`).sort(),
  );
  const store = new ArtifactStore({ root: path.join(fixtureState.root, "standalone-installed"), allowLocalSources: true });
  for (const component of assembled.components) {
    const directory = await store.install(component, { attempt: randomUUID() });
    expect(await store.verify(directory, component)).toBe(true);
    for (const entry of Object.values(assembled.entrypoints).filter(entry => entry.componentId === component.id)) {
      expect((await fs.stat(path.join(directory, entry.path))).mode & 0o777).toBe(0o555);
      if (entry.runtimeMetadata) expect(await fs.readFile(path.join(directory, entry.runtimeMetadata), "utf8")).toContain('"terminalOutputProtocol":2');
    }
  }
  expect(await fs.readdir(options.workDirectory)).toEqual([]);
  expect(assembled).not.toHaveProperty("signature");
});

it("relocates the locked transitive npm closure without ambient package lookup", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/web-generation.js",
    await fs.readFile(path.join(fixtureState.repository, "apps/server/dist/web-generation.js"), "utf8") + '\nexport {value} from "dependency";',
  );
  await fixtureState.write(
    "node_modules/dependency/package.json",
    JSON.stringify({
      name: "dependency",
      version: "1.0.0",
      type: "module",
      main: "index.js",
      dependencies: { "dependency-child": "1.0.0" },
    }),
  );
  await fixtureState.write(
    "node_modules/dependency/index.js",
    'export {value} from "dependency-child";',
  );
  await fixtureState.write(
    "node_modules/dependency-child/package.json",
    JSON.stringify({
      name: "dependency-child",
      version: "1.0.0",
      type: "module",
      main: "index.js",
    }),
  );
  await fixtureState.write(
    "node_modules/dependency-child/index.js",
    'import fs from "node:fs"; export const value = fs.readFileSync(new URL("./data.bin", import.meta.url)).toString("hex");',
  );
  await fixtureState.write(
    "node_modules/dependency-child/data.bin",
    Buffer.from([0, 7, 255]),
  );
  await fixtureState.write(
    "package-lock.json",
    JSON.stringify({
      name: "fixture",
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture" },
        "node_modules/dependency": {
          version: "1.0.0",
          dependencies: { "dependency-child": "1.0.0" },
        },
        "node_modules/dependency-child": { version: "1.0.0" },
      },
    }),
  );
  const result = await fixtureState.assemble();
  const store = new ArtifactStore({
    root: path.join(fixtureState.root, "installed"),
    allowLocalSources: true,
  });
  for (const component of result.components)
    await store.install(component, { attempt: randomUUID() });
  const entry = result.entrypoints.web;
  const component = result.components.find(
    ({ id }) => id === entry.componentId,
  );
  const url = pathToFileURL(
    path.join(store.componentPath(component.digest), entry.path),
  ).href;
  const { stdout } = await execute(
    process.execPath,
    [
      "--max-old-space-size=1536",
      "--input-type=module",
      "-e",
      `const module=await import(${JSON.stringify(url)});console.log(module.value);`,
    ],
    {
      cwd: fixtureState.root,
      env: { PATH: "/usr/bin:/bin", HOME: fixtureState.root },
      timeout: 15000,
      maxBuffer: 65536,
    },
  );
  expect(stdout.trim()).toBe("0007ff");
  expect(result.dependencies.web.packages.map(({ name }) => name)).toEqual([
    "dependency",
    "dependency-child",
  ]);
});

it.each(["workDirectory", "outputDirectory"])(
  "refuses %s overlapping code or asset inputs",
  async (field) => {
    const fixtureState = await fixture();
    const directory =
      field === "workDirectory"
        ? fixtureState.repository
        : path.join(fixtureState.repository, "apps/web/dist");
    await expect(fixtureState.assemble({ [field]: directory })).rejects.toThrow(
      /overlap runtime source/,
    );
  },
);

it.each([
  [],
  ["source"],
  Array(8).fill("extra"),
  ["", ...Array(6).fill("value")],
])("refuses incomplete build command inputs", async (...args) => {
  await expect(runReleaseAssembly(args)).rejects.toThrow(/Usage/);
});

it("binds role metadata to the actual final relocated implementations", async () => {
  const fixtureState = await fixture();
  const assembled = await fixtureState.assemble();
  const store = new ArtifactStore({root:path.join(fixtureState.root,"installed"),allowLocalSources:true});
  for (const component of assembled.components) await store.install(component,{attempt:randomUUID()});
  for (const role of ["web","lifecycle"]) {
    const entry=assembled.entrypoints[role];
    const component=assembled.components.find(({id})=>id===entry.componentId);
    expect(entry.runtimeMetadata).toBe(`runtime-compatibility/${role}.json`);
    expect(component.files.find(({path:relative})=>relative===entry.runtimeMetadata).mode).toBe(0o444);
    const metadata=await new RuntimeCompatibilityProducer({directory:store.componentPath(component.digest)}).verify({role,entrypoint:entry.path});
    expect(metadata).toMatchObject({role,terminalOutputProtocol:2});
    expect(metadata.implementation.find(({path:relative})=>relative===entry.path).digest).toBe(component.files.find(({path:relative})=>relative===entry.path).digest);
  }
});

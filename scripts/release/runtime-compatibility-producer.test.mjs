import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import ts from "typescript";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";
import { canonicalJson } from "./manifest.mjs";

const roots = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of roots.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-runtime-producer-"),
  );
  roots.push(directory);
  const write = async (file, source) => {
    await fs.mkdir(path.dirname(path.join(directory, file)), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(path.join(directory, file), source);
  };
  await write("package.json", '{"type":"module"}');
  await write(
    "node_modules/@cloudx/shared/package.json",
    JSON.stringify({
      name: "@cloudx/shared",
      version: "1.0.0",
      type: "module",
      main: "dist/index.js",
    }),
  );
  await write(
    "node_modules/@cloudx/shared/dist/index.js",
    'export {terminalOutputProtocol} from "./terminalOutput.js";',
  );
  await write(
    "node_modules/@cloudx/shared/dist/terminalOutput.js",
    "export const terminalOutputProtocol = 2;",
  );
  await write(
    "apps/server/dist/lifecycle/RuntimeIdentity.js",
    'import {terminalOutputProtocol} from "@cloudx/shared"; export function runtimeIdentity(component,binding) { return Object.freeze({terminalOutputProtocol,component,generation:binding.generation}); }',
  );
  await write(
    "apps/server/dist/lifecycle/WebGeneration.js",
    'import {terminalOutputProtocol} from "@cloudx/shared"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value) { if (value.terminalOutputProtocol !== terminalOutputProtocol) throw new Error("incompatible"); return value; } export async function buildWebGeneration(options) { const identity=runtimeIdentity("web",options); readLifecycleIdentity(options); return identity; }',
  );
  await write(
    "apps/server/dist/lifecycle/LifecycleRuntime.js",
    'import {runtimeIdentity} from "./RuntimeIdentity.js"; export class LifecycleRuntime { constructor(options) { this.processIdentity=runtimeIdentity("lifecycle",options); } identity() { return {...this.processIdentity,admission:"passive"}; } }',
  );
  await write(
    "apps/server/dist/web-generation.js",
    'import {buildWebGeneration} from "./lifecycle/WebGeneration.js"; export async function startReleaseRole(allocation) { return await buildWebGeneration(allocation); } throw new Error("producer must not execute this module");',
  );
  await write(
    "apps/server/dist/lifecycle-generation.js",
    'import {LifecycleRuntime} from "./lifecycle/LifecycleRuntime.js"; export async function startReleaseRole(allocation) { const runtime=new LifecycleRuntime(allocation); return {identity:()=>runtime.identity()}; }',
  );
  const producer = () => new RuntimeCompatibilityProducer({ directory });
  const entrypoint = (role) => `apps/server/dist/${role}-generation.js`;
  return { directory, write, producer, entrypoint };
}

it.each(["web", "lifecycle"])(
  "derives %s metadata from actual emitted bindings without executing modules",
  async (role) => {
    const fixtureState = await fixture();
    const metadata = await fixtureState
      .producer()
      .generate({ role, entrypoint: fixtureState.entrypoint(role) });
    expect(metadata).toMatchObject({
      schema: 1,
      role,
      entrypoint: fixtureState.entrypoint(role),
      terminalOutputProtocol: 2,
    });
    const paths = metadata.implementation.map(({ path: file }) => file);
    expect(paths).toEqual([...paths].sort());
    expect(paths).toEqual(
      expect.arrayContaining([
        fixtureState.entrypoint(role),
        "apps/server/dist/lifecycle/RuntimeIdentity.js",
        "node_modules/@cloudx/shared/package.json",
        "node_modules/@cloudx/shared/dist/index.js",
        "node_modules/@cloudx/shared/dist/terminalOutput.js",
      ]),
    );
    for (const implementation of metadata.implementation)
      expect(implementation.digest).toBe(
        `sha256:${createHash("sha256")
          .update(
            await fs.readFile(
              path.join(fixtureState.directory, implementation.path),
            ),
          )
          .digest("hex")}`,
      );
  },
);

it("follows the selected export condition instead of a source decoy or module field", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "node_modules/@cloudx/shared/package.json",
    JSON.stringify({
      name: "@cloudx/shared",
      version: "1.0.0",
      type: "module",
      module: "wrong.js",
      exports: {
        module: "./wrong.js",
        node: { import: "./dist/index.js" },
        default: "./wrong.js",
      },
    }),
  );
  await fixtureState.write(
    "node_modules/@cloudx/shared/wrong.js",
    "export const terminalOutputProtocol=9;",
  );
  await fixtureState.write(
    "decoy.js",
    "export const terminalOutputProtocol=7;",
  );
  const metadata = await fixtureState
    .producer()
    .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") });
  expect(metadata.terminalOutputProtocol).toBe(2);
  expect(
    metadata.implementation.some(({ path: file }) => /wrong|decoy/.test(file)),
  ).toBe(false);
});

it("matches the pinned Node module-sync condition rather than certifying a different default export", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "node_modules/@cloudx/shared/package.json",
    JSON.stringify({
      name: "@cloudx/shared",
      type: "module",
      exports: {
        "module-sync": "./synchronous.js",
        default: "./dist/index.js",
      },
    }),
  );
  await fixtureState.write(
    "node_modules/@cloudx/shared/synchronous.js",
    "export const terminalOutputProtocol=7;",
  );
  const observed = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import {terminalOutputProtocol} from "@cloudx/shared"; process.stdout.write(String(terminalOutputProtocol));',
    ],
    {
      cwd: fixtureState.directory,
      timeout: 3000,
      maxBuffer: 4096,
      encoding: "utf8",
    },
  );
  expect(observed).toBe("7");
  const metadata = await fixtureState
    .producer()
    .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") });
  expect(metadata.terminalOutputProtocol).toBe(Number(observed));
  expect(metadata.implementation.map((reference) => reference.path)).toContain(
    "node_modules/@cloudx/shared/synchronous.js",
  );
});

it("follows aliases to one numeric origin and changes its descriptor when emitted bytes change", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "node_modules/@cloudx/shared/dist/index.js",
    'export {wireVersion as terminalOutputProtocol} from "./terminalOutput.js";',
  );
  await fixtureState.write(
    "node_modules/@cloudx/shared/dist/terminalOutput.js",
    "const wireVersion=3; export {wireVersion};",
  );
  const metadata = await fixtureState
    .producer()
    .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") });
  expect(metadata.terminalOutputProtocol).toBe(3);
});

it.each([
  "let terminalOutputProtocol=2",
  "const terminalOutputProtocol=Number(2)",
  "const terminalOutputProtocol=0",
  "const terminalOutputProtocol=1.5",
  "const terminalOutputProtocol=9007199254740992",
])("refuses unsupported producer declaration: %s", async (declaration) => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "node_modules/@cloudx/shared/dist/terminalOutput.js",
    `export ${declaration};`,
  );
  await expect(
    fixtureState
      .producer()
      .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
  ).rejects.toThrow(/constant|integer|binding|producer/);
});

it.each(["entrypoint", "identity", "guard", "shadow"])(
  "refuses a disconnected or shadowed %s binding",
  async (fault) => {
    const fixtureState = await fixture();
    if (fault === "entrypoint")
      await fixtureState.write(
        "apps/server/dist/web-generation.js",
        'import {buildWebGeneration} from "./lifecycle/WebGeneration.js"; export async function startReleaseRole(value) { return value; }',
      );
    if (fault === "identity")
      await fixtureState.write(
        "apps/server/dist/lifecycle/RuntimeIdentity.js",
        'import {terminalOutputProtocol} from "@cloudx/shared"; export function runtimeIdentity(component,binding) { return Object.freeze({terminalOutputProtocol:1,component}); }',
      );
    if (fault === "guard")
      await fixtureState.write(
        "apps/server/dist/lifecycle/WebGeneration.js",
        'import {terminalOutputProtocol} from "@cloudx/shared"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value) { if (value.terminalOutputProtocol !== 1) throw new Error("incompatible"); return value; } export function buildWebGeneration(options) { const identity=runtimeIdentity("web",options); readLifecycleIdentity(options); return identity; }',
      );
    if (fault === "shadow")
      await fixtureState.write(
        "apps/server/dist/lifecycle/WebGeneration.js",
        'import {terminalOutputProtocol} from "@cloudx/shared"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value, terminalOutputProtocol) { if (value.terminalOutputProtocol !== terminalOutputProtocol) throw new Error("incompatible"); return value; } export function buildWebGeneration(options) { const identity=runtimeIdentity("web",options); readLifecycleIdentity(options,2); return identity; }',
      );
    await expect(
      fixtureState
        .producer()
        .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
    ).rejects.toThrow(/binding|producer|identity|guard|call/);
  },
);

it("refuses identical numbers from different producer bindings", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/lifecycle/RuntimeIdentity.js",
    "const terminalOutputProtocol=2; export function runtimeIdentity(component,binding) { return Object.freeze({terminalOutputProtocol,component}); }",
  );
  await expect(
    fixtureState
      .producer()
      .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
  ).rejects.toThrow(/same|binding/);
});

it("refuses ambiguous named re-exports instead of selecting one", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "node_modules/@cloudx/shared/dist/other.js",
    "export const terminalOutputProtocol=2;",
  );
  await fixtureState.write(
    "node_modules/@cloudx/shared/dist/index.js",
    'export {terminalOutputProtocol} from "./terminalOutput.js"; export {terminalOutputProtocol} from "./other.js";',
  );
  await expect(
    fixtureState
      .producer()
      .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
  ).rejects.toThrow(/ambiguous|duplicate|binding/);
});

it.each(["symlink", "hardlink", "escape"])(
  "refuses %s code inputs",
  async (fault) => {
    const fixtureState = await fixture();
    const target = path.join(
      fixtureState.directory,
      "node_modules/@cloudx/shared/dist/terminalOutput.js",
    );
    const other = path.join(fixtureState.directory, "original.js");
    await fs.rename(target, other);
    if (fault === "symlink") await fs.symlink(other, target);
    else if (fault === "hardlink") await fs.link(other, target);
    else
      await fixtureState.write(
        "node_modules/@cloudx/shared/dist/index.js",
        'export {terminalOutputProtocol} from "../../../../../../outside.js";',
      );
    await expect(
      fixtureState
        .producer()
        .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
    ).rejects.toThrow();
  },
);

it("refuses reserved metadata input and verifies canonical metadata against actual final code", async () => {
  const fixtureState = await fixture();
  const input = { role: "web", entrypoint: fixtureState.entrypoint("web") };
  const metadata = await fixtureState.producer().generate(input);
  await fixtureState.write(
    "runtime-compatibility/web.json",
    canonicalJson(metadata) + "\n",
  );
  await expect(fixtureState.producer().generate(input)).rejects.toThrow(
    /reserved|exists/,
  );
  await expect(fixtureState.producer().verify(input)).resolves.toEqual(
    metadata,
  );
  await fixtureState.write(
    "node_modules/@cloudx/shared/dist/terminalOutput.js",
    "export const terminalOutputProtocol=3;",
  );
  await expect(fixtureState.producer().verify(input)).rejects.toThrow(
    /metadata|implementation|match/,
  );
});

it("refuses a lifecycle class that advertises a different field than its original identity", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/lifecycle/LifecycleRuntime.js",
    'import {runtimeIdentity} from "./RuntimeIdentity.js"; export class LifecycleRuntime { constructor(options) { this.processIdentity=runtimeIdentity("lifecycle",options); } identity() { return {terminalOutputProtocol:1}; } }',
  );
  await expect(
    fixtureState.producer().generate({
      role: "lifecycle",
      entrypoint: fixtureState.entrypoint("lifecycle"),
    }),
  ).rejects.toThrow(/identity|producer/);
});

async function emitActualRoleSources(fixtureState) {
  for (const relative of [
    "apps/server/dist/web-generation.js",
    "apps/server/dist/lifecycle-generation.js",
    "apps/server/dist/lifecycle/WebGeneration.js",
    "apps/server/dist/lifecycle/LifecycleRuntime.js",
    "apps/server/dist/lifecycle/RuntimeIdentity.js",
    "node_modules/@cloudx/shared/package.json",
    "node_modules/@cloudx/shared/dist/index.js",
    "node_modules/@cloudx/shared/dist/terminalOutput.js",
  ]) {
    const sourcePath = relative.startsWith("node_modules/@cloudx/shared/")
      ? relative.replace("node_modules/@cloudx/shared/", "packages/shared/")
      : relative;
    const source = path.resolve(
      sourcePath.endsWith(".js")
        ? sourcePath.replace("/dist/", "/src/").slice(0, -3) + ".ts"
        : sourcePath,
    );
    const bytes = await fs.readFile(source, "utf8");
    const emitted = source.endsWith(".ts")
      ? ts.transpileModule(bytes, {
          fileName: source,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        }).outputText
      : bytes;
    await fixtureState.write(relative, emitted);
  }
}

it("derives metadata from actual role sources emitted in an isolated fixture without starting either role", async () => {
  const fixtureState = await fixture();
  await emitActualRoleSources(fixtureState);
  for (const role of ["web", "lifecycle"]) {
    const metadata = await fixtureState
      .producer()
      .generate({ role, entrypoint: fixtureState.entrypoint(role) });
    expect(metadata.terminalOutputProtocol).toBe(2);
    expect(metadata.implementation.map(({ path: file }) => file)).toContain(
      `apps/server/dist/lifecycle/${role === "web" ? "WebGeneration" : "LifecycleRuntime"}.js`,
    );
  }
});

it.each([
  {
    role: "lifecycle",
    file: "lifecycle-generation.js",
    original: "identity: () => runtime.identity()",
    replacement: "identity: () => ({terminalOutputProtocol:1})",
  },
  {
    role: "web",
    file: "web-generation.js",
    original: "identity: () => app\n            .releaseIdentity",
    replacement: "identity: () => ({terminalOutputProtocol:1})",
  },
  {
    role: "web",
    file: "lifecycle/WebGeneration.js",
    original:
      'Object.defineProperty(app, "releaseIdentity", { value: identity })',
    replacement:
      'Object.defineProperty(app, "releaseIdentity", { value: {terminalOutputProtocol:1} })',
  },
  {
    role: "lifecycle",
    file: "lifecycle/LifecycleRuntime.js",
    original: 'this.processIdentity = runtimeIdentity("lifecycle", options);',
    replacement:
      'this.processIdentity = runtimeIdentity("lifecycle", options); this.processIdentity = {terminalOutputProtocol:1};',
  },
])(
  "rejects disconnected advertised $role identity in $file",
  async ({ role, file, original, replacement }) => {
    const fixtureState = await fixture();
    await emitActualRoleSources(fixtureState);
    const relative = `apps/server/dist/${file}`;
    const source = await fs.readFile(
      path.join(fixtureState.directory, relative),
      "utf8",
    );
    expect(source).toContain(original);
    await fixtureState.write(relative, source.replace(original, replacement));
    await expect(
      fixtureState
        .producer()
        .generate({ role, entrypoint: fixtureState.entrypoint(role) }),
    ).rejects.toThrow(/identity|result|binding|producer/);
  },
);

it.each(["constructor", "reader", "comparison"])(
  "rejects an uncalled %s closure instead of certifying its declaration",
  async (fault) => {
    const fixtureState = await fixture();
    if (fault === "constructor")
      await fixtureState.write(
        "apps/server/dist/web-generation.js",
        'import {buildWebGeneration} from "./lifecycle/WebGeneration.js"; export async function startReleaseRole(allocation){const unused=()=>buildWebGeneration(allocation);return {identity:()=>({terminalOutputProtocol:1})};}',
      );
    else {
      const comparison =
        'if(value.terminalOutputProtocol!==terminalOutputProtocol)throw new Error("incompatible");';
      const reader =
        fault === "comparison"
          ? `const unused=()=>{${comparison}};return value;`
          : `${comparison}return value;`;
      const call =
        fault === "reader"
          ? "const unused=()=>readLifecycleIdentity(options);"
          : "readLifecycleIdentity(options);";
      await fixtureState.write(
        "apps/server/dist/lifecycle/WebGeneration.js",
        `import {terminalOutputProtocol} from "@cloudx/shared";import {runtimeIdentity} from "./RuntimeIdentity.js";function readLifecycleIdentity(value){${reader}}export function buildWebGeneration(options){const identity=runtimeIdentity("web",options);${call}return identity;}`,
      );
    }
    await expect(
      fixtureState
        .producer()
        .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
    ).rejects.toThrow(/identity|result|binding|producer|guard|call/);
  },
);

it.each(["spread", "app rebinding"])(
  "refuses advertised identity replacement through %s in actual emitted source",
  async (fault) => {
    const fixtureState = await fixture();
    await emitActualRoleSources(fixtureState);
    const relative =
      fault === "spread"
        ? "apps/server/dist/lifecycle-generation.js"
        : "apps/server/dist/lifecycle/WebGeneration.js";
    const source = await fs.readFile(
      path.join(fixtureState.directory, relative),
      "utf8",
    );
    const modified =
      fault === "spread"
        ? source.replace(
            "identity: () => runtime.identity(),",
            "identity: () => runtime.identity(), ...{identity:()=>({terminalOutputProtocol:1})},",
          )
        : source
            .replace("const app = Fastify(", "let app = Fastify(")
            .replace(
              "return app;",
              "app={...app,releaseIdentity:{terminalOutputProtocol:1}}; return app;",
            );
    expect(modified).not.toBe(source);
    await fixtureState.write(relative, modified);
    const role = fault === "spread" ? "lifecycle" : "web";
    await expect(
      fixtureState
        .producer()
        .generate({ role, entrypoint: fixtureState.entrypoint(role) }),
    ).rejects.toThrow(/identity|binding|result|producer/);
  },
);

it("rejects an actual emitted lifecycle comparison moved into an unused callback", async () => {
  const fixtureState = await fixture();
  await emitActualRoleSources(fixtureState);
  const relative = "apps/server/dist/lifecycle/WebGeneration.js";
  const source = await fs.readFile(
    path.join(fixtureState.directory, relative),
    "utf8",
  );
  const comparison = "value.terminalOutputProtocol !== terminalOutputProtocol";
  expect(source).toContain(comparison);
  await fixtureState.write(
    relative,
    source
      .replace(comparison, "false")
      .replace(
        "assertRuntimeBinding(value);",
        `const unused=()=>{if(${comparison})throw new Error("incompatible");};assertRuntimeBinding(value);`,
      ),
  );
  await expect(
    fixtureState
      .producer()
      .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
  ).rejects.toThrow(/guard/);
});

it("rejects implementation changes after capture but before metadata completion", async () => {
  const fixtureState = await fixture();
  const target = path.join(
    fixtureState.directory,
    "node_modules/@cloudx/shared/dist/terminalOutput.js",
  );
  const open = fs.open.bind(fs);
  let reads = 0;
  vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
    if (file === target && ++reads === 2)
      await fs.writeFile(target, "export const terminalOutputProtocol=3;");
    return open(file, ...args);
  });
  await expect(
    fixtureState
      .producer()
      .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
  ).rejects.toThrow(/changed/);
  expect(reads).toBe(2);
});

it("rejects real files outside the component instead of reading a checkout fallback", async () => {
  const fixtureState = await fixture();
  const outside = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-producer-outside-"),
  );
  roots.push(outside);
  await fs.writeFile(
    path.join(outside, "version.mjs"),
    "export const terminalOutputProtocol=2;",
  );
  const specifier = path
    .relative(
      path.join(fixtureState.directory, "node_modules/@cloudx/shared/dist"),
      path.join(outside, "version.mjs"),
    )
    .split(path.sep)
    .join("/");
  await fixtureState.write(
    "node_modules/@cloudx/shared/dist/index.js",
    `export {terminalOutputProtocol} from ${JSON.stringify(specifier)};`,
  );
  await expect(
    fixtureState
      .producer()
      .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
  ).rejects.toThrow(/escapes/);
});

it.each(["spread", "duplicate", "shadowed Object"])(
  "rejects an ambiguous %s identity object",
  async (fault) => {
    const fixtureState = await fixture();
    const body =
      fault === "spread"
        ? "{terminalOutputProtocol,...binding}"
        : fault === "duplicate"
          ? "{terminalOutputProtocol,terminalOutputProtocol:1}"
          : "{terminalOutputProtocol}";
    await fixtureState.write(
      "apps/server/dist/lifecycle/RuntimeIdentity.js",
      `import {terminalOutputProtocol} from "@cloudx/shared"; export function runtimeIdentity(component,binding${fault === "shadowed Object" ? ",Object" : ""}) {return Object.freeze(${body});}`,
    );
    await expect(
      fixtureState
        .producer()
        .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
    ).rejects.toThrow(/identity|producer/);
  },
);

it.each(["false && ", "!"])(
  "rejects a protocol comparison hidden behind %s",
  async (prefix) => {
    const fixtureState = await fixture();
    await fixtureState.write(
      "apps/server/dist/lifecycle/WebGeneration.js",
      `import {terminalOutputProtocol} from "@cloudx/shared"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value) { if (${prefix}(value.terminalOutputProtocol !== terminalOutputProtocol)) throw new Error("incompatible"); return value; } export function buildWebGeneration(options) { const identity=runtimeIdentity("web",options); readLifecycleIdentity(options); return identity; }`,
    );
    await expect(
      fixtureState
        .producer()
        .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
    ).rejects.toThrow(/guard/);
  },
);

it.each([
  { role: "broker", entrypoint: "main.js" },
  { role: "web", entrypoint: "../outside.js" },
  { role: "web", entrypoint: "main.js", terminalOutputProtocol: 2 },
])("rejects invalid or caller-supplied metadata inputs", async (input) => {
  const fixtureState = await fixture();
  await expect(fixtureState.producer().generate(input)).rejects.toThrow(
    /explicit|relative|role/,
  );
});

it("bounds source reads before parsing", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/web-generation.js",
    " ".repeat(4 * 1024 * 1024 + 1),
  );
  await expect(
    fixtureState
      .producer()
      .generate({ role: "web", entrypoint: fixtureState.entrypoint("web") }),
  ).rejects.toThrow(/bounded/);
});

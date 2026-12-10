import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { RuntimeClosure } from "./runtime-closure.mjs";

const roots = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-runtime-closure-"),
  );
  roots.push(root);
  const directories = [
    "scripts/release",
    "apps/server/dist",
    "apps/server/helpers",
    "node_modules",
  ];
  for (const directory of directories)
    await fs.mkdir(path.join(root, directory), { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}');
  const write = async (file, source) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), source);
    return path.join(root, file);
  };
  const inspect = async (file, options = {}) =>
    new RuntimeClosure({
      repositoryRoot: root,
      coreDirectory: path.join(root, "scripts/release"),
      moduleDirectories: [
        {
          directory: path.join(root, "apps/server/dist"),
          output: "apps/server/dist",
        },
        {
          directory: path.join(root, "apps/server/helpers"),
          output: "apps/server/helpers",
        },
      ],
      dependencyDirectory: path.join(root, "node_modules"),
      ...options,
    }).inspect({
      entrypoints: [path.join(root, file)],
      includeCore: options.includeCore ?? false,
    });
  return { root, write, inspect };
}

it("follows production imports without executing them or copying adjacent state", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/main.js",
    'import "./child.js"; throw new Error("must not execute");',
  );
  await fixtureState.write(
    "apps/server/dist/child.js",
    "export const value = 7;",
  );
  await fixtureState.write(
    "apps/server/dist/unused.test.js",
    'throw new Error("test");',
  );
  await fixtureState.write(".cloudx/private.json", "secret");
  const result = await fixtureState.inspect("apps/server/dist/main.js");
  expect(result.files.map(({ output }) => output)).toEqual([
    "apps/server/dist/child.js",
    "apps/server/dist/main.js",
  ]);
  expect(result.edges).toEqual([
    expect.objectContaining({ specifier: "./child.js", shared: false }),
  ]);
  expect(result.packages).toEqual([]);
  expect(Object.isFrozen(result.files[0])).toBe(true);
});

it("records only an explicitly declared selected managed native input without loading it", async () => {
  const value = await fixture();
  const file = await value.write("scripts/release/managed-host-bridge.mjs",
    'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); export const load = file => require(file);');
  await expect(value.inspect("scripts/release/managed-host-bridge.mjs", { includeCore: true })).rejects.toThrow(/computed runtime import/);
  const boundary = { file, expression: "file", entrypoint: "managed-host-bridge", contract: "cloudx-managed-host-bridge-v2" };
  const result = await value.inspect("scripts/release/managed-host-bridge.mjs", { includeCore: true, nativeImports: [boundary] });
  expect(result.nativeImports).toEqual([boundary]);
  expect(result.dynamicImports).toEqual([]);
  expect(result.files.map(entry => entry.file)).toEqual([file]);
  for (const change of [{ expression: "other" }, { entrypoint: "caller-addon" }, { contract: "cloudx-managed-host-bridge-v1" }, { file: file.replace("managed-host-bridge", "foreign") }])
    await expect(value.inspect("scripts/release/managed-host-bridge.mjs", { includeCore: true, nativeImports: [{ ...boundary, ...change }] })).rejects.toThrow();
  await value.write("scripts/release/managed-host-bridge.mjs", "export const load = file => import(file);");
  await expect(value.inspect("scripts/release/managed-host-bridge.mjs", { includeCore: true, nativeImports: [boundary] })).rejects.toThrow(/computed runtime import/);
});

it("selects the pinned Node module-sync package branch instead of its default implementation", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/main.js",
    'import {value} from "dependency"; export {value};',
  );
  await fixtureState.write(
    "node_modules/dependency/package.json",
    JSON.stringify({
      name: "dependency",
      type: "module",
      version: "1.0.0",
      exports: { "module-sync": "./synchronous.js", default: "./default.js" },
    }),
  );
  await fixtureState.write(
    "node_modules/dependency/synchronous.js",
    "export const value=7;",
  );
  await fixtureState.write(
    "node_modules/dependency/default.js",
    "export const value=2;",
  );
  const result = await fixtureState.inspect("apps/server/dist/main.js");
  expect(result.edges).toContainEqual(
    expect.objectContaining({
      specifier: "dependency",
      target: path.join(
        fixtureState.root,
        "node_modules/dependency/synchronous.js",
      ),
    }),
  );
});

it("stops at the unique shared core boundary instead of duplicating its modules", async () => {
  const fixtureState = await fixture();
  const target = await fixtureState.write(
    "scripts/release/protocol.mjs",
    "export class Protocol {}",
  );
  await fixtureState.write(
    "apps/server/dist/main.js",
    'import {Protocol} from "../../../scripts/release/protocol.mjs"; export {Protocol};',
  );
  const result = await fixtureState.inspect("apps/server/dist/main.js");
  expect(result.files).toHaveLength(1);
  expect(result.edges).toEqual([
    expect.objectContaining({ target, shared: true }),
  ]);
  const core = await fixtureState.inspect("scripts/release/protocol.mjs", {
    includeCore: true,
  });
  expect(core.files[0].output).toBe("scripts/release/protocol.mjs");
});

it("resolves actual node import conditions, not module fields or tsconfig aliases", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { dependency: [".cloudx/secret.js"] },
      },
    }),
  );
  await fixtureState.write("apps/server/dist/main.js", 'import "dependency";');
  const packageDirectory = path.join(
    fixtureState.root,
    "node_modules/dependency",
  );
  await fixtureState.write(
    "node_modules/dependency/package.json",
    JSON.stringify({
      name: "dependency",
      version: "1.0.0",
      module: "wrong.js",
      exports: {
        module: "./wrong.js",
        node: { import: "./actual.mjs", require: "./actual.cjs" },
        default: "./wrong.js",
      },
    }),
  );
  await fixtureState.write(
    "node_modules/dependency/actual.mjs",
    "export default true;",
  );
  await fixtureState.write(
    "node_modules/dependency/actual.cjs",
    "module.exports=true;",
  );
  await fixtureState.write(
    "node_modules/dependency/wrong.js",
    'throw new Error("wrong");',
  );
  const result = await fixtureState.inspect("apps/server/dist/main.js");
  expect(result.packages).toEqual([
    { directory: packageDirectory, output: "node_modules/dependency" },
  ]);
  expect(result.edges[0].target).toBe(
    path.join(packageDirectory, "actual.mjs"),
  );
});

it.each(["../private.js", "../../../.cloudx/secret.js"])(
  "refuses an import outside declared code roots: %s",
  async (specifier) => {
    const fixtureState = await fixture();
    await fixtureState.write(
      "apps/server/dist/main.js",
      `import ${JSON.stringify(specifier)};`,
    );
    await fixtureState.write(
      path.posix.normalize(`apps/server/dist/${specifier}`),
      "export default true;",
    );
    await expect(
      fixtureState.inspect("apps/server/dist/main.js"),
    ).rejects.toThrow(/declared|state/);
  },
);

it.each(["symlink", "hardlink"])(
  "refuses a %s source even within a declared root",
  async (kind) => {
    const fixtureState = await fixture();
    const original = await fixtureState.write(
      "apps/server/dist/child.js",
      "export default true;",
    );
    const destination = path.join(
      fixtureState.root,
      "apps/server/dist/main.js",
    );
    if (kind === "symlink") await fs.symlink(original, destination);
    else await fs.link(original, destination);
    await expect(
      fixtureState.inspect("apps/server/dist/main.js"),
    ).rejects.toThrow(/link|canonical/);
  },
);

it.each([
  "await import(target);",
  "await import(`./${target}.mjs`);",
  "new URL(target, import.meta.url);",
])("refuses undeclared computed loading: %s", async (source) => {
  const fixtureState = await fixture();
  await fixtureState.write("apps/server/dist/main.js", source);
  await expect(
    fixtureState.inspect("apps/server/dist/main.js"),
  ).rejects.toThrow(/computed|unresolved/);
});

it("requires an exact explicit computed-import boundary rather than accepting arbitrary dynamic paths", async () => {
  const fixtureState = await fixture();
  const file = await fixtureState.write(
    "scripts/release/role-bootstrap.mjs",
    "await import(pathToFileURL(allocation.entry).href);",
  );
  const result = await fixtureState.inspect(
    "scripts/release/role-bootstrap.mjs",
    {
      includeCore: true,
      dynamicImports: [
        { file, expression: "pathToFileURL(allocation.entry).href" },
      ],
    },
  );
  expect(result.dynamicImports).toEqual([
    { file, expression: "pathToFileURL(allocation.entry).href" },
  ]);
});

it("inventories Python resources and follows URL-loaded module imports", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/main.js",
    'import "node:fs"; const source = new URL("../helpers/supervisor.py", import.meta.url); await import(new URL("../helpers/policy.mjs", import.meta.url).href);',
  );
  await fixtureState.write(
    "apps/server/helpers/supervisor.py",
    "print('inert fixture')\n",
  );
  await fixtureState.write(
    "apps/server/helpers/policy.mjs",
    'export {value} from "./child.mjs";',
  );
  await fixtureState.write(
    "apps/server/helpers/child.mjs",
    "export const value = 1;",
  );
  const result = await fixtureState.inspect("apps/server/dist/main.js");
  expect(result.files.map(({ output }) => output)).toEqual([
    "apps/server/dist/main.js",
    "apps/server/helpers/child.mjs",
    "apps/server/helpers/policy.mjs",
    "apps/server/helpers/supervisor.py",
  ]);
  expect(
    result.files.find(({ output }) => output.endsWith("supervisor.py")).kind,
  ).toBe("resource");
});

it.each([
  'import "node:missing";',
  'import "./child.js?duplicate";',
  'import "./unused.test.js";',
])("refuses unsupported aliases or test inputs: %s", async (source) => {
  const fixtureState = await fixture();
  await fixtureState.write("apps/server/dist/main.js", source);
  await fixtureState.write("apps/server/dist/child.js", "export default true;");
  await fixtureState.write(
    "apps/server/dist/unused.test.js",
    "export default true;",
  );
  await expect(
    fixtureState.inspect("apps/server/dist/main.js"),
  ).rejects.toThrow();
});

it("enforces bounded source reads", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/main.js",
    " ".repeat(4 * 1024 * 1024 + 1),
  );
  await expect(
    fixtureState.inspect("apps/server/dist/main.js"),
  ).rejects.toThrow(/bound|limit|large/);
});

it("follows modules launched as URL resources, not only direct import expressions", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/main.js",
    'export const script = new URL("../helpers/worker.mjs", import.meta.url);',
  );
  await fixtureState.write(
    "apps/server/helpers/worker.mjs",
    'import "./worker-dependency.mjs";',
  );
  await fixtureState.write(
    "apps/server/helpers/worker-dependency.mjs",
    "export default true;",
  );
  const result = await fixtureState.inspect("apps/server/dist/main.js");
  expect(result.files.map(({ output }) => output)).toEqual([
    "apps/server/dist/main.js",
    "apps/server/helpers/worker-dependency.mjs",
    "apps/server/helpers/worker.mjs",
  ]);
});

it.each(["./child", "./directory"])(
  "rejects ESM extension or index guessing: %s",
  async (specifier) => {
    const fixtureState = await fixture();
    await fixtureState.write(
      "apps/server/dist/main.js",
      `import ${JSON.stringify(specifier)};`,
    );
    await fixtureState.write(
      "apps/server/dist/child.js",
      "export default true;",
    );
    await fixtureState.write(
      "apps/server/dist/directory/index.js",
      "export default true;",
    );
    await expect(
      fixtureState.inspect("apps/server/dist/main.js"),
    ).rejects.toThrow(/exact file/);
  },
);

it("resolves genuine CommonJS package imports through the require condition", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/main.cjs",
    'module.exports = require("dependency");',
  );
  await fixtureState.write(
    "node_modules/dependency/package.json",
    JSON.stringify({
      name: "dependency",
      version: "1.0.0",
      exports: { import: "./module.mjs", require: "./module.cjs" },
    }),
  );
  await fixtureState.write(
    "node_modules/dependency/module.mjs",
    "export default true;",
  );
  await fixtureState.write(
    "node_modules/dependency/module.cjs",
    "module.exports = true;",
  );
  const result = await fixtureState.inspect("apps/server/dist/main.cjs");
  expect(result.edges[0]).toMatchObject({
    kind: "require-call",
    target: path.join(fixtureState.root, "node_modules/dependency/module.cjs"),
  });
});

it("does not treat a lexically shadowed require call as a real runtime dependency", async () => {
  const fixtureState = await fixture();
  await fixtureState.write(
    "apps/server/dist/main.js",
    'export function local(require) { return require("not-a-package"); }',
  );
  const result = await fixtureState.inspect("apps/server/dist/main.js");
  expect(result.edges).toEqual([]);
  expect(result.packages).toEqual([]);
});

it("preserves a UTF-8 BOM and exact original source bytes", async () => {
  const fixtureState = await fixture();
  const source = '\ufeffexport const value = "unchanged";\r\n';
  await fixtureState.write("apps/server/dist/main.js", source);
  const result = await fixtureState.inspect("apps/server/dist/main.js");
  expect(result.files[0].source).toBe(source);
  expect(Buffer.byteLength(result.files[0].source)).toBe(result.files[0].size);
});

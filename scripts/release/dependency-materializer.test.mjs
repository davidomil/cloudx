import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { DependencyMaterializer } from "./dependency-materializer.mjs";

const roots = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function fixture(options = {}) {
  const temporary = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "cx-dependencies-")),
  );
  roots.push(temporary);
  const root = path.join(temporary, "repository");
  await fs.mkdir(root);
  const dependencyDirectory = path.join(root, "node_modules");
  const directory = path.join(root, "staging");
  const lockFile = path.join(root, "package-lock.json");
  const lock = { lockfileVersion: 3, packages: { "": { name: "fixture" } } };
  await fs.mkdir(dependencyDirectory);
  await fs.mkdir(directory, { mode: 0o700 });
  const saveLock = () => fs.writeFile(lockFile, JSON.stringify(lock));
  const add = async (output, manifest = {}, files = {}) => {
    const location = path.join(root, output);
    const segments = output.split("/node_modules/").at(-1).split("/");
    const name =
      segments[0] === "node_modules"
        ? segments.slice(1).join("/")
        : segments.join("/");
    const installed = { name, version: "1.0.0", ...manifest };
    await fs.mkdir(location, { recursive: true });
    await fs.writeFile(
      path.join(location, "package.json"),
      JSON.stringify(installed),
    );
    for (const [relative, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(location, relative)), {
        recursive: true,
      });
      await fs.writeFile(path.join(location, relative), content);
    }
    lock.packages[output] = {
      version: installed.version,
      ...(installed.dependencies
        ? { dependencies: installed.dependencies }
        : {}),
      ...(installed.optionalDependencies
        ? { optionalDependencies: installed.optionalDependencies }
        : {}),
      ...(installed.peerDependencies
        ? { peerDependencies: installed.peerDependencies }
        : {}),
      ...(installed.peerDependenciesMeta
        ? { peerDependenciesMeta: installed.peerDependenciesMeta }
        : {}),
    };
    await saveLock();
    return { directory: location, output };
  };
  const materialize = (packages, overrides = {}) =>
    new DependencyMaterializer({
      dependencyDirectory,
      lockFile,
      ...options,
    }).materialize({
      packages,
      directory,
      ...overrides,
    });
  await saveLock();
  return {
    root,
    dependencyDirectory,
    directory,
    lockFile,
    lock,
    add,
    saveLock,
    materialize,
  };
}

it("copies production transitive dependencies, not development or unrelated nested packages", async () => {
  const setup = await fixture();
  const parent = await setup.add(
    "node_modules/parent",
    {
      dependencies: { child: "^1.0.0" },
      devDependencies: { tooling: "^1.0.0" },
    },
    { "index.js": "require('child')", "test/example.js": "published test" },
  );
  await setup.add("node_modules/child", {
    dependencies: { grandchild: "1.0.0" },
  });
  await setup.add("node_modules/grandchild");
  await setup.add("node_modules/tooling");
  await setup.add("node_modules/parent/node_modules/unused");
  const result = await setup.materialize([parent, parent]);
  expect(result.packages.map((entry) => entry.output)).toEqual([
    "node_modules/child",
    "node_modules/grandchild",
    "node_modules/parent",
  ]);
  expect(result.files.map((entry) => entry.path)).toContain(
    "node_modules/parent/test/example.js",
  );
  expect(result.files.some((entry) => /tooling|unused/.test(entry.path))).toBe(
    false,
  );
  expect(result.totalFiles).toBe(result.files.length);
  expect(result.totalBytes).toBe(
    result.files.reduce((total, entry) => total + entry.size, 0),
  );
  expect(result.packages.reduce((total, entry) => total + entry.bytes, 0)).toBe(
    result.totalBytes,
  );
  expect(result.packages.reduce((total, entry) => total + entry.files, 0)).toBe(
    result.totalFiles,
  );
  for (const entry of result.files) {
    const content = await fs.readFile(path.join(setup.directory, entry.path));
    expect(entry.digest).toBe(
      `sha256:${createHash("sha256").update(content).digest("hex")}`,
    );
    expect(content.length).toBe(entry.size);
  }
});

it("preserves nested conflicting versions, scoped lookup, hoisting, and cycles", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent", {
    dependencies: { shared: "2.0.0", "@scope/child": "1.0.0" },
  });
  await setup.add("node_modules/shared", { version: "1.0.0" });
  await setup.add("node_modules/parent/node_modules/shared", {
    version: "2.0.0",
  });
  await setup.add("node_modules/parent/node_modules/@scope/child", {
    dependencies: { shared: "2.0.0", hoisted: "1.0.0", parent: "1.0.0" },
  });
  await setup.add("node_modules/hoisted", {
    dependencies: { shared: "1.0.0" },
  });
  const result = await setup.materialize([parent]);
  expect(
    result.packages.map(({ output, version }) => [output, version]),
  ).toEqual([
    ["node_modules/hoisted", "1.0.0"],
    ["node_modules/parent", "1.0.0"],
    ["node_modules/parent/node_modules/@scope/child", "1.0.0"],
    ["node_modules/parent/node_modules/shared", "2.0.0"],
    ["node_modules/shared", "1.0.0"],
  ]);
});

it.each([
  ["child", "dependencies", "1.0.0"],
  ["child", "dependencies", "2.0.0"],
  ["@scope/child", "dependencies", "2.0.0"],
  ["child", "peerDependencies", "2.0.0"],
])(
  "rejects missing locked nested %s in %s instead of hoisted %s",
  async (name, field, hoistedVersion) => {
    const setup = await fixture();
    const parent = await setup.add("node_modules/parent", {
      [field]: { [name]: "1.0.0" },
    });
    const nested = await setup.add(`${parent.output}/node_modules/${name}`);
    await setup.add(`node_modules/${name}`, { version: hoistedVersion });
    await fs.rm(nested.directory, { recursive: true });

    await expect(setup.materialize([parent])).rejects.toThrow(
      `Missing required dependency ${name} at locked location: ${nested.output}`,
    );
    expect(await fs.readdir(setup.directory)).toEqual([]);
  },
);

it("rejects an unlocked nearer installation even when its version matches the locked hoisted package", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent", {
    dependencies: { child: "1.0.0" },
  });
  const hoisted = await setup.add("node_modules/child");
  const nested = await setup.add(`${parent.output}/node_modules/child`);
  delete setup.lock.packages[nested.output];
  await setup.saveLock();

  await expect(setup.materialize([parent])).rejects.toThrow(
    `Installed dependency location differs from lock for child: expected ${hoisted.output}, found ${nested.output}`,
  );
  expect(await fs.readdir(setup.directory)).toEqual([]);
});

it.each(["dependency", "peer"])(
  "rejects a hoisted substitute for a missing locked optional %s",
  async (kind) => {
    const setup = await fixture();
    const parent = await setup.add("node_modules/parent", {
      ...(kind === "dependency"
        ? { optionalDependencies: { child: "1.0.0" } }
        : {
            peerDependencies: { child: "1.0.0" },
            peerDependenciesMeta: { child: { optional: true } },
          }),
    });
    const nested = await setup.add(`${parent.output}/node_modules/child`);
    const hoisted = await setup.add("node_modules/child", { version: "2.0.0" });
    await fs.rm(nested.directory, { recursive: true });

    await expect(setup.materialize([parent])).rejects.toThrow(
      `Installed dependency location differs from lock for child: expected ${nested.output}, found ${hoisted.output}`,
    );
    expect(await fs.readdir(setup.directory)).toEqual([]);
  },
);

it.each(["dependency", "peer", "platform dependency"])(
  "records an absent locked optional %s without requiring its directory",
  async (kind) => {
    const setup = await fixture();
    const parent = await setup.add("node_modules/parent", {
      ...(kind === "peer"
        ? {
            peerDependencies: { child: "1.0.0" },
            peerDependenciesMeta: { child: { optional: true } },
          }
        : { optionalDependencies: { child: "1.0.0" } }),
    });
    const nested = await setup.add(`${parent.output}/node_modules/child`);
    if (kind === "platform dependency") {
      Object.assign(setup.lock.packages[nested.output], {
        optional: true,
        os: [`!${process.platform}`],
        cpu: [`!${process.arch}`],
      });
      await setup.saveLock();
    }
    await fs.rm(nested.directory, { recursive: true });

    const result = await setup.materialize([parent]);
    expect(result.packages.map((entry) => entry.output)).toEqual([
      parent.output,
    ]);
    expect(result.absentOptional).toEqual([
      {
        parent: parent.output,
        name: "child",
        specifier: "1.0.0",
        status: "absent",
        kind: kind === "peer" ? "peer" : "dependency",
      },
    ]);
  },
);

it("includes installed optional dependencies and records absent optionals without validation claims", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent", {
    dependencies: { absent: "1.0.0" },
    optionalDependencies: {
      absent: "2.0.0",
      installed: "1.0.0",
      missing: "1.0.0",
    },
  });
  await setup.add("node_modules/installed", {
    dependencies: { child: "1.0.0" },
  });
  await setup.add("node_modules/child");
  const result = await setup.materialize([parent]);
  expect(result.packages.map((entry) => entry.name)).toEqual([
    "child",
    "installed",
    "parent",
  ]);
  expect(result.absentOptional).toEqual([
    {
      parent: parent.output,
      name: "absent",
      specifier: "2.0.0",
      status: "absent",
      kind: "dependency",
    },
    {
      parent: parent.output,
      name: "missing",
      specifier: "1.0.0",
      status: "absent",
      kind: "dependency",
    },
  ]);
});

it("includes installed required and optional peers and their production dependencies", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent", {
    peerDependencies: { "@scope/host": "1.0.0", acceleration: "1.0.0" },
    peerDependenciesMeta: { acceleration: { optional: true } },
  });
  await setup.add("node_modules/@scope/host", {
    dependencies: { child: "1.0.0" },
  });
  await setup.add("node_modules/child");
  await setup.add(
    "node_modules/parent/node_modules/acceleration",
    {},
    { "prebuilds/linux-x64/addon.node": Buffer.from([0, 255]) },
  );
  const result = await setup.materialize([parent]);
  expect(result.packages.map((entry) => entry.output)).toEqual([
    "node_modules/@scope/host",
    "node_modules/child",
    "node_modules/parent",
    "node_modules/parent/node_modules/acceleration",
  ]);
  expect(result.absentOptional).toEqual([]);
  expect(
    await fs.readFile(
      path.join(
        setup.directory,
        "node_modules/parent/node_modules/acceleration/prebuilds/linux-x64/addon.node",
      ),
    ),
  ).toEqual(Buffer.from([0, 255]));
});

it("explicitly inventories absent peers only when peer metadata marks them optional", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent", {
    peerDependencies: { absent: "^1.0.0" },
    peerDependenciesMeta: { absent: { optional: true } },
  });
  expect((await setup.materialize([parent])).absentOptional).toEqual([
    {
      parent: parent.output,
      name: "absent",
      specifier: "^1.0.0",
      status: "absent",
      kind: "peer",
    },
  ]);
});

it.each([
  "required",
  "explicit-required",
  "optional-dependency-overlap",
  "broken-optional",
  "lock-mismatch",
])(
  "refuses a %s peer instead of claiming complete runtime closure",
  async (kind) => {
    const setup = await fixture();
    const parent = await setup.add("node_modules/parent", {
      peerDependencies: { peer: "1.0.0" },
      ...(kind === "explicit-required"
        ? { peerDependenciesMeta: { peer: { optional: false } } }
        : {}),
      ...(kind === "broken-optional"
        ? { peerDependenciesMeta: { peer: { optional: true } } }
        : {}),
      ...(kind === "optional-dependency-overlap"
        ? { optionalDependencies: { peer: "1.0.0" } }
        : {}),
    });
    if (kind === "broken-optional")
      await fs.mkdir(path.join(setup.dependencyDirectory, "peer"));
    if (kind === "lock-mismatch") {
      await setup.add("node_modules/peer", { version: "2.0.0" });
      setup.lock.packages["node_modules/peer"].version = "1.0.0";
      await setup.saveLock();
    }
    await expect(setup.materialize([parent])).rejects.toThrow(
      /missing|required|manifest|package.json|version|ENOENT/i,
    );
    expect(await fs.readdir(setup.directory)).toEqual([]);
  },
);

it("rejects missing required dependencies without searching outside the repository node_modules", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent", {
    dependencies: { outside: "1.0.0" },
  });
  const outside = path.join(
    path.dirname(setup.root),
    "node_modules",
    "outside",
  );
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(
    path.join(outside, "package.json"),
    JSON.stringify({ name: "outside", version: "1.0.0" }),
  );
  await expect(setup.materialize([parent])).rejects.toThrow(
    /missing|required/i,
  );
  expect(await fs.readdir(setup.directory)).toEqual([]);
});

it.each([
  "version",
  "missing-lock",
  "linked-lock",
  "name",
  "dependency-map",
  "schema",
])("rejects %s lock or manifest disagreement before copying", async (kind) => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent");
  const locked = setup.lock.packages[parent.output];
  if (kind === "version") locked.version = "9.0.0";
  if (kind === "missing-lock") delete setup.lock.packages[parent.output];
  if (kind === "linked-lock") locked.link = true;
  if (kind === "name") locked.name = "different";
  if (kind === "dependency-map") locked.dependencies = { absent: "1.0.0" };
  if (kind === "schema") setup.lock.lockfileVersion = 1;
  await setup.saveLock();
  await expect(setup.materialize([parent])).rejects.toThrow(
    /lock|manifest|version|name|schema/i,
  );
  expect(await fs.readdir(setup.directory)).toEqual([]);
});

it("accepts locked npm aliases with their installed manifest names", async () => {
  const setup = await fixture();
  const alias = await setup.add("node_modules/alias", { name: "actual" });
  setup.lock.packages[alias.output].name = "actual";
  await setup.saveLock();
  expect((await setup.materialize([alias])).packages[0].name).toBe("actual");
});

it.each([
  "symlink",
  "hardlink",
  "directory-link",
  "special",
  "privileged",
  "node-modules-link",
  "manifest-hardlink",
])("rejects %s package-owned input", async (kind) => {
  const setup = await fixture();
  const parent = await setup.add(
    "node_modules/parent",
    {},
    { "payload.bin": "native" },
  );
  const payload = path.join(parent.directory, "payload.bin");
  if (kind === "symlink")
    await fs.symlink("payload.bin", path.join(parent.directory, "linked"));
  if (kind === "hardlink")
    await fs.link(payload, path.join(parent.directory, "linked"));
  if (kind === "directory-link")
    await fs.symlink(setup.root, path.join(parent.directory, "resources"));
  if (kind === "privileged") await fs.chmod(payload, 0o4755);
  if (kind === "node-modules-link")
    await fs.symlink(setup.root, path.join(parent.directory, "node_modules"));
  if (kind === "manifest-hardlink")
    await fs.link(
      path.join(parent.directory, "package.json"),
      path.join(setup.root, "manifest-link"),
    );
  if (kind === "special") {
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
      const info = await lstat(file, options);
      if (file === payload) info.isFile = () => false;
      return info;
    });
  }
  await expect(setup.materialize([parent])).rejects.toThrow(
    /link|regular|privileged|mode/i,
  );
  expect(await fs.readdir(setup.directory)).toEqual([]);
});

it.each([
  ".cloudx",
  ".git",
  ".cache",
  ".npm",
  ".ssh",
  ".config",
  ".local",
  "user-state",
  ".env",
  ".npmrc",
])(
  "rejects package-owned state or secret path %s rather than silently pruning it",
  async (reserved) => {
    const setup = await fixture();
    const parent = await setup.add(
      "node_modules/parent",
      {},
      { [`resources/${reserved}`]: "private" },
    );
    await expect(setup.materialize([parent])).rejects.toThrow(
      /state|secret|cache|reserved/i,
    );
    expect(await fs.readdir(setup.directory)).toEqual([]);
  },
);

it.each([
  "outside",
  "noncanonical",
  "state-root",
  "package-link",
  "ancestor-link",
  "lock-link",
])("rejects %s source roots or lock input", async (kind) => {
  const setup = await fixture();
  let parent = await setup.add("node_modules/parent");
  if (kind === "outside") parent.directory = setup.root;
  if (kind === "noncanonical") parent.directory += "/../parent";
  if (kind === "state-root") {
    parent = await setup.add("node_modules/.cloudx/parent");
  }
  if (kind === "package-link") {
    await fs.rename(parent.directory, path.join(setup.root, "original"));
    await fs.symlink(path.join(setup.root, "original"), parent.directory);
  }
  if (kind === "ancestor-link") {
    parent = await setup.add("node_modules/@scope/parent");
    const scope = path.dirname(parent.directory);
    await fs.rename(scope, path.join(setup.root, "scope"));
    await fs.symlink(path.join(setup.root, "scope"), scope);
  }
  if (kind === "lock-link") {
    await fs.rename(setup.lockFile, path.join(setup.root, "lock"));
    await fs.symlink(path.join(setup.root, "lock"), setup.lockFile);
  }
  await expect(setup.materialize([parent])).rejects.toThrow(
    /canonical|root|inside|layout|link|state|regular/i,
  );
});

it.each([
  "public",
  "alias",
  "inside-source",
  "different-layout",
  "destination-conflict",
])("rejects %s staging or package destination", async (kind) => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent");
  const packages = [parent];
  let directory = setup.directory;
  if (kind === "public") await fs.chmod(directory, 0o755);
  if (kind === "alias") {
    directory = path.join(setup.root, "alias");
    await fs.symlink(setup.directory, directory);
  }
  if (kind === "inside-source") {
    directory = path.join(parent.directory, "stage");
    await fs.mkdir(directory, { mode: 0o700 });
  }
  if (kind === "different-layout") parent.output = "node_modules/renamed";
  if (kind === "destination-conflict") {
    const other = await setup.add("node_modules/other", { version: "2.0.0" });
    packages.push({ ...other, output: parent.output });
  }
  await expect(setup.materialize(packages, { directory })).rejects.toThrow(
    /empty|private|canonical|overlap|inside|layout|destination|conflict/i,
  );
});

it("adds dependencies beside staged role code and workspace packages without changing existing files", async () => {
  const setup = await fixture();
  const parent = await setup.add(
    "node_modules/parent",
    {},
    { "index.js": "dependency" },
  );
  const workspace = path.join(setup.directory, "node_modules/@cloudx/shared");
  await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
  const staged = [
    path.join(setup.directory, "package.json"),
    path.join(workspace, "runtime.mjs"),
  ];
  for (const file of staged)
    await fs.writeFile(file, "staged role code", { mode: 0o444 });
  const identities = await Promise.all(
    staged.map((file) => fs.lstat(file, { bigint: true })),
  );
  const result = await setup.materialize([parent]);
  expect(result.files.map((entry) => entry.path)).toEqual([
    "node_modules/parent/index.js",
    "node_modules/parent/package.json",
  ]);
  for (const [index, file] of staged.entries()) {
    expect(await fs.readFile(file, "utf8")).toBe("staged role code");
    const after = await fs.lstat(file, { bigint: true });
    expect([after.ino, after.mode, after.mtimeNs, after.ctimeNs]).toEqual([
      identities[index].ino,
      identities[index].mode,
      identities[index].mtimeNs,
      identities[index].ctimeNs,
    ]);
  }
});

it.each(["file", "directory", "ancestor-file", "ancestor-link"])(
  "refuses a staged %s collision before adding any dependency file",
  async (kind) => {
    const setup = await fixture();
    const parent = await setup.add(
      "node_modules/parent",
      {},
      { "a-first.js": "must not copy" },
    );
    const output = path.join(setup.directory, parent.output);
    if (kind === "ancestor-file")
      await fs.writeFile(
        path.join(setup.directory, "node_modules"),
        "existing",
      );
    else if (kind === "ancestor-link")
      await fs.symlink(
        setup.dependencyDirectory,
        path.join(setup.directory, "node_modules"),
      );
    else {
      await fs.mkdir(output, { recursive: true });
      if (kind === "directory")
        await fs.mkdir(path.join(output, "package.json"));
      else await fs.writeFile(path.join(output, "package.json"), "existing");
    }
    await expect(setup.materialize([parent])).rejects.toThrow(
      /collision|conflict|destination|link/i,
    );
    if (kind === "file")
      expect(await fs.readFile(path.join(output, "package.json"), "utf8")).toBe(
        "existing",
      );
    if (kind === "file" || kind === "directory")
      expect(await fs.readdir(output)).toEqual(["package.json"]);
    expect(
      await fs.readFile(path.join(parent.directory, "a-first.js"), "utf8"),
    ).toBe("must not copy");
  },
);

it("keeps native resource paths, binary bytes, empty directories, and exact executable modes", async () => {
  const setup = await fixture();
  const binary = Buffer.from([0, 255, 1, 128, 42]);
  const parent = await setup.add(
    "node_modules/@scope/native",
    {},
    {
      "prebuilds/linux-x64/native.node": binary,
      "vendor/lib/libresource.so.1": binary,
      "bin/helper": "#!/bin/sh\nexit 0\n",
      "build/extra.txt": "published build extra",
    },
  );
  await fs.chmod(path.join(parent.directory, "bin/helper"), 0o751);
  await fs.chmod(
    path.join(parent.directory, "prebuilds/linux-x64/native.node"),
    0o640,
  );
  await fs.mkdir(path.join(parent.directory, "resources/empty"), {
    recursive: true,
  });
  const result = await setup.materialize([parent]);
  const native = `${parent.output}/prebuilds/linux-x64/native.node`;
  expect(await fs.readFile(path.join(setup.directory, native))).toEqual(binary);
  expect((await fs.stat(path.join(setup.directory, native))).mode & 0o777).toBe(
    0o640,
  );
  expect(
    (await fs.stat(path.join(setup.directory, parent.output, "bin/helper")))
      .mode & 0o777,
  ).toBe(0o751);
  expect(
    (
      await fs.stat(
        path.join(setup.directory, parent.output, "resources/empty"),
      )
    ).isDirectory(),
  ).toBe(true);
  expect(result.files.find((entry) => entry.path === native).mode).toBe(0o640);
});

it.each(["bytes", "files", "individual"])(
  "bounds %s before output writes",
  async (kind) => {
    const setup = await fixture(
      kind === "bytes"
        ? { maxBytes: 1 }
        : kind === "files"
          ? { maxFiles: 1 }
          : {},
    );
    const parent = await setup.add(
      "node_modules/parent",
      {},
      { payload: "data" },
    );
    if (kind === "individual") {
      const handle = await fs.open(path.join(parent.directory, "payload"), "w");
      await handle.truncate(128 * 1024 * 1024 + 1);
      await handle.close();
    }
    await expect(setup.materialize([parent])).rejects.toThrow(
      /limit|bounded|bytes|files/i,
    );
    expect(await fs.readdir(setup.directory)).toEqual([]);
  },
);

it.each([
  "replace",
  "rewrite",
  "parent-replace",
  "late-rewrite",
  "optional-appears",
])("rejects a %s source race", async (kind) => {
  const setup = await fixture();
  const parent = await setup.add(
    "node_modules/parent",
    {
      optionalDependencies: { absent: "1.0.0" },
    },
    { payload: "original" },
  );
  const payload = path.join(parent.directory, "payload");
  const open = fs.open.bind(fs);
  let changed = false;
  vi.spyOn(fs, "open").mockImplementation(async (file, ...arguments_) => {
    if (
      !changed &&
      kind.startsWith("late-") &&
      file.startsWith(setup.directory + path.sep)
    ) {
      changed = true;
      await fs.writeFile(payload, "modified");
    }
    if (
      !changed &&
      kind === "optional-appears" &&
      file.startsWith(setup.directory + path.sep)
    ) {
      changed = true;
      await fs.mkdir(path.join(parent.directory, "node_modules/absent"), {
        recursive: true,
      });
    }
    if (!changed && file === payload) {
      if (kind === "replace") {
        changed = true;
        await fs.writeFile(
          path.join(parent.directory, "replacement"),
          "original",
        );
        await fs.rename(path.join(parent.directory, "replacement"), payload);
      }
      if (kind === "parent-replace") {
        changed = true;
        await fs.rename(parent.directory, path.join(setup.root, "old-parent"));
        await fs.symlink(path.join(setup.root, "old-parent"), parent.directory);
      }
    }
    const handle = await open(file, ...arguments_);
    if (!changed && kind === "rewrite" && file === payload) {
      changed = true;
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(
        async (...readArguments) => {
          const result = await read(...readArguments);
          await fs.writeFile(payload, "modified");
          return result;
        },
      );
    }
    return handle;
  });
  await expect(setup.materialize([parent])).rejects.toThrow(
    /changed|canonical|link|identity/i,
  );
  expect(changed).toBe(true);
});

it("does not mistake a broken installed optional package for an absent optional", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent", {
    optionalDependencies: { broken: "1.0.0" },
  });
  await fs.mkdir(path.join(setup.dependencyDirectory, "broken"));
  await expect(setup.materialize([parent])).rejects.toThrow(
    /manifest|package.json|ENOENT/,
  );
});

it("rejects a missing seed directory", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent");
  await fs.rm(parent.directory, { recursive: true });
  await expect(setup.materialize([parent])).rejects.toThrow(/ENOENT/);
});

it("rejects an installed optional package whose version differs from its lock", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent", {
    optionalDependencies: { installed: "1.0.0" },
  });
  await setup.add("node_modules/installed", { version: "2.0.0" });
  setup.lock.packages["node_modules/installed"].version = "1.0.0";
  await setup.saveLock();
  await expect(setup.materialize([parent])).rejects.toThrow(/version.*lock/i);
});

it("rejects changed staging ownership before copying snapshot bytes", async () => {
  const setup = await fixture();
  const parent = await setup.add(
    "node_modules/parent",
    {},
    { payload: "private" },
  );
  const outside = path.join(path.dirname(setup.root), "outside");
  await fs.mkdir(outside, { mode: 0o700 });
  const mkdir = fs.mkdir.bind(fs);
  let changed = false;
  vi.spyOn(fs, "mkdir").mockImplementation(async (directory, ...arguments_) => {
    if (!changed && directory.startsWith(setup.directory + path.sep)) {
      changed = true;
      await fs.rename(setup.directory, path.join(setup.root, "original-stage"));
      await fs.symlink(outside, setup.directory);
    }
    return mkdir(directory, ...arguments_);
  });
  await expect(setup.materialize([parent])).rejects.toThrow(
    /staging.*changed/i,
  );
  expect(await fs.readdir(outside)).toEqual(["node_modules"]);
});

it("returns an explicit empty inventory for no seeds", async () => {
  const setup = await fixture();
  await fs.writeFile(
    path.join(setup.directory, "package.json"),
    '{"type":"module"}',
  );
  expect(await setup.materialize([])).toEqual({
    files: [],
    packages: [],
    absentOptional: [],
    totalBytes: 0,
    totalFiles: 0,
  });
  expect(
    await fs.readFile(path.join(setup.directory, "package.json"), "utf8"),
  ).toBe('{"type":"module"}');
});

it("refuses a removed staging root without recreating it", async () => {
  const setup = await fixture();
  const parent = await setup.add("node_modules/parent");
  const lstat = fs.lstat.bind(fs);
  let inspections = 0;
  vi.spyOn(fs, "lstat").mockImplementation(async (file, ...arguments_) => {
    if (file === setup.directory) {
      if (++inspections === 2)
        await fs.rm(setup.directory, { recursive: true, force: true });
    }
    return lstat(file, ...arguments_);
  });
  await expect(setup.materialize([parent])).rejects.toThrow(
    /staging.*changed/i,
  );
  vi.restoreAllMocks();
  await expect(fs.lstat(setup.directory)).rejects.toThrow(/ENOENT/);
});

it.each([0, -1, NaN, Infinity, 1.5, "10"])(
  "rejects invalid limit %s",
  async (limit) => {
    const setup = await fixture();
    expect(
      () =>
        new DependencyMaterializer({
          dependencyDirectory: setup.dependencyDirectory,
          lockFile: setup.lockFile,
          maxBytes: limit,
        }),
    ).toThrow(/limit|positive|integer/i);
    expect(
      () =>
        new DependencyMaterializer({
          dependencyDirectory: setup.dependencyDirectory,
          lockFile: setup.lockFile,
          maxFiles: limit,
        }),
    ).toThrow(/limit|positive|integer/i);
  },
);

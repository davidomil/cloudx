import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { RuntimeClosure } from "./runtime-closure.mjs";
import { ArtifactModule } from "./artifact-module.mjs";
import { DependencyMaterializer } from "./dependency-materializer.mjs";
import { packComponent } from "./pack.mjs";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";
import { canonicalJson, runtimeCompatibilityPath } from "./manifest.mjs";

const coreEntrypoints = {
  host: "scripts/release/managed-bootstrap-entry.mjs",
  bootstrap: "scripts/release/managed-bootstrap-entry.mjs",
  installer: "scripts/release/managed-install-entry.mjs",
  "role-bootstrap": "scripts/release/role-bootstrap.mjs",
  cli: "scripts/cloudx-release.mjs",
};
const roleEntrypoints = {
  broker: "apps/server/dist/terminal/broker.js",
  lifecycle: "apps/server/dist/lifecycle-generation.js",
  web: "apps/server/dist/web-generation.js",
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function inside(file, directory) {
  return file === directory || file.startsWith(directory + path.sep);
}

async function canonicalDirectory(directory) {
  assert(
    path.isAbsolute(directory) &&
      path.normalize(directory) === directory &&
      (await fs.realpath(directory)) === directory &&
      (await fs.lstat(directory)).isDirectory(),
    "Assembly directories must be canonical without links.",
  );
}

function identity(info) {
  return [
    info.dev,
    info.ino,
    info.nlink,
    info.mode,
    info.size,
    info.mtimeNs,
    info.ctimeNs,
  ].join(":");
}

async function snapshot(file, limit) {
  assert(
    (await fs.realpath(file)) === file,
    "Assembly inputs must be canonical without links.",
  );
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat({ bigint: true });
    assert(
      before.isFile() &&
        before.nlink === 1n &&
        !(before.mode & 0o7000n) &&
        before.size <= BigInt(limit),
      "Assembly requires bounded regular files without links or privileged modes.",
    );
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    assert(
      length === Number(before.size) &&
        identity(before) === identity(await handle.stat({ bigint: true })) &&
        identity(before) === identity(await fs.lstat(file, { bigint: true })) &&
        (await fs.realpath(file)) === file,
      "Assembly input changed during its snapshot.",
    );
    return {
      bytes: bytes.subarray(0, length),
      mode: Number(before.mode & 0o111n) ? 0o555 : 0o444,
    };
  } finally {
    await handle.close();
  }
}

async function writeFile(directory, relative, bytes, mode) {
  assert(
    typeof relative === "string" &&
      !relative.includes("\\") &&
      relative
        .split("/")
        .every((part) => part && part !== "." && part !== ".."),
    "Assembled files require exact relative paths.",
  );
  const destination = path.join(directory, relative);
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await fs.writeFile(destination, bytes, { mode, flag: "wx" });
}

async function removeStage(directory) {
  const info = await fs.lstat(directory);
  assert(
    info.isDirectory() &&
      !info.isSymbolicLink() &&
      (await fs.realpath(directory)) === directory,
    "Assembly cleanup requires its original canonical staging tree.",
  );
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory())
      await removeStage(path.join(directory, entry.name));
  await fs.rm(directory, { recursive: true, force: true });
}

function importPath(from, to) {
  const relative = path.posix.relative(path.posix.dirname(from), to);
  return relative.startsWith(".") ? relative : `./${relative}`;
}

export class ReleaseAssembler {
  #root;

  constructor({ repositoryRoot }) {
    this.#root = repositoryRoot;
  }

  async assemble({
    version,
    provenance,
    sourceBaseUrl,
    workDirectory,
    outputDirectory,
    nodeExecutable,
  }) {
    assert(
      typeof version === "string" &&
        version.length > 0 &&
        version.length <= 128 &&
        typeof provenance === "string" &&
        provenance.length > 0,
      "Assembly requires explicit version and provenance metadata.",
    );
    for (const directory of [this.#root, workDirectory, outputDirectory])
      await canonicalDirectory(directory);
    assert(
      !inside(workDirectory, outputDirectory) &&
        !inside(outputDirectory, workDirectory),
      "Assembly work and published artifacts must use separate directories.",
    );
    const layouts = [
      { relative: "scripts", output: "scripts" },
      { relative: "apps/server/dist", output: "apps/server/dist" },
      { relative: "apps/server/helpers", output: "apps/server/helpers" },
      {
        relative: "packages/shared",
        output: "node_modules/@cloudx/shared",
        package: true,
      },
      {
        relative: "packages/plugin-api",
        output: "node_modules/@cloudx/plugin-api",
        package: true,
      },
    ].map((layout) => ({
      ...layout,
      directory: path.join(this.#root, layout.relative),
    }));
    const inputRoots = [
      ...layouts.map(({ directory }) => directory),
      path.join(this.#root, "node_modules"),
      path.join(this.#root, "apps/web/dist"),
    ];
    for (const directory of [workDirectory, outputDirectory])
      assert(
        inputRoots.every(
          (input) => !inside(directory, input) && !inside(input, directory),
        ),
        "Assembly work and artifact output must not overlap runtime source roots.",
      );
    const graph = new RuntimeClosure({
      repositoryRoot: this.#root,
      coreDirectory: path.join(this.#root, "scripts/release"),
      moduleDirectories: layouts,
      dependencyDirectory: path.join(this.#root, "node_modules"),
      nativeImports: [{ file: path.join(this.#root, "scripts/release/managed-host-bridge.mjs"),
        expression: "file", entrypoint: "managed-host-bridge", contract: "cloudx-managed-host-bridge-v2" }],
      dynamicImports: [
        {
          file: path.join(this.#root, coreEntrypoints["role-bootstrap"]),
          expression: "pathToFileURL(allocation.entry).href",
        },
      ],
    });
    const closures = {
      core: await graph.inspect({
        entrypoints: [...new Set(Object.values(coreEntrypoints))].map((entry) =>
          path.join(this.#root, entry),
        ),
        includeCore: true,
      }),
    };
    let sourceBytes = closures.core.totalBytes;
    for (const [role, entry] of Object.entries(roleEntrypoints)) {
      const closure = await graph.inspect({
        entrypoints: [path.join(this.#root, entry)],
      });
      sourceBytes += closure.totalBytes;
      assert(
        sourceBytes <= 128 * 1024 * 1024,
        "Combined runtime code exceeds its 128 MiB assembly limit.",
      );
      closures[role] = closure;
    }
    const stage = await fs.mkdtemp(path.join(workDirectory, "cloudx-release-"));
    const materializer = new DependencyMaterializer({
      dependencyDirectory: path.join(this.#root, "node_modules"),
      lockFile: path.join(this.#root, "package-lock.json"),
    });
    const components = [];
    const dependencies = {};
    const pack = async (id, directory, required = []) => {
      const component = await packComponent({
        id,
        version,
        directory,
        outputDirectory,
        sourceBaseUrl,
        provenance,
        dependencies: required,
      });
      components.push(component);
      return component;
    };
    try {
      const nodeDirectory = path.join(stage, "node");
      await fs.mkdir(nodeDirectory, { mode: 0o700 });
      const interpreter = await snapshot(nodeExecutable, 128 * 1024 * 1024);
      assert(
        interpreter.bytes.length >= 64 &&
          interpreter.bytes
            .subarray(0, 4)
            .equals(Buffer.from([127, 69, 76, 70])) &&
          interpreter.bytes[4] === 2 &&
          interpreter.bytes[5] === 1 &&
          interpreter.bytes.readUInt16LE(18) === 62 &&
          interpreter.mode === 0o555,
        "Assembly requires an executable Linux x64 ELF interpreter; ABI and runtime qualification remain separate candidate checks.",
      );
      await writeFile(nodeDirectory, "bin/node", interpreter.bytes, 0o555);
      await pack("node", nodeDirectory);
      const coreOutputs = new Map(
        closures.core.files.map((file) => [file.file, file.output]),
      );
      let core;
      for (const [role, closure] of Object.entries(closures)) {
        const directory = path.join(stage, role);
        await fs.mkdir(directory, { mode: 0o700 });
        const outputs = new Map(
          closure.files.map((file) => [file.file, file.output]),
        );
        const selected =
          role === "core"
            ? Object.values(coreEntrypoints)
            : [roleEntrypoints[role]];
        for (const file of closure.files) {
          let source = file.source;
          if (file.kind === "module" && path.extname(file.file) !== ".json") {
            const module = new ArtifactModule({ file: file.file, source });
            const replacements = new Map();
            for (const reference of module.imports) {
              const edge = closure.edges.find(
                (candidate) =>
                  candidate.importer === file.file &&
                  candidate.specifier === reference.specifier &&
                  candidate.kind === reference.kind,
              );
              if (!edge) continue;
              if (edge.shared) {
                assert(
                  core && coreOutputs.has(edge.target),
                  "Every shared import must belong to the exact assembled protocol core.",
                );
                replacements.set(
                  reference.start,
                  importPath(
                    `/role/${file.output}`,
                    `/${core.digest.slice(7)}/${coreOutputs.get(edge.target)}`,
                  ),
                );
              } else if (
                reference.specifier.startsWith(".") ||
                path.isAbsolute(reference.specifier)
              ) {
                assert(
                  outputs.has(edge.target),
                  "Relative runtime imports must belong to the assembled component.",
                );
                replacements.set(
                  reference.start,
                  importPath(file.output, outputs.get(edge.target)),
                );
              }
            }
            for (const resource of closure.resources.filter(
              (candidate) => candidate.importer === file.file,
            )) {
              if (resource.shared) {
                assert(
                  core && coreOutputs.has(resource.target),
                  "Every shared URL resource must belong to the assembled protocol core.",
                );
                replacements.set(
                  resource.start,
                  importPath(
                    `/role/${file.output}`,
                    `/${core.digest.slice(7)}/${coreOutputs.get(resource.target)}`,
                  ),
                );
              } else {
                assert(
                  outputs.has(resource.target),
                  "Every runtime URL resource must belong to the assembled component.",
                );
                replacements.set(
                  resource.start,
                  importPath(file.output, outputs.get(resource.target)),
                );
              }
            }
            source = module.rewrite(replacements);
          }
          await writeFile(
            directory,
            file.output,
            source,
            selected.includes(
              path.relative(this.#root, file.file).split(path.sep).join("/"),
            )
              ? 0o555
              : file.mode,
          );
        }
        await writeFile(
          directory,
          "package.json",
          '{"type":"module"}\n',
          0o444,
        );
        for (const layout of layouts.filter(
          (candidate) =>
            candidate.package &&
            closure.files.some((file) =>
              inside(file.file, candidate.directory),
            ),
        )) {
          const metadata = await snapshot(
            path.join(layout.directory, "package.json"),
            1024 * 1024,
          );
          await writeFile(
            directory,
            `${layout.output}/package.json`,
            metadata.bytes,
            0o444,
          );
        }
        dependencies[role] = await materializer.materialize({
          packages: closure.packages,
          directory,
        });
        if (["web", "lifecycle"].includes(role)) {
          const metadata = await new RuntimeCompatibilityProducer({ directory }).generate({ role, entrypoint: roleEntrypoints[role] });
          await writeFile(directory, runtimeCompatibilityPath(role), canonicalJson(metadata) + "\n", 0o444);
        }
        const component = await pack(
          `cloudx-${role}`,
          directory,
          role === "core"
            ? ["node"]
            : ["cloudx-core", ...(role === "web" ? ["cloudx-web-assets"] : [])],
        );
        if (role === "core") core = component;
      }
      const assetDirectory = path.join(stage, "assets");
      await fs.mkdir(assetDirectory, { mode: 0o700 });
      const webDirectory = path.join(this.#root, "apps/web/dist");
      await canonicalDirectory(webDirectory);
      let assetBytes = 0;
      let assetFiles = 0;
      const visitAssets = async (relative = "") => {
        for (const name of (
          await fs.readdir(path.join(webDirectory, relative))
        ).sort()) {
          assert(
            ![
              ".cloudx",
              ".git",
              ".cache",
              ".env",
              ".npm",
              "node_modules",
            ].includes(name),
            "Web assets must not contain state, caches or dependency trees.",
          );
          const entry = relative ? `${relative}/${name}` : name;
          const file = path.join(webDirectory, entry);
          const info = await fs.lstat(file);
          assert(!info.isSymbolicLink(), "Web assets must not contain links.");
          if (info.isDirectory()) await visitAssets(entry);
          else {
            assert(
              ++assetFiles <= 10000,
              "Web asset count exceeds its bounded limit.",
            );
            const content = await snapshot(file, 16 * 1024 * 1024);
            assetBytes += content.bytes.length;
            assert(
              assetBytes <= 64 * 1024 * 1024,
              "Web assets exceed their bounded byte limit.",
            );
            await writeFile(
              assetDirectory,
              `web/${entry}`,
              content.bytes,
              0o444,
            );
          }
        }
      };
      await visitAssets();
      await pack("cloudx-web-assets", assetDirectory);
      const entrypoints = {
        node: { componentId: "node", path: "bin/node" },
        ...Object.fromEntries(
          Object.entries(coreEntrypoints).map(([name, entry]) => [
            name,
            { componentId: "cloudx-core", path: entry },
          ]),
        ),
        ...Object.fromEntries(
          Object.entries(roleEntrypoints).map(([name, entry]) => [
            name,
            { componentId: `cloudx-${name}`, path: entry, ...(["web", "lifecycle"].includes(name) ? { runtimeMetadata: runtimeCompatibilityPath(name) } : {}) },
          ]),
        ),
      };
      return {
        schema: 3,
        kind: "unqualified-assembly",
        platform: "linux-x64",
        components,
        entrypoints,
        assets: { componentId: "cloudx-web-assets", path: "web" },
        dependencies,
        nativeRequirements: closures.core.nativeImports.map(({ file, ...requirement }) => ({
          module: path.relative(this.#root, file).split(path.sep).join("/"), ...requirement,
        })),
      };
    } finally {
      await removeStage(stage);
    }
  }
}

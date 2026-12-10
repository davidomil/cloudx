import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { isBuiltin } from "node:module";
import { build } from "esbuild";
import { ArtifactModule } from "./artifact-module.mjs";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 4096;
const forbiddenSegments = new Set([
  ".cloudx",
  ".git",
  ".cache",
  ".npm",
  ".env",
  "__tests__",
]);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function inside(file, directory) {
  return file === directory || file.startsWith(directory + path.sep);
}

function relativeOutput(output) {
  return (
    typeof output === "string" &&
    output.length > 0 &&
    !output.includes("\\") &&
    output.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

function codePath(file, root) {
  const relative = path.relative(root, file);
  assert(
    !relative.split(path.sep).some((segment) => forbiddenSegments.has(segment)),
    `Runtime inputs must not include state or cache paths: ${file}`,
  );
  assert(
    !/(?:^|[./])(?:test|spec)(?:[./]|$)/.test(path.basename(file)),
    "Runtime inputs must not include test modules.",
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

async function canonicalDirectory(directory) {
  assert(
    typeof directory === "string" &&
      path.isAbsolute(directory) &&
      path.normalize(directory) === directory &&
      (await fs.realpath(directory)) === directory,
    "Runtime roots must be canonical directories without links.",
  );
  assert(
    (await fs.lstat(directory)).isDirectory(),
    "A runtime input directory is required.",
  );
}

async function readSource(file) {
  assert(
    (await fs.realpath(file)) === file,
    "Runtime source paths must be canonical without links.",
  );
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat({ bigint: true });
    assert(
      before.isFile() && before.nlink === 1n && !(before.mode & 0o7000n),
      `Runtime source must be a regular file without links or privileged modes: ${file}`,
    );
    assert(
      before.size <= BigInt(MAX_FILE_BYTES),
      "Runtime source exceeds the 4 MiB file limit.",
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
      "Runtime source changed during inspection.",
    );
    const content = bytes.subarray(0, length);
    return {
      source: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        content,
      ),
      size: length,
      digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
      mode: Number(before.mode & 0o111n) ? 0o555 : 0o444,
    };
  } finally {
    await handle.close();
  }
}

export class RuntimeClosure {
  #root;
  #core;
  #directories;
  #dependencies;
  #dynamicImports;
  #nativeImports;

  constructor({
    repositoryRoot,
    coreDirectory,
    moduleDirectories,
    dependencyDirectory,
    dynamicImports = [],
    nativeImports = [],
  }) {
    assert(
      Array.isArray(moduleDirectories) && Array.isArray(dynamicImports) && Array.isArray(nativeImports),
      "Runtime code roots and computed-import boundaries must be explicit arrays.",
    );
    this.#root = repositoryRoot;
    this.#core = coreDirectory;
    this.#dependencies = dependencyDirectory;
    this.#directories = moduleDirectories.map(({ directory, output }) => {
      assert(
        relativeOutput(output),
        "Runtime output paths must be relative component paths.",
      );
      return Object.freeze({ directory, output });
    });
    this.#dynamicImports = dynamicImports.map(({ file, expression }) => {
      assert(
        typeof file === "string" &&
          typeof expression === "string" &&
          expression.length > 0,
        "Computed-import boundaries require an exact file and expression.",
      );
      return Object.freeze({ file, expression });
    });
    assert(nativeImports.length <= 1, "Only the fixed selected managed native boundary is supported.");
    this.#nativeImports = nativeImports.map(boundary => {
      assert(boundary && Object.getPrototypeOf(boundary) === Object.prototype &&
        Object.keys(boundary).sort().join() === "contract,entrypoint,expression,file" &&
        boundary.file === path.join(this.#core, "managed-host-bridge.mjs") && boundary.expression === "file" &&
        boundary.entrypoint === "managed-host-bridge" && boundary.contract === "cloudx-managed-host-bridge-v2",
      "The selected native import requires its exact core module, expression, entrypoint and contract.");
      return Object.freeze({ ...boundary });
    });
  }

  async inspect({ entrypoints, includeCore = false }) {
    assert(
      typeof includeCore === "boolean" &&
        Array.isArray(entrypoints) &&
        entrypoints.length > 0 &&
        entrypoints.length <= 64,
      "A bounded explicit runtime entrypoint list is required.",
    );
    const roots = [
      this.#root,
      this.#core,
      this.#dependencies,
      ...this.#directories.map(({ directory }) => directory),
    ];
    for (const directory of new Set(roots)) await canonicalDirectory(directory);
    for (const directory of roots.slice(1))
      assert(
        inside(directory, this.#root) && directory !== this.#root,
        "Runtime code roots must be inside the repository.",
      );
    const files = new Map();
    const loading = new Map();
    const packages = new Map();
    const edges = new Map();
    const dynamicImports = new Map();
    const nativeImports = new Map();
    const resources = new Map();
    let totalBytes = 0;
    const mapping = (file) => {
      codePath(file, this.#root);
      if (inside(file, this.#core))
        return {
          directory: this.#core,
          output: path
            .relative(this.#root, this.#core)
            .split(path.sep)
            .join("/"),
        };
      const candidates = this.#directories
        .filter(({ directory }) => inside(file, directory))
        .sort((left, right) => right.directory.length - left.directory.length);
      assert(
        candidates.length > 0,
        `Runtime source is outside declared code roots: ${file}`,
      );
      return candidates[0];
    };
    const loadFile = async (file, kind) => {
      if (files.has(file)) return files.get(file);
      const location = mapping(file);
      assert(
        files.size < MAX_FILES,
        "Runtime source exceeds its 4096-file limit.",
      );
      const snapshot = await readSource(file);
      totalBytes += snapshot.size;
      assert(
        totalBytes <= MAX_TOTAL_BYTES,
        "Runtime source exceeds its 128 MiB total limit.",
      );
      const relative = path
        .relative(location.directory, file)
        .split(path.sep)
        .join("/");
      const record = Object.freeze({
        file,
        output: `${location.output}/${relative}`,
        kind,
        ...snapshot,
      });
      files.set(file, record);
      return record;
    };
    const addFile = (file, kind) => {
      if (!loading.has(file)) loading.set(file, loadFile(file, kind));
      return loading.get(file);
    };
    const addPackage = async (file) => {
      assert(
        (await fs.realpath(file)) === file,
        "Resolved package files must be canonical without links.",
      );
      const relative = path.relative(this.#dependencies, file).split(path.sep);
      let packageIndex = 0;
      for (let index = 0; index < relative.length - 1; index++)
        if (relative[index] === "node_modules") packageIndex = index + 1;
      const segments = relative.slice(
        0,
        packageIndex + (relative[packageIndex]?.startsWith("@") ? 2 : 1),
      );
      assert(
        segments.length > 0 &&
          segments.every(
            (segment) => segment && segment !== "." && segment !== "..",
          ),
        "A canonical installed package root is required.",
      );
      const directory = path.join(this.#dependencies, ...segments);
      await canonicalDirectory(directory);
      const metadata = await readSource(path.join(directory, "package.json"));
      const value = JSON.parse(metadata.source);
      assert(
        typeof value.name === "string" && typeof value.version === "string",
        "Resolved package metadata must identify a versioned package.",
      );
      packages.set(
        directory,
        Object.freeze({
          directory,
          output: `node_modules/${segments.join("/")}`,
        }),
      );
    };
    for (const file of entrypoints) {
      assert(
        path.isAbsolute(file) && path.normalize(file) === file,
        "Entrypoints must be exact absolute paths.",
      );
      mapping(file);
      await addFile(file, "module");
    }
    const resolving = {};
    await build({
      absWorkingDir: this.#root,
      entryPoints: entrypoints,
      bundle: true,
      write: false,
      outdir: path.join(this.#root, ".runtime-analysis-only"),
      format: "esm",
      platform: "node",
      target: "node22",
      mainFields: ["main"],
      conditions: ["node", "node-addons", "module-sync"],
      resolveExtensions: [".js", ".json", ".node"],
      tsconfigRaw: {},
      treeShaking: false,
      ignoreAnnotations: true,
      logLevel: "silent",
      plugins: [
        {
          name: "cloudx-runtime-closure",
          setup: (builder) => {
            builder.onResolve({ filter: /.*/ }, async (request) => {
              if (request.pluginData === resolving) return undefined;
              if (isBuiltin(request.path))
                return { path: request.path, external: true };
              assert(
                !request.path.startsWith("node:") &&
                  !/[?#]/.test(request.path) &&
                  !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(request.path),
                "Runtime imports must not use unknown builtins, URL aliases or query identities.",
              );
              const resolved = await builder.resolve(request.path, {
                importer: request.importer,
                namespace: request.namespace,
                resolveDir: request.resolveDir,
                kind: request.kind,
                pluginData: resolving,
                with: request.with,
              });
              assert(
                !resolved.errors.length &&
                  !resolved.suffix &&
                  resolved.path &&
                  resolved.namespace === "file" &&
                  !resolved.external,
                `Runtime import cannot resolve its original file: ${request.path}`,
              );
              const target = resolved.path;
              if (
                request.importer &&
                ["import-statement", "dynamic-import"].includes(request.kind) &&
                request.path.startsWith(".")
              )
                assert(
                  path.resolve(path.dirname(request.importer), request.path) ===
                    target,
                  "ESM imports must name an exact file, not a directory or implicit extension.",
                );
              const dependency = inside(target, this.#dependencies);
              const shared = !includeCore && inside(target, this.#core);
              if (dependency) await addPackage(target);
              else {
                mapping(target);
                assert(
                  (await fs.realpath(target)) === target,
                  "Runtime imports must resolve canonical source files without links.",
                );
              }
              if (request.importer) {
                assert(
                  !shared || !request.kind.startsWith("require"),
                  "Shared core modules require an ESM import boundary.",
                );
                const edge = Object.freeze({
                  importer: request.importer,
                  specifier: request.path,
                  kind: request.kind,
                  target,
                  shared,
                });
                edges.set(JSON.stringify(edge), edge);
              }
              return {
                path: target,
                namespace: "file",
                external: dependency || shared,
              };
            });
            builder.onLoad(
              { filter: /.*/, namespace: "file" },
              async ({ path: file }) => {
                const record = await addFile(file, "module");
                if (path.extname(file) === ".json")
                  return { contents: record.source, loader: "json" };
                assert(
                  [".js", ".mjs", ".cjs"].includes(path.extname(file)),
                  "Runtime modules must be emitted JavaScript or JSON.",
                );
                const module = new ArtifactModule({
                  file,
                  source: record.source,
                });
                for (const unresolved of module.unresolvedImports) {
                  const native = this.#nativeImports.find(candidate => candidate.file === file &&
                    candidate.expression === unresolved.expression && unresolved.kind === "require-call");
                  if (native) {
                    nativeImports.set(`${file}:${unresolved.start}`, native);
                    continue;
                  }
                  const boundary = this.#dynamicImports.find(
                    (candidate) =>
                      candidate.file === file &&
                      candidate.expression === unresolved.expression &&
                      unresolved.kind === "dynamic-import",
                  );
                  assert(
                    boundary,
                    `Unresolved computed runtime import: ${file}: ${unresolved.expression}`,
                  );
                  dynamicImports.set(`${file}:${unresolved.start}`, boundary);
                }
                assert(
                  module.unresolvedResources.length === 0,
                  `Unresolved computed runtime resource: ${file}`,
                );
                const analysisImports = [];
                for (const resource of module.resources) {
                  assert(
                    resource.specifier.startsWith("./") ||
                      resource.specifier.startsWith("../"),
                    "Runtime URL resources must be explicit relative code paths.",
                  );
                  assert(
                    !/[?#\\]/.test(resource.specifier),
                    "Runtime URL resources must not introduce aliases.",
                  );
                  const target = path.resolve(
                    path.dirname(file),
                    resource.specifier,
                  );
                  mapping(target);
                  assert(
                    (await fs.realpath(target)) === target,
                    "Runtime resources must be canonical without links.",
                  );
                  const shared = !includeCore && inside(target, this.#core);
                  resources.set(
                    `${file}:${resource.start}`,
                    Object.freeze({
                      importer: file,
                      ...resource,
                      target,
                      shared,
                    }),
                  );
                  if (
                    resource.loadsModule ||
                    [".js", ".mjs", ".cjs"].includes(path.extname(target))
                  )
                    analysisImports.push(`import ${JSON.stringify(target)};`);
                  else if (!shared) await addFile(target, "resource");
                }
                return {
                  contents: `${record.source}\n${analysisImports.join("\n")}`,
                  loader: "js",
                };
              },
            );
          },
        },
      ],
    });
    for (const record of files.values()) {
      const current = await readSource(record.file);
      assert(
        current.digest === record.digest && current.mode === record.mode,
        "Runtime source changed before its graph snapshot completed.",
      );
    }
    const sorted = (values, key) =>
      Object.freeze(
        [...values].sort((left, right) =>
          key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0,
        ),
      );
    return Object.freeze({
      files: sorted(files.values(), (record) => record.output),
      packages: sorted(packages.values(), (record) => record.output),
      edges: sorted(
        edges.values(),
        (record) => `${record.importer}:${record.specifier}:${record.kind}`,
      ),
      resources: sorted(
        resources.values(),
        (record) => `${record.importer}:${record.start}`,
      ),
      dynamicImports: sorted(
        dynamicImports.values(),
        (record) => `${record.file}:${record.expression}`,
      ),
      nativeImports: sorted(nativeImports.values(), record => `${record.file}:${record.expression}`),
      totalBytes,
    });
  }
}

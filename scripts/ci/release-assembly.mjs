import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assert,
  canonicalJson,
  digestPattern,
  relativePath,
} from "../release/manifest.mjs";

const componentDependencies = {
  node: [],
  "cloudx-core": ["node"],
  "cloudx-broker": ["cloudx-core"],
  "cloudx-lifecycle": ["cloudx-core"],
  "cloudx-web": ["cloudx-core", "cloudx-web-assets"],
  "cloudx-web-assets": [],
};
const entrypoints = {
  node: { componentId: "node", path: "bin/node" },
  host: { componentId: "cloudx-core", path: "scripts/release/managed-bootstrap-entry.mjs" },
  bootstrap: {
    componentId: "cloudx-core",
    path: "scripts/release/managed-bootstrap-entry.mjs",
  },
  installer: { componentId: "cloudx-core", path: "scripts/release/managed-install-entry.mjs" },
  "role-bootstrap": {
    componentId: "cloudx-core",
    path: "scripts/release/role-bootstrap.mjs",
  },
  cli: { componentId: "cloudx-core", path: "scripts/cloudx-release.mjs" },
  broker: {
    componentId: "cloudx-broker",
    path: "apps/server/dist/terminal/broker.js",
  },
  lifecycle: {
    componentId: "cloudx-lifecycle",
    path: "apps/server/dist/lifecycle-generation.js",
    runtimeMetadata: "runtime-compatibility/lifecycle.json",
  },
  web: {
    componentId: "cloudx-web",
    path: "apps/server/dist/web-generation.js",
    runtimeMetadata: "runtime-compatibility/web.json",
  },
};
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const sourceJsonLimit = 64 * 1024;
const assemblyJsonLimit = 16 * 1024 * 1024;

async function readJsonFile(file, limit) {
  assert(
    path.isAbsolute(file) && (await fs.realpath(file)) === file,
    "Assembly JSON paths must be canonical without links.",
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
        before.uid === BigInt(process.getuid()) &&
        !(before.mode & 0o7022n) &&
        before.size <= BigInt(limit),
      "Assembly JSON must be a bounded, privately owned regular file without links.",
    );
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    const unchanged = (info) =>
      [
        "dev",
        "ino",
        "mode",
        "nlink",
        "uid",
        "size",
        "mtimeNs",
        "ctimeNs",
      ].every((key) => before[key] === info[key]);
    assert(
      length === Number(before.size) &&
        unchanged(await handle.stat({ bigint: true })) &&
        unchanged(await fs.lstat(file, { bigint: true })) &&
        (await fs.realpath(file)) === file,
      "Assembly JSON changed while reading.",
    );
    return JSON.parse(bytes.subarray(0, length).toString("utf8"));
  } finally {
    await handle.close();
  }
}

async function fileDigest(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return `sha256:${hash.digest("hex")}`;
}

export async function recordAssemblySource(
  repositoryRoot,
  expectedCommit,
  workflow,
) {
  assert(
    /^[a-f0-9]{40}$/.test(expectedCommit) &&
      /^[a-f0-9]{40}$/.test(workflow.sha) &&
      /^[1-9][0-9]*$/.test(workflow.runId) &&
      /^[1-9][0-9]*$/.test(workflow.runAttempt),
    "Assembly requires exact source and workflow identities.",
  );
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repositoryRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  assert(
    git("rev-parse", "HEAD") === expectedCommit &&
      git("status", "--porcelain", "--untracked-files=all") === "",
    "Assembly requires its exact clean source checkout.",
  );
  const nodeExecutable = await fs.realpath(process.execPath);
  return {
    schema: 1,
    kind: "unqualified-assembly-source",
    commit: expectedCommit,
    tree: git("rev-parse", "HEAD^{tree}"),
    lockDigest: await fileDigest(
      path.join(repositoryRoot, "package-lock.json"),
    ),
    node: {
      path: nodeExecutable,
      version: process.version,
      digest: await fileDigest(nodeExecutable),
      size: (await fs.stat(nodeExecutable)).size,
    },
    workflow,
  };
}

function validateAssembly(assembly, source, artifactDirectory) {
  assert(
    same(Object.keys(assembly).sort(), [
      "assets",
      "components",
      "dependencies",
      "entrypoints",
      "kind",
      "nativeRequirements",
      "platform",
      "schema",
    ]) &&
      assembly.schema === 3 &&
      assembly.kind === "unqualified-assembly" &&
      assembly.platform === "linux-x64",
    "Only an unqualified Linux x64 assembly can be uploaded.",
  );
  const managedModule = "scripts/release/managed-host-bridge.mjs";
  const needsManagedBridge = assembly.components.find(component => component.id === "cloudx-core")?.files
    .some(file => file.path === managedModule);
  assert(same(assembly.nativeRequirements, needsManagedBridge ? [{ module: managedModule, expression: "file",
    entrypoint: "managed-host-bridge", contract: "cloudx-managed-host-bridge-v2" }] : []),
  "Unqualified assembly must retain its exact selected native input requirement without claiming an acquired artifact.");
  assert(
    same(
      assembly.components.map(({ id }) => id),
      Object.keys(componentDependencies),
    ) &&
      new Set(assembly.components.map(({ digest }) => digest)).size === 6 &&
      same(assembly.entrypoints, entrypoints) &&
      same(assembly.assets, { componentId: "cloudx-web-assets", path: "web" }),
    "Assembly component, entrypoint or asset layout does not match the producer.",
  );
  for (const component of assembly.components) {
    assert(
      component.version === `unqualified-${source.commit}` &&
        component.source.format === "tar" &&
        component.source.provenance === canonicalJson(source) &&
        component.source.url ===
          pathToFileURL(
            path.join(artifactDirectory, `${component.digest.slice(7)}.tgz`),
          ).href &&
        digestPattern.test(component.digest) &&
        same(component.dependencies, componentDependencies[component.id]) &&
        Number.isSafeInteger(component.size) &&
        component.size > 0 &&
        Number.isSafeInteger(component.installedBytes) &&
        Number.isSafeInteger(component.inodes) &&
        component.files.length > 0 &&
        component.files.length <= 100000,
      "Assembly component identity, provenance or dependency layout is invalid.",
    );
    const files = new Set(),
      directories = new Set();
    for (const file of component.files) {
      assert(
        relativePath(file.path) &&
          file.path !== ".receipt.json" &&
          !files.has(file.path) &&
          digestPattern.test(file.digest) &&
          Number.isSafeInteger(file.size) &&
          file.size >= 0 &&
          [0o444, 0o555].includes(file.mode),
        "Assembly file identity is invalid or duplicated.",
      );
      files.add(file.path);
      for (
        let directory = path.posix.dirname(file.path);
        directory !== ".";
        directory = path.posix.dirname(directory)
      )
        directories.add(directory);
    }
    assert(
      [...files].every((file) => !directories.has(file)) &&
        component.installedBytes ===
          component.files.reduce((bytes, file) => bytes + file.size, 0) &&
        component.inodes >= files.size + directories.size + 2,
      "Assembly storage inventory does not match its files.",
    );
  }
  for (const entry of Object.values(entrypoints))
    assert(
      assembly.components
        .find(({ id }) => id === entry.componentId)
        .files.some((file) => file.path === entry.path && file.mode === 0o555),
      "Assembly entrypoint is missing or not executable.",
    );
  assert(
    same(Object.keys(assembly.dependencies).sort(), [
      "broker",
      "core",
      "lifecycle",
      "web",
    ]) &&
      assembly.components
        .find(({ id }) => id === "cloudx-web-assets")
        .files.some((file) => file.path === "web/index.html"),
    "Assembly dependency inventories or frontend index are missing.",
  );
  const nodeFile = assembly.components[0].files.find(
    (file) => file.path === "bin/node",
  );
  assert(
    nodeFile.digest === source.node.digest &&
      nodeFile.size === source.node.size,
    "Packaged Node does not match the recorded build interpreter.",
  );
}

async function removeVerificationTree(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory())
      await removeVerificationTree(path.join(directory, entry.name));
  await fs.rm(directory, { recursive: true });
}

export async function verifyAssemblyArtifacts({
  assembly,
  source,
  artifactDirectory,
}) {
  assert(
    path.isAbsolute(artifactDirectory) &&
      (await fs.realpath(artifactDirectory)) === artifactDirectory,
    "Assembly artifacts require a canonical directory.",
  );
  assert(
    Buffer.byteLength(canonicalJson(assembly)) <= assemblyJsonLimit &&
      Buffer.byteLength(canonicalJson(source)) <= sourceJsonLimit,
    "Assembly JSON exceeds its metadata bound.",
  );
  validateAssembly(assembly, source, artifactDirectory);
  const expected = [
    "source.json",
    "assembly.json",
    ...assembly.components.map(
      (component) => `${component.digest.slice(7)}.tgz`,
    ),
  ].sort();
  assert(
    same((await fs.readdir(artifactDirectory)).sort(), expected),
    "Assembly upload must contain exactly its source, JSON and six archives.",
  );
  const { ArtifactStore } = await import("../release/artifact-store.mjs");
  const { RuntimeCompatibilityProducer } =
    await import("../release/runtime-compatibility-producer.mjs");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-ci-assembly-"));
  const failures = [];
  try {
    const store = new ArtifactStore({ root, allowLocalSources: true });
    for (const component of assembly.components) {
      const archive = path.join(
        artifactDirectory,
        `${component.digest.slice(7)}.tgz`,
      );
      const info = await fs.lstat(archive);
      assert(
        info.isFile() && info.nlink === 1 && info.size === component.size,
        "Assembly archive must be a regular file with its declared size.",
      );
      const directory = await store.install(component, {
        attempt: randomUUID(),
      });
      assert(
        (await store.verify(directory, component)) === true,
        "Assembly artifact verification did not confirm its content.",
      );
    }
    for (const [role, inventory] of Object.entries(assembly.dependencies)) {
      const component = assembly.components.find(
        ({ id }) => id === `cloudx-${role}`,
      );
      const declared = new Map(
        component.files.map((file) => [file.path, file]),
      );
      const packageRoots = component.files
        .filter((file) =>
          /^node_modules\/(?:@[^/]+\/)?[^/]+(?:\/node_modules\/(?:@[^/]+\/)?[^/]+)*\/package\.json$/.test(
            file.path,
          ),
        )
        .map((file) => file.path.slice(0, -"/package.json".length))
        .filter(
          (directory) =>
            ![
              "node_modules/@cloudx/shared",
              "node_modules/@cloudx/plugin-api",
            ].includes(directory),
        );
      const inventoriedFiles = new Set(
        inventory.files.map((file) => file.path),
      );
      assert(
        same(
          inventory.packages.map((dependency) => dependency.output).sort(),
          packageRoots.sort(),
        ) &&
          inventoriedFiles.size === inventory.files.length &&
          component.files
            .filter((file) =>
              packageRoots.some((directory) =>
                file.path.startsWith(directory + "/"),
              ),
            )
            .every((file) => inventoriedFiles.has(file.path)),
        "Materialized dependency inventory omits or duplicates package content.",
      );
      assert(
        inventory.totalFiles === inventory.files.length &&
          inventory.totalBytes ===
            inventory.files.reduce((bytes, file) => bytes + file.size, 0) &&
          inventory.files.every((file) =>
            same(
              { ...file, mode: file.mode & 0o111 ? 0o555 : 0o444 },
              declared.get(file.path),
            ),
          ),
        "Materialized dependency files do not match their component.",
      );
      for (const dependency of inventory.packages) {
        assert(
          relativePath(dependency.output) &&
            dependency.output.startsWith("node_modules/") &&
            declared.has(`${dependency.output}/package.json`),
          "Materialized package location is not declared.",
        );
        const manifest = await readJsonFile(
          path.join(
            store.componentPath(component.digest),
            dependency.output,
            "package.json",
          ),
          1024 * 1024,
        );
        assert(
          manifest.name === dependency.name &&
            manifest.version === dependency.version,
          "Materialized package identity does not match its inventory.",
        );
      }
    }
    const metadata = {};
    for (const role of ["web", "lifecycle"]) {
      const entry = entrypoints[role];
      const component = assembly.components.find(
        ({ id }) => id === entry.componentId,
      );
      metadata[role] = await new RuntimeCompatibilityProducer({
        directory: store.componentPath(component.digest),
      }).verify({ role, entrypoint: entry.path });
    }
    assert(
      metadata.web.terminalOutputProtocol ===
        metadata.lifecycle.terminalOutputProtocol,
      "Assembled web and lifecycle protocols differ.",
    );
  } catch (error) {
    failures.push(error);
  }
  try {
    await removeVerificationTree(root);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      "Assembly verification and cleanup failed.",
    );
  if (failures.length) throw failures[0];
}

async function main(args) {
  const [action, repositoryRoot, expectedCommit, artifactDirectory] = args;
  assert(
    (action === "record" && args.length === 3) ||
      (action === "verify" && args.length === 4),
    "Usage: release-assembly.mjs record REPOSITORY SOURCE_SHA | verify REPOSITORY SOURCE_SHA ARTIFACT_DIRECTORY",
  );
  const source = await recordAssemblySource(repositoryRoot, expectedCommit, {
    sha: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  });
  if (action === "record") process.stdout.write(canonicalJson(source) + "\n");
  else {
    const recorded = await readJsonFile(
      path.join(artifactDirectory, "source.json"),
      sourceJsonLimit,
    );
    assert(
      same(source, recorded),
      "Assembly source, lockfile, workflow or Node identity changed.",
    );
    const assembly = await readJsonFile(
      path.join(artifactDirectory, "assembly.json"),
      assemblyJsonLimit,
    );
    await verifyAssemblyArtifacts({ assembly, source, artifactDirectory });
    process.stdout.write(
      "Verified unqualified assembly bytes; no qualification or approval issued.\n",
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });

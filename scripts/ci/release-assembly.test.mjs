import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { canonicalJson } from "../release/manifest.mjs";
import { packComponent } from "../release/pack.mjs";
import { RuntimeCompatibilityProducer } from "../release/runtime-compatibility-producer.mjs";
import { ArtifactStore } from "../release/artifact-store.mjs";
import {
  recordAssemblySource,
  verifyAssemblyArtifacts,
} from "./release-assembly.mjs";

const roots = [];
const workflow = { sha: "b".repeat(40), runId: "123", runAttempt: "1" };
const verifier = fileURLToPath(
  new URL("./release-assembly.mjs", import.meta.url),
);
const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function temporaryRoot(directory = os.tmpdir()) {
  const root = await fs.mkdtemp(
    path.join(directory, "cloudx-ci-assembly-test-"),
  );
  roots.push(root);
  return root;
}

async function assemblyFixture(coreEntries = {
  host: "scripts/release/managed-bootstrap-entry.mjs",
  bootstrap: "scripts/release/managed-bootstrap-entry.mjs",
  installer: "scripts/release/managed-install-entry.mjs",
  "role-bootstrap": "scripts/release/role-bootstrap.mjs",
  cli: "scripts/cloudx-release.mjs",
}) {
  const root = await temporaryRoot();
  const artifactDirectory = path.join(root, "output");
  await fs.mkdir(artifactDirectory);
  const nodeBytes = Buffer.alloc(64);
  nodeBytes.write("\x7fELF", "binary");
  const source = {
    schema: 1,
    kind: "unqualified-assembly-source",
    commit: "a".repeat(40),
    tree: "c".repeat(40),
    lockDigest: digest("inert lock"),
    node: {
      path: "/inert/node",
      version: "inert",
      digest: digest(nodeBytes),
      size: nodeBytes.length,
    },
    workflow,
  };
  const assembly = {
    schema: 3,
    kind: "unqualified-assembly",
    platform: "linux-x64",
    components: [],
    entrypoints: {},
    assets: { componentId: "cloudx-web-assets", path: "web" },
    dependencies: {},
    nativeRequirements: [],
  };
  const layout = {
    node: { node: "bin/node" },
    "cloudx-core": coreEntries,
    "cloudx-broker": { broker: "apps/server/dist/terminal/broker.js" },
    "cloudx-lifecycle": {
      lifecycle: "apps/server/dist/lifecycle-generation.js",
    },
    "cloudx-web": { web: "apps/server/dist/web-generation.js" },
    "cloudx-web-assets": {},
  };
  for (const [id, entries] of Object.entries(layout)) {
    const directory = path.join(root, id);
    const files = Object.fromEntries(
      Object.values(entries).map((entry) => [
        entry,
        'throw new Error("inert fixture must not execute");',
      ]),
    );
    if (id === "node") files["bin/node"] = nodeBytes;
    if (id === "cloudx-core") {
      files["node_modules/fixture-dependency/package.json"] =
        '{"name":"fixture-dependency","version":"1.2.3","type":"module"}';
      files["node_modules/fixture-dependency/index.js"] =
        'throw new Error("dependency must not execute");';
    }
    if (id === "cloudx-web-assets")
      files["web/index.html"] = "<html>Inert assembly fixture</html>";
    const role = id.slice("cloudx-".length);
    if (["web", "lifecycle"].includes(role)) {
      Object.assign(files, {
        "package.json": '{"type":"module"}',
        "apps/server/dist/lifecycle/protocol.js":
          "export const terminalOutputProtocol=2;",
        "apps/server/dist/lifecycle/RuntimeIdentity.js":
          'import {terminalOutputProtocol} from "./protocol.js"; export function runtimeIdentity(component,binding){return Object.freeze({terminalOutputProtocol,component,generation:binding.generation});}',
        ...(role === "web"
          ? {
              "apps/server/dist/lifecycle/WebGeneration.js":
                'import {terminalOutputProtocol} from "./protocol.js"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value){if(value.terminalOutputProtocol!==terminalOutputProtocol)throw new Error("incompatible");return value;} export function buildWebGeneration(options){const identity=runtimeIdentity("web",options);readLifecycleIdentity(options);return identity;}',
              [entries.web]:
                'import {buildWebGeneration} from "./lifecycle/WebGeneration.js"; export async function startReleaseRole(allocation){return await buildWebGeneration(allocation);}',
            }
          : {
              "apps/server/dist/lifecycle/LifecycleRuntime.js":
                'import {runtimeIdentity} from "./RuntimeIdentity.js"; export class LifecycleRuntime {constructor(options){this.processIdentity=runtimeIdentity("lifecycle",options);}identity(){return {...this.processIdentity,admission:"passive"};}}',
              [entries.lifecycle]:
                'import {LifecycleRuntime} from "./lifecycle/LifecycleRuntime.js"; export async function startReleaseRole(allocation){const runtime=new LifecycleRuntime(allocation);return {identity:()=>runtime.identity()};}',
            }),
      });
    }
    for (const [relative, bytes] of Object.entries(files)) {
      const file = path.join(directory, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes, {
        mode: Object.values(entries).includes(relative) ? 0o755 : 0o644,
      });
    }
    for (const [name, entry] of Object.entries(entries)) {
      assembly.entrypoints[name] = { componentId: id, path: entry };
      if (["web", "lifecycle"].includes(name)) {
        const metadata = await new RuntimeCompatibilityProducer({
          directory,
        }).generate({ role: name, entrypoint: entry });
        const runtimeMetadata = `runtime-compatibility/${name}.json`;
        await fs.mkdir(path.join(directory, "runtime-compatibility"));
        await fs.writeFile(
          path.join(directory, runtimeMetadata),
          canonicalJson(metadata) + "\n",
        );
        assembly.entrypoints[name].runtimeMetadata = runtimeMetadata;
      }
    }
    const component = await packComponent({
      id,
      version: `unqualified-${source.commit}`,
      directory,
      outputDirectory: artifactDirectory,
      provenance: canonicalJson(source),
      sourceBaseUrl: pathToFileURL(artifactDirectory + "/").href,
      dependencies:
        id === "cloudx-core"
          ? ["node"]
          : ["broker", "lifecycle", "web"].includes(role)
            ? ["cloudx-core", ...(role === "web" ? ["cloudx-web-assets"] : [])]
            : [],
    });
    assembly.components.push(component);
    if (["core", "broker", "lifecycle", "web"].includes(role)) {
      const dependencyFiles = component.files
        .filter((file) => file.path.startsWith("node_modules/"))
        .map((file) => ({ ...file, mode: 0o644 }));
      assembly.dependencies[role] = {
        files: dependencyFiles,
        packages:
          role === "core"
            ? [
                {
                  name: "fixture-dependency",
                  version: "1.2.3",
                  output: "node_modules/fixture-dependency",
                },
              ]
            : [],
        absentOptional: [],
        totalBytes: dependencyFiles.reduce(
          (bytes, file) => bytes + file.size,
          0,
        ),
        totalFiles: dependencyFiles.length,
      };
    }
  }
  await fs.writeFile(
    path.join(artifactDirectory, "source.json"),
    canonicalJson(source) + "\n",
  );
  await fs.writeFile(
    path.join(artifactDirectory, "assembly.json"),
    canonicalJson(assembly) + "\n",
  );
  return { root, assembly, source, artifactDirectory };
}

it("verifies six complete inert archives, dependency package identities and actual role metadata without executing them", async () => {
  const fixture = await assemblyFixture();
  const before = await fs.readdir(fixture.artifactDirectory);
  await expect(verifyAssemblyArtifacts(fixture)).resolves.toBeUndefined();
  expect(await fs.readdir(fixture.artifactDirectory)).toEqual(before);
  expect(fixture.assembly).not.toHaveProperty("signature");
});

it("verifies the exact nine managed producer entries without changing original metadata or payload bytes", async () => {
  const fixture = await assemblyFixture();
  const metadata = canonicalJson(fixture.assembly);
  const archives = new Map();
  for (const component of fixture.assembly.components) {
    const file = path.join(fixture.artifactDirectory, `${component.digest.slice(7)}.tgz`);
    archives.set(file, await fs.readFile(file));
  }
  expect(Object.keys(fixture.assembly.entrypoints).sort()).toEqual([
    "bootstrap", "broker", "cli", "host", "installer", "lifecycle", "node", "role-bootstrap", "web",
  ]);
  expect(fixture.assembly.entrypoints.host).toEqual({ componentId: "cloudx-core", path: "scripts/release/managed-bootstrap-entry.mjs" });
  expect(fixture.assembly.entrypoints.bootstrap).toEqual(fixture.assembly.entrypoints.host);
  expect(fixture.assembly.entrypoints.installer).toEqual({ componentId: "cloudx-core", path: "scripts/release/managed-install-entry.mjs" });
  await verifyAssemblyArtifacts(fixture);
  expect(canonicalJson(fixture.assembly)).toBe(metadata);
  for (const [file, bytes] of archives) expect(await fs.readFile(file)).toEqual(bytes);
});

it("refuses an actual packed old publisher entry layout instead of normalizing it", async () => {
  const fixture = await assemblyFixture({ host: "scripts/release/host-entry.mjs", bootstrap: "scripts/release/bootstrap-entry.mjs",
    "role-bootstrap": "scripts/release/role-bootstrap.mjs", cli: "scripts/cloudx-release.mjs" });
  await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow(/layout/i);
});

it.each(["missing-installer", "old-host", "old-bootstrap", "wrong-installer", "foreign-installer", "installer-arguments", "extra-entry"])("refuses managed producer entry metadata drift: %s", async kind => {
  const fixture = await assemblyFixture();
  const entries = fixture.assembly.entrypoints;
  if (kind === "missing-installer") delete entries.installer;
  if (kind === "old-host") entries.host.path = "scripts/release/host-entry.mjs";
  if (kind === "old-bootstrap") entries.bootstrap.path = "scripts/release/bootstrap-entry.mjs";
  if (kind === "wrong-installer") entries.installer.path = entries.bootstrap.path;
  if (kind === "foreign-installer") entries.installer = structuredClone(entries.broker);
  if (kind === "installer-arguments") entries.installer.args = [];
  if (kind === "extra-entry") entries.other = structuredClone(entries.installer);
  await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow(/layout/i);
});

it.each(["host", "bootstrap", "installer"])("retains the executable file guard for managed %s", async role => {
  const fixture = await assemblyFixture();
  const core = fixture.assembly.components.find(component => component.id === "cloudx-core");
  const file = core.files.find(file => file.path === fixture.assembly.entrypoints[role].path);
  expect(file).toBeDefined();
  file.mode = 0o444;
  await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow(/entrypoint.*executable/i);
});

it("requires an inventoried installer file independently of its entry pointer", async () => {
  const fixture = await assemblyFixture();
  const core = fixture.assembly.components.find(component => component.id === "cloudx-core");
  core.files = core.files.filter(file => file.path !== fixture.assembly.entrypoints.installer.path);
  core.installedBytes = core.files.reduce((bytes, file) => bytes + file.size, 0);
  await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow(/entrypoint.*missing/i);
});

it.each([2, 3])("refuses old receipt schema or invented native acquisition with schema %s", async schema => {
  const value = await assemblyFixture();
  value.assembly.schema = schema;
  if (schema === 3) value.assembly.nativeRequirements = [{ module: "scripts/release/foreign.mjs", expression: "file",
    entrypoint: "managed-host-bridge", contract: "cloudx-managed-host-bridge-v2" }];
  await expect(verifyAssemblyArtifacts(value)).rejects.toThrow(/unqualified|native/);
});

it("rejects a false artifact verification result", async () => {
  const fixture = await assemblyFixture();
  const verification = vi
    .spyOn(ArtifactStore.prototype, "verify")
    .mockResolvedValue(false);
  try {
    await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow(
      "did not confirm",
    );
  } finally {
    verification.mockRestore();
  }
});

it.each(["different protocol", "forged implementation", "oversized metadata"])(
  "rejects %s inside a correctly hashed archive",
  async (kind) => {
    const fixture = await assemblyFixture();
    const component = fixture.assembly.components.find(
      ({ id }) => id === "cloudx-web",
    );
    const directory = path.join(fixture.root, component.id);
    const metadataPath = path.join(directory, "runtime-compatibility/web.json");
    const metadata = JSON.parse(await fs.readFile(metadataPath, "utf8"));
    if (kind === "different protocol") metadata.terminalOutputProtocol++;
    if (kind === "forged implementation")
      metadata.implementation[0].digest = `sha256:${"f".repeat(64)}`;
    await fs.writeFile(
      metadataPath,
      kind === "oversized metadata"
        ? " ".repeat(65537)
        : canonicalJson(metadata) + "\n",
    );
    const replacement = await packComponent({
      id: component.id,
      version: component.version,
      directory,
      outputDirectory: fixture.artifactDirectory,
      provenance: component.source.provenance,
      sourceBaseUrl: pathToFileURL(fixture.artifactDirectory + "/").href,
      dependencies: component.dependencies,
    });
    fixture.assembly.components[
      fixture.assembly.components.indexOf(component)
    ] = replacement;
    await fs.unlink(
      path.join(fixture.artifactDirectory, `${component.digest.slice(7)}.tgz`),
    );
    await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow(
      /metadata|file|bound/i,
    );
  },
);

it.each([
  [
    "qualified kind",
    (assembly) => {
      assembly.kind = "qualified";
    },
  ],
  [
    "approval envelope",
    (assembly) => {
      assembly.signature = "not-approval";
    },
  ],
  [
    "missing component",
    (assembly) => {
      assembly.components.pop();
    },
  ],
  [
    "duplicate archive identity",
    (assembly) => {
      assembly.components[1].digest = assembly.components[0].digest;
    },
  ],
  [
    "wrong version",
    (assembly) => {
      assembly.components[1].version = "other";
    },
  ],
  [
    "wrong provenance",
    (assembly) => {
      assembly.components[1].source.provenance = "other";
    },
  ],
  [
    "network source",
    (assembly) => {
      assembly.components[1].source.url = "https://example.invalid/archive.tgz";
    },
  ],
  [
    "missing explicit tar format",
    (assembly) => {
      delete assembly.components[1].source.format;
    },
  ],
  [
    "non-tar format",
    (assembly) => {
      assembly.components[1].source.format = "single-file";
    },
  ],
  [
    "missing dependency edge",
    (assembly) => {
      assembly.components[1].dependencies = [];
    },
  ],
  [
    "wrong entrypoint",
    (assembly) => {
      assembly.entrypoints.cli.path = "other.mjs";
    },
  ],
  [
    "missing executable mode",
    (assembly) => {
      assembly.components[0].files[0].mode = 0o444;
    },
  ],
  [
    "wrong interpreter",
    (assembly) => {
      assembly.components[0].files[0].digest = `sha256:${"f".repeat(64)}`;
    },
  ],
  [
    "duplicate file",
    (assembly) => {
      assembly.components[0].files.push(assembly.components[0].files[0]);
    },
  ],
  [
    "wrong storage total",
    (assembly) => {
      assembly.components[0].installedBytes++;
    },
  ],
  [
    "missing dependency inventory",
    (assembly) => {
      delete assembly.dependencies.core;
    },
  ],
  [
    "wrong dependency file digest",
    (assembly) => {
      assembly.dependencies.core.files[0].digest = `sha256:${"f".repeat(64)}`;
    },
  ],
  [
    "wrong package name",
    (assembly) => {
      assembly.dependencies.core.packages[0].name = "other";
    },
  ],
  [
    "wrong package version",
    (assembly) => {
      assembly.dependencies.core.packages[0].version = "2.0.0";
    },
  ],
  [
    "escaping package root",
    (assembly) => {
      assembly.dependencies.core.packages[0].output = "../outside";
    },
  ],
  [
    "wrong role metadata",
    (assembly) => {
      assembly.entrypoints.web.runtimeMetadata = "other.json";
    },
  ],
])(
  "rejects %s instead of uploading an apparent success",
  async (_label, change) => {
    const fixture = await assemblyFixture();
    change(fixture.assembly);
    await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow();
  },
);

it.each(["missing", "extra", "corrupt", "symlink"])(
  "rejects a %s archive set",
  async (kind) => {
    const fixture = await assemblyFixture();
    const archive = path.join(
      fixture.artifactDirectory,
      `${fixture.assembly.components[0].digest.slice(7)}.tgz`,
    );
    if (kind === "missing") await fs.unlink(archive);
    if (kind === "extra")
      await fs.writeFile(
        path.join(fixture.artifactDirectory, "extra.tgz"),
        "unexpected",
      );
    if (kind === "corrupt") {
      const bytes = await fs.readFile(archive);
      bytes[bytes.length - 1] ^= 1;
      await fs.writeFile(archive, bytes);
    }
    if (kind === "symlink") {
      const target = path.join(
        path.dirname(fixture.artifactDirectory),
        "archive.tgz",
      );
      await fs.rename(archive, target);
      await fs.symlink(target, archive);
    }
    await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow();
  },
);

it.each(["missing package", "duplicate package", "missing package file"])(
  "rejects %s from dependency inventory",
  async (kind) => {
    const fixture = await assemblyFixture();
    const inventory = fixture.assembly.dependencies.core;
    if (kind === "missing package") inventory.packages = [];
    if (kind === "duplicate package")
      inventory.packages.push(inventory.packages[0]);
    if (kind === "missing package file") {
      inventory.files.pop();
      inventory.totalFiles = inventory.files.length;
      inventory.totalBytes = inventory.files.reduce(
        (bytes, file) => bytes + file.size,
        0,
      );
    }
    await expect(verifyAssemblyArtifacts(fixture)).rejects.toThrow(/inventory/);
  },
);

async function sourceFixture(directory) {
  const repository = await temporaryRoot(directory);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repository,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "--initial-branch=main");
  git("config", "user.name", "Assembly fixture");
  git("config", "user.email", "assembly@example.invalid");
  await fs.writeFile(
    path.join(repository, "package-lock.json"),
    '{"lockfileVersion":3,"packages":{}}\n',
  );
  git("add", "package-lock.json");
  git("commit", "-m", "Inert source identity fixture");
  return { repository, commit: git("rev-parse", "HEAD"), git };
}

it("records before dependency installation from the actual copied script and builtin-only helper", async () => {
  const fixture = await sourceFixture("/tmp");
  const copiedVerifier = path.join(
    fixture.repository,
    "scripts/ci/release-assembly.mjs",
  );
  const copiedManifest = path.join(
    fixture.repository,
    "scripts/release/manifest.mjs",
  );
  await fs.mkdir(path.dirname(copiedVerifier), { recursive: true });
  await fs.mkdir(path.dirname(copiedManifest), { recursive: true });
  await fs.copyFile(verifier, copiedVerifier);
  await fs.copyFile(
    fileURLToPath(new URL("../release/manifest.mjs", import.meta.url)),
    copiedManifest,
  );
  fixture.git("add", "scripts");
  fixture.git(
    "commit",
    "-m",
    "Copy exact recorder and builtin manifest helper",
  );
  const commit = fixture.git("rev-parse", "HEAD");
  for (
    let directory = fixture.repository;
    ;
    directory = path.dirname(directory)
  ) {
    await expect(
      fs.lstat(path.join(directory, "node_modules")),
    ).rejects.toHaveProperty("code", "ENOENT");
    if (directory === path.dirname(directory)) break;
  }
  const result = spawnSync(
    process.execPath,
    [copiedVerifier, "record", fixture.repository, commit],
    {
      cwd: fixture.repository,
      env: {
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
        HOME: fixture.repository,
        NODE_OPTIONS: "--max-old-space-size=1536",
        NODE_PATH: "",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GITHUB_SHA: workflow.sha,
        GITHUB_RUN_ID: workflow.runId,
        GITHUB_RUN_ATTEMPT: workflow.runAttempt,
      },
      encoding: "utf8",
      timeout: 15000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    kind: "unqualified-assembly-source",
    commit,
    tree: fixture.git("rev-parse", "HEAD^{tree}"),
    lockDigest: digest(
      await fs.readFile(path.join(fixture.repository, "package-lock.json")),
    ),
    node: {
      version: process.version,
      path: await fs.realpath(process.execPath),
    },
    workflow,
  });
  expect(fixture.git("status", "--porcelain", "--untracked-files=all")).toBe(
    "",
  );
});

it("records the actual clean commit, tree, lockfile, interpreter and distinct workflow identity", async () => {
  const fixture = await sourceFixture();
  const source = await recordAssemblySource(
    fixture.repository,
    fixture.commit,
    workflow,
  );
  expect(source).toMatchObject({
    kind: "unqualified-assembly-source",
    commit: fixture.commit,
    tree: fixture.git("rev-parse", "HEAD^{tree}"),
    lockDigest: digest(
      await fs.readFile(path.join(fixture.repository, "package-lock.json")),
    ),
    node: {
      version: process.version,
      path: await fs.realpath(process.execPath),
    },
    workflow,
  });
  expect(source.node.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
});

it.each([
  "wrong commit",
  "tracked change",
  "untracked source",
  "missing workflow",
])("refuses %s before assembly", async (kind) => {
  const fixture = await sourceFixture();
  if (kind === "tracked change")
    await fs.appendFile(
      path.join(fixture.repository, "package-lock.json"),
      " ",
    );
  if (kind === "untracked source")
    await fs.writeFile(path.join(fixture.repository, "unexpected.mjs"), "");
  await expect(
    recordAssemblySource(
      fixture.repository,
      kind === "wrong commit" ? "f".repeat(40) : fixture.commit,
      kind === "missing workflow" ? {} : workflow,
    ),
  ).rejects.toThrow(/exact/);
});

it.each(["missing", "empty", "malformed", "no-op", "source drift"])(
  "the real verifier command fails on %s producer output",
  async (kind) => {
    const fixture = await sourceFixture();
    const artifactDirectory = path.join(await temporaryRoot(), "output");
    await fs.mkdir(artifactDirectory);
    const source = await recordAssemblySource(
      fixture.repository,
      fixture.commit,
      workflow,
    );
    if (kind === "source drift")
      source.node.digest = `sha256:${"f".repeat(64)}`;
    await fs.writeFile(
      path.join(artifactDirectory, "source.json"),
      canonicalJson(source),
    );
    if (kind !== "missing")
      await fs.writeFile(
        path.join(artifactDirectory, "assembly.json"),
        kind === "empty" ? "" : kind === "malformed" ? "not json" : "{}",
      );
    const result = spawnSync(
      process.execPath,
      [
        verifier,
        "verify",
        fixture.repository,
        fixture.commit,
        artifactDirectory,
      ],
      {
        env: {
          ...process.env,
          GITHUB_SHA: workflow.sha,
          GITHUB_RUN_ID: workflow.runId,
          GITHUB_RUN_ATTEMPT: workflow.runAttempt,
        },
        encoding: "utf8",
        timeout: 15000,
      },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
  },
);

it.each([
  ["source.json", "oversized"],
  ["assembly.json", "oversized"],
  ["source.json", "symlink"],
  ["assembly.json", "symlink"],
  ["source.json", "hardlink"],
  ["assembly.json", "hardlink"],
  ["source.json", "directory"],
  ["assembly.json", "directory"],
  ["source.json", "writable"],
  ["assembly.json", "writable"],
])("the verifier rejects %s as %s before parsing", async (name, kind) => {
  const fixture = await sourceFixture();
  const artifactDirectory = await temporaryRoot();
  const source = await recordAssemblySource(
    fixture.repository,
    fixture.commit,
    workflow,
  );
  await fs.writeFile(
    path.join(artifactDirectory, "source.json"),
    canonicalJson(source),
  );
  await fs.writeFile(path.join(artifactDirectory, "assembly.json"), "{}");
  const file = path.join(artifactDirectory, name);
  if (kind === "oversized")
    await fs.truncate(
      file,
      name === "source.json" ? 65537 : 16 * 1024 * 1024 + 1,
    );
  if (kind === "symlink" || kind === "hardlink") {
    const target = path.join(await temporaryRoot(), name);
    await fs.rename(file, target);
    if (kind === "symlink") await fs.symlink(target, file);
    else await fs.link(target, file);
  }
  if (kind === "directory") {
    await fs.unlink(file);
    await fs.mkdir(file);
  }
  if (kind === "writable") await fs.chmod(file, 0o666);
  const result = spawnSync(
    process.execPath,
    [verifier, "verify", fixture.repository, fixture.commit, artifactDirectory],
    {
      env: {
        ...process.env,
        GITHUB_SHA: workflow.sha,
        GITHUB_RUN_ID: workflow.runId,
        GITHUB_RUN_ATTEMPT: workflow.runAttempt,
      },
      encoding: "utf8",
      timeout: 15000,
    },
  );
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toMatch(/Assembly JSON/);
  expect(result.stdout).toBe("");
});

it("the source recorder is a real standalone command and incomplete commands fail", async () => {
  const fixture = await sourceFixture();
  const result = spawnSync(
    process.execPath,
    [verifier, "record", fixture.repository, fixture.commit],
    {
      env: {
        ...process.env,
        GITHUB_SHA: workflow.sha,
        GITHUB_RUN_ID: workflow.runId,
        GITHUB_RUN_ATTEMPT: workflow.runAttempt,
      },
      encoding: "utf8",
      timeout: 15000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).commit).toBe(fixture.commit);
  const incomplete = spawnSync(process.execPath, [verifier, "verify"], {
    encoding: "utf8",
    timeout: 15000,
  });
  expect(incomplete.status).toBe(1);
  expect(incomplete.stderr).toContain("Usage:");
});

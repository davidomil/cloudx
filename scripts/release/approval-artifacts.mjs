import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ArtifactStore } from "./artifact-store.mjs";
import {
  artifactFilename,
  assert,
  manifestDigest,
  validateManifest,
} from "./manifest.mjs";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";
import { OriginalCredentialProgram } from "./original-credential-program.mjs";

async function archiveIdentity(file, component) {
  const info = await fs.lstat(file, { bigint: true });
  assert(
    (await fs.realpath(file)) === file && info.isFile() && info.nlink === 1n,
    "Approval archives must be canonical singly-linked regular files.",
  );
  assert(
    info.size === BigInt(component.size),
    "Approval archive size does not match its declaration.",
  );
  return [
    info.dev,
    info.ino,
    info.mode,
    info.nlink,
    info.size,
    info.mtimeNs,
    info.ctimeNs,
  ].join(":");
}

async function makeTreeWritable(directory) {
  const info = await fs.lstat(directory);
  assert(
    info.isDirectory() && !info.isSymbolicLink(),
    "Approval verification cleanup requires its owned real directory.",
  );
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory())
      await makeTreeWritable(path.join(directory, entry.name));
}

export async function verifyReleaseArtifacts({ manifest, artifactDirectory }) {
  const approved = validateManifest(manifest, {
    approvedDigest: manifestDigest(manifest),
  });
  assert(
    typeof artifactDirectory === "string" &&
      path.isAbsolute(artifactDirectory) &&
      path.normalize(artifactDirectory) === artifactDirectory &&
      (await fs.realpath(artifactDirectory)) === artifactDirectory &&
      (await fs.lstat(artifactDirectory)).isDirectory(),
    "Approval requires a canonical local artifact directory without links.",
  );
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-approval-artifacts-"),
  );
  const failures = [];
  try {
    const store = new ArtifactStore({ root, allowLocalSources: true });
    const components = [],
      archives = [];
    for (const component of approved.components) {
      const file = path.join(artifactDirectory, artifactFilename(component));
      archives.push({
        file,
        component,
        identity: await archiveIdentity(file, component),
      });
      components.push({
        ...component,
        source: { ...component.source, url: pathToFileURL(file).href },
      });
    }
    await store.admit(components, approved.budgets);
    const attempt = randomUUID();
    for (const component of components)
      await store.install(component, { attempt });
    for (const component of approved.components)
      assert(
        (await store.verify(
          store.componentPath(component.digest),
          component,
        )) === true,
        "Approval artifact verification did not confirm its content.",
      );
    for (const role of ["web", "lifecycle"]) {
      const entry = approved.entrypoints?.[role];
      if (!entry) continue;
      await store.readRuntimeMetadata(approved, role);
      const component = approved.components.find(
        (item) => item.id === entry.componentId,
      );
      await new RuntimeCompatibilityProducer({
        directory: store.componentPath(component.digest),
      }).verify({ role, entrypoint: entry.path });
    }
    for (const provider of ["claude", "codex"])
      if (approved.entrypoints?.[`credential-${provider}`])
        await OriginalCredentialProgram.fromSelection(
          store,
          approved,
          manifestDigest(approved),
          provider,
        );
    for (const { file, component, identity } of archives)
      assert(
        (await archiveIdentity(file, component)) === identity,
        "Approval archive identity changed during verification.",
      );
  } catch (error) {
    failures.push(error);
  }
  try {
    await makeTreeWritable(root);
    await fs.rm(root, { recursive: true });
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      "Release artifact verification and cleanup failed.",
    );
  if (failures.length) throw failures[0];
}

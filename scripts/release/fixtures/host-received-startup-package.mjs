import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ArtifactStore } from "../artifact-store.mjs";
import { ApprovedReleaseCatalog } from "../catalog.mjs";
import { approveRelease, packComponent } from "../pack.mjs";
import { writeRuntimeRoleFixture } from "./runtime-compatibility-source.mjs";

export async function packReceivedHostFixture({
  directory,
  root,
  configurationFile,
}) {
  const source = fileURLToPath(new URL("../", import.meta.url));
  const build = path.join(directory, "host-build");
  const output = path.join(directory, "archives");
  const approved = path.join(directory, "approved");
  for (const target of [build, output, approved, path.join(build, "fixtures")])
    await fs.mkdir(target, { mode: 0o700 });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".mjs") ||
      entry.name.endsWith(".test.mjs")
    )
      continue;
    await fs.copyFile(
      path.join(source, entry.name),
      path.join(build, entry.name),
    );
  }
  await fs.copyFile(
    new URL("./host-received-startup-child.mjs", import.meta.url),
    path.join(build, "fixtures", "host-received-startup-child.mjs"),
  );
  await fs.copyFile(
    new URL("./host-received-startup-observation.mjs", import.meta.url),
    path.join(build, "fixtures", "host-received-startup-observation.mjs"),
  );
  const launcher = "fixtures/existing-node-with-heap-limit";
  assert.ok(!process.execPath.includes("'"));
  await fs.writeFile(
    path.join(build, launcher),
    `#!/bin/sh\nexec '${process.execPath}' --max-old-space-size=1536 "$@"\n`,
    { mode: 0o755 },
  );
  for (const file of [
    "host-entry.mjs",
    "role-bootstrap.mjs",
    "fixtures/host-received-startup-child.mjs",
  ])
    await fs.chmod(path.join(build, file), 0o755);
  const runtimeEntries = {};
  for (const role of ["web", "lifecycle"]) runtimeEntries[role] = await writeRuntimeRoleFixture({ directory: build, role });
  const component = await packComponent({
    id: "native-received-host-source-fixture",
    version: "1",
    directory: build,
    outputDirectory: output,
    sourceBaseUrl: pathToFileURL(output + "/").href,
    provenance:
      "Actual release modules and native received-host test driver; existing interpreter, no runtime-role or manager qualification",
  });
  const store = new ArtifactStore({
    root: path.join(root, "artifacts"),
    allowLocalSources: true,
  });
  const installed = await store.install(component, { attempt: randomUUID() });
  assert.equal(await store.verify(installed, component), true);
  assert.equal((await fs.lstat(installed)).mode & 0o777, 0o555);
  const alternateBuild = path.join(directory, "unselected-observer-build");
  await fs.mkdir(alternateBuild, { mode: 0o700 });
  await fs.copyFile(
    path.join(build, "installation-host.mjs"),
    path.join(alternateBuild, "installation-host.mjs"),
  );
  for (const name of [
    "manifest",
    "installation-lock",
    "artifact-store",
    "systemd-original-placement",
    "role-launches",
  ])
    await fs.writeFile(
      path.join(alternateBuild, `${name}.mjs`),
      `export * from "../${component.digest.slice(7)}/${name}.mjs";\n`,
    );
  const alternate = await packComponent({
    id: "unselected-observer-fixture",
    version: "1",
    directory: alternateBuild,
    outputDirectory: output,
    sourceBaseUrl: pathToFileURL(output + "/").href,
    provenance:
      "Unmodified production host observer in another installed component; reexports retain the selected graph's actual private brands",
    dependencies: [component.id],
  });
  await store.install(alternate, { attempt: randomUUID() });
  assert.equal(
    await store.verify(store.componentPath(alternate.digest), alternate),
    true,
  );
  const entry = { componentId: component.id, path: "role-bootstrap.mjs" };
  const manifest = {
    schema: 2,
    release: "packaged-native-host-observation-source-fixture",
    platform: `${process.platform}-${process.arch}`,
    components: [component, alternate],
    contracts: { lifecycle: 1, broker: 1, state: "source-fixture" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 0,
      fixtureInodes: 0,
      headroomBytes: 0,
      headroomInodes: 0,
    },
    entrypoints: {
      host: { componentId: component.id, path: "host-entry.mjs" },
      bootstrap: {
        componentId: component.id,
        path: "fixtures/host-received-startup-child.mjs",
      },
      node: { componentId: component.id, path: launcher },
      lifecycle: { componentId: component.id, ...runtimeEntries.lifecycle },
      broker: entry,
      web: { componentId: component.id, ...runtimeEntries.web },
    },
    checks: [],
  };
  const keys = generateKeyPairSync("ed25519");
  const approval = await approveRelease({
    manifest,
    artifactDirectory: output,
    keyId: "source-fixture",
    privateKey: keys.privateKey,
    outputDirectory: approved,
  });
  const trustedKeys = {
    "source-fixture": keys.publicKey.export({ type: "spki", format: "pem" }),
  };
  const catalog = new ApprovedReleaseCatalog({
    directory: approved,
    trustedKeys,
  });
  const resolved = await catalog.resolve({ digest: approval.digest });
  assert.deepEqual(resolved.manifest, manifest);
  const configuration = JSON.parse(
    await fs.readFile(configurationFile, "utf8"),
  );
  await fs.writeFile(
    configurationFile,
    JSON.stringify({
      ...configuration,
      trustedKeys,
      approvalDirectory: approved,
    }),
  );
  return {
    manifest: resolved.manifest,
    approvedDigest: resolved.approvedDigest,
    entry: path.join(installed, manifest.entrypoints.bootstrap.path),
    launcher: path.join(installed, launcher),
    installed,
    componentDigest: component.digest,
    installedBytes: component.installedBytes + alternate.installedBytes,
  };
}

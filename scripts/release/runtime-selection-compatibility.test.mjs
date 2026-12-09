import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";
import { canonicalJson, manifestDigest } from "./manifest.mjs";
import { packComponent, approveRelease } from "./pack.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { InstallationOwner } from "./release-owner.mjs";

const roots = [];
async function writable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(directory, entry.name));
}
afterEach(async () => {
  for (const directory of roots.splice(0)) {
    await writable(directory);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-selection-compatibility-"),
  );
  roots.push(root);
  const output = path.join(root, "artifacts"),
    approvals = path.join(root, "approvals");
  for (const directory of [output, approvals])
    await fs.mkdir(directory, { mode: 0o700 });
  const keys = generateKeyPairSync("ed25519");
  const store = new ArtifactStore({
    root: path.join(root, "installed"),
    allowLocalSources: true,
  });
  const journal = new ReleaseJournal(path.join(root, "installation"));
  await journal.initialize();
  const owner = new InstallationOwner({ journal, store });
  const catalog = new ApprovedReleaseCatalog({
    directory: approvals,
    trustedKeys: {
      fixture: keys.publicKey.export({ type: "spki", format: "pem" }),
    },
  });
  const role = async (name, version, marker = "base") => {
    const directory = path.join(root, `${name}-${version}-${marker}`);
    await fs.mkdir(directory, { mode: 0o700 });
    const write = (file, source, mode = 0o644) =>
      fs.writeFile(path.join(directory, file), source, { mode });
    await write(
      "version.mjs",
      `export const terminalOutputProtocol=${version};`,
    );
    await write(
      "identity.mjs",
      'import {terminalOutputProtocol} from "./version.mjs"; export function runtimeIdentity(component,binding){return Object.freeze({terminalOutputProtocol,component,generation:binding.generation});}',
    );
    if (name === "web") {
      await write(
        "runtime.mjs",
        'import {terminalOutputProtocol} from "./version.mjs"; import {runtimeIdentity} from "./identity.mjs"; function readLifecycleIdentity(value){if(value.terminalOutputProtocol!==terminalOutputProtocol)throw new Error("incompatible");return value;} export function buildWebGeneration(options){const identity=runtimeIdentity("web",options);readLifecycleIdentity(options);return identity;}',
      );
      await write(
        "entry.mjs",
        `import {buildWebGeneration} from "./runtime.mjs"; export const marker=${JSON.stringify(marker)}; export async function startReleaseRole(allocation){return await buildWebGeneration(allocation);}`,
        0o755,
      );
    } else {
      await write(
        "runtime.mjs",
        'import {runtimeIdentity} from "./identity.mjs"; export class LifecycleRuntime {constructor(options){this.processIdentity=runtimeIdentity("lifecycle",options);}identity(){return {...this.processIdentity,admission:"passive"};}}',
      );
      await write(
        "entry.mjs",
        'import {LifecycleRuntime} from "./runtime.mjs"; export async function startReleaseRole(allocation){const runtime=new LifecycleRuntime(allocation);return {identity:()=>runtime.identity()};}',
        0o755,
      );
    }
    const metadata = await new RuntimeCompatibilityProducer({
      directory,
    }).generate({ role: name, entrypoint: "entry.mjs" });
    await fs.mkdir(path.join(directory, "runtime-compatibility"));
    await write(
      `runtime-compatibility/${name}.json`,
      canonicalJson(metadata) + "\n",
    );
    return packComponent({
      id: name,
      version: String(version),
      directory,
      outputDirectory: output,
      sourceBaseUrl: pathToFileURL(output + "/").href,
      provenance:
        "Controlled emitted source model, not native runtime qualification",
    });
  };
  const prepare = async (id, components, expectedGeneration) => {
    const manifest = {
      schema: 2,
      release: id,
      platform: `${process.platform}-${process.arch}`,
      components,
      entrypoints: Object.fromEntries(
        components.map((component) => [
          component.id,
          {
            componentId: component.id,
            path: "entry.mjs",
            runtimeMetadata: `runtime-compatibility/${component.id}.json`,
          },
        ]),
      ),
      contracts: { lifecycle: 1, broker: 1, state: "controlled-source-model" },
      capabilities: { models: [], settings: [] },
      budgets: {
        fixtureBytes: 0,
        fixtureInodes: 0,
        headroomBytes: 0,
        headroomInodes: 0,
      },
      checks: [],
    };
    const approval = await approveRelease({
      manifest,
      artifactDirectory: output,
      keyId: "fixture",
      privateKey: keys.privateKey,
      outputDirectory: approvals,
    });
    const approved = await catalog.resolve({ digest: approval.digest });
    for (const component of approved.manifest.components)
      if (!(await store.has(component)))
        await store.install(component, { attempt: randomUUID() });
    await journal.withTransaction((state) => {
      state.operations[id] = {
        id,
        attempt: randomUUID(),
        stage: "ready",
        expectedGeneration,
        manifest: approved.manifest,
        manifestDigest: approved.approvedDigest,
      };
      state.leases[`prepared:${id}`] = {
        id: `prepared:${id}`,
        kind: "prepared",
        components: components.map((component) => component.digest),
        consumer: { operationId: id },
      };
    });
    return { manifest, digest: manifestDigest(manifest) };
  };
  const start = async (version) => {
    const lifecycle = await role("lifecycle", version);
    const web = await role("web", version);
    await prepare("old", [web, lifecycle], 0);
    const selected = await owner.promote({
      operationId: "old",
      expectedGeneration: 0,
    });
    return { lifecycle, web, selected };
  };
  const snapshot = () =>
    journal.readExisting((state) =>
      JSON.parse(
        JSON.stringify({
          active: state.active,
          operations: state.operations,
          leases: state.leases,
          handoffs: state.handoffs,
        }),
      ),
    );
  return { root, owner, journal, store, role, prepare, start, snapshot };
}

it("refuses code-derived web2 over a retained lifecycle1 before changing the usable selection", async () => {
  const original = await fixture();
  const old = await original.start(1);
  const web = await original.role("web", 2, "new");
  await original.prepare("next", [web, old.lifecycle], 1);
  const before = original.snapshot();
  await expect(
    original.owner.promote({ operationId: "next", expectedGeneration: 1 }),
  ).rejects.toThrow(/terminal.output|protocol|incompatible/i);
  expect(original.snapshot()).toEqual(before);
  expect(original.snapshot().operations.next.stage).toBe("ready");
  expect(original.snapshot().leases["prepared:next"]).toBeDefined();
  expect(original.snapshot().leases["previous:next"]).toBeUndefined();
});

it("retains exact original lifecycle provenance for a compatible independent web update", async () => {
  const original = await fixture();
  const old = await original.start(2);
  const web = await original.role("web", 2, "new");
  await original.prepare("next", [web, old.lifecycle], 1);
  const selected = await original.owner.promote({
    operationId: "next",
    expectedGeneration: 1,
  });
  expect(selected.generation).toBe(2);
  expect(selected.runtimes.lifecycle).toEqual(old.selected.runtimes.lifecycle);
  expect(selected.runtimes.web.manifestDigest).not.toBe(
    old.selected.runtimes.web.manifestDigest,
  );
  expect(selected.components).toContain(old.lifecycle.digest);
});

it("checks compatibility before requesting or consuming a lifecycle replacement handoff", async () => {
  const original = await fixture();
  await original.start(1);
  const web = await original.role("web", 3, "new"),
    lifecycle = await original.role("lifecycle", 2, "new");
  await original.prepare("next", [web, lifecycle], 1);
  const before = original.snapshot();
  await expect(
    original.owner.promote({ operationId: "next", expectedGeneration: 1 }),
  ).rejects.toThrow(/terminal.output|protocol|incompatible/i);
  expect(original.snapshot()).toEqual(before);
});

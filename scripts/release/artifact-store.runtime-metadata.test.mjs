import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.mjs";
import { ReleaseJournal, findOperationByDigest } from "./journal.mjs";
import { manifestDigest, runtimeCompatibilityPath } from "./manifest.mjs";
import { packComponent } from "./pack.mjs";
import { assertSelectedRuntimeCompatibility } from "./runtime-compatibility.mjs";

const roots = [];
const attempt = "11111111-1111-4111-8111-111111111111";
const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function writable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(directory, entry.name));
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function readerOnlyRelease({
  protocols = { web: 2, lifecycle: 2 },
  changeMetadata,
  metadataBytes,
  supportBytes,
  dependency = false,
} = {}) {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cx-runtime-metadata-reader-only-"),
  );
  roots.push(root);
  const outputDirectory = path.join(root, "archives");
  await fs.mkdir(outputDirectory);
  const store = new ArtifactStore({
    root: path.join(root, "store"),
    allowLocalSources: true,
  });
  const components = [],
    entrypoints = {},
    metadata = {};
  const pack = async (id, sources, dependencies = []) => {
    const directory = path.join(root, id);
    for (const [name, bytes] of Object.entries(sources)) {
      await fs.mkdir(path.dirname(path.join(directory, name)), {
        recursive: true,
      });
      await fs.writeFile(path.join(directory, name), bytes, {
        mode: name === "entry.mjs" ? 0o555 : 0o444,
      });
    }
    const component = await packComponent({
      id,
      version: "reader-only-1",
      directory,
      outputDirectory,
      sourceBaseUrl: pathToFileURL(outputDirectory + "/").href,
      provenance:
        "Hand-authored reader-only fixture; not producer qualification",
      dependencies,
    });
    components.push(component);
    await store.install(component, { attempt });
    return component;
  };
  if (dependency)
    await pack("helper", { "helper.mjs": "export const helper = true;\n" });
  for (const [role, protocol] of Object.entries(protocols)) {
    const sources = {
      "entry.mjs": `import { protocol } from "./protocol.mjs"; throw new Error("reader must never execute ${role}");\n`,
      "protocol.mjs": `export const protocol = ${protocol};\n`,
    };
    if (supportBytes !== undefined) sources["support.mjs"] = supportBytes;
    const value = {
      schema: 1,
      role,
      entrypoint: "entry.mjs",
      terminalOutputProtocol: protocol,
      implementation: Object.entries(sources).map(([path, bytes]) => ({
        path,
        digest: digest(bytes),
      })),
    };
    changeMetadata?.(value);
    metadata[role] = value;
    sources[runtimeCompatibilityPath(role)] =
      typeof metadataBytes === "function"
        ? metadataBytes(value)
        : (metadataBytes ?? JSON.stringify(value));
    const component = await pack(role, sources, dependency ? ["helper"] : []);
    entrypoints[role] = {
      componentId: component.id,
      path: "entry.mjs",
      runtimeMetadata: runtimeCompatibilityPath(role),
    };
  }
  const manifest = {
    schema: 2,
    release: "reader-only",
    platform: `linux-${process.arch}`,
    components,
    entrypoints,
    contracts: { lifecycle: 1, broker: 1, state: "reader-only" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 0,
      fixtureInodes: 0,
      headroomBytes: 0,
      headroomInodes: 0,
    },
    checks: [],
  };
  return { root, manifest, metadata, store };
}

function runtimeFor(manifest, role, generation = 1) {
  return {
    generation,
    manifestDigest: manifestDigest(manifest),
    componentDigest: manifest.components.find(
      (component) => component.id === manifest.entrypoints[role].componentId,
    ).digest,
  };
}

function stateFor(...manifests) {
  return {
    operations: Object.fromEntries(
      manifests.map((manifest, index) => [
        String(index),
        { manifest, manifestDigest: manifestDigest(manifest), stage: "ready" },
      ]),
    ),
    active: null,
    leases: {},
    handoffs: {},
  };
}

function metadataFile(fixture, role = "web") {
  const component = fixture.manifest.components.find(
    (component) => component.id === role,
  );
  return path.join(
    fixture.store.componentPath(component.digest),
    runtimeCompatibilityPath(role),
  );
}

it("reads immutable metadata bound to actual packed schema-2 files without executing them", async () => {
  const fixture = await readerOnlyRelease({ dependency: true });
  const receiptFile = path.join(
    path.dirname(path.dirname(metadataFile(fixture))),
    ".receipt.json",
  );
  const receipt = await fs.readFile(receiptFile);
  for (const role of ["web", "lifecycle"]) {
    const value = await fixture.store.readRuntimeMetadata(
      fixture.manifest,
      role,
    );
    expect(value).toEqual(fixture.metadata[role]);
    expect(Object.isFrozen(value.implementation[0])).toBe(true);
    for (const reference of value.implementation) {
      const component = fixture.manifest.components.find(
        (component) => component.id === role,
      );
      expect(
        digest(
          await fs.readFile(
            path.join(
              fixture.store.componentPath(component.digest),
              reference.path,
            ),
          ),
        ),
      ).toBe(reference.digest);
    }
  }
  expect(await fs.readFile(receiptFile)).toEqual(receipt);
});

it("verifies actual implementation bytes across several bounded read chunks", async () => {
  const fixture = await readerOnlyRelease({
    supportBytes: `export const padding = ${JSON.stringify("x".repeat(128 * 1024))};\n`,
  });
  expect(
    await fixture.store.readRuntimeMetadata(fixture.manifest, "web"),
  ).toEqual(fixture.metadata.web);
});

it.each([
  "metadata",
  "implementation",
  "dependency",
  "metadata writable",
  "metadata executable",
  "metadata privileged",
  "metadata hardlink",
  "metadata symlink",
  "metadata fifo",
  "metadata directory",
  "parent symlink",
  "missing closure",
])("refuses %s tampering in a packed role closure", async (tamper) => {
  const fixture = await readerOnlyRelease({ dependency: true });
  const metadata = metadataFile(fixture);
  const component = fixture.manifest.components.find(
    (component) =>
      component.id ===
      (tamper === "dependency" || tamper === "missing closure"
        ? "helper"
        : "web"),
  );
  const directory = fixture.store.componentPath(component.digest);
  const file =
    tamper === "implementation"
      ? path.join(directory, "protocol.mjs")
      : tamper === "dependency"
        ? path.join(directory, "helper.mjs")
        : metadata;
  await writable(directory);
  if (["metadata", "implementation", "dependency"].includes(tamper)) {
    await fs.chmod(file, 0o600);
    await fs.writeFile(
      file,
      tamper === "metadata"
        ? JSON.stringify({ ...fixture.metadata.web, terminalOutputProtocol: 3 })
        : "changed code",
    );
    await fs.chmod(file, 0o444);
  }
  if (tamper === "metadata writable") await fs.chmod(metadata, 0o644);
  if (tamper === "metadata executable") await fs.chmod(metadata, 0o555);
  if (tamper === "metadata privileged") await fs.chmod(metadata, 0o4444);
  if (tamper === "metadata hardlink")
    await fs.link(metadata, path.join(fixture.root, "hardlink"));
  if (tamper === "metadata symlink") {
    const outside = path.join(fixture.root, "outside.json");
    await fs.rename(metadata, outside);
    await fs.symlink(outside, metadata);
  }
  if (tamper === "metadata fifo" || tamper === "metadata directory") {
    await fs.unlink(metadata);
    if (tamper === "metadata fifo")
      await promisify(execFile)("mkfifo", [metadata]);
    else await fs.mkdir(metadata);
  }
  if (tamper === "parent symlink") {
    const outside = path.join(fixture.root, "metadata-directory");
    await fs.rename(path.dirname(metadata), outside);
    await fs.symlink(outside, path.dirname(metadata));
  }
  if (tamper === "missing closure") await fs.rm(directory, { recursive: true });
  await expect(
    fixture.store.readRuntimeMetadata(fixture.manifest, "web"),
  ).rejects.toThrow();
});

it.each([
  ["malformed JSON", { metadataBytes: "{" }],
  ["empty metadata", { metadataBytes: "" }],
  ["oversized metadata", { metadataBytes: " ".repeat(64 * 1024 + 1) }],
  [
    "extra field",
    {
      changeMetadata: (value) => {
        value.generated = true;
      },
    },
  ],
  [
    "wrong entrypoint",
    {
      changeMetadata: (value) => {
        value.entrypoint = "protocol.mjs";
      },
    },
  ],
  [
    "wrong role",
    {
      changeMetadata: (value) => {
        value.role = "host";
      },
    },
  ],
  [
    "wrong implementation hash",
    {
      changeMetadata: (value) => {
        value.implementation[0].digest = digest("not the archived code");
      },
    },
  ],
  [
    "other component's file",
    {
      dependency: true,
      changeMetadata: (value) => {
        value.implementation.splice(1, 0, {
          path: "helper.mjs",
          digest: digest("export const helper = true;\n"),
        });
      },
    },
  ],
  [
    "self-reference",
    {
      changeMetadata: (value) => {
        value.implementation.push({
          path: runtimeCompatibilityPath(value.role),
          digest: digest("impossible fixed point"),
        });
      },
    },
  ],
])("refuses exactly packed but invalid reader-only %s", async (_, options) => {
  const fixture = await readerOnlyRelease(options);
  await expect(
    fixture.store.readRuntimeMetadata(fixture.manifest, "web"),
  ).rejects.toThrow();
});

it("accepts exactly 64 KiB but rejects invalid UTF-8 even when its bytes were exactly packed", async () => {
  const bounded = await readerOnlyRelease({
    metadataBytes: (value) => JSON.stringify(value).padEnd(64 * 1024),
  });
  expect(
    await bounded.store.readRuntimeMetadata(bounded.manifest, "web"),
  ).toEqual(bounded.metadata.web);
  const invalid = await readerOnlyRelease({
    metadataBytes: (value) =>
      Buffer.concat([Buffer.from(JSON.stringify(value)), Buffer.from([0xff])]),
  });
  await expect(
    invalid.store.readRuntimeMetadata(invalid.manifest, "web"),
  ).rejects.toThrow();
});

it.each(["legacy schema", "wrong pointer", "missing pointer", "wrong role"])(
  "validates the manifest before accessing files: %s",
  async (field) => {
    const fixture = await readerOnlyRelease();
    if (field === "legacy schema") fixture.manifest.schema = 1;
    if (field === "wrong pointer")
      fixture.manifest.entrypoints.web.runtimeMetadata =
        runtimeCompatibilityPath("lifecycle");
    if (field === "missing pointer")
      delete fixture.manifest.entrypoints.web.runtimeMetadata;
    const opened = vi.spyOn(fs, "open");
    await expect(
      fixture.store.readRuntimeMetadata(
        fixture.manifest,
        field === "wrong role" ? "host" : "web",
      ),
    ).rejects.toThrow();
    expect(opened).not.toHaveBeenCalled();
  },
);

it("uses nonblocking no-follow reads and rejects replacement between descriptor and path checks", async () => {
  const fixture = await readerOnlyRelease();
  const metadata = metadataFile(fixture);
  const originalOpen = fs.open.bind(fs);
  let replaced = false;
  const opened = vi
    .spyOn(fs, "open")
    .mockImplementation(async (file, flags, ...args) => {
      const handle = await originalOpen(file, flags, ...args);
      if (file === metadata) {
        expect(flags & constants.O_NOFOLLOW).not.toBe(0);
        expect(flags & constants.O_NONBLOCK).not.toBe(0);
        if (!replaced) {
          replaced = true;
          await fs.chmod(path.dirname(metadata), 0o700);
          await fs.rename(
            metadata,
            path.join(fixture.root, "replaced-metadata.json"),
          );
          await fs.writeFile(metadata, JSON.stringify(fixture.metadata.web), {
            mode: 0o444,
          });
        }
      }
      return handle;
    });
  await expect(
    fixture.store.readRuntimeMetadata(fixture.manifest, "web"),
  ).rejects.toThrow(/identity|changed|stable|link/i);
  expect(replaced).toBe(true);
  expect(opened).toHaveBeenCalled();
});

it("refuses growth during a read even when the original declared prefix still matches", async () => {
  const fixture = await readerOnlyRelease();
  const metadata = metadataFile(fixture);
  const originalOpen = fs.open.bind(fs);
  let changed = false;
  vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
    const handle = await originalOpen(file, ...args);
    if (file === metadata) {
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        if (!changed) {
          changed = true;
          await fs.chmod(metadata, 0o600);
          await fs.appendFile(metadata, " ");
          await fs.chmod(metadata, 0o444);
        }
        return result;
      };
    }
    return handle;
  });
  await expect(
    fixture.store.readRuntimeMetadata(fixture.manifest, "web"),
  ).rejects.toThrow();
  expect(changed).toBe(true);
});

it.each([
  "replacement",
  "truncation",
  "same-byte rewrite",
  "hardlink",
  "symlink",
  "fifo",
])(
  "refuses %s after closure verification, during the separate metadata read",
  async (change) => {
    const fixture = await readerOnlyRelease();
    const metadata = metadataFile(fixture);
    const verify = fixture.store.verify.bind(fixture.store);
    let closureVerified = false;
    fixture.store.verify = async (...args) => {
      const result = await verify(...args);
      closureVerified = true;
      return result;
    };
    const originalOpen = fs.open.bind(fs);
    let changed = false;
    vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
      if (file !== metadata || !closureVerified)
        return originalOpen(file, ...args);
      if (change === "symlink" || change === "fifo") {
        changed = true;
        await fs.chmod(path.dirname(metadata), 0o700);
        await fs.rename(metadata, path.join(fixture.root, "before-final-read"));
        if (change === "symlink")
          await fs.symlink(
            path.join(fixture.root, "before-final-read"),
            metadata,
          );
        else await promisify(execFile)("mkfifo", [metadata]);
        return originalOpen(file, ...args);
      }
      const handle = await originalOpen(file, ...args);
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        if (!changed) {
          changed = true;
          if (change === "replacement") {
            await fs.chmod(path.dirname(metadata), 0o700);
            await fs.rename(
              metadata,
              path.join(fixture.root, "before-replacement"),
            );
            await fs.writeFile(metadata, JSON.stringify(fixture.metadata.web), {
              mode: 0o444,
            });
          } else if (change === "hardlink") {
            await fs.link(
              metadata,
              path.join(fixture.root, "after-verification-link"),
            );
          } else {
            await fs.chmod(metadata, 0o600);
            await fs.writeFile(
              metadata,
              change === "truncation"
                ? "{}"
                : JSON.stringify(fixture.metadata.web),
            );
            await fs.chmod(metadata, 0o444);
          }
        }
        return result;
      };
      return handle;
    });
    await expect(
      fixture.store.readRuntimeMetadata(fixture.manifest, "web"),
    ).rejects.toThrow();
    expect(changed).toBe(true);
  },
);

it("checks equal proposed roles without changing selection, leases or handoffs", async () => {
  const fixture = await readerOnlyRelease();
  const state = stateFor(fixture.manifest);
  const runtimes = {
    web: runtimeFor(fixture.manifest, "web"),
    lifecycle: runtimeFor(fixture.manifest, "lifecycle"),
  };
  const before = structuredClone({ state, runtimes });
  await expect(
    assertSelectedRuntimeCompatibility({
      state,
      runtimes,
      store: fixture.store,
    }),
  ).resolves.toBeUndefined();
  expect({ state, runtimes }).toEqual(before);
});

it.each([true, false])(
  "compares the retained lifecycle's own origin, compatible=%s",
  async (compatible) => {
    const previous = await readerOnlyRelease({
      protocols: { lifecycle: compatible ? 2 : 1 },
    });
    const candidate = await readerOnlyRelease();
    if (!(await candidate.store.has(previous.manifest.components[0])))
      await candidate.store.install(previous.manifest.components[0], {
        attempt,
      });
    const state = stateFor(previous.manifest, candidate.manifest);
    const runtimes = {
      web: runtimeFor(candidate.manifest, "web", 2),
      lifecycle: runtimeFor(previous.manifest, "lifecycle"),
    };
    state.active = { runtimes: structuredClone(runtimes) };
    const before = structuredClone({ state, runtimes });
    const check = assertSelectedRuntimeCompatibility({
      state,
      runtimes,
      store: candidate.store,
    });
    if (compatible) await expect(check).resolves.toBeUndefined();
    else await expect(check).rejects.toThrow(/terminal|protocol|compatib/i);
    expect({ state, runtimes }).toEqual(before);
  },
);

it.each([
  "missing origin",
  "wrong component",
  "mutated origin",
  "unprepared origin",
  "web without lifecycle",
])("refuses %s without changing state", async (field) => {
  const fixture = await readerOnlyRelease();
  const state = stateFor(fixture.manifest);
  const runtimes = {
    web: runtimeFor(fixture.manifest, "web"),
    lifecycle: runtimeFor(fixture.manifest, "lifecycle"),
  };
  if (field === "missing origin")
    runtimes.lifecycle.manifestDigest = digest("unknown manifest");
  if (field === "wrong component")
    runtimes.lifecycle.componentDigest = runtimes.web.componentDigest;
  if (field === "mutated origin")
    fixture.manifest.release = "changed after archival";
  if (field === "unprepared origin") state.operations[0].stage = "failed";
  if (field === "web without lifecycle") delete runtimes.lifecycle;
  const before = structuredClone({ state, runtimes });
  await expect(
    assertSelectedRuntimeCompatibility({
      state,
      runtimes,
      store: fixture.store,
    }),
  ).rejects.toThrow();
  expect({ state, runtimes }).toEqual(before);
});

it("does no lookup when neither role is proposed but still authenticates lifecycle-only metadata", async () => {
  await expect(
    assertSelectedRuntimeCompatibility({
      state: {},
      runtimes: { host: {} },
      store: {},
    }),
  ).resolves.toBeUndefined();
  const fixture = await readerOnlyRelease({ protocols: { lifecycle: 2 } });
  const input = {
    state: stateFor(fixture.manifest),
    runtimes: { lifecycle: runtimeFor(fixture.manifest, "lifecycle") },
    store: fixture.store,
  };
  await expect(
    assertSelectedRuntimeCompatibility(input),
  ).resolves.toBeUndefined();
  await fs.chmod(metadataFile(fixture, "lifecycle"), 0o644);
  await expect(assertSelectedRuntimeCompatibility(input)).rejects.toThrow();
});

it("uses the real indexed manifest archive after its original operation is removed", async () => {
  const fixture = await readerOnlyRelease();
  const journal = new ReleaseJournal(path.join(fixture.root, "journal"));
  const archivedDigest = manifestDigest(fixture.manifest);
  await journal.withTransaction((state) => {
    state.operations.original = {
      id: "original",
      attempt,
      manifest: fixture.manifest,
      manifestDigest: archivedDigest,
      stage: "ready",
    };
  });
  await journal.withTransaction((state) => {
    delete state.operations.original;
  });
  await journal.withTransaction(async (state) => {
    expect(Object.keys(state.operations)).toEqual([]);
    expect(findOperationByDigest(state, archivedDigest).manifest).toEqual(
      fixture.manifest,
    );
    await assertSelectedRuntimeCompatibility({
      state,
      runtimes: {
        web: runtimeFor(fixture.manifest, "web"),
        lifecycle: runtimeFor(fixture.manifest, "lifecycle"),
      },
      store: fixture.store,
    });
  });
});

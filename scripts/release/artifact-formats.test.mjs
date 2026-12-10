import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.mjs";
import { verifyReleaseArtifacts } from "./approval-artifacts.mjs";
import { manifestDigest, validateManifest } from "./manifest.mjs";
import { packComponent } from "./pack.mjs";
import { NativeArtifactProducer } from "./native-artifact-producer.mjs";

const roots = [];
const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const budgets = {
  fixtureBytes: 0,
  fixtureInodes: 0,
  headroomBytes: 0,
  headroomInodes: 0,
};

async function remove(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await remove(path.join(directory, entry.name));
  await fs.rm(directory, { recursive: true, force: true });
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await remove(root);
});

async function fixture(
  bytes = Buffer.from("inert standalone bytes; never execute\n"),
) {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-artifact-format-"),
  );
  roots.push(root);
  const artifactDirectory = path.join(root, "artifacts");
  await fs.mkdir(artifactDirectory);
  const identity = digest(bytes);
  const file = path.join(artifactDirectory, `${identity.slice(7)}.bin`);
  await fs.writeFile(file, bytes, { mode: 0o600 });
  const component = {
    id: "inert-native-input",
    version: "fixture-only",
    digest: identity,
    size: bytes.length,
    installedBytes: bytes.length,
    inodes: 4,
    source: {
      format: "single-file",
      url: pathToFileURL(file).href,
      provenance: "inert bytes, not vendor qualification",
    },
    dependencies: [],
    files: [
      {
        path: "bin/program",
        digest: identity,
        size: bytes.length,
        mode: 0o555,
      },
    ],
  };
  const manifest = {
    schema: 3,
    release: "fixture-only",
    platform: `linux-${process.arch}`,
    components: [component],
    contracts: { lifecycle: 1, broker: 1, state: "fixture" },
    capabilities: { models: [], settings: [] },
    budgets,
    checks: [],
  };
  const store = new ArtifactStore({
    root: path.join(root, "store"),
    allowLocalSources: true,
  });
  return { root, artifactDirectory, file, bytes, component, manifest, store };
}

it("requires schema3 and explicit source formats, without defaults", async () => {
  const state = await fixture();
  expect(
    validateManifest(state.manifest, {
      approvedDigest: manifestDigest(state.manifest),
    }),
  ).toEqual(state.manifest);
  for (const change of [
    (value) => {
      value.schema = 2;
    },
    (value) => {
      delete value.components[0].source.format;
    },
    (value) => {
      value.components[0].source.format = "auto";
    },
  ]) {
    const changed = structuredClone(state.manifest);
    change(changed);
    expect(() =>
      validateManifest(changed, { approvedDigest: manifestDigest(changed) }),
    ).toThrow();
  }
});

it("streams raw bytes directly into one private installed file without changing its original", async () => {
  const state = await fixture(Buffer.alloc(65 * 1024 * 1024 + 17, 137));
  const original = await fs.stat(state.file, { bigint: true });
  const readFile = vi.spyOn(fs, "readFile");
  const download = vi.spyOn(state.store, "download");
  const directory = await state.store.install(state.component, {
    attempt: randomUUID(),
  });
  expect(download).toHaveBeenCalledTimes(1);
  expect(download.mock.calls[0][0]).toEqual(state.component);
  expect(path.relative(state.store.staging, download.mock.calls[0][1])).toMatch(
    /^component-[a-f0-9-]{36}-[A-Za-z0-9]{6}\/unpacked\/bin\/program$/,
  );
  expect(await state.store.verify(directory, state.component)).toBe(true);
  expect(readFile).not.toHaveBeenCalled();
  expect((await fs.readdir(directory)).sort()).toEqual([
    ".receipt.json",
    "bin",
  ]);
  expect(await fs.readdir(path.join(directory, "bin"))).toEqual(["program"]);
  expect(
    (await fs.stat(path.join(directory, "bin/program"))).mode & 0o777,
  ).toBe(0o555);
  expect(
    (await fs.readFile(path.join(directory, "bin/program"))).equals(
      state.bytes,
    ),
  ).toBe(true);
  expect((await fs.readFile(state.file)).equals(state.bytes)).toBe(true);
  expect(await fs.stat(state.file, { bigint: true })).toMatchObject({
    ino: original.ino,
    size: original.size,
    mode: original.mode,
    mtimeNs: original.mtimeNs,
    ctimeNs: original.ctimeNs,
  });
  expect(await fs.readdir(state.store.staging)).toEqual([]);
});

it.each([
  "extra-file",
  "digest",
  "size",
  "installedBytes",
  "inodes",
  "path",
  "mode",
  "format",
])(
  "rejects a malformed single-file %s before admitting or downloading",
  async (field) => {
    const state = await fixture();
    const component = structuredClone(state.component);
    if (field === "extra-file")
      component.files.push({ ...component.files[0], path: "extra" });
    if (field === "digest")
      component.files[0].digest = `sha256:${"0".repeat(64)}`;
    if (field === "size") component.files[0].size++;
    if (field === "installedBytes") component.installedBytes++;
    if (field === "inodes") component.inodes--;
    if (field === "path") component.files[0].path = "../outside";
    if (field === "mode") component.files[0].mode = 0o777;
    if (field === "format") delete component.source.format;
    const download = vi.spyOn(state.store, "download");
    await expect(state.store.admit([component], budgets)).rejects.toThrow();
    await expect(
      state.store.install(component, { attempt: randomUUID() }),
    ).rejects.toThrow();
    await expect(state.store.verify(state.root, component)).rejects.toThrow();
    expect(download).not.toHaveBeenCalled();
  },
);

it.each(["corruption", "truncation", "growth"])(
  "rejects real raw %s and retains the failed attempt",
  async (field) => {
    const state = await fixture();
    const bytes = Buffer.from(state.bytes);
    bytes[0] ^= 1;
    await fs.writeFile(
      state.file,
      field === "corruption"
        ? bytes
        : field === "truncation"
          ? bytes.subarray(1)
          : Buffer.concat([bytes, bytes]),
    );
    const attempt = randomUUID();
    await expect(
      state.store.install(state.component, { attempt }),
    ).rejects.toThrow(/digest|size/);
    await expect(
      fs.lstat(state.store.componentPath(state.component.digest)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(state.store.staging)).toEqual([
      expect.stringMatching(new RegExp(`^component-${attempt}-`)),
    ]);
  },
);

it("does not sniff raw bytes as tar or fall back after a wrong explicit format", async () => {
  const state = await fixture();
  state.component.source.format = "tar";
  await expect(
    state.store.install(state.component, { attempt: randomUUID() }),
  ).rejects.toThrow();
  await expect(
    fs.lstat(state.store.componentPath(state.component.digest)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("packs explicit tar and verifies a mixed local tar/raw release without signing or networking", async () => {
  const state = await fixture();
  const input = structuredClone(state.component);
  state.manifest.components[0] = await new NativeArtifactProducer({
    artifactDirectory: state.artifactDirectory,
  }).produceSingleFile({
    id: input.id,
    version: input.version,
    path: input.files[0].path,
    mode: input.files[0].mode,
    pin: Object.freeze({
      digest: input.digest,
      size: input.size,
      url: "https://inert-vendor.invalid/pinned/program",
      provenance: input.source.provenance,
    }),
  });
  const source = path.join(state.root, "tar-source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "data"), "inert tar bytes");
  const component = await packComponent({
    id: "inert-tar",
    version: "fixture",
    directory: source,
    outputDirectory: state.artifactDirectory,
    sourceBaseUrl: pathToFileURL(state.artifactDirectory + "/").href,
    provenance: "inert fixture",
  });
  expect(component.source.format).toBe("tar");
  state.manifest.components.push(component);
  const original = await fs.stat(state.file, { bigint: true });
  const fetch = vi.fn(() => {
    throw new Error("network prohibited");
  });
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(verifyReleaseArtifacts(state)).resolves.toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(await fs.stat(state.file, { bigint: true })).toMatchObject({
    ino: original.ino,
    size: original.size,
    mode: original.mode,
    mtimeNs: original.mtimeNs,
    ctimeNs: original.ctimeNs,
  });
});

it("uses only the exact format-selected local filename", async () => {
  const state = await fixture();
  await fs.rename(state.file, state.file.replace(/\.bin$/, ".tgz"));
  await expect(verifyReleaseArtifacts(state)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("refuses a false store verification result during local approval verification", async () => {
  const state = await fixture();
  const verify = ArtifactStore.prototype.verify;
  vi.spyOn(ArtifactStore.prototype, "verify").mockImplementation(
    async function (directory, component) {
      if (directory === this.componentPath(component.digest)) return false;
      return verify.call(this, directory, component);
    },
  );
  await expect(verifyReleaseArtifacts(state)).rejects.toThrow();
});

it("does not reserve a second raw transport copy during admission", async () => {
  const state = await fixture();
  vi.spyOn(state.store, "capacity").mockResolvedValue({
    device: "inert",
    availableBytes: 1e9,
    availableInodes: 1000,
  });
  const raw = await state.store.admit([state.component], budgets);
  const tar = structuredClone(state.component);
  tar.source.format = "tar";
  const packed = await state.store.admit([tar], budgets);
  expect(
    packed.filesystems[0].requiredBytes - raw.filesystems[0].requiredBytes,
  ).toBe(state.component.size);
  expect(
    packed.filesystems[0].requiredInodes - raw.filesystems[0].requiredInodes,
  ).toBe(1);
});

it.each(["bytes", "mode", "extra", "missing", "receipt"])(
  "rejects genuine installed raw %s tampering",
  async (field) => {
    const state = await fixture();
    const directory = await state.store.install(state.component, {
      attempt: randomUUID(),
    });
    const file = path.join(directory, "bin/program");
    if (field === "bytes") {
      await fs.chmod(file, 0o755);
      await fs.writeFile(file, Buffer.alloc(state.bytes.length));
      await fs.chmod(file, 0o555);
    }
    if (field === "mode") await fs.chmod(file, 0o444);
    if (field === "extra") {
      await fs.chmod(directory, 0o700);
      await fs.writeFile(path.join(directory, "extra"), "undeclared");
    }
    if (field === "missing") {
      await fs.chmod(path.dirname(file), 0o700);
      await fs.unlink(file);
    }
    if (field === "receipt") {
      const receipt = path.join(directory, ".receipt.json");
      await fs.chmod(receipt, 0o600);
      await fs.writeFile(receipt, "{}");
    }
    await expect(
      state.store.verify(directory, state.component),
    ).rejects.toThrow();
  },
);

it.each(["symlink", "hardlink"])(
  "rejects a genuine linked %s raw source",
  async (field) => {
    const state = await fixture();
    const real = path.join(state.root, "real-source");
    if (field === "symlink") {
      await fs.rename(state.file, real);
      await fs.symlink(real, state.file);
    } else await fs.link(state.file, real);
    await expect(
      state.store.install(state.component, { attempt: randomUUID() }),
    ).rejects.toThrow(/link|regular/);
    expect((await fs.readFile(real)).equals(state.bytes)).toBe(true);
  },
);

it("retains the original partial bytes and error if a materialization write outcome is unknown", async () => {
  const state = await fixture();
  const failure = Object.assign(
    new Error("inert simulated write uncertainty"),
    { code: "EIO" },
  );
  vi.spyOn(state.store, "download").mockImplementation(
    async (component, destination) => {
      await fs.writeFile(destination, state.bytes.subarray(0, 4), {
        flag: "wx",
        mode: 0o600,
      });
      throw failure;
    },
  );
  const attempt = randomUUID();
  await expect(state.store.install(state.component, { attempt })).rejects.toBe(
    failure,
  );
  const stages = await fs.readdir(state.store.staging);
  expect(stages).toEqual([
    expect.stringMatching(new RegExp(`^component-${attempt}-`)),
  ]);
  expect(
    await fs.readFile(
      path.join(state.store.staging, stages[0], "unpacked/bin/program"),
    ),
  ).toEqual(state.bytes.subarray(0, 4));
});

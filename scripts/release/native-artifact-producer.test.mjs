import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-native-producer-"),
  );
  roots.push(root);
  const bytes = Buffer.from(
    "inert binary-shaped transport input, never execute\n",
  );
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const file = path.join(root, `${digest.slice(7)}.bin`);
  await fs.writeFile(file, bytes, { mode: 0o600 });
  const options = {
    id: "inert-vendor",
    version: "pinned-fixture",
    path: "bin/vendor",
    mode: 0o555,
    pin: {
      digest,
      size: bytes.length,
      url: "https://vendor.example.invalid/releases/pinned-fixture/linux-x64/program",
      provenance:
        "inert pin; no claim of vendor authenticity or native qualification",
    },
  };
  const { NativeArtifactProducer } =
    await import("./native-artifact-producer.mjs");
  return {
    root,
    file,
    bytes,
    options,
    producer: new NativeArtifactProducer({ artifactDirectory: root }),
  };
}

it("derives a real single-file descriptor only from exact pinned local bytes without copies", async () => {
  const state = await fixture();
  const before = await fs.stat(state.file, { bigint: true });
  const result = await state.producer.produceSingleFile(state.options);
  expect(result).toEqual({
    id: state.options.id,
    version: state.options.version,
    digest: state.options.pin.digest,
    size: state.bytes.length,
    installedBytes: state.bytes.length,
    inodes: 4,
    source: {
      format: "single-file",
      url: state.options.pin.url,
      provenance: state.options.pin.provenance,
    },
    dependencies: [],
    files: [
      {
        path: "bin/vendor",
        digest: state.options.pin.digest,
        size: state.bytes.length,
        mode: 0o555,
      },
    ],
  });
  expect(await fs.readdir(state.root)).toEqual([path.basename(state.file)]);
  expect(await fs.readFile(state.file)).toEqual(state.bytes);
  expect(await fs.stat(state.file, { bigint: true })).toMatchObject({
    ino: before.ino,
    size: before.size,
    mode: before.mode,
    mtimeNs: before.mtimeNs,
    ctimeNs: before.ctimeNs,
  });
});

it("captures the pin before asynchronous observation instead of following caller mutations", async () => {
  const state = await fixture();
  const original = structuredClone(state.options);
  const producing = state.producer.produceSingleFile(state.options);
  state.options.pin.digest = `sha256:${"0".repeat(64)}`;
  state.options.pin.size++;
  state.options.pin.url = "https://other.invalid/replaced";
  const component = await producing;
  expect(component.digest).toBe(original.pin.digest);
  expect(component.size).toBe(original.pin.size);
  expect(component.source.url).toBe(original.pin.url);
});

it.each([
  "corruption",
  "size",
  "symlink",
  "hardlink",
  "missing",
  "approved-flag",
  "source-url",
  "path",
])(
  "rejects a %s pinned input instead of emitting a descriptor",
  async (field) => {
    const state = await fixture();
    if (field === "corruption") {
      const bytes = Buffer.from(state.bytes);
      bytes[0] ^= 1;
      await fs.writeFile(state.file, bytes);
    }
    if (field === "size") state.options.pin.size++;
    if (field === "symlink") {
      await fs.rename(state.file, path.join(state.root, "real"));
      await fs.symlink("real", state.file);
    }
    if (field === "hardlink")
      await fs.link(state.file, path.join(state.root, "linked"));
    if (field === "missing") await fs.unlink(state.file);
    if (field === "approved-flag") state.options.pin.approved = true;
    if (field === "source-url")
      state.options.pin.url = "file:///unapproved-native-source";
    if (field === "path") state.options.path = "../escape";
    await expect(
      state.producer.produceSingleFile(state.options),
    ).rejects.toThrow();
  },
);

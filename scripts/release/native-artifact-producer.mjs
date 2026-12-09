import fs from "node:fs/promises";
import path from "node:path";
import { hashFile } from "./artifact-file.mjs";
import {
  artifactFilename,
  assert,
  digestPattern,
  relativePath,
  validateComponentSource,
} from "./manifest.mjs";

const identifier = (value) =>
  typeof value === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) &&
  !["__proto__", "constructor", "prototype"].includes(value);
const text = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= 4096;

export class NativeArtifactProducer {
  constructor({ artifactDirectory }) {
    this.artifactDirectory = artifactDirectory;
  }

  async produceSingleFile({
    id,
    version,
    pin,
    path: destination,
    mode,
    dependencies = [],
  }) {
    const artifactDirectory = this.artifactDirectory;
    assert(
      identifier(id) &&
        text(version) &&
        relativePath(destination) &&
        destination !== ".receipt.json" &&
        [0o444, 0o555].includes(mode) &&
        Array.isArray(dependencies) &&
        dependencies.every(identifier) &&
        dependencies.length <= 256 &&
        new Set(dependencies).size === dependencies.length &&
        !dependencies.includes(id),
      "Invalid pinned component descriptor inputs.",
    );
    assert(
      pin &&
        Object.getPrototypeOf(pin) === Object.prototype &&
        Object.keys(pin).sort().join() === "digest,provenance,size,url" &&
        digestPattern.test(pin.digest) &&
        Number.isSafeInteger(pin.size) &&
        pin.size > 0 &&
        text(pin.provenance) &&
        text(pin.url),
      "An explicit digest, size, source URL and provenance pin is required; approval flags are not inputs.",
    );
    const source = new URL(pin.url);
    assert(
      source.protocol === "https:" &&
        !source.username &&
        !source.password &&
        !source.hash,
      "Pinned native inputs require their explicit HTTPS vendor source.",
    );
    const component = {
      id,
      version,
      digest: pin.digest,
      size: pin.size,
      installedBytes: pin.size,
      inodes: destination.split("/").length + 2,
      source: {
        format: "single-file",
        url: source.href,
        provenance: pin.provenance,
      },
      dependencies: [...dependencies],
      files: [{ path: destination, digest: pin.digest, size: pin.size, mode }],
    };
    validateComponentSource(component);
    assert(
      typeof artifactDirectory === "string" &&
        path.isAbsolute(artifactDirectory) &&
        path.normalize(artifactDirectory) === artifactDirectory &&
        (await fs.realpath(artifactDirectory)) === artifactDirectory,
      "Pinned input artifacts require a canonical directory without links.",
    );
    const directory = await fs.lstat(artifactDirectory);
    assert(
      directory.isDirectory() && directory.uid === process.getuid(),
      "Pinned input artifact directory must be owned.",
    );
    await hashFile(path.join(artifactDirectory, artifactFilename(component)), {
      digest: component.digest,
      size: component.size,
    });
    return component;
  }
}

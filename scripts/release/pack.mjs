import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { create } from "tar";
import {
  assert,
  canonicalJson,
  manifestDigest,
  relativePath,
  validateManifest,
} from "./manifest.mjs";
import { syncDirectory } from "./journal.mjs";
import { verifyReleaseArtifacts } from "./approval-artifacts.mjs";

async function fileIdentity(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    assert(
      info.isFile() && info.nlink === 1,
      "Component input must be a regular file without links.",
    );
    const hash = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false }))
      hash.update(bytes);
    return { digest: `sha256:${hash.digest("hex")}`, size: info.size };
  } finally {
    await handle.close();
  }
}

async function canonicalDirectory(directory) {
  assert(
    path.isAbsolute(directory) && (await fs.realpath(directory)) === directory,
    "Build and output directories must be absolute paths without links.",
  );
  assert(
    (await fs.lstat(directory)).isDirectory(),
    "A build directory is required.",
  );
}

/** Pack only an explicitly assembled component. User state and dependency discovery are not inputs. */
export async function packComponent({
  id,
  version,
  directory,
  outputDirectory,
  sourceBaseUrl,
  provenance,
  dependencies = [],
}) {
  await canonicalDirectory(directory);
  await canonicalDirectory(outputDirectory);
  assert(
    outputDirectory !== directory &&
      !outputDirectory.startsWith(directory + path.sep),
    "Publish artifacts outside the component build directory.",
  );
  assert(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id),
    "Invalid component identity.",
  );
  const source = new URL(sourceBaseUrl);
  assert(
    ["https:", "file:"].includes(source.protocol) &&
      source.pathname.endsWith("/") &&
      !source.username &&
      !source.password &&
      !source.search &&
      !source.hash,
    "An explicit artifact base URL is required.",
  );
  const files = [],
    directories = new Set();
  const visit = async (relative = "") => {
    for (const name of (
      await fs.readdir(path.join(directory, relative))
    ).sort()) {
      const entry = relative ? `${relative}/${name}` : name;
      assert(
        relativePath(entry) && entry !== ".receipt.json",
        "Component contains a reserved or invalid path.",
      );
      const file = path.join(directory, entry),
        info = await fs.lstat(file);
      assert(
        !info.isSymbolicLink(),
        "Component inputs must not contain links.",
      );
      if (info.isDirectory()) {
        directories.add(entry);
        await visit(entry);
      } else {
        assert(
          info.isFile() && info.nlink === 1,
          "Component inputs must be regular files without links.",
        );
        assert(
          !(info.mode & 0o7000),
          "Component inputs must not have privileged modes.",
        );
        files.push({
          path: entry,
          ...(await fileIdentity(file)),
          mode: info.mode & 0o111 ? 0o555 : 0o444,
        });
      }
    }
  };
  await visit();
  assert(
    files.length > 0 && files.length <= 100_000,
    "A bounded nonempty component build is required.",
  );
  const expected = new Map(files.map((file) => [file.path, file]));
  const temporary = path.join(outputDirectory, `.artifact-${randomUUID()}.tgz`);
  try {
    await create(
      {
        cwd: directory,
        file: temporary,
        gzip: true,
        portable: true,
        noMtime: true,
        noDirRecurse: true,
        strict: true,
        onWriteEntry(entry) {
          const file = expected.get(entry.path);
          assert(
            entry.type === "File" && file && entry.size === file.size,
            "Component build changed during packaging.",
          );
          entry.mode = file.mode;
        },
      },
      files.map((file) => file.path),
    );
    const identity = await fileIdentity(temporary);
    // Verify the archive through the same reader used by installations before signing its manifest.
    const { list } = await import("tar");
    let invalid;
    const seen = new Set();
    await list({
      file: temporary,
      strict: true,
      async onReadEntry(entry) {
        const file = expected.get(entry.path);
        if (
          entry.type !== "File" ||
          !file ||
          entry.size !== file.size ||
          seen.has(entry.path)
        )
          invalid = new Error("Component build changed during packaging.");
        const hash = createHash("sha256");
        for await (const bytes of entry.body) hash.update(bytes);
        if (file && `sha256:${hash.digest("hex")}` !== file.digest)
          invalid = new Error("Component build changed during packaging.");
        seen.add(entry.path);
      },
    });
    assert(
      !invalid && seen.size === files.length,
      invalid?.message ?? "Packaged component is incomplete.",
    );
    const filename = identity.digest.slice(7) + ".tgz",
      destination = path.join(outputDirectory, filename);
    try {
      await fs.link(temporary, destination);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      assert(
        canonicalJson(await fileIdentity(destination)) ===
          canonicalJson(identity),
        "Published artifact identity conflicts.",
      );
    }
    const handle = await fs.open(
      destination,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(outputDirectory);
    return {
      id,
      version,
      ...identity,
      installedBytes: files.reduce((total, file) => total + file.size, 0),
      inodes: files.length + directories.size + 2,
      source: {
        format: "tar",
        url: new URL(filename, source).href,
        provenance,
      },
      dependencies,
      files,
    };
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** CI approval signs the immutable digest; signing material is never part of the release. */
export async function approveRelease({
  manifest,
  artifactDirectory,
  keyId,
  privateKey,
  outputDirectory,
}) {
  const digest = manifestDigest(manifest);
  manifest = validateManifest(manifest, { approvedDigest: digest });
  await canonicalDirectory(outputDirectory);
  await verifyReleaseArtifacts({ manifest, artifactDirectory });
  const key =
    privateKey?.type === "private" ? privateKey : createPrivateKey(privateKey);
  assert(
    key.asymmetricKeyType === "ed25519",
    "Release approvals require Ed25519 keys.",
  );
  assert(
    typeof keyId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(keyId),
    "Invalid signing key identity.",
  );
  const approval = {
    schema: 1,
    digest,
    manifest,
    keyId,
    signature: sign(
      null,
      Buffer.from(`cloudx-release:1:${digest}`),
      key,
    ).toString("base64"),
  };
  const destination = path.join(outputDirectory, digest.slice(7) + ".json");
  const temporary = path.join(outputDirectory, `.approval-${randomUUID()}.tmp`);
  try {
    const handle = await fs.open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o444,
    );
    try {
      await handle.writeFile(canonicalJson(approval) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.link(temporary, destination);
    await syncDirectory(outputDirectory);
    return approval;
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

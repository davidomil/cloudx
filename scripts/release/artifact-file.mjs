import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { assert } from "./manifest.mjs";

export function sameFileIdentity(before, after) {
  return [
    "dev",
    "ino",
    "uid",
    "gid",
    "mode",
    "nlink",
    "size",
    "mtimeNs",
    "ctimeNs",
  ].every((key) => before[key] === after[key]);
}

export async function hashFile(
  file,
  expected,
  { capture = false, maxBytes = expected?.size, immutable = false } = {},
) {
  if (expected)
    expected = {
      digest: expected.digest,
      size: expected.size,
      mode: expected.mode,
    };
  const named = await fs.lstat(file, { bigint: true });
  assert(
    (await fs.realpath(file)) === path.resolve(file),
    "Artifact path must not contain links.",
  );
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat({ bigint: true });
    assert(
      stat.isFile() &&
        stat.nlink === 1n &&
        stat.uid === BigInt(process.getuid()),
      "Artifact must be an owned regular singly-linked file.",
    );
    assert(
      sameFileIdentity(named, stat),
      "Artifact file identity changed before reading.",
    );
    const limit = Number(stat.size);
    assert(
      Number.isSafeInteger(limit) &&
        limit < Number.MAX_SAFE_INTEGER &&
        Number.isSafeInteger(maxBytes) &&
        limit <= maxBytes &&
        (!expected || limit === expected.size),
      "Artifact file exceeds its size bound or declared size.",
    );
    if (immutable)
      assert(
        Number(stat.mode & 0o7777n) === expected.mode,
        "Installed artifact mode does not match its immutable declaration.",
      );
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(Math.min(64 * 1024, limit + 1)),
      chunks = [];
    let size = 0;
    while (true) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, limit + 1 - size),
        size,
      );
      if (bytesRead === 0) break;
      size += bytesRead;
      assert(size <= limit, "Artifact file grew beyond its declared size.");
      const bytes = buffer.subarray(0, bytesRead);
      hash.update(bytes);
      if (capture) chunks.push(Buffer.from(bytes));
    }
    const digest = `sha256:${hash.digest("hex")}`;
    assert(
      size === limit && (!expected || digest === expected.digest),
      "Artifact file digest or size does not match.",
    );
    assert(
      sameFileIdentity(stat, await handle.stat({ bigint: true })) &&
        sameFileIdentity(stat, await fs.lstat(file, { bigint: true })) &&
        (await fs.realpath(file)) === path.resolve(file),
      "Artifact file identity changed while reading.",
    );
    return {
      digest,
      size,
      ...(capture ? { bytes: Buffer.concat(chunks, size) } : {}),
    };
  } finally {
    await handle.close();
  }
}

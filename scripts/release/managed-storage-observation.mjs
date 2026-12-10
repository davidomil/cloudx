import fs from "node:fs/promises";
import { constants } from "node:fs";
import { assert } from "./manifest.mjs";

export async function readManagedMountInfo() {
  const handle = await fs.open("/proc/self/mountinfo", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const limit = 1024 * 1024;
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    assert(length <= limit, "Storage mount observations exceed their bound.");
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

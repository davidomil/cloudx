import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";

export async function credentialFileEffect(home) {
  assert(await fs.realpath(home) === home, "The original credential home must not contain links.");
  const identities = [];
  for (const [relative, names] of [["", [".cloudx-account-policy", ".cloudx-api-key"]], [".cloudx-account-policy", ["settings.json"]]]) {
    const directory = path.join(home, relative);
    const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat({ bigint: true });
      assert(info.uid === BigInt(process.getuid()) && !(info.mode & 0o077n) &&
        canonicalJson((await fs.readdir(directory)).sort()) === canonicalJson(names.sort()), "Original credential effect has changed or untracked contents.");
      identities.push([relative, info.dev, info.ino, info.birthtimeNs, info.mode].map(String));
      for (const name of names.filter(name => name !== ".cloudx-account-policy")) {
        const file = await fs.open(`/proc/self/fd/${handle.fd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat({ bigint: true });
          assert(stat.isFile() && stat.nlink === 1n && stat.uid === BigInt(process.getuid()) && (stat.mode & 0o777n) === 0o600n,
            "Original credential files must remain private owned singly-linked files.");
          await file.sync();
          const current = await fs.lstat(path.join(directory, name), { bigint: true });
          assert(["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(key => current[key] === stat[key]), "Original credential file identity changed.");
          identities.push([relative, name, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
        } finally { await file.close(); }
      }
      await handle.sync();
      const current = await fs.lstat(directory, { bigint: true });
      assert(current.dev === info.dev && current.ino === info.ino, "Original credential effect directory changed.");
    } finally { await handle.close(); }
  }
  return `sha256:${createHash("sha256").update(canonicalJson(identities)).digest("hex")}`;
}

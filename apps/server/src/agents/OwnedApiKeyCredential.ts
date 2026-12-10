import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { credentialFileEffect } from "../../../../scripts/release/credential-file-effect.mjs";
import { OwnedAccountDeletion } from "./OwnedAccountDeletion.js";

export class OwnedApiKeyCredential {
  #digest?: string;
  #files: Array<{ path: string; identity: BigIntStats }> = [];
  #policy?: BigIntStats;

  private constructor(readonly home: string, private readonly directory: FileHandle, private readonly identity: BigIntStats) {}

  static async create(home: string, apiKey: string, settings: string): Promise<OwnedApiKeyCredential> {
    const original = await OwnedAccountDeletion.create(home);
    const directory = await original.openCreatedDirectory();
    const result = new OwnedApiKeyCredential(home, directory, await directory.stat({ bigint: true }));
    const anchored = `/proc/self/fd/${directory.fd}`;
    try {
      await fs.mkdir(`${anchored}/.cloudx-account-policy`, { mode: 0o700 });
      const policy = await fs.open(`${anchored}/.cloudx-account-policy`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        result.#policy = await policy.stat({ bigint: true });
        for (const [name, text, parent] of [[".cloudx-api-key", apiKey, directory], ["settings.json", settings, policy]] as const) {
          const file = await fs.open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          try {
            await file.writeFile(text, "utf8");
            await file.sync();
            result.#files.push({ path: name === "settings.json" ? ".cloudx-account-policy/settings.json" : name, identity: await file.stat({ bigint: true }) });
          } finally { await file.close(); }
        }
        await policy.sync();
      } finally { await policy.close(); }
      await directory.sync();
      const parent = await fs.open(path.dirname(home), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
      result.#digest = await result.checkpoint();
      return result;
    } catch (error) { await directory.close(); throw error; }
  }

  async checkpoint(): Promise<string> {
    const named = await fs.lstat(this.home, { bigint: true });
    if (named.dev !== this.identity.dev || named.ino !== this.identity.ino || named.birthtimeNs !== this.identity.birthtimeNs)
      throw new Error("The original private credential home changed.");
    const policy = await fs.lstat(path.join(this.home, ".cloudx-account-policy"), { bigint: true });
    if (policy.dev !== this.#policy!.dev || policy.ino !== this.#policy!.ino || policy.birthtimeNs !== this.#policy!.birthtimeNs)
      throw new Error("The original private policy directory changed.");
    for (const expected of this.#files) {
      const current = await fs.lstat(path.join(this.home, expected.path), { bigint: true });
      if (!(["dev", "ino", "mode", "uid", "nlink", "size", "mtimeNs", "ctimeNs"] as const).every(key => current[key] === expected.identity[key]))
        throw new Error("An original credential file changed after its private write.");
    }
    const digest = await credentialFileEffect(this.home);
    if (this.#digest && digest !== this.#digest) throw new Error("The original credential file effect changed after its writer checkpoint.");
    return digest;
  }

  async close(): Promise<void> { await this.directory.close(); }
}

import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";

function sameDirectory(original: BigIntStats, current: BigIntStats): boolean {
  return current.isDirectory() && original.dev === current.dev && original.ino === current.ino &&
    original.uid === current.uid && original.birthtimeNs === current.birthtimeNs;
}

async function privateDirectory(directory: string): Promise<FileHandle> {
  if (await fs.realpath(directory) !== directory) throw new Error("The original account parent must not contain symbolic links.");
  const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat({ bigint: true });
    if (stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o022n)
      throw new Error("The original account parent must be owned and private.");
    return handle;
  } catch (error) {
    await closeHandles([handle], { error });
    throw error;
  }
}

async function closeHandles(handles: FileHandle[], failure?: { error: unknown }): Promise<void> {
  const results = await Promise.allSettled(handles.map(handle => handle.close()));
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map(result => result.reason);
  if (failure) errors.unshift(failure.error);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Original account effect and handle cleanup failed.");
}

export class OwnedAccountDeletion {
  #removed = false;

  private constructor(readonly home: string, private readonly parent: BigIntStats, private readonly directory: BigIntStats) {}

  static async create(home: string): Promise<OwnedAccountDeletion> {
    const parent = await privateDirectory(path.dirname(home));
    const handles = [parent];
    let result: OwnedAccountDeletion | undefined;
    let failure: { error: unknown } | undefined;
    try {
      const anchored = `/proc/self/fd/${parent.fd}/${path.basename(home)}`;
      await fs.mkdir(anchored, { mode: 0o700 });
      const directory = await fs.open(anchored, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(directory);
      const original = await directory.stat({ bigint: true });
      if (original.uid !== BigInt(process.getuid!()) || original.mode & 0o077n)
        throw new Error("The original account home must be private.");
      await directory.sync();
      await parent.sync();
      if (!sameDirectory(original, await fs.lstat(anchored, { bigint: true })))
        throw new Error("The original account home changed during creation.");
      result = new OwnedAccountDeletion(home, await parent.stat({ bigint: true }), original);
    } catch (error) { failure = { error }; }
    await closeHandles(handles, failure);
    return result!;
  }

  fingerprint(): string {
    return this.digest([this.home, this.parent.dev, this.parent.ino, this.directory.dev, this.directory.ino,
      this.directory.birthtimeNs, this.directory.ctimeNs, this.directory.mtimeNs].map(String));
  }

  async openCreatedDirectory(): Promise<FileHandle> {
    if (this.#removed) throw new Error("The original account directory has already been removed.");
    const parent = await privateDirectory(path.dirname(this.home));
    try {
      if (!sameDirectory(this.parent, await parent.stat({ bigint: true }))) throw new Error("The original account parent changed.");
      const directory = await fs.open(`/proc/self/fd/${parent.fd}/${path.basename(this.home)}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const current = await directory.stat({ bigint: true });
        if (!sameDirectory(this.directory, current) || current.ctimeNs !== this.directory.ctimeNs || current.mtimeNs !== this.directory.mtimeNs)
          throw new Error("The original newly created account directory changed.");
        return directory;
      } catch (error) { await directory.close(); throw error; }
    } finally { await parent.close(); }
  }

  async remove(): Promise<string> {
    if (this.#removed) throw new Error("The original account deletion effect cannot be replayed.");
    this.#removed = true;
    const parent = await privateDirectory(path.dirname(this.home));
    const handles = [parent];
    let failure: { error: unknown } | undefined;
    try {
      if (!sameDirectory(this.parent, await parent.stat({ bigint: true })))
        throw new Error("The original account parent was replaced.");
      const anchored = `/proc/self/fd/${parent.fd}/${path.basename(this.home)}`;
      const directory = await fs.open(anchored, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(directory);
      const current = await directory.stat({ bigint: true });
      if (!sameDirectory(this.directory, current) || current.ctimeNs !== this.directory.ctimeNs || current.mtimeNs !== this.directory.mtimeNs ||
        (await fs.readdir(`/proc/self/fd/${directory.fd}`)).length ||
        !sameDirectory(this.directory, await fs.lstat(anchored, { bigint: true })))
        throw new Error("The original never-launched account home changed or has untracked contents.");
      await fs.rmdir(anchored);
      if ((await directory.stat({ bigint: true })).nlink !== 0n)
        throw new Error("The original account directory removal is unconfirmed.");
      try {
        await fs.lstat(anchored);
        throw new Error("The removed account home was replaced.");
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
      await parent.sync();
      if (!sameDirectory(this.parent, await fs.lstat(path.dirname(this.home), { bigint: true })))
        throw new Error("The original account parent changed during deletion.");
    } catch (error) { failure = { error }; }
    await closeHandles(handles, failure);
    return this.digest([this.fingerprint(), "original-empty-home-removed-and-parent-synced"]);
  }

  private digest(value: string[]): string {
    return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
  }
}

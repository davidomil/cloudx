import fs from "node:fs/promises";
import path from "node:path";
import type { TabContextFileOperations } from "../context/TabContextService.js";
import type { OwnedDirectoryIdentity } from "../jsonStateFile.js";

/** Real test-file writes through an inert collaborator; no native descriptor or containment proof. */
export function ownedContextFiles(testRoot: string): TabContextFileOperations {
  const root = path.resolve(testRoot);
  const scoped = (candidate: string) => {
    const resolved = path.resolve(candidate), relative = path.relative(root, resolved);
    if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative))
      throw new Error("Context fixture path is outside its test root.");
    return resolved;
  };
  const child = (directory: string, name: string) => {
    if (!name || name === "." || name === ".." || path.basename(name) !== name)
      throw new Error("Context fixture child must be a direct file name.");
    return scoped(path.join(directory, name));
  };
  const identity = async (candidate: string): Promise<OwnedDirectoryIdentity> => {
    const directory = scoped(candidate), stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Context fixture directory changed.");
    return { path: directory, dev: String(stat.dev), ino: String(stat.ino) };
  };
  return {
    async openOwnedTextFileNoFollow(_root, directory, name) {
      await fs.mkdir(scoped(directory), { recursive: true });
      const filePath = child(directory, name), file = await fs.open(filePath, "wx", 0o600);
      return { path: filePath, write: content => file.writeFile(content), unlink: () => fs.unlink(filePath), close: () => file.close() };
    },
    async openOwnedRegularFileNoFollow(_root, directory, name) {
      const filePath = child(directory, name);
      await fs.lstat(filePath);
      return { path: filePath, unlink: () => fs.unlink(filePath), close: async () => {} };
    },
    async openOwnedDirectoryNoFollow(parent, candidate, _label, expected) {
      const directory = scoped(candidate);
      if (path.dirname(directory) !== scoped(parent)) throw new Error("Context fixture directory must be a direct child.");
      if (!expected) await fs.mkdir(directory, { mode: 0o700 });
      const original = await identity(directory);
      const assertCurrent = async () => {
        const current = await identity(directory);
        if (current.path !== original.path || current.dev !== original.dev || current.ino !== original.ino ||
          expected && (current.path !== expected.path || current.dev !== expected.dev || current.ino !== expected.ino))
          throw new Error("Context fixture directory ownership changed.");
      };
      await assertCurrent();
      return {
        identity: original,
        childPath: name => child(directory, name),
        assertCurrent,
        async remove() { await assertCurrent(); await fs.rm(directory, { recursive: true }); },
        async close() {},
      };
    },
    async requireSafeDirectory(_root, candidate, options) {
      const directory = scoped(candidate);
      if (options.create) await fs.mkdir(directory, { recursive: true });
      await identity(directory);
      return true;
    },
    async requireRegularFile(candidate) {
      const stat = await fs.lstat(scoped(candidate));
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Context fixture file changed.");
      return true;
    },
    async appendTextFileNoFollow(candidate, content) { await fs.appendFile(scoped(candidate), content); },
    async readTextFileNoFollow(candidate) { return fs.readFile(scoped(candidate), "utf8"); },
    async writeTextFileAtomic(_root, candidate, content) { await fs.writeFile(scoped(candidate), content); },
  };
}

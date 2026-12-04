import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import { assert, canonicalJson } from "./manifest.mjs";

/** Restrict subsequent Node imports/requires, including lazy imports, to the original verified closure. */
export function installRoleImportBoundary(componentDirectories) {
  assert(
    Array.isArray(componentDirectories) &&
      componentDirectories.length > 0 &&
      componentDirectories.length <= 256 &&
      new Set(componentDirectories).size === componentDirectories.length,
    "The exact original role component directories are required.",
  );
  const directories = componentDirectories.map((directory) => {
    assert(
      typeof directory === "string" &&
        path.isAbsolute(directory) &&
        fs.realpathSync(directory) === directory &&
        fs.lstatSync(directory).isDirectory(),
      "Role import directories must be original canonical artifact directories.",
    );
    return directory;
  });
  const check = (address) => {
    if (address.startsWith("node:")) return null;
    const url = new URL(address);
    assert(
      url.protocol === "file:" && !url.search && !url.hash,
      "Role imports require an exact approved file module.",
    );
    const file = fileURLToPath(url);
    assert(
      directories.some((directory) =>
        file.startsWith(`${directory}${path.sep}`),
      ) && fs.realpathSync(file) === file,
      "Ambient or linked modules are outside the original role closure.",
    );
    const info = fs.lstatSync(file);
    assert(
      info.isFile() && info.nlink === 1 && (info.mode & 0o222) === 0,
      "Role modules must remain immutable original artifact files.",
    );
    return {
      device: info.dev,
      inode: info.ino,
      size: info.size,
      modified: info.mtimeMs,
      changed: info.ctimeMs,
    };
  };
  assert(
    typeof registerHooks === "function",
    "The approved Node runtime must support synchronous import boundaries.",
  );
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      check(resolved.url);
      return resolved;
    },
    load(address, context, nextLoad) {
      const before = check(address);
      const loaded = nextLoad(address, context);
      assert(
        canonicalJson(check(address)) === canonicalJson(before),
        "An original role module changed while loading.",
      );
      return loaded;
    },
  });
}

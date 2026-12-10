import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { assert } from "./manifest.mjs";

const same = (left, right) => right.isDirectory() && left.dev === right.dev && left.ino === right.ino &&
  left.uid === right.uid && !(right.mode & 0o077);

export class ManagedInstallationDirectories {
  #handles = [];

  static validateRoot(root) {
    assert(typeof root === "string" && root.length <= 4096 && !root.includes("\0") &&
      path.isAbsolute(root) && path.resolve(root) === root && root !== "/",
      "An exact canonical managed installation root is required.");
  }

  async retain(directory) {
    assert(await fs.realpath(directory) === directory, "Managed installation directory must be canonical.");
    const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const original = { directory, handle, identity: null };
    this.#handles.push(original);
    const identity = original.identity = await handle.stat();
    assert(identity.uid === process.getuid() && same(identity, identity),
      "Managed installation directory must be private and owned by this user.");
    await handle.sync();
    await this.assertCurrent();
  }

  async assertCurrent() {
    for (const original of this.#handles) {
      assert(await fs.realpath(original.directory) === original.directory &&
        same(original.identity, await original.handle.stat()) && same(original.identity, await fs.lstat(original.directory)),
      "Original managed installation directory identity changed or is unknown.");
    }
  }
}

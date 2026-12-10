import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { assert } from "./manifest.mjs";
import { realIO } from "./systemd-manager-io.mjs";

export const originalPlacementIO = {
  ...realIO,
  async exec(file, args) {
    const uid = process.geteuid();
    const environment = {
      PATH: "/usr/bin:/bin",
      LANG: "C",
      SYSTEMD_PAGER: "cat",
    };
    if (uid !== 0) {
      const runtime = `/run/user/${uid}`;
      const directory = await fs.lstat(runtime);
      const socket = await fs.lstat(`${runtime}/bus`);
      assert(
        (await fs.realpath(runtime)) === runtime &&
          directory.isDirectory() &&
          directory.uid === uid &&
          (directory.mode & 0o777) === 0o700 &&
          socket.isSocket() &&
          socket.uid === uid,
        "Original user placement requires its own private runtime directory and bus socket.",
      );
      environment.XDG_RUNTIME_DIR = runtime;
      environment.DBUS_SESSION_BUS_ADDRESS = `unix:path=${runtime}/bus`;
    }
    return new Promise((resolve, reject) => {
      execFile(
        file,
        args,
        { timeout: 10_000, maxBuffer: 256 * 1024, env: environment },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    });
  },
};

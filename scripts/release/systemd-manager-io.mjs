import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { writeDurableFile } from "./journal.mjs";

const run = promisify(execFile);
export const realIO = {
  exec: async (file, args) =>
    (
      await run(file, args, {
        timeout: 10_000,
        maxBuffer: 256 * 1024,
        env: { PATH: "/usr/bin:/bin", LANG: "C", SYSTEMD_PAGER: "cat" },
      })
    ).stdout,
  readFile: (file) => fs.readFile(file, "utf8"),
  readlink: (file) => fs.readlink(file),
  writeFile: (file, bytes) => writeDurableFile(file, bytes, 0o644),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  uid: () => process.geteuid(),
};

export const fields = (text) =>
  Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );

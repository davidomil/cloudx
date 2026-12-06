// Only the process test loads this file. Settlers remain real helper processes,
// but the test owns their launch, exit status and cleanup.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const spawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  if (process.env.CLOUDX_STOP_TEST_MANUAL === "1" && args?.includes("--settle")) return { unref() {} };
  return spawn.call(this, command, args, options);
};

const spawnSync = childProcess.spawnSync;
childProcess.spawnSync = function (command, args, options) {
  if (command === "flock" && process.env.CLOUDX_STOP_TEST_LOCK_REQUEST)
    fs.writeFileSync(process.env.CLOUDX_STOP_TEST_LOCK_REQUEST, String(process.pid));
  return spawnSync.call(this, command, args, options);
};

const phase = process.env.CLOUDX_STOP_TEST_PHASE;
const barrier = process.env.CLOUDX_STOP_TEST_BARRIER;
let paused = false;
function pause(at) {
  if (paused || phase !== at || !barrier) return;
  paused = true;
  fs.writeFileSync(`${barrier}.ready`, String(process.pid));
  const deadline = Date.now() + 10_000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(`${barrier}.release`)) {
    if (Date.now() > deadline) throw new Error(`Stop ownership test barrier expired: ${at}`);
    Atomics.wait(wait, 0, 0, 10);
  }
}

const readSync = fs.readSync;
fs.readSync = function (descriptor, ...args) {
  const bytes = readSync.call(this, descriptor, ...args);
  if (bytes && process.env.CLOUDX_STOP_TEST_TRANSCRIPT) {
    let file;
    try { file = fs.readlinkSync(`/proc/self/fd/${descriptor}`); } catch { /* Not an open transcript. */ }
    if (file === process.env.CLOUDX_STOP_TEST_TRANSCRIPT) pause("scan");
  }
  return bytes;
};

const renameSync = fs.renameSync;
fs.renameSync = function (source, target) {
  if (target === process.env.CLOUDX_STOP_TEST_TURN) {
    if (phase === "fail-publish") throw Object.assign(new Error("Synthetic receipt publication failure"), { code: "EIO" });
    pause("publish");
  }
  return renameSync.call(this, source, target);
};

const rmSync = fs.rmSync;
fs.rmSync = function (file, options) {
  if (/^\.cloudx-turn-stop(?:\.[a-f0-9-]+)?\.json$/u.test(String(file).split("/").at(-1))) pause("cleanup");
  return rmSync.call(this, file, options);
};

syncBuiltinESMExports();

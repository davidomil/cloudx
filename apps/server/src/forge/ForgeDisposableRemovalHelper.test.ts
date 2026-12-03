import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DisposableRemovalHelper, type DisposableRemovalMetadata } from "./ForgeDisposableRemovalHelper.js";

let root: string;
let source: string;
let stage: string;
let sourceHandle: FileHandle;
let stageHandle: FileHandle;
const helpers: DisposableRemovalHelper[] = [];
const openHandles: FileHandle[] = [];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-removal-helper-"));
  source = path.join(root, "source");
  stage = path.join(root, "stage");
  await fs.mkdir(source, { mode: 0o700 });
  await fs.mkdir(stage, { mode: 0o700 });
  sourceHandle = await fs.open(source, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  stageHandle = await fs.open(stage, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  openHandles.push(sourceHandle, stageHandle);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(helpers.splice(0).map(helper => helper.close()));
  await Promise.all(openHandles.splice(0).map(handle => handle.close()));
  await fs.rm(root, { recursive: true, force: true });
});

async function openHelper(signal?: AbortSignal): Promise<DisposableRemovalHelper> {
  const helper = await DisposableRemovalHelper.open(stageHandle, signal);
  helpers.push(helper);
  return helper;
}

function metadata(stat: BigIntStats): DisposableRemovalMetadata {
  return { ino: String(stat.ino), mode: String(stat.mode), uid: String(stat.uid), gid: String(stat.gid), nlink: String(stat.nlink),
    size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) };
}

async function childPids(): Promise<number[]> {
  return (await fs.readFile(`/proc/${process.pid}/task/${process.pid}/children`, "utf8")).trim().split(/\s+/u).filter(Boolean).map(Number);
}

describe("Disposable removal kernel helper", () => {
  it("claims a file without touching a later replacement at its source name", async () => {
    await fs.writeFile(path.join(source, "coverage.html"), "Generated coverage");
    const helper = await openHelper();
    await helper.claim(sourceHandle.fd, "coverage.html", "entry-0");
    await fs.writeFile(path.join(source, "coverage.html"), "New valuable content");
    await helper.lease("entry-0");
    await helper.assertLeases();
    const inspection = await helper.inspect("entry-0");
    expect(inspection.sha256).toBe(createHash("sha256").update("Generated coverage").digest("hex"));
    await helper.purge("entry-0", "file", inspection.metadata);
    await expect(fs.lstat(path.join(stage, "entry-0"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(source, "coverage.html"), "utf8")).toBe("New valuable content");
  });

  it("never overwrites an occupied destination slot", async () => {
    await fs.writeFile(path.join(source, "coverage.html"), "Generated coverage");
    await fs.writeFile(path.join(stage, "entry-0"), "Unknown staged content");
    const helper = await openHelper();
    await expect(helper.claim(sourceHandle.fd, "coverage.html", "entry-0")).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(path.join(source, "coverage.html"), "utf8")).toBe("Generated coverage");
    expect(await fs.readFile(path.join(stage, "entry-0"), "utf8")).toBe("Unknown staged content");
  });

  it("moves a source symbolic link without following its target", async () => {
    const outside = path.join(root, "outside.txt");
    await fs.writeFile(outside, "Outside work");
    await fs.symlink(outside, path.join(source, "linked"));
    const helper = await openHelper();
    await helper.claim(sourceHandle.fd, "linked", "entry-0");
    expect((await fs.lstat(path.join(stage, "entry-0"))).isSymbolicLink()).toBe(true);
    await expect(helper.lease("entry-0")).rejects.toMatchObject({ code: "ELOOP" });
    expect(await fs.readFile(outside, "utf8")).toBe("Outside work");
  });

  it("refuses an already-open writable file descriptor", async () => {
    await fs.writeFile(path.join(source, "coverage.html"), "Generated coverage");
    const writer = await fs.open(path.join(source, "coverage.html"), constants.O_WRONLY);
    openHandles.push(writer);
    const helper = await openHelper();
    await helper.claim(sourceHandle.fd, "coverage.html", "entry-0");
    await expect(helper.lease("entry-0")).rejects.toMatchObject({ code: "EAGAIN" });
    await writer.write("Updated content");
    expect(await fs.readFile(path.join(stage, "entry-0"), "utf8")).toContain("Updated content");
  });

  it("refuses an already-open read-only descriptor that could change metadata", async () => {
    await fs.writeFile(path.join(stage, "entry-0"), "Generated coverage");
    const reader = await fs.open(path.join(stage, "entry-0"), constants.O_RDONLY);
    openHandles.push(reader);
    const helper = await openHelper();
    await expect(helper.lease("entry-0")).rejects.toMatchObject({ code: "EAGAIN" });
    await reader.chmod(0o600);
    expect((await fs.lstat(path.join(stage, "entry-0"))).mode & 0o777).toBe(0o600);
  });

  it("refuses a writable mapping even after its original descriptor is closed", async () => {
    const file = path.join(stage, "entry-0");
    await fs.writeFile(file, "Generated coverage");
    const writer = spawn("python3", ["-I", "-S", "-c", `
import mmap, os, sys
fd = os.open(sys.argv[1], os.O_RDWR)
mapping = mmap.mmap(fd, 0)
os.close(fd)
sys.stdout.write("mapped\\n")
sys.stdout.flush()
sys.stdin.buffer.readline()
mapping[:11] = b"Mapped work"
mapping.flush()
mapping.close()
`, file], { stdio: ["pipe", "pipe", "ignore"] });
    const exited = new Promise<void>(resolve => writer.once("close", () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => { writer.stdout.once("data", () => resolve()); writer.once("error", reject); writer.once("exit", code => reject(new Error(`Mapping fixture exited (${code}).`))); });
      const helper = await openHelper();
      await expect(helper.lease("entry-0")).rejects.toMatchObject({ code: "EAGAIN" });
      writer.stdin.end("write\n");
      await exited;
      expect(await fs.readFile(file, "utf8")).toContain("Mapped work");
    } finally { writer.kill("SIGKILL"); await exited; }
  });

  it.each([constants.O_WRONLY, constants.O_RDONLY])("blocks a new descriptor with flags %i and holds the file when its lease is challenged", async flags => {
    await fs.writeFile(path.join(stage, "entry-0"), "Generated coverage");
    const helper = await openHelper();
    await helper.lease("entry-0");
    await expect(fs.open(path.join(stage, "entry-0"), flags | constants.O_NONBLOCK)).rejects.toMatchObject({ code: "EAGAIN" });
    await expect(helper.assertLeases()).rejects.toThrow("lease was broken");
    expect(await fs.readFile(path.join(stage, "entry-0"), "utf8")).toBe("Generated coverage");
  });

  it("releases held leases when the helper closes", async () => {
    await fs.writeFile(path.join(stage, "entry-0"), "Generated coverage");
    const helper = await openHelper();
    await helper.lease("entry-0");
    await helper.close();
    const writer = await fs.open(path.join(stage, "entry-0"), constants.O_WRONLY | constants.O_NONBLOCK);
    openHandles.push(writer);
    await writer.write("New content");
    expect(await fs.readFile(path.join(stage, "entry-0"), "utf8")).toContain("New content");
  });

  it("refuses a hard-linked file lease", async () => {
    await fs.writeFile(path.join(stage, "entry-0"), "Shared file");
    await fs.link(path.join(stage, "entry-0"), path.join(source, "original"));
    const helper = await openHelper();
    await expect(helper.lease("entry-0")).rejects.toThrow("one link");
    expect(await fs.readFile(path.join(stage, "entry-0"), "utf8")).toBe("Shared file");
  });

  it("requires a lease before private file removal", async () => {
    await fs.writeFile(path.join(stage, "entry-0"), "Generated coverage");
    const helper = await openHelper();
    await expect(helper.purge("entry-0", "file", metadata(await fs.lstat(path.join(stage, "entry-0"), { bigint: true })))).rejects.toThrow("held exclusive lease");
    expect(await fs.readFile(path.join(stage, "entry-0"), "utf8")).toBe("Generated coverage");
  });

  it("requires a lease before content inspection", async () => {
    await fs.writeFile(path.join(stage, "entry-0"), "Generated coverage");
    const helper = await openHelper();
    await expect(helper.inspect("entry-0")).rejects.toThrow("held exclusive lease");
    expect(await fs.readFile(path.join(stage, "entry-0"), "utf8")).toBe("Generated coverage");
  });

  it("rejects oversized content before reading it", async () => {
    const file = path.join(stage, "entry-0");
    await fs.writeFile(file, "");
    await fs.truncate(file, 512 * 1024 * 1024 + 1);
    const helper = await openHelper();
    await helper.lease("entry-0");
    await expect(helper.inspect("entry-0")).rejects.toThrow("512 MiB");
    expect((await fs.lstat(file)).size).toBe(512 * 1024 * 1024 + 1);
  });

  it("preserves a claimed file when its expected metadata does not match", async () => {
    await fs.writeFile(path.join(stage, "entry-0"), "Generated coverage");
    const helper = await openHelper();
    await helper.lease("entry-0");
    const expected = metadata(await fs.lstat(path.join(stage, "entry-0"), { bigint: true }));
    await fs.chmod(path.join(stage, "entry-0"), 0o600);
    await expect(helper.purge("entry-0", "file", expected)).rejects.toThrow("changed");
    expect(await fs.readFile(path.join(stage, "entry-0"), "utf8")).toBe("Generated coverage");
  });

  it("removes only empty claimed directories", async () => {
    await fs.mkdir(path.join(source, "coverage"));
    const helper = await openHelper();
    await helper.claim(sourceHandle.fd, "coverage", "entry-0");
    await helper.purge("entry-0", "directory", metadata(await fs.lstat(path.join(stage, "entry-0"), { bigint: true })));
    await expect(fs.lstat(path.join(stage, "entry-0"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves late directory children instead of recursively removing them", async () => {
    await fs.mkdir(path.join(source, "coverage"));
    const helper = await openHelper();
    await helper.claim(sourceHandle.fd, "coverage", "entry-0");
    await fs.writeFile(path.join(stage, "entry-0", "valuable.txt"), "Late evidence");
    await expect(helper.purge("entry-0", "directory", metadata(await fs.lstat(path.join(stage, "entry-0"), { bigint: true })))).rejects.toThrow("not empty");
    expect(await fs.readFile(path.join(stage, "entry-0", "valuable.txt"), "utf8")).toBe("Late evidence");
  });

  it("restricts all stage operations to opaque basenames", async () => {
    const helper = await openHelper();
    for (const slot of ["", "../entry-0", "/entry-0", "entry-0/child", "entry-a", "entry-0\n", "entry-" + "0".repeat(129)]) {
      await expect(helper.lease(slot)).rejects.toThrow("opaque stage slot");
    }
    for (const name of ["", ".", "..", "../outside", "nested/file", "control\nname"])
      await expect(helper.claim(sourceHandle.fd, name, "entry-0")).rejects.toThrow("safe basename");
    await expect(helper.claim(-1, "file", "entry-0")).rejects.toThrow("safe basename");
    await helper.assertLeases();
  });

  it("requires a private stage directory", async () => {
    await fs.chmod(stage, 0o755);
    await expect(DisposableRemovalHelper.open(stageHandle)).rejects.toThrow("private directory");
  });

  it("does not start a child for an already-cancelled operation", async () => {
    const before = await childPids();
    await expect(DisposableRemovalHelper.open(stageHandle, AbortSignal.abort(new Error("Cancelled cleanup")))).rejects.toThrow("Cancelled cleanup");
    expect(await childPids()).toEqual(before);
  });

  it("kills and reaps a stopped helper before cancellation rejects a pending operation", async () => {
    const before = new Set(await childPids());
    const controller = new AbortController();
    const helper = await openHelper(controller.signal);
    const pids = (await childPids()).filter(pid => !before.has(pid));
    expect(pids).toHaveLength(1);
    const pid = pids[0]!;
    process.kill(pid, "SIGSTOP");
    const pending = helper.assertLeases();
    await expect(helper.assertLeases()).rejects.toThrow("one command at a time");
    controller.abort(new Error("Cancelled cleanup"));
    await expect(pending).rejects.toThrow("Cancelled cleanup");
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("kills and reaps an unresponsive helper at the command deadline", async () => {
    const before = new Set(await childPids());
    const helper = await openHelper();
    const pids = (await childPids()).filter(pid => !before.has(pid));
    expect(pids).toHaveLength(1);
    const pid = pids[0]!;
    process.kill(pid, "SIGSTOP");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const rejected = expect(helper.assertLeases()).rejects.toThrow("exceeded its deadline");
    await vi.advanceTimersByTimeAsync(10_001);
    await rejected;
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("fails clearly and reaps the failed process when Python is unavailable", async () => {
    vi.stubEnv("PATH", "");
    await expect(DisposableRemovalHelper.open(stageHandle)).rejects.toThrow("requires Python 3");
  });

  it("bounds malformed helper output and reaps its producer", async () => {
    const binary = path.join(root, "python3");
    const pidFile = path.join(root, "producer.pid");
    await fs.writeFile(binary, `#!/usr/bin/python3\nimport os,sys,time\nopen(${JSON.stringify(pidFile)}, "w").write(str(os.getpid()))\nsys.stdout.write("x" * 65537)\nsys.stdout.flush()\ntime.sleep(30)\n`, { mode: 0o700 });
    vi.stubEnv("PATH", root);
    await expect(DisposableRemovalHelper.open(stageHandle)).rejects.toThrow("exceeds 64 KiB");
    const pid = Number(await fs.readFile(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

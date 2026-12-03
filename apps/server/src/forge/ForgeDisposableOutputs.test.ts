import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDirectoryIdentity } from "../directoryIdentity.js";
import { captureDisposableOutputs, isDisposableOutputs, isDisposableRemovalReceipt, removeDisposableOutputs as removeOutputs, type DisposableRemovalOwner } from "./ForgeDisposableOutputs.js";

let root: string;
let checkout: string;

let owner: DisposableRemovalOwner;
async function removeDisposableOutputs(identity: Parameters<typeof removeOutputs>[0], outputs: Parameters<typeof removeOutputs>[1], protectedPaths: string[], signal?: AbortSignal): Promise<void> {
  return removeOutputs(identity, outputs, protectedPaths, owner, signal);
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-disposable-outputs-"));
  checkout = path.join(root, "checkout");
  owner = { rootPath: root, stageParent: path.join(root, "removal"), workerId: "worker", attemptId: "attempt", commitSha: "a".repeat(40),
    save: async receipt => { owner.receipt = JSON.parse(JSON.stringify(receipt)); } };
  await fs.mkdir(path.join(checkout, "test-results", "coverage", "nested"), { recursive: true });
  await fs.writeFile(path.join(checkout, "test-results", "coverage", "index.html"), "Generated coverage\n");
  await fs.writeFile(path.join(checkout, "test-results", "coverage", "nested", "report.html"), "Generated detail\n");
  await fs.writeFile(path.join(checkout, "test-results", "valuable.json"), "Investigation evidence\n");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe("Explicit disposable output cleanup", () => {
  it("validates removal receipt identities and rejects incomplete or malformed authority", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const selected = "test-results/coverage/index.html";
    await removeDisposableOutputs(identity, await captureDisposableOutputs(identity, [selected]), []);
    const receipt = owner.receipt!;
    expect(isDisposableRemovalReceipt(receipt, owner.stageParent)).toBe(true);
    for (const invalid of [null, [], {}, { ...receipt, unexpected: true }, { ...receipt, state: "unknown" },
      { ...receipt, stagePath: path.join(root, "elsewhere") }, { ...receipt, bindingSha256: "invalid" },
      { ...receipt, directory: null }, { ...receipt, directory: { ...receipt.directory, dev: 1 } },
      { ...receipt, journal: null }, { ...receipt, journal: { ino: 1, birthtimeNs: "1" } },
      { ...receipt, journal: undefined }, { ...receipt, reason: "x".repeat(4097) }])
      expect(isDisposableRemovalReceipt(invalid, owner.stageParent)).toBe(false);
  });

  it("preserves a valuable replacement installed at the actual unlink boundary", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const selected = "test-results/coverage/index.html";
    const outputs = await captureDisposableOutputs(identity, [selected]);
    const file = path.join(checkout, selected);
    const unlink = fs.unlink.bind(fs);
    let replaced = false;
    vi.spyOn(fs, "unlink").mockImplementation(async target => {
      if (String(target).endsWith("/index.html")) {
        replaced = true;
        await fs.rename(file, path.join(root, "original.html"));
        await fs.writeFile(file, "New valuable content\n");
      }
      return unlink(target);
    });
    let failure: unknown;
    await removeDisposableOutputs(identity, outputs, []).catch(error => { failure = error; });
    if (replaced) expect(await fs.readFile(file, "utf8")).toBe("New valuable content\n");
    else {
      expect(failure).toBeUndefined();
      expect(vi.mocked(fs.unlink)).not.toHaveBeenCalledWith(expect.stringMatching(/\/index\.html$/u));
      await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
  it("records exact contents and removes only the selected generated output", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = JSON.parse(JSON.stringify(await captureDisposableOutputs(identity, ["test-results/coverage", "test-results/coverage/index.html"])));
    expect(isDisposableOutputs(outputs)).toBe(true);
    expect(outputs).toHaveLength(1);
    expect(outputs[0].parents.map((entry: { path: string }) => entry.path)).toEqual(["test-results"]);
    expect(outputs[0].contents.map((entry: { path: string }) => entry.path).sort()).toEqual([
      "test-results/coverage", "test-results/coverage/index.html", "test-results/coverage/nested", "test-results/coverage/nested/report.html",
    ]);
    await removeDisposableOutputs(identity, outputs, ["test-results/valuable.json"]);
    await expect(fs.lstat(path.join(checkout, "test-results", "coverage"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(checkout, "test-results", "valuable.json"), "utf8")).toBe("Investigation evidence\n");
  });

  it("normalizes selected parents across lexicographically adjacent sibling prefixes", async () => {
    const identity = await readDirectoryIdentity(checkout);
    await fs.mkdir(path.join(checkout, "test-results-coverage"));
    const outputs = await captureDisposableOutputs(identity, ["test-results", "test-results-coverage", "test-results/coverage"]);
    expect(outputs.map(output => output.path)).toEqual(["test-results", "test-results-coverage"]);
    expect(isDisposableOutputs(outputs)).toBe(true);
    const nested = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    expect(isDisposableOutputs([...outputs, ...nested])).toBe(false);
    await expect(removeDisposableOutputs(identity, outputs, ["test-results-coverage-sibling", "test-results/valuable.json"])).rejects.toThrow("overlaps retained content");
    expect(await fs.readFile(path.join(checkout, "test-results", "valuable.json"), "utf8")).toBe("Investigation evidence\n");
  });

  it("removes an explicitly selected regular file", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const selected = "test-results/coverage/index.html";
    await removeDisposableOutputs(identity, await captureDisposableOutputs(identity, [selected]), []);
    await expect(fs.lstat(path.join(checkout, selected))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(checkout, "test-results/coverage/nested/report.html"), "utf8")).toBe("Generated detail\n");
  });

  it("accepts unrelated retained file names containing control characters or Git metadata", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    await fs.writeFile(path.join(checkout, "line\nbreak.txt"), "Retained work");
    await fs.writeFile(path.join(checkout, "test-results", "another\nreport.txt"), "Retained report");
    await removeDisposableOutputs(identity, outputs, ["line\nbreak.txt", ".git/index", "test-results/another\nreport.txt"]);
    expect(await fs.readFile(path.join(checkout, "line\nbreak.txt"), "utf8")).toBe("Retained work");
  });

  it.each([".git", "bare"])("preserves selected output beneath a parent containing %s repository metadata", async kind => {
    const results = path.join(checkout, "test-results");
    if (kind === ".git") await fs.mkdir(path.join(results, ".git"));
    else {
      await fs.mkdir(path.join(results, "objects"));
      await fs.mkdir(path.join(results, "refs"));
      await fs.writeFile(path.join(results, "HEAD"), "ref: refs/heads/main\n");
    }
    await expect(captureDisposableOutputs(await readDirectoryIdentity(checkout), ["test-results/coverage"])).rejects.toThrow("repository history");
    expect(await fs.readFile(path.join(results, "coverage/index.html"), "utf8")).toBe("Generated coverage\n");
  });

  it.each(["test-results", "test-results/coverage", "test-results/coverage/index.html"])("preserves retained evidence overlapping %s", async retained => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    await expect(removeDisposableOutputs(identity, outputs, [retained])).rejects.toThrow("overlaps retained content");
    expect(await fs.readFile(path.join(checkout, "test-results/coverage/index.html"), "utf8")).toBe("Generated coverage\n");
  });

  it.each(["modified file", "new file", "new directory", "permissions", "replacement file", "replacement directory", "replacement parent"])("preserves every selected root when inspection finds a %s", async changed => {
    const identity = await readDirectoryIdentity(checkout);
    await fs.writeFile(path.join(checkout, "test-results", "disposable.txt"), "Another generated output");
    const outputs = await captureDisposableOutputs(identity, ["test-results/disposable.txt", "test-results/coverage"]);
    const coverage = path.join(checkout, "test-results", "coverage");
    const file = path.join(coverage, "index.html");
    if (changed === "modified file") {
      const stat = await fs.stat(file);
      await fs.writeFile(file, "Modified coverage\n");
      await fs.utimes(file, stat.atime, stat.mtime);
    } else if (changed === "new file") await fs.writeFile(path.join(coverage, "valuable.txt"), "New investigation");
    else if (changed === "new directory") await fs.mkdir(path.join(coverage, "valuable"));
    else if (changed === "permissions") await fs.chmod(file, (await fs.stat(file)).mode ^ 0o100);
    else if (changed === "replacement file") {
      await fs.rename(file, path.join(root, "original.html"));
      await fs.writeFile(file, "Generated coverage\n");
    } else if (changed === "replacement directory") {
      await fs.rename(coverage, path.join(root, "original-coverage"));
      await fs.mkdir(coverage);
    } else {
      await fs.rename(path.join(checkout, "test-results"), path.join(root, "original-results"));
      await fs.mkdir(path.join(checkout, "test-results"));
      await fs.rename(path.join(root, "original-results", "coverage"), coverage);
      await fs.rename(path.join(root, "original-results", "disposable.txt"), path.join(checkout, "test-results", "disposable.txt"));
    }
    await expect(removeDisposableOutputs(identity, outputs, [])).rejects.toThrow("changed");
    expect(await fs.readFile(path.join(checkout, "test-results", "disposable.txt"), "utf8")).toBe("Another generated output");
    expect((await fs.lstat(coverage)).isDirectory()).toBe(true);
  });

  it("preserves a replacement checkout even when the selected file names match", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    await fs.rename(checkout, path.join(root, "original-checkout"));
    await fs.mkdir(path.join(checkout, "test-results", "coverage"), { recursive: true });
    await fs.writeFile(path.join(checkout, "test-results", "coverage", "index.html"), "Replacement checkout");
    await expect(removeDisposableOutputs(identity, outputs, [])).rejects.toThrow("ownership changed");
    expect(await fs.readFile(path.join(checkout, "test-results", "coverage", "index.html"), "utf8")).toBe("Replacement checkout");
  });

  it("holds unexplained missing contents without inventing removal progress", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    await fs.unlink(path.join(checkout, "test-results/coverage/nested/report.html"));
    await fs.rmdir(path.join(checkout, "test-results/coverage/nested"));
    await expect(removeDisposableOutputs(identity, outputs, [])).rejects.toThrow();
    expect(await fs.readFile(path.join(checkout, "test-results/coverage/index.html"), "utf8")).toBe("Generated coverage\n");
    expect(owner.receipt).toBeUndefined();
  });

  it("can resume after cancellation interrupts removal", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    const controller = new AbortController();
    const { DisposableRemovalHelper } = await import("./ForgeDisposableRemovalHelper.js");
    const purge = DisposableRemovalHelper.prototype.purge;
    vi.spyOn(DisposableRemovalHelper.prototype, "purge").mockImplementation(async function (this: import("./ForgeDisposableRemovalHelper.js").DisposableRemovalHelper, ...args) {
      await purge.apply(this, args);
      controller.abort(new Error("Cleanup interrupted"));
    });
    await expect(removeDisposableOutputs(identity, outputs, [], controller.signal)).rejects.toThrow("Cleanup interrupted");
    vi.restoreAllMocks();
    await expect(removeDisposableOutputs(identity, outputs, [])).resolves.toBeUndefined();
  });

  it.each(["selected symlink", "nested symlink", "parent symlink", "hard link", "nested repository", "bare repository"])("rejects a %s without changing its source", async kind => {
    const coverage = path.join(checkout, "test-results/coverage");
    const outside = path.join(root, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "valuable.txt"), "Outside work");
    let selected = "test-results/coverage";
    if (kind === "selected symlink") {
      await fs.symlink(outside, path.join(checkout, "selected"));
      selected = "selected";
    } else if (kind === "nested symlink") await fs.symlink(outside, path.join(coverage, "outside"));
    else if (kind === "parent symlink") {
      await fs.symlink(outside, path.join(checkout, "linked"));
      selected = "linked/valuable.txt";
    } else if (kind === "hard link") await fs.link(path.join(outside, "valuable.txt"), path.join(coverage, "linked.txt"));
    else if (kind === "nested repository") await fs.mkdir(path.join(coverage, ".git"));
    else {
      await fs.mkdir(path.join(coverage, "objects"));
      await fs.mkdir(path.join(coverage, "refs"));
      await fs.writeFile(path.join(coverage, "HEAD"), "ref: refs/heads/main\n");
    }
    await expect(captureDisposableOutputs(await readDirectoryIdentity(checkout), [selected])).rejects.toThrow();
    expect(await fs.readFile(path.join(outside, "valuable.txt"), "utf8")).toBe("Outside work");
    expect(await fs.readFile(path.join(coverage, "index.html"), "utf8")).toBe("Generated coverage\n");
  });

  it("rejects symbolic-link replacement while opening a selected file", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const file = path.join(checkout, "test-results/coverage/index.html");
    const outside = path.join(root, "outside.txt");
    await fs.writeFile(outside, "Outside work");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      if (String(target).endsWith("/index.html") && flags === (constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)) {
        await fs.unlink(file);
        await fs.symlink(outside, file);
      }
      return open(target, flags, mode);
    });
    await expect(captureDisposableOutputs(identity, ["test-results/coverage"])).rejects.toMatchObject({ code: "ELOOP" });
    expect(await fs.readFile(outside, "utf8")).toBe("Outside work");
  });

  it("preserves a file replaced after preflight and before removal", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    const file = path.join(checkout, "test-results/coverage/index.html");
    const { DisposableRemovalHelper } = await import("./ForgeDisposableRemovalHelper.js");
    const claim = DisposableRemovalHelper.prototype.claim;
    vi.spyOn(DisposableRemovalHelper.prototype, "claim").mockImplementation(async function (this: import("./ForgeDisposableRemovalHelper.js").DisposableRemovalHelper, ...args) {
      if (args[1] === "index.html") {
        await fs.rename(file, path.join(root, "original.html"));
        await fs.writeFile(file, "New valuable content");
      }
      return claim.apply(this, args);
    });
    await expect(removeDisposableOutputs(identity, outputs, [])).rejects.toThrow("changed");
    expect(owner.receipt?.state).toBe("held");
    const slots = await fs.readdir(owner.receipt!.stagePath);
    expect(await Promise.all(slots.map(slot => fs.readFile(path.join(owner.receipt!.stagePath, slot), "utf8").catch(() => "")))).toContain("New valuable content");
  });

  it("rejects socket files without opening a blocking stream", async () => {
    const socket = path.join(checkout, "service.sock");
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
    try {
      await expect(captureDisposableOutputs(await readDirectoryIdentity(checkout), ["service.sock"])).rejects.toThrow("special file");
      expect((await fs.lstat(socket)).isSocket()).toBe(true);
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });

  it("rejects malformed recorded inventories and unsafe selections", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    for (const unsafe of ["", ".", "../escape", "/escape", "test-results//coverage", "test-results\\coverage", ".git", "test-results/coverage/.git", "control\nname", "control\x7fname"])
      await expect(captureDisposableOutputs(identity, [unsafe])).rejects.toThrow("safe repository-relative paths");
    for (const invalid of [null, {}, [outputs[0], outputs[0]], [{ ...outputs[0], parents: [] }], [{ ...outputs[0], contents: [] }],
      [{ ...outputs[0], contents: [outputs[0]!.contents[0], outputs[0]!.contents[0]] }],
      [{ ...outputs[0], contents: [{ path: "test-results/coverage/unknown/child", kind: "file", fingerprint: "a".repeat(64) }] }],
      [{ ...outputs[0], contents: [{ path: "../escape", kind: "file", fingerprint: "a".repeat(64) }] }],
      [{ ...outputs[0], contents: [{ path: "test-results/coverage", kind: "file", fingerprint: "invalid" }] }]]) expect(isDisposableOutputs(invalid)).toBe(false);
    await expect(removeDisposableOutputs(identity, undefined as never, [])).rejects.toThrow("invalid recorded inventory");
  });

  it("rejects unrecordable file-name bytes", async () => {
    const file = Buffer.concat([Buffer.from(`${checkout}/test-results/coverage/`), Buffer.from([0xff])]);
    await fs.writeFile(file, "Preserve original bytes");
    await expect(captureDisposableOutputs(await readDirectoryIdentity(checkout), ["test-results/coverage"])).rejects.toThrow("unsafe file name");
    expect(await fs.readFile(file, "utf8")).toBe("Preserve original bytes");
  });

  it("stops cancelled capture and removal without changing any content", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["test-results/coverage"]);
    const signal = AbortSignal.abort(new Error("Cancelled inspection"));
    await expect(captureDisposableOutputs(identity, ["test-results/coverage"], signal)).rejects.toThrow("Cancelled inspection");
    await expect(removeDisposableOutputs(identity, outputs, [], signal)).rejects.toThrow("Cancelled inspection");
    expect(await fs.readFile(path.join(checkout, "test-results/coverage/index.html"), "utf8")).toBe("Generated coverage\n");
  });

  it("rejects outputs above the independent 512 MiB read budget before reading their contents", async () => {
    const large = path.join(checkout, "generated.bin");
    await fs.writeFile(large, "");
    await fs.truncate(large, 512 * 1024 * 1024 + 1);
    await expect(captureDisposableOutputs(await readDirectoryIdentity(checkout), ["generated.bin"])).rejects.toThrow("512 MiB");
    expect((await fs.lstat(large)).size).toBe(512 * 1024 * 1024 + 1);
  });

  it("preserves selected output on another filesystem before opening its content", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await lstat(...args);
      return String(args[0]).endsWith("/index.html")
        ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: BigInt(stat.dev) + 1n })
        : stat;
    });
    await expect(captureDisposableOutputs(identity, ["test-results/coverage"])).rejects.toThrow("filesystem boundary");
    expect(await fs.readFile(path.join(checkout, "test-results/coverage/index.html"), "utf8")).toBe("Generated coverage\n");
  });

  it("stops after the independent 60 second inspection deadline", async () => {
    const identity = await readDirectoryIdentity(checkout);
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(60_001);
    await expect(captureDisposableOutputs(identity, ["test-results/coverage"])).rejects.toThrow("60 seconds");
    expect(await fs.readFile(path.join(checkout, "test-results/coverage/index.html"), "utf8")).toBe("Generated coverage\n");
  });

  it("bounds directory enumeration before inspecting excessive child contents", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const opendir = fs.opendir.bind(fs);
    vi.spyOn(fs, "opendir").mockImplementation(async (target, options) => {
      const directory = await opendir(target, options);
      let entries = 0;
      vi.spyOn(directory, "read").mockImplementation(async () => ({ name: `generated-${entries++}` }) as never);
      return directory;
    });
    await expect(captureDisposableOutputs(identity, ["test-results/coverage"])).rejects.toThrow("65536 entries");
    expect(await fs.readFile(path.join(checkout, "test-results/coverage/index.html"), "utf8")).toBe("Generated coverage\n");
  });
});

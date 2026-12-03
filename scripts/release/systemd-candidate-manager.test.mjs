import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { SystemdCandidateManager } from "./systemd-candidate-manager.mjs";

const roots = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function control() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "candidate-control-write-"),
  );
  roots.push(root);
  const file = path.join(root, "permit.json");
  await fs.writeFile(file, JSON.stringify({ nonce: "original" }), {
    mode: 0o644,
  });
  // Exercise the real default writer only; no manager command or candidate is started.
  const write = (value) =>
    new SystemdCandidateManager().io.writeFile(file, JSON.stringify(value));
  return { root, file, write };
}

it.each(["writeFile", "chmod", "sync", "close", "rename"])(
  "S1-F1 preserves the old control and removes its owned temporary after an injected %s error",
  async (step) => {
    const f = await control();
    const failure = Object.assign(new Error(`Injected ${step} error`), {
      code: "EIO",
    });
    const open = fs.open.bind(fs);
    if (step === "rename")
      vi.spyOn(fs, "rename").mockRejectedValueOnce(failure);
    else
      vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
        const handle = await open(file, ...args);
        if (
          String(file).startsWith(f.file + ".") &&
          String(file).endsWith(".tmp")
        ) {
          const original = handle[step].bind(handle);
          handle[step] = async (...values) => {
            await original(...values);
            throw failure;
          };
        }
        return handle;
      });
    await expect(f.write({ nonce: "replacement" })).rejects.toBe(failure);
    expect(JSON.parse(await fs.readFile(f.file, "utf8"))).toEqual({
      nonce: "original",
    });
    // Inspect before afterEach removes the fixture; teardown must not hide leftovers.
    expect(await fs.readdir(f.root)).toEqual(["permit.json"]);
  },
);

it("S1-F1 preserves a foreign file when exclusive creation fails", async () => {
  const f = await control();
  const open = fs.open.bind(fs);
  let foreign;
  vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
    if (String(file).startsWith(f.file + ".")) {
      foreign = String(file);
      await fs.writeFile(file, "foreign checkpoint", { flag: "wx" });
    }
    return open(file, ...args);
  });
  const unlink = vi.spyOn(fs, "unlink");
  await expect(f.write({ nonce: "replacement" })).rejects.toMatchObject({
    code: "EEXIST",
  });
  expect(unlink).not.toHaveBeenCalled();
  expect(await fs.readFile(foreign, "utf8")).toBe("foreign checkpoint");
  expect(JSON.parse(await fs.readFile(f.file, "utf8"))).toEqual({
    nonce: "original",
  });
});

it.each(["file", "symlink"])(
  "S1-F1 preserves a substituted %s after a write error",
  async (kind) => {
    const f = await control();
    const failure = Object.assign(new Error("Injected write error"), {
      code: "EIO",
    });
    const open = fs.open.bind(fs);
    let temporary;
    vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
      const handle = await open(file, ...args);
      if (String(file).startsWith(f.file + ".")) {
        temporary = String(file);
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (...values) => {
          await write(...values);
          await fs.rename(file, path.join(f.root, "displaced-original"));
          if (kind === "file")
            await fs.writeFile(file, "foreign checkpoint", { flag: "wx" });
          else await fs.symlink(f.file, file);
          throw failure;
        };
      }
      return handle;
    });
    const rejected = await f
      .write({ nonce: "replacement" })
      .catch((error) => error);
    expect(rejected).toMatchObject({ cause: failure, code: "EIO" });
    expect(rejected.errors[1].message).toContain("ownership changed");
    if (kind === "file")
      expect(await fs.readFile(temporary, "utf8")).toBe("foreign checkpoint");
    else expect(await fs.readlink(temporary)).toBe(f.file);
    expect((await fs.readdir(f.root)).sort()).toEqual(
      ["displaced-original", "permit.json", path.basename(temporary)].sort(),
    );
    expect(JSON.parse(await fs.readFile(f.file, "utf8"))).toEqual({
      nonce: "original",
    });
  },
);

it("S1-F1 fences a replaced temporary before publication", async () => {
  const f = await control();
  const open = fs.open.bind(fs);
  let temporary;
  vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
    const handle = await open(file, ...args);
    if (String(file).startsWith(f.file + ".")) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        temporary = String(file);
        await fs.rename(file, path.join(f.root, "displaced-original"));
        await fs.writeFile(file, "foreign checkpoint", { flag: "wx" });
      };
    }
    return handle;
  });
  const rename = vi.spyOn(fs, "rename");
  await expect(f.write({ nonce: "replacement" })).rejects.toThrow(
    "ownership changed",
  );
  expect(rename.mock.calls.some(([, to]) => to === f.file)).toBe(false);
  expect(await fs.readFile(temporary, "utf8")).toBe("foreign checkpoint");
  expect(JSON.parse(await fs.readFile(f.file, "utf8"))).toEqual({
    nonce: "original",
  });
});

it("S1-F1 keeps the published destination after a directory-sync error", async () => {
  const f = await control();
  const failure = new Error("Injected directory sync error");
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (flags & constants.O_DIRECTORY) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        throw failure;
      };
    }
    return handle;
  });
  const unlink = vi.spyOn(fs, "unlink");
  await expect(f.write({ nonce: "replacement" })).rejects.toBe(failure);
  expect(unlink).not.toHaveBeenCalled();
  expect(JSON.parse(await fs.readFile(f.file, "utf8"))).toEqual({
    nonce: "replacement",
  });
  expect(await fs.readdir(f.root)).toEqual(["permit.json"]);
});

it("S1-F1 preserves the primary failure and reports refused cleanup", async () => {
  const f = await control();
  const failure = Object.assign(new Error("Injected rename error"), {
    code: "EIO",
  });
  const cleanupFailure = Object.assign(new Error("Injected unlink error"), {
    code: "EPERM",
  });
  vi.spyOn(fs, "rename").mockRejectedValueOnce(failure);
  vi.spyOn(fs, "unlink").mockRejectedValueOnce(cleanupFailure);
  const rejected = await f
    .write({ nonce: "replacement" })
    .catch((error) => error);
  expect(rejected).toMatchObject({
    cause: failure,
    code: "EIO",
    errors: [failure, cleanupFailure],
  });
  expect(
    (await fs.readdir(f.root)).filter((name) => name.endsWith(".tmp")),
  ).toHaveLength(1);
  expect(JSON.parse(await fs.readFile(f.file, "utf8"))).toEqual({
    nonce: "original",
  });
});

it("S1-F1 isolates concurrent explicit writes and publishes readable controls under a private umask", async () => {
  const f = await control();
  const previous = process.umask(0o077);
  try {
    await Promise.all([
      f.write({ nonce: "first" }),
      f.write({ nonce: "second" }),
    ]);
    expect(["first", "second"]).toContain(
      JSON.parse(await fs.readFile(f.file, "utf8")).nonce,
    );
    expect((await fs.stat(f.file)).mode & 0o777).toBe(0o644);
    expect(await fs.readdir(f.root)).toEqual(["permit.json"]);
  } finally {
    process.umask(previous);
  }
});

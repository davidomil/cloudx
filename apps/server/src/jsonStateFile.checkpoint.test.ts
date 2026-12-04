import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { JsonStateFile } from "./jsonStateFile.js";

afterEach(() => vi.restoreAllMocks());

const originalIdentity = 9007199254740992n;
const replacementIdentity = 9007199254740993n;

async function fixture() {
  const fixtures = process.env.CLOUDX_ACCOUNT_CHECKPOINT_FIXTURES;
  if (!fixtures || !path.isAbsolute(fixtures))
    throw new Error("Owned checkpoint fixture root required.");
  await fs.mkdir(fixtures, { recursive: true });
  const root = await fs.mkdtemp(path.join(fixtures, "document-"));
  const file = path.join(root, "state.json");
  const document = { version: 1, accounts: [] };
  await fs.writeFile(file, JSON.stringify(document), { mode: 0o600 });
  const state = new JsonStateFile(root, "state.json", "Test account document");
  return {
    root,
    file,
    document,
    capture: () => state.readAndSync(1024, (value) => value),
  };
}

function replaceNamedIdentity(
  target: string,
  field: "ino" | "dev",
  namedIdentity = replacementIdentity,
  descriptorIdentity = originalIdentity,
) {
  const originalOpen = fs.open.bind(fs);
  const originalLstat = fs.lstat.bind(fs);
  const closes: ReturnType<typeof vi.spyOn>[] = [];
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await originalOpen(...args);
    closes.push(vi.spyOn(handle, "close"));
    if (args[0] === target) {
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, "stat").mockImplementation(async (options) =>
        Object.assign(await stat(options), {
          [field]: options?.bigint
            ? descriptorIdentity
            : Number(descriptorIdentity),
        }),
      );
    }
    return handle;
  });
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    const actual = await originalLstat(...args);
    return args[0] === target
      ? Object.assign(actual, {
          [field]: args[1]?.bigint ? namedIdentity : Number(namedIdentity),
        })
      : actual;
  });
  return closes;
}

it.each([
  ["file inode", "file", "ino"],
  ["directory inode", "root", "ino"],
  ["file device", "file", "dev"],
  ["directory device", "root", "dev"],
] as const)(
  "refuses rounded %s aliases during document capture",
  async (_name, target, field) => {
    const f = await fixture();
    expect(Number(originalIdentity)).toBe(Number(replacementIdentity));
    const closes = replaceNamedIdentity(f[target], field);
    await expect(f.capture()).rejects.toThrow(/ownership changed/i);
    expect(closes).toHaveLength(2);
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["file inode", "file", "ino"],
  ["directory inode", "root", "ino"],
  ["file device", "file", "dev"],
  ["directory device", "root", "dev"],
] as const)(
  "captures an unchanged large %s exactly",
  async (_name, target, field) => {
    const f = await fixture();
    const closes = replaceNamedIdentity(f[target], field, originalIdentity);
    await expect(f.capture()).resolves.toEqual(f.document);
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
  },
);

it("refuses an ordinary named file inode mismatch", async () => {
  const f = await fixture();
  replaceNamedIdentity(f.file, "ino", 101n, 100n);
  await expect(f.capture()).rejects.toThrow(/ownership changed/i);
});

it.each(["ino", "dev", "mtimeNs", "ctimeNs"] as const)(
  "refuses an exact descriptor %s change after synchronization",
  async (field) => {
    const f = await fixture();
    const originalOpen = fs.open.bind(fs);
    const closes: ReturnType<typeof vi.spyOn>[] = [];
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      closes.push(vi.spyOn(handle, "close"));
      if (args[0] === f.file) {
        const stat = handle.stat.bind(handle);
        let reads = 0;
        vi.spyOn(handle, "stat").mockImplementation(async (options) => {
          const identity =
            reads++ === 0 ? originalIdentity : replacementIdentity;
          return Object.assign(await stat(options), {
            [field]: options?.bigint ? identity : Number(identity),
          });
        });
      }
      return handle;
    });
    await expect(f.capture()).rejects.toThrow(/document changed/i);
    expect(closes).toHaveLength(2);
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["hard links", "nlink", 2n],
  ["foreign owner", "uid", BigInt(process.getuid!()) + 1n],
  ["negative size", "size", -1n],
  ["oversized document", "size", 1025n],
] as const)(
  "refuses exact bigint metadata with %s",
  async (_name, field, value) => {
    const f = await fixture();
    const originalOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] === f.file) {
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, "stat").mockImplementation(async (options) =>
          Object.assign(await stat(options), {
            [field]: options?.bigint ? value : Number(value),
          }),
        );
      }
      return handle;
    });
    await expect(f.capture()).rejects.toThrow(/bounded original regular file/i);
  },
);

it("accepts the exact byte bound and refuses a document one byte longer", async () => {
  const f = await fixture();
  const size = Buffer.byteLength(JSON.stringify(f.document));
  const state = new JsonStateFile(
    f.root,
    "state.json",
    "Test account document",
  );
  await expect(state.readAndSync(size, (value) => value)).resolves.toEqual(
    f.document,
  );
  await expect(state.readAndSync(size - 1, (value) => value)).rejects.toThrow(
    /bounded/i,
  );
});

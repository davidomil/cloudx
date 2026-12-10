import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ReleaseJournal } from "./journal.mjs";
import { canonicalJson } from "./manifest.mjs";

const directories = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-journal-source-"));
  directories.push(directory);
  const root = path.join(directory, "installation");
  const journal = new ReleaseJournal(root);
  await journal.withTransaction(state => {
    state.leases["unknown:remote"] = { kind: "unknown", components: [], consumer: { hold: true } };
  });
  const snapshot = () => journal.readExisting(state => JSON.parse(canonicalJson(state)));
  return { directory, root, journal, snapshot };
}

it.each(["root", "file"])("keeps the original journal %s immutable without freezing mutable metrics", async property => {
  const source = await fixture();
  const original = source.journal[property];
  expect(Object.getOwnPropertyDescriptor(source.journal, property)).toEqual({
    value: original, enumerable: true, writable: false, configurable: false,
  });
  expect(Reflect.set(source.journal, property, "/foreign")).toBe(false);
  expect(Reflect.defineProperty(source.journal, property, { value: "/foreign" })).toBe(false);
  expect(Reflect.deleteProperty(source.journal, property)).toBe(false);
  expect(() => { source.journal[property] = "/foreign"; }).toThrow(TypeError);
  expect(source.journal[property]).toBe(original);
  expect(source.journal.metrics.reads).toBeDefined();
  await expect(source.journal.withTransaction(() => undefined)).resolves.toBeUndefined();
});

it.each(["read", "transaction"].flatMap(operation => ["root", "file"].map(property => [operation, property])))(
  "rejects a %s preamble %s substitution without opening another registry", async (operation, property) => {
    const source = await fixture();
    const before = source.snapshot();
    const original = source.journal[property];
    const foreignRoot = path.join(source.directory, "foreign");
    await fs.mkdir(foreignRoot, { mode: 0o700 });
    const foreign = property === "root" ? foreignRoot : path.join(foreignRoot, "registry.sqlite");
    const open = fs.open;
    const realpath = fs.realpath;
    let substituted, attempted = false, foreignOpens = 0;
    vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
      if (String(file).startsWith(foreignRoot)) {
        foreignOpens++;
        throw Error("Inert foreign registry open trap.");
      }
      return open(file, ...args);
    });
    vi.spyOn(fs, "realpath").mockImplementation(async (file, ...args) => {
      const result = await realpath(file, ...args);
      if (!attempted && file === source.root) {
        attempted = true;
        substituted = Reflect.set(source.journal, property, foreign);
      }
      return result;
    });
    let failure;
    try {
      if (operation === "read") await source.journal.read();
      else await source.journal.withTransaction(() => undefined);
    } catch (reason) { failure = reason; }
    expect(attempted).toBe(true);
    expect(substituted).toBe(false);
    expect(foreignOpens).toBe(0);
    expect(failure).toBeUndefined();
    expect(source.journal[property]).toBe(original);
    expect(source.snapshot()).toEqual({ ...before, revision: before.revision + (operation === "transaction" ? 1 : 0) });
    await expect(fs.lstat(path.join(foreignRoot, "registry.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

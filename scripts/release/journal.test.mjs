import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  ReleaseJournal,
  dependencyRoots,
  findPreparedManifest,
  unfinishedOperation,
  writeDurableJson,
} from "./journal.mjs";

const roots = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});
it.each(["writeFile", "sync", "close", "rename"])(
  "S1-F1 preserves the old checkpoint and removes its owned temporary after an injected %s error",
  async (step) => {
    const journal = await fixture();
    const file = path.join(journal.root, "checkpoint.json");
    await writeDurableJson(file, { revision: 1 });
    const failure = Object.assign(new Error(`Injected ${step} error`), {
      code: "ENOSPC",
    });
    const open = fs.open.bind(fs);
    if (step === "rename")
      vi.spyOn(fs, "rename").mockRejectedValueOnce(failure);
    else
      vi.spyOn(fs, "open").mockImplementation(async (name, ...args) => {
        const handle = await open(name, ...args);
        if (
          String(name).startsWith(file + ".") &&
          String(name).endsWith(".tmp")
        ) {
          const original = handle[step].bind(handle);
          handle[step] = async (...values) => {
            await original(...values);
            throw failure;
          };
        }
        return handle;
      });
    await expect(writeDurableJson(file, { revision: 2 })).rejects.toBe(failure);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      revision: 1,
    });
    expect(await fs.readdir(journal.root)).toEqual(["checkpoint.json"]);
  },
);

it("S1-F1 keeps a published checkpoint and its primary directory-sync failure when close also fails", async () => {
  const journal = await fixture();
  const file = path.join(journal.root, "checkpoint.json");
  await writeDurableJson(file, { revision: 1 });
  const syncFailure = Object.assign(
    new Error("Injected directory sync error"),
    { code: "ENOSPC" },
  );
  const closeFailure = Object.assign(
    new Error("Injected directory close error"),
    { code: "EIO" },
  );
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (name, flags, ...args) => {
    const handle = await open(name, flags, ...args);
    if (flags & constants.O_DIRECTORY) {
      const sync = handle.sync.bind(handle),
        close = handle.close.bind(handle);
      handle.sync = async () => {
        await sync();
        throw syncFailure;
      };
      handle.close = async () => {
        await close();
        throw closeFailure;
      };
    }
    return handle;
  });
  const rejected = await writeDurableJson(file, { revision: 2 }).catch(
    (error) => error,
  );
  expect(rejected).toMatchObject({
    cause: syncFailure,
    code: "ENOSPC",
    errors: [syncFailure, closeFailure],
  });
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ revision: 2 });
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  expect(await fs.readdir(journal.root)).toEqual(["checkpoint.json"]);
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-indexed-release-"));
  roots.push(root);
  return new ReleaseJournal(root);
}
const digest = `sha256:${"a".repeat(64)}`;
const operation = (id, stage = "ready") => ({
  id,
  stage,
  manifestDigest: digest,
  manifest: { components: [{ digest }] },
  previous: null,
});

it("updates a selection beyond the old 16 MiB registry limit without reading conversation rows", async () => {
  const journal = await fixture();
  await journal.withTransaction((state) => {
    for (let i = 0; i < 2048; i++)
      state.bindings[`codex:${i}`] = {
        conversationId: String(i),
        metadata: "x".repeat(9000),
      };
    state.operations.prepared = operation("prepared");
    state.leases.resume = { components: [digest] };
  });
  expect((await fs.stat(journal.file)).size).toBeGreaterThan(16 * 1024 * 1024);
  journal.metrics = { reads: {}, writes: {}, enumerations: {} };
  await journal.withTransaction((state) => {
    expect(unfinishedOperation(state).id).toBe("prepared");
    expect(findPreparedManifest(state, digest).manifestDigest).toBe(digest);
    const prepared = state.operations.prepared;
    prepared.stage = "committed";
    state.active = {
      generation: 1,
      manifestDigest: digest,
      components: [digest],
    };
    expect(dependencyRoots(state)).toEqual(new Set([digest]));
  });
  expect(journal.metrics.reads.bindings ?? 0).toBe(0);
  expect(journal.metrics.enumerations).toEqual({});
  expect(journal.metrics.writes).toEqual({ operations: 1 });
  expect((await journal.read()).bindings["codex:2047"].conversationId).toBe(
    "2047",
  );
});

it("rolls back selection, record writes and protection roots together", async () => {
  const journal = await fixture();
  await expect(
    journal.withTransaction((state) => {
      state.operations.first = operation("first");
      state.leases.live = { components: [digest] };
      expect(dependencyRoots(state).has(digest)).toBe(true);
      state.active = {
        generation: 1,
        manifestDigest: digest,
        components: [digest],
      };
      throw new Error("injected before commit");
    }),
  ).rejects.toThrow("injected");
  const state = await journal.read();
  expect(state.active).toBeNull();
  expect(state.operations.first).toBeUndefined();
  expect(dependencyRoots(state).size).toBe(0);
});

it("rejects nested transactions and stale read views", async () => {
  const journal = await fixture();
  const old = await journal.read();
  await journal.withTransaction((state) => {
    state.bindings.new = { id: "new" };
  });
  expect(() => old.bindings.new).toThrow("view changed");
  await expect(
    journal.withTransaction(() => journal.withTransaction(() => {})),
  ).rejects.toThrow("Nested");
});

it("serializes concurrent reducers and commits nested record mutations", async () => {
  const journal = await fixture();
  await journal.withTransaction((state) => {
    state.bindings.counter = { count: 0 };
  });
  await Promise.all(
    Array.from({ length: 10 }, () =>
      journal.withTransaction(async (state) => {
        const counter = state.bindings.counter;
        await Promise.resolve();
        counter.count++;
      }),
    ),
  );
  expect((await journal.read()).bindings.counter.count).toBe(10);
});

it("refuses linked or permissive metadata files", async () => {
  const journal = await fixture();
  await journal.initialize();
  await fs.chmod(journal.file, 0o644);
  await expect(journal.read()).rejects.toThrow("private owned");
  await fs.chmod(journal.file, 0o600);
  const target = path.join(journal.root, "other.sqlite");
  await fs.rename(journal.file, target);
  await fs.symlink(target, journal.file);
  await expect(journal.read()).rejects.toMatchObject({ code: "ELOOP" });
});

it("keeps a crashed transaction atomic and excludes a second installer process", async () => {
  const journal = await fixture();
  await journal.initialize();
  const module = pathToFileURL(
    path.resolve("scripts/release/journal.mjs"),
  ).href;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { ReleaseJournal, dependencyRoots } from ${JSON.stringify(module)};
    const j=new ReleaseJournal(${JSON.stringify(journal.root)});
    await j.withTransaction(async s => {
      s.operations.crashed=${JSON.stringify(operation("crashed"))};
      s.leases.protected={components:[${JSON.stringify(digest)}]};
      dependencyRoots(s);
      process.stdout.write('transaction-open');
      await new Promise(()=>{});
    });`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
      child.once("exit", () =>
        reject(new Error("Installer exited before admission")),
      );
    });
    await expect(journal.withTransaction(() => {})).rejects.toThrow("busy");
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  const recovered = await journal.read();
  expect(recovered.operations.crashed).toBeUndefined();
  expect(dependencyRoots(recovered).size).toBe(0);
  await journal.withTransaction((state) => {
    state.operations.successor = operation("successor");
  });
  expect((await journal.read()).operations.successor.stage).toBe("ready");
});

it("rejects NUL keys without overwriting or deleting another record", async () => {
  const journal = await fixture();
  await journal.withTransaction((state) => {
    state.bindings.existing = { identity: "original" };
  });
  for (const change of [
    (state) => {
      state.bindings["existing\0suffix"] = { identity: "replacement" };
    },
    (state) => {
      delete state.bindings["existing\0suffix"];
    },
  ])
    await expect(journal.withTransaction(change)).rejects.toThrow("record key");
  const state = await journal.read();
  expect(state.bindings.existing).toEqual({ identity: "original" });
  expect(() => state.bindings["existing\0suffix"]).toThrow("record key");
});

it("rejects replacement of indexed maps and does not silently ignore a legacy prototype journal", async () => {
  const journal = await fixture();
  await expect(
    journal.withTransaction((state) => {
      state.bindings = {};
    }),
  ).rejects.toThrow();
  const legacy = await fixture();
  await fs.writeFile(path.join(legacy.root, "journal.json"), '{"revision":1}');
  await expect(legacy.read()).rejects.toThrow("explicit adoption");
  await expect(fs.stat(legacy.file)).rejects.toMatchObject({ code: "ENOENT" });
});

import fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { assertManagedRestartGrant, consumeManagedRestartGrant } from "./installation-restart-reconciler.mjs";
import { canonicalJson } from "./manifest.mjs";
import { producedCheckpointFixture } from "./fixtures/managed-produced-checkpoint-source.mjs";
import { logicalRows } from "./fixtures/managed-epoch-source.mjs";

const fixtures = [];
afterEach(async () => {
  const errors = [];
  for (const fixture of fixtures.splice(0).reverse()) {
    try { await fixture.close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Owned produced-checkpoint fixtures did not close.");
});

async function fixture(mode) {
  const value = await producedCheckpointFixture(mode);
  fixtures.push(value);
  return value;
}

function snapshot(journal) {
  return journal.readManagedEpochSnapshot((state, storageDigest) => ({ state: canonicalJson(state), storageDigest }));
}

function assertUnknownHolds(journal) {
  journal.readExisting(state => {
    expect(state.leases["unknown-remote"].consumer.unresolved).toBe(true);
    expect(state.leases["unknown-remote"].components).toEqual(["sha256:" + "e".repeat(64)]);
    expect(state.pendingRebinds["unknown-account"]).toEqual({ stage: "unknown", hold: true });
  });
  expect(logicalRows(journal).protection_roots).toContainEqual({
    source: "unknown", id: "original-root", digest: "sha256:" + "e".repeat(64),
  });
}

it("admits the exact privately produced live checkpoint for a modeled cold kernel boot without settling any rows", async () => {
  const value = await fixture("cold-boot");
  const before = logicalRows(value.journal);
  expect(value.checkpoint.seal).toBeNull();
  expect(JSON.stringify(value.checkpoint)).toBe(value.producedJson);
  const original = await value.acquire();
  await assertManagedRestartGrant(original.grant, { custody: original.custody });
  const transition = value.journal.readManagedEpochSnapshot((state, storageDigest) =>
    consumeManagedRestartGrant(original.grant, { custody: original.custody, state, storageDigest }));
  expect(transition.mode).toBe("cold-boot");
  expect(transition.previous.identity).toEqual(value.checkpoint.host);
  expect(transition.previous.epoch).toBe(value.checkpoint.epoch);
  expect(transition.next.epoch).toBe(value.checkpoint.epoch + 1);
  expect(transition.next.identity).toEqual(original.custody.identity);
  expect(JSON.stringify(value.checkpoint)).toBe(value.producedJson);
  expect(logicalRows(value.journal)).toEqual(before);
  assertUnknownHolds(value.journal);
});

it("refuses that unmodified null-seal checkpoint on the same boot even when old C ended and all modeled trees are empty", async () => {
  const value = await fixture("same-boot");
  const before = logicalRows(value.journal);
  expect(await value.io.processIdentity(value.checkpoint.host.pid)).toBeNull();
  for (const tree of value.checkpoint.localTrees)
    expect(await value.io.observeLocalTree(tree.controlGroup)).toEqual({ device: tree.device, inode: tree.inode, populated: false });
  expect(value.checkpoint.seal).toBeNull();
  await expect(value.acquire()).rejects.toThrow(/exact original sealed epoch/);
  expect(JSON.stringify(value.checkpoint)).toBe(value.producedJson);
  expect(logicalRows(value.journal)).toEqual(before);
  assertUnknownHolds(value.journal);
});

it.each(["protection_roots", "manifests"])("revokes an actual produced-checkpoint grant for committed WAL-only %s changes", async table => {
  const value = await fixture("cold-boot");
  const original = await value.acquire();
  const writer = new DatabaseSync(value.journal.file);
  value.resources.push({ database: writer });
  writer.exec("PRAGMA wal_autocheckpoint=0");
  const before = snapshot(value.journal);
  const mainBytes = await fs.readFile(value.journal.file);
  if (table === "protection_roots")
    writer.prepare("INSERT INTO protection_roots VALUES(?,?,?)").run("late-unknown", "late-root", "sha256:" + "f".repeat(64));
  else
    writer.prepare("INSERT INTO manifests VALUES(?,?)").run("sha256:" + "f".repeat(64), '{"lateUnknown":true}');
  const after = snapshot(value.journal);
  expect(await fs.readFile(value.journal.file)).toEqual(mainBytes);
  expect(after.state).toBe(before.state);
  expect(after.storageDigest).not.toBe(before.storageDigest);
  await expect(assertManagedRestartGrant(original.grant, { custody: original.custody })).rejects.toThrow(/snapshot|registry|storage/i);
  expect(() => value.journal.readManagedEpochSnapshot((state, storageDigest) =>
    consumeManagedRestartGrant(original.grant, { custody: original.custody, state, storageDigest }))).toThrow();
  expect(JSON.stringify(value.checkpoint)).toBe(value.producedJson);
  assertUnknownHolds(value.journal);
});

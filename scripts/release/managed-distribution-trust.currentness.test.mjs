import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalJson } from "./manifest.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { ManagedDistributionTrust, sourceForCatalog } from "./managed-distribution-trust.mjs";
import { ManagedHostRuntime, ManagedReleaseSelection } from "./managed-host-runtime.mjs";
import { ManagedStartupSeed } from "./managed-startup-seed.mjs";
import { managedSeedFixture, removeManagedSeedFixture } from "./fixtures/managed-startup-seed.mjs";

const trustFile = "/etc/cloudx/release-trust.json";
const fixed = new Set(["/", "/etc", "/etc/cloudx", trustFile]);
const actual = { lstat: fs.lstat, realpath: fs.realpath, open: fs.open, readFile: fs.readFile };
const roots = [];
let model;

beforeEach(() => {
  model = { bytes: Buffer.alloc(0), ino: 10n, opens: 0, approvalReads: 0 };
  const info = file => ({ dev: 1n, ino: file === trustFile ? model.ino : BigInt([...fixed].indexOf(file) + 1),
    uid: 0n, gid: 0n, mode: file === trustFile ? 0o100444n : 0o040755n, nlink: 1n,
    size: file === trustFile ? BigInt(model.bytes.length) : 0n, mtimeNs: 1n, ctimeNs: 1n,
    isFile() { return file === trustFile; }, isDirectory() { return file !== trustFile; } });
  vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
    if (fixed.has(file)) return info(file);
    await model.onApprovalStat?.(file);
    return actual.lstat(file, options);
  });
  vi.spyOn(fs, "realpath").mockImplementation((file, options) => fixed.has(file) ? Promise.resolve(file) : actual.realpath(file, options));
  vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
    if (!fixed.has(file)) {
      if (String(file).endsWith(".json") && String(file).includes("approvals")) {
        model.approvalReads++;
        await model.onApprovalOpen?.(file);
      }
      return actual.open(file, ...args);
    }
    expect(file).toBe(trustFile);
    const stat = info(file);
    const bytes = Buffer.from(model.bytes);
    model.opens++;
    return { stat: async () => stat, close: async () => {}, read: async (buffer, offset, length, position) => {
      const count = Math.min(length, Math.max(0, bytes.length - position));
      bytes.copy(buffer, offset, position, position + count);
      await model.onTrustRead?.();
      return { bytesRead: count, buffer };
    } };
  });
  vi.spyOn(fs, "readFile").mockImplementation((file, ...args) => {
    if (fixed.has(file)) throw new Error("Fixed trust paths cannot use unbounded readFile.");
    return actual.readFile(file, ...args);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await removeManagedSeedFixture(root);
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-root-trust-inert-"));
  roots.push(root);
  const source = await managedSeedFixture(root);
  const keys = Object.fromEntries([...source.catalog.keys].map(([name, key]) => [name, key.export({ type: "spki", format: "pem" })]));
  model.bytes = Buffer.from(canonicalJson({ schema: 1, keys }) + "\n");
  const trust = await ManagedDistributionTrust.read();
  return { source, trust, catalog: trust.catalogAt(source.catalog.directory) };
}

it("retains the actual root producer through original selection and derived catalog admission", async () => {
  const { source, trust, catalog } = await fixture();
  const selected = await ManagedReleaseSelection.fromCatalog(catalog, source.selection);
  const derived = selected.catalogAt(catalog.directory);
  expect(sourceForCatalog(derived)).toBe(trust);
  const second = await ManagedReleaseSelection.fromCatalog(derived, source.selection);
  model.ino++;
  await expect(selected.assertCurrent()).rejects.toThrow(/trust|identity|changed/i);
  await expect(second.assertCurrent()).rejects.toThrow();
  expect(() => selected.catalogAt(catalog.directory)).toThrow();
});

it("rejects already replaced root trust before any approval read rather than copying detached keys", async () => {
  const { source, catalog } = await fixture();
  model.ino++;
  await expect(ManagedReleaseSelection.fromCatalog(catalog, source.selection)).rejects.toThrow(/trust|changed/i);
  expect(model.approvalReads).toBe(0);
});

it.each(["approval stat", "approval open"])("rejects root replacement during awaited %s", async phase => {
  const { source, catalog } = await fixture();
  let changed = false;
  const change = file => {
    if (!changed && String(file).startsWith(catalog.directory)) { changed = true; model.ino++; }
  };
  if (phase === "approval stat") model.onApprovalStat = change;
  else model.onApprovalOpen = change;
  await expect(ManagedReleaseSelection.fromCatalog(catalog, source.selection)).rejects.toThrow(/trust|changed/i);
  expect(changed).toBe(true);
  if (phase === "approval stat") expect(model.approvalReads).toBe(0);
});

it("checks root currentness after retained signed approval resolution before returning admission", async () => {
  const { source, catalog } = await fixture();
  const selected = await ManagedReleaseSelection.fromCatalog(catalog, source.selection);
  let changed = false;
  model.onApprovalOpen = () => { if (!changed) { changed = true; model.ino++; } };
  await expect(selected.assertCurrent()).rejects.toThrow(/trust|changed/i);
});

it("does not adopt mutated catalog keys or platform under a genuine private root association", async () => {
  const { source, trust } = await fixture();
  const catalog = trust.catalogAt(source.catalog.directory);
  catalog.keys.set("caller-label", [...catalog.keys.values()][0]);
  await expect(ManagedReleaseSelection.fromCatalog(catalog, source.selection)).rejects.toThrow(/trust|catalog/i);
  const other = trust.catalogAt(source.catalog.directory);
  other.platform = "linux-foreign";
  await expect(ManagedReleaseSelection.fromCatalog(other, source.selection)).rejects.toThrow();
  expect(model.approvalReads).toBe(0);
});

it("retains the same private root source through the actual inert seed publish/open/runtime chain", async () => {
  const { source, trust, catalog } = await fixture();
  await ManagedStartupSeed.publish({ catalog, distributionDirectory: source.distributionDirectory,
    destinationDirectory: source.destinationDirectory, selection: source.selection });
  const seed = await ManagedStartupSeed.open({ catalog: trust.catalogAt(path.join(source.destinationDirectory, "approvals")),
    seedDirectory: source.destinationDirectory, selection: source.selection });
  expect(sourceForCatalog(seed.catalog)).toBe(trust);
  const runtime = await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection);
  await runtime.assertCurrent();
  model.ino++;
  await expect(runtime.assertCurrent()).rejects.toThrow(/trust|changed/i);
  await expect(seed.assertCurrent()).rejects.toThrow();
  model.ino--;
  await expect(runtime.assertCurrent()).rejects.toThrow();
  await expect(seed.assertCurrent()).rejects.toThrow();
  expect(() => runtime.bridge()).toThrow();
});

it("keeps explicit publisher/inert-domain catalogs independent without falling back from failed root trust", async () => {
  const { source, catalog } = await fixture();
  model.ino++;
  await expect(ManagedReleaseSelection.fromCatalog(catalog, source.selection)).rejects.toThrow();
  const explicit = await ManagedReleaseSelection.fromCatalog(source.catalog, source.selection);
  expect(sourceForCatalog(explicit.catalogAt(source.catalog.directory))).toBeUndefined();
  await explicit.assertCurrent();
  const clone = new ApprovedReleaseCatalog({ directory: source.catalog.directory,
    trustedKeys: Object.fromEntries([...source.catalog.keys].map(([name, key]) => [name, key.export({ type: "spki", format: "pem" })])) });
  expect(sourceForCatalog(clone)).toBeUndefined();
});

it("captures the requested digest before the first root-source await", async () => {
  const { source, catalog } = await fixture();
  const input = { ...source.selection };
  let changed = false;
  model.onTrustRead = () => { if (!changed) { changed = true; input.digest = "sha256:" + "a".repeat(64); } };
  const selected = await ManagedReleaseSelection.fromCatalog(catalog, input);
  expect(changed).toBe(true);
  expect(selected.approvedDigest).toBe(source.digest);
});

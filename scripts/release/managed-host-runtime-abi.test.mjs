import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ManagedHostRuntime } from "./managed-host-runtime.mjs";
import { ManagedStartupSeed } from "./managed-startup-seed.mjs";
import { managedSeedFixture, removeManagedSeedFixture } from "./fixtures/managed-startup-seed.mjs";

const native = vi.hoisted(() => ({ dependencies: {}, calls: 0, loads: 0 }));
vi.mock("node:module", async importOriginal => {
  const original = await importOriginal();
  return { ...original, createRequire: (...arguments_) => {
    const require = original.createRequire(...arguments_);
    return file => {
      if (!file.endsWith("/bridge.node")) return require(file);
      native.loads++;
      const operation = () => { native.calls++; return { controlledLoaderFixture: true }; };
      return { contract: "cloudx-managed-host-bridge-v2", runtimeDependencies: () => native.dependencies,
        observeSelf: operation, observeService: operation, claimMain: operation, restrictNotifications: operation,
        waitParentRetirement: operation, ready: operation, placeSelfScope: operation, observeSelfScope: operation, observeRoleScope: operation };
    };
  } };
});

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeManagedSeedFixture(root);
  native.dependencies = {};
  native.calls = native.loads = 0;
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-runtime-abi-fixture-"));
  roots.push(root);
  const source = await managedSeedFixture(root);
  await ManagedStartupSeed.publish({ catalog: source.catalog, distributionDirectory: source.distributionDirectory,
    destinationDirectory: source.destinationDirectory, selection: source.selection });
  const seed = await ManagedStartupSeed.open({ catalog: source.catalogAt(path.join(source.destinationDirectory, "approvals")),
    seedDirectory: source.destinationDirectory, selection: source.selection });
  const component = source.manifest.components.find(component => component.id === "bridge");
  const directory = seed.store.componentPath(component.digest);
  native.dependencies = { "libsystemd.so.0": path.join(directory, "lib/libsystemd.so.0"), "libc.so.6": path.join(directory, "lib/libc.so.6") };
  return { runtime: await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection), seed };
}

it("checks exact loaded paths through the real facade with only a controlled nonnative loader fixture", async () => {
  const { runtime } = await fixture();
  expect(native.loads).toBe(0);
  expect(await runtime.bridge().observeSelf()).toEqual({ controlledLoaderFixture: true });
  expect(native.calls).toBe(1);
  expect(native.loads).toBe(1);
});

it.each(["foreign", "missing", "extra"])("refuses %s dladdr evidence before any facade operation and never retries", async kind => {
  const { runtime } = await fixture();
  if (kind === "foreign") native.dependencies["libc.so.6"] = native.dependencies["libsystemd.so.0"];
  if (kind === "missing") delete native.dependencies["libc.so.6"];
  if (kind === "extra") native.dependencies["foreign.so"] = "/foreign";
  await expect(runtime.bridge().observeSelf()).rejects.toThrow(/dependenc|dladdr/);
  expect(native.calls).toBe(0);
  await expect(runtime.assertCurrent()).rejects.toThrow();
});

it("revokes retained ABI before another operation after trust changes", async () => {
  const { runtime, seed } = await fixture();
  const bridge = runtime.bridge();
  await bridge.observeSelf();
  seed.catalog.keys.clear();
  await expect(bridge.observeService()).rejects.toThrow();
  expect(native.calls).toBe(1);
});

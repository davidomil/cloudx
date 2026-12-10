import fs from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { modeledPlacement, temporaryInstallation, releaseFixture } from "./fixtures/managed-placement-source.mjs";

const resources = [];
afterEach(async () => {
  for (const resource of resources.splice(0)) await releaseFixture(resource);
});

async function createFixture() {
  const module = await import("./managed-host-installer.mjs");
  const temporary = await temporaryInstallation();
  resources.push(temporary);
  const owner = await modeledPlacement();
  const input = { ...owner, root: temporary.root, domains: ["sessions", "accounts"], hostInstanceId: "managed-A" };
  delete input.state;
  delete input.bridge;
  return { ...module, ...owner, ...temporary, input };
}

it("allocates a genuinely absent root with original directory handles and exclusive actual lock", async () => {
  const fixture = await createFixture();
  const allocated = await fixture.ManagedHostInstaller.allocate(fixture.input);
  resources.push(allocated);
  expect(allocated.custody.identity.pid).toBe(process.pid);
  await fixture.assertManagedInstallerGrant(allocated.grant, { root: fixture.root, domains: fixture.input.domains,
    custody: allocated.custody, consume: true });
  await expect(fixture.assertManagedInstallerGrant(allocated.grant, { root: fixture.root, domains: fixture.input.domains,
    custody: allocated.custody })).rejects.toThrow(/unused|consumed/);
  await fixture.assertManagedInstallerCustody(allocated.grant, { root: fixture.root, custody: allocated.custody });
  expect((await fs.stat(fixture.root)).mode & 0o777).toBe(0o700);
});

for (const change of [
  input => ({ ...input, invocation: { ...input.invocation } }),
  input => ({ ...input, domains: ["../escape"] }),
  input => ({ ...input, domains: ["sessions", "sessions"] }),
  input => ({ ...input, domains: [] }),
  input => ({ ...input, pid: 0 }),
  input => ({ ...input, hostInstanceId: "invalid host" }),
  input => ({ ...input, root: "relative" }),
]) it("rejects malformed allocation semantics before creating any root", async () => {
  const fixture = await createFixture();
  await expect(fixture.ManagedHostInstaller.allocate(change(fixture.input))).rejects.toThrow();
  await expect(fs.stat(fixture.root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not adopt an existing or legacy root", async () => {
  const fixture = await createFixture();
  await fs.mkdir(fixture.root, { mode: 0o700 });
  await fs.writeFile(`${fixture.root}/legacy`, "retain");
  await expect(fixture.ManagedHostInstaller.allocate(fixture.input)).rejects.toMatchObject({ code: "EEXIST" });
  expect(await fs.readFile(`${fixture.root}/legacy`, "utf8")).toBe("retain");
});

it("refuses replaced directories and copied grants without erasing evidence", async () => {
  const fixture = await createFixture();
  const allocated = await fixture.ManagedHostInstaller.allocate(fixture.input);
  resources.push(allocated);
  await expect(fixture.assertManagedInstallerCustody({ ...allocated.grant }, { root: fixture.root,
    custody: allocated.custody })).rejects.toThrow(/original/i);
  await fs.rename(`${fixture.root}/domains/sessions`, `${fixture.root}/domains/retained`);
  await fs.mkdir(`${fixture.root}/domains/sessions`, { mode: 0o700 });
  await expect(fixture.assertManagedInstallerCustody(allocated.grant, { root: fixture.root,
    custody: allocated.custody })).rejects.toThrow(/directory|identity/);
  await expect(fs.stat(`${fixture.root}/domains/retained`)).resolves.toBeTruthy();
});

it("rejects work in an unused domain and rechecks the live manager before consumption", async () => {
  const fixture = await createFixture();
  const allocated = await fixture.ManagedHostInstaller.allocate(fixture.input);
  resources.push(allocated);
  await fs.writeFile(`${fixture.root}/domains/sessions/work`, "retain");
  await expect(fixture.assertManagedInstallerGrant(allocated.grant, { root: fixture.root, domains: fixture.input.domains,
    custody: allocated.custody })).rejects.toThrow(/unused|work/);
  fixture.state.unit.invocationId = "b".repeat(32);
  await expect(fixture.assertManagedInstallerCustody(allocated.grant, { root: fixture.root,
    custody: allocated.custody })).rejects.toThrow();
});

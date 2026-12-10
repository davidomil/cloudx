import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { SystemdManagedHostPlacement } from "./systemd-managed-host-placement.mjs";
import { ManagedInstallationDirectories } from "./managed-installation-directories.mjs";

const allocations = new WeakMap();
const retained = new Map();

export class ManagedHostInstaller {
  static async allocate(input) {
    assert(input && Object.keys(input).sort().join() === "domains,hostInstanceId,invocation,placement,root" &&
      input.placement instanceof SystemdManagedHostPlacement && typeof input.hostInstanceId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.hostInstanceId) && Array.isArray(input.domains) &&
      input.domains.length > 0 && input.domains.length <= 64 && new Set(input.domains).size === input.domains.length &&
      input.domains.every(domain => typeof domain === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(domain)),
    "Managed allocation requires an original coordinator and exact root, host identity and unique domains.");
    const { root, hostInstanceId, placement, invocation } = input;
    ManagedInstallationDirectories.validateRoot(root);
    const domains = Object.freeze([...input.domains]);
    await placement.assertCoordinator(invocation);
    assert(await fs.realpath(path.dirname(root)) === path.dirname(root), "Managed installation parent must be canonical.");
    const allocationId = randomUUID();
    const record = { root, domains, placement, invocation, used: false, custody: null,
      directories: new ManagedInstallationDirectories() };
    retained.set(allocationId, record);
    try {
      await fs.mkdir(root, { mode: 0o700 });
      for (const directory of [root, path.join(root, "domains"), ...domains.map(domain => path.join(root, "domains", domain))]) {
        if (directory !== root) await fs.mkdir(directory, { mode: 0o700 });
        await record.directories.retain(directory);
      }
      record.custody = await OriginalInstallationLock.acquire({ root, hostInstanceId });
      const grant = Object.freeze({ allocationId, root, domains });
      allocations.set(grant, record);
      await assertManagedInstallerGrant(grant, { root, domains, custody: record.custody });
      return Object.freeze({ grant, custody: record.custody, placement, invocation });
    } catch (reason) {
      record.failure = { reason };
      throw reason;
    }
  }
}

export async function assertManagedInstallerCustody(grant, { root, custody }) {
  const record = allocations.get(grant);
  assert(record && record.root === root && record.custody === custody,
    "Original managed installation grant, directory handles and live custody are required.");
  await custody.assertCurrent();
  const observed = await record.placement.assertCoordinator(record.invocation);
  assert(custody.identity.pid === observed.self.pid &&
    custody.identity.processIdentity === `${observed.self.bootId}:${observed.self.startTime}` &&
    custody.identity.pidNamespace === observed.self.pidNamespace, "Managed allocation lock belongs to another process.");
  await record.directories.assertCurrent();
  custody.assertHeld();
  await record.placement.assertCoordinator(record.invocation);
}

export async function assertManagedInstallerGrant(grant, { root, domains, custody, consume = false }) {
  const record = allocations.get(grant);
  assert(typeof consume === "boolean" && record && !record.used && record.root === root && record.custody === custody &&
    canonicalJson(record.domains) === canonicalJson(domains), "An unused original managed installer allocation is required.");
  await assertManagedInstallerCustody(grant, { root, custody });
  for (const domain of record.domains) assert((await fs.readdir(path.join(root, "domains", domain))).length === 0,
    "Original unused managed domain contains work; adoption is unavailable.");
  await assertManagedInstallerCustody(grant, { root, custody });
  assert(!record.used, "Managed installer grant was already consumed.");
  if (consume) record.used = true;
}

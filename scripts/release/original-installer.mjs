import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assert } from "./manifest.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";

const allocations = new WeakMap();
const failedAllocations = new Map();
const sameDirectory = (a, b) =>
  a.isDirectory() &&
  b.isDirectory() &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.uid === b.uid &&
  !(b.mode & 0o077);

/** A fresh installation owns newly created directories and their original open handles. */
export class OriginalInstaller {
  static async allocate({ root, domains, hostInstanceId }) {
    assert(
      Array.isArray(domains),
      "Fresh installation requires exact unused directories and explicit unique domain identities.",
    );
    const allocatedDomains = Object.freeze([...domains]);
    assert(
      path.isAbsolute(root) &&
        path.resolve(root) === root &&
        allocatedDomains.length > 0 &&
        allocatedDomains.length <= 64 &&
        new Set(allocatedDomains).size === allocatedDomains.length &&
        allocatedDomains.every(
          (id) =>
            typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id),
        ),
      "Fresh installation requires exact unused directories and explicit unique domain identities.",
    );
    assert(
      (await fs.realpath(path.dirname(root))) === path.dirname(root),
      "Fresh installation requires exact unused directories and explicit unique domain identities.",
    );
    const allocationId = randomUUID();
    const record = {
      allocationId,
      root,
      domains: allocatedDomains,
      handles: [],
      custody: null,
      used: false,
    };
    try {
      // EEXIST refuses both legacy installations and directories allocated by another invocation.
      await fs.mkdir(root, { mode: 0o700 });
      for (const directory of [
        root,
        path.join(root, "domains"),
        ...allocatedDomains.map((id) => path.join(root, "domains", id)),
      ]) {
        if (directory !== root) await fs.mkdir(directory, { mode: 0o700 });
        const handle = await fs.open(
          directory,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        record.handles.push({
          directory,
          handle,
          identity: await handle.stat(),
        });
        await handle.sync();
      }
      record.custody = await OriginalInstallationLock.acquire({
        root,
        hostInstanceId,
      });
      const grant = Object.freeze({
        allocationId,
        root,
        domains: allocatedDomains,
      });
      allocations.set(grant, record);
      await assertOriginalInstallerGrant(grant, {
        root,
        domains: allocatedDomains,
        custody: record.custody,
      });
      return Object.freeze({ grant, custody: record.custody });
    } catch (failure) {
      // No failed allocation is removed, unlocked, or adopted. Preserve its original handles.
      failedAllocations.set(allocationId, record);
      throw Object.assign(failure, { installationAllocationId: allocationId });
    }
  }
}

export async function assertOriginalInstallerGrant(
  grant,
  { root, domains, custody, consume = false },
) {
  const record = allocations.get(grant);
  assert(
    record &&
      !record.used &&
      record.root === root &&
      record.custody === custody &&
      JSON.stringify(record.domains) === JSON.stringify(domains),
    "An unused original installer allocation is required; legacy adoption is unavailable.",
  );
  await assertOriginalInstallerCustody(grant, { root, custody });
  for (const id of record.domains)
    assert(
      (await fs.readdir(path.join(root, "domains", id))).length === 0,
      "An original unused installation domain already contains work; do not adopt it.",
    );
  custody.assertHeld();
  assert(
    !record.used,
    "Original installer allocation has already been consumed.",
  );
  if (consume) record.used = true;
}

export async function assertOriginalInstallerCustody(grant, { root, custody }) {
  const record = allocations.get(grant);
  assert(
    record && record.root === root && record.custody === custody,
    "An original installer directory allocation and live lock custody are required.",
  );
  await custody.assertCurrent();
  for (const original of record.handles) {
    assert(
      (await fs.realpath(original.directory)) === original.directory &&
        sameDirectory(original.identity, await original.handle.stat()) &&
        sameDirectory(original.identity, await fs.lstat(original.directory)),
      "Original installer directory identity changed or is unknown.",
    );
  }
  custody.assertHeld();
}

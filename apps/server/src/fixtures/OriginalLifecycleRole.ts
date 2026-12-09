import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import type { OriginalRoleLaunches } from "../../../../scripts/release/role-launches.mjs";
import { retainedRoleActors } from "../../../../scripts/release/fixtures/retained-role-source.mjs";
import { originalRolePlacementSource } from "../../../../scripts/release/fixtures/original-role-placement-source.mjs";
import type { RuntimeIdentity } from "../lifecycle/RuntimeIdentity.js";

type LaunchOptions = ConstructorParameters<typeof OriginalRoleLaunches>[0];

export async function originalLifecycleRole({ journal, store, hostInstanceId, configurations, child, identity }: {
  journal: LaunchOptions["journal"];
  store: LaunchOptions["store"];
  hostInstanceId: string;
  configurations: LaunchOptions["configurations"];
  child: EventEmitter & { pid: number };
  identity: RuntimeIdentity;
}) {
  const { bootId, processStarted, pidNamespace } = identity;
  assert(bootId && processStarted && pidNamespace, "The real lifecycle runtime requires its complete Linux birth identity.");
  assert.equal(child.pid, identity.pid, "The inert child must represent the real lifecycle runtime.");
  const parentPid = child.pid + 1;
  const actors = retainedRoleActors({
    pidNamespace,
    identity: pid => {
      assert([parentPid, child.pid].includes(pid), "Unplanned inert lifecycle process identity.");
      return `${bootId}:${pid === parentPid ? "1" : processStarted}`;
    },
  });
  const coordinator = actors.actor(parentPid, parentPid + 1);
  const lifecycle = actors.actor(child.pid, parentPid);
  assert.notEqual(coordinator.parent.pid, lifecycle.parent.pid);
  for (const name of ["systemd-original-placement.mjs", "systemd-manager-io.mjs", "original-placement-io.mjs",
    "stable-ingress.mjs", "application-request.mjs"])
    coordinator.entryFiles.add(new URL(`../../../../scripts/release/${name}`, import.meta.url).href);
  const source = originalRolePlacementSource({ parentPid, childPid: child.pid, bootId, processStarted, pidNamespace,
    recordCommands: false });
  source.starts.set(parentPid, "1");
  const { SystemdOriginalPlacement } = await coordinator.source("systemd-original-placement.mjs");
  const { OriginalRoleLaunches: SourceLaunches } = await coordinator.source("role-launches.mjs");
  const { StableIngress } = await coordinator.source("stable-ingress.mjs");
  const placement = new SystemdOriginalPlacement({ io: source.io });
  coordinator.dispatches.push(child);
  const launches = new SourceLaunches({ journal, store, hostInstanceId, configurations,
    placement, parent: coordinator.parent as NodeJS.Process });
  return { launches, StableIngress, placement, coordinator, lifecycle };
}

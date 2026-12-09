import type { EventEmitter } from "node:events";

export interface RetainedRoleActor {
  parent: EventEmitter & { pid: number; ppid: number; connected: boolean };
  dispatches: EventEmitter[];
  entryFiles: Set<string>;
  source(name: "role-launches.mjs"): Promise<typeof import("../role-launches.mjs")>;
  source(name: "systemd-original-placement.mjs"): Promise<typeof import("../systemd-original-placement.mjs")>;
  source(name: "stable-ingress.mjs"): Promise<typeof import("../stable-ingress.mjs")>;
}

export function retainedRoleActors(options?: {
  identity?: (pid: number) => string;
  pidNamespace?: string;
}): {
  actor(pid: number, ppid: number): RetainedRoleActor;
  identity(pid: number): string;
};

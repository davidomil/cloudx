import type { ReleaseJournal, ActiveGeneration } from "./journal.mjs";
import type { RoleObservation } from "./role-launches.mjs";
export class StableIngress {
  server: import("node:http").Server;
  constructor(options: {
    journal: ReleaseJournal;
    launches?: import("./role-launches.mjs").OriginalRoleLaunches;
    hostInstanceId: string;
    host: string;
    port: number;
    trustedOrigins: string[];
    tls?: { key: Buffer; cert: Buffer };
  });
  listen(): Promise<this>;
  select(active: ActiveGeneration, web: RoleObservation, lifecycle?: RoleObservation): Promise<object>;
  observe(active: ActiveGeneration): Promise<object>;
  handle(
    request: import("node:http").IncomingMessage,
    reply: import("node:http").ServerResponse,
  ): Promise<void>;
  upgrade(
    request: import("node:http").IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ): Promise<void>;
  close(): Promise<void>;
}
export function publicTarget(target: string): boolean;
export function publicHeaders(raw: string[], upgrade?: boolean): string[];

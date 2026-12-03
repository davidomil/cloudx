import type { ApprovedReleaseCatalog } from "./catalog.mjs";
import type { InstallationOwner } from "./release-owner.mjs";
import type { ReleaseJournal } from "./journal.mjs";
export class ReleaseHost {
  constructor(options: {
    root: string;
    socketPath: string;
    journal: ReleaseJournal;
    owner: InstallationOwner;
    catalog: ApprovedReleaseCatalog;
  });
  listen(): Promise<this>;
  close(): Promise<void>;
  status(): Promise<object>;
}
export function requestReleaseHost(
  socketPath: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ statusCode: number; body: unknown }>;

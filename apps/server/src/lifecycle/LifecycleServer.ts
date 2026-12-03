import fs from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config.js";
import { buildServer, type AppServices } from "../server.js";
import {
  assertRuntimeSelection,
  LifecycleRuntime,
  sameRuntime,
  type RuntimeBinding,
  type SelectionReader,
} from "./LifecycleRuntime.js";

export interface LifecycleServerOptions extends RuntimeBinding {
  socketPath: string;
  readSelection: SelectionReader;
  settle(): Promise<void>;
  services?: AppServices;
}

/** Opt-in composition; production adoption still requires the old owner's release. */
export async function startLifecycleServer(config: AppConfig, options: LifecycleServerOptions) {
  await requirePrivateListener(options.socketPath);
  const runtime = new LifecycleRuntime(options);
  const selection = await options.readSelection();
  assertRuntimeSelection(selection);
  if (!sameRuntime(selection.lifecycle, runtime.identity()))
    throw new Error("Only the selected lifecycle generation can construct domain services.");

  const app = await buildServer(config, options.services, runtime);
  try {
    await runtime.openAdmission();
    await app.listen({ path: options.socketPath });
    await fs.chmod(options.socketPath, 0o600);
    return { app, runtime };
  } catch (error) {
    try {
      await app.close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Lifecycle startup and cleanup failed.");
    }
    throw error;
  }
}

async function requirePrivateListener(socketPath: string): Promise<void> {
  if (!path.isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 100)
    throw new Error("The lifecycle socket requires an absolute path below 101 bytes.");
  const parent = path.dirname(socketPath);
  const directory = await fs.lstat(parent);
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid!() ||
    (directory.mode & 0o777) !== 0o700 ||
    await fs.realpath(parent) !== parent
  ) throw new Error("The lifecycle listener requires an existing private owned directory.");
  try {
    await fs.lstat(socketPath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("The lifecycle listener path is already occupied; preserve its owner.");
}

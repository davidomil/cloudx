import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { TabContextService } from "../context/TabContextService.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore, type AppServerContext } from "../sessionStore.js";
import { AppServerClient, type AppServerTransport } from "./AppServerClient.js";

/** Native fixtures keep each real client in its original live SessionStore child. */
export async function createAppServerTestClient<
  T extends { client: AppServerClient; transport?: AppServerTransport },
>(create: (owner: AppServerContext) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-app-server-owner-"),
  );
  const sessions = new SessionStore(
    new PluginRegistry(),
    new PathPolicy([root]),
    new TabContextService(path.join(root, "context")),
  );
  let ready!: (result: T) => void,
    failed!: (reason: unknown) => void,
    release!: () => void;
  const result = new Promise<T>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  const closed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lifetime = sessions.withAppServerContext(undefined, async (owner) => {
    const original = await create(owner);
    const enter = AsyncLocalStorage.snapshot();
    const bind = <V extends object>(target: V, client = false): V =>
      new Proxy(target, {
        get(object, property) {
          const value: unknown = Reflect.get(object, property);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            let returned: unknown;
            try {
              returned = enter(() => Reflect.apply(value, object, args));
            } finally {
              if (client && (property === "close" || property === "dispose"))
                release();
            }
            return property === "dispose" && client
              ? Promise.resolve(returned).finally(() => finished)
              : returned;
          };
        },
      });
    ready({
      ...original,
      client: bind(original.client, true),
      ...(original.transport ? { transport: bind(original.transport) } : {}),
    });
    await closed;
  });
  const finished = lifetime.finally(async () => {
    try {
      await sessions.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  void finished.catch(failed);
  return result;
}

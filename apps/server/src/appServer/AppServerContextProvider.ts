import {
  PluginSessionLaunchCleanupError,
  PluginSessionOwnershipError,
} from "@cloudx/plugin-api";
import type { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import type { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import type { AppServerContext, SessionStore } from "../sessionStore.js";
import type { AppServerClient } from "./AppServerClient.js";

export interface VoiceContextProvider {
  context(
    activeTabId?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
  dispose?(): void | Promise<void>;
}

export class AppServerContextProvider implements VoiceContextProvider {
  private readonly shutdown = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private disposePromise?: Promise<void>;
  private cleanupFailure?: { error: unknown };

  constructor(
    private readonly sessions: SessionStore,
    private readonly appServerFactory:
      | ((
          owner: AppServerContext,
        ) => AppServerClient | Promise<AppServerClient>)
      | undefined,
    private readonly lifecycle?: {
      runtime: LifecycleRuntime;
      domains: LifecycleDomainAdmission[];
    },
  ) {
    if (lifecycle) sessions.assertAppServerDomains(lifecycle.domains);
  }

  context(
    activeTabId?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.cleanupFailure) return Promise.reject(this.cleanupFailure.error);
    if (this.shutdown.signal.aborted)
      return Promise.reject(this.shutdown.signal.reason);
    const requestSignal = AbortSignal.any([
      this.shutdown.signal,
      ...(signal ? [signal] : []),
    ]);
    const read = () =>
      this.sessions.withAppServerContext(requestSignal, async (owner) => {
        const workspace = await this.sessions.buildVoiceContext(activeTabId);
        owner.assertActive();
        if (!this.appServerFactory)
          return { workspace, appServer: { enabled: false } };
        const client = await this.appServerFactory(owner);
        // A returned foreign client remains its original child's cleanup responsibility.
        client.assertOwnedBy(owner);
        let failure: { error: unknown } | undefined;
        try {
          const activeTab = activeTabId
            ? this.sessions.getTab(activeTabId)
            : undefined;
          try {
            const appServer = await client.readVoiceContext(activeTab?.cwd);
            return { workspace, appServer: { enabled: true, ...appServer } };
          } catch (error) {
            failure = { error };
            owner.assertActive();
            return {
              workspace,
              appServer: {
                enabled: true,
                error: error instanceof Error ? error.message : String(error),
              },
            };
          }
        } catch (error) {
          failure = { error };
          throw error;
        } finally {
          try {
            await client.dispose();
          } catch (error) {
            const requestFailure =
              failure ??
              (owner.signal.aborted
                ? { error: owner.signal.reason }
                : undefined);
            const cleanupFailure = requestFailure
              ? new PluginSessionLaunchCleanupError(
                  requestFailure.error,
                  error,
                  "App-server context failed and original cleanup is unresolved.",
                )
              : error;
            this.cleanupFailure ??= { error: cleanupFailure };
            throw cleanupFailure;
          }
          owner.signal.throwIfAborted();
        }
      });
    const operation = this.lifecycle
      ? this.lifecycle.runtime.run(this.lifecycle.domains, read)
      : read();
    this.pending.add(operation);
    void operation.then(
      () => this.pending.delete(operation),
      (error) => {
        if (error instanceof PluginSessionOwnershipError)
          this.cleanupFailure ??= { error };
        this.pending.delete(operation);
      },
    );
    return operation;
  }

  dispose(): Promise<void> {
    this.shutdown.abort(new Error("App-server context provider is disposed."));
    this.disposePromise ??= Promise.allSettled([...this.pending]).then(() => {
      if (this.cleanupFailure) throw this.cleanupFailure.error;
    });
    return this.disposePromise;
  }
}

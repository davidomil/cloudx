import {
  PluginSessionLaunchCleanupError,
  PluginSessionOwnershipError,
} from "@cloudx/plugin-api";
import type { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import type { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import type { AppServerContext, SessionStore } from "../sessionStore.js";
import type { AppServerClient } from "./AppServerClient.js";
import type { AgentAccountStore } from "../agents/AgentAccountStore.js";
import type { InstallationOwner } from "../../../../scripts/release/release-owner.mjs";
import type { ServiceQueryInput } from "../../../../scripts/release/provider-state.mjs";

export interface VoiceContextProvider {
  context(
    activeTabId?: string,
    signal?: AbortSignal,
    accountId?: string,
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
    private readonly authorization?: {
      accounts: AgentAccountStore;
      installation?: InstallationOwner;
      checkpointRef?: string;
      serviceExecution?: (
        owner: AppServerContext,
      ) => ServiceQueryInput["execution"];
    },
  ) {
    if (lifecycle) sessions.assertAppServerDomains(lifecycle.domains);
  }

  context(
    activeTabId?: string,
    signal?: AbortSignal,
    accountId?: string,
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
        if (!accountId)
          throw new Error(
            "Choose an explicit account for conversation context.",
          );
        if (!this.authorization?.installation)
          throw new Error(
            "B1/S4/S7: Original account activation, approved-target and clean-transfer owners are unavailable.",
          );
        if (!this.authorization.serviceExecution)
          throw new Error(
            "B2: Original service execution authority is unavailable.",
          );
        const cwd =
          await this.sessions.conversationContextDirectory(activeTabId);
        owner.assertActive();
        const grant =
          await this.authorization.accounts.authorizeConversationContext(
            accountId,
            owner,
            this.authorization.installation,
            {
              checkpointRef: this.authorization.checkpointRef,
              query: { method: "thread/list", cwd, limit: 10 },
              execution: this.authorization.serviceExecution(owner),
            },
          );
        owner.bindConversationContext(this.authorization.accounts, grant);
        const client = await this.appServerFactory(owner);
        // A returned foreign client remains its original child's cleanup responsibility.
        client.assertOwnedBy(owner);
        let failure: { error: unknown } | undefined;
        try {
          try {
            const appServer = await client.readVoiceContext(cwd);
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

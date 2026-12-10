import type { CreatePluginSessionInput, HookDefinition, PluginSession, PluginActionContext, WorkspacePlugin } from "@cloudx/plugin-api";
import { PluginSessionNotStartedError, PluginSessionOwnershipError } from "@cloudx/plugin-api";
import { AGENT_ACCOUNT_HOOKS, AGENT_ACCOUNTS_PLUGIN_ID, AGENT_PROVIDER_IDS, agentProviderLabel, type AgentAccountCreateInput } from "@cloudx/shared";

import type { AgentAccountStore, AgentLoginLifetime } from "../agents/AgentAccountStore.js";
import type { TerminalProcessFactory } from "../terminal/TerminalProcess.js";
import { buildEnforcedLoginShellLaunch, buildToolEnv } from "../terminal/ShellLaunch.js";
import { CodexTerminalSession, DEFAULT_TERMINAL_REPLAY_BYTES } from "./CodexTerminalPlugin.js";


const ACCOUNT_ID_SCHEMA = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,63}$" } as const;

// Owns the account hooks behind Settings → Agents & accounts, and the terminal
// tabs that run a provider's own interactive login against an account home.
export class AgentAccountsPlugin implements WorkspacePlugin {
  readonly id = AGENT_ACCOUNTS_PLUGIN_ID;
  readonly acronym = "ACC";
  readonly displayName = "Agents & accounts";
  readonly description = "Manages Codex and Claude accounts and their login terminals.";
  readonly panelKind = "terminal" as const;
  readonly creatable = false;
  readonly requiresDirectory = false;
  readonly actions = [];
  readonly hooks: HookDefinition[];

  constructor(
    private readonly accounts: AgentAccountStore,
    private readonly factory: TerminalProcessFactory,
    private readonly replayBytes = DEFAULT_TERMINAL_REPLAY_BYTES
  ) {
    const owner = { kind: "plugin" as const, pluginId: this.id };
    const exposures: HookDefinition["exposures"] = ["ui", "http"];
    this.hooks = [
      {
        id: AGENT_ACCOUNT_HOOKS.read, owner, exposures,
        title: "Read agent accounts",
        description: "List configured Codex and Claude accounts and whether each provider CLI is installed. Never returns credentials.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => ({ state: await accounts.state() })
      },
      {
        id: AGENT_ACCOUNT_HOOKS.create, owner, exposures,
        title: "Add agent account",
        description: "Add a Codex or Claude account. Subscription accounts sign in from a login tab; API key accounts store the key in the account directory.",
        inputSchema: {
          type: "object",
          properties: {
            providerId: { type: "string", enum: [...AGENT_PROVIDER_IDS] },
            label: { type: "string", minLength: 1, maxLength: 80 },
            kind: { type: "string", enum: ["subscription", "api-key"] },
            apiKey: { type: "string", maxLength: 512 }
          },
          required: ["providerId", "label", "kind"],
          additionalProperties: false
        },
        execute: async (input, context) => ({ account: await accounts.create(input as unknown as AgentAccountCreateInput, context.signal) })
      },
      {
        id: AGENT_ACCOUNT_HOOKS.login, owner, exposures,
        title: "Open agent account login",
        description: "Describe the login tab for a subscription account. The caller opens it as a workspace tab.",
        inputSchema: { type: "object", properties: { accountId: ACCOUNT_ID_SCHEMA }, required: ["accountId"], additionalProperties: false },
        execute: async (input) => {
          if (typeof input.accountId !== "string") throw new Error("Choose the explicit account to sign in.");
          const account = await accounts.loginAccount(input.accountId);
          return { tab: { pluginId: this.id, title: `Login: ${account.label}`, initialInput: { accountId: account.id } } };
        }
      },
      {
        id: AGENT_ACCOUNT_HOOKS.verify, owner, exposures,
        title: "Verify agent account",
        description: "Ask the provider CLI whether the account is signed in.",
        inputSchema: { type: "object", properties: { accountId: ACCOUNT_ID_SCHEMA }, required: ["accountId"], additionalProperties: false },
        execute: async (input, context) => ({ account: await accounts.verify(String(input.accountId), context.signal) })
      },
      {
        id: AGENT_ACCOUNT_HOOKS.setDefault, owner, exposures,
        title: "Set default agent account",
        description: "Use this account for new runs of its provider when no account is chosen.",
        inputSchema: { type: "object", properties: { accountId: ACCOUNT_ID_SCHEMA }, required: ["accountId"], additionalProperties: false },
        execute: async (input) => ({ account: await accounts.setDefault(String(input.accountId)) })
      },
      {
        id: AGENT_ACCOUNT_HOOKS.delete, owner, exposures,
        title: "Remove agent account",
        description: "Remove an account and the credentials CloudX stored for it. Imported provider homes are left in place.",
        inputSchema: { type: "object", properties: { accountId: ACCOUNT_ID_SCHEMA }, required: ["accountId"], additionalProperties: false },
        execute: async (input, context) => { await accounts.delete(String(input.accountId), context.signal); return { deleted: true }; }
      }
    ];
  }

  descriptor() {
    return {
      id: this.id,
      acronym: this.acronym,
      displayName: this.displayName,
      description: this.description,
      panelKind: this.panelKind,
      creatable: this.creatable,
      requiresDirectory: this.requiresDirectory,
      configFields: [],
      actions: this.actions
    };
  }

  async createSession(input: CreatePluginSessionInput): Promise<PluginSession> {
    const accountId = input.initialInput?.accountId;
    if (typeof accountId !== "string") throw new PluginSessionNotStartedError(new Error("Choose the account to sign in."));
    return this.accounts.startLogin(accountId, this, input.tab.id, input.signal, async (account, login, lifetime) => {
      const launch = buildEnforcedLoginShellLaunch(login.command, login.args, buildToolEnv(login.env), login.enforced);
      input.signal?.throwIfAborted();
      const terminal = await this.factory.spawn(launch.command, launch.args, {
        cwd: login.cwd, env: launch.env, cols: 100, rows: 30, sessionId: input.tab.id,
      });
      lifetime.bindTerminal(terminal);
      input.signal?.throwIfAborted();
      const session = new AccountLoginSession(input, terminal, lifetime, this.replayBytes, `${agentProviderLabel(account.providerId)} login for ${account.label}.`);
      lifetime.bindSession(session, () => session.cleanupTerminal());
      return session;
    });
  }

  async restoreSession(input: CreatePluginSessionInput): Promise<PluginSession> {
    const accountId = input.initialInput?.accountId;
    if (typeof accountId !== "string") throw new PluginSessionOwnershipError("The original account login allocation is unavailable.");
    input.signal?.throwIfAborted();
    return this.accounts.restoreLogin(accountId, this, input.tab.id);
  }
}

class AccountLoginSession extends CodexTerminalSession {
  readonly terminateOnShutdown = true;
  private loginFailure?: { error: unknown };
  private loginJoined = false;
  private loginEnding = false;
  private readonly loginSignal: AbortSignal | undefined;
  private readonly loginStatusListeners = new Set<(status: CreatePluginSessionInput["tab"]["status"], message?: string) => void>();

  constructor(input: CreatePluginSessionInput, terminal: Parameters<AgentLoginLifetime["bindTerminal"]>[0], private readonly lifetime: AgentLoginLifetime, replayBytes: number, voiceSummary: string) {
    super(input.tab, terminal, input.controls, { closeOnExit: false, replayBytes, voiceKind: "terminal", voiceSummary, restoreInput: () => ({ accountId: input.initialInput?.accountId }) });
    this.loginSignal = input.signal;
    void lifetime.completion.then(() => {
      this.loginJoined = true;
      for (const listener of this.loginStatusListeners) listener(super.snapshot().status, "Login terminal cleanup joined. Native credential continuity remains unresolved.");
    }, error => {
      this.loginJoined = true;
      this.loginFailure = { error };
      for (const listener of this.loginStatusListeners) listener("failed", this.failureMessage());
    });
  }

  private failureMessage() {
    return `Original account login cleanup or verification failed: ${this.loginFailure?.error instanceof Error ? this.loginFailure.error.message : String(this.loginFailure?.error)}`;
  }

  override snapshot() {
    return { ...super.snapshot(), ...(this.loginFailure ? { status: "failed" as const, statusMessage: this.failureMessage() } : this.pendingCleanup() ? { status: "running" as const, statusMessage: "Original login cleanup and status verification are pending; native credential settlement remains unresolved." } : this.loginJoined ? { statusMessage: "Login terminal cleanup joined. Native credential continuity remains unresolved." } : {}) };
  }

  private pendingCleanup() { return !this.loginJoined && (this.loginEnding || this.hasExited()); }

  override onStatusChange(listener: (status: CreatePluginSessionInput["tab"]["status"], message?: string) => void) {
    this.loginStatusListeners.add(listener);
    const dispose = super.onStatusChange((status, message) => {
      const snapshot = this.snapshot();
      listener(this.loginFailure || this.pendingCleanup() ? snapshot.status : status, this.loginFailure || this.pendingCleanup() ? snapshot.statusMessage : message);
    });
    return () => { dispose(); this.loginStatusListeners.delete(listener); };
  }

  cleanupTerminal(): Promise<void> { this.loginEnding = true; return super.terminate(); }
  override terminate(): Promise<void> { this.stop(); return this.lifetime.completion; }
  override stop(): void { this.loginEnding = true; this.lifetime.end(); }
  override write(data: string): void {
    if (this.loginSignal?.aborted || this.loginEnding || this.loginJoined || this.hasExited()) throw new PluginSessionOwnershipError("The original account login no longer accepts terminal input.");
    super.write(data);
  }
  override handleAction(action: string, input: Record<string, unknown>, context?: PluginActionContext) {
    if (action === "stop") return this.terminate().then(() => ({ stopped: true }));
    return super.handleAction(action, input, context);
  }
  override detach(): void { throw new PluginSessionOwnershipError("The original login allocation cannot detach while credential writer settlement is unresolved."); }
}

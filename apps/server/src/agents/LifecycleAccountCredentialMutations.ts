import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import { OriginalApplicationDependencyClient, type AccountCredentialMutationChannel } from "../../../../scripts/release/application-dependency-channel.mjs";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { AgentAccountStore } from "./AgentAccountStore.js";
import type { AgentAccount } from "@cloudx/shared";
import type { CredentialStep, CredentialExecution } from "../../../../scripts/release/credential-mutations.mjs";
import type { CredentialProgramDescription } from "../../../../scripts/release/original-credential-program.mjs";

export class LifecycleAccountCredentialMutations {
  #channel?: AccountCredentialMutationChannel;
  #begun = new WeakSet<object>();
  #accounts: AgentAccountStore;
  #runtime: LifecycleRuntime;
  #client: OriginalApplicationDependencyClient;
  #claim: () => AccountCredentialMutationChannel;

  constructor(
    accounts: AgentAccountStore,
    runtime: LifecycleRuntime,
    client: OriginalApplicationDependencyClient,
  ) {
    if (Object.getPrototypeOf(this) !== LifecycleAccountCredentialMutations.prototype)
      throw new PluginSessionOwnershipError("Use the concrete original account credential mutation owner.");
    if (!(accounts instanceof AgentAccountStore) || Object.getPrototypeOf(accounts) !== AgentAccountStore.prototype)
      throw new PluginSessionOwnershipError("Account credential mutations require the real account store.");
    if (!(runtime instanceof LifecycleRuntime) || Object.getPrototypeOf(runtime) !== LifecycleRuntime.prototype)
      throw new PluginSessionOwnershipError("Account credential mutations require the real lifecycle runtime.");
    if (!(client instanceof OriginalApplicationDependencyClient) || Object.getPrototypeOf(client) !== OriginalApplicationDependencyClient.prototype)
      throw new PluginSessionOwnershipError("Account credential mutations require the received original client.");
    accounts.assertCredentialMutationRuntime(runtime);
    this.#accounts = accounts;
    this.#runtime = runtime;
    this.#client = client;
    this.#claim = client.reserveAccountCredentialMutations().claim;
    accounts.bindCredentialMutations(this);
  }

  assertStore(accounts: AgentAccountStore): void {
    if (accounts !== this.#accounts) throw new PluginSessionOwnershipError("The exact original account mutation store is required.");
  }

  assertCurrent(): void {
    this.#runtime.assertCredentialWriterCurrent();
    this.#client.assertCurrent();
  }

  delete(accountId: string, signal?: AbortSignal): Promise<void> {
    return this.#runtime.run([this.#runtime.domain("account-credentials")], async () => {
      await this.#runtime.admitCredentialWriter();
      this.assertCurrent();
      return this.#accounts.deleteOwnedUnlaunchedAccount(accountId, this, signal);
    });
  }

  createApiKey(account: AgentAccount, apiKey: string, signal?: AbortSignal): Promise<AgentAccount> {
    return this.#runtime.run([this.#runtime.domain("account-credentials")], async () => {
      await this.#runtime.admitCredentialWriter();
      this.assertCurrent();
      return this.#accounts.createOwnedApiKeyAccount(account, apiKey, this, signal);
    });
  }

  identity(): { instanceId: string; generation: string } {
    this.assertCurrent();
    return this.#runtime.identity();
  }

  async begin(token: object): Promise<CredentialProgramDescription | null> {
    this.assertCurrent();
    if (this.#begun.has(token)) throw new PluginSessionOwnershipError("The original account deletion allocation cannot be replayed.");
    const { mutation, before } = this.#accounts.readOwnedAccountMutation(token, this);
    this.#channel ??= this.#claim();
    this.#begun.add(token);
    const result = await this.#channel.begin({ kind: "begin-credential-mutation", mutation, before });
    this.assertCurrent();
    return result.program;
  }

  async reserveExecution(token: object, step: CredentialStep): Promise<CredentialExecution> {
    const scope = this.scope(token);
    const result = await this.#channel!.reserveExecution({ kind: "reserve-credential-execution", ...scope, step });
    this.assertCurrent();
    return result.execution;
  }

  async completeExecution(token: object, executionId: string): Promise<void> {
    const scope = this.scope(token);
    await this.#channel!.completeExecution({ kind: "complete-credential-execution", ...scope, executionId });
    this.assertCurrent();
  }

  private scope(token: object) {
    this.assertCurrent();
    if (!this.#begun.has(token) || !this.#channel) throw new PluginSessionOwnershipError("The original private credential mutation is not enrolled.");
    const { mutation, before } = this.#accounts.readOwnedAccountMutation(token, this);
    return { mutation, before };
  }

  async settle(token: object): Promise<void> {
    this.assertCurrent();
    if (!this.#begun.has(token) || !this.#channel) throw new PluginSessionOwnershipError("The original account deletion allocation is unavailable.");
    const { mutation, before, checkpoint } = this.#accounts.readOwnedAccountMutation(token, this);
    if (!checkpoint) throw new PluginSessionOwnershipError("Original account deletion effect and document checkpoints are unavailable.");
    await this.#channel.settle({ kind: "settle-credential-mutation", mutation, before, checkpoint });
    this.assertCurrent();
    this.#begun.delete(token);
  }
}

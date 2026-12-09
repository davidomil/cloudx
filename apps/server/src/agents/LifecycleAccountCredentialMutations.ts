import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import { OriginalApplicationDependencyClient, type AccountCredentialMutationChannel } from "../../../../scripts/release/application-dependency-channel.mjs";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { AgentAccountStore } from "./AgentAccountStore.js";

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

  identity(): { instanceId: string; generation: string } {
    this.assertCurrent();
    return this.#runtime.identity();
  }

  async begin(token: object): Promise<void> {
    this.assertCurrent();
    if (this.#begun.has(token)) throw new PluginSessionOwnershipError("The original account deletion allocation cannot be replayed.");
    const { mutation, before } = this.#accounts.readOwnedAccountDeletion(token, this);
    this.#channel ??= this.#claim();
    this.#begun.add(token);
    await this.#channel.begin({ kind: "begin-account-deletion", mutation, before });
    this.assertCurrent();
  }

  async settle(token: object): Promise<void> {
    this.assertCurrent();
    if (!this.#begun.has(token) || !this.#channel) throw new PluginSessionOwnershipError("The original account deletion allocation is unavailable.");
    const { mutation, before, checkpoint } = this.#accounts.readOwnedAccountDeletion(token, this);
    if (!checkpoint) throw new PluginSessionOwnershipError("Original account deletion effect and document checkpoints are unavailable.");
    await this.#channel.settle({ kind: "settle-account-deletion", mutation, before, checkpoint });
    this.assertCurrent();
    this.#begun.delete(token);
  }
}

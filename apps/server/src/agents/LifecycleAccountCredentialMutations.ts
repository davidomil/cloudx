import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import { OriginalApplicationDependencyClient, type AccountCredentialMutationChannel } from "../../../../scripts/release/application-dependency-channel.mjs";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { AgentAccountStore } from "./AgentAccountStore.js";
import type { AgentAccount } from "@cloudx/shared";
import type { CredentialStep, CredentialExecution } from "../../../../scripts/release/credential-mutations.mjs";
import type { CredentialProgramDescription } from "../../../../scripts/release/original-credential-program.mjs";
import type { MutationAllocation } from "../../../../scripts/release/mutation-allocation-ledger.mjs";

export class LifecycleAccountCredentialMutations {
  #channel?: AccountCredentialMutationChannel;
  #begun = new WeakSet<object>();
  #reserved = new WeakSet<object>();
  #reservationRefusals = new WeakSet<object>();
  #allocations = new WeakMap<object, MutationAllocation>();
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
    const allocation = this.#allocations.get(token);
    if (!allocation) throw new PluginSessionOwnershipError("The original pre-effect mutation reservation is required.");
    this.#channel ??= this.#claim();
    this.#begun.add(token);
    const result = await this.#channel.begin({ kind: "begin-credential-mutation", mutation, before, allocation });
    this.assertCurrent();
    return result.program;
  }

  async reserve(token: object): Promise<void> {
    this.assertCurrent();
    if (this.#reserved.has(token)) throw new PluginSessionOwnershipError("The original credential reservation cannot be repeated.");
    const { mutation, before } = this.#accounts.readOwnedMutationReservation(token, this);
    this.#channel ??= this.#claim();
    this.#reserved.add(token);
    const result = await this.#channel.reserve({ kind: "reserve-credential-mutation", mutation, before });
    this.assertCurrent();
    if (result.stage === "capacity-refused") {
      this.#reservationRefusals.add(token);
      this.#accounts.discardUnadmittedCredentialMutation(token, this);
      this.#reserved.delete(token);
      throw new PluginSessionOwnershipError(result.reason === "outstanding-capacity" ?
        "Original outstanding mutation capacity is exhausted; no effect is permitted." :
        "Original retained mutation proof capacity is exhausted; no effect is permitted.");
    }
    this.#accounts.bindOwnedMutationReservation(token, this, result.allocation);
    this.#allocations.set(token, structuredClone(result.allocation));
  }

  consumeReservationRefusal(token: object, accounts: AgentAccountStore): void {
    this.assertStore(accounts);
    this.assertCurrent();
    if (!this.#reservationRefusals.delete(token))
      throw new PluginSessionOwnershipError("Only the exact original unadmitted reservation refusal can discard its local intent.");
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
    const allocation = this.#allocations.get(token);
    if (!allocation) throw new PluginSessionOwnershipError("The exact original credential reservation is unavailable.");
    return { mutation, before, allocation };
  }

  async settle(token: object): Promise<void> {
    this.assertCurrent();
    if (!this.#begun.has(token) || !this.#channel) throw new PluginSessionOwnershipError("The original account deletion allocation is unavailable.");
    const { mutation, before, checkpoint } = this.#accounts.readOwnedAccountMutation(token, this);
    if (!checkpoint) throw new PluginSessionOwnershipError("Original account deletion effect and document checkpoints are unavailable.");
    await this.#channel.settle({ kind: "settle-credential-mutation", ...this.scope(token), checkpoint });
    this.assertCurrent();
  }

  async retire(token: object): Promise<void> {
    const scope = this.scope(token);
    const { retirementDocumentDigest } = this.#accounts.readOwnedAccountMutation(token, this);
    if (!retirementDocumentDigest) throw new PluginSessionOwnershipError("Original durable client retirement is unavailable.");
    await this.#channel!.retire({ kind: "retire-credential-mutation", ...scope, documentDigest: retirementDocumentDigest });
    this.assertCurrent();
    this.#begun.delete(token);
    this.#allocations.delete(token);
  }
}

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import type { AgentAccount } from "@cloudx/shared";
import { OriginalApplicationDependencyClient, type PlannerExecutionChannel } from "../../../../scripts/release/application-dependency-channel.mjs";
import type { OwnedApiKeyGenerationSource, PlannerPreparationDescription } from "../../../../scripts/release/planner-executions.mjs";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { LifecycleAccountCredentialMutations } from "./LifecycleAccountCredentialMutations.js";
import type { OwnedApiKeyCredential } from "./OwnedApiKeyCredential.js";
import type { PlannerOperation, PlannerRequest } from "./PlannerExecution.js";
import { VoiceController } from "../voice/VoiceController.js";

const original = Symbol("original lifecycle planner preparation");
const preparations = new WeakSet<object>();

export class PlannerPreparation {
  private constructor(token: symbol, private readonly owner: LifecyclePlannerExecutions, private readonly request: PlannerRequest,
    private readonly description: PlannerPreparationDescription) {
    if (token !== original || Object.getPrototypeOf(this) !== PlannerPreparation.prototype)
      throw new PluginSessionOwnershipError("Only the original private planner preparation can be constructed.");
    preparations.add(this);
    Object.freeze(this);
  }

  static receive(token: symbol, owner: LifecyclePlannerExecutions, request: PlannerRequest, description: PlannerPreparationDescription): PlannerPreparation {
    if (token !== original) throw new PluginSessionOwnershipError("Only the original received planner preparation can be constructed.");
    return new PlannerPreparation(token, owner, request, structuredClone(description));
  }

  static assertOriginal(value: unknown): asserts value is PlannerPreparation {
    if (!value || typeof value !== "object" || !preparations.has(value))
      throw new PluginSessionOwnershipError("The exact original private planner preparation is required.");
  }

  describe(): PlannerPreparationDescription {
    PlannerPreparation.assertOriginal(this);
    this.owner.assertPreparation(this, this.request);
    return structuredClone(this.description);
  }
}

export class LifecyclePlannerExecutions {
  #accounts: AgentAccountStore;
  #runtime: LifecycleRuntime;
  #client: OriginalApplicationDependencyClient;
  #claim: () => PlannerExecutionChannel;
  #channel?: PlannerExecutionChannel;
  #sources = new Map<string, { descriptor: OwnedApiKeyGenerationSource; effect: OwnedApiKeyCredential; account: AgentAccount }>();
  #requests = new WeakMap<PlannerRequest, PlannerPreparation>();
  #begun = new WeakSet<PlannerRequest>();
  #voice?: VoiceController;

  constructor(accounts: AgentAccountStore, runtime: LifecycleRuntime, client: OriginalApplicationDependencyClient) {
    if (Object.getPrototypeOf(this) !== LifecyclePlannerExecutions.prototype ||
      !(accounts instanceof AgentAccountStore) || Object.getPrototypeOf(accounts) !== AgentAccountStore.prototype ||
      !(runtime instanceof LifecycleRuntime) || Object.getPrototypeOf(runtime) !== LifecycleRuntime.prototype ||
      !(client instanceof OriginalApplicationDependencyClient) || Object.getPrototypeOf(client) !== OriginalApplicationDependencyClient.prototype)
      throw new PluginSessionOwnershipError("The actual original account, lifecycle and received planner client are required.");
    accounts.assertCredentialMutationRuntime(runtime);
    this.#accounts = accounts;
    this.#runtime = runtime;
    this.#client = client;
    this.#claim = client.reservePlannerExecutions().claim;
    accounts.bindPlannerExecutions(this);
  }

  assertStore(accounts: AgentAccountStore): void {
    if (accounts !== this.#accounts) throw new PluginSessionOwnershipError("The exact original planner account store is required.");
  }

  assertCurrent(): void {
    this.#runtime.assertCredentialWriterCurrent();
    this.#client.assertCurrent();
  }

  bindRequests(owner: unknown): void {
    VoiceController.assertOriginal(owner);
    owner.assertPlannerBinding(this.#accounts, this.#runtime);
    if (this.#voice) throw new PluginSessionOwnershipError("The original planner request producer is already bound.");
    this.#voice = owner;
  }

  async publishSource(token: object, credentials: LifecycleAccountCredentialMutations): Promise<void> {
    this.assertCurrent();
    const { mutation, checkpoint, effect, account } = this.#accounts.readOwnedPlannerCreation(token, this, credentials);
    if (this.#sources.has(account.id)) throw new PluginSessionOwnershipError("The original planner source cannot be replaced or replayed.");
    await effect.checkpoint();
    this.#channel ??= this.#claim();
    const result = await this.#channel.publishSource({ kind: "publish-planner-source", mutationId: mutation.mutationId, documentDigest: checkpoint.documentDigest });
    this.assertCurrent();
    const source = result.source;
    if (source.accountId !== account.id || source.storeId !== mutation.storeId || source.lifecycleInstanceId !== mutation.lifecycleInstanceId ||
      source.credentialRevision !== mutation.mutationId || source.sourceRevision !== checkpoint.effectDigest ||
      source.lifecycleGeneration !== this.#runtime.identity().generation)
      throw new PluginSessionOwnershipError("The original planner source acknowledgement changed its private creation.");
    await effect.checkpoint();
    this.#sources.set(account.id, { descriptor: structuredClone(source), effect, account: structuredClone(account) });
  }

  async reserveSource(token: object, credentials: LifecycleAccountCredentialMutations): Promise<void> {
    this.assertCurrent();
    const { mutation, before } = this.#accounts.readOwnedPlannerReservation(token, this, credentials);
    if (mutation.purpose !== "create-api-key" || mutation.providerId !== "claude")
      throw new PluginSessionOwnershipError("Reserve only the original private fresh Claude creation.");
    this.#channel ??= this.#claim();
    await this.#channel.reserveSource({ kind: "reserve-planner-source", mutation, before });
    this.assertCurrent();
  }

  async prepare(request: PlannerRequest, operation: PlannerOperation): Promise<PlannerPreparation> {
    return this.#runtime.run([this.#runtime.domain("planner-executions"), this.#runtime.domain("account-credentials")], async () => {
      if (!this.#voice) throw new PluginSessionOwnershipError("The actual original voice request producer is unavailable.");
      this.#voice.assertPlannerRequest(request, request.execution);
      this.#accounts.assertPlannerRequest(request, request.execution);
      await this.#runtime.admitCredentialWriter();
      this.assertCurrent();
      if (this.#begun.has(request)) throw new PluginSessionOwnershipError("The original planner request cannot be replayed.");
      const selected = await this.#accounts.resolvePlannerSelection(request.selection, request.model, request.signal);
      const source = this.#sources.get(selected.account.id);
      if (!source || !isDeepStrictEqual(source.account, selected.account) || operation.model !== request.model)
        throw new PluginSessionOwnershipError("Planning requires the original fresh owned credential generation; existing or foreign sources are not adopted.");
      await source.effect.checkpoint();
      await this.#accounts.assertPlannerSourceCurrent(this, source.account);
      this.#accounts.assertPlannerRequest(request, request.execution);
      this.assertCurrent();
      this.#channel ??= this.#claim();
      this.#begun.add(request);
      const response = await this.#channel.beginPreparation({ kind: "begin-planner-preparation", preparationId: randomUUID(),
        source: structuredClone(source.descriptor), execution: structuredClone(request.execution), operation: structuredClone(operation) });
      this.#accounts.assertPlannerRequest(request, request.execution);
      this.assertCurrent();
      const { stage: _stage, ...description } = response;
      const preparation = PlannerPreparation.receive(original, this, request, description);
      this.#requests.set(request, preparation);
      return preparation;
    });
  }

  assertPreparation(preparation: PlannerPreparation, request: PlannerRequest): void {
    if (this.#requests.get(request) !== preparation) throw new PluginSessionOwnershipError("The exact original request preparation is required.");
    if (!this.#voice) throw new PluginSessionOwnershipError("The original voice request producer is unavailable.");
    this.#voice.assertPlannerRequest(request, request.execution);
    this.assertCurrent();
  }
}

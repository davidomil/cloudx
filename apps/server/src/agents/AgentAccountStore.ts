import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  AGENT_ACCOUNT_ID_PATTERN,
  AGENT_PROVIDER_IDS,
  MODEL_ID_PATTERN,
  agentProviderLabel,
  isAgentProviderId,
  isRecord,
  validateAgentAccountLabel,
  type AgentAccount,
  type AgentAccountKind,
  type AgentAccountCreateInput,
  type AgentAccountsState,
  type AgentProviderId,
  parsePlannerAccountSelection,
  type PlannerAccountSelection,
  type PlannerAccountsView,
  type ConversationContextPermission,
  type ConversationContextPermissionInput,
  type ConversationContextPermissionMeaning,
  type ConversationContextPermissionView
} from "@cloudx/shared";
import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError, type PluginSession } from "@cloudx/plugin-api";
import type { PlannerExecutionAuthority, PlannerExecutionSnapshot, PlannerRequest, PreparedPlannerExecution, PlannerOperation } from "./PlannerExecution.js";
import type { ServiceExecutionInput, ServiceExecutionScope } from "../../../../scripts/release/provider-state.mjs";
import type { TerminalProcess, TerminalExecutionBinding } from "../terminal/TerminalProcess.js";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { AccountCredentialWriter } from "./AccountCredentialWriter.js";
import { LifecycleAccountCredentialMutations } from "./LifecycleAccountCredentialMutations.js";
import { OwnedAccountDeletion } from "./OwnedAccountDeletion.js";
import { OwnedApiKeyCredential } from "./OwnedApiKeyCredential.js";
import { LifecyclePlannerExecutions, type PlannerPreparation } from "./LifecyclePlannerExecutions.js";
import type { CredentialMutation, CredentialStep } from "../../../../scripts/release/credential-mutations.mjs";
import { mutationLimits, readMutationAllocation, type MutationAllocation } from "../../../../scripts/release/mutation-allocation-ledger.mjs";

import { InstallationOwner, type ConversationContextAccountBinding, type ConversationContextAuthorityReference } from "../../../../scripts/release/release-owner.mjs";
import type { ServiceQuery, ServiceQueryInput, ServiceQueryScope } from "../../../../scripts/release/provider-state.mjs";
import { validateExecutionIdentity } from "../../../../scripts/release/completion-proof.mjs";
import { JsonStateFile, writeTextFileAtomic } from "../jsonStateFile.js";
import { AppServerContext } from "../sessionStore.js";
import { resolveCodexHome } from "../rulesSkills/CodexHomeOverlay.js";
import { buildToolEnv, type EnforcedEnv } from "../terminal/ShellLaunch.js";
import { agentCommand, claudeAccountLaunch, readAgentProviderStatus, runAgentCli } from "./agentCli.js";
import { CLAUDE_ACCOUNT_ENV_KEYS } from "./claude/claudeAccountPolicy.js";
import { pinClaudeExecutable } from "./claude/ClaudeManagedExecutable.js";
import { assertClaudeAccountCompatibility } from "./claude/ClaudeAccountPreflight.js";
import { parseClaudeNativeAccountStatus, verifyClaudeAccountPolicyVersion } from "./claude/ClaudeNativeSettings.js";
import { isClaudeModel } from "./claude/ClaudeLaunch.js";

const ACCOUNTS_FILE = "agent-accounts.json";
const ACCOUNTS_DIRECTORY = "agent-accounts";
const API_KEY_FILE = ".cloudx-api-key";
const MAX_API_KEY_LENGTH = 512;
const MAX_ACCOUNTS = 64;
const MAX_CREDENTIALS_BYTES = 1024 * 1024;
const MAX_ACCOUNT_DOCUMENT_BYTES = 1024 * 1024;
const accountDocumentCheckpoint = Symbol("original account document checkpoint");

export interface AccountDocumentCheckpoint {
  readonly [accountDocumentCheckpoint]: true;
}
const MISSING_CONTEXT_AUTHORITY = "B1 conversation context requires original credential/principal and native-policy authority producers.";

export interface ConversationContextAuthoritySnapshot {
  readonly accountId: string;
  readonly principalId: string;
  readonly credentialRevision: string;
  readonly sourceId: string;
  readonly sourceRevision: string;
  readonly nativePolicyRevision: string;
  readonly meaning: ConversationContextPermissionMeaning;
  readonly summary: string[];
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export interface ConversationContextAuthority {
  inspect(
    account: AgentAccount,
    signal?: AbortSignal,
  ): Promise<
    | ConversationContextAuthoritySnapshot
    | { summary: string[]; blockedReason: string }
  >;
}

export interface ConversationContextGrant {
  readonly signal: AbortSignal;
  readonly query: Readonly<ServiceQuery>;
  readonly authorization: ConversationContextAuthorityReference;
}

export interface AgentAccountStoreOptions {
  credentialWriterRuntime?: LifecycleRuntime;
  conversationContextAuthority?: ConversationContextAuthority;
  purposeFs?: Pick<typeof fs, "open">;
  plannerExecutionAuthority?: PlannerExecutionAuthority;
}

export type AccountOwnerComposition = (accounts: AgentAccountStore) => InstallationOwner;

interface ConversationContextGrantRecord {
  child: AppServerContext;
  snapshot: ConversationContextAuthoritySnapshot;
  binding: ConversationContextAccountBinding;
  releaseOwner: InstallationOwner;
  controller: AbortController;
  grant: ConversationContextGrant;
  execution: ServiceQueryInput["execution"];
}

interface ConversationContextGate {
  reason?: unknown;
  failed?: { error: unknown };
  invalidated?: true;
  login?: AccountLoginAllocation;
  credentialMutation?: "api-key" | "deletion";
}

interface AccountLoginAllocation {
  owner: object;
  tabId: string;
  session?: PluginSession;
  terminal?: TerminalProcess;
  completion?: Promise<void>;
  failure?: { error: unknown };
}

export interface AgentLoginLifetime {
  readonly completion: Promise<void>;
  end(): void;
  bindTerminal(terminal: TerminalProcess): void;
  bindSession(session: PluginSession, cleanup: () => Promise<void>): void;
}

interface StoredAgentAccount extends AgentAccount {
  conversationContextPermission?: ConversationContextPermission;
}

interface StoredAccounts {
  version: 1;
  accounts: StoredAgentAccount[];
  credentialWriters?: CredentialWriterRecord[];
  credentialWriterOwner?: CredentialWriterOwner;
  credentialRetirements?: CredentialRetirementRecord[];
  // Providers whose own home was already offered as an account. A user who
  // removes the imported account does not get it back on the next read.
  importedProviders: AgentProviderId[];
}

interface CredentialWriterOwner {
  storeId: string;
  lifecycleInstanceId: string;
  lifecycleGeneration: string;
}

interface CredentialWriterRecord extends CredentialWriterOwner {
  id: string;
  accountId: string;
  status: "active" | "settled";
  executions: TerminalExecutionBinding[];
  pendingAccount?: StoredAgentAccount;
  allocation?: MutationAllocation;
}

interface CredentialRetirementRecord {
  id: string;
  allocation: MutationAllocation;
  checkpoint: { documentDigest: string; effectDigest: string };
  pendingAccount?: StoredAgentAccount;
}

interface OwnedCredentialMutationRecord {
  mutation: CredentialMutation;
  before: string;
  gate: ConversationContextGate;
  writer: CredentialWriterRecord;
  checkpoint?: { documentDigest: string; effectDigest: string };
  allocation?: MutationAllocation;
  retirementDocumentDigest?: string;
}

export interface AgentLoginCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  // The account's home, re-applied after the login shell's profile runs.
  enforced: EnforcedEnv;
  cwd: string;
}

class AgentAccountError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
    this.name = "AgentAccountError";
  }
}

// Single authority for agent accounts. Records live in one JSON file; each
// account's credentials live only in the account's own directory, written by
// the provider CLI's login or by this store for API keys.
export class AgentAccountStore {
  static readonly #preparedPlannerExecutions = new WeakSet<object>();

  static assertPreparedPlannerExecution(prepared: PreparedPlannerExecution, meaning?: { model: string; prompt: string; schema: string }): void {
    if (!prepared || !this.#preparedPlannerExecutions.has(prepared))
      throw new PluginSessionOwnershipError("The original reserved planner execution is unavailable.");
    prepared.assertCurrent();
    if (meaning) {
      const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
      const operation = prepared.scope.operation;
      if (operation.model !== meaning.model || operation.promptDigest !== digest(meaning.prompt) || operation.schemaDigest !== digest(meaning.schema))
        throw new PluginSessionOwnershipError("Native planner input differs from the original reserved operation.");
    }
  }
  private readonly file: JsonStateFile;
  private readonly root: string;
  private queue: Promise<unknown> = Promise.resolve();
  #accountOperations = new AsyncLocalStorage<{ active: boolean }>();
  #accountWrite = new AsyncLocalStorage<boolean>();
  #acceptedAccountOperations = new Set<Promise<unknown>>();
  #pendingAccountCreates = 0;
  #accountPersistenceClosed = false;
  #accountPersistenceFailure?: { error: unknown };
  #accountCheckpointPromise?: Promise<AccountDocumentCheckpoint>;
  #accountCheckpoint?: { receipt: AccountDocumentCheckpoint; document: StoredAccounts };
  private readonly contextViews = new Map<string, { token: string; fingerprint: string }>();
  private readonly contextGates = new Map<string, ConversationContextGate>();
  private readonly contextGrants = new WeakMap<object, ConversationContextGrantRecord>();
  private readonly activeContextGrants = new Map<string, Set<ConversationContextGrantRecord>>();
  #installationOwner?: InstallationOwner;
  #plannerRequests?: { assertPlannerRequest(request: unknown, execution: ServiceExecutionInput["execution"]): void };
  #plannerGrants = new WeakMap<object, { request: PlannerRequest; snapshot: PlannerExecutionSnapshot; input: ServiceExecutionInput; signal: AbortSignal }>();
  #plannerWork = new Map<string, Set<{ controller: AbortController; completion: Promise<unknown>; retain: boolean; failure?: { error: unknown } }>>();
  #credentialWriterStoreId = randomUUID();
  #credentialWriters = new WeakMap<AccountCredentialWriter, string>();
  #activeCredentialWriters = new Map<string, string>();
  #credentialWriterOwner?: CredentialWriterOwner;
  #credentialMutations?: LifecycleAccountCredentialMutations;
  #unlaunchedHomes = new Map<string, { effect: OwnedAccountDeletion; account: AgentAccount }>();
  #ownedCredentialMutations = new Map<object, OwnedCredentialMutationRecord>();
  #pendingCredentialAccounts = new Set<string>();
  #retainedCredentialEffects = new Map<string, OwnedApiKeyCredential>();
  #plannerExecutions?: LifecyclePlannerExecutions;
  #credentialRetirements = new Map<string, CredentialRetirementRecord>();

  constructor(
    readonly dataDir: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly options: AgentAccountStoreOptions = {}
  ) {
    this.file = new JsonStateFile(dataDir, ACCOUNTS_FILE, "Agent accounts", 0o600);
    this.root = path.join(dataDir, ACCOUNTS_DIRECTORY);
  }

  bindInstallationOwner(owner: InstallationOwner): void {
    if (!(owner instanceof InstallationOwner) || this.#installationOwner)
      throw new AgentAccountError(
        "The original installation owner is already bound or unavailable.",
        409,
      );
    this.#installationOwner = owner;
  }

  assertInstallationOwner(owner: InstallationOwner): void {
    if (!(owner instanceof InstallationOwner) || owner !== this.#installationOwner)
      throw new AgentAccountError("The original account store and installation owner must be composed together.", 409);
  }

  bindCredentialMutations(owner: LifecycleAccountCredentialMutations): void {
    if (!(owner instanceof LifecycleAccountCredentialMutations) || Object.getPrototypeOf(owner) !== LifecycleAccountCredentialMutations.prototype || this.#credentialMutations)
      throw new PluginSessionOwnershipError("Bind the original account credential mutation owner exactly once.");
    owner.assertStore(this);
    this.#credentialMutations = owner;
  }

  assertCredentialMutationRuntime(runtime: LifecycleRuntime): void {
    if (runtime !== this.options.credentialWriterRuntime || !(runtime instanceof LifecycleRuntime))
      throw new PluginSessionOwnershipError("The store's exact original credential runtime is required.");
  }

  readOwnedAccountMutation(token: object, owner: LifecycleAccountCredentialMutations): Pick<OwnedCredentialMutationRecord, "mutation" | "before" | "checkpoint" | "retirementDocumentDigest"> {
    const record = this.#ownedCredentialMutations.get(token);
    if (owner !== this.#credentialMutations || !record || this.contextGates.get(record.mutation.accountId) !== record.gate ||
      record.gate.failed || this.#activeCredentialWriters.get(record.writer.id) !== record.mutation.accountId)
      throw new PluginSessionOwnershipError("The exact original private account deletion allocation is required.");
    owner.assertCurrent();
    return structuredClone({ mutation: record.mutation, before: record.before, ...(record.checkpoint ? { checkpoint: record.checkpoint } : {}),
      ...(record.retirementDocumentDigest ? { retirementDocumentDigest: record.retirementDocumentDigest } : {}) });
  }

  bindPlannerExecutions(owner: LifecyclePlannerExecutions): void {
    if (!(owner instanceof LifecyclePlannerExecutions) || Object.getPrototypeOf(owner) !== LifecyclePlannerExecutions.prototype || this.#plannerExecutions)
      throw new PluginSessionOwnershipError("Bind the actual original planner owner exactly once.");
    owner.assertStore(this);
    if (this.#plannerRequests) owner.bindRequests(this.#plannerRequests);
    this.#plannerExecutions = owner;
  }

  readOwnedPlannerCreation(token: object, planner: LifecyclePlannerExecutions, credentials: LifecycleAccountCredentialMutations) {
    const record = this.#ownedCredentialMutations.get(token);
    if (planner !== this.#plannerExecutions || !record) throw new PluginSessionOwnershipError("The original private planner creation is required.");
    this.readOwnedAccountMutation(token, credentials);
    const effect = this.#retainedCredentialEffects.get(record.writer.id);
    if (!effect || !record.checkpoint || !record.writer.pendingAccount)
      throw new PluginSessionOwnershipError("The original planner credential effect and document checkpoint are required.");
    return { mutation: structuredClone(record.mutation), checkpoint: structuredClone(record.checkpoint), effect, account: publicAccount(record.writer.pendingAccount) };
  }

  readOwnedMutationReservation(token: object, credentials: LifecycleAccountCredentialMutations) {
    const record = this.#ownedCredentialMutations.get(token);
    if (credentials !== this.#credentialMutations || !record || record.allocation ||
      this.contextGates.get(record.mutation.accountId) !== record.gate || record.gate.failed ||
      this.#activeCredentialWriters.has(record.writer.id))
      throw new PluginSessionOwnershipError("The exact original pre-effect credential intent is required.");
    credentials.assertCurrent();
    return structuredClone({ mutation: record.mutation, before: record.before });
  }

  bindOwnedMutationReservation(token: object, owner: LifecycleAccountCredentialMutations, allocation: MutationAllocation): void {
    this.readOwnedMutationReservation(token, owner);
    const record = this.#ownedCredentialMutations.get(token)!;
    record.allocation = readMutationAllocation(allocation);
    record.writer.allocation = structuredClone(record.allocation);
  }

  discardUnadmittedCredentialMutation(token: object, owner: LifecycleAccountCredentialMutations): void {
    this.readOwnedMutationReservation(token, owner);
    const record = this.#ownedCredentialMutations.get(token)!;
    owner.consumeReservationRefusal(token, this);
    this.#ownedCredentialMutations.delete(token);
    this.#pendingCredentialAccounts.delete(record.mutation.accountId);
    this.contextGates.delete(record.mutation.accountId);
  }

  private registerOwnedCredentialMutation(token: object, record: OwnedCredentialMutationRecord): void {
    if (this.#ownedCredentialMutations.size >= mutationLimits.allocations)
      throw new PluginSessionOwnershipError("Original outstanding mutation capacity is exhausted; no effect is permitted.");
    if (record.writer.pendingAccount && this.#pendingCredentialAccounts.size >= MAX_ACCOUNTS)
      throw new PluginSessionOwnershipError("Original pending account intent capacity is exhausted; no effect is permitted.");
    this.contextGates.set(record.mutation.accountId, record.gate);
    this.#ownedCredentialMutations.set(token, record);
    if (record.writer.pendingAccount) this.#pendingCredentialAccounts.add(record.mutation.accountId);
  }

  async assertPlannerSourceCurrent(owner: LifecyclePlannerExecutions, expected: AgentAccount): Promise<void> {
    if (owner !== this.#plannerExecutions) throw new PluginSessionOwnershipError("The exact original planner source owner is required.");
    await this.serialized(async () => {
      const stored = await this.readContextAccounts();
      this.requireCredentialWritersJoined(stored, expected.id);
      const account = stored.accounts.find(account => account.id === expected.id);
      if (!account || this.contextGates.has(expected.id) || !isDeepStrictEqual(publicAccount(account), expected))
        throw new PluginSessionOwnershipError("The original planner account source changed.");
    });
  }

  preparePlannerExecution(request: PlannerRequest, operation: PlannerOperation): Promise<PlannerPreparation> {
    if (!this.#plannerExecutions) throw new PluginSessionOwnershipError("Planning requires its original lifecycle planner owner.");
    return this.#plannerExecutions.prepare(request, operation);
  }

  createOwnedApiKeyAccount(account: AgentAccount, apiKey: string, owner: LifecycleAccountCredentialMutations, signal?: AbortSignal): Promise<AgentAccount> {
    return this.withAccountPersistence(async () => {
      if (owner !== this.#credentialMutations || account.providerId !== "claude" || account.kind !== "api-key")
        throw new PluginSessionOwnershipError("The exact original Claude API-key creation owner is required.");
      const planners = this.#plannerExecutions;
      if (!planners) throw new PluginSessionOwnershipError("Fresh key source custody requires the original lifecycle planner owner.");
      signal?.throwIfAborted();
      owner.assertCurrent();
      const gate: ConversationContextGate = { invalidated: true, credentialMutation: "api-key" };
      const identity = owner.identity();
      const writerRecord: CredentialWriterRecord = { id: randomUUID(), accountId: account.id, storeId: this.#credentialWriterStoreId,
        lifecycleInstanceId: identity.instanceId, lifecycleGeneration: identity.generation, status: "active", executions: [], pendingAccount: structuredClone(account) };
      const mutation: CredentialMutation = { mutationId: writerRecord.id, accountId: account.id, storeId: writerRecord.storeId,
        lifecycleInstanceId: writerRecord.lifecycleInstanceId, providerId: "claude", purpose: "create-api-key" };
      const token = Object.freeze({});
      const record: OwnedCredentialMutationRecord = { mutation, before: `sha256:${createHash("sha256").update(JSON.stringify(account)).digest("hex")}`, gate, writer: writerRecord };
      if (this.contextGates.has(account.id)) throw new PluginSessionOwnershipError("The original pending account already has a credential gate.");
      this.registerOwnedCredentialMutation(token, record);
      try {
        await this.serialized(async () => {
          const stored = await this.readContextAccounts();
          this.requireCredentialWritersJoined(stored, account.id);
          if (this.accountCapacity(stored) + this.#pendingAccountCreates >= MAX_ACCOUNTS || stored.credentialWriters!.length >= 1024 || stored.accounts.some(current => current.id === account.id))
            throw new PluginSessionOwnershipError("Original account or credential-writer pending capacity is exhausted.");
        });
        await owner.reserve(token);
        await this.serialized(async () => {
          const stored = await this.readContextAccounts();
          this.requireCredentialWritersJoined(stored, account.id);
          if (this.accountCapacity(stored) + this.#pendingAccountCreates >= MAX_ACCOUNTS || stored.credentialWriters!.length >= 1024 || stored.accounts.some(current => current.id === account.id))
            throw new PluginSessionOwnershipError("Original account or credential-writer pending capacity is exhausted.");
          this.#credentialWriterOwner ??= { storeId: writerRecord.storeId, lifecycleInstanceId: writerRecord.lifecycleInstanceId, lifecycleGeneration: writerRecord.lifecycleGeneration };
          stored.credentialWriterOwner = this.#credentialWriterOwner;
          stored.credentialWriters!.push(writerRecord);
          this.#activeCredentialWriters.set(writerRecord.id, account.id);
          await this.persistCredentialWriters(stored);
        });
        const program = await owner.begin(token);
        if (!program || program.providerId !== "claude") throw new PluginSessionOwnershipError("The original verified Claude program is unavailable.");
        const home = this.accountHome(account);
        const serviceEnv = Object.fromEntries(CLAUDE_ACCOUNT_ENV_KEYS.filter(key => this.env[key] !== undefined).map(key => [key, this.env[key]! ]));
        const launch = claudeAccountLaunch({ ...serviceEnv, HOME: home, LANG: "C.UTF-8" }, home, { ANTHROPIC_API_KEY: apiKey });
        await assertClaudeAccountCompatibility(launch.policy);
        const assertCurrent = () => { signal?.throwIfAborted(); this.readOwnedAccountMutation(token, owner); };
        const steps: CredentialStep[] = ["policy-version", "authentication-status"];
        let enrolled = 0;
        const writer = new AccountCredentialWriter(async () => {
          assertCurrent();
          const step = steps[enrolled++];
          if (!step) throw new PluginSessionOwnershipError("Only the original fixed Claude inspection children may enroll.");
          const execution = await owner.reserveExecution(token, step);
          const original = await fs.lstat(execution.directory);
          await this.serialized(async () => {
            assertCurrent();
            const stored = await this.readContextAccounts();
            const current = stored.credentialWriters?.find(current => current.id === writerRecord.id);
            if (!isDeepStrictEqual(stored.credentialWriterOwner, this.#credentialWriterOwner) || !isDeepStrictEqual(current, writerRecord))
              throw new PluginSessionOwnershipError("The original pending credential writer or owner changed.");
            current!.executions.push(execution);
            await this.persistCredentialWriters(stored);
            writerRecord.executions.push(execution);
          });
          return { execution, complete: () => owner.completeExecution(token, execution.executionId), cleanup: async () => {
            const current = await fs.lstat(execution.directory);
            if (current.dev !== original.dev || current.ino !== original.ino ||
              (await fs.readdir(execution.directory)).some(name => !["ready.json", "complete.json", "diagnostics.json"].includes(name)))
              throw new PluginSessionOwnershipError("The original joined credential receipt directory changed.");
            await fs.rm(execution.directory, { recursive: true });
          } };
        }, assertCurrent, signal, program.supervisor);
        this.#credentialWriters.set(writer, account.id);
        await verifyClaudeAccountPolicyVersion(program.command, launch.env, writer.runCli, signal);
        assertCurrent();
        const settings = { ...launch.policy.settings, env: Object.fromEntries(Object.entries(launch.policy.settings.env).filter(([, value]) => value === "")) };
        await fs.mkdir(path.dirname(home), { recursive: true, mode: 0o700 });
        const effect = await OwnedApiKeyCredential.create(home, apiKey, `${JSON.stringify(settings, null, 2)}\n`);
        this.#retainedCredentialEffects.set(writerRecord.id, effect);
        const status = parseClaudeNativeAccountStatus(await writer.runCli(program.command,
          ["--settings", path.join(home, ".cloudx-account-policy", "settings.json"), "auth", "status", "--json"], { env: launch.env, cwd: home, signal }), launch.policy);
        if (!status.loggedIn || status.authMethod !== "api_key") throw new PluginSessionOwnershipError("The original Claude API-key status did not establish the selected account.");
        await writer.join();
        assertCurrent();
        await this.serialized(async () => {
          const stored = await this.readContextAccounts();
          const current = stored.credentialWriters?.find(current => current.id === writerRecord.id);
          if (!isDeepStrictEqual(stored.credentialWriterOwner, this.#credentialWriterOwner) || !isDeepStrictEqual(current, writerRecord) || stored.accounts.some(current => current.id === account.id))
            throw new PluginSessionOwnershipError("The original absent-account document or credential writer changed.");
          const published = { ...account, ...status, lastVerifiedAt: new Date().toISOString(), isDefault: !stored.accounts.some(current => current.providerId === "claude") };
          current!.pendingAccount = published;
          writerRecord.pendingAccount = published;
          await this.persistCredentialWriters(stored);
          const original = await this.checkpointOwnedDeletionDocument(stored);
          record.checkpoint = { effectDigest: await effect.checkpoint(), documentDigest: `sha256:${createHash("sha256").update(JSON.stringify(stored)).digest("hex")}` };
          await owner.settle(token);
          await this.checkpointOwnedDeletionDocument(stored, original);
          await effect.checkpoint();
          await planners.publishSource(token, owner);
          this.#retainedCredentialEffects.delete(writerRecord.id);
          await this.persistOwnedCredentialRetirement(stored, record);
          await owner.retire(token);
          assertCurrent();
          stored.accounts.push(published);
          stored.credentialRetirements = stored.credentialRetirements!.filter(current => current.id !== writerRecord.id);
          await this.persistCredentialWriters(stored);
          this.#credentialRetirements.delete(writerRecord.id);
          this.#activeCredentialWriters.delete(writerRecord.id);
          this.#credentialWriters.delete(writer);
          this.#ownedCredentialMutations.delete(token);
          this.#pendingCredentialAccounts.delete(account.id);
          this.contextGates.delete(account.id);
        });
        return publicAccount(writerRecord.pendingAccount!);
      } catch (error) {
        gate.failed = { error };
        if (error instanceof SyntaxError) throw new PluginSessionOwnershipError("The original pending credential document is invalid; its writer and capacity were retained.");
        throw error;
      }
    });
  }

  private accountCapacity(stored: StoredAccounts): number {
    return stored.accounts.length + (stored.credentialWriters?.filter(writer => writer.pendingAccount && !stored.accounts.some(account => account.id === writer.accountId)).length ?? 0) +
      (stored.credentialRetirements?.filter(entry => entry.pendingAccount && !stored.accounts.some(account => account.id === entry.pendingAccount!.id)).length ?? 0);
  }

  deleteOwnedUnlaunchedAccount(accountId: string, owner: LifecycleAccountCredentialMutations, signal?: AbortSignal): Promise<void> {
    return this.withAccountPersistence(async () => {
      signal?.throwIfAborted();
      if (owner !== this.#credentialMutations) throw new PluginSessionOwnershipError("The original account deletion owner is required.");
      owner.assertCurrent();
      const original = this.#unlaunchedHomes.get(accountId);
      if (!original || this.contextGates.has(accountId) || this.activeContextGrants.has(accountId) || this.#plannerWork.has(accountId))
        throw new PluginSessionOwnershipError("Original never-launched account writer provenance is unavailable; inherited or untracked writers require adoption.");
      const gate: ConversationContextGate = { invalidated: true, credentialMutation: "deletion" };
      const token = Object.freeze({});
      const identity = owner.identity();
      const writer: CredentialWriterRecord = {
        id: randomUUID(), accountId, storeId: this.#credentialWriterStoreId,
        lifecycleInstanceId: identity.instanceId, lifecycleGeneration: identity.generation, status: "active", executions: [],
      };
      const mutation: CredentialMutation = { mutationId: writer.id, accountId, storeId: writer.storeId, lifecycleInstanceId: writer.lifecycleInstanceId,
        providerId: original.account.providerId, purpose: "delete-owned-unlaunched" };
      const before = `sha256:${createHash("sha256").update(JSON.stringify({ account: original.account, home: original.effect.fingerprint() })).digest("hex")}`;
      const record: OwnedCredentialMutationRecord = { mutation, before, gate, writer };
      this.registerOwnedCredentialMutation(token, record);
      this.#unlaunchedHomes.delete(accountId);
      let originalDocument!: StoredAccounts;
      let documentIdentity!: BigIntStats;
      try {
        await this.serialized(async () => {
          const stored = await this.readContextAccounts();
          this.requireCredentialWritersJoined(stored, accountId);
          if (!isDeepStrictEqual(stored.accounts.find(account => account.id === accountId), original.account) || stored.credentialWriters!.length >= 1024)
            throw new PluginSessionOwnershipError("The original never-launched account document or writer capacity changed.");
        });
        await owner.reserve(token);
        await this.serialized(async () => {
          signal?.throwIfAborted();
          owner.assertCurrent();
          const stored = await this.readContextAccounts();
          this.requireCredentialWritersJoined(stored, accountId);
          if (!isDeepStrictEqual(stored.accounts.find(account => account.id === accountId), original.account))
            throw new PluginSessionOwnershipError("The original never-launched account document changed.");
          if (stored.credentialWriters!.length >= 1024) throw new PluginSessionOwnershipError("Account credential writer evidence capacity is exhausted.");
          this.#credentialWriterOwner ??= { storeId: writer.storeId, lifecycleInstanceId: writer.lifecycleInstanceId, lifecycleGeneration: writer.lifecycleGeneration };
          stored.credentialWriterOwner = this.#credentialWriterOwner;
          stored.credentialWriters!.push(writer);
          this.#activeCredentialWriters.set(writer.id, accountId);
          await this.persistCredentialWriters(stored);
          originalDocument = structuredClone(stored);
          documentIdentity = await this.checkpointOwnedDeletionDocument(originalDocument);
        });
        await owner.begin(token);
        await this.serialized(async () => {
          signal?.throwIfAborted();
          owner.assertCurrent();
          const stored = await this.readContextAccounts();
          await this.checkpointOwnedDeletionDocument(originalDocument, documentIdentity);
          if (!isDeepStrictEqual(stored.credentialWriterOwner, this.#credentialWriterOwner) ||
            !isDeepStrictEqual(stored.credentialWriters?.find(current => current.id === writer.id), writer) ||
            !isDeepStrictEqual(stored.accounts.find(account => account.id === accountId), original.account))
            throw new PluginSessionOwnershipError("The original account deletion writer or account document changed.");
          const effectDigest = await original.effect.remove();
          await this.checkpointOwnedDeletionDocument(originalDocument, documentIdentity);
          signal?.throwIfAborted();
          owner.assertCurrent();
          stored.accounts = stored.accounts.filter(account => account.id !== accountId);
          if (original.account.isDefault) {
            const next = stored.accounts.find(account => account.providerId === original.account.providerId);
            if (next) next.isDefault = true;
          }
          await this.persistCredentialWriters(stored);
          documentIdentity = await this.checkpointOwnedDeletionDocument(stored);
          record.checkpoint = { effectDigest, documentDigest: `sha256:${createHash("sha256").update(JSON.stringify(stored)).digest("hex")}` };
          signal?.throwIfAborted();
          await owner.settle(token);
          await this.checkpointOwnedDeletionDocument(stored, documentIdentity);
          await this.persistOwnedCredentialRetirement(stored, record);
          await owner.retire(token);
          stored.credentialRetirements = stored.credentialRetirements!.filter(current => current.id !== writer.id);
          await this.persistCredentialWriters(stored);
          this.#credentialRetirements.delete(writer.id);
          owner.assertCurrent();
          signal?.throwIfAborted();
          this.#activeCredentialWriters.delete(writer.id);
          this.#ownedCredentialMutations.delete(token);
          if (this.contextGates.get(accountId) !== gate) throw new PluginSessionOwnershipError("The original account deletion gate changed.");
          this.contextGates.delete(accountId);
          this.contextViews.delete(accountId);
        });
      } catch (error) {
        gate.failed = { error };
        throw error;
      }
    });
  }

  private async checkpointOwnedDeletionDocument(expected: StoredAccounts, identity?: BigIntStats): Promise<BigIntStats> {
    await this.file.readAndSync(MAX_ACCOUNT_DOCUMENT_BYTES, value => {
      if (!isDeepStrictEqual(value, expected)) throw new PluginSessionOwnershipError("The original account deletion document changed.");
      return parseStoredAccounts(value);
    });
    const current = await fs.lstat(this.file.filePath, { bigint: true });
    if (identity && (current.dev !== identity.dev || current.ino !== identity.ino || current.ctimeNs !== identity.ctimeNs || current.mtimeNs !== identity.mtimeNs))
      throw new PluginSessionOwnershipError("The original account deletion checkpoint file was replaced or changed.");
    return current;
  }

  assertCredentialWriter(writer: AccountCredentialWriter, accountId: string): void {
    if (this.#credentialWriters.get(writer) !== accountId)
      throw new PluginSessionOwnershipError("The exact original account credential writer is required.");
    writer.assertCurrent();
  }

  private requireCredentialWritersJoined(stored: StoredAccounts, accountId: string): void {
    if (!stored.credentialWriters || !isDeepStrictEqual(stored.credentialWriterOwner, this.#credentialWriterOwner))
      throw new PluginSessionOwnershipError("Account credential writer ownership requires explicit original adoption.");
    if ([...this.#activeCredentialWriters.values()].includes(accountId) || stored.credentialWriters.some(writer => writer.accountId === accountId))
      throw new PluginSessionOwnershipError("The original account credential writer remains unjoined; explicit adoption is required for a foreign owner.");
  }

  private async persistCredentialWriters(stored: StoredAccounts): Promise<void> {
    await this.file.write(stored);
    const checkpoint = await this.file.readAndSync(MAX_ACCOUNT_DOCUMENT_BYTES, parseStoredAccounts);
    if (!isDeepStrictEqual(checkpoint, stored))
      throw new PluginSessionOwnershipError("The original account credential document changed during its checkpoint.");
  }

  private async persistOwnedCredentialRetirement(stored: StoredAccounts, record: OwnedCredentialMutationRecord): Promise<void> {
    if (!record.allocation || !record.checkpoint ||
      !isDeepStrictEqual(stored.credentialWriters?.find(writer => writer.id === record.writer.id), record.writer) ||
      (stored.credentialRetirements?.length ?? 0) >= 1024 || stored.credentialRetirements?.some(entry => entry.id === record.writer.id))
      throw new PluginSessionOwnershipError("The original completed credential writer cannot enter durable retirement.");
    const marker: CredentialRetirementRecord = { id: record.writer.id, allocation: structuredClone(record.allocation), checkpoint: structuredClone(record.checkpoint),
      ...(record.writer.pendingAccount ? { pendingAccount: structuredClone(record.writer.pendingAccount) } : {}) };
    this.#credentialRetirements.set(marker.id, marker);
    stored.credentialRetirements = [...(stored.credentialRetirements ?? []), marker];
    stored.credentialWriters = stored.credentialWriters!.filter(writer => writer.id !== marker.id);
    await this.persistCredentialWriters(stored);
    record.retirementDocumentDigest = `sha256:${createHash("sha256").update(JSON.stringify(stored)).digest("hex")}`;
  }

  async withCredentialWriter<T>(accountId: string, signal: AbortSignal | undefined, operation: (account: Readonly<AgentAccount>, writer: AccountCredentialWriter) => Promise<T>): Promise<T> {
    this.#unlaunchedHomes.delete(accountId);
    signal?.throwIfAborted();
    const runtime = this.options.credentialWriterRuntime;
    if (!(runtime instanceof LifecycleRuntime))
      throw new PluginSessionOwnershipError("Account credential writers require the original lifecycle runtime.");
    return runtime.run([runtime.domain("account-credentials")], () => this.withAccountPersistence(async () => {
      await runtime.admitCredentialWriter();
      const identity = runtime.identity();
      if (!identity.bootId || !identity.pidNamespace)
        throw new PluginSessionOwnershipError("The original credential writer execution identity is unavailable.");
      const owner = Object.freeze({ storeId: this.#credentialWriterStoreId, lifecycleInstanceId: identity.instanceId, lifecycleGeneration: identity.generation });
      const record: CredentialWriterRecord = { id: randomUUID(), accountId, ...owner, status: "active", executions: [] };
      const account = await this.serialized(async () => {
        runtime.assertCredentialWriterCurrent();
        signal?.throwIfAborted();
        const stored = await this.readContextAccounts();
        if (!stored.credentialWriters)
          throw new PluginSessionOwnershipError("Legacy account credential writers require explicit original adoption.");
        this.requireCredentialWritersJoined(stored, accountId);
        const selected = stored.accounts.find(account => account.id === accountId);
        if (!selected || selected.imported)
          throw new PluginSessionOwnershipError("One-shot credential writers require an explicit owned account; imported homes require adoption.");
        if (this.contextGates.has(accountId)) throw contextGateFailure(this.contextGates.get(accountId));
        if (stored.credentialWriters.length >= 1024)
          throw new PluginSessionOwnershipError("Account credential writer evidence capacity is exhausted.");
        this.#credentialWriterOwner ??= owner;
        stored.credentialWriterOwner = owner;
        stored.credentialWriters.push(record);
        this.#activeCredentialWriters.set(record.id, accountId);
        await this.persistCredentialWriters(stored);
        runtime.assertCredentialWriterCurrent();
        return Object.freeze(publicAccount(selected));
      });
      const assertCurrent = () => {
        signal?.throwIfAborted();
        runtime.assertCredentialWriterCurrent();
        if (this.#activeCredentialWriters.get(record.id) !== accountId || this.contextGates.has(accountId))
          throw new PluginSessionOwnershipError("The original account credential writer admission changed.");
      };
      const writer = new AccountCredentialWriter(async () => {
        assertCurrent();
        await runtime.admitCredentialWriter();
        return this.serialized(async () => {
          assertCurrent();
          const stored = await this.readContextAccounts();
          const current = stored.credentialWriters?.find(writer => writer.id === record.id);
          if (!isDeepStrictEqual(stored.credentialWriterOwner, owner) || !isDeepStrictEqual(current, record))
            throw new PluginSessionOwnershipError("The original durable account credential writer changed.");
          const executionId = randomUUID();
          const directory = path.join(this.dataDir, "account-credential-executions", executionId);
          await fs.mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
          await fs.mkdir(directory, { mode: 0o700 });
          const original = await fs.lstat(directory);
          const execution = { executionId, directory, bootId: identity.bootId!, pidNamespace: identity.pidNamespace! };
          current!.executions.push(execution);
          await this.persistCredentialWriters(stored);
          record.executions.push(execution);
          assertCurrent();
          return { execution: Object.freeze(execution), cleanup: async () => {
            const current = await fs.lstat(directory);
            if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== original.dev || current.ino !== original.ino)
              throw new PluginSessionOwnershipError("The original account credential execution directory changed ownership.");
            await fs.rm(directory, { recursive: true });
          } };
        });
      }, assertCurrent, signal);
      this.#credentialWriters.set(writer, accountId);
      let value: T | undefined;
      let failure: { error: unknown } | undefined;
      try { value = await operation(account, writer); }
      catch (error) { failure = { error }; }
      try { await writer.join(); }
      catch (error) {
        if (failure && failure.error !== error) throw new PluginSessionLaunchCleanupError(failure.error, error, "Account operation and original credential children failed.");
        throw error;
      }
      if (failure) throw failure.error;
      await runtime.admitCredentialWriter();
      await this.serialized(async () => {
        assertCurrent();
        const stored = await this.readContextAccounts();
        const current = stored.credentialWriters?.find(writer => writer.id === record.id);
        if (!isDeepStrictEqual(stored.credentialWriterOwner, owner) || !isDeepStrictEqual(current, record))
          throw new PluginSessionOwnershipError("The original account credential settlement changed.");
        stored.credentialWriters = stored.credentialWriters!.filter(writer => writer.id !== record.id);
        await this.persistCredentialWriters(stored);
        assertCurrent();
        this.#activeCredentialWriters.delete(record.id);
        this.#credentialWriters.delete(writer);
      });
      return value!;
    }));
  }

  bindPlannerRequests(owner: { assertPlannerRequest(request: unknown, execution: ServiceExecutionInput["execution"]): void }): void {
    if (this.#plannerRequests) throw new Error("The original planner request owner is already bound.");
    this.#plannerExecutions?.bindRequests(owner);
    this.#plannerRequests = owner;
  }

  assertPlannerRequest(request: unknown, execution: ServiceExecutionInput["execution"]): void {
    if (!this.#plannerRequests) throw new PluginSessionOwnershipError("The original VoiceController request owner is unavailable.");
    this.#plannerRequests.assertPlannerRequest(request, execution);
  }

  assertPlannerExecutionGrant(grant: unknown, input: ServiceExecutionInput | ServiceExecutionScope): void {
    const record = grant && typeof grant === "object" ? this.#plannerGrants.get(grant) : undefined;
    if (!record) throw new PluginSessionOwnershipError("The original planner account/source/policy grant is unavailable.");
    record.signal.throwIfAborted();
    record.snapshot.assertCurrent();
    this.assertPlannerRequest(record.request, input.execution);
    const expected = record.input;
    for (const key of ["provider", "accountId", "principalId", "sourceId", "sourceRevision", "credentialRevision", "nativePolicyRevision", "policyDigest", "configurationDigest", "domainId"] as const)
      if (expected[key] !== input[key]) throw new PluginSessionOwnershipError("The original planner account or target changed.");
    if (("runtimeId" in input ? input.runtimeId : input.runtime.id) !== expected.runtimeId ||
      !isDeepStrictEqual(input.operation, expected.operation))
      throw new PluginSessionOwnershipError("The original planner operation or runtime changed.");
    const gate = this.contextGates.get(input.accountId);
    if (gate?.login || gate?.credentialMutation) throw contextGateFailure(gate);
  }

  async runPlannerExecution<T>(request: PlannerRequest, operation: PlannerOperation, run: (prepared: PreparedPlannerExecution) => Promise<T>): Promise<T> {
    if (this.#plannerExecutions) {
      await this.preparePlannerExecution(request, operation);
      throw new PluginSessionOwnershipError("Original native policy qualification and final planner settlement are unavailable; no final plan was admitted.");
    }
    operation = Object.freeze(structuredClone(operation));
    this.assertPlannerRequest(request, request.execution);
    for (const work of this.#plannerWork.get(request.selection.plannerAccountId) ?? [])
      if (work.failure) throw work.failure.error;
    const selected = await this.resolvePlannerSelection(request.selection, request.model, request.signal);
    const owner = this.#installationOwner;
    if (!owner || !this.options.plannerExecutionAuthority)
      throw new PluginSessionOwnershipError("Ordinary planning requires original managed credential/source/policy and approved-target producers.");
    const authority = this.options.plannerExecutionAuthority;
    const controller = new AbortController();
    const record: { controller: AbortController; completion: Promise<unknown>; retain: boolean; failure?: { error: unknown } } = { controller, completion: Promise.resolve(), retain: false };
    const work = this.withAccountPersistence(async () => {
      this.assertPlannerRequest(request, request.execution);
      // Read original authority outside the serializer. It must not prepare or probe native code.
      const original = await authority.inspect(selected.account, request);
      const assertOriginalCurrent = original.assertCurrent.bind(original);
      const snapshot = Object.freeze({
        binding: Object.freeze(structuredClone(original.binding)),
        command: original.command,
        environment: Object.freeze({ ...original.environment }),
        accountEnvironment: Object.freeze({ ...original.accountEnvironment }),
        accountHome: original.accountHome, nativeHome: original.nativeHome, providerHome: original.providerHome, userStatePath: original.userStatePath,
        signal: original.signal,
        assertCurrent: () => {
          const result = assertOriginalCurrent();
          if (result !== undefined) {
            void Promise.resolve(result).catch(() => undefined);
            throw new PluginSessionOwnershipError("The original planner authority check must be synchronous and cannot return a grant flag.");
          }
        },
      });
      const signal = AbortSignal.any([request.signal, snapshot.signal, controller.signal]);
      signal.throwIfAborted(); snapshot.assertCurrent();
      const input: ServiceExecutionInput = { ...structuredClone(snapshot.binding), leaseId: `voice-plan-${randomUUID()}`,
        execution: structuredClone(request.execution), operation: structuredClone(operation) };
      if (input.accountId !== selected.account.id || input.provider !== selected.account.providerId || operation.model !== request.model)
        throw new PluginSessionOwnershipError("The original planner authority differs from the explicit account and model.");
      if (!path.isAbsolute(snapshot.command)) throw new PluginSessionOwnershipError("The planner requires its approved absolute native executable.");
      if (snapshot.accountHome !== this.home(selected.account) || snapshot.providerHome !== this.providerHome(selected.account.providerId))
        throw new PluginSessionOwnershipError("The original planner credential or policy source roots changed.");
      if (input.provider === "codex" && (!snapshot.nativeHome || !path.isAbsolute(snapshot.nativeHome) || path.resolve(snapshot.nativeHome) !== snapshot.nativeHome || snapshot.environment.CODEX_HOME !== snapshot.nativeHome))
        throw new PluginSessionOwnershipError("Codex planning requires its exact approved native state home, separate from its credential source.");
      const grant = Object.freeze({});
      this.#plannerGrants.set(grant, { request, snapshot, input, signal });
      let scope: ServiceExecutionScope | undefined;
      try {
        const admission = await this.serialized(async () => {
          const current = await this.readContextAccounts();
          const account = current.accounts.find(a => a.id === selected.account.id);
          if (!account || !isDeepStrictEqual({ ...publicAccount(account), isDefault: selected.account.isDefault }, selected.account))
            throw new PluginSessionOwnershipError("The explicit planner account changed before reservation.");
          this.assertPlannerExecutionGrant(grant, input);
          record.retain = true;
          return owner.acceptServiceExecution(input, { signal, accountGrant: grant, requestGrant: request });
        });
        scope = freezePlannerScope(structuredClone(admission.launchScope));
        if (input.provider === "codex" && !scope.roots.some(root => root.path === snapshot.nativeHome))
          throw new PluginSessionOwnershipError("The original Codex native home is outside the approved state domain.");
        await owner.verifyServiceExecutionDependencies({ scope, signal, accountGrant: grant, requestGrant: request });
        this.assertPlannerExecutionGrant(grant, scope);
        const prepared: PreparedPlannerExecution = Object.freeze({
          scope, account: selected.account, command: snapshot.command,
          environment: Object.freeze({ ...snapshot.environment }), signal,
          accountEnvironment: Object.freeze({ ...snapshot.accountEnvironment }),
          accountHome: snapshot.accountHome, nativeHome: snapshot.nativeHome, providerHome: snapshot.providerHome, userStatePath: snapshot.userStatePath,
          assertCurrent: () => this.assertPlannerExecutionGrant(grant, scope!),
          dispatch: async () => {
            this.assertPlannerExecutionGrant(grant, scope!);
            await owner.dispatchServiceExecution({ scope: scope!, signal, accountGrant: grant, requestGrant: request });
            this.assertPlannerExecutionGrant(grant, scope!);
          },
        });
        AgentAccountStore.#preparedPlannerExecutions.add(prepared);
        try { await run(prepared); }
        finally { AgentAccountStore.#preparedPlannerExecutions.delete(prepared); }
        // A runner result is not original launch/effect/writer settlement.
        throw new PluginSessionOwnershipError("Original ordinary planner launch/effect/writer settlement is not available; the result and lease remain uncommitted.");
      } catch (error) {
        if (scope) {
          try { await owner.quarantineServiceExecution({ scope, reason: "Original planner dispatch or settlement remains unresolved." }); }
          catch (cleanup) { throw new PluginSessionLaunchCleanupError(error, cleanup, "Planner execution and journal quarantine remain unresolved."); }
        }
        throw error;
      } finally { this.#plannerGrants.delete(grant); }
    });
    record.completion = work;
    const active = this.#plannerWork.get(request.selection.plannerAccountId) ?? new Set();
    active.add(record); this.#plannerWork.set(request.selection.plannerAccountId, active);
    void work.then(() => active.delete(record), error => {
      if (record.retain) record.failure = { error };
      else active.delete(record);
    });
    return work;
  }

  conversationContextView(
    accountId: string,
  ): Promise<ConversationContextPermissionView> {
    return this.serialized(async () => {
      const account = await this.contextAccount(accountId);
      return this.contextView(account, await this.contextAuthority(account));
    });
  }

  setConversationContextPermission(
    input: ConversationContextPermissionInput,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<ConversationContextPermissionView> {
    try {
      validateConversationContextInput(input);
      if (this.contextViews.get(input.accountId)?.token !== input.expectedView)
        throw new AgentAccountError(
          "Conversation context permission view is stale. Reload before confirming.",
          409,
        );
      for (const record of this.activeContextGrants.get(input.accountId) ?? [])
        record.child.assertExternalConversationContextControl();
      input = { ...input };
    } catch (error) {
      return Promise.reject(error);
    }
    const reason = new Error("Conversation context permission was revoked.");
    const children = new Set(
      input.decision === "revoke"
        ? this.closeContextGate(input.accountId, reason)
        : [],
    );
    const requestGate = this.contextGates.get(input.accountId);
    return this.withAccountPersistence(() => {
      const persistence = (async () => {
        const failed = this.contextGates.get(input.accountId)?.failed;
        if (failed) throw failed.error;
        const owner = this.#installationOwner;
        if (!owner)
          throw new AgentAccountError(
            "The original installation owner is unavailable for purpose mutation.",
            409,
          );
        signal?.throwIfAborted();
        const original = await this.serialized(() =>
          this.contextAccount(input.accountId),
        );
        const authority = await this.contextAuthority(original, signal);
        requireContextSnapshot(authority, original);
        assertContextSnapshotCurrent(authority);
        const permission: ConversationContextPermission = {
          purpose: "conversation-context",
          decision: input.decision,
          revision: (original.conversationContextPermission?.revision ?? 0) + 1,
          meaning: { ...authority.meaning },
        };
        if (!Number.isSafeInteger(permission.revision))
          throw new AgentAccountError(
            "Conversation context permission revision is exhausted.",
            409,
          );
        const reservation = await owner.reserveConversationContextMutation(
          {
            purpose: "conversation-context",
            accountId: original.id,
            permissionRevision:
              original.conversationContextPermission?.revision ?? 1,
            principalId: authority.principalId,
            credentialRevision: authority.credentialRevision,
            sourceId: authority.sourceId,
            sourceRevision: authority.sourceRevision,
            nativePolicyRevision: authority.nativePolicyRevision,
            meaning: { ...authority.meaning },
          },
          original.conversationContextPermission ?? null,
          permission,
          { signal },
        );
        return this.serialized(async () => {
          signal?.throwIfAborted();
          const account = await this.contextAccount(input.accountId);
          if (!isDeepStrictEqual(account, original))
            throw new AgentAccountError(
              "The original account changed before purpose persistence.",
              409,
            );
          assertContextSnapshotCurrent(authority);
          const view = this.contextViews.get(account.id)!;
          if (
            view.token !== input.expectedView ||
            view.fingerprint !== contextFingerprint(account, authority)
          )
            throw new AgentAccountError(
              "Conversation context permission authority or summary changed. Reload before confirming.",
              409,
            );
          const gate = this.contextGates.get(account.id);
          if (input.decision === "revoke" && gate !== requestGate)
            throw contextGateFailure(gate);
          if (gate?.failed) throw gate.failed.error;
          if (input.decision === "allow") {
            if (
              gate?.invalidated ||
              (gate?.reason !== undefined &&
                account.conversationContextPermission?.decision !== "revoke")
            )
              throw gate.reason;
            requireContextSnapshot(authority, account);
            assertContextSnapshotCurrent(authority);
          }
          await owner.verifyConversationContextMutation(reservation, {
            signal,
          });
          signal?.throwIfAborted();
          assertContextSnapshotCurrent(authority);
          const stored = await this.readContextAccounts();
          if (this.contextGates.get(account.id) !== gate)
            throw contextGateFailure(this.contextGates.get(account.id));
          stored.accounts = stored.accounts.map((entry) =>
            entry.id === account.id
              ? { ...entry, conversationContextPermission: permission }
              : entry,
          );
          if (input.decision === "allow") {
            for (const child of this.closeContextGate(
              account.id,
              new Error("Conversation context purpose permission changed."),
            ))
              children.add(child);
          }
          const mutationGate = this.contextGates.get(account.id);
          try {
            await this.persistContextPermission(stored);
            if (this.contextGates.get(account.id) !== mutationGate)
              throw contextGateFailure(this.contextGates.get(account.id));
            signal?.throwIfAborted();
            assertContextSnapshotCurrent(authority);
            await owner.completeConversationContextMutation(reservation, {
              signal,
            });
          } catch (error) {
            this.contextGates.set(account.id, {
              ...this.contextGates.get(account.id),
              reason,
              failed: { error },
            });
            throw error;
          }
          if (this.contextGates.get(account.id) !== mutationGate)
            throw contextGateFailure(this.contextGates.get(account.id));
          if (input.decision === "allow") this.contextGates.delete(account.id);
          return this.contextView(
            { ...account, conversationContextPermission: permission },
            authority,
          );
        });
      })();
      return (async () => {
        let failure: { error: unknown } | undefined;
        let result: ConversationContextPermissionView | undefined;
        try {
          result = await persistence;
        } catch (error) {
          failure = { error };
          if (!this.contextGates.get(input.accountId)?.failed) {
            for (const child of this.closeContextGate(input.accountId, error))
              children.add(child);
            this.contextGates.get(input.accountId)!.failed = { error };
          }
        }
        const outcomes = await Promise.allSettled(
          [...children].map((child) => child.joinConversationContext()),
        );
        const cleanupErrors = outcomes
          .filter(
            (outcome): outcome is PromiseRejectedResult =>
              outcome.status === "rejected",
          )
          .map((outcome) => outcome.reason);
        if (cleanupErrors.length) {
          const cleanup =
            cleanupErrors.length === 1
              ? cleanupErrors[0]
              : new AggregateError(
                  cleanupErrors,
                  "Original conversation context children failed to clean up.",
                );
          const error = new PluginSessionLaunchCleanupError(
            failure ? failure.error : reason,
            cleanup,
            "Conversation context permission change and original cleanup are unresolved.",
          );
          this.contextGates.set(input.accountId, {
            ...this.contextGates.get(input.accountId),
            reason,
            failed: { error },
          });
          throw error;
        }
        if (failure) throw failure.error;
        return result!;
      })();
    });
  }

  authorizeConversationContext(
    accountId: string | undefined,
    child: AppServerContext,
    releaseOwner: InstallationOwner,
    options: {
      query: ServiceQuery;
      execution: ServiceQueryInput["execution"];
      checkpointRef?: string;
    },
  ): Promise<ConversationContextGrant> {
    try {
      options = structuredClone(options);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.serialized(async () => {
      if (!accountId)
        throw new AgentAccountError(
          "Choose an explicit account for conversation context.",
          409,
        );
      if (
        !(child instanceof AppServerContext) ||
        !(releaseOwner instanceof InstallationOwner) ||
        releaseOwner !== this.#installationOwner
      )
        throw new AgentAccountError(
          "Conversation context requires its original SessionStore child and installation owner.",
          409,
        );
      child.assertActive();
      if (
        !isRecord(options) ||
        Object.keys(options).some(
          (key) => !["query", "execution", "checkpointRef"].includes(key),
        )
      )
        throw new AgentAccountError(
          "Invalid original conversation context request.",
        );
      validateContextQuery(options?.query);
      const query = Object.freeze({ ...options.query });
      const execution = structuredClone(options.execution);
      const executionOwner = validateExecutionIdentity(execution).owner;
      if (executionOwner.kind !== "service" || executionOwner.serviceId !== "voice-context")
        throw new AgentAccountError(
          "Conversation context requires its original service request execution.",
          409,
        );
      const checkpointRef = options.checkpointRef;
      const account = await this.contextAccount(accountId);
      const gate = this.contextGates.get(accountId);
      if (gate) throw contextGateFailure(gate);
      const permission = account.conversationContextPermission;
      if (permission?.decision !== "allow")
        throw new AgentAccountError(
          "The selected account has no conversation context purpose permission.",
          409,
        );
      const snapshot = await this.contextAuthority(account, child.signal);
      requireContextSnapshot(snapshot, account);
      assertContextSnapshotCurrent(snapshot);
      if (!isDeepStrictEqual(permission.meaning, snapshot.meaning))
        throw new AgentAccountError(
          "Conversation context permission meaning changed. Review the account purpose again.",
          409,
        );
      const binding: ConversationContextAccountBinding = {
        purpose: "conversation-context",
        accountId,
        permissionRevision: permission.revision,
        principalId: snapshot.principalId,
        credentialRevision: snapshot.credentialRevision,
        sourceId: snapshot.sourceId,
        sourceRevision: snapshot.sourceRevision,
        nativePolicyRevision: snapshot.nativePolicyRevision,
        meaning: { ...snapshot.meaning },
      };
      const authorization = await releaseOwner.armConversationContextAuthority(
        binding,
        checkpointRef,
      );
      if (
        execution.owner.lifecycleInstanceId !==
          authorization.binding.successor.instanceId ||
        execution.owner.lifecycleGeneration !==
          authorization.binding.successor.generation
      )
        throw new AgentAccountError(
          "Conversation context execution belongs to another lifecycle owner.",
          409,
        );
      child.assertActive();
      assertContextSnapshotCurrent(snapshot);
      if (this.contextGates.has(accountId))
        throw contextGateFailure(this.contextGates.get(accountId));
      releaseOwner.assertConversationContextAuthority(authorization, binding);
      const controller = new AbortController();
      const grant: ConversationContextGrant = Object.freeze({
        signal: AbortSignal.any([
          child.signal,
          snapshot.signal,
          controller.signal,
        ]),
        query,
        authorization,
      });
      const record = {
        child,
        snapshot,
        binding,
        releaseOwner,
        controller,
        grant,
        execution,
      };
      child.ownConversationContextGrant(() => {
        if (this.contextGrants.get(grant) === record)
          this.finishConversationContextGrant(grant, child);
      });
      this.contextGrants.set(grant, record);
      const active =
        this.activeContextGrants.get(accountId) ??
        new Set<ConversationContextGrantRecord>();
      active.add(record);
      this.activeContextGrants.set(accountId, active);
      return grant;
    });
  }

  assertConversationContextGrant(
    grant: unknown,
    child: AppServerContext,
  ): void {
    const record =
      typeof grant === "object" && grant !== null
        ? this.contextGrants.get(grant)
        : undefined;
    if (!record || record.child !== child)
      throw new AgentAccountError(
        "Conversation context requires its original account grant and child.",
        409,
      );
    child.assertConversationContextOwnership();
    record.grant.signal.throwIfAborted();
    const gate = this.contextGates.get(record.binding.accountId);
    if (gate) throw contextGateFailure(gate);
    assertContextSnapshotCurrent(record.snapshot);
    record.releaseOwner.assertConversationContextAuthority(
      record.grant.authorization,
      record.binding,
    );
  }

  assertConversationContextServiceGrant(
    grant: unknown,
    input: ServiceQueryInput | ServiceQueryScope,
  ): void {
    const record =
      typeof grant === "object" && grant !== null
        ? this.contextGrants.get(grant)
        : undefined;
    if (!record)
      throw new AgentAccountError(
        "Conversation context requires its original account grant and child.",
        409,
      );
    this.assertConversationContextGrant(grant, record.child);
    const target = record.grant.authorization.binding.target;
    if (
      input.provider !== "codex" ||
      input.accountId !== record.binding.accountId ||
      input.sourceId !== record.binding.sourceId ||
      input.domainId !== target.domainId ||
      input.policyDigest !== target.policyDigest ||
      input.configurationDigest !== target.configurationDigest ||
      !isDeepStrictEqual(input.query, record.grant.query) ||
      !isDeepStrictEqual(input.execution, record.execution) ||
      ("runtimeId" in input
        ? input.runtimeId !== target.runtime.id
        : !isDeepStrictEqual(input.runtime, target.runtime))
    )
      throw new AgentAccountError(
        "Conversation context service request differs from its original account, child, query or approved target.",
        409,
      );
  }

  finishConversationContextGrant(
    grant: ConversationContextGrant,
    child: AppServerContext,
  ): void {
    const record = this.contextGrants.get(grant);
    if (!record || record.child !== child)
      throw new AgentAccountError(
        "Conversation context requires its original account grant and child.",
        409,
      );
    this.contextGrants.delete(grant);
    const active = this.activeContextGrants.get(record.binding.accountId);
    active?.delete(record);
    if (!active?.size) {
      this.activeContextGrants.delete(record.binding.accountId);
    }
  }

  invalidateConversationContext(accountId: string, reason: unknown): void {
    this.closeContextGate(accountId, reason);
    this.contextGates.get(accountId)!.invalidated = true;
  }

  private closeContextGate(
    accountId: string,
    reason: unknown,
  ): AppServerContext[] {
    const prior = this.contextGates.get(accountId);
    this.contextGates.set(accountId, {
      ...prior,
      reason,
      ...(prior?.failed ? { failed: prior.failed } : {}),
      ...(prior?.invalidated ? { invalidated: true } : {}),
    });
    const children: AppServerContext[] = [];
    for (const record of this.activeContextGrants.get(accountId) ?? []) {
      record.controller.abort(reason);
      record.child.closeConversationContext(reason);
      children.push(record.child);
    }
    return [...new Set(children)];
  }

  private async contextAccount(accountId: string): Promise<StoredAgentAccount> {
    if (
      typeof accountId !== "string" ||
      !AGENT_ACCOUNT_ID_PATTERN.test(accountId)
    )
      throw new AgentAccountError(
        "Choose an explicit account for conversation context.",
      );
    const account = (await this.readContextAccounts()).accounts.find(
      (entry) => entry.id === accountId,
    );
    if (!account)
      throw new AgentAccountError(
        "The selected agent account no longer exists. Choose another account.",
        404,
      );
    return account;
  }

  private async readContextAccounts(): Promise<StoredAccounts> {
    const stored = parseStoredAccounts(await this.file.read<unknown>());
    this.assertCredentialRetirements(stored);
    if (stored.accounts.length > MAX_ACCOUNTS)
      throw new AgentAccountError(
        "Conversation context account count exceeds its limit.",
      );
    return stored;
  }

  private assertCredentialRetirements(stored: StoredAccounts): void {
    if ((stored.credentialRetirements?.length ?? 0) !== this.#credentialRetirements.size ||
      stored.credentialRetirements?.some(entry => !isDeepStrictEqual(this.#credentialRetirements.get(entry.id), entry)))
      throw new PluginSessionOwnershipError("Original client retirement evidence is unknown or changed; adoption is refused.");
  }

  private async contextAuthority(account: AgentAccount, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (
      account.providerId !== "codex" ||
      !this.options.conversationContextAuthority
    )
      return {
        summary: [
          "Read recent Codex conversation metadata from the selected account's authorized source.",
        ],
        blockedReason: MISSING_CONTEXT_AUTHORITY,
      };
    const authority = await this.options.conversationContextAuthority.inspect(
      account,
      signal,
    );
    signal?.throwIfAborted();
    validateContextAuthority(authority, account);
    return authority;
  }

  private contextView(
    account: StoredAgentAccount,
    authority:
      | ConversationContextAuthoritySnapshot
      | { summary: string[]; blockedReason: string },
  ): ConversationContextPermissionView {
    if (isContextSnapshot(authority)) {
      authority.signal.throwIfAborted();
      assertContextSnapshotCurrent(authority);
    }
    const token = randomBytes(32).toString("hex");
    this.contextViews.set(account.id, {
      token,
      fingerprint: contextFingerprint(account, authority),
    });
    return {
      accountId: account.id,
      providerId: account.providerId,
      accountLabel: account.label,
      purpose: "conversation-context",
      summary: [...authority.summary],
      decision: account.conversationContextPermission?.decision ?? "unset",
      viewRevision: token,
      ...(!isContextSnapshot(authority)
        ? { blockedReason: authority.blockedReason }
        : this.contextGates.get(account.id)?.failed ||
            this.contextGates.get(account.id)?.invalidated
          ? {
              blockedReason:
                "Original conversation context credential, permission or cleanup work remains unresolved.",
            }
          : {}),
    };
  }

  private async persistContextPermission(
    stored: StoredAccounts,
  ): Promise<void> {
    await this.file.write(stored);
    const originalFs = this.options.purposeFs ?? fs;
    for (const [target, flags] of [
      [this.file.filePath, constants.O_RDONLY | constants.O_NOFOLLOW],
      [
        this.file.rootPath,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      ],
    ] as const) {
      const handle = await originalFs.open(target, flags);
      let failure: { error: unknown } | undefined;
      try {
        await handle.sync();
      } catch (error) {
        failure = { error };
      }
      try {
        await handle.close();
      } catch (cleanup) {
        if (failure)
          throw new PluginSessionLaunchCleanupError(
            failure.error,
            cleanup,
            "Conversation context permission persistence and original file cleanup failed.",
          );
        throw cleanup;
      }
      if (failure) throw failure.error;
    }
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    return this.withAccountPersistence(() => {
      if (this.#accountWrite.getStore())
        throw new Error(
          "Reentrant account persistence is not permitted inside its original write.",
        );
      const run = this.queue.then(() =>
        this.#accountWrite.run(true, operation),
      );
      this.queue = run.catch(() => undefined);
      return run;
    });
  }

  private withAccountPersistence<T>(operation: () => Promise<T>): Promise<T> {
    let scope: { active: boolean } | undefined;
    try {
      const existing = this.#accountOperations.getStore();
      if (existing && !existing.active)
        throw new Error(
          "The original account persistence operation has ended.",
        );
      if (!existing && this.#accountPersistenceClosed)
        throw new Error("Account persistence admission is closed.");
      const admitted = { active: true };
      scope = admitted;
      const work = this.#accountOperations.run(admitted, operation);
      const completed = work.then(
        (value) => {
          admitted.active = false;
          this.#acceptedAccountOperations.delete(completed);
          return value;
        },
        (error) => {
          admitted.active = false;
          this.#acceptedAccountOperations.delete(completed);
          this.#accountPersistenceFailure ??= { error };
          throw error;
        },
      );
      this.#acceptedAccountOperations.add(completed);
      return completed;
    } catch (error) {
      if (scope) {
        scope.active = false;
        this.#accountPersistenceFailure ??= { error };
      }
      return Promise.reject(error);
    }
  }

  closeAccountPersistence(
    signal?: AbortSignal,
  ): Promise<AccountDocumentCheckpoint> {
    if (this.#accountOperations.getStore())
      return Promise.reject(
        new Error(
          "Account checkpoint control cannot run inside an admitted operation.",
        ),
      );
    this.#accountPersistenceClosed = true;
    this.#accountCheckpointPromise ??= this.captureAccountDocument(signal);
    return this.#accountCheckpointPromise;
  }

  private async captureAccountDocument(
    signal?: AbortSignal,
  ): Promise<AccountDocumentCheckpoint> {
    while (this.#acceptedAccountOperations.size)
      await Promise.allSettled([...this.#acceptedAccountOperations]);
    await this.queue;
    if (this.#accountPersistenceFailure)
      throw this.#accountPersistenceFailure.error;
    if (this.#pendingCredentialAccounts.size)
      throw new PluginSessionOwnershipError("The original pending credential sources require exact settlement before checkpoint.");
    if ([...this.contextGates.values()].some(gate => gate.login))
      throw new PluginSessionOwnershipError("The original login credential writer settlement remains unresolved.");
    signal?.throwIfAborted();
    const document = await this.file.readAndSync(
      MAX_ACCOUNT_DOCUMENT_BYTES,
      (value) => {
        const stored = parseStoredAccounts(value);
        if (stored.accounts.length > MAX_ACCOUNTS)
          throw new Error("Account checkpoint exceeds its account limit.");
        return stored;
      },
    );
    if (this.#activeCredentialWriters.size || document.credentialWriters?.length || document.credentialRetirements?.length || this.#credentialRetirements.size ||
      document.credentialWriterOwner && !isDeepStrictEqual(document.credentialWriterOwner, this.#credentialWriterOwner))
      throw new PluginSessionOwnershipError("The original account credential writers require explicit settlement or adoption before checkpoint.");
    signal?.throwIfAborted();
    const receipt: AccountDocumentCheckpoint = Object.freeze({
      [accountDocumentCheckpoint]: true as const,
    });
    this.#accountCheckpoint = { receipt, document };
    return receipt;
  }

  readAccountDocumentCheckpoint(receipt: unknown): StoredAccounts {
    if (!this.#accountCheckpoint || this.#accountCheckpoint.receipt !== receipt)
      throw new Error(
        "Account checkpoint requires its exact original account owner receipt.",
      );
    return structuredClone(this.#accountCheckpoint.document);
  }

  async state(): Promise<AgentAccountsState> {
    const [accounts, providers] = await Promise.all([
      this.list(),
      Promise.all(AGENT_PROVIDER_IDS.map(providerId => readAgentProviderStatus(providerId, this.env)))
    ]);
    return { providers, accounts };
  }

  configuredPlannerAccounts(model: string): Promise<PlannerAccountsView> {
    return this.readPlannerAccounts(model).then(({ view }) => view);
  }

  async resolvePlannerSelection(selection: PlannerAccountSelection, model: string, signal?: AbortSignal) {
    selection = parsePlannerAccountSelection(selection);
    signal?.throwIfAborted();
    const { view, accounts } = await this.readPlannerAccounts(model);
    signal?.throwIfAborted();
    if (selection.plannerAccountRevision !== view.revision)
      throw new AgentAccountError("Planner accounts or model changed. Confirm the current account view again.", 409);
    const account = accounts.find(account => account.id === selection.plannerAccountId);
    if (!account || account.providerId !== view.provider)
      throw new AgentAccountError("Choose a configured account for the current planner provider.", 409);
    const gate = this.contextGates.get(account.id);
    if (gate?.login || gate?.credentialMutation)
      throw contextGateFailure(gate);
    // This is a request choice. Native credential, target and policy authority
    // must still be obtained before any execution preparation.
    return Object.freeze({ account: Object.freeze(publicAccount(account)), model, selection: Object.freeze({ ...selection }) });
  }

  private readPlannerAccounts(model: string) {
    const read = this.queue.then(async () => {
      if (!MODEL_ID_PATTERN.test(model)) throw new AgentAccountError("The configured planner model is invalid.", 409);
      if (this.#accountPersistenceClosed)
        throw new AgentAccountError("Account persistence admission is closed.", 409);
      const provider = isClaudeModel(model) ? "claude" as const : "codex" as const;
      const accounts = (await this.readContextAccounts()).accounts.filter(account => account.providerId === provider);
      const rows = accounts.map(account => ({
        id: account.id, provider, label: account.label,
        sourceSummary: account.imported ? "Existing provider home" : "CloudX account home",
        policySummary: `${account.kind === "subscription" ? "Subscription login" : "API key"}; native policy requires execution admission`,
      }));
      const revision = createHash("sha256").update(JSON.stringify({ model, provider, rows,
        sources: accounts.map(account => this.home(account)),
      })).digest("hex");
      return { accounts, view: { revision, provider, model, accounts: rows } satisfies PlannerAccountsView };
    });
    // Reads share ordering with mutations but neither import native accounts
    // nor turn an invalid browser selection into a persistence failure.
    this.queue = read.then(() => undefined, () => undefined);
    return read;
  }

  async list(): Promise<AgentAccount[]> {
    return (await this.mutate(async stored => stored)).accounts.filter(account => !this.#pendingCredentialAccounts.has(account.id)).map(publicAccount);
  }

  async get(accountId: string): Promise<AgentAccount> {
    const account = (await this.list()).find(entry => entry.id === accountId);
    if (!account) throw new AgentAccountError("The selected agent account no longer exists. Choose another account.", 404);
    return account;
  }

  // Returns the requested account, or the provider's default account.
  async resolve(providerId: AgentProviderId, accountId?: string): Promise<AgentAccount> {
    if (accountId) {
      const account = await this.get(accountId);
      if (account.providerId !== providerId) throw new AgentAccountError(`Account ${account.label} belongs to ${agentProviderLabel(account.providerId)}, not ${agentProviderLabel(providerId)}.`);
      return account;
    }
    const accounts = (await this.list()).filter(entry => entry.providerId === providerId);
    const account = accounts.find(entry => entry.isDefault) ?? accounts[0];
    if (!account) throw new AgentAccountError(`No ${agentProviderLabel(providerId)} account is configured. Add one in Settings → Agents & accounts.`, 409);
    return account;
  }

  async hasAccount(providerId: AgentProviderId): Promise<boolean> {
    return (await this.list()).some(entry => entry.providerId === providerId);
  }

  // The provider's own home, such as ~/.claude, whose settings and sessions
  // every account of that provider shares.
  providerHome(providerId: AgentProviderId): string {
    return providerHome(providerId, this.env);
  }

  // The directory that holds this account's credentials. Imported accounts use
  // the provider's own home so existing logins keep working.
  home(account: AgentAccount): string {
    if (this.#credentialMutations && this.contextGates.get(account.id)?.credentialMutation)
      throw new PluginSessionOwnershipError("The original account credential mutation gate forbids exposing its home to another writer.");
    this.#unlaunchedHomes.delete(account.id);
    return this.accountHome(account);
  }

  private accountHome(account: AgentAccount): string {
    if (account.imported) return providerHome(account.providerId, this.env);
    return path.join(this.root, account.providerId, account.id);
  }

  async create(input: AgentAccountCreateInput, signal?: AbortSignal): Promise<AgentAccount> {
    return this.withAccountPersistence(async () => {
      signal?.throwIfAborted();
      if (!isAgentProviderId(input.providerId))
        throw new AgentAccountError("Choose Codex or Claude.");
      const label = validateAgentAccountLabel(input.label);
      if (input.kind !== "subscription" && input.kind !== "api-key")
        throw new AgentAccountError(
          "Choose a subscription login or an API key.",
        );
      const apiKey =
        input.kind === "api-key" ? validateApiKey(input.apiKey) : undefined;
      const created: AgentAccount = {
        id: `${input.providerId}-${randomBytes(6).toString("hex")}`,
        providerId: input.providerId, label, kind: input.kind,
        isDefault: false, createdAt: new Date().toISOString(),
      };
      if (apiKey && this.#credentialMutations) {
        if (created.providerId !== "claude") throw new PluginSessionOwnershipError("Only fresh owned Claude API-key creation has an original mutation producer.");
        return this.#credentialMutations.createApiKey(created, apiKey, signal);
      }
      await this.serialized(async () => {
        const { stored } = await this.readWithImports();
        if (this.accountCapacity(stored) + this.#pendingAccountCreates >= MAX_ACCOUNTS)
          throw new AgentAccountError(`At most ${MAX_ACCOUNTS} agent accounts can be configured.`);
        this.#pendingAccountCreates++;
      });
      let capacityReserved = true;
      const releaseCapacity = () => {
        if (!capacityReserved) return;
        this.#pendingAccountCreates--;
        capacityReserved = false;
      };
      try {
        const prepare = async () => {
          if (apiKey && created.providerId === "claude") {
            const launch = claudeAccountLaunch(this.env, this.providerHome("claude"), { ANTHROPIC_API_KEY: apiKey });
            await assertClaudeAccountCompatibility(launch.policy);
            signal?.throwIfAborted();
          }
          if (apiKey) {
            await fs.mkdir(this.home(created), { recursive: true, mode: 0o700 });
            signal?.throwIfAborted();
          }
          const stored = await this.mutate(async (stored) => {
            signal?.throwIfAborted();
            if (this.accountCapacity(stored) >= MAX_ACCOUNTS)
              throw new AgentAccountError(
                `At most ${MAX_ACCOUNTS} agent accounts can be configured.`,
              );
            created.isDefault = !stored.accounts.some(
              (entry) => entry.providerId === created.providerId,
            );
            if (!apiKey && this.#credentialMutations) {
              await fs.mkdir(path.dirname(this.accountHome(created)), { recursive: true, mode: 0o700 });
              const effect = await OwnedAccountDeletion.create(this.accountHome(created));
              this.#unlaunchedHomes.set(created.id, { effect, account: structuredClone(created) });
            } else if (!apiKey) await fs.mkdir(this.home(created), { recursive: true, mode: 0o700 });
            releaseCapacity();
            return { ...stored, accounts: [...stored.accounts, created] };
          });
          signal?.throwIfAborted();
          return publicAccount(stored.accounts.find(account => account.id === created.id)!);
        };
        if (!apiKey) return await prepare();
        return await this.withCredentialMutation(created.id, "api-key", signal, async () => {
          const account = await prepare();
          await this.storeApiKey(account, apiKey, signal);
          signal?.throwIfAborted();
          const status = await this.readLoginStatus(account, signal);
          signal?.throwIfAborted();
          const verified = await this.update(account.id, current => ({ ...current, ...status, lastVerifiedAt: new Date().toISOString() }));
          signal?.throwIfAborted();
          return verified;
        });
      } finally { releaseCapacity(); }
    });
  }

  private withCredentialMutation<T>(
    accountId: string,
    kind: "api-key" | "deletion",
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.withAccountPersistence(async () => {
      signal?.throwIfAborted();
      if (typeof accountId !== "string" || !AGENT_ACCOUNT_ID_PATTERN.test(accountId))
        throw new AgentAccountError("Choose the explicit account to change.");
      if ([...this.#activeCredentialWriters.values()].includes(accountId))
        throw new PluginSessionOwnershipError("The original account credential writer remains unjoined.");
      const prior = this.contextGates.get(accountId);
      if (prior?.failed) throw prior.failed.error;
      if (prior?.login)
        throw new PluginSessionOwnershipError("The original login allocation must be reconciled before removing its account.");
      if (prior?.credentialMutation)
        throw new PluginSessionOwnershipError("The original account credential allocation remains unresolved.");
      for (const record of this.activeContextGrants.get(accountId) ?? [])
        record.child.assertExternalConversationContextControl();
      const reason = new PluginSessionOwnershipError("The original account credential mutation remains unresolved.");
      for (const work of this.#plannerWork.get(accountId) ?? []) work.controller.abort(reason);
      const children = this.closeContextGate(accountId, reason);
      const gate = this.contextGates.get(accountId)!;
      Object.assign(gate, { invalidated: true, credentialMutation: kind });
      let refusedAbsent = false;
      try {
        let failure: { error: unknown } | undefined;
        try {
          if (kind === "deletion") {
            try { await this.serialized(() => this.contextAccount(accountId)); }
            catch (error) {
              if (error instanceof AgentAccountError && error.statusCode === 404 && !prior && !children.length && this.contextGates.get(accountId) === gate) {
                this.contextGates.delete(accountId);
                refusedAbsent = true;
              }
              throw error;
            }
          }
          await this.serialized(async () => this.requireCredentialWritersJoined(await this.readContextAccounts(), accountId));
          if (!this.#installationOwner) throw new PluginSessionOwnershipError("The original installation owner is required before credential mutation.");
          await this.#installationOwner.fenceAccountCredentialMutation(accountId, kind);
        } catch (error) { failure = { error }; }
        const joined = await Promise.allSettled([...children.map(child => child.joinConversationContext()), ...[...(this.#plannerWork.get(accountId) ?? [])].map(work => work.completion)]);
        const errors = joined.filter((result): result is PromiseRejectedResult => result.status === "rejected").map(result => result.reason);
        if (errors.length)
          throw new PluginSessionLaunchCleanupError(
            failure ? failure.error : signal?.aborted ? signal.reason : reason,
            errors.length === 1 ? errors[0] : new AggregateError(errors, "Original account context cleanup failed."),
            "Original account credential mutation and context cleanup remain unresolved.",
          );
        if (failure) throw failure.error;
        signal?.throwIfAborted();
        return await operation();
      } catch (error) {
        const failure = signal?.aborted && error !== signal.reason && !(error instanceof PluginSessionLaunchCleanupError && error.launchError === signal.reason)
          ? new PluginSessionLaunchCleanupError(signal.reason, error, "Original account cancellation and accepted mutation failed.") : error;
        if (!refusedAbsent) this.contextGates.get(accountId)!.failed = { error: failure };
        throw failure;
      }
    });
  }

  async setDefault(accountId: string): Promise<AgentAccount> {
    const stored = await this.mutate(async current => {
      const target = current.accounts.find(entry => entry.id === accountId);
      if (!target) throw new AgentAccountError("The selected agent account no longer exists.", 404);
      return {
        ...current,
        accounts: current.accounts.map(entry => entry.providerId === target.providerId ? { ...entry, isDefault: entry.id === accountId } : entry)
      };
    });
    return publicAccount(stored.accounts.find(entry => entry.id === accountId)!);
  }

  async delete(accountId: string, signal?: AbortSignal): Promise<void> {
    if (this.#credentialMutations) return this.#credentialMutations.delete(accountId, signal);
    return this.withCredentialMutation(accountId, "deletion", signal, async () => {
      const removed = await this.serialized(() => this.contextAccount(accountId));
      signal?.throwIfAborted();
      // Imported provider homes remain outside CloudX ownership.
      if (!removed.imported)
        await fs.rm(this.home(removed), { recursive: true, force: true });
      signal?.throwIfAborted();
      await this.mutate(async (current) => {
        signal?.throwIfAborted();
        const currentAccount = current.accounts.find(entry => entry.id === accountId);
        if (!currentAccount)
          throw new PluginSessionOwnershipError("The original account disappeared during owned deletion.");
        const remaining = current.accounts.filter(
          (entry) => entry.id !== accountId,
        );
        if (currentAccount.isDefault) {
          const next = remaining.find(
            (entry) => entry.providerId === currentAccount.providerId,
          );
          if (next) next.isDefault = true;
        }
        return { ...current, accounts: remaining };
      });
      signal?.throwIfAborted();
      this.contextViews.delete(accountId);
      if (!this.activeContextGrants.has(accountId))
        this.contextGates.delete(accountId);
    });
  }

  async verify(accountId: string, signal?: AbortSignal): Promise<AgentAccount> {
    this.#unlaunchedHomes.delete(accountId);
    return this.withAccountPersistence(async () => {
      const account = await this.get(accountId);
      const status = await this.readLoginStatus(account, signal);
      return this.update(accountId, (current) => ({
        ...current,
        ...status,
        lastVerifiedAt: new Date().toISOString(),
      }));
    });
  }

  async loginAccount(accountId: string): Promise<AgentAccount> {
    const account = await this.contextAccount(accountId);
    if (account.kind !== "subscription") throw new AgentAccountError("API key accounts do not use an interactive login. Remove the account and add the new key instead.");
    return publicAccount(account);
  }

  startLogin(
    accountId: string,
    owner: object,
    tabId: string,
    signal: AbortSignal | undefined,
    launch: (account: AgentAccount, command: AgentLoginCommand, lifetime: AgentLoginLifetime) => Promise<PluginSession>,
  ): Promise<PluginSession> {
    this.#unlaunchedHomes.delete(accountId);
    let resolveReady!: (session: PluginSession) => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<PluginSession>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    const allocation: AccountLoginAllocation = { owner, tabId };
    let terminal: TerminalProcess | undefined;
    let cleanup: (() => Promise<void>) | undefined;
    let unsubscribe: (() => void) | undefined;
    let work!: Promise<void>;
    let acceptingBindings = false;
    let readyResolved = false;
    const lifetime: AgentLoginLifetime = Object.freeze({
      get completion() { return work; },
      end,
      bindTerminal: (original: TerminalProcess) => {
        if (!acceptingBindings || terminal || [...this.contextGates.values()].some(gate => gate.login?.terminal === original))
          throw new PluginSessionOwnershipError("The original login terminal is already bound or belongs to another allocation.");
        terminal = original;
        allocation.terminal = original;
        cleanup = () => original.terminate();
        unsubscribe = original.onExit(() => {
          this.invalidateConversationContext(accountId, new Error("The original managed credential writer outcome is unresolved after login terminal exit."));
          end();
        });
      },
      bindSession: (session: PluginSession, originalCleanup: () => Promise<void>) => {
        if (!acceptingBindings || !terminal || allocation.session || session.tab.id !== tabId)
          throw new PluginSessionOwnershipError("Login requires its exact original terminal and session allocation.");
        allocation.session = session;
        cleanup = originalCleanup;
      },
    });
    work = this.withAccountPersistence(async () => {
      let failure: { error: unknown } | undefined;
      const onAbort = () => end();
      try {
        signal?.throwIfAborted();
        if (!AGENT_ACCOUNT_ID_PATTERN.test(accountId) || !tabId || !owner)
          throw new PluginSessionOwnershipError("Login requires an explicit original account and session allocation.");
        if (this.contextGates.get(accountId)?.login)
          throw new PluginSessionOwnershipError("The original login allocation is already retained for this account.");
        if (this.contextGates.get(accountId)?.credentialMutation)
          throw new PluginSessionOwnershipError("The original account credential mutation remains unresolved.");
        const children = [...new Set([...(this.activeContextGrants.get(accountId) ?? [])].map(record => record.child))];
        for (const work of this.#plannerWork.get(accountId) ?? []) work.controller.abort(new Error("The original account login may change credential authority."));
        this.invalidateConversationContext(accountId, new Error("The original account login may change credential authority."));
        this.contextGates.get(accountId)!.login = allocation;
        signal?.addEventListener("abort", onAbort, { once: true });
        const joined = await Promise.allSettled([...children.map(child => child.joinConversationContext()), ...[...(this.#plannerWork.get(accountId) ?? [])].map(work => work.completion)]);
        const failures = joined.filter((result): result is PromiseRejectedResult => result.status === "rejected").map(result => result.reason);
        if (failures.length) throw new AggregateError(failures, "Original account context cleanup failed before login preparation.");
        signal?.throwIfAborted();
        const account = await this.serialized(() => this.loginAccount(accountId));
        signal?.throwIfAborted();
        // This records refusal, never initialization or credential authority.
        await this.#installationOwner?.fenceAccountCredentialMutation(accountId, "login");
        signal?.throwIfAborted();
        const command = await this.prepareLogin(account, signal);
        signal?.throwIfAborted();
        acceptingBindings = true;
        const session = await launch(account, command, lifetime);
        acceptingBindings = false;
        if (allocation.session !== session)
          throw new PluginSessionOwnershipError("The original login session was not bound to its allocation.");
        signal?.throwIfAborted();
        readyResolved = true;
        resolveReady(session);
        await ended;
        signal?.throwIfAborted();
      } catch (error) {
        failure = { error: signal?.aborted && error !== signal.reason ? new PluginSessionLaunchCleanupError(signal.reason, error, "Original login cancellation and accepted work failed.") : error };
      }
      acceptingBindings = false;
      if (cleanup) {
        try { await cleanup(); }
        catch (error) {
          if (!failure && signal?.aborted) failure = { error: signal.reason };
          failure = { error: failure ? new PluginSessionLaunchCleanupError(failure.error, error, "Original account login and terminal cleanup failed.") : error };
        }
      }
      if (!failure && signal?.aborted) failure = { error: signal.reason };
      if (terminal && !failure) {
        try { await this.verify(accountId, signal); }
        catch (error) {
          failure = { error: signal?.aborted && error !== signal.reason ? new PluginSessionLaunchCleanupError(signal.reason, error, "Original login cancellation and status verification failed.") : error };
        }
      }
      try { unsubscribe?.(); }
      catch (error) {
        failure = { error: failure ? new PluginSessionLaunchCleanupError(failure.error, error, "Original account login and observation cleanup failed.") : error };
      }
      signal?.removeEventListener("abort", onAbort);
      if (!failure && signal?.aborted) failure = { error: signal.reason };
      if (failure) {
        if (!readyResolved && this.contextGates.get(accountId)?.login === allocation && !(failure.error instanceof PluginSessionOwnershipError))
          throw new PluginSessionOwnershipError("The original account login preparation or dispatch remains unresolved.", { cause: failure.error });
        throw failure.error;
      }
    });
    allocation.completion = work;
    void work.then(() => {}, error => {
      allocation.failure = { error };
      rejectReady(error);
    });
    return ready;
  }

  restoreLogin(accountId: string, owner: object, tabId: string): PluginSession {
    const allocation = this.contextGates.get(accountId)?.login;
    if (!allocation || allocation.owner !== owner || allocation.tabId !== tabId || !allocation.session)
      throw new PluginSessionOwnershipError("The original account login allocation is unavailable. Credential writer ownership remains unresolved.");
    return allocation.session;
  }

  private async prepareLogin(account: AgentAccount, signal?: AbortSignal): Promise<AgentLoginCommand> {
    signal?.throwIfAborted();
    const home = this.home(account);
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    signal?.throwIfAborted();
    const command = agentCommand(account.providerId, this.env);
    if (account.providerId === "claude") {
      const launch = await this.claudeAccountCommand(account, this.env, signal);
      return { command: agentCommand("claude", launch.env), args: [...launch.args, "auth", "login"], env: launch.env, enforced: launch.enforced, cwd: home };
    }
    return { command, args: ["login"], env: { ...this.env, CODEX_HOME: home }, enforced: { set: { CODEX_HOME: home }, unset: [] }, cwd: home };
  }

  // Environment additions a launch needs beyond the provider home itself.
  async launchEnv(account: AgentAccount): Promise<Record<string, string>> {
    this.#unlaunchedHomes.delete(account.id);
    if (account.kind !== "api-key" || account.providerId !== "claude") return {};
    return { ANTHROPIC_API_KEY: await this.readApiKey(account) };
  }

  // Environment for a one-shot Claude Code run on the default Claude account,
  // using the account home as its config dir.
  async defaultClaudeLaunch(baseEnv: NodeJS.ProcessEnv = this.env) {
    const account = await this.resolve("claude");
    return this.claudeAccountCommand(account, baseEnv);
  }

  private async claudeAccountCommand(account: AgentAccount, baseEnv: NodeJS.ProcessEnv = this.env, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const home = this.home(account);
    const launch = claudeAccountLaunch(buildToolEnv(baseEnv), home, await this.launchEnv(account));
    await pinClaudeExecutable(launch.env, home);
    signal?.throwIfAborted();
    await verifyClaudeAccountPolicyVersion(agentCommand("claude", launch.env), launch.env, undefined, signal);
    signal?.throwIfAborted();
    await assertClaudeAccountCompatibility(launch.policy);
    signal?.throwIfAborted();
    const text = `${JSON.stringify(launch.policy.settings, null, 2)}\n`;
    const directory = path.join(home, ".cloudx-account-policy");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    signal?.throwIfAborted();
    const settingsPath = path.join(directory, `${createHash("sha256").update(text).digest("hex")}.json`);
    await writeTextFileAtomic(directory, settingsPath, text, "Claude account launch policy", 0o600);
    signal?.throwIfAborted();
    return { ...launch, args: ["--settings", settingsPath] };
  }

  private async readLoginStatus(account: AgentAccount, signal?: AbortSignal): Promise<Pick<AgentAccount, "loggedIn" | "authMethod">> {
    const home = this.home(account);
    const command = agentCommand(account.providerId, this.env);
    if (account.providerId === "claude") {
      const launch = await this.claudeAccountCommand(account, this.env, signal);
      const result = await runAgentCli(agentCommand("claude", launch.env), [...launch.args, "auth", "status", "--json"], { env: launch.env, cwd: home, signal, joinClose: true });
      return parseClaudeNativeAccountStatus(result, launch.policy);
    }
    const result = await runAgentCli(command, ["login", "status"], { env: { ...this.env, CODEX_HOME: home }, cwd: home, signal, joinClose: true });
    const summary = `${result.stdout}\n${result.stderr}`.split(/\r?\n/u).map(line => line.trim()).find(line => /logged in/iu.test(line));
    return { loggedIn: result.code === 0, ...(summary ? { authMethod: summary.slice(0, 64) } : {}) };
  }

  private async storeApiKey(account: AgentAccount, apiKey: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const home = this.home(account);
    if (account.providerId === "codex") {
      const result = await runAgentCli(agentCommand("codex", this.env), ["login", "--with-api-key"], {
        env: { ...this.env, CODEX_HOME: home }, cwd: home, stdin: `${apiKey}\n`, signal, joinClose: true,
      });
      if (result.code !== 0) throw new AgentAccountError("Codex rejected the API key login. Check the key and the installed Codex version.", 502);
      return;
    }
    await writeTextFileAtomic(home, path.join(home, API_KEY_FILE), apiKey, "Claude API key", 0o600);
  }

  private async readApiKey(account: AgentAccount): Promise<string> {
    try {
      return (await fs.readFile(path.join(this.home(account), API_KEY_FILE), "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new AgentAccountError(`The API key for ${account.label} is missing. Remove the account and add it again.`, 409);
      throw error;
    }
  }

  private async update(accountId: string, change: (account: AgentAccount) => AgentAccount): Promise<AgentAccount> {
    const stored = await this.mutate(async current => {
      if (!current.accounts.some(entry => entry.id === accountId)) throw new AgentAccountError("The selected agent account no longer exists.", 404);
      return { ...current, accounts: current.accounts.map(entry => entry.id === accountId ? change(entry) : entry) };
    });
    return publicAccount(stored.accounts.find(entry => entry.id === accountId)!);
  }

  private mutate(change: (stored: StoredAccounts) => Promise<StoredAccounts>): Promise<StoredAccounts> {
    return this.serialized(async () => {
      const current = await this.readWithImports();
      const next = await change(current.stored);
      if (current.changed || next !== current.stored) await this.file.write(next);
      return next;
    });
  }

  private async readWithImports(): Promise<{ stored: StoredAccounts; changed: boolean }> {
    const stored = parseStoredAccounts(await this.file.read<unknown>());
    this.assertCredentialRetirements(stored);
    let changed = false;
    for (const providerId of AGENT_PROVIDER_IDS) {
      if (stored.importedProviders.includes(providerId)) continue;
      const kind = await nativeLoginKind(providerId, providerHome(providerId, this.env));
      if (!kind) continue;
      stored.importedProviders.push(providerId);
      stored.accounts.push({
        id: `${providerId}-home`,
        providerId,
        label: `${agentProviderLabel(providerId)} (${displayPath(providerHome(providerId, this.env), this.env)})`,
        kind,
        isDefault: !stored.accounts.some(entry => entry.providerId === providerId),
        createdAt: new Date().toISOString(),
        imported: true
      });
      changed = true;
    }
    return { stored, changed };
  }
}

export function providerHome(providerId: AgentProviderId, env: NodeJS.ProcessEnv = process.env): string {
  if (providerId === "codex") return resolveCodexHome(env);
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return configured && path.isAbsolute(configured) ? configured : path.join(env.HOME?.trim() || os.homedir(), ".claude");
}

function displayPath(target: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME?.trim();
  return home && target.startsWith(`${home}${path.sep}`) ? `~${target.slice(home.length)}` : target;
}

// How an existing provider home is signed in, or undefined without a login.
// Codex records the method in auth.json (codex-rs AuthMode: "apikey",
// "chatgpt", "chatgptAuthTokens"); older files only hold the key or tokens.
// Claude's .credentials.json holds a claude.ai OAuth login; a Console key
// lives in .claude.json instead and is not imported.
async function nativeLoginKind(providerId: AgentProviderId, home: string): Promise<AgentAccountKind | undefined> {
  const credentials = path.join(home, providerId === "codex" ? "auth.json" : ".credentials.json");
  let parsed: unknown;
  try {
    const stat = await fs.stat(credentials);
    if (!stat.isFile() || stat.size > MAX_CREDENTIALS_BYTES) return undefined;
    parsed = JSON.parse(await fs.readFile(credentials, "utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (providerId === "claude") return isRecord(parsed.claudeAiOauth) ? "subscription" : undefined;
  if (parsed.auth_mode === "apikey") return "api-key";
  if (typeof parsed.auth_mode === "string") return "subscription";
  if (isRecord(parsed.tokens)) return "subscription";
  return typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY ? "api-key" : undefined;
}

function validateApiKey(value: unknown): string {
  if (typeof value !== "string") throw new AgentAccountError("Enter the API key.");
  const key = value.trim();
  if (!key) throw new AgentAccountError("Enter the API key.");
  if (key.length > MAX_API_KEY_LENGTH || /\s/u.test(key)) throw new AgentAccountError("The API key format is invalid.");
  return key;
}

function parseStoredAccounts(value: unknown): StoredAccounts {
  if (value === undefined) return { version: 1, accounts: [], importedProviders: [], credentialWriters: [] };
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.accounts) || !Array.isArray(value.importedProviders))
    throw new Error("Agent accounts file is invalid. Fix or remove agent-accounts.json in the CloudX data directory.");
  const accounts = value.accounts.map(parseStoredAccount);
  if (new Set(accounts.map(account => account.id)).size !== accounts.length) throw new Error("Agent accounts file contains duplicate account ids.");
  let credentialWriters: CredentialWriterRecord[] | undefined;
  if (value.credentialWriters !== undefined) {
    if (!Array.isArray(value.credentialWriters) || value.credentialWriters.length > 1024)
      throw new Error("Agent account credential writer evidence is invalid.");
    credentialWriters = value.credentialWriters.map(parseCredentialWriter);
    if (new Set(credentialWriters.map(writer => writer.id)).size !== credentialWriters.length)
      throw new Error("Agent account credential writer evidence contains duplicate allocations.");
  }
  const credentialWriterOwner = value.credentialWriterOwner === undefined ? undefined : parseCredentialWriterOwner(value.credentialWriterOwner);
  let credentialRetirements: CredentialRetirementRecord[] | undefined;
  if (value.credentialRetirements !== undefined) {
    if (!Array.isArray(value.credentialRetirements) || value.credentialRetirements.length > 1024)
      throw new Error("Agent account credential retirement evidence is invalid.");
    credentialRetirements = value.credentialRetirements.map(parseCredentialRetirement);
    if (new Set(credentialRetirements.map(entry => entry.id)).size !== credentialRetirements.length ||
      credentialRetirements.some(entry => credentialWriters?.some(writer => writer.id === entry.id)))
      throw new Error("Agent account credential retirement evidence is duplicated or torn.");
  }
  return { version: 1, accounts, importedProviders: value.importedProviders.filter(isAgentProviderId),
    ...(credentialWriterOwner ? { credentialWriterOwner } : {}),
    ...(credentialRetirements ? { credentialRetirements } : {}),
    ...(credentialWriters ? { credentialWriters } : {}) };
}

function parseCredentialWriterOwner(value: unknown): CredentialWriterOwner {
  const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
  if (!isRecord(value) || Object.keys(value).sort().join() !== "lifecycleGeneration,lifecycleInstanceId,storeId" ||
    !uuid(value.storeId) || !uuid(value.lifecycleInstanceId) || typeof value.lifecycleGeneration !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.lifecycleGeneration))
    throw new Error("Agent account credential writer evidence owner is invalid.");
  return { storeId: value.storeId, lifecycleInstanceId: value.lifecycleInstanceId, lifecycleGeneration: value.lifecycleGeneration };
}

function parseCredentialWriter(value: unknown): CredentialWriterRecord {
  const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
  if (!isRecord(value) || Object.keys(value).sort().join() !== ["accountId", "executions", "id", "lifecycleGeneration", "lifecycleInstanceId", "status", "storeId", ...(value.pendingAccount === undefined ? [] : ["pendingAccount"]), ...(value.allocation === undefined ? [] : ["allocation"])].sort().join() ||
    !uuid(value.id) || !uuid(value.storeId) || !uuid(value.lifecycleInstanceId) || typeof value.accountId !== "string" || !AGENT_ACCOUNT_ID_PATTERN.test(value.accountId) ||
    typeof value.lifecycleGeneration !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.lifecycleGeneration) ||
    !["active", "settled"].includes(value.status as string) || !Array.isArray(value.executions) || value.executions.length > 128 ||
    value.executions.some(execution => !isRecord(execution) || Object.keys(execution).sort().join() !== "bootId,directory,executionId,pidNamespace" ||
      !uuid(execution.executionId) || !uuid(execution.bootId) || typeof execution.directory !== "string" || !path.isAbsolute(execution.directory) ||
      typeof execution.pidNamespace !== "string" || !/^pid:\[\d+\]$/.test(execution.pidNamespace)))
    throw new Error("Agent account credential writer evidence is invalid.");
  if (value.pendingAccount !== undefined) {
    const pending = parseStoredAccount(value.pendingAccount);
    if (pending.id !== value.accountId || pending.providerId !== "claude" || pending.kind !== "api-key" || pending.imported || value.status !== "active")
      throw new Error("Original pending account credential capacity evidence is invalid.");
  }
  if (value.allocation !== undefined) readMutationAllocation(value.allocation);
  return structuredClone(value) as unknown as CredentialWriterRecord;
}

function parseCredentialRetirement(value: unknown): CredentialRetirementRecord {
  if (!isRecord(value) || Object.keys(value).sort().join() !== ["id", "allocation", "checkpoint", ...(value.pendingAccount === undefined ? [] : ["pendingAccount"])].sort().join() ||
    typeof value.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.id) || !isRecord(value.checkpoint) ||
    Object.keys(value.checkpoint).sort().join() !== "documentDigest,effectDigest" ||
    typeof value.checkpoint.documentDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.checkpoint.documentDigest) ||
    typeof value.checkpoint.effectDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.checkpoint.effectDigest))
    throw new Error("Original account credential retirement marker is invalid.");
  const pendingAccount = value.pendingAccount === undefined ? undefined : parseStoredAccount(value.pendingAccount);
  if (pendingAccount && (pendingAccount.providerId !== "claude" || pendingAccount.kind !== "api-key" || pendingAccount.imported ||
    pendingAccount.loggedIn !== true || pendingAccount.authMethod !== "api_key"))
    throw new Error("Original pending account retirement capacity is invalid.");
  return { id: value.id, allocation: readMutationAllocation(value.allocation),
    checkpoint: { documentDigest: value.checkpoint.documentDigest, effectDigest: value.checkpoint.effectDigest },
    ...(pendingAccount ? { pendingAccount } : {}) };
}

function parseStoredAccount(value: unknown): StoredAgentAccount {
  if (!isRecord(value) || typeof value.id !== "string" || !AGENT_ACCOUNT_ID_PATTERN.test(value.id) || !isAgentProviderId(value.providerId) ||
      typeof value.label !== "string" || (value.kind !== "subscription" && value.kind !== "api-key") ||
      typeof value.isDefault !== "boolean" || typeof value.createdAt !== "string")
    throw new Error("Agent accounts file contains an invalid account.");
  return {
    id: value.id,
    providerId: value.providerId,
    label: value.label,
    kind: value.kind,
    isDefault: value.isDefault,
    createdAt: value.createdAt,
    ...(value.imported === true ? { imported: true } : {}),
    ...(typeof value.lastVerifiedAt === "string" ? { lastVerifiedAt: value.lastVerifiedAt } : {}),
    ...(typeof value.loggedIn === "boolean" ? { loggedIn: value.loggedIn } : {}),
    ...(typeof value.authMethod === "string" ? { authMethod: value.authMethod } : {}),
    ...(value.conversationContextPermission !== undefined ? { conversationContextPermission: parseContextPermission(value.conversationContextPermission) } : {})
  };
}

function contextGateFailure(gate: ConversationContextGate | undefined): unknown {
  return gate?.failed ? gate.failed.error : gate?.reason;
}

function exactContextKeys(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function contextReference(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function contextMeaning(
  value: unknown,
): value is ConversationContextPermissionMeaning {
  return (
    exactContextKeys(value, ["principalId", "sourceId", "dataAccess"]) &&
    contextReference(value.principalId) &&
    contextReference(value.sourceId) &&
    value.dataAccess === "codex-recent-conversations"
  );
}

function parseContextPermission(value: unknown): ConversationContextPermission {
  if (
    !exactContextKeys(value, ["purpose", "revision", "decision", "meaning"]) ||
    value.purpose !== "conversation-context" ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 1 ||
    (value.decision !== "allow" && value.decision !== "revoke") ||
    !contextMeaning(value.meaning)
  )
    throw new AgentAccountError(
      "Agent account contains invalid conversation context purpose permission.",
    );
  return {
    purpose: "conversation-context",
    revision: value.revision as number,
    decision: value.decision,
    meaning: { ...value.meaning },
  };
}

function validateConversationContextInput(
  value: unknown,
): asserts value is ConversationContextPermissionInput {
  if (
    !exactContextKeys(value, [
      "accountId",
      "purpose",
      "decision",
      "expectedView",
    ]) ||
    typeof value.accountId !== "string" ||
    !AGENT_ACCOUNT_ID_PATTERN.test(value.accountId) ||
    value.purpose !== "conversation-context" ||
    (value.decision !== "allow" && value.decision !== "revoke") ||
    typeof value.expectedView !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.expectedView)
  )
    throw new AgentAccountError(
      "Invalid conversation context permission input.",
    );
}

function isContextSnapshot(
  value:
    | ConversationContextAuthoritySnapshot
    | { summary: string[]; blockedReason: string },
): value is ConversationContextAuthoritySnapshot {
  return "assertCurrent" in value;
}

function validateContextAuthority(
  value: unknown,
  account: AgentAccount,
): asserts value is
  | ConversationContextAuthoritySnapshot
  | { summary: string[]; blockedReason: string } {
  if (
    !isRecord(value) ||
    !Array.isArray(value.summary) ||
    value.summary.length < 1 ||
    value.summary.length > 8 ||
    !value.summary.every(
      (line) =>
        typeof line === "string" &&
        line.length > 0 &&
        line.length <= 512 &&
        !/[\u0000-\u001f\u007f]/u.test(line),
    )
  )
    throw new AgentAccountError(
      "Invalid original conversation context authority summary.",
    );
  if (
    exactContextKeys(value, ["summary", "blockedReason"]) &&
    typeof value.blockedReason === "string" &&
    value.blockedReason.length > 0 &&
    value.blockedReason.length <= 1024
  )
    return;
  if (
    !exactContextKeys(value, [
      "accountId",
      "principalId",
      "credentialRevision",
      "sourceId",
      "sourceRevision",
      "nativePolicyRevision",
      "meaning",
      "summary",
      "signal",
      "assertCurrent",
    ]) ||
    value.accountId !== account.id ||
    ![
      value.principalId,
      value.credentialRevision,
      value.sourceId,
      value.sourceRevision,
      value.nativePolicyRevision,
    ].every(contextReference) ||
    !contextMeaning(value.meaning) ||
    value.meaning.principalId !== value.principalId ||
    value.meaning.sourceId !== value.sourceId ||
    !(value.signal instanceof AbortSignal) ||
    typeof value.assertCurrent !== "function"
  )
    throw new AgentAccountError(
      "Invalid original conversation context credential, source or native-policy authority.",
    );
}

function requireContextSnapshot(
  value:
    | ConversationContextAuthoritySnapshot
    | { summary: string[]; blockedReason: string },
  account: AgentAccount,
): asserts value is ConversationContextAuthoritySnapshot {
  if (!isContextSnapshot(value))
    throw new AgentAccountError(value.blockedReason, 409);
  validateContextAuthority(value, account);
  value.signal.throwIfAborted();
}

function assertContextSnapshotCurrent(
  snapshot: ConversationContextAuthoritySnapshot,
): void {
  snapshot.signal.throwIfAborted();
  const current: unknown = snapshot.assertCurrent();
  if (current !== undefined) {
    if (current instanceof Promise) void current.catch(() => undefined);
    throw new AgentAccountError(
      "Original conversation context currentness must complete synchronously without a decision flag.",
      409,
    );
  }
}

function contextFingerprint(
  account: StoredAgentAccount,
  authority:
    | ConversationContextAuthoritySnapshot
    | { summary: string[]; blockedReason: string },
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        accountId: account.id,
        providerId: account.providerId,
        label: account.label,
        permission: account.conversationContextPermission ?? null,
        summary: authority.summary,
        authority: isContextSnapshot(authority)
          ? [
              authority.principalId,
              authority.credentialRevision,
              authority.sourceId,
              authority.sourceRevision,
              authority.nativePolicyRevision,
              authority.meaning,
            ]
          : authority.blockedReason,
      }),
    )
    .digest("hex");
}

function validateContextQuery(value: unknown): asserts value is ServiceQuery {
  if (
    !exactContextKeys(value, ["method", "cwd", "limit"]) ||
    value.method !== "thread/list" ||
    value.limit !== 10 ||
    typeof value.cwd !== "string" ||
    value.cwd.length > 4096 ||
    value.cwd.includes("\0") ||
    !path.isAbsolute(value.cwd) ||
    path.resolve(value.cwd) !== value.cwd
  )
    throw new AgentAccountError(
      "Conversation context requires its exact bounded original query.",
    );
}

function publicAccount(account: StoredAgentAccount): AgentAccount {
  const { conversationContextPermission: _permission, ...record } = account;
  return record;
}

function freezePlannerScope<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezePlannerScope(child);
    Object.freeze(value);
  }
  return value;
}

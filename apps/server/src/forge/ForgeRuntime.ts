import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { PluginSessionLaunchCleanupError, PluginSessionNotStartedError, PluginSessionPreconditionError, type PreparedTabAgentLaunch } from "@cloudx/plugin-api";

import {
  AGENT_TERMINAL_PLUGIN_ID,
  RULES_SKILLS_PLUGIN_ID,
  isAgentTab,
  isForgeTurnCompletion,
  isRecord,
  parseHardwareOwner,
  validateForgeDiagnosticSnapshotInput,
  type ClaudeLaunchMode,
  type ForgeDiagnosticSnapshotInput,
  type ForgeDiagnosticSnapshotResult,
  type ForgeDiagnosticSnapshotStatus,
  type CodexReasoningEffort,
  type ForgeRepository,
  type ForgeBatchRecoveryHistory,
  type ForgeReviewRevision,
  type ForgeReviewScope,
  type ForgeCredentialRole,
  type ForgeWorkerHistory,
  type ForgeTurnCompletion,
  type ForgeIssueHandoff,
  type ForgePublicationHandoff,
  type ForgeRetainedWorkspace,
  type ForgeCheckoutEvidenceReceipt,
  type ForgeCheckoutEvidenceManifest,
  type ForgeGitHistoryReceipt,
  type WorkspaceTab,
  type DirectoryOwnershipPreview,
  type DirectoryOwnershipReconciliation,
  type AgentOwner,
} from "@cloudx/shared";

import { DirectoryOwnershipReconciler } from "../directoryOwnershipReconciliation.js";
import { isClaudeModel } from "../agents/claude/ClaudeLaunch.js";
import { claudeOverlayPath } from "../agents/claude/ClaudeHomeOverlay.js";
import { CodexStateSources, type ResolvedCodexStateSource } from "../plugins/CodexStateSources.js";
import { CodexHistoryMaintenance, type NativeHistoryRetirement } from "../plugins/CodexHistoryMaintenance.js";
import { CodexConversationRecovery } from "../plugins/CodexConversationRecovery.js";
import { assertDirectoryIdentity, directoryIdentityFromHandle, readDirectoryIdentity, sameDirectoryIdentity, isDurableDirectoryIdentity, type DirectoryIdentity } from "../directoryIdentity.js";
import { JsonStateFile, openOwnedDirectoryNoFollow, readTextFileNoFollow, requireRegularFile, requireSafeDirectory, stringifyJsonDocument, type OwnedDirectory } from "../jsonStateFile.js";
import type { PathPolicy } from "../pathPolicy.js";
import type { RulesSkillsCatalogService } from "../rulesSkills/RulesSkillsCatalogService.js";
import type { SessionStore } from "../sessionStore.js";
import type { WorkspaceCommandService } from "../workspace/WorkspaceCommandService.js";
import type { WorkspaceLayoutStore } from "../workspace/WorkspaceLayoutStore.js";
import { TerminalSupervisor } from "../terminal/TerminalSupervisor.js";
import { terminalSupervisorSource } from "../terminal/TerminalSupervisorRuntime.js";
import { forgeLog, type ForgeLogger } from "./ForgeLog.js";
import { validateRepository } from "./providers/ForgeCredentials.js";
import { ForgeReviewConversation, forgeConversationContext, isReviewConversationBinding, retireReviewSessionView, type ReviewConversationBinding } from "./ForgeReviewConversation.js";
import { ForgeExecutionOwnershipError, ForgeExecutionRecovery, ForgeDiagnosticPersistenceError, executionEnvironment, isUuid, type ForgeExecution } from "./ForgeExecution.js";
import { ForgeWorkerHistoryStore } from "./ForgeWorkerHistoryStore.js";
import { cleanupIgnoredForgePath } from "./ForgeGeneratedCleanup.js";
import { isGeneratedForgeLink, isGeneratedForgePath } from "./ForgeGeneratedArtifacts.js";
import { ForgeCheckoutEvidence, isCheckoutEvidenceReceipt, checkoutEvidenceRecovery } from "./ForgeCheckoutEvidence.js";
import { ForgeGitHistory, generatedGitHistoryCommit, isGitHistoryReceipt } from "./ForgeGitHistory.js";
import { writeEvidenceReceipt } from "./ForgeEvidenceFiles.js";
import { captureForgeRemovalContents, assertForgeRemovalContents, isForgeRemovalContents, type ForgeRemovalContents } from "./ForgeCheckoutRemoval.js";
import { ForgeDiagnosticSnapshots, isOwnedDiagnosticSnapshot, type OwnedDiagnosticSnapshot } from "./ForgeDiagnosticSnapshots.js";
import { ForgeDiagnosticSnapshotRecovery } from "./ForgeDiagnosticSnapshotRecovery.js";
import { diagnosticSnapshotStatus } from "./ForgeDiagnosticSnapshotInventory.js";
import { captureDisposableOutputs, isDisposableOutputs, removeDisposableOutputs, isDisposableRemovalReceipt, type DisposableRemovalReceipt, type DisposableOutput } from "./ForgeDisposableOutputs.js";

export interface ForgeWorkspace {
  id: string;
  repositoryPath: string;
  worktreePath: string;
  branch: string;
  expectedHeadSha?: string;
  issueClosed?: true;
  retainedPaths?: string[];
  retireEvidence?: { attemptId: string; commitSha: string; paths: string[] };
}

export interface ForgePublicationLease {
  purpose: "ci_repair" | "rebase";
  expectedRemoteHeadSha: string;
}

export interface ForgeContinuationPublication {
  repository: ForgeRepository;
  branch: string;
  attemptId: string;
  previousHeadSha: string;
}

interface OwnedCompletedRewrite {
  attemptId: string;
  previousHeadSha: string;
  headSha: string;
  confirmed: boolean;
  retired?: true;
  dispatch?: OwnedRewriteDispatch;
}

interface OwnedRewriteDispatch {
  owner: { bootId: string; pidNamespace: string; pid: number; started: string };
  execution: ForgeExecution;
  phase: "prepared" | "dispatched";
}

export interface ForgeRuntimeDependencies {
  hardware?: {
    owner(tabId: string): Promise<AgentOwner | undefined>;
    ended(owner: AgentOwner): Promise<void>;
  };
  cooperation?: {
    begin(tabId: string): Promise<boolean>;
    transfer(oldTabId: string, newTabId: string): Promise<void>;
    abort(tabId: string): Promise<void>;
  };
  logger?: ForgeLogger;
  sessions: Pick<
    SessionStore,
    | "getTab"
    | "getSession"
    | "getContextDirectory"
    | "listTabs"
    | "executePluginAction"
    | "discardPreparedTab"
    | "getActiveTabId"
    | "withAppServerContext"
  > & Partial<Pick<SessionStore, "withCodexConversationRetirement" | "referencedCodexConversations" | "reconcileFailedPreparation">>;
  workspaceCommands: Pick<WorkspaceCommandService, "createTab">;
  workspace: Pick<WorkspaceLayoutStore, "state">;
  rulesSkills: Pick<RulesSkillsCatalogService, "list">;
  pathPolicy: PathPolicy;
  dataDir: string;
  isRepositoryTrusted?: (repository: ForgeRepository) => boolean;
  gitAccess: (
    repository: ForgeRepository,
    role: ForgeCredentialRole,
    signal?: AbortSignal,
  ) => Promise<{ cloneUrl: string; authorization: string }>;
  git?: (
    cwd: string,
    args: string[],
    signal?: AbortSignal,
    environment?: NodeJS.ProcessEnv,
  ) => Promise<string>;
  reviewConversations?: Pick<ForgeReviewConversation, "prepare">;
  nativeHistory?: Pick<CodexHistoryMaintenance, "retire">;
}

interface OwnedPublishedSync {
  expectedLocalHeadSha: string;
  expectedRemoteHeadSha: string;
  confirmed?: true;
}

interface ForgeWorkspacePreparation {
  id: string;
  expectedRepository: ForgeRepository;
  baseBranch: string;
  headSha?: string;
  baseSha?: string;
  review: boolean;
}

type ForgeGitTransport = "https" | "owned_file";

export interface ForgeBatchSubsetCheckpoint {
  sourceId: string;
  sourceHeadSha: string;
  headSha: string;
}
interface OwnedBatchSubset extends ForgeBatchSubsetCheckpoint {
  baseSha: string;
  excludedCommits: string[];
  excludedPaths: string[];
}
interface OwnedBaseUpdate {
  expectedHeadSha: string;
  baseBranch: string;
  targetHeadSha?: string;
  headSha?: string;
}

interface OwnedIssueRebase {
  expectedHeadSha: string;
  originalHeadSha: string;
  targetHeadSha: string;
  baseBranch: string;
  headSha?: string;
  publication?: { headSha: string; expectedRemoteHeadSha: string; confirmed: boolean };
}

export class ForgeBranchConflictError extends Error {
  constructor(readonly targetHeadSha: string) {
    super("The target branch merge has conflicts. A coding worker must rebase and resolve the preserved issue work.");
    this.name = "ForgeBranchConflictError";
  }
}

interface OwnedReviewRefresh {
  headSha: string;
  baseSha: string;
  baseBranch: string;
}

interface OwnedPublicationHandoff extends ForgePublicationHandoff {
  fingerprint: string;
  evidenceFingerprint?: string;
  disposableOutputs?: DisposableOutput[];
}

export class ForgeHandoffError extends Error {
  constructor(reason: string, readonly publicationNotStarted = false) {
    super(reason);
    this.name = "ForgeHandoffError";
  }
}

export class ForgeCompletedRewriteError extends Error {
  constructor(readonly previousHeadSha: string, readonly headSha: string) {
    super("The completed continuation rewrites its previously published commit. Use Publish completed rewrite to publish the exact saved handoff with a source lease. The completed work and validation evidence were preserved.");
    this.name = "ForgeCompletedRewriteError";
  }
}

interface OwnedWorkspace extends ForgeWorkspace {
  diagnosticSnapshots?: OwnedDiagnosticSnapshot[];
  snapshotRetirement?: true;
  repository: DirectoryIdentity;
  explicitRetainedPaths?: string[];
  evidenceRetirement?: { attemptId: string; commitSha: string; paths: string[] };
  checkoutEvidence?: ForgeCheckoutEvidenceReceipt;
  additionalCheckoutEvidence?: ForgeCheckoutEvidenceReceipt[];
  checkoutEvidenceRemovalStarted?: true;
  gitHistory?: ForgeGitHistoryReceipt;
  worktree: DirectoryIdentity;
  origin: string;
  expectedRepository: ForgeRepository;
  role: ForgeCredentialRole;
  gitDirectory?: DirectoryIdentity;
  gitConfigHash?: string;
  gitPending: boolean;
  branchOwned: boolean;
  cleaned: boolean;
  cleanupHeadSha?: string;
  cleanupRemoval?: DirectoryIdentity;
  disposableRemoval?: DisposableRemovalReceipt;
  cleanupRemovalContents?: ForgeRemovalContents[];
  cleanupDiscardPending?: true;
  baseCommit: string;
  batchSubset?: OwnedBatchSubset;
  checkoutAllocation?: DirectoryIdentity;
  checkoutAllocationContents?: ForgeRemovalContents[];
  prepared: boolean;
  launchPending: boolean;
  launchPreparation?: { attemptId: string; tabId?: string };
  launchBootId?: string;
  baseUpdate?: OwnedBaseUpdate;
  issueRebase?: OwnedIssueRebase;
  publishedSync?: OwnedPublishedSync;
  reviewBaseSha?: string;
  reviewRefresh?: OwnedReviewRefresh;
  reviewConversation?: ReviewConversationBinding;
  // Durable coding conversation for both ordinary issues and named batches.
  batchConversation?: ReviewConversationBinding;
  batchConversationRequired?: true;
  // Preserved review or coding conversation when the worker runs on Claude.
  claudeConversation?: ClaudeConversationBinding;
  publicationAttemptId?: string;
  publicationHandoffs?: Record<string, OwnedPublicationHandoff>;
  retainedWorkspace?: ForgeRetainedWorkspace;
  branchPublication?: { headSha: string; confirmed: boolean; attemptId?: string; lease?: ForgePublicationLease; continuation?: ForgeContinuationPublication };
  completedRewrite?: OwnedCompletedRewrite;
}

interface OwnedTab {
  tabId: string;
  workerId: string;
  attemptId?: string;
  context?: DirectoryIdentity;
  launch?: DirectoryIdentity;
  closed: boolean;
  quiescent: boolean;
  execution?: ForgeExecution;
  preparationExecutions?: ForgeExecution[];
  observedBootId?: string;
  hardwareOwner?: AgentOwner;
}

/** Owns Git checkouts and Codex tabs; the service owns issue/review decisions. */
export class ForgeRuntime {
  private static readonly operations = new Map<string, Promise<void>>();
  private static readonly logContext = new AsyncLocalStorage<{ workerId: string; operation: string }>();
  private readonly ownedTabs = new Map<string, OwnedTab>();
  private readonly reviewConversations: Pick<ForgeReviewConversation, "prepare">;
  private readonly executions: ForgeExecutionRecovery;
  private readonly history: ForgeWorkerHistoryStore;

  constructor(private readonly dependencies: ForgeRuntimeDependencies) {
    this.reviewConversations = dependencies.reviewConversations ?? new ForgeReviewConversation(dependencies.dataDir, dependencies.sessions);
    this.executions = new ForgeExecutionRecovery(dependencies.dataDir);
    this.history = new ForgeWorkerHistoryStore(dependencies.dataDir);
  }

  async workerHistory(id: string): Promise<ForgeWorkerHistory | undefined> {
    await this.readOwned(id);
    return this.history.read(id);
  }

  /** Called only after the workflow proves terminal work and archive retention eligibility. */
  retireNativeHistory(id: string): Promise<NativeHistoryRetirement | undefined> {
    return this.serialize(id, "retireNativeHistory", undefined, async () => {
      if (!await this.manifest(id).read<OwnedWorkspace>()) return undefined;
      const owned = await this.readOwned(id);
      const binding = owned.reviewConversation ?? owned.batchConversation;
      if (!binding) return undefined; // Legacy/unbound and interactive conversations have no disposal authority.
      const assertDisposable = async () => {
        const current = await this.readOwned(id);
        if (!current.cleaned || current.launchPending || current.gitPending || current.cleanupRemoval || current.retainedWorkspace
          || current.diagnosticSnapshots?.some(snapshot => snapshot.state !== "removed" || snapshot.hold)
          || JSON.stringify(current.reviewConversation ?? current.batchConversation) !== JSON.stringify(binding))
          throw new Error("The Forge conversation still has working files, recovery needs or a changed owner.");
        await this.assertCleanupQuiescent(current);
        if (this.dependencies.sessions.referencedCodexConversations?.().has(binding.threadId!))
          throw new Error("A saved, starting or recovering tab still references the Forge conversation.");
        const tabDirectory = path.join(this.dependencies.dataDir, "forge-workers", "tabs");
        const ownedIds = new Set<string>();
        if (await requireSafeDirectory(this.dependencies.dataDir, tabDirectory, { create: false, label: "Forge tab ownership directory" })) {
          for (const name of await fs.readdir(tabDirectory)) {
            if (!name.endsWith(".json")) continue;
            const tab = await this.tabManifest(name.slice(0, -5)).read<OwnedTab>();
            if (!tab || tab.tabId !== name.slice(0, -5)) throw new Error("Forge tab ownership is unknown.");
            if (tab.workerId !== id) continue;
            if (!tab.closed || !tab.quiescent) throw new Error("The Forge conversation still has a live or recovering execution.");
            ownedIds.add(tab.tabId);
          }
        }
        if (this.dependencies.sessions.listTabs().some(tab => tab.nativeWork?.threadId === binding.threadId || tab.recovery?.conversationId === binding.threadId || ownedIds.has(tab.id)))
          throw new Error("A saved or live tab still references the Forge conversation.");
        // Preserve even a closed interactive profile that selected this owned thread.
        const launches = path.join(this.dependencies.dataDir, "codex-launches");
        if (await requireSafeDirectory(this.dependencies.dataDir, launches, { create: false, label: "Codex launch directory" })) {
          for (const name of await fs.readdir(launches)) {
            if (ownedIds.has(name)) continue;
            const view = path.join(launches, name);
            if (!await requireSafeDirectory(this.dependencies.dataDir, view, { create: false, label: "Codex conversation view" })) continue;
            const selected = new CodexConversationRecovery(view).read();
            if (selected?.sessionId === binding.threadId) throw new Error("An interactive or other worker profile retains this Forge conversation.");
          }
        }
      };
      const maintenance = this.dependencies.nativeHistory ?? new CodexHistoryMaintenance(this.dependencies.dataDir);
      const result = await maintenance.retire(id, binding, assertDisposable, task => {
        const sessions = this.dependencies.sessions;
        if (!sessions.withCodexConversationRetirement) throw new Error("Native conversation retirement admission is unavailable.");
        return sessions.withCodexConversationRetirement(binding.threadId!, task);
      });
      forgeLog(this.dependencies.logger, "info", "native_history.retirement", { workerId: id, ...result });
      return result;
    });
  }

  async hardwareOwnerState(owner: AgentOwner): Promise<"confirmed_ended" | "unknown"> {
    if (owner.ownerPluginId !== "forge" || !owner.workerId || !owner.attemptId) return "unknown";
    const owned = this.ownedTabs.get(owner.tabId) ?? await this.tabManifest(owner.tabId).read<OwnedTab>();
    if (!owned?.hardwareOwner || owned.tabId !== owner.tabId || owned.workerId !== owner.workerId || owned.attemptId !== owner.attemptId) return "unknown";
    const recorded = parseHardwareOwner(owned.hardwareOwner);
    if (recorded.kind !== "agent" || (["tabId", "providerId", "executionId", "ownerPluginId", "logicalRunId", "workerId", "attemptId"] as const).some(field => recorded[field] !== owner[field])) return "unknown";
    return owned.quiescent === true ? "confirmed_ended" : "unknown";
  }

  async pendingCheckoutRemoval(id: string): Promise<boolean> {
    return Boolean((await this.readOwned(id)).cleanupRemoval);
  }

  async pendingSnapshotRecovery(id: string): Promise<boolean> {
    return (await this.readOwned(id)).diagnosticSnapshots?.some(snapshot => snapshot.state !== "removed" && !snapshot.hold) ?? false;
  }

  async diagnosticSnapshots(id: string): Promise<ForgeDiagnosticSnapshotStatus[]> {
    return ((await this.readOwned(id)).diagnosticSnapshots ?? []).map(diagnosticSnapshotStatus);
  }

  async diagnosticSnapshotArchive(id: string, snapshotPath: string) {
    const owned = await this.readOwned(id);
    const snapshot = owned.diagnosticSnapshots?.find(snapshot => snapshot.path === snapshotPath);
    if (!snapshot) throw new Error("Unknown registered diagnostic snapshot.");
    return new ForgeDiagnosticSnapshotRecovery(this.dependencies.dataDir).fileStream(snapshot);
  }

  recoverDiagnosticSnapshot(id: string, snapshotPath: string): Promise<void> {
    const signal = AbortSignal.timeout(60_000);
    return this.serialize(id, "recover diagnostic snapshot", signal, async () => {
      const owned = await this.readOwned(id);
      if (!(owned.evidenceRetirement || owned.snapshotRetirement) || owned.cleanupRemoval || !owned.prepared)
        throw new Error("Snapshot recovery requires an authoritative completed worker with its original checkout.");
      await this.assertCleanupQuiescent(owned);
      await this.requireSettledWorkspaceOperations(owned);
      await this.assertCheckout(owned);
      const snapshot = owned.diagnosticSnapshots?.find(snapshot => snapshot.path === snapshotPath);
      if (!snapshot) throw new Error("Unknown registered diagnostic snapshot.");
      await new ForgeDiagnosticSnapshots(new ForgeDiagnosticSnapshotRecovery(this.dependencies.dataDir)).recover(owned.worktree, snapshot,
        () => writeEvidenceReceipt(this.manifest(id), owned), signal);
    });
  }

  isActive(tabId: string): boolean {
    const tab = this.dependencies.sessions
      .listTabs()
      .find((tab) => tab.id === tabId);
    return Boolean(
      tab && !["failed", "completed", "stopped"].includes(tab.status),
    );
  }

  async beginCooperationContinuation(tabId: string): Promise<boolean> {
    if (!this.dependencies.cooperation || !this.dependencies.sessions.listTabs().some(tab => tab.id === tabId)) return false;
    await this.requireWorkerTab(tabId);
    return this.dependencies.cooperation.begin(tabId);
  }

  async abortCooperationContinuation(tabId: string): Promise<void> {
    await this.dependencies.cooperation?.abort(tabId);
  }

  async prepareWorkspace(
    input: ForgeWorkspacePreparation,
    signal?: AbortSignal,
  ): Promise<{ repositoryPath: string; worktreePath: string; branch: string }> {
    return this.serialize(input.id, "prepareWorkspace", signal, () => this.prepareOwnedWorkspace(input, signal));
  }

  private async prepareOwnedWorkspace(
    input: ForgeWorkspacePreparation,
    signal?: AbortSignal,
    subsetSource?: { owned: OwnedWorkspace; scope: OwnedBatchSubset },
  ): Promise<{ repositoryPath: string; worktreePath: string; branch: string }> {
    signal?.throwIfAborted();
    if (input.review && !input.headSha)
      throw new Error("A review requires an exact head commit.");
    if (input.headSha && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(input.headSha))
      throw new Error("Invalid review head commit.");
    if (input.review && !input.baseSha)
      throw new Error("A review requires an exact base commit.");
    if (input.review && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(input.baseSha!))
      throw new Error("Invalid review base commit.");
    const existing = await this.manifest(input.id).read<OwnedWorkspace>();
    if (existing) {
      const owned = await this.readOwned(input.id);
      if (subsetSource) {
        if (JSON.stringify(owned.batchSubset) !== JSON.stringify(subsetSource.scope))
          throw new Error("The subset target already belongs to another recovery selection.");
        return this.resumeBatchSubset(owned, subsetSource.owned, signal);
      }
      if (owned.retainedWorkspace)
        throw new Error("This worker's checkout contains retained files. Recover them from the recorded path; create a new worker for another checkout.");
      if (!owned.cleaned) throw new Error("This worker already owns a workspace.");
    }
    const baseBranch = input.baseBranch.trim();
    if (
      !baseBranch ||
      baseBranch.startsWith("-") ||
      /[\r\n\0]/u.test(baseBranch)
    )
      throw new Error("A valid base branch is required.");
    const role = input.review ? "reviewer" : "worker";
    const access = subsetSource
      ? { cloneUrl: subsetSource.owned.origin, authorization: "" }
      : await this.access(input.expectedRepository, role, signal);
    const worktreePath = this.checkoutPath(input.id);
    await requireSafeDirectory(
      this.dependencies.dataDir,
      path.dirname(worktreePath),
      {
        create: true,
        label: "Forge checkout directory",
      },
    );
    await this.runGit(
      path.dirname(worktreePath),
      ["check-ref-format", "--branch", baseBranch],
      signal,
    );
    signal?.throwIfAborted();
    let allocation: OwnedDirectory | undefined;
    if (subsetSource) {
      if (await this.disposableDirectoryExists(worktreePath))
        throw Object.assign(new Error("The subset checkout path already exists without this worker's ownership."), { code: "EEXIST" });
      allocation = await openOwnedDirectoryNoFollow(path.dirname(worktreePath),
        path.join(path.dirname(worktreePath), `allocating-${safeId(input.id)}-${randomUUID()}`), "Batch subset allocation");
    } else {
      await fs.mkdir(worktreePath, { mode: 0o700 });
    }
    const checkout = allocation ? { ...allocation.identity, path: worktreePath } : await this.directory(worktreePath);
    const owned: OwnedWorkspace = {
      id: input.id,
      repositoryPath: worktreePath,
      worktreePath,
      branch: input.review ? "" : `cloudx/forge/${input.id}`,
      repository: checkout,
      worktree: checkout,
      origin: access.cloneUrl,
      expectedRepository: input.expectedRepository,
      role,
      branchOwned: false,
      cleaned: false,
      baseCommit: "",
      prepared: false,
      launchPending: false,
      gitPending: false,
      ...(subsetSource ? { batchSubset: subsetSource.scope } : {}),
      ...(allocation ? { checkoutAllocation: allocation.identity } : {}),
    };
    try {
      if (allocation) {
        const privatePath = path.dirname(allocation.childPath("entry"));
        await allocation.assertCurrent();
        const gitDirectory = await openOwnedDirectoryNoFollow(allocation.identity.path,
          path.join(allocation.identity.path, ".git"), "Batch subset Git allocation");
        try {
          for (const args of [
            ["init", "--template=", "--initial-branch=cloudx-preparing"],
            ["config", "user.name", "CloudX issue worker"],
            ["config", "user.email", "forge-worker@cloudx.local"],
            ["remote", "add", "origin", access.cloneUrl],
          ]) {
            await allocation.assertCurrent();
            await gitDirectory.assertCurrent();
            await this.runGit(privatePath, args, signal);
            await allocation.assertCurrent();
            await gitDirectory.assertCurrent();
          }
          owned.gitDirectory = { ...gitDirectory.identity, path: path.join(worktreePath, ".git") };
          owned.gitConfigHash = await this.configHash({ worktreePath: allocation.identity.path });
          owned.checkoutAllocationContents = await captureForgeRemovalContents(allocation.identity, signal);
          if (!isCheckoutAllocationContents(owned.checkoutAllocationContents))
            throw new Error("The batch subset allocation acquired files before ownership was recorded; its contents were preserved.");
          await allocation.assertCurrent();
          await gitDirectory.assertCurrent();
          await this.manifest(owned.id).write(owned);
        } finally { await gitDirectory.close(); }
        await this.finishCheckoutAllocation(owned);
      }
      return await this.initializeWorkspace(owned, input, access, signal, subsetSource?.owned);
    } catch (error) {
      if (subsetSource) throw error;
      try {
        await this.cleanupOwned(owned);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Worker preparation failed and workspace cleanup is incomplete.",
        );
      }
      throw error;
    } finally {
      await allocation?.close();
    }
  }

  private async finishCheckoutAllocation(owned: OwnedWorkspace): Promise<void> {
    const allocation = owned.checkoutAllocation!;
    const staged = await optionalIdentity(allocation.path);
    if (staged) {
      assertDirectoryIdentity(allocation, staged, "Batch subset allocation");
      const directory = await openOwnedDirectoryNoFollow(path.dirname(allocation.path), allocation.path, "Batch subset allocation", allocation);
      try {
        await this.assertCheckoutAllocation(owned, directory.identity);
        await directory.assertCurrent();
        await renameNewCheckout(allocation, owned.worktreePath);
      } finally { await directory.close(); }
    }
    await this.assertIdentity(owned.worktree);
    await this.assertCheckoutAllocation(owned, owned.worktree);
    owned.checkoutAllocation = undefined;
    owned.checkoutAllocationContents = undefined;
    await this.manifest(owned.id).write(owned);
  }

  private async assertCheckoutAllocation(owned: OwnedWorkspace, directory: DirectoryIdentity): Promise<void> {
    await this.assertIdentity({ ...owned.gitDirectory!, path: path.join(directory.path, ".git") });
    if (owned.gitConfigHash !== await this.configHash({ worktreePath: directory.path }))
      throw new Error("The batch subset allocation Git configuration changed; its contents were preserved.");
    if (JSON.stringify(owned.checkoutAllocationContents) !== JSON.stringify(await captureForgeRemovalContents(directory)))
      throw new Error("The batch subset allocation acquired files or changed Git state; its contents were preserved.");
  }

  private async initializeWorkspace(
    owned: OwnedWorkspace,
    input: ForgeWorkspacePreparation,
    access: { cloneUrl: string; authorization: string },
    signal?: AbortSignal,
    subsetSource?: OwnedWorkspace,
  ): Promise<{ repositoryPath: string; worktreePath: string; branch: string }> {
    const role = owned.role;
    const baseBranch = input.baseBranch.trim();
    await this.manifest(input.id).write(owned);
    if (subsetSource) {
      await this.assertCheckout(owned);
    } else {
      await this.runOwnedGit(
        owned,
        ["init", "--template=", "--initial-branch=cloudx-preparing"],
        signal,
      );
      owned.gitDirectory = await this.directory(
        path.join(owned.worktreePath, ".git"),
      );
      await this.manifest(input.id).write(owned);
      await this.runOwnedGit(
        owned,
        [
          "config",
          "user.name",
          `CloudX ${input.review ? "reviewer" : "issue worker"}`,
        ],
        signal,
      );
      await this.runOwnedGit(
        owned,
        ["config", "user.email", `forge-${role}@cloudx.local`],
        signal,
      );
      await this.runOwnedGit(owned, ["remote", "add", "origin", access.cloneUrl], signal);
    }
    await this.runOwnedGit(
      owned,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        subsetSource?.worktreePath ?? access.cloneUrl,
        input.headSha ?? `refs/heads/${baseBranch}`,
      ],
      signal,
      access.authorization,
      subsetSource ? "owned_file" : "https",
    );
    const commit = (
      await this.runGit(
        owned.worktreePath,
        ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
        signal,
      )
    ).trim();
    if (
      input.headSha &&
      commit.toLowerCase() !== input.headSha.toLowerCase()
    )
      throw new Error(
        "Fetched review commit does not match the requested head.",
      );
    if (input.review)
      await this.prepareReviewComparison(owned, commit, input.baseSha!, access, signal);
    owned.baseCommit = owned.batchSubset?.baseSha ?? commit;
    if (input.review) owned.reviewBaseSha = input.baseSha!.toLowerCase();
    await this.manifest(input.id).write(owned);
    const branch = subsetSource ? (await this.runGit(owned.worktreePath, ["symbolic-ref", "--short", "--quiet", "HEAD"], signal).catch(error => {
      if ((error as { code?: unknown }).code === 1) return "HEAD";
      throw error;
    })).trim() : undefined;
    if (!input.review && branch !== owned.branch)
      await this.runOwnedGit(owned, ["checkout", "--detach", ...(subsetSource ? ["--no-overwrite-ignore"] : []), commit], signal);
    if (owned.branch) {
      if (branch !== owned.branch) await this.runOwnedGit(owned, ["switch", "-c", owned.branch], signal);
      owned.branchOwned = true;
    }
    owned.gitConfigHash = await this.configHash(owned);
    owned.prepared = true;
    await this.manifest(input.id).write(owned);
    return {
      repositoryPath: owned.repositoryPath,
      worktreePath: owned.worktreePath,
      branch: owned.branch,
    };
  }

  inspectBatchRecovery(workspace: ForgeWorkspace, expectedHeadSha: string): Promise<ForgeBatchRecoveryHistory> {
    return this.serialize(workspace.id, "inspectBatchRecovery", undefined, async () => {
      const owned = await this.matchOwned(workspace);
      return this.batchRecoveryHistory(owned, expectedHeadSha);
    });
  }

  private async batchRecoveryHistory(owned: OwnedWorkspace, expectedHeadSha: string): Promise<ForgeBatchRecoveryHistory> {
    if (!isCommitSha(expectedHeadSha) || !owned.prepared || owned.cleaned || !owned.branchOwned || owned.role !== "worker")
      throw new Error("Batch recovery requires an exact commit in an owned prepared issue checkout.");
    if (owned.baseUpdate || owned.publishedSync && !owned.publishedSync.confirmed)
      throw new Error("Settle the saved branch update or synchronization before batch recovery.");
    await this.assertCleanupQuiescent(owned);
    await this.requireSettledWorkspaceOperations(owned);
    await this.assertCheckout(owned);
    await this.requireNoGitOperation(owned);
    await this.verifyHead(owned, expectedHeadSha);
    const history = (await this.runGit(owned.worktreePath, ["rev-list", "--reverse", "--parents", "--max-count=1001",
      `${owned.baseCommit}..${expectedHeadSha}`, "--"], undefined, { GIT_NO_REPLACE_OBJECTS: "1" })).trim();
    const rows = history ? history.split("\n").map(row => row.split(" ")) : [];
    if (!rows.length || rows.length > 1000)
      throw new Error("Batch recovery requires between 1 and 1000 commits after the recorded base.");
    let parent = owned.baseCommit;
    const commits: ForgeBatchRecoveryHistory["commits"] = [];
    for (const [sha, ...parents] of rows) {
      if (!isCommitSha(sha) || parents.length !== 1 || parents[0] !== parent)
        throw new Error("Batch recovery requires a linear commit history from the recorded base. Separate merge or unrelated history in a continuation.");
      const paths = (await this.runGit(owned.worktreePath, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z",
        "--no-renames", parents[0]!, sha, "--"], undefined, { GIT_NO_REPLACE_OBJECTS: "1" })).split("\0").filter(Boolean).sort();
      if (!isRetainedEvidencePaths(paths)) throw new Error("Batch recovery history contains unsupported repository paths.");
      commits.push({ sha, parents, paths });
      parent = sha;
    }
    if (parent !== expectedHeadSha) throw new Error("Batch recovery history does not end at the selected source commit.");
    await this.assertCleanupQuiescent(owned);
    await this.assertCheckout(owned);
    await this.requireNoGitOperation(owned);
    await this.verifyHead(owned, expectedHeadSha);
    return { headSha: expectedHeadSha, baseSha: owned.baseCommit, commits };
  }

  prepareBatchSubset(workspace: ForgeWorkspace, input: { id: string; headSha: string; sourceHeadSha: string }): Promise<{ repositoryPath: string; worktreePath: string; branch: string }> {
    if (input.id === workspace.id) return Promise.reject(new Error("Batch recovery needs a separate subset worker."));
    safeId(input.id);
    const [first, second] = [workspace.id, input.id].sort();
    return this.serialize(first!, "prepareBatchSubset", undefined, () => this.serialize(second!, "prepareBatchSubset", undefined, async () => {
      const owned = await this.matchOwned(workspace);
      const history = await this.batchRecoveryHistory(owned, input.sourceHeadSha);
      const index = history.commits.findIndex(commit => commit.sha === input.headSha);
      if (index < 0)
        throw new Error("The completed subset must be a committed prefix of the retained batch.");
      const selectedPaths = new Set(history.commits.slice(0, index + 1).flatMap(commit => commit.paths));
      const excluded = history.commits.slice(index + 1);
      const excludedPaths = [...new Set(excluded.flatMap(commit => commit.paths))].sort();
      if (!isRetainedEvidencePaths(excludedPaths)) throw new Error("The deferred batch has too many paths for a bounded recovery selection.");
      const shared = excludedPaths.find(file => [...selectedPaths].some(selected => pathsOverlap(file, selected)));
      if (shared) throw new Error(`The selected and deferred commits share ${JSON.stringify(shared)}. Separate this dependency in a continuation.`);
      const scope: OwnedBatchSubset = { sourceId: owned.id, sourceHeadSha: history.headSha, headSha: input.headSha,
        baseSha: history.baseSha, excludedCommits: excluded.map(commit => commit.sha), excludedPaths };
      const result = await this.prepareOwnedWorkspace({ id: input.id, expectedRepository: owned.expectedRepository,
        baseBranch: "cloudx-batch-subset", headSha: input.headSha, review: false }, undefined, { owned, scope });
      await this.batchRecoveryHistory(owned, input.sourceHeadSha);
      return result;
    }));
  }

  private async resumeBatchSubset(owned: OwnedWorkspace, source: OwnedWorkspace, signal?: AbortSignal): Promise<{ repositoryPath: string; worktreePath: string; branch: string }> {
    const scope = owned.batchSubset!;
    if (owned.cleaned || owned.role !== "worker" || owned.baseCommit && owned.baseCommit !== scope.baseSha ||
        owned.origin !== source.origin || JSON.stringify(owned.expectedRepository) !== JSON.stringify(source.expectedRepository))
      throw new Error("The subset target ownership changed; its files were preserved.");
    await this.assertCleanupQuiescent(owned);
    await this.requireSettledWorkspaceOperations(owned);
    if (owned.checkoutAllocation) await this.finishCheckoutAllocation(owned);
    await this.assertIdentity(owned.worktree);
    if (owned.gitDirectory) {
      await this.assertCheckout(owned);
      await this.requireNoGitOperation(owned);
      if ((await this.workingFiles(owned, signal)).length)
        throw new Error("The incomplete subset checkout acquired working files; its files were preserved.");
      const heads = (await this.runGit(owned.worktreePath, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"], signal)).trim();
      if (heads && heads !== `refs/heads/${owned.branch} ${scope.headSha}`)
        throw new Error("The subset checkout changed its prepared branch; its files were preserved.");
      const head = (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], signal).catch(error => {
        if ((error as { code?: unknown }).code === 1) return "";
        throw error;
      })).trim();
      if (head && head !== scope.headSha)
        throw new Error("The subset checkout changed its prepared commit; its files were preserved.");
    } else if ((await fs.readdir(owned.worktreePath)).length) {
      throw new Error("The incomplete subset directory has unrecorded files or Git ownership; its files were preserved.");
    }
    if (!owned.prepared)
      return this.initializeWorkspace(owned, { id: owned.id, expectedRepository: owned.expectedRepository,
        baseBranch: "cloudx-batch-subset", headSha: scope.headSha, review: false }, { cloneUrl: source.origin, authorization: "" }, signal, source);
    await this.verifyHead(owned, scope.headSha, signal);
    return { repositoryPath: owned.repositoryPath, worktreePath: owned.worktreePath, branch: owned.branch };
  }

  retainBatchSubsetRevision(sourceWorkspace: ForgeWorkspace, subsetWorkspace: ForgeWorkspace, headSha: string): Promise<void> {
    if (sourceWorkspace.id === subsetWorkspace.id || !isCommitSha(headSha))
      return Promise.reject(new Error("Retaining a validated subset requires distinct owned workers and its exact commit."));
    const [first, second] = [sourceWorkspace.id, subsetWorkspace.id].sort();
    return this.serialize(first!, "retainBatchSubsetRevision", undefined, () => this.serialize(second!, "retainBatchSubsetRevision", undefined, async () => {
      const source = await this.matchOwned(sourceWorkspace);
      const subset = await this.matchOwned(subsetWorkspace);
      if ([source, subset].some(owned => !owned.prepared || owned.cleaned || !owned.branchOwned || owned.role !== "worker") ||
          subset.batchSubset?.sourceId !== source.id || source.origin !== subset.origin ||
          source.expectedRepository.provider !== subset.expectedRepository.provider ||
          source.expectedRepository.apiUrl !== subset.expectedRepository.apiUrl ||
          source.expectedRepository.projectPath !== subset.expectedRepository.projectPath)
        throw new Error("The validated subset does not match its retained batch checkout ownership.");
      for (const owned of [source, subset]) {
        await this.assertCleanupQuiescent(owned);
        await this.requireSettledWorkspaceOperations(owned);
        await this.assertCheckout(owned);
        await this.requireNoGitOperation(owned);
      }
      if (this.publicationHandoff(subset)?.headSha !== headSha)
        throw new ForgeHandoffError("Retaining a subset revision requires its exact saved publication handoff.");
      await this.verifyPublicationHead(subset, headSha);
      const sourceHeadSha = await this.requireBranchHead(source);
      const files = await this.workingFiles(source);
      const fingerprint = await this.workingFingerprint(source, files);
      const revision = `refs/cloudx/batch-subset-revisions/${safeId(subset.id)}/${headSha}`;
      const current = `refs/cloudx/batch-subsets/${safeId(subset.id)}`;
      await this.runOwnedGit(source, ["fetch", "--atomic", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance",
        subset.worktreePath, `${headSha}:${revision}`, `+${headSha}:${current}`], undefined, undefined, "owned_file");
      for (const ref of ["FETCH_HEAD", revision, current])
        if ((await this.runGit(source.worktreePath, ["rev-parse", "--verify", `${ref}^{commit}`])).trim() !== headSha)
          throw new ForgeHandoffError("The retained subset revision does not match its exact validated commit. All checkout files were preserved.");
      for (const owned of [source, subset]) {
        await this.assertCleanupQuiescent(owned);
        await this.assertCheckout(owned);
        await this.requireNoGitOperation(owned);
      }
      await this.verifyHead(source, sourceHeadSha);
      await this.verifyPublicationHead(subset, headSha);
      if (!samePaths(files, await this.workingFiles(source)) || fingerprint !== await this.workingFingerprint(source, files))
        throw new ForgeHandoffError("The retained batch acquired working changes during subset revision capture. All files were preserved.");
    }));
  }

  verifyBatchRecoveryBase(workspace: ForgeWorkspace, selectedHeadSha: string, baseBranch: string): Promise<void> {
    return this.serialize(workspace.id, "verifyBatchRecoveryBase", undefined, async () => {
      if (!isCommitSha(selectedHeadSha) || !baseBranch || baseBranch !== baseBranch.trim() || baseBranch.startsWith("-") || /[\r\n\0]/u.test(baseBranch))
        throw new Error("Deferred batch publication requires its exact selected commit and target branch.");
      const owned = await this.matchOwned(workspace);
      if (!owned.prepared || owned.cleaned || !owned.branchOwned || owned.role !== "worker")
        throw new Error("Deferred batch publication requires an owned prepared issue checkout.");
      await this.assertCleanupQuiescent(owned);
      await this.requireSettledWorkspaceOperations(owned);
      await this.assertCheckout(owned);
      await this.requireNoGitOperation(owned);
      const headSha = await this.requireBranchHead(owned);
      await this.runGit(owned.worktreePath, ["check-ref-format", "--branch", baseBranch]);
      const access = await this.workerAccess(owned);
      await this.runOwnedGit(owned, ["fetch", "--no-tags", "--no-recurse-submodules", access.cloneUrl, `refs/heads/${baseBranch}`], undefined, access.authorization);
      const target = (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim();
      const requireSelectedContents = async (commit: string, reason: string) => {
        const paths = (await this.runGit(owned.worktreePath, ["diff", "--name-only", "--no-renames", "-z", owned.baseCommit, selectedHeadSha, "--"])).split("\0").filter(Boolean);
        if (!paths.length) throw new ForgeHandoffError(reason);
        try {
          await this.runGit(owned.worktreePath, ["diff", "--quiet", "--no-ext-diff", "--no-textconv", "--no-renames", selectedHeadSha, commit, "--", ...paths.map(file => `:(literal)${file}`)]);
        } catch (error) {
          if ((error as { code?: unknown }).code !== 1) throw error;
          throw new ForgeHandoffError(reason);
        }
      };
      if (!await this.isAncestor(owned, selectedHeadSha, target))
        await requireSelectedContents(target, `Merge the selected subset into ${baseBranch} before publishing deferred work. The target does not contain the exact selected file contents, modes and deletions.`);
      const updateRequired = `Continue deferred worker to merge or rebase onto ${target}, validate, and submit fresh handoff before publication. The PR comparison base must already contain the selected subset.`;
      const bases = (await this.runGit(owned.worktreePath, ["merge-base", "--all", headSha, target]).catch(error => {
        if ((error as { code?: unknown }).code === 1) return "";
        throw error;
      })).trim().split("\n").filter(Boolean);
      if (bases.length !== 1) throw new ForgeHandoffError(updateRequired);
      if (!await this.isAncestor(owned, selectedHeadSha, bases[0]!))
        await requireSelectedContents(bases[0]!, updateRequired);
      await this.verifyHead(owned, headSha);
    });
  }

  refreshReviewWorkspace(
    workspace: ForgeWorkspace,
    comparison: { headSha: string; baseSha: string; baseBranch: string },
    signal?: AbortSignal,
  ): Promise<void> {
    return this.serialize(workspace.id, "refreshReviewWorkspace", signal, async () => {
      signal?.throwIfAborted();
      if (!isCommitSha(comparison.headSha) || !isCommitSha(comparison.baseSha))
        throw new Error("Refreshing a review requires exact head and base commits.");
      const baseBranch = comparison.baseBranch.trim();
      if (!baseBranch || baseBranch.startsWith("-") || /[\r\n\0]/u.test(baseBranch))
        throw new Error("A valid review target branch is required.");
      const owned = await this.matchOwned(workspace);
      if (owned.role !== "reviewer" || owned.cleaned || !owned.prepared)
        throw new Error("Only an owned reviewer checkout can be refreshed.");
      await this.assertQuiescent(owned);
      await this.assertCheckout(owned);
      await this.requireNoGitOperation(owned);
      const head = await this.requireCleanReviewHead(owned, signal);
      const base = await this.reviewBase(owned, signal);
      const requested = { headSha: comparison.headSha.toLowerCase(), baseSha: comparison.baseSha.toLowerCase(), baseBranch };
      const pending = owned.reviewRefresh;
      const sameRefresh = pending?.headSha === requested.headSha && pending.baseSha === requested.baseSha && pending.baseBranch === requested.baseBranch;
      const unchanged = head === owned.baseCommit && base === owned.reviewBaseSha;
      if (!unchanged && (!sameRefresh || ![owned.baseCommit, requested.headSha].includes(head) || ![owned.reviewBaseSha, requested.baseSha].includes(base)))
        throw new Error("The reviewer checkout changed outside its recorded refresh. Local changes were preserved.");
      if (head === requested.headSha && base === requested.baseSha) {
        await this.requireReviewMergeBase(owned, requested.headSha, requested.baseSha, signal);
        owned.baseCommit = requested.headSha;
        owned.reviewBaseSha = requested.baseSha;
        owned.reviewRefresh = undefined;
        await this.manifest(owned.id).write(owned);
        return;
      }
      await this.runGit(owned.worktreePath, ["check-ref-format", "--branch", baseBranch], signal);
      const access = await this.access(owned.expectedRepository, "reviewer", signal);
      if (access.cloneUrl !== owned.origin) throw new Error("Repository origin changed while the reviewer was running.");
      owned.reviewRefresh = requested;
      await this.manifest(owned.id).write(owned);
      for (const commit of [requested.headSha, requested.baseSha]) {
        await this.runOwnedGit(owned, ["fetch", "--no-tags", "--no-recurse-submodules", access.cloneUrl, commit], signal, access.authorization);
        const fetched = (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], signal)).trim();
        if (fetched.toLowerCase() !== commit) throw new Error("Fetched review commit does not match the recorded comparison.");
      }
      await this.requireReviewMergeBase(owned, requested.headSha, requested.baseSha, signal);
      if (await this.requireCleanReviewHead(owned, signal) !== head || await this.reviewBase(owned, signal) !== base)
        throw new Error("The reviewer checkout changed during its refresh. Local changes were preserved.");
      await this.runOwnedGit(owned, ["update-ref", "--no-deref", "refs/cloudx/review-base", requested.baseSha, base], signal);
      await this.runOwnedGit(owned, ["checkout", "--detach", "--no-overwrite-ignore", requested.headSha], signal);
      if (await this.requireCleanReviewHead(owned) !== requested.headSha || await this.reviewBase(owned) !== requested.baseSha)
        throw new Error("The reviewer checkout does not match its recorded refresh. Local resources were preserved.");
      owned.baseCommit = requested.headSha;
      owned.reviewBaseSha = requested.baseSha;
      owned.reviewRefresh = undefined;
      await this.manifest(owned.id).write(owned);
      signal?.throwIfAborted();
    });
  }

  prepareReviewScope(
    workspace: ForgeWorkspace,
    baseline?: ForgeReviewRevision,
    signal?: AbortSignal,
  ): Promise<ForgeReviewScope> {
    return this.serialize(workspace.id, "prepareReviewScope", signal, async () => {
      const { owned, current } = await this.requireCurrentReviewRevision(workspace, signal);
      if (!baseline) return { kind: "initial", current };
      try {
        await this.requireRetainedReviewRevision(owned, baseline, signal);
      } catch (error) {
        signal?.throwIfAborted();
        throw new Error("Incremental comparison cannot be established: the completed review's retained Git evidence is missing or changed.", { cause: error });
      }
      let kind: ForgeReviewScope["kind"] = "rewritten";
      if (baseline.mergeBaseSha === current.mergeBaseSha) {
        const previousTree = (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", `${baseline.headSha}^{tree}`], signal)).trim();
        const currentTree = (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", `${current.headSha}^{tree}`], signal)).trim();
        if (previousTree === currentTree) kind = "unchanged";
        else if (await this.isAncestor(owned, baseline.headSha, current.headSha, signal)) kind = "incremental";
      }
      return { kind, current, previous: baseline };
    });
  }

  retainReviewBaseline(
    workspace: ForgeWorkspace,
    revision: ForgeReviewRevision,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.serialize(workspace.id, "retainReviewBaseline", signal, async () => {
      const { owned, current } = await this.requireCurrentReviewRevision(workspace, signal);
      if (revision.headSha !== current.headSha || revision.baseSha !== current.baseSha || revision.mergeBaseSha !== current.mergeBaseSha)
        throw new Error("The completed review no longer matches its pinned checkout comparison.");
      const refs = this.reviewRevisionRefs(revision);
      const retained = await this.readReviewRefs(owned, revision, signal);
      for (const [ref, commit] of refs) {
        const existing = retained.get(ref);
        if (existing && (existing.commit !== commit || existing.symbolic))
          throw new Error("A retained review reference changed; the completed review baseline was preserved.");
      }
      for (const [ref, commit] of refs) {
        if (!retained.has(ref))
          await this.runOwnedGit(owned, ["update-ref", "--no-deref", ref, commit, "0".repeat(commit.length)], signal);
      }
      await this.requireRetainedReviewRevision(owned, revision, signal);
      await this.requireCurrentReviewRevision(workspace, signal);
    });
  }

  private async requireCurrentReviewRevision(workspace: ForgeWorkspace, signal?: AbortSignal): Promise<{ owned: OwnedWorkspace; current: ForgeReviewRevision }> {
    const owned = await this.matchOwned(workspace);
    if (owned.role !== "reviewer" || owned.cleaned || !owned.prepared || owned.reviewRefresh)
      throw new Error("Review comparison requires an owned, fully prepared reviewer checkout.");
    await this.assertQuiescent(owned);
    await this.requireNoGitOperation(owned);
    const headSha = await this.requireCleanReviewHead(owned, signal);
    const baseSha = await this.reviewBase(owned, signal);
    if (headSha !== owned.baseCommit || baseSha !== owned.reviewBaseSha || (workspace.expectedHeadSha && headSha !== workspace.expectedHeadSha))
      throw new Error("The reviewer checkout changed outside its recorded comparison. Local changes were preserved.");
    const mergeBaseSha = await this.requireReviewMergeBase(owned, headSha, baseSha, signal);
    return { owned, current: { headSha, baseSha, mergeBaseSha } };
  }

  private reviewRevisionRefs(revision: ForgeReviewRevision): [string, string][] {
    if (![revision.headSha, revision.baseSha, revision.mergeBaseSha].every(isCommitSha))
      throw new Error("A retained review requires exact head, base, and merge-base commits.");
    const prefix = `refs/cloudx/reviews/${revision.headSha}/${revision.baseSha}`;
    return [[`${prefix}/head`, revision.headSha], [`${prefix}/base`, revision.baseSha], [`${prefix}/merge-base`, revision.mergeBaseSha]];
  }

  private async readReviewRefs(owned: OwnedWorkspace, revision: ForgeReviewRevision, signal?: AbortSignal): Promise<Map<string, { commit: string; symbolic: boolean }>> {
    const prefix = path.posix.dirname(this.reviewRevisionRefs(revision)[0]![0]);
    const output = await this.runGit(owned.worktreePath, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)", `${prefix}/`], signal);
    return new Map(output.trim().split("\n").filter(Boolean).map(line => {
      const [ref, commit, symbolic] = line.split(" ");
      return [ref!, { commit: commit!, symbolic: Boolean(symbolic) }];
    }));
  }

  private async requireRetainedReviewRevision(owned: OwnedWorkspace, revision: ForgeReviewRevision, signal?: AbortSignal): Promise<void> {
    const refs = this.reviewRevisionRefs(revision);
    const retained = await this.readReviewRefs(owned, revision, signal);
    for (const [ref, commit] of refs) {
      const existing = retained.get(ref);
      if (!existing || existing.commit !== commit || existing.symbolic || (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", `${ref}^{commit}`], signal)).trim() !== commit)
        throw new Error("The completed review's retained Git reference or commit is missing or changed.");
    }
    if (await this.requireReviewMergeBase(owned, revision.headSha, revision.baseSha, signal) !== revision.mergeBaseSha)
      throw new Error("The completed review's retained merge base changed.");
  }

  private async requireCleanReviewHead(owned: OwnedWorkspace, signal?: AbortSignal): Promise<string> {
    await this.assertCheckout(owned);
    const branch = (await this.runGit(owned.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"], signal)).trim();
    if (branch !== "HEAD") throw new Error("The reviewer checkout is no longer detached. Local changes were preserved.");
    if ((await this.runGit(owned.worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"], signal)).trim())
      throw new Error("The reviewer checkout must be clean before its next review. Local changes were preserved.");
    return (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).trim();
  }

  private async reviewBase(owned: OwnedWorkspace, signal?: AbortSignal): Promise<string> {
    return (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", "refs/cloudx/review-base^{commit}"], signal)).trim();
  }

  private async prepareReviewComparison(
    owned: OwnedWorkspace,
    headSha: string,
    baseSha: string,
    access: { cloneUrl: string; authorization: string },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.runOwnedGit(owned, ["checkout", "--detach", headSha], signal);
    await this.runOwnedGit(owned, [
      "fetch", "--no-tags", "--no-recurse-submodules", access.cloneUrl,
      `${baseSha}:refs/cloudx/review-base`,
    ], signal, access.authorization);
    const fetchedBase = (await this.runGit(
      owned.worktreePath,
      ["rev-parse", "--verify", "refs/cloudx/review-base^{commit}"],
      signal,
    )).trim();
    if (fetchedBase.toLowerCase() !== baseSha.toLowerCase())
      throw new Error("Fetched review base does not match the requested base commit.");
    await this.requireReviewMergeBase(owned, headSha, baseSha, signal);
  }

  private async requireReviewMergeBase(owned: OwnedWorkspace, headSha: string, baseSha: string, signal?: AbortSignal): Promise<string> {
    let mergeBases: string[];
    try {
      mergeBases = (await this.runGit(
        owned.worktreePath,
        ["merge-base", "--all", baseSha, headSha],
        signal,
      )).trim().split(/\s+/u);
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error("The review commits have no available merge base for comparison.", { cause: error });
    }
    if (mergeBases.length !== 1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(mergeBases[0]!))
      throw new Error("The review commits do not have a unique merge base for comparison.");
    return mergeBases[0]!;
  }

  async launch(
    input: {
      id: string;
      attemptId: string;
      worktreePath: string;
      templateId: string;
      model: string;
      reasoningEffort: CodexReasoningEffort;
      accountId?: string;
      claudeLaunchMode?: ClaudeLaunchMode;
      preserveConversation?: true;
      expectedThreadId?: string;
      cooperationContinuationOf?: string;
      recordFailure?: (error: unknown) => Promise<void>;
      prompt: string;
      windowId: string;
      paneId: string;
    },
    signal?: AbortSignal,
  ): Promise<string> {
    return this.serialize(input.id, "launch", signal, async () => {
    signal?.throwIfAborted();
    const owned = await this.readOwned(input.id);
    if (input.preserveConversation && owned.role !== "worker")
      throw new Error("Only a coding worker can preserve a coding conversation.");
    if ((owned.batchConversation || owned.claudeConversation?.key === "batchConversation") && !input.preserveConversation)
      throw new Error("Resume this issue with its preserved conversation.");
    const conversationKey = owned.role === "reviewer" ? "reviewConversation" : input.preserveConversation ? "batchConversation" : undefined;
    if (input.expectedThreadId && (!conversationKey || owned[conversationKey]?.threadId !== input.expectedThreadId))
      throw new Error("Provider incident recovery requires its exact saved Codex conversation.");
    const providerId = isClaudeModel(input.model) ? "claude" : "codex";
    if (conversationKey && providerId === "claude" && owned[conversationKey])
      throw new Error("This worker's preserved conversation runs on Codex. Choose a Codex model in Forge settings to resume it.");
    if (conversationKey && providerId === "codex" && owned.claudeConversation)
      throw new Error("This worker's preserved conversation runs on Claude. Choose a Claude model in Forge settings to resume it.");
    const newClaudeConversation = providerId === "claude" && conversationKey !== undefined && !owned.claudeConversation;
    if (
      owned.cleaned ||
      !owned.prepared ||
      owned.gitPending ||
      owned.launchPending ||
      input.worktreePath !== owned.worktreePath
    )
      throw new Error(
        "Worker workspace ownership does not match or a previous launch is unresolved.",
      );
    await this.assertIdentity(owned.worktree);
    await this.assertQuiescent(owned);
    if (owned.role === "reviewer") {
      if (owned.reviewRefresh || await this.requireCleanReviewHead(owned, signal) !== owned.baseCommit || await this.reviewBase(owned, signal) !== owned.reviewBaseSha)
        throw new Error("Refresh the reviewer checkout to its exact comparison before launching it.");
    }
    if (owned.role === "worker" && owned.issueRebase) {
      await this.assertCheckout(owned);
      await this.verifyRebaseRecovery(owned, owned.issueRebase, signal);
    }
    this.dependencies.pathPolicy.resolve(owned.worktreePath);
    const catalog = await this.dependencies.rulesSkills.list();
    if (!catalog.templates.some((template) => template.id === input.templateId))
      throw new PluginSessionPreconditionError("personality_template_missing");
    const authorizeProjectTrust = this.dependencies.isRepositoryTrusted?.(owned.expectedRepository)
      ? () => this.authorizeProjectTrust(owned)
      : undefined;
    if (!authorizeProjectTrust)
      throw new ForgeExecutionOwnershipError("The worker repository must match the current Forge settings before starting or resuming a worker.", "repository_settings");
    const receipt = this.turnReceipt(input.id, input.attemptId);
    if (await receipt.read<unknown>() !== undefined)
      throw new Error("This worker attempt already has native turn evidence. Resume its completion instead of starting another turn.");
    await requireSafeDirectory(this.dependencies.dataDir, path.dirname(receipt.filePath), {
      create: true, label: "Forge native turn directory",
    });
    owned.launchPending = true;
    owned.launchPreparation = { attemptId: input.attemptId };
    owned.launchBootId = (await executionEnvironment()).bootId;
    await this.manifest(owned.id).write(owned);
    let preparingTabId: string | undefined;
    let acceptingExecutions = true;
    const claimTab = async (tabId: string) => {
      signal?.throwIfAborted();
      if (!acceptingExecutions || !owned.launchPending || owned.launchPreparation?.attemptId !== input.attemptId)
        throw new Error("The worker launch no longer accepts process dispatch.");
      if (preparingTabId && preparingTabId !== tabId) throw new Error("Worker launch cannot claim another tab.");
      preparingTabId = tabId;
      const tab = this.dependencies.sessions.getTab(tabId);
      if (tab.id !== tabId || tab.cwd !== owned.worktreePath || tab.ownerPluginId !== "forge" || tab.pluginMetadata?.["forge-workers"]?.workerId !== owned.id)
        throw new Error("Worker execution tab does not match its checkout ownership.");
      const ownership = this.ownedTabs.get(tabId) ?? await this.tabManifest(tabId).read<OwnedTab>() ?? {
        tabId, workerId: owned.id, attemptId: input.attemptId, closed: false, quiescent: false, preparationExecutions: [],
      };
      if (ownership.closed || ownership.quiescent || ownership.workerId !== owned.id || ownership.attemptId !== input.attemptId)
        throw new Error("The worker tab belongs to a different or retired execution owner.");
      this.ownedTabs.set(tabId, ownership);
      await this.captureTab(tab, ownership);
      owned.launchPreparation.tabId = tabId;
      await this.manifest(owned.id).write(owned);
      return { tab, ownership };
    };
    let registration = Promise.resolve();
    const prepareExecution = (tabId: string, terminal = false): Promise<ForgeExecution> => {
      if (!acceptingExecutions) return Promise.reject(new Error("The worker launch no longer accepts process dispatch."));
      const pending = registration.then(async () => {
        const { tab, ownership } = await claimTab(tabId);
        if (ownership.execution) throw new Error("This worker tab already owns a terminal execution. Resume through Forge to start a new attempt.");
        if (terminal && input.cooperationContinuationOf) {
          const source = await this.tabManifest(input.cooperationContinuationOf).read<OwnedTab>();
          if (!source || source.workerId !== owned.id || !source.quiescent || !this.dependencies.cooperation)
            throw new PluginSessionNotStartedError(new Error("The cooperation continuation does not match this worker's confirmed prior execution."));
          await this.dependencies.cooperation.transfer(input.cooperationContinuationOf, tabId);
        }
        const execution = await this.executions.prepare({ workerId: owned.id, attemptId: input.attemptId, tabId });
        if (terminal) ownership.execution = execution;
        else ownership.preparationExecutions!.push(execution);
        try {
          await this.captureTab(tab, ownership);
          signal?.throwIfAborted();
          if (!acceptingExecutions) throw new Error("The worker launch ended before process dispatch.");
          return execution;
        } catch (error) {
          // The binding has not left this callback. No consumer can dispatch it.
          const cancelled = { ...execution, notDispatched: true as const };
          if (terminal) ownership.execution = cancelled;
          else ownership.preparationExecutions = ownership.preparationExecutions!.map(value => value.executionId === execution.executionId ? cancelled : value);
          try { await this.tabManifest(tabId).write(ownership); } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], "Process dispatch was prevented, but its durable cancellation could not be recorded.");
          }
          throw error;
        }
      });
      registration = pending.then(() => undefined, () => undefined);
      return pending;
    };
    const recordExecutionNotDispatched = (tabId: string, executionId: string): Promise<void> => {
      if (!acceptingExecutions) return Promise.reject(new Error("The worker launch no longer accepts process dispatch evidence."));
      const pending = registration.then(async () => {
        const ownership = await this.tabManifest(tabId).read<OwnedTab>();
        if (!acceptingExecutions || !owned.launchPending || owned.launchPreparation?.attemptId !== input.attemptId ||
          preparingTabId !== tabId || !ownership || ownership.tabId !== tabId || ownership.workerId !== owned.id ||
          ownership.attemptId !== input.attemptId || ownership.closed || ownership.quiescent)
          throw new Error("No-dispatch evidence does not match the current Forge execution owner.");
        const execution = [...(ownership.preparationExecutions ?? []), ...(ownership.execution ? [ownership.execution] : [])]
          .find(value => value.executionId === executionId);
        if (!execution?.owner || execution.owner.workerId !== owned.id || execution.owner.attemptId !== input.attemptId || execution.owner.tabId !== tabId)
          throw new Error("No-dispatch evidence does not match the exact registered execution.");
        const cancelled = await this.executions.confirmNotDispatched(execution);
        if (ownership.execution?.executionId === executionId) ownership.execution = cancelled;
        else ownership.preparationExecutions = ownership.preparationExecutions!.map(value => value.executionId === executionId ? cancelled : value);
        await this.tabManifest(tabId).write(ownership);
        this.ownedTabs.set(tabId, ownership);
      });
      registration = pending.then(() => undefined, () => undefined);
      return pending;
    };
    const claimConversationTab = async (launch: PreparedTabAgentLaunch) => {
      try {
        if (launch.cwd !== owned.worktreePath) throw new Error("Worker conversation checkout ownership does not match.");
        await claimTab(launch.tabId);
        await this.authorizeProjectTrust(owned);
      } catch (error) { throw new PluginSessionNotStartedError(error); }
    };
    // Claude keeps its conversation in its own session store. CloudX fixes the
    // session id on the first launch and resumes that id afterwards.
    const prepareClaudeSession = async (launch: PreparedTabAgentLaunch) => {
      await claimConversationTab(launch);
      if (!owned.claudeConversation) {
        owned.claudeConversation = { key: conversationKey!, sessionId: randomUUID() };
        await this.manifest(owned.id).write(owned);
      }
      if (owned.claudeConversation.key !== conversationKey)
        throw new PluginSessionNotStartedError(new Error("The preserved Claude conversation belongs to a different worker role."));
      return owned.claudeConversation.sessionId;
    };
    const prepareAgentSession = conversationKey && providerId === "claude" ? prepareClaudeSession : conversationKey ? async (launch: PreparedTabAgentLaunch) => {
      await claimConversationTab(launch);
      const threadId = await this.reviewConversations.prepare({ ...launch, prepareExecution: () => prepareExecution(launch.tabId), recordExecutionNotDispatched: executionId => recordExecutionNotDispatched(launch.tabId, executionId) }, {
        purpose: conversationKey === "batchConversation" ? "batch" : "review",
        binding: owned[conversationKey],
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        save: async binding => {
          owned[conversationKey] = binding;
          if (conversationKey === "batchConversation") owned.batchConversationRequired = binding ? true : undefined;
          await this.manifest(owned.id).write(owned);
        },
      }, signal);
      if (input.expectedThreadId && threadId !== input.expectedThreadId)
        throw new PluginSessionNotStartedError(new Error("Prepared provider recovery selected a different conversation than its saved incident."));
      return threadId;
    } : undefined;
    const recordFailureBeforeCleanup = async (error: unknown): Promise<void> => {
      try { await input.recordFailure?.(error); }
      catch (diagnosticError) { throw new ForgeDiagnosticPersistenceError(error, diagnosticError); }
    };
    const { tab } = await this.dependencies.workspaceCommands.createTab({
      pluginId: AGENT_TERMINAL_PLUGIN_ID,
      cwd: owned.worktreePath,
      title: `Forge ${input.id}`,
      windowId: input.windowId,
      paneId: input.paneId,
      initialInput: {
        prompt: newClaudeConversation ? `${forgeConversationContext(conversationKey === "batchConversation" ? "batch" : "review", owned.worktreePath)}\n\n${input.prompt}` : input.prompt,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        agent: { providerId, ...(input.accountId ? { accountId: input.accountId } : {}) },
        ...(providerId === "claude" && input.claudeLaunchMode ? { claudeLaunchMode: input.claudeLaunchMode } : {}),
      },
      pluginMetadata: {
        [RULES_SKILLS_PLUGIN_ID]: { selectedTemplateId: input.templateId },
        "forge-workers": { workerId: input.id },
      },
    }, {
      ownerPluginId: "forge",
      prepareLaunch: async tabId => { await claimTab(tabId); },
      prepareExecution: tabId => prepareExecution(tabId),
      recordExecutionNotDispatched,
      authorizeProjectTrust,
      agentTurn: { workerId: input.id, attemptId: input.attemptId, receiptPath: receipt.filePath },
      prepareTerminalExecution: tabId => prepareExecution(tabId, true),
      ...(prepareAgentSession ? { prepareAgentSession } : {}),
    }).finally(async () => { acceptingExecutions = false; await registration; }).catch(async error => {
      await recordFailureBeforeCleanup(error);
      try {
        if (preparingTabId && this.ownedTabs.has(preparingTabId)) await this.closeOwnedTab(preparingTabId);
        owned.launchPending = false;
        owned.launchPreparation = undefined;
        await this.manifest(owned.id).write(owned);
      } catch (cleanupError) {
        throw new PluginSessionLaunchCleanupError(error, cleanupError, "Worker launch failed and preparation cleanup is incomplete.");
      }
      throw error;
    });
    const ownedTab: OwnedTab = this.ownedTabs.get(tab.id) ?? {
      tabId: tab.id,
      workerId: input.id,
      attemptId: input.attemptId,
      closed: false,
      quiescent: false,
    };
    this.ownedTabs.set(tab.id, ownedTab);
    try {
      await this.captureTab(tab, ownedTab);
      if (conversationKey && (preparingTabId !== tab.id || !(providerId === "claude" ? owned.claudeConversation?.sessionId : owned[conversationKey]?.threadId)))
        throw new Error("The worker launch did not bind its exact agent conversation.");
      owned.launchPending = false;
      owned.launchPreparation = undefined;
      await this.manifest(owned.id).write(owned);
      signal?.throwIfAborted();
      return tab.id;
    } catch (error) {
      await recordFailureBeforeCleanup(error);
      try {
        await this.closeOwnedTab(tab.id);
      } catch (cleanupError) {
        throw new PluginSessionLaunchCleanupError(
          error, cleanupError,
          "Worker launch failed and tab cleanup is incomplete.",
        );
      }
      owned.launchPending = false;
      owned.launchPreparation = undefined;
      await this.manifest(owned.id).write(owned);
      throw error;
    }
    });
  }

  async pause(tabId: string): Promise<void> {
    const owned = await this.tabManifest(tabId).read<OwnedTab>() ?? this.ownedTabs.get(tabId);
    if (!owned) throw new Error("The tab is not an owned Forge worker.");
    return this.serialize(owned.workerId, "pause", undefined, async () => {
      await this.requireWorkerTab(tabId);
      await this.dependencies.sessions.executePluginAction(tabId, "stop", {});
      const current = await this.tabManifest(tabId).read<OwnedTab>();
      if (current) await this.assertExecutionsEnded(current);
      await this.recordQuiescence(tabId);
      await this.captureHistory(tabId);
    });
  }

  async humanRequestHead(workspace: ForgeWorkspace): Promise<string> {
    const owned = await this.matchOwned(workspace);
    if (!owned.prepared || owned.cleaned) throw new Error("The request checkout is no longer owned.");
    await this.assertCheckout(owned);
    return owned.role === "worker" ? this.requireBranchHead(owned) : this.requireCleanReviewHead(owned);
  }

  async humanRequestArtifact(workspace: ForgeWorkspace, headSha: string, artifactPath: string): Promise<string> {
    if (!isCommitSha(headSha) || !artifactPath || artifactPath.length > 4096 || artifactPath.includes("\\") ||
        artifactPath.split("/").some(part => !part || [".", "..", ".git"].includes(part)))
      throw new Error("Use a committed repository-relative request artifact.");
    const owned = await this.matchOwned(workspace);
    await this.assertCheckout(owned);
    const object = `${headSha}:${artifactPath}`;
    if ((await this.runGit(owned.worktreePath, ["cat-file", "-t", object])).trim() !== "blob")
      throw new Error("The request artifact must be a text file.");
    const bytes = Number((await this.runGit(owned.worktreePath, ["cat-file", "-s", object])).trim());
    if (!Number.isSafeInteger(bytes) || bytes > 100_000) throw new Error("The request artifact exceeds 100 KB.");
    const content = await this.runGit(owned.worktreePath, ["show", object]);
    if (content.includes("\0")) throw new Error("The request artifact must be text.");
    return content;
  }

  async readTurnCompletion(workerId: string, attemptId: string): Promise<ForgeTurnCompletion | undefined> {
    const completion = await this.turnReceipt(workerId, attemptId).read<unknown>();
    if (completion === undefined) return undefined;
    if (!isForgeTurnCompletion(completion))
      throw new Error("The worker native turn receipt is invalid. Its report and checkout were preserved.");
    if (completion.workerId !== workerId || completion.attemptId !== attemptId) return undefined;
    return completion;
  }

  async finish(tabId: string, expected: ForgeTurnCompletion): Promise<void> {
    const owned = await this.tabManifest(tabId).read<OwnedTab>() ?? this.ownedTabs.get(tabId);
    if (!owned) throw new Error("The worker tab has no owned native turn attempt.");
    return this.serialize(owned.workerId, "finish", undefined, () => this.finishOwnedTab(tabId, expected));
  }

  private async finishOwnedTab(tabId: string, expected: ForgeTurnCompletion): Promise<void> {
    const owned = await this.tabManifest(tabId).read<OwnedTab>() ?? this.ownedTabs.get(tabId);
    if (!owned || owned.tabId !== tabId || !owned.attemptId || owned.closed)
      throw new Error("The worker tab has no owned native turn attempt.");
    if (!isForgeTurnCompletion(expected) || expected.status !== "completed" ||
      expected.workerId !== owned.workerId || expected.attemptId !== owned.attemptId)
      throw new Error("The successful native turn checkpoint does not match this worker attempt.");
    const completion = await this.readTurnCompletion(owned.workerId, owned.attemptId);
    if (completion?.status !== "completed")
      throw new Error("The worker's native turn has not completed successfully. Its report and checkout were preserved.");
    if (completion.threadId !== expected.threadId || completion.turnId !== expected.turnId)
      throw new Error("The native turn receipt no longer matches its saved thread and turn. Its report and checkout were preserved.");
    const hasTab = this.dependencies.sessions.listTabs().some(tab => tab.id === tabId);
    if (!owned.quiescent) {
      if (hasTab) {
        await this.requireWorkerTab(tabId);
        await this.dependencies.sessions.executePluginAction(tabId, "finish", { threadId: expected.threadId, turnId: expected.turnId });
      } else if (!owned.execution) {
        throw new Error("Worker process ownership is unresolved after its terminal disappeared. Native turn completion does not prove its descendants ended.");
      }
      await this.assertExecutionsEnded(owned);
      await this.recordQuiescence(tabId);
    }
    if (hasTab) await this.captureHistory(tabId);
  }

  async close(tabId: string): Promise<void> {
    const owned = await this.tabManifest(tabId).read<OwnedTab>() ?? this.ownedTabs.get(tabId);
    if (!owned) return this.closeOwnedTab(tabId);
    return this.serialize(owned.workerId, "close", undefined, () => this.closeOwnedTab(tabId));
  }

  private async assertExecutionsEnded(owned: OwnedTab): Promise<void> {
    for (const execution of [...(owned.preparationExecutions ?? []), ...(owned.execution ? [owned.execution] : [])]) {
      if (execution.owner && (execution.owner.workerId !== owned.workerId || execution.owner.attemptId !== owned.attemptId || execution.owner.tabId !== owned.tabId))
        throw new Error("Worker process execution does not match the exact tab and attempt owner.");
      await this.executions.assertEnded(execution);
    }
  }

  private async closeOwnedTab(tabId: string): Promise<void> {
    const owned =
      await this.tabManifest(tabId).read<OwnedTab>() ?? this.ownedTabs.get(tabId);
    if (
      owned &&
      (owned.tabId !== tabId ||
        typeof owned.workerId !== "string" ||
        typeof owned.closed !== "boolean" ||
        (owned.preparationExecutions !== undefined && (!Array.isArray(owned.preparationExecutions) || !owned.attemptId ||
          owned.preparationExecutions.some(execution => !execution?.owner || execution.owner.workerId !== owned.workerId || execution.owner.attemptId !== owned.attemptId || execution.owner.tabId !== tabId))))
    )
      throw new Error("Worker tab ownership record is invalid.");
    if (!owned && !this.dependencies.sessions.listTabs().some(tab => tab.id === tabId))
      throw new Error("Worker tab ownership record is missing. Restore the original ownership record before Resume; termination cannot be verified. Local resources were preserved.");
    const reconciled = owned?.preparationExecutions && owned.attemptId && await this.dependencies.sessions.reconcileFailedPreparation?.(
        tabId, { workerId: owned.workerId, attemptId: owned.attemptId }, async () => {
          await this.assertExecutionsEnded(owned);
        });
    if (reconciled || this.dependencies.sessions.listTabs().some((tab) => tab.id === tabId)) {
      await this.requireWorkerTab(tabId);
      if (!owned?.quiescent && !reconciled) await this.dependencies.sessions.executePluginAction(tabId, "stop", {});
      if (owned) {
        await this.assertExecutionsEnded(owned);
        await this.recordQuiescence(tabId, owned);
      }
      if (!reconciled) await this.captureHistory(tabId);
      if (owned?.context) await this.assertContextIdentity(owned.context);
      await this.dependencies.sessions.discardPreparedTab(tabId);
    } else if (owned && !owned.closed && !owned.quiescent) {
      await this.assertExecutionsEnded(owned);
      if (!owned.execution && owned.preparationExecutions === undefined) {
        const { bootId } = await executionEnvironment();
        if (owned.observedBootId !== undefined && !isUuid(owned.observedBootId))
          throw new Error("Worker ownership observation is invalid. Local resources were preserved.");
        if (!owned.observedBootId) {
          owned.observedBootId = bootId;
          await this.tabManifest(tabId).write(owned);
        }
        if (owned.observedBootId === bootId)
          throw new ForgeExecutionOwnershipError("Worker process ownership is unresolved after its terminal disappeared: no durable execution evidence was recorded. Reboot the host, then Resume to prove the old execution ended. Restarting only CloudX does not change the host boot identity. Local resources were preserved.", "host_reboot");
      }
      await this.recordQuiescence(tabId, owned);
    }
    await this.dependencies.workspace.state(() => ({ tabs: this.dependencies.sessions.listTabs(), activeTabId: this.dependencies.sessions.getActiveTabId() }));
    if (owned && !owned.closed) {
      if (owned.context) await this.removeContext(owned.context);
      if (owned.launch) {
        const worker = await this.readOwned(owned.workerId);
        await this.removeLaunch(owned.launch, tabId, worker.reviewConversation ?? worker.batchConversation);
      }
      await this.removeClaudeLaunch(tabId);
      if (owned.execution) await this.executions.remove(owned.execution);
      for (const execution of owned.preparationExecutions ?? []) await this.executions.remove(execution);
      owned.closed = true;
      await this.tabManifest(tabId).write(owned);
      this.ownedTabs.delete(tabId);
    }
  }

  previewOwnership(id: string): Promise<DirectoryOwnershipPreview> {
    return this.serialize(id, "previewOwnership", undefined, async () => (await this.ownershipReconciliation(id)).preview);
  }

  reconcileOwnership(id: string, input: DirectoryOwnershipReconciliation): Promise<void> {
    return this.serialize(id, "reconcileOwnership", undefined, async () => {
      const { reconciliation, preview, records, tabs, owned, missing } = await this.ownershipReconciliation(id);
      reconciliation.validate(preview, input);
      await this.assertReconciliationQuiescent(owned, tabs);
      await reconciliation.assertCurrent();
      if (await this.configHash(owned) !== owned.gitConfigHash)
        throw new Error("Worker Git configuration changed after inspection; its checkout was preserved.");
      const sourceDirectories = new Map<JsonStateFile, OwnedDirectory>();
      try {
        for (const record of records) {
          const view = record.sourceDirectory;
          if (view) sourceDirectories.set(record.file, await openOwnedDirectoryNoFollow(path.dirname(view.path), view.path, "Codex launch", view));
        }
        for (const record of records) {
          const directory = sourceDirectories.get(record.file);
          const binding = directory?.childPath(".cloudx-source.json");
          const current = binding
            ? await requireRegularFile(binding, "Codex source binding") && JSON.parse(await readTextFileNoFollow(binding, "Codex source binding"))
            : await record.file.read();
          if (JSON.stringify(current) !== JSON.stringify(record.saved))
            throw new Error("Worker ownership records changed after inspection. Inspect them again before reconciling.");
        }
        for (const directory of sourceDirectories.values()) await directory.assertCurrent();
        await reconciliation.assertCurrent();
        for (const directory of missing)
          if (await this.disposableDirectoryExists(directory))
            throw new Error("A removed worker directory reappeared after inspection. Inspect ownership again before reconciling.");
        // Every path, record and process is validated before replacing any metadata.
        for (const record of records) {
          const directory = sourceDirectories.get(record.file);
          if (directory) await this.writeReconciledSourceBinding(directory, record.next);
          else await record.file.write(record.next);
        }
        for (const tab of tabs) if (this.ownedTabs.has(tab.tabId)) this.ownedTabs.set(tab.tabId, tab);
      } finally {
        await Promise.all([...sourceDirectories.values()].map(directory => directory.close()));
      }
    });
  }

  private async writeReconciledSourceBinding(directory: OwnedDirectory, binding: unknown): Promise<void> {
    await directory.assertCurrent();
    const staging = directory.childPath(`.cloudx-source.json.${randomUUID()}.tmp`);
    const file = await fs.open(staging, "wx", 0o600);
    let staged = true;
    try {
      try {
        await file.writeFile(stringifyJsonDocument(binding, "Codex source binding"));
        await file.sync();
      } finally {
        await file.close();
      }
      await directory.assertCurrent();
      await fs.rename(staging, directory.childPath(".cloudx-source.json"));
      staged = false;
      await directory.assertCurrent();
    } finally {
      if (staged) await fs.unlink(staging);
    }
  }

  private async ownershipReconciliation(id: string) {
    const owned = await this.readOwned(id);
    if (owned.cleaned || !owned.prepared || owned.gitPending)
      throw new Error("Only a prepared workspace without an unresolved Git operation can reconcile filesystem ownership.");
    const reconciliation = new DirectoryOwnershipReconciler();
    const missing = new Set<string>();
    const disposable = async (expected: DirectoryIdentity): Promise<DirectoryIdentity> => {
      if (await this.disposableDirectoryExists(expected.path)) return reconciliation.add(expected);
      missing.add(expected.path);
      return expected;
    };
    const records: Array<{ file: JsonStateFile; saved: unknown; next: unknown; sourceDirectory?: DirectoryIdentity }> = [];
    const save = (file: JsonStateFile, value: unknown, sourceDirectory?: DirectoryIdentity) => {
      records.push({ file, saved: structuredClone(value), next: value, sourceDirectory });
    };
    save(this.manifest(id), owned);
    owned.repository = await reconciliation.add(owned.repository);
    owned.worktree = await reconciliation.add(owned.worktree);
    owned.gitDirectory = await reconciliation.add(owned.gitDirectory!);
    for (const snapshot of owned.diagnosticSnapshots ?? []) {
      snapshot.origin.checkout = await reconciliation.add(snapshot.origin.checkout);
      snapshot.origin.gitDirectory = await reconciliation.add(snapshot.origin.gitDirectory);
      snapshot.parentIdentity = await disposable(snapshot.parentIdentity);
      const retiring = { ...snapshot.identity, path: path.join(snapshot.parentIdentity.path, "retiring-source") };
      const sourceExists = await this.disposableDirectoryExists(snapshot.identity.path);
      const retiringExists = await this.disposableDirectoryExists(retiring.path);
      if (snapshot.state === "removed" && (sourceExists || retiringExists))
        throw new Error(`Diagnostic snapshot ${JSON.stringify(snapshot.path)} reappeared after retirement; recover its replacement before Resume.`);
      if (retiringExists && (snapshot.state !== "removing" || sourceExists))
        throw new Error(`Diagnostic snapshot ${JSON.stringify(snapshot.path)} has conflicting removal directories; recover both copies before Resume.`);
      if (retiringExists) {
        const identity = await reconciliation.add(retiring);
        snapshot.identity = { ...identity, path: snapshot.identity.path };
        missing.add(snapshot.identity.path);
      } else {
        snapshot.identity = await disposable(snapshot.identity);
        missing.add(retiring.path);
      }
    }
    if (await this.configHash(owned) !== owned.gitConfigHash)
      throw new Error("Worker Git configuration or origin changed; its checkout was preserved.");
    const tabs: OwnedTab[] = [];
    const tabDirectory = path.join(this.dependencies.dataDir, "forge-workers", "tabs");
    if (await requireSafeDirectory(this.dependencies.dataDir, tabDirectory, { create: false, label: "Forge tab ownership directory" })) {
      for (const name of (await fs.readdir(tabDirectory)).sort()) {
        if (!name.endsWith(".json")) continue;
        const file = this.tabManifest(name.slice(0, -5));
        const tab = await file.read<OwnedTab>();
        if (!tab || tab.workerId !== id || tab.closed) continue;
        if (tab.tabId !== name.slice(0, -5) || typeof tab.quiescent !== "boolean") throw new Error("Worker tab ownership record is invalid.");
        save(file, tab);
        for (const key of ["context", "launch"] as const) {
          const expected = tab[key];
          if (!expected) continue;
          const parent = path.join(path.resolve(this.dependencies.dataDir), key === "context" ? "context" : "codex-launches");
          if (!isIdentity(expected) || path.dirname(expected.path) !== parent || key === "launch" && path.basename(expected.path) !== tab.tabId)
            throw new Error("Worker nested directory ownership record is invalid.");
          tab[key] = await disposable(expected);
        }
        for (const execution of [...(tab.preparationExecutions ?? []), ...(tab.execution ? [tab.execution] : [])]) {
          if (execution.directory !== path.join(path.resolve(this.dependencies.dataDir), "forge-workers", "executions", execution.executionId) ||
            execution.receiptDirectory.path !== execution.directory)
            throw new Error("Worker execution ownership record is invalid.");
          execution.receiptDirectory = await disposable(execution.receiptDirectory);
        }
        tabs.push(tab);
      }
    }
    const views = new Map(tabs.filter(tab => tab.launch && !missing.has(tab.launch.path)).map(tab => [tab.launch!.path, tab.launch!]));
    const conversation = owned.reviewConversation ?? owned.batchConversation;
    if (conversation) {
      const binding = conversation;
      const source = await reconciliation.add({ ...binding.source, path: binding.source.home });
      binding.source = { ...binding.source, dev: source.dev, ino: source.ino, durable: source.durable };
      binding.sqliteHome = await reconciliation.add(binding.sqliteHome);
      binding.originView = await reconciliation.add(binding.originView);
      views.set(binding.originView.path, binding.originView);
    }
    for (const [view, identity] of views) {
      if (path.dirname(view) !== path.join(path.resolve(this.dependencies.dataDir), "codex-launches")) throw new Error("Codex launch ownership record is invalid.");
      const file = new JsonStateFile(this.dependencies.dataDir, path.relative(this.dependencies.dataDir, path.join(view, ".cloudx-source.json")), "Codex source binding", 0o600);
      const binding = await file.read<ResolvedCodexStateSource & { version: number }>();
      if (!binding) {
        if (conversation) throw new Error("Worker source binding is missing; its existing thread was preserved.");
        continue;
      }
      if (binding.version !== 1 || binding.sourceId !== "shared" || !isIdentity({ ...binding, path: binding.home })) throw new Error("Codex source binding is invalid.");
      const sources = new CodexStateSources(this.dependencies.dataDir, { CODEX_HOME: binding.home });
      try {
        const selected = await sources.resolve();
        if (selected.home !== binding.home) throw new Error("Codex source selection changed.");
        await reconciliation.add({ ...binding, path: binding.home });
        save(file, binding, identity);
        Object.assign(binding, selected);
      } finally { await sources.dispose(); }
      if (conversation && (binding.home !== conversation.source.home || binding.ino !== conversation.source.ino))
        throw new Error("Worker conversation source changed; its existing thread was preserved.");
      for (const name of ["sessions", "archived_sessions"]) {
        const link = path.join(view, name);
        const stat = await fs.lstat(link).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
        if (stat && (!stat.isSymbolicLink() || await fs.realpath(link) !== path.join(binding.home, name)))
          throw new Error("Codex session history link changed; its view was preserved.");
      }
    }
    await this.assertReconciliationQuiescent(owned, tabs);
    const snapshots = records.map(record => ({ path: record.file.filePath, saved: record.saved }));
    return { owned, tabs, records, reconciliation, missing, preview: reconciliation.preview({ records: snapshots, missing: [...missing] }) };
  }

  private async disposableDirectoryExists(directory: string): Promise<boolean> {
    if (!await requireSafeDirectory(this.dependencies.dataDir, path.dirname(directory), { create: false, label: "Worker disposable directory parent" })) return false;
    try { await fs.lstat(directory); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  private async assertReconciliationQuiescent(owned: OwnedWorkspace, tabs: OwnedTab[]): Promise<void> {
    const environment = await executionEnvironment();
    if (owned.launchPending && (!owned.launchBootId || owned.launchBootId === environment.bootId))
      throw new Error("Worker launch ownership is unresolved. Reboot the host before reconciling filesystem ownership.");
    for (const tab of this.dependencies.sessions.listTabs())
      if (tab.ownerPluginId === "forge" && tab.pluginMetadata?.["forge-workers"]?.workerId === owned.id && this.isActive(tab.id))
        throw new Error("Stop the worker process before reconciling filesystem ownership.");
    for (const tab of tabs) {
      if (tab.quiescent) continue;
      await this.assertExecutionsEnded(tab);
      if (!tab.execution && tab.preparationExecutions === undefined && (!tab.observedBootId || tab.observedBootId === environment.bootId))
        throw new Error("Worker process ownership is unresolved. Reboot the host after its recorded execution before reconciling filesystem ownership.");
    }
  }

  recover(
    id: string,
  ): Promise<{ workspace?: ForgeWorkspace; tabIds: string[]; executionEnded?: boolean; cleanupComplete?: true }> {
    return this.serialize(id, "recover", undefined, async () => {
      const stored = await this.manifest(id).read<OwnedWorkspace>();
      const owned = stored ? await this.readOwned(id) : undefined;
      if (owned && !owned.cleaned && owned.gitPending && owned.completedRewrite && !owned.completedRewrite.confirmed)
        await this.reconcilePendingCompletedRewritePush(owned);
      if (owned && !owned.cleaned && owned.gitPending && owned.issueRebase?.publication && !owned.issueRebase.publication.confirmed)
        await this.reconcilePendingRebasePush(owned);
      if (owned && !owned.cleaned && owned.gitPending && owned.branchPublication && !owned.branchPublication.confirmed)
        await this.reconcilePendingBranchPush(owned);
      if (owned && !owned.cleaned && owned.gitPending)
        throw new Error(
          "A worker Git operation was interrupted before process exit was recorded. Its checkout was preserved.",
        );
      if (owned && !owned.cleaned && !owned.prepared)
        await this.recoverPreparation(owned);
      const tabIds = new Set<string>();
      const directory = path.join(
        this.dependencies.dataDir,
        "forge-workers",
        "tabs",
      );
      if (
        await requireSafeDirectory(this.dependencies.dataDir, directory, {
          create: false,
          label: "Forge tab ownership directory",
        })
      ) {
        for (const file of await fs.readdir(directory)) {
          if (!file.endsWith(".json")) continue;
          const tabId = file.slice(0, -5);
          const tab = await this.tabManifest(tabId).read<OwnedTab>();
          if (tab?.workerId === id && !tab.closed) tabIds.add(tabId);
        }
      }
      for (const tab of this.dependencies.sessions.listTabs()) {
        if (
          !isAgentTab(tab) ||
          tab.ownerPluginId !== "forge" ||
          tab.pluginMetadata?.["forge-workers"]?.workerId !== id
        )
          continue;
        if (!owned || owned.cleaned || tab.cwd !== owned.worktreePath)
          throw new Error(
            "Recovered worker tab does not match its workspace ownership.",
          );
        if (!tabIds.has(tab.id)) {
          const tabOwnership: OwnedTab = {
            tabId: tab.id,
            workerId: id,
            closed: false,
            quiescent: false,
          };
          this.ownedTabs.set(tab.id, tabOwnership);
          await this.captureTab(tab, tabOwnership);
        }
        tabIds.add(tab.id);
      }
      let executionEnded = false;
      if (owned?.launchPending) {
        if (tabIds.size === 0) {
          if (owned.launchPreparation && !owned.launchPreparation.tabId) {
            executionEnded = true;
          } else {
            const { bootId } = await executionEnvironment();
            if (!owned.launchBootId) {
              owned.launchBootId = bootId;
              await this.manifest(id).write(owned);
            }
            if (owned.launchBootId === bootId)
              throw new ForgeExecutionOwnershipError("A worker launch was interrupted before its process ownership was recorded. Reboot the host, then Resume to prove the old execution ended. Restarting only CloudX is insufficient. Local resources were preserved.", "host_reboot");
            executionEnded = true;
          }
        }
        owned.launchPending = false;
        owned.launchPreparation = undefined;
        await this.manifest(id).write(owned);
      }
      const workspace =
        owned && (!owned.cleaned || owned.retainedWorkspace || owned.cleanupRemoval)
          ? {
              id,
              repositoryPath: owned.repositoryPath,
              worktreePath: owned.worktreePath,
              branch: owned.branch,
            }
          : undefined;
      return { workspace, tabIds: [...tabIds], ...(executionEnded ? { executionEnded } : {}),
        ...(owned?.cleaned && !owned.retainedWorkspace && !owned.cleanupRemoval && !owned.cleanupDiscardPending ? { cleanupComplete: true as const } : {}) };
    });
  }

  preparePublication(
    workspace: ForgeWorkspace,
    attemptId: string,
    handoff: ForgeIssueHandoff | undefined,
    signal?: AbortSignal,
    expectedSubset?: ForgeBatchSubsetCheckpoint,
  ): Promise<ForgePublicationHandoff> {
    return this.serialize(workspace.id, "preparePublication", signal, async () => {
      safeId(attemptId);
      const owned = await this.matchOwned(workspace);
      if (!owned.prepared || !owned.branchOwned || owned.cleaned)
        throw new Error("Only an owned issue checkout can prepare publication.");
      if ((owned.batchSubset || expectedSubset) && (!owned.batchSubset || !expectedSubset ||
          owned.batchSubset.sourceId !== expectedSubset.sourceId || owned.batchSubset.sourceHeadSha !== expectedSubset.sourceHeadSha ||
          owned.batchSubset.headSha !== expectedSubset.headSha))
        throw new ForgeHandoffError("The selected checkout does not match its saved batch recovery checkpoint. Local files were preserved.");
      await this.assertQuiescent(owned);
      await this.assertCheckout(owned);
      await this.requireNoGitOperation(owned);
      const headSha = await this.requireBranchHead(owned, signal);
      await this.verifyBatchSubsetScope(owned, headSha, signal);
      if (handoff?.status === "needs_work")
        throw new ForgeHandoffError(`The worker reports unfinished implementation: ${handoff.details}`);
      const files = await this.workingFiles(owned, signal);
      const previous = owned.publicationHandoffs && Object.hasOwn(owned.publicationHandoffs, attemptId)
        ? owned.publicationHandoffs[attemptId] : undefined;
      if (previous && owned.publicationAttemptId !== attemptId)
        throw new ForgeHandoffError("This completion report was superseded by a later worker attempt.");
      if (handoff && (handoff.status !== "ready" || !isCommitSha(handoff.headSha) ||
          handoff.headSha.toLowerCase() !== headSha || !isRetainedPaths(handoff.retainedPaths) ||
          !samePaths(handoff.retainedPaths, files)))
        throw new ForgeHandoffError("The completion handoff must name the exact current commit and every remaining changed or untracked path.");
      if (!handoff && files.length)
        throw new ForgeHandoffError("Remaining working files need an explicit publication handoff.");
      const evidence = await this.retainedEvidenceFiles(owned, handoff?.retainedEvidencePaths ?? [], signal);
      const disposablePaths = handoff?.disposableGeneratedPaths ?? [];
      const disposableOutputs = await this.captureDisposableDisposition(owned, disposablePaths, publicationFiles(files, evidence), signal);
      const fingerprint = await this.workingFingerprint(owned, publicationFiles(files, evidence), signal);
      if (previous && (previous.headSha !== headSha || previous.fingerprint !== fingerprint || !samePaths(previous.retainedPaths, files) ||
          !samePaths(previous.retainedEvidencePaths ?? [], evidence) || !samePaths(previous.disposableGeneratedPaths ?? [], disposablePaths) ||
          JSON.stringify(previous.disposableOutputs ?? []) !== JSON.stringify(disposableOutputs)))
        throw new ForgeHandoffError("The intended commit or retained working files changed after this completion handoff was recorded.");
      await this.verifyHead(owned, headSha, signal);
      if (!samePaths(files, await this.workingFiles(owned, signal)) || !samePaths(evidence, await this.retainedEvidenceFiles(owned, evidence, signal)))
        throw new ForgeHandoffError("Working files changed while recording the completion handoff.");
      const recorded = previous ?? { headSha, retainedPaths: files,
        ...(handoff?.retainedEvidencePaths === undefined ? {} : { retainedEvidencePaths: evidence }), fingerprint,
        ...(handoff?.disposableGeneratedPaths === undefined ? {} : { disposableGeneratedPaths: [...disposablePaths].sort(), disposableOutputs }),
        ...(evidence.length ? { evidenceFingerprint: await this.workingFingerprint(owned, evidence, signal) } : {}) };
      owned.publicationHandoffs ??= {};
      owned.publicationHandoffs[attemptId] = recorded;
      owned.publicationAttemptId = attemptId;
      await this.manifest(owned.id).write(owned);
      return { headSha: recorded.headSha, retainedPaths: [...recorded.retainedPaths],
        ...(recorded.disposableGeneratedPaths === undefined ? {} : { disposableGeneratedPaths: [...recorded.disposableGeneratedPaths] }),
        ...(recorded.retainedEvidencePaths === undefined ? {} : { retainedEvidencePaths: [...recorded.retainedEvidencePaths] }) };
    });
  }

  async publishBranch(
    workspace: ForgeWorkspace,
    signal?: AbortSignal,
    expectedHeadSha?: string,
    lease?: ForgePublicationLease,
    continuation?: ForgeContinuationPublication,
  ): Promise<string> {
    if (continuation !== undefined) continuation = copyContinuationPublication(continuation);
    if (lease && continuation) throw new Error("A normal continuation cannot use the CI repair or recorded rebase publication purpose.");
    if (lease !== undefined) {
      if (!isPublicationLease(lease)) throw new Error("Publication requires an explicit purpose and exact source lease.");
      lease = { purpose: lease.purpose, expectedRemoteHeadSha: lease.expectedRemoteHeadSha };
    }
    return this.serialize(workspace.id, "publishBranch", signal, async () => {
      signal?.throwIfAborted();
      const owned = await this.matchOwned(workspace);
      if (continuation) this.requireContinuationPublication(owned, continuation, expectedHeadSha);
      if (lease?.purpose === "rebase")
        return this.publishRebasedBranch(owned, expectedHeadSha, lease.expectedRemoteHeadSha, signal);
      const saved = owned.branchPublication;
      const requestedHeadSha = expectedHeadSha ?? this.publicationHandoff(owned)?.headSha ?? saved?.headSha;
      const savedAttemptId = saved?.attemptId ?? saved?.continuation?.attemptId;
      const freshContinuation = continuation && saved?.confirmed && saved.headSha === continuation.previousHeadSha &&
        savedAttemptId && savedAttemptId !== continuation.attemptId;
      if (saved?.continuation && (saved.headSha === requestedHeadSha || !saved.confirmed) &&
          !freshContinuation && (!continuation || !sameContinuationPublication(saved.continuation, continuation)))
        throw new Error("The saved continuation publication identity changed or was omitted. Resume its exact repository, branch, attempt and original head.");
      if (saved && (saved.headSha === requestedHeadSha || !saved.confirmed) &&
          !freshContinuation &&
          (saved.lease?.purpose !== lease?.purpose || saved.lease?.expectedRemoteHeadSha !== lease?.expectedRemoteHeadSha))
        throw new Error("The saved publication source lease changed or was omitted. Resume with its exact publication purpose and source.");
      if (lease && (!isCommitSha(expectedHeadSha) || this.publicationHandoff(owned)?.headSha !== expectedHeadSha))
        throw new Error("CI repair publication requires the saved exact completed repair head and matching completion handoff.");
      if (saved && !saved.confirmed && saved.headSha !== requestedHeadSha)
        throw new Error("Resume the saved exact publication head before publishing another commit.");
      if (!owned.branchOwned || !owned.branch || owned.cleaned)
        throw new Error("Only an owned issue branch can be published.");
      if (owned.issueRebase && !owned.issueRebase.publication?.confirmed)
        throw new Error("Publish the recorded rebase through its exact-head lease before publishing other work.");
      if (owned.completedRewrite && !owned.completedRewrite.confirmed)
        throw new ForgeCompletedRewriteError(owned.completedRewrite.previousHeadSha, owned.completedRewrite.headSha);
      if (owned.gitPending && owned.branchPublication && !owned.branchPublication.confirmed)
        await this.reconcilePendingBranchPush(owned, signal);
      await this.assertQuiescent(owned);
      await this.assertCheckout(owned);
      const headSha = await this.requireBranchHead(owned, signal);
      const intendedHeadSha = expectedHeadSha ?? this.publicationHandoff(owned)?.headSha ?? headSha;
      await this.verifyPublicationHead(owned, intendedHeadSha, signal, owned.branchPublication?.headSha !== intendedHeadSha);
      if (expectedHeadSha && headSha !== expectedHeadSha)
        throw new Error("Worker head differs from the recorded branch update.");
      if (lease && (intendedHeadSha === lease.expectedRemoteHeadSha ||
          !await this.isAncestor(owned, lease.expectedRemoteHeadSha, intendedHeadSha, signal)))
        throw new Error("The completed CI repair must advance its exact diagnostic source commit.");
      const previousHeadSha = continuation?.previousHeadSha ?? (!lease && saved?.confirmed && saved.headSha !== headSha ? saved.headSha : undefined);
      if (previousHeadSha) {
        await this.preserveContinuationHead(owned, previousHeadSha, signal);
        if (!await this.isAncestor(owned, previousHeadSha, intendedHeadSha, signal))
          throw new ForgeCompletedRewriteError(previousHeadSha, intendedHeadSha);
      }
      const access = await this.access(
        owned.expectedRepository,
        "worker",
        signal,
      );
      if (access.cloneUrl !== owned.origin)
        throw new Error(
          "Repository origin changed while the worker was running.",
        );
      await this.verifyPublicationHead(owned, intendedHeadSha, signal, owned.branchPublication?.headSha !== intendedHeadSha);
      if (!lease) await this.preserveContinuationHead(owned, headSha, signal);
      const remoteHead = lease || previousHeadSha || owned.branchPublication?.headSha === headSha
        ? await this.publishedBranchHeadOrMissing(owned, access, signal) : undefined;
      if (lease || previousHeadSha || saved?.headSha === headSha)
        await this.verifyPublicationHead(owned, intendedHeadSha, signal, saved?.headSha !== intendedHeadSha);
      if (owned.branchPublication?.headSha === headSha && remoteHead === headSha) {
        owned.branchPublication.confirmed = true;
        if (continuation) {
          owned.branchPublication.continuation = continuation;
          owned.branchPublication.attemptId = continuation.attemptId;
          delete owned.branchPublication.lease;
        }
        await this.settleRecoveredBaseUpdate(owned, headSha, signal);
        await this.manifest(owned.id).write(owned);
        return headSha;
      }
      if (lease && (remoteHead !== lease.expectedRemoteHeadSha || saved?.headSha === headSha && saved.confirmed))
        throw new Error("The published branch changed during CI repair. The exact-head lease was rejected; concurrent remote work was preserved.");
      if (previousHeadSha && remoteHead !== previousHeadSha)
        throw new Error("The published branch changed during continuation. Refresh the saved publication source before publishing; concurrent remote work was preserved.");
      owned.branchPublication = { headSha, confirmed: false,
        ...(this.publicationHandoff(owned)?.headSha === headSha ? { attemptId: owned.publicationAttemptId } : {}),
        ...(lease ? { lease: { ...lease } } : {}), ...(continuation ? { continuation } : {}) };
      await this.manifest(owned.id).write(owned);
      await this.runOwnedGit(
        owned,
        ["push", ...(lease ? [`--force-with-lease=refs/heads/${owned.branch}:${lease.expectedRemoteHeadSha}`] : []),
          access.cloneUrl, `${headSha}:refs/heads/${owned.branch}`],
        signal,
        access.authorization,
      );
      if ((lease || previousHeadSha) && await this.publishedBranchHead(owned, access, signal) !== headSha)
        throw new Error("The intended published head could not be confirmed. Its publication intent and local work were preserved.");
      await this.verifyPublicationHead(owned, headSha, signal);
      owned.branchPublication.confirmed = true;
      await this.settleRecoveredBaseUpdate(owned, headSha, signal);
      await this.manifest(owned.id).write(owned);
      return headSha;
    });
  }

  async publishCompletedRewrite(
    workspace: ForgeWorkspace,
    continuation: ForgeContinuationPublication,
    expectedHeadSha: string,
    signal?: AbortSignal,
  ): Promise<string> {
    continuation = copyContinuationPublication(continuation);
    return this.serialize(workspace.id, "publishCompletedRewrite", signal, async () => {
      signal?.throwIfAborted();
      const owned = await this.matchOwned(workspace);
      this.requireCompletedRewritePublication(owned, continuation, expectedHeadSha);
      if (owned.gitPending) await this.reconcilePendingCompletedRewritePush(owned, signal);
      await this.verifyCompletedRewriteWorkspace(owned, expectedHeadSha, signal);
      if (await this.isAncestor(owned, continuation.previousHeadSha, expectedHeadSha, signal))
        throw new Error("The completed continuation preserves published history. Publish it through the normal continuation path.");
      await this.preserveContinuationHead(owned, continuation.previousHeadSha, signal);
      await this.runGit(owned.worktreePath, ["update-ref", "--no-deref", `refs/cloudx/completed-continuation-rewrite/${expectedHeadSha}`, expectedHeadSha], signal);
      const access = await this.workerAccess(owned, signal);
      await this.verifyCompletedRewriteWorkspace(owned, expectedHeadSha, signal);
      const remoteHead = await this.publishedBranchHead(owned, access, signal);
      const rewrite = owned.completedRewrite;
      const matchingRewrite = rewrite?.attemptId === continuation.attemptId && rewrite.previousHeadSha === continuation.previousHeadSha && rewrite.headSha === expectedHeadSha;
      const savedTarget = owned.branchPublication?.headSha === expectedHeadSha;
      if (remoteHead === expectedHeadSha && (matchingRewrite || savedTarget)) {
        await this.confirmCompletedRewrite(owned, continuation, expectedHeadSha, signal);
        return expectedHeadSha;
      }
      if (remoteHead !== continuation.previousHeadSha || matchingRewrite && rewrite.confirmed)
        throw new Error("The published branch changed during completed rewrite recovery. The exact-head lease was rejected; concurrent remote work was preserved.");
      await this.verifyCompletedRewriteWorkspace(owned, expectedHeadSha, signal);
      owned.completedRewrite = { attemptId: continuation.attemptId, previousHeadSha: continuation.previousHeadSha, headSha: expectedHeadSha, confirmed: false };
      await this.manifest(owned.id).write(owned);
      await this.runCompletedRewriteGit(owned, ["push", `--force-with-lease=refs/heads/${owned.branch}:${continuation.previousHeadSha}`,
        access.cloneUrl, `${expectedHeadSha}:refs/heads/${owned.branch}`], signal, access.authorization);
      if (await this.publishedBranchHead(owned, access, signal) !== expectedHeadSha)
        throw new Error("The completed rewrite could not be confirmed. Its exact publication intent, original history and completion handoff were preserved.");
      await this.confirmCompletedRewrite(owned, continuation, expectedHeadSha, signal);
      signal?.throwIfAborted();
      return expectedHeadSha;
    });
  }

  private requireContinuationPublication(owned: OwnedWorkspace, continuation: ForgeContinuationPublication, expectedHeadSha: string | undefined): void {
    if (!owned.prepared || !owned.branchOwned || !owned.branch || owned.cleaned || owned.role !== "worker")
      throw new Error("Continuation publication requires an owned prepared issue branch.");
    if (!sameContinuationRepository(continuation, owned.expectedRepository, owned.branch))
      throw new Error("Continuation publication repository or branch does not match the owned workspace.");
    if (!isCommitSha(expectedHeadSha) || owned.publicationAttemptId !== continuation.attemptId ||
        this.publicationHandoff(owned)?.headSha !== expectedHeadSha)
      throw new Error("Continuation publication requires the exact saved attempt and completed handoff head.");
    const saved = owned.branchPublication;
    if (!saved || saved.headSha !== continuation.previousHeadSha && saved.headSha !== expectedHeadSha ||
        saved.headSha === continuation.previousHeadSha && !saved.confirmed)
      throw new Error("Continuation publication does not match its saved original published commit or exact pending target.");
  }

  private requireCompletedRewritePublication(owned: OwnedWorkspace, continuation: ForgeContinuationPublication, expectedHeadSha: string): void {
    if (owned.completedRewrite?.retired)
      throw new Error("The completed rewrite was retired after issue closure. Its preserved checkout is available for recovery, not publication.");
    this.requireContinuationPublication(owned, continuation, expectedHeadSha);
    const saved = owned.branchPublication!;
    if (saved.lease && (saved.headSha === expectedHeadSha || !saved.confirmed) ||
        saved.continuation && saved.headSha === expectedHeadSha && !sameContinuationPublication(saved.continuation, continuation))
      throw new Error("Completed rewrite recovery cannot replace a saved CI repair, rebase or different continuation publication purpose.");
    if (owned.issueRebase && (!owned.issueRebase.publication?.confirmed || owned.issueRebase.headSha === expectedHeadSha) ||
        owned.baseUpdate && !owned.baseUpdate.headSha)
      throw new Error("Complete the recorded branch update or rebase through its existing recovery purpose before publishing a continuation rewrite.");
    const rewrite = owned.completedRewrite;
    if (rewrite && (rewrite.attemptId !== continuation.attemptId || rewrite.previousHeadSha !== continuation.previousHeadSha || rewrite.headSha !== expectedHeadSha) &&
        (!rewrite.confirmed || saved.headSha !== continuation.previousHeadSha || !saved.confirmed))
      throw new Error("The saved completed rewrite identity changed. Resume its exact attempt, original published head and completed handoff.");
  }

  private async verifyCompletedRewriteWorkspace(owned: OwnedWorkspace, headSha: string, signal?: AbortSignal): Promise<void> {
    await this.assertQuiescent(owned);
    await this.verifyPublicationHead(owned, headSha, signal);
    if ((await this.workingFiles(owned, signal)).length)
      throw new ForgeHandoffError("Completed rewrite publication requires a clean checkout. The completion handoff and working files were preserved.");
  }

  private async preserveContinuationHead(owned: OwnedWorkspace, headSha: string, signal?: AbortSignal): Promise<void> {
    // SHA-keyed refs are idempotent. A restarted process can repeat the exact write without an unresolved checkout or push operation.
    await this.runGit(owned.worktreePath, ["update-ref", "--no-deref", `refs/cloudx/before-continuation-rewrite/${headSha}`, headSha], signal);
  }

  private async confirmCompletedRewrite(owned: OwnedWorkspace, continuation: ForgeContinuationPublication, headSha: string, signal?: AbortSignal): Promise<void> {
    await this.verifyCompletedRewriteWorkspace(owned, headSha, signal);
    owned.completedRewrite = { attemptId: continuation.attemptId, previousHeadSha: continuation.previousHeadSha, headSha, confirmed: true };
    owned.branchPublication = { headSha, confirmed: true, attemptId: continuation.attemptId, continuation };
    owned.gitPending = false;
    await this.manifest(owned.id).write(owned);
  }

  syncPublishedBranch(
    workspace: ForgeWorkspace,
    expectedLocalHeadSha: string,
    expectedRemoteHeadSha: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.serialize(workspace.id, "syncPublishedBranch", signal, async () => {
      if (!isCommitSha(expectedLocalHeadSha) || !isCommitSha(expectedRemoteHeadSha))
        throw new Error("Branch synchronization requires exact local and published commits.");
      const owned = await this.matchOwned(workspace);
      if (!owned.prepared || !owned.branchOwned || !owned.branch || owned.cleaned || owned.launchPending)
        throw new Error("Only an idle owned issue branch can be synchronized.");
      if (owned.issueRebase && !owned.issueRebase.publication?.confirmed)
        throw new Error("Resume the unfinished rebase before synchronizing its branch.");
      if (owned.branchPublication && !owned.branchPublication.confirmed || owned.completedRewrite && !owned.completedRewrite.confirmed)
        throw new Error("Resume the saved publication intent before synchronizing its branch.");
      await this.assertQuiescent(owned);
      await this.assertCheckout(owned);
      await this.requireNoGitOperation(owned);
      const localHeadSha = await this.requireBranchHead(owned, signal);
      const alreadyPublished = localHeadSha === expectedRemoteHeadSha;
      const saved = owned.publishedSync;
      const recovering = alreadyPublished && saved?.expectedLocalHeadSha === expectedLocalHeadSha && saved.expectedRemoteHeadSha === expectedRemoteHeadSha;
      await this.verifyCleanHead(owned, alreadyPublished ? expectedRemoteHeadSha : expectedLocalHeadSha, signal);
      const access = await this.access(owned.expectedRepository, "worker", signal);
      if (access.cloneUrl !== owned.origin) throw new Error("Repository origin changed while the worker was running.");
      await this.runOwnedGit(owned, ["fetch", "--no-tags", "--no-recurse-submodules", access.cloneUrl,
        `+refs/heads/${owned.branch}:refs/cloudx/sync-published`], signal, access.authorization);
      const fetchedHead = (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", "refs/cloudx/sync-published^{commit}"], signal)).trim();
      if (fetchedHead !== expectedRemoteHeadSha)
        throw new Error("The published branch changed before synchronization. Refresh and sync again.");
      await this.verifyCleanHead(owned, localHeadSha, signal);
      await this.requireNoGitOperation(owned);
      if (!recovering) {
        if (!alreadyPublished) await this.requireNoIgnoredSyncCollision(owned, expectedLocalHeadSha, expectedRemoteHeadSha, signal);
        await this.runOwnedGit(owned, ["update-ref", "--no-deref", `refs/cloudx/before-sync/${expectedLocalHeadSha}`, expectedLocalHeadSha], signal);
        owned.publishedSync = { expectedLocalHeadSha, expectedRemoteHeadSha };
        await this.manifest(owned.id).write(owned);
        if (!alreadyPublished) await this.runOwnedGit(owned, ["reset", "--keep", expectedRemoteHeadSha], signal);
      }
      if (await this.publishedBranchHead(owned, access, signal) !== expectedRemoteHeadSha)
        throw new Error("The published branch changed during synchronization. Refresh and sync again.");
      await this.verifyCleanHead(owned, expectedRemoteHeadSha);
      await this.requireNoGitOperation(owned);
      await this.preserveContinuationHead(owned, expectedRemoteHeadSha, signal);
      owned.publishedSync!.confirmed = true;
      owned.branchPublication = { headSha: expectedRemoteHeadSha, confirmed: true };
      owned.baseUpdate = undefined;
      owned.issueRebase = undefined;
      await this.manifest(owned.id).write(owned);
      signal?.throwIfAborted();
    });
  }

  private async requireNoIgnoredSyncCollision(owned: OwnedWorkspace, previousHead: string, nextHead: string, signal?: AbortSignal): Promise<void> {
    const added = (await this.runGit(owned.worktreePath,
      ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", previousHead, nextHead], signal)).split("\0").filter(Boolean);
    const ignored = (await this.runGit(owned.worktreePath,
      ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], signal)).split("\0").filter(Boolean).map(entry => entry.replace(/\/$/u, ""));
    if (added.some(file => ignored.some(entry => file === entry || file.startsWith(`${entry}/`) || entry.startsWith(`${file}/`))))
      throw new Error("Ignored local files would be overwritten by the published branch. Move them before syncing.");
  }

  confirmCompletedMerge(id: string, repository: ForgeRepository, headSha: string, branch: string): Promise<void> {
    return this.serialize(id, "confirmCompletedMerge", undefined, async () => {
      const owned = await this.readOwned(id);
      if (!owned || !owned.cleaned || owned.gitPending || owned.launchPending || owned.cleanupHeadSha !== headSha ||
          owned.branch !== branch || owned.expectedRepository.provider !== repository.provider ||
          owned.expectedRepository.apiUrl !== repository.apiUrl || owned.expectedRepository.projectPath !== repository.projectPath)
        throw new Error("The completed merge has missing or conflicting owned workspace evidence.");
      if (owned.retainedWorkspace) {
        await this.assertCheckout(owned);
        await this.verifyHead(owned, headSha);
      }
      await this.assertQuiescent(owned);
    });
  }

  updateIssueBranch(
    workspace: ForgeWorkspace,
    expectedHeadSha: string,
    baseBranch: string,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.serialize(workspace.id, "updateIssueBranch", signal, async () => {
      signal?.throwIfAborted();
      if (!isCommitSha(expectedHeadSha)) throw new Error("Branch updates require an exact published head commit.");
      baseBranch = baseBranch.trim();
      if (!baseBranch || baseBranch.startsWith("-") || /[\r\n\0]/u.test(baseBranch))
        throw new Error("A valid target branch is required.");
      const owned = await this.matchOwned(workspace);
      if (!owned.prepared || !owned.branchOwned || !owned.branch || owned.cleaned)
        throw new Error("Only an owned issue branch can be updated from its target.");
      await this.assertQuiescent(owned);
      await this.assertCheckout(owned);
      const recovery = owned.issueRebase;
      if (recovery && !recovery.publication?.confirmed) {
        if (recovery.expectedHeadSha !== expectedHeadSha || recovery.baseBranch !== baseBranch)
          throw new Error("Resume the unfinished rebase before updating its branch again.");
        await this.verifyRebaseRecovery(owned, recovery, signal);
        throw new ForgeBranchConflictError(recovery.targetHeadSha);
      }
      await this.requireNoGitOperation(owned);
      await this.runGit(owned.worktreePath, ["check-ref-format", "--branch", baseBranch], signal);
      const previous = owned.baseUpdate;
      const sameUpdate = previous?.expectedHeadSha === expectedHeadSha && previous.baseBranch === baseBranch;
      if (sameUpdate && previous.headSha && previous.headSha !== expectedHeadSha) {
        await this.verifyPublicationHead(owned, previous.headSha, signal);
        return previous.headSha;
      }
      if (previous && !previous.headSha && !sameUpdate)
        throw new Error("A previous branch update is unfinished. Inspect it before starting another update.");
      if (previous && !previous.headSha && await this.requireBranchHead(owned, signal) !== expectedHeadSha)
        throw new ForgeHandoffError("The local branch changed before its update result was recorded. Resume a recovery turn to inspect the retained work.");
      if (await this.requireBranchHead(owned, signal) !== expectedHeadSha)
        throw new ForgeHandoffError("The local branch contains unpublished work beyond the recorded published commit. A recovery turn must inspect it before updating the target.");
      await this.verifyPublicationHead(owned, expectedHeadSha, signal);
      const access = await this.access(owned.expectedRepository, "worker", signal);
      if (access.cloneUrl !== owned.origin)
        throw new Error("Repository origin changed while the worker was running.");
      const update: OwnedBaseUpdate = { expectedHeadSha, baseBranch };
      owned.baseUpdate = update;
      await this.manifest(owned.id).write(owned);
      await this.runOwnedGit(owned, [
        "fetch", "--no-tags", "--no-recurse-submodules", access.cloneUrl,
        `refs/heads/${baseBranch}:refs/cloudx/update-base`,
      ], signal, access.authorization);
      const targetHeadSha = (await this.runGit(owned.worktreePath,
        ["rev-parse", "--verify", "refs/cloudx/update-base^{commit}"], signal)).trim();
      if (!isCommitSha(targetHeadSha)) throw new Error("The fetched target branch has no valid commit.");
      update.targetHeadSha = targetHeadSha;
      await this.manifest(owned.id).write(owned);
      await this.requireNoGitOperation(owned);
      if (await this.isAncestor(owned, targetHeadSha, expectedHeadSha, signal)) {
        await this.verifyPublicationHead(owned, expectedHeadSha, signal);
        update.headSha = expectedHeadSha;
        await this.manifest(owned.id).write(owned);
        return expectedHeadSha;
      }
      await this.verifyBranchUpdateFiles(owned, expectedHeadSha, signal);
      try {
        await this.runGit(owned.worktreePath, ["merge-tree", "--write-tree", expectedHeadSha, targetHeadSha], signal);
      } catch (error) {
        signal?.throwIfAborted();
        if ((error as { code?: unknown }).code === 1) throw new ForgeBranchConflictError(targetHeadSha);
        throw error;
      }
      await this.verifyBranchUpdateFiles(owned, expectedHeadSha, signal);
      try {
        await this.runOwnedGit(owned, [
          "merge", "--no-ff", "--no-edit", "--no-stat", "--no-gpg-sign", "--no-autostash", "--no-overwrite-ignore",
          "-m", `FORGE: update from ${baseBranch}`, targetHeadSha,
        ], signal);
      } catch (error) {
        signal?.throwIfAborted();
        throw new ForgeHandoffError("The branch update needs a recovery turn. Its working files and any interrupted Git operation were preserved.", true);
      }
      const headSha = await this.requireBranchHead(owned);
      await this.requireNoGitOperation(owned);
      await this.verifyHead(owned, headSha);
      const handoff = this.publicationHandoff(owned);
      if (handoff?.headSha === expectedHeadSha) {
        const files = await this.workingFiles(owned);
        const evidence = await this.retainedEvidenceFiles(owned, handoff.retainedEvidencePaths ?? []);
        if (!samePaths(handoff.retainedPaths, files) || handoff.fingerprint !== await this.workingFingerprint(owned, publicationFiles(files, evidence)))
          throw new ForgeHandoffError("Retained files changed during the branch update. Resume with a message to inspect the preserved work.");
        handoff.headSha = headSha;
      } else if ((await this.workingFiles(owned)).length) {
        throw new ForgeHandoffError("Working files appeared during the branch update. Resume to inspect the preserved work.");
      }
      if (headSha === expectedHeadSha) {
        await this.runGit(owned.worktreePath, ["merge-base", "--is-ancestor", targetHeadSha, headSha]);
      } else {
        const parents = (await this.runGit(owned.worktreePath, ["rev-list", "--parents", "-n", "1", headSha])).trim();
        if (parents !== `${headSha} ${expectedHeadSha} ${targetHeadSha}`)
          throw new Error("The branch update result does not match its recorded source and target. Local work was preserved.");
      }
      update.headSha = headSha;
      await this.manifest(owned.id).write(owned);
      signal?.throwIfAborted();
      return headSha;
    });
  }

  prepareIssueRebase(
    workspace: ForgeWorkspace,
    expectedHeadSha: string,
    baseBranch: string,
    signal?: AbortSignal,
    saved?: { originalHeadSha: string; targetHeadSha: string },
  ): Promise<{ targetHeadSha: string; originalHeadSha: string }> {
    return this.serialize(workspace.id, "prepareIssueRebase", signal, async () => {
      signal?.throwIfAborted();
      if (!isCommitSha(expectedHeadSha)) throw new Error("Rebase recovery requires the exact published commit.");
      baseBranch = baseBranch.trim();
      const owned = await this.matchOwned(workspace);
      if (!owned.prepared || !owned.branchOwned || !owned.branch || owned.cleaned)
        throw new Error("Only an owned issue branch can be rebased.");
      await this.assertQuiescent(owned);
      await this.assertCheckout(owned);
      await this.runGit(owned.worktreePath, ["check-ref-format", "--branch", baseBranch], signal);
      const previous = owned.issueRebase;
      if (saved && (!previous || previous.expectedHeadSha !== expectedHeadSha || previous.baseBranch !== baseBranch ||
          previous.originalHeadSha !== saved.originalHeadSha || previous.targetHeadSha !== saved.targetHeadSha))
        throw new Error("The saved rebase does not match the existing owned recovery checkpoint. Inspect the retained work before resuming.");
      if (previous?.expectedHeadSha === expectedHeadSha && previous.baseBranch === baseBranch) {
        await this.verifyRebaseRecovery(owned, previous, signal);
        return { targetHeadSha: previous.targetHeadSha, originalHeadSha: previous.originalHeadSha };
      }
      if (previous && !previous.publication?.confirmed)
        throw new Error("A previous rebase recovery is unfinished. Resume its preserved work before starting another.");
      await this.requireNoGitOperation(owned);
      const originalHeadSha = await this.requireBranchHead(owned, signal);
      await this.runGit(owned.worktreePath, ["merge-base", "--is-ancestor", expectedHeadSha, originalHeadSha], signal);
      const access = await this.workerAccess(owned, signal);
      if (await this.publishedBranchHead(owned, access, signal) !== expectedHeadSha)
        throw new Error("The published branch changed before rebase recovery. Refresh it before resuming; local work was preserved.");
      const update = owned.baseUpdate;
      let targetHeadSha = update?.expectedHeadSha === expectedHeadSha && update.baseBranch === baseBranch && !update.headSha
        ? update.targetHeadSha : undefined;
      if (!targetHeadSha) {
        await this.runOwnedGit(owned, ["fetch", "--no-tags", "--no-recurse-submodules", access.cloneUrl,
          `+refs/heads/${baseBranch}:refs/cloudx/rebase-target`], signal, access.authorization);
        targetHeadSha = (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", "refs/cloudx/rebase-target^{commit}"], signal)).trim();
      }
      if (!isCommitSha(targetHeadSha)) throw new Error("The rebase target is not an exact commit.");
      if (await this.isAncestor(owned, targetHeadSha, originalHeadSha, signal))
        throw new Error("The fetched target is already included in the issue branch. Refresh the stale conflict status before starting another rebase.");
      await this.requireNoGitOperation(owned);
      if (await this.requireBranchHead(owned, signal) !== originalHeadSha)
        throw new Error("The local branch changed during rebase preparation. Local work was preserved.");
      await this.runOwnedGit(owned, ["update-ref", "--no-deref", `refs/cloudx/before-rebase/${originalHeadSha}`, originalHeadSha], signal);
      await this.runOwnedGit(owned, ["update-ref", "--no-deref", `refs/cloudx/rebase-targets/${targetHeadSha}`, targetHeadSha], signal);
      owned.issueRebase = { expectedHeadSha, originalHeadSha, targetHeadSha, baseBranch };
      await this.manifest(owned.id).write(owned);
      signal?.throwIfAborted();
      return { targetHeadSha, originalHeadSha };
    });
  }

  completeIssueRebase(
    workspace: ForgeWorkspace,
    comparison: { expectedHeadSha: string; targetHeadSha: string },
    signal?: AbortSignal,
  ): Promise<string> {
    return this.serialize(workspace.id, "completeIssueRebase", signal, async () => {
      signal?.throwIfAborted();
      const owned = await this.matchOwned(workspace);
      const rebase = owned.issueRebase;
      if (!owned.prepared || !owned.branchOwned || owned.cleaned || !rebase ||
        rebase.expectedHeadSha !== comparison.expectedHeadSha || rebase.targetHeadSha !== comparison.targetHeadSha)
        throw new Error("The completed rebase does not match its owned recovery record.");
      await this.assertQuiescent(owned);
      await this.assertCheckout(owned);
      await this.requireNoGitOperation(owned);
      const headSha = await this.requireBranchHead(owned, signal);
      await this.verifyPublicationHead(owned, headSha, signal);
      await this.runGit(owned.worktreePath, ["merge-base", "--is-ancestor", rebase.targetHeadSha, headSha], signal);
      if (await this.isAncestor(owned, rebase.originalHeadSha, headSha, signal))
        throw new Error("The coding worker has not rebased the original issue commits onto the target. The retained branch still contains its original head.");
      if (rebase.headSha && rebase.headSha !== headSha)
        throw new Error("The completed rebase head changed after it was recorded. Local work was preserved.");
      rebase.headSha = headSha;
      await this.manifest(owned.id).write(owned);
      signal?.throwIfAborted();
      return headSha;
    });
  }

  private async isAncestor(owned: OwnedWorkspace, ancestor: string, head: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.runGit(owned.worktreePath, ["merge-base", "--is-ancestor", ancestor, head], signal);
      return true;
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as { code?: unknown }).code === 1) return false;
      throw error;
    }
  }

  private async verifyRebaseRecovery(owned: OwnedWorkspace, rebase: OwnedIssueRebase, signal?: AbortSignal): Promise<void> {
    for (const [ref, headSha] of [
      [`refs/cloudx/before-rebase/${rebase.originalHeadSha}`, rebase.originalHeadSha],
      [`refs/cloudx/rebase-targets/${rebase.targetHeadSha}`, rebase.targetHeadSha],
    ]) {
      const saved = (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", `${ref}^{commit}`], signal)).trim();
      if (saved !== headSha) throw new Error("The saved rebase recovery ref changed. Inspect the retained checkpoint before resuming.");
    }
    const directory = path.join(owned.worktreePath, ".git", "rebase-merge");
    const running = await optionalIdentity(directory);
    if (!running) {
      await this.requireNoGitOperation(owned);
      await this.requireBranchHead(owned, signal);
      return;
    }
    await requireSafeDirectory(this.dependencies.dataDir, directory, { create: false, label: "Owned rebase state" });
    const branch = await this.readRebaseValue(directory, "head-name");
    const target = await this.readRebaseValue(directory, "onto");
    const original = await this.readRebaseValue(directory, "orig-head");
    if (branch !== `refs/heads/${owned.branch}` || target !== rebase.targetHeadSha || !isCommitSha(original))
      throw new Error("The interrupted rebase does not match its owned branch and target. Local work was preserved.");
    await this.runGit(owned.worktreePath, ["merge-base", "--is-ancestor", rebase.originalHeadSha, original], signal);
    await this.requireNoGitOperation(owned, { ownedRebase: true });
  }

  private async readRebaseValue(directory: string, name: string): Promise<string> {
    const handle = await fs.open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 1024) throw new Error("The owned rebase metadata is invalid.");
      const data = Buffer.alloc(1025);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      if (bytesRead > 1024) throw new Error("The owned rebase metadata changed while reading.");
      return data.subarray(0, bytesRead).toString("utf8").trim();
    } finally { await handle.close(); }
  }

  private async workerAccess(owned: OwnedWorkspace, signal?: AbortSignal) {
    const access = await this.access(owned.expectedRepository, "worker", signal);
    if (access.cloneUrl !== owned.origin) throw new Error("Repository origin changed while the worker was running.");
    return access;
  }

  private async publishedBranchHead(owned: OwnedWorkspace, access: { cloneUrl: string; authorization: string }, signal?: AbortSignal): Promise<string> {
    const headSha = await this.publishedBranchHeadOrMissing(owned, access, signal);
    if (!headSha) throw new Error("The published issue branch is missing or its exact head cannot be confirmed.");
    return headSha;
  }

  private async publishedBranchHeadOrMissing(owned: OwnedWorkspace, access: { cloneUrl: string; authorization: string }, signal?: AbortSignal): Promise<string | undefined> {
    const output = (await this.runGit(owned.worktreePath, ["ls-remote", "--refs", access.cloneUrl, `refs/heads/${owned.branch}`], signal,
      this.gitAuthorization(owned, access.authorization))).trim().split(/\s+/u);
    if (output.length === 1 && !output[0]) return undefined;
    if (output.length !== 2 || !isCommitSha(output[0]) || output[1] !== `refs/heads/${owned.branch}`)
      throw new Error("The published issue branch is missing or its exact head cannot be confirmed.");
    return output[0];
  }

  private async reconcilePendingBranchPush(owned: OwnedWorkspace, signal?: AbortSignal): Promise<void> {
    await this.assertQuiescent(owned);
    const idle = { ...owned, gitPending: false };
    await this.assertCheckout(idle);
    const publication = owned.branchPublication;
    if (!publication || publication.confirmed) throw new Error("The interrupted Git operation has no pending publication intent.");
    await this.verifyPublicationHead(idle, publication.headSha, signal);
    const access = await this.workerAccess(owned, signal);
    if (await this.publishedBranchHeadOrMissing(owned, access, signal) !== publication.headSha)
      throw new Error("The interrupted publication remains uncertain. Confirm the previous Git process has stopped and inspect the remote branch before resuming; local work was preserved.");
    publication.confirmed = true;
    owned.gitPending = false;
    await this.settleRecoveredBaseUpdate(owned, publication.headSha, signal);
    await this.manifest(owned.id).write(owned);
  }

  private async reconcilePendingCompletedRewritePush(owned: OwnedWorkspace, signal?: AbortSignal): Promise<void> {
    const rewrite = owned.completedRewrite;
    if (!rewrite || rewrite.confirmed)
      throw new Error("The interrupted Git operation has no pending completed rewrite intent.");
    const continuation = { repository: { ...owned.expectedRepository }, branch: owned.branch,
      attemptId: rewrite.attemptId, previousHeadSha: rewrite.previousHeadSha };
    this.requireCompletedRewritePublication(owned, continuation, rewrite.headSha);
    const idle = { ...owned, gitPending: false };
    await this.verifyCompletedRewriteWorkspace(idle, rewrite.headSha, signal);
    const access = await this.workerAccess(owned, signal);
    const remoteHead = await this.publishedBranchHead(owned, access, signal);
    if (remoteHead !== rewrite.headSha && remoteHead !== rewrite.previousHeadSha)
      throw new Error("The published branch changed during interrupted completed rewrite recovery. Its exact source lease and local work were preserved.");
    if (remoteHead === rewrite.previousHeadSha && !rewrite.dispatch)
      throw new Error("The interrupted completed rewrite publication remains uncertain. Its previous Git execution has no durable completion proof; local work was preserved.");
    // Even an already delivered push must not release a live supervised dispatch.
    if (rewrite.dispatch) await this.assertCompletedRewriteDispatchEnded(rewrite.dispatch);
    await this.verifyCompletedRewriteWorkspace(idle, rewrite.headSha, signal);
    if (await this.publishedBranchHead(owned, access, signal) !== remoteHead)
      throw new Error("The published branch changed while interrupted rewrite execution was reconciled. Local work was preserved.");
    owned.gitPending = false;
    const dispatch = rewrite.dispatch;
    delete rewrite.dispatch;
    if (remoteHead === rewrite.headSha) await this.confirmCompletedRewrite(owned, continuation, rewrite.headSha, signal);
    else await this.manifest(owned.id).write(owned);
    if (dispatch) await this.executions.remove(dispatch.execution);
  }

  private async assertCompletedRewriteDispatchEnded(dispatch: OwnedRewriteDispatch): Promise<void> {
    if (dispatch.phase === "dispatched") return this.executions.assertEnded(dispatch.execution);
    await this.assertIdentity(dispatch.execution.receiptDirectory);
    const environment = await executionEnvironment();
    if (dispatch.owner.bootId !== environment.bootId) return;
    if (dispatch.owner.pidNamespace === environment.pidNamespace) {
      const current = await gitOwnerIdentity(dispatch.owner.pid);
      // A dead exact owner cannot release a gate still durably marked prepared.
      if (current?.started !== dispatch.owner.started || current.state === "Z") return;
    }
    await this.executions.assertEnded(dispatch.execution);
  }

  private async runCompletedRewriteGit(owned: OwnedWorkspace, args: string[], signal: AbortSignal | undefined, authorization: string): Promise<string> {
    if (this.dependencies.git) return this.runOwnedGit(owned, args, signal, authorization);
    const owner = await gitOwnerIdentity(process.pid);
    if (!owner) throw new Error("Completed rewrite dispatch requires an exact Linux process identity.");
    const execution = await this.executions.prepare();
    const dispatch: OwnedRewriteDispatch = {
      owner: { ...await executionEnvironment(), pid: process.pid, started: owner.started }, execution, phase: "prepared",
    };
    owned.completedRewrite!.dispatch = dispatch;
    owned.gitPending = true;
    await this.manifest(owned.id).write(owned);
    const supervision: GitSupervision = {
      execution,
      release: async () => {
        dispatch.phase = "dispatched";
        await this.manifest(owned.id).write(owned);
      },
    };
    try {
      return await this.runGit(owned.worktreePath, args, signal, this.gitAuthorization(owned, authorization), "https", supervision);
    } finally {
      if (supervision.launched) await this.executions.assertEnded(execution);
      owned.gitPending = false;
      delete owned.completedRewrite!.dispatch;
      await this.manifest(owned.id).write(owned);
      await this.executions.remove(execution);
    }
  }

  private async settleRecoveredBaseUpdate(owned: OwnedWorkspace, headSha: string, signal?: AbortSignal): Promise<void> {
    const update = owned.baseUpdate;
    if (!update || update.headSha || update.expectedHeadSha === headSha ||
        this.publicationHandoff(owned)?.headSha !== headSha ||
        !owned.branchPublication?.confirmed || owned.branchPublication.headSha !== headSha ||
        owned.issueRebase && !owned.issueRebase.publication?.confirmed)
      return;
    if (await this.isAncestor(owned, update.expectedHeadSha, headSha, signal))
      owned.baseUpdate = undefined;
  }

  private async reconcilePendingRebasePush(owned: OwnedWorkspace, signal?: AbortSignal): Promise<void> {
    await this.assertQuiescent(owned);
    await this.assertCheckout({ ...owned, gitPending: false });
    const publication = owned.issueRebase?.publication;
    if (!publication || publication.confirmed) throw new Error("The interrupted Git operation has no pending publication intent.");
    const access = await this.workerAccess(owned, signal);
    if (await this.publishedBranchHead(owned, access, signal) !== publication.headSha)
      throw new Error("The interrupted rebase publication remains uncertain. Confirm the previous Git process has stopped and inspect the remote branch before resuming; local work was preserved.");
    await this.preserveContinuationHead(owned, publication.headSha, signal);
    publication.confirmed = true;
    owned.branchPublication = { headSha: publication.headSha, confirmed: true };
    owned.gitPending = false;
    owned.baseUpdate = undefined;
    await this.manifest(owned.id).write(owned);
  }

  private async publishRebasedBranch(owned: OwnedWorkspace, expectedHeadSha: string | undefined, expectedRemoteHeadSha: string, signal?: AbortSignal): Promise<string> {
    const rebase = owned.issueRebase;
    if (!owned.branchOwned || owned.cleaned || !isCommitSha(expectedHeadSha) || !isCommitSha(expectedRemoteHeadSha) ||
      !rebase || rebase.headSha !== expectedHeadSha || rebase.expectedHeadSha !== expectedRemoteHeadSha)
      throw new Error("Lease-protected publication requires the recorded completed rebase and exact previously published commit.");
    if (owned.gitPending) await this.reconcilePendingRebasePush(owned, signal);
    await this.assertQuiescent(owned);
    await this.assertCheckout(owned);
    await this.requireNoGitOperation(owned);
    await this.verifyPublicationHead(owned, expectedHeadSha, signal);
    const access = await this.workerAccess(owned, signal);
    const remoteHead = await this.publishedBranchHead(owned, access, signal);
    const publication = rebase.publication;
    if (publication && remoteHead === expectedHeadSha) {
      await this.verifyPublicationHead(owned, expectedHeadSha, signal);
      await this.preserveContinuationHead(owned, expectedHeadSha, signal);
      if (!publication.confirmed) owned.baseUpdate = undefined;
      publication.confirmed = true;
      owned.branchPublication = { headSha: expectedHeadSha, confirmed: true };
      await this.manifest(owned.id).write(owned);
      return expectedHeadSha;
    }
    if (remoteHead !== expectedRemoteHeadSha || publication?.confirmed)
      throw new Error("The published branch changed during rebase recovery. The exact-head lease was rejected; concurrent remote work was preserved.");
    await this.verifyPublicationHead(owned, expectedHeadSha, signal);
    await this.preserveContinuationHead(owned, expectedHeadSha, signal);
    rebase.publication = { headSha: expectedHeadSha, expectedRemoteHeadSha, confirmed: false };
    await this.manifest(owned.id).write(owned);
    await this.runOwnedGit(owned, ["push", `--force-with-lease=refs/heads/${owned.branch}:${expectedRemoteHeadSha}`,
      access.cloneUrl, `${expectedHeadSha}:refs/heads/${owned.branch}`], signal, access.authorization);
    if (await this.publishedBranchHead(owned, access, signal) !== expectedHeadSha)
      throw new Error("The rewritten published head could not be confirmed. Its publication intent and local work were preserved.");
    await this.verifyPublicationHead(owned, expectedHeadSha, signal);
    rebase.publication.confirmed = true;
    owned.branchPublication = { headSha: expectedHeadSha, confirmed: true };
    owned.baseUpdate = undefined;
    await this.manifest(owned.id).write(owned);
    signal?.throwIfAborted();
    return expectedHeadSha;
  }

  private async requireNoGitOperation(owned: OwnedWorkspace, { ownedMerge = false, ownedRebase = false } = {}): Promise<void> {
    const names = ["MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "index.lock", "HEAD.lock"];
    for (const name of names) {
      if (ownedMerge && name === "MERGE_HEAD" || ownedRebase && ["rebase-merge", "MERGE_HEAD", "CHERRY_PICK_HEAD"].includes(name)) continue;
      try {
        await fs.lstat(path.join(owned.worktreePath, ".git", name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      throw new ForgeHandoffError("A Git operation is already in progress. Inspect the owned checkout before updating its branch.");
    }
  }

  inspectWorkspaceCleanup(id: string): Promise<{ path: string; discardPending?: true }> {
    return this.serialize(id, "inspectWorkspaceCleanup", undefined, async () => {
      const owned = await this.readOwned(id);
      await this.assertQuiescent(owned);
      await this.requireSettledWorkspaceOperations(owned);
      if (owned.cleanupDiscardPending) {
        if (await optionalIdentity(owned.worktreePath)) await this.assertIdentity(owned.worktree);
      } else if (!(owned.cleaned && !owned.retainedWorkspace) || await optionalIdentity(owned.worktreePath)) {
        await this.assertCheckout(owned);
        await this.requireNoGitOperation(owned);
      }
      return { path: owned.worktreePath, discardPending: owned.cleanupDiscardPending };
    });
  }

  discardWorkspace(id: string, remove: (directory: string, markDeleting: () => Promise<void>) => Promise<void>): Promise<void> {
    return this.serialize(id, "discardWorkspace", undefined, async () => {
      const owned = await this.readOwned(id);
      await this.assertQuiescent(owned);
      await this.requireSettledWorkspaceOperations(owned);
      if (await optionalIdentity(owned.worktreePath)) {
        if (owned.cleanupDiscardPending) await this.assertIdentity(owned.worktree);
        else {
          await this.assertCheckout(owned);
          await this.requireNoGitOperation(owned);
        }
        await remove(owned.worktreePath, async () => {
          owned.cleanupDiscardPending = true;
          owned.baseUpdate = undefined;
          owned.issueRebase = undefined;
          owned.publishedSync = undefined;
          await this.manifest(id).write(owned);
        });
      } else if (!owned.cleanupDiscardPending && !(owned.cleaned && !owned.retainedWorkspace)) {
        throw new Error("The checkout disappeared without a recorded cleanup; ownership was preserved.");
      }
      owned.cleaned = true;
      owned.retainedWorkspace = undefined;
      owned.cleanupDiscardPending = undefined;
      await this.manifest(id).write(owned);
    });
  }

  private async requireSettledWorkspaceOperations(owned: OwnedWorkspace): Promise<void> {
    if (owned.launchPending || owned.gitPending ||
        owned.baseUpdate && !owned.baseUpdate.headSha ||
        owned.issueRebase && !owned.issueRebase.publication?.confirmed ||
        owned.branchPublication && !owned.branchPublication.confirmed &&
          !(owned.completedRewrite?.retired && owned.completedRewrite.headSha === owned.branchPublication.headSha) ||
        owned.completedRewrite && !owned.completedRewrite.confirmed && !owned.completedRewrite.retired)
      throw new Error("An unfinished workspace operation still needs this checkout.");
    if (owned.publishedSync && !owned.publishedSync.confirmed) {
      await this.assertCheckout(owned);
      await this.requireNoGitOperation(owned);
      if (await this.requireBranchHead(owned) !== owned.publishedSync.expectedRemoteHeadSha)
        throw new Error("An unfinished workspace synchronization still needs this checkout.");
    }
  }

  createDiagnosticSnapshot(workspace: ForgeWorkspace, attemptId: string, input: ForgeDiagnosticSnapshotInput): Promise<ForgeDiagnosticSnapshotResult> {
    const signal = AbortSignal.timeout(60_000);
    return this.serialize(workspace.id, "diagnostic snapshot", signal, async () => {
      safeId(attemptId);
      validateForgeDiagnosticSnapshotInput(input);
      const owned = await this.matchOwned(workspace);
      await this.assertCheckout(owned);
      if (!owned.prepared || owned.cleaned || owned.cleanupRemoval || !owned.gitDirectory)
        throw new Error("Diagnostic copies require an active prepared checkout.");
      if ((owned.diagnosticSnapshots?.length ?? 0) >= 100) throw new Error("This checkout reached its diagnostic snapshot limit.");
      const snapshot = await new ForgeDiagnosticSnapshots().create(owned.worktree, owned.gitDirectory, owned.origin,
        owned.id, attemptId, input, args => this.runGit(owned.worktreePath, args, signal), async snapshot => {
          owned.diagnosticSnapshots ??= [];
          if (!owned.diagnosticSnapshots.includes(snapshot)) owned.diagnosticSnapshots.push(snapshot);
          await writeEvidenceReceipt(this.manifest(owned.id), owned);
        }, signal);
      return { path: snapshot.path, kind: snapshot.kind, retentionPolicy: snapshot.retentionPolicy };
    });
  }

  cleanup(workspace: ForgeWorkspace, signal?: AbortSignal): Promise<ForgeRetainedWorkspace | void> {
    return this.serialize(workspace.id, "cleanup", signal, async () => {
      const owned = await this.matchOwned(workspace);
      if (owned.launchPending)
        throw new Error("A worker launch is unresolved; cleanup is blocked.");
      await this.assertCleanupQuiescent(owned);
      if (workspace.retainedPaths && !isRetainedPaths(workspace.retainedPaths))
        throw new Error("Invalid explicit retention paths; local files were preserved.");
      owned.explicitRetainedPaths = publicationFiles(owned.explicitRetainedPaths ?? [], [
        ...workspace.retainedPaths ?? [], ...this.publicationHandoff(owned)?.retainedEvidencePaths ?? [],
      ]);
      if (workspace.retireEvidence) {
        const retirement = workspace.retireEvidence;
        safeId(retirement.attemptId);
        if (!isCommitSha(retirement.commitSha) || !isRetainedEvidencePaths(retirement.paths) ||
          owned.branchOwned && retirement.commitSha !== workspace.expectedHeadSha)
          throw new Error("Checkout evidence retirement requires the authoritative completed commit and attempt.");
        owned.evidenceRetirement = retirement;
        await this.manifest(owned.id).write(owned);
      }
      if (workspace.issueClosed || owned.evidenceRetirement) {
        owned.snapshotRetirement = true;
        await writeEvidenceReceipt(this.manifest(owned.id), owned);
      }
      if (owned.branchOwned && !owned.cleanupRemoval && (!owned.cleaned || owned.retainedWorkspace)) {
        if (!workspace.expectedHeadSha && !workspace.issueClosed)
          throw new Error("Issue cleanup requires the published head commit.");
        if (await optionalIdentity(owned.worktreePath)) {
          await this.assertCheckout(owned);
          const headSha = await this.requireBranchHead(owned, signal);
          if (workspace.issueClosed && headSha !== (workspace.expectedHeadSha ?? owned.baseCommit)) {
            await this.assertCheckout(owned);
            await this.requireNoGitOperation(owned);
            await this.retireDiagnosticSnapshots(owned, signal);
            const retainedPaths = [...new Set([".git", ...await this.filesRequiringRetention(owned, signal, owned.explicitRetainedPaths)])].sort();
            owned.retainedWorkspace = { worktreePath: owned.worktreePath, retainedPaths,
              reason: "The assigned issue closed before these commits were published. Recover the unpublished Git history before discarding this checkout." };
            owned.cleaned = true;
            if (owned.completedRewrite && !owned.completedRewrite.confirmed) owned.completedRewrite.retired = true;
            await this.manifest(owned.id).write(owned);
            return owned.retainedWorkspace;
          }
          if (workspace.expectedHeadSha) await this.verifyHead(owned, workspace.expectedHeadSha, signal);
        }
        else if (!owned.cleaned && owned.cleanupHeadSha !== workspace.expectedHeadSha)
          throw new Error(
            "Owned checkout disappeared before cleanup; ownership was preserved.",
          );
      }
      return this.cleanupOwned(owned, signal, workspace.expectedHeadSha ?? (workspace.issueClosed ? owned.baseCommit : undefined), owned.explicitRetainedPaths);
    });
  }

  verifyPublishedWorkspace(
    workspace: ForgeWorkspace,
    expectedHeadSha: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.serialize(workspace.id, "verifyPublishedWorkspace", signal, async () => {
      const owned = await this.matchOwned(workspace);
      if (owned.cleaned || !owned.branchOwned)
        throw new Error(
          "The published issue workspace is no longer available.",
        );
      await this.assertQuiescent(owned);
      await this.verifyPublicationHead(owned, expectedHeadSha, signal);
    });
  }

  verifyPublicationBranch(
    workspace: ForgeWorkspace,
    expectedHeadSha: string,
    expectedRepository: ForgeRepository,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.serialize(workspace.id, "verifyPublicationBranch", signal, async () => {
      signal?.throwIfAborted();
      const owned = await this.matchOwned(workspace);
      if (owned.expectedRepository.provider !== expectedRepository.provider ||
          owned.expectedRepository.apiUrl !== expectedRepository.apiUrl ||
          owned.expectedRepository.projectPath !== expectedRepository.projectPath)
        throw new Error("Publication recovery repository does not match the owned workspace.");
      if (!owned.prepared || !owned.branchOwned || !owned.branch || owned.cleaned || owned.role !== "worker")
        throw new Error("The published issue workspace is no longer available.");
      if (this.publicationHandoff(owned)?.headSha !== expectedHeadSha ||
          !owned.branchPublication?.confirmed || owned.branchPublication.headSha !== expectedHeadSha)
        throw new Error("Publication recovery requires the exact saved handoff and confirmed published commit.");
      await this.assertQuiescent(owned);
      await this.verifyPublicationHead(owned, expectedHeadSha, signal);
      const access = await this.workerAccess(owned, signal);
      if (await this.publishedBranchHead(owned, access, signal) !== expectedHeadSha)
        throw new Error("The published branch changed after completion. Publication recovery is blocked; local work was preserved.");
      await this.verifyPublicationHead(owned, expectedHeadSha, signal);
      signal?.throwIfAborted();
    });
  }

  withCiAdmissionLease<T>(
    workspace: ForgeWorkspace,
    expectedHeadSha: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.serialize(workspace.id, "withCiAdmissionLease", undefined, async () => {
      await this.verifyCiAdmissionSource(workspace, expectedHeadSha);
      try {
        return await operation();
      } finally {
        await this.verifyCiAdmissionSource(workspace, expectedHeadSha);
      }
    });
  }

  private async verifyCiAdmissionSource(workspace: ForgeWorkspace, expectedHeadSha: string): Promise<void> {
    const owned = await this.matchOwned(workspace);
    if (!owned.prepared || !owned.branchOwned || !owned.branch || owned.cleaned || owned.role !== "worker")
      throw new Error("CI admission recovery requires an owned issue checkout.");
    await this.assertQuiescent(owned);
    await this.verifyHead(owned, expectedHeadSha);
    await this.requireNoGitOperation(owned);
    const access = await this.workerAccess(owned);
    if (await this.publishedBranchHead(owned, access) !== expectedHeadSha)
      throw new Error("The published branch changed during CI admission recovery. Local work was preserved.");
    await this.assertQuiescent(owned);
    await this.verifyHead(owned, expectedHeadSha);
    await this.requireNoGitOperation(owned);
  }

  private async verifyHead(
    owned: OwnedWorkspace,
    expectedHeadSha: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.assertCheckout(owned);
    if (
      !/^[a-f0-9]{40,64}$/iu.test(expectedHeadSha) ||
      (await this.requireBranchHead(owned, signal)) !== expectedHeadSha
    )
      throw new Error(
        "Worker head differs from the published commit; local changes were preserved.",
      );
  }

  private publicationHandoff(owned: OwnedWorkspace): OwnedPublicationHandoff | undefined {
    return owned.publicationAttemptId ? owned.publicationHandoffs?.[owned.publicationAttemptId] : undefined;
  }

  private async verifyPublicationHead(owned: OwnedWorkspace, expectedHeadSha: string, signal?: AbortSignal, publicationNotStarted = false): Promise<void> {
    await this.verifyHead(owned, expectedHeadSha, signal);
    try {
      await this.requireNoGitOperation(owned);
      await this.verifyBatchSubsetScope(owned, expectedHeadSha, signal);
      const files = await this.workingFiles(owned, signal);
      const handoff = this.publicationHandoff(owned);
      if (handoff?.headSha === expectedHeadSha) {
        const evidence = await this.retainedEvidenceFiles(owned, handoff.retainedEvidencePaths ?? [], signal);
        if (!samePaths(handoff.retainedPaths, files) || handoff.fingerprint !== await this.workingFingerprint(owned, publicationFiles(files, evidence), signal))
          throw new ForgeHandoffError("Retained working files changed after the publication handoff.");
      } else if (files.length) {
        throw new ForgeHandoffError("Remaining working files need an explicit publication handoff for this commit.");
      }
    } catch (error) {
      if (!(error instanceof ForgeHandoffError)) throw error;
      const recovery = publicationNotStarted
        ? "Use Continue with message to finish implementation or declare the retained paths in a new completion report."
        : `Use Resume or Resume with message to inspect the preserved files in ${owned.worktreePath} and prepare a fresh handoff.`;
      throw new ForgeHandoffError(`${error.message} Local files were preserved. ${recovery}`, publicationNotStarted);
    }
  }

  private async verifyBatchSubsetScope(owned: OwnedWorkspace, headSha: string, signal?: AbortSignal): Promise<void> {
    const scope = owned.batchSubset;
    if (!scope) return;
    const commits = (await this.runGit(owned.worktreePath, ["rev-list", "--max-count=1001", `${scope.baseSha}..${headSha}`, "--"], signal,
      { GIT_NO_REPLACE_OBJECTS: "1" })).trim().split("\n").filter(Boolean);
    if (commits.length > 1000) throw new ForgeHandoffError("The selected subset exceeds the bounded 1000 commit recovery history.");
    if (commits.some(sha => scope.excludedCommits.includes(sha)))
      throw new ForgeHandoffError("The subset contains deferred batch commits. Keep deferred implementation in its retained worker.");
    if (!scope.excludedPaths.length) return;
    for (const sha of commits) {
      const paths = (await this.runGit(owned.worktreePath, ["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-m", "--root", "-z", sha, "--"], signal,
        { GIT_NO_REPLACE_OBJECTS: "1" })).split("\0").filter(Boolean);
      const excluded = paths.find(file => scope.excludedPaths.some(deferred => pathsOverlap(file, deferred)));
      if (excluded) throw new ForgeHandoffError(`The subset changes deferred path ${JSON.stringify(excluded)}. Keep deferred implementation in its retained worker.`);
    }
  }

  private async verifyBranchUpdateFiles(owned: OwnedWorkspace, expectedHeadSha: string, signal?: AbortSignal): Promise<void> {
    await this.verifyPublicationHead(owned, expectedHeadSha, signal);
    const status = await this.runGit(owned.worktreePath, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], signal);
    if (status.split("\0").some(entry => entry && !entry.startsWith("?? ")))
      throw new ForgeHandoffError("Retained tracked edits need a coding recovery turn before updating the branch. All files and the index are preserved.", true);
  }

  private async verifyCleanHead(owned: OwnedWorkspace, expectedHeadSha: string, signal?: AbortSignal): Promise<void> {
    await this.verifyHead(owned, expectedHeadSha, signal);
    if ((await this.workingFiles(owned, signal)).length)
      throw new ForgeHandoffError(`The retained checkout at ${owned.worktreePath} has working files that prevent changing its branch. Recover them manually before updating or synchronizing the branch.`);
  }

  private async workingFiles(owned: OwnedWorkspace, signal?: AbortSignal, includeIgnored = false): Promise<string[]> {
    const status = await this.runGit(owned.worktreePath, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all",
      ...(includeIgnored ? ["--ignored=matching"] : [])], signal);
    const files = status.split("\0").filter(Boolean).map(entry => entry.slice(3).replace(/\/$/u, "")).sort();
    if (!isRetainedPaths(files)) throw new Error("Git returned an invalid working file inventory. Local files were preserved.");
    return files;
  }

  private async retainedEvidenceFiles(owned: OwnedWorkspace, evidence: string[], signal?: AbortSignal, validateBounds = true): Promise<string[]> {
    if (!isRetainedEvidencePaths(evidence)) throw new ForgeHandoffError("Ignored evidence paths must be unique repository-relative paths without Git metadata.");
    if (!evidence.length) return [];
    const ignored = (await this.runGit(owned.worktreePath, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], signal))
      .split("\0").filter(entry => entry.startsWith("!! ")).map(entry => entry.slice(3).replace(/\/$/u, ""));
    for (const file of evidence) {
      signal?.throwIfAborted();
      if (!ignored.some(parent => parent === file || file.startsWith(`${parent}/`)) ||
        (await this.runGit(owned.worktreePath, ["ls-files", "-z", "--", file], signal)).length)
        throw new ForgeHandoffError(`Retained evidence ${JSON.stringify(file)} must be ignored by Git and exist in this checkout.`);
      const absolute = path.join(owned.worktreePath, file);
      try {
        if (!await requireSafeDirectory(owned.worktreePath, path.dirname(absolute), { create: false, label: "Ignored evidence parent" }))
          throw new Error("The parent does not exist.");
        const stat = await fs.lstat(absolute);
        if (!stat.isFile() && !stat.isDirectory()) throw new Error("Expected a regular file or directory.");
      } catch {
        throw new ForgeHandoffError(`Retained evidence ${JSON.stringify(file)} must be an existing regular file or directory without symbolic-link parents.`);
      }
    }
    if (evidence.length && validateBounds) {
      try { await new ForgeCheckoutEvidence(this.dependencies.dataDir).planSelection(owned.worktree, evidence, signal); }
      catch (error) { throw new ForgeHandoffError(`Invalid ignored evidence selection: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return [...evidence].sort();
  }

  private async captureDisposableDisposition(owned: OwnedWorkspace, paths: string[], retained: string[], signal?: AbortSignal): Promise<DisposableOutput[]> {
    if (!isRetainedEvidencePaths(paths) || paths.some(file => /[\u0000-\u001f\u007f-\u009f]/u.test(file)) ||
        paths.some((file, index) => paths.some((other, otherIndex) => index !== otherIndex && pathsOverlap(file, other))) ||
        paths.some(file => retained.some(protectedPath => pathsOverlap(file, protectedPath))) ||
        paths.some(file => (owned.diagnosticSnapshots ?? []).some(snapshot => pathsOverlap(file, snapshot.path))))
      throw new ForgeHandoffError("Disposable generated paths must be safe, unique, and separate from retained files and evidence.");
    await this.retainedEvidenceFiles(owned, paths, signal, false);
    try { return paths.length ? await captureDisposableOutputs(owned.worktree, paths, signal) : []; }
    catch (error) {
      signal?.throwIfAborted();
      throw new ForgeHandoffError(`Invalid disposable generated output selection: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async filesRequiringRetention(owned: OwnedWorkspace, signal?: AbortSignal, explicitRetainedPaths: string[] = []): Promise<string[]> {
    const files = new Set(await this.workingFiles(owned, signal, true));
    const status = await this.runGit(owned.worktreePath, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], signal);
    for (const entry of status.split("\0").filter(entry => entry.startsWith("!! "))) {
      const file = entry.slice(3).replace(/\/$/u, "");
      if ((await this.runGit(owned.worktreePath, ["ls-files", "-z", "--", file], signal)).length) continue;
      signal?.throwIfAborted();
      const remaining = await cleanupIgnoredForgePath(owned.worktree, file, explicitRetainedPaths, signal);
      files.delete(file);
      for (const retained of remaining) files.add(retained);
    }
    const index = await this.runGit(owned.worktreePath, ["ls-files", "--stage", "-v", "-z"], signal);
    for (const entry of index.split("\0").filter(Boolean)) {
      signal?.throwIfAborted();
      const match = /^([A-Za-z]) (\d{6}) [a-f0-9]{40,64} [0-3]\t(.+)$/su.exec(entry);
      if (!match || !isRetainedPaths([match[3]]))
        throw new Error("Git returned an invalid index inventory. Local files were preserved.");
      const flag = match[1]!;
      const mode = match[2]!;
      const file = match[3]!;
      // Index flags and populated submodules carry local state that root status cannot inventory.
      if (flag === "S" || flag === flag.toLowerCase()) files.add(file);
      if (mode !== "160000") continue;
      const absolute = path.join(owned.worktreePath, file);
      if (!await requireSafeDirectory(owned.worktreePath, path.dirname(absolute), { create: false, label: "Retained submodule parent" })) continue;
      let stat;
      try { stat = await fs.lstat(absolute); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!stat.isDirectory() || (await fs.readdir(absolute)).length) files.add(file);
    }
    const retainedPaths = [...files].sort();
    if (!isRetainedPaths(retainedPaths)) throw new Error("Git returned an invalid retained file inventory. Local files were preserved.");
    return retainedPaths;
  }

  private async workingFingerprint(owned: OwnedWorkspace, files: string[], signal?: AbortSignal): Promise<string> {
    const hash = createHash("sha256");
    hash.update(await this.runGit(owned.worktreePath, ["diff-index", "--cached", "--raw", "-z", "--no-renames", "HEAD", "--"], signal));
    for (const file of files) await this.hashWorkingPath(owned.worktreePath, file, hash, signal);
    return hash.digest("hex");
  }

  private async hashWorkingPath(root: string, relative: string, hash: ReturnType<typeof createHash>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    hash.update(JSON.stringify(relative));
    const absolute = path.join(root, relative);
    if (!await requireSafeDirectory(root, path.dirname(absolute), { create: false, label: "Retained file parent" })) {
      hash.update("missing");
      return;
    }
    let stat;
    try { stat = await fs.lstat(absolute); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hash.update("missing");
      return;
    }
    hash.update(`${stat.mode}:`);
    if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify(await fs.readlink(absolute)));
    } else if (stat.isDirectory()) {
      for (const child of (await fs.readdir(absolute)).sort())
        await this.hashWorkingPath(root, `${relative}/${child}`, hash, signal);
    } else if (stat.isFile()) {
      hash.update(`${stat.size}:`);
      const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino)
          throw new ForgeHandoffError("A retained file changed while its handoff was being recorded.");
        const content = Buffer.alloc(64 * 1024);
        for (;;) {
          signal?.throwIfAborted();
          const { bytesRead } = await handle.read(content, 0, content.length, null);
          if (!bytesRead) break;
          hash.update(content.subarray(0, bytesRead));
        }
        const current = await handle.stat();
        if (current.size !== opened.size || current.mtimeMs !== opened.mtimeMs || current.ctimeMs !== opened.ctimeMs)
          throw new ForgeHandoffError("A retained file changed while its handoff was being recorded.");
      } finally { await handle.close(); }
    } else {
      throw new ForgeHandoffError(`Retained path ${JSON.stringify(relative)} is not a regular file, directory, or symbolic link.`);
    }
  }

  private async cleanupOwned(
    owned: OwnedWorkspace,
    signal?: AbortSignal,
    expectedHeadSha?: string,
    explicitRetainedPaths?: string[],
  ): Promise<ForgeRetainedWorkspace | void> {
    if (owned.cleaned && !owned.retainedWorkspace && !owned.cleanupRemoval) return;
    if (owned.gitPending)
      throw new Error(
        "A worker Git operation is unresolved; its checkout was preserved.",
      );
    await this.assertCleanupQuiescent(owned);
    if (owned.cleanupRemoval && await this.finishCheckoutRemoval(owned, signal)) return;
    const current = await optionalIdentity(owned.worktreePath);
    if (current) {
      await this.assertIdentity(owned.worktree);
      if (owned.gitDirectory) {
        await this.assertCheckout(owned);
        await this.requireNoGitOperation(owned);
        const registered = await this.runGit(
          owned.worktreePath,
          ["worktree", "list", "--porcelain", "-z"],
          signal,
        );
        if (
          registered
            .split("\0")
            .some(
              (field) =>
                field.startsWith("worktree ") &&
                field !== `worktree ${owned.worktreePath}`,
            )
        )
          throw new Error(
            "Another checkout is using the worker repository; cleanup is blocked.",
          );
      }
      if (expectedHeadSha && owned.branchOwned)
        await this.verifyHead(owned, expectedHeadSha, signal);
      if (owned.evidenceRetirement && !owned.branchOwned &&
        (await this.runGit(owned.worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).trim() !== owned.evidenceRetirement.commitSha)
        throw new Error("Review checkout differs from its evidence commit; its files were preserved.");
      owned.cleanupHeadSha = expectedHeadSha;
      if (owned.prepared && owned.evidenceRetirement) await this.retireDisposableOutputs(owned, signal);
      await this.retireDiagnosticSnapshots(owned, signal);
      if (owned.prepared && owned.evidenceRetirement) {
        await this.handoffCheckoutEvidence(owned, signal);
        explicitRetainedPaths = owned.explicitRetainedPaths;
      }
      let retainedPaths = owned.prepared ? await this.filesRequiringRetention(owned, signal, explicitRetainedPaths) : [];
      let unpublishedRefs = owned.prepared
        ? await this.unpublishedGitRefs(owned, expectedHeadSha, signal) : [];
      if (unpublishedRefs.length) { retainedPaths.push(".git"); retainedPaths.sort(); }
      const removalContents = retainedPaths.length ? undefined : await captureForgeRemovalContents(owned.worktree, signal);
      if (removalContents && owned.prepared) {
        // Every captured survivor must also pass the retention decision before removal.
        retainedPaths = await this.filesRequiringRetention(owned, signal, explicitRetainedPaths);
        unpublishedRefs = await this.unpublishedGitRefs(owned, expectedHeadSha, signal);
        if (unpublishedRefs.length) { retainedPaths.push(".git"); retainedPaths.sort(); }
      }
      if (retainedPaths.length) {
        const reason = unpublishedRefs.length
          ? `Unpublished Git history was preserved in ${unpublishedRefs.map(ref => JSON.stringify(ref)).join(", ").slice(0, 3800)}. Recover these refs before discarding the checkout.`
          : explicitRetentionReason(explicitRetainedPaths, retainedPaths);
        owned.retainedWorkspace = { worktreePath: owned.worktreePath, retainedPaths, ...(reason ? { reason } : {}) };
        owned.cleanupRemoval = undefined;
        owned.cleanupRemovalContents = undefined;
        owned.cleaned = true;
        await this.manifest(owned.id).write(owned);
        return owned.retainedWorkspace;
      }
      owned.cleanupRemoval ??= { ...owned.worktree, path: path.join(path.dirname(owned.worktreePath), `cleanup-${owned.id}-${randomUUID()}`) };
      owned.cleanupRemovalContents = removalContents!;
      await this.manifest(owned.id).write(owned);
      signal?.throwIfAborted();
      await this.assertCleanupQuiescent(owned);
      await this.assertIdentity(owned.worktree);
      await fs.rename(owned.worktreePath, owned.cleanupRemoval.path);
      await this.finishCheckoutRemoval(owned, signal);
      return;
    } else if (!owned.cleaned && owned.branchOwned && !owned.cleanupHeadSha) {
      throw new Error(
        "Owned checkout disappeared before cleanup; ownership was preserved.",
      );
    }
    owned.cleaned = true;
    owned.retainedWorkspace = undefined;
    await this.manifest(owned.id).write(owned);
  }

  private async handoffCheckoutEvidence(owned: OwnedWorkspace, signal?: AbortSignal): Promise<void> {
    const retirement = owned.evidenceRetirement!;
    const archive = new ForgeCheckoutEvidence(this.dependencies.dataDir);
    const supplementExisting = Boolean(owned.checkoutEvidence);
    if (!owned.checkoutEvidenceRemovalStarted) await this.assertPublicationEvidence(owned, signal);
    if (!owned.checkoutEvidence) {
      const requested = publicationFiles(retirement.paths, this.publicationHandoff(owned)?.retainedEvidencePaths ?? []);
      const paths = publicationFiles(requested, await this.automaticEvidencePaths(owned, signal));
      if (!paths.length) return;
      // A named selection is a durable promise, so missing evidence blocks retirement.
      const named = await this.retainedEvidenceFiles(owned, requested, signal, false);
      if (!samePaths(requested, named)) throw new Error("Named checkout evidence changed before retirement.");
      const batches = await archive.planSelection(owned.worktree, paths, signal);
      if (!batches.length) return;
      const receipts = batches.map(paths => ({ archiveId: randomUUID(), attemptId: retirement.attemptId, commitSha: retirement.commitSha, paths }));
      owned.checkoutEvidence = receipts[0];
      owned.additionalCheckoutEvidence = receipts.slice(1);
      await this.manifest(owned.id).write(owned);
    }
    const receipts = [owned.checkoutEvidence!, ...owned.additionalCheckoutEvidence ?? []];
    const manifests: ForgeCheckoutEvidenceManifest[] = [];
    const exportReceipt = async (receipt: ForgeCheckoutEvidenceReceipt) => {
      manifests.push(await archive.export(owned.id, owned.worktree, receipt, async intent => {
        Object.assign(receipt, intent);
        await this.manifest(owned.id).write(owned);
      }, signal));
    };
    for (const receipt of receipts) await exportReceipt(receipt);
    if (supplementExisting) {
      const paths = await this.automaticEvidencePaths(owned, signal, manifests.flatMap(manifest => manifest.files.map(file => file.path)));
      const batches = paths.length ? await archive.planSelection(owned.worktree, paths, signal) : [];
      if (batches.length) {
        const { attemptId, commitSha } = owned.checkoutEvidence!;
        const supplemental = batches.map(paths => ({ archiveId: randomUUID(), attemptId, commitSha, paths }));
        owned.additionalCheckoutEvidence = [...owned.additionalCheckoutEvidence ?? [], ...supplemental];
        await this.manifest(owned.id).write(owned);
        for (const receipt of supplemental) await exportReceipt(receipt);
      }
    }
    if (!owned.checkoutEvidenceRemovalStarted) {
      await this.assertPublicationEvidence(owned, signal);
      owned.checkoutEvidenceRemovalStarted = true;
      await this.manifest(owned.id).write(owned);
    }
    for (const manifest of manifests) {
      await this.assertCleanupQuiescent(owned);
      await archive.removeExported(owned.worktree, { ...manifest, paths: manifest.files.map(file => file.path) }, signal);
    }
    owned.explicitRetainedPaths = owned.explicitRetainedPaths?.filter(file =>
      !manifests.some(manifest => manifest.files.some(exported => file === exported.path ||
        file.startsWith(`${exported.path}/`) || exported.path.startsWith(`${file}/`))));
    await this.manifest(owned.id).write(owned);
  }

  private async retireDisposableOutputs(owned: OwnedWorkspace, signal?: AbortSignal): Promise<void> {
    const handoff = this.publicationHandoff(owned);
    if (!handoff?.disposableGeneratedPaths?.length) return;
    const retirement = owned.evidenceRetirement!;
    if (handoff.headSha !== retirement.commitSha || owned.publicationAttemptId !== retirement.attemptId || !handoff.disposableOutputs)
      throw new Error("Disposable output authority differs from the completed commit and attempt; the checkout was preserved.");
    const tracked = (await this.runGit(owned.worktreePath, ["ls-files", "-z"], signal)).split("\0").filter(Boolean);
    await this.assertCleanupQuiescent(owned);
    await removeDisposableOutputs(owned.worktree, handoff.disposableOutputs,
      publicationFiles(tracked, [...owned.explicitRetainedPaths ?? [], ...retirement.paths,
        ...handoff.retainedPaths, ...handoff.retainedEvidencePaths ?? [], ...owned.diagnosticSnapshots?.map(snapshot => snapshot.path) ?? []]), {
        rootPath: this.dependencies.dataDir,
        stageParent: path.join(this.dependencies.dataDir, "forge-workers", "disposable-removals", owned.id),
        workerId: owned.id, attemptId: retirement.attemptId, commitSha: retirement.commitSha,
        receipt: owned.disposableRemoval,
        save: async receipt => { owned.disposableRemoval = receipt; await writeEvidenceReceipt(this.manifest(owned.id), owned); },
      }, signal);
  }

  private async retireDiagnosticSnapshots(owned: OwnedWorkspace, signal?: AbortSignal): Promise<void> {
    if (!owned.prepared || !(owned.evidenceRetirement || owned.snapshotRetirement)) return;
    await new ForgeDiagnosticSnapshots(new ForgeDiagnosticSnapshotRecovery(this.dependencies.dataDir)).retire(owned.worktree, owned.diagnosticSnapshots ?? [],
      publicationFiles(owned.explicitRetainedPaths ?? [], this.publicationHandoff(owned)?.retainedEvidencePaths ?? []),
      () => writeEvidenceReceipt(this.manifest(owned.id), owned), args => this.runGit(owned.worktreePath, args, signal), signal);
  }

  private async assertPublicationEvidence(owned: OwnedWorkspace, signal?: AbortSignal): Promise<void> {
    const handoff = this.publicationHandoff(owned);
    if (handoff?.retainedEvidencePaths?.length &&
      (handoff.evidenceFingerprint
        ? handoff.evidenceFingerprint !== await this.workingFingerprint(owned, handoff.retainedEvidencePaths, signal)
        : handoff.fingerprint !== await this.workingFingerprint(owned, publicationFiles(handoff.retainedPaths, handoff.retainedEvidencePaths), signal)))
      throw new Error("Named checkout evidence changed after the validated publication handoff; its source was preserved.");
  }

  private async automaticEvidencePaths(owned: OwnedWorkspace, signal?: AbortSignal, archivedPaths: string[] = []): Promise<string[]> {
    const roots = [".cloudx", "test-results", "playwright-report", "coverage", "debug_tooling", ".vitest-reports", "blob-report"];
    const generatedTrees = new Set(["node_modules", "dist", "build", ".venv", "__pycache__", ".pytest_cache", ".vite"]);
    const paths: string[] = [];
    const device = (await fs.lstat(owned.worktreePath, { bigint: true })).dev;
    let entries = 0;
    for (const root of roots) {
      const untracked = await this.runGit(owned.worktreePath, ["ls-files", "--others", "--exclude-standard", "--directory", "--no-empty-directory", "-z", "--", root], signal);
      const ignored = await this.runGit(owned.worktreePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z", "--", root], signal);
      const tracked = (await this.runGit(owned.worktreePath, ["ls-files", "-z", "--", root], signal)).split("\0").filter(Boolean);
      const protectedPaths = [...tracked, ...archivedPaths];
      const select = async (relative: string): Promise<void> => {
        signal?.throwIfAborted();
        if (++entries > 4096) throw new Error(`Checkout evidence discovery exceeds 4096 entries at ${JSON.stringify(relative)} in root ${JSON.stringify(root)}. ${checkoutEvidenceRecovery}`);
        if (!isRetainedEvidencePaths([relative]) || relative !== root && !relative.startsWith(`${root}/`))
          throw new Error("Git returned an invalid checkout evidence inventory; its files were preserved.");
        if (protectedPaths.some(file => file === relative || relative.startsWith(`${file}/`))) return;
        const absolute = path.join(owned.worktreePath, relative);
        if (!await requireSafeDirectory(owned.worktreePath, path.dirname(absolute), { create: false, label: "Checkout evidence parent" }))
          throw new Error("Checkout evidence parent disappeared; its files were preserved.");
        const stat = await fs.lstat(absolute, { bigint: true });
        if (stat.dev !== device) throw new Error("Checkout evidence crosses a filesystem boundary; the checkout was preserved.");
        if (relative.split("/").slice(0, -1).some(part => generatedTrees.has(part))) return;
        if (!stat.isFile() && generatedTrees.has(path.posix.basename(relative))) return;
        if (stat.isSymbolicLink() && isGeneratedForgeLink(relative, await fs.readlink(absolute))) return;
        if (!protectedPaths.some(file => file.startsWith(`${relative}/`))) { paths.push(relative); return; }
        const directory = await fs.open(absolute, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const opened = await directory.stat({ bigint: true });
          if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.dev !== device)
            throw new Error("Checkout evidence directory changed; its files were preserved.");
          const children = await fs.readdir(`/proc/self/fd/${directory.fd}`);
          if (children.includes(".git") || ["HEAD", "objects", "refs"].every(name => children.includes(name)))
            throw new Error(`Checkout evidence ${JSON.stringify(relative)} contains repository history. Preserve the complete copy, including all Git objects, in a verified archive outside the checkout and relocate its source, then use Resume.`);
          for (const child of children.sort()) await select(`${relative}/${child}`);
          const current = await fs.lstat(absolute, { bigint: true });
          if (current.dev !== stat.dev || current.ino !== stat.ino)
            throw new Error("Checkout evidence directory changed; its files were preserved.");
        } finally { await directory.close(); }
      };
      for (const relative of new Set(`${untracked}${ignored}`.split("\0").filter(Boolean).map(file => file.replace(/\/$/u, ""))))
        await select(relative);
    }
    return publicationFiles(paths, []);
  }

  private async finishCheckoutRemoval(owned: OwnedWorkspace, signal?: AbortSignal): Promise<boolean> {
    const removal = owned.cleanupRemoval!;
    for (const snapshot of owned.diagnosticSnapshots ?? [])
      if (snapshot.recovery || snapshot.retentionPolicy === "recover")
        await new ForgeDiagnosticSnapshotRecovery(this.dependencies.dataDir).verify(snapshot, signal);
    for (const receipt of [owned.checkoutEvidence, ...owned.additionalCheckoutEvidence ?? []])
      if (receipt) await new ForgeCheckoutEvidence(this.dependencies.dataDir).read(receipt.archiveId);
    if (owned.gitHistory) await new ForgeGitHistory(this.dependencies.dataDir).read(owned.gitHistory.archiveId);
    const current = await optionalIdentity(owned.worktreePath);
    if (current) {
      await this.assertIdentity(owned.worktree);
      if (await optionalIdentity(removal.path))
        throw new Error("A checkout appeared while its owned removal was pending; both directories were preserved.");
      return false;
    }
    if (await optionalIdentity(removal.path)) {
      await this.assertIdentity(removal);
      await this.assertCleanupQuiescent(owned);
      signal?.throwIfAborted();
      await this.assertIdentity(removal);
      await assertForgeRemovalContents(removal, owned.cleanupRemovalContents, signal);
      signal?.throwIfAborted();
      await this.assertIdentity(removal);
      await fs.rm(removal.path, { recursive: true });
    }
    owned.cleaned = true;
    owned.retainedWorkspace = undefined;
    owned.cleanupRemoval = undefined;
    owned.cleanupRemovalContents = undefined;
    await this.manifest(owned.id).write(owned);
    return true;
  }

  private async unpublishedGitRefs(owned: OwnedWorkspace, expectedHeadSha?: string, signal?: AbortSignal): Promise<string[]> {
    await this.assertCheckout(owned);
    const publishedHeads = [...new Set([
      owned.baseCommit, expectedHeadSha,
      owned.role === "reviewer" ? owned.reviewBaseSha : undefined,
      owned.branchPublication?.confirmed ? owned.branchPublication.headSha : undefined,
      owned.issueRebase?.publication?.confirmed ? owned.issueRebase.publication.headSha : undefined,
      owned.publishedSync?.confirmed ? owned.publishedSync.expectedRemoteHeadSha : undefined,
    ].filter((head): head is string => Boolean(head)))];
    const refs = (await this.runGit(owned.worktreePath, ["for-each-ref", "--format=%(refname)%09%(objecttype)%09%(*objecttype)"], signal))
      .trim().split("\n").filter(Boolean).map(line => {
        const [ref, type, peeledType] = line.split("\t");
        if (!ref?.startsWith("refs/") || !type || /[\0\r\n]/u.test(ref))
          throw new Error("Git returned an invalid ref inventory. Local history was preserved.");
        return { ref, type: type === "tag" ? peeledType : type };
      });
    const unpublished = new Set(refs.filter(({ ref, type }) => ref === "refs/stash" || type !== "commit").map(({ ref }) => ref));
    const unreachable = await this.runGit(owned.worktreePath, ["for-each-ref", "--format=%(refname)", ...publishedHeads.map(head => `--no-merged=${head}`)], signal);
    for (const ref of unreachable.trim().split("\n").filter(Boolean)) {
      if (!refs.some(candidate => candidate.ref === ref))
        throw new Error("Git refs changed during cleanup. Local history was preserved.");
      unpublished.add(ref);
    }
    const generated = [...unpublished].filter(ref => generatedGitHistoryCommit(ref) &&
      (owned.role === "reviewer" || ["refs/cloudx/before-rebase/", "refs/cloudx/before-sync/", "refs/cloudx/before-continuation-rewrite/", "refs/cloudx/completed-continuation-rewrite/"].some(prefix => ref.startsWith(prefix)))).sort();
    if (owned.evidenceRetirement && generated.length) {
      await new ForgeGitHistory(this.dependencies.dataDir).preserve({
        workerId: owned.id, attemptId: owned.evidenceRetirement.attemptId, commitSha: owned.evidenceRetirement.commitSha,
        checkoutIdentity: owned.worktree, refs: generated,
      }, owned.gitHistory, async receipt => {
        owned.gitHistory = receipt;
        await this.manifest(owned.id).write(owned);
      }, (args, abort) => this.runGit(owned.worktreePath, args, abort), signal);
      for (const ref of generated) unpublished.delete(ref);
    }
    return [...unpublished].sort();
  }

  private async recoverPreparation(owned: OwnedWorkspace): Promise<void> {
    if (owned.batchSubset)
      throw new Error("The saved subset checkout preparation is incomplete. Resume its recorded batch recovery to finish preparation; local files were preserved.");
    if (owned.gitPending)
      throw new Error(
        "A worker Git operation was interrupted before process exit was recorded. Its checkout was preserved.",
      );
    await this.assertIdentity(owned.worktree);
    if (!owned.baseCommit || !owned.gitDirectory) {
      await this.cleanupOwned(owned);
      return;
    }
    await this.assertCheckout(owned);
    const head = (
      await this.runGit(owned.worktreePath, ["rev-parse", "HEAD"])
    ).trim();
    const branch = (
      await this.runGit(owned.worktreePath, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ])
    ).trim();
    if (
      head !== owned.baseCommit ||
      ![owned.branch || "HEAD", "HEAD"].includes(branch)
    )
      throw new Error(
        "Interrupted worker preparation changed unexpectedly; local changes were preserved.",
      );
    if (owned.branch && branch === "HEAD") {
      await this.cleanupOwned(owned);
      return;
    }
    owned.branchOwned = Boolean(owned.branch);
    owned.gitConfigHash = await this.configHash(owned);
    owned.prepared = true;
    await this.manifest(owned.id).write(owned);
  }

  private async requireBranchHead(
    owned: OwnedWorkspace,
    signal?: AbortSignal,
  ): Promise<string> {
    const branch = (
      await this.runGit(
        owned.worktreePath,
        ["symbolic-ref", "--short", "HEAD"],
        signal,
      )
    ).trim();
    if (branch !== owned.branch)
      throw new Error(
        "Worker checkout changed branch; cleanup and publication are blocked.",
      );
    return (
      await this.runGit(
        owned.worktreePath,
        ["rev-parse", "--verify", "HEAD^{commit}"],
        signal,
      )
    ).trim();
  }

  private async requireWorkerTab(tabId: string): Promise<void> {
    const tab = this.dependencies.sessions.getTab(tabId);
    const owned =
      await this.tabManifest(tabId).read<OwnedTab>() ?? this.ownedTabs.get(tabId);
    if (
      !isAgentTab(tab) ||
      tab.ownerPluginId !== "forge" ||
      !owned ||
      owned.closed ||
      tab.pluginMetadata?.["forge-workers"]?.workerId !== owned.workerId
    )
      throw new Error("The tab is not an owned Forge worker.");
  }

  private async authorizeProjectTrust(owned: OwnedWorkspace): Promise<string> {
    const current = await this.readOwned(owned.id);
    if (
      current.cleaned || !current.prepared ||
      current.expectedRepository.provider !== owned.expectedRepository.provider ||
      current.expectedRepository.apiUrl !== owned.expectedRepository.apiUrl ||
      current.expectedRepository.projectPath !== owned.expectedRepository.projectPath ||
      !this.dependencies.isRepositoryTrusted?.(owned.expectedRepository)
    ) throw new Error("Forge repository trust requires an owned checkout matching the current repository settings.");
    await this.assertCheckout(current);
    await this.assertCheckout(owned);
    this.dependencies.pathPolicy.resolve(owned.worktreePath);
    return fs.realpath(owned.worktreePath);
  }

  private async matchOwned(input: ForgeWorkspace): Promise<OwnedWorkspace> {
    const owned = await this.readOwned(input.id);
    if (
      input.repositoryPath !== owned.repositoryPath ||
      input.worktreePath !== owned.worktreePath ||
      input.branch !== owned.branch
    )
      throw new Error("Worker workspace ownership does not match.");
    return owned;
  }

  private async readOwned(id: string): Promise<OwnedWorkspace> {
    const value = await this.manifest(id).read<OwnedWorkspace>();
    if (
      !value ||
      value.id !== id ||
      typeof value.repositoryPath !== "string" ||
      typeof value.worktreePath !== "string" ||
      typeof value.branch !== "string" ||
      typeof value.origin !== "string" ||
      !value.expectedRepository ||
      !["worker", "reviewer"].includes(value.role) ||
      typeof value.gitPending !== "boolean" ||
      typeof value.branchOwned !== "boolean" ||
      typeof value.cleaned !== "boolean" ||
      (value.snapshotRetirement !== undefined && value.snapshotRetirement !== true) ||
      (value.diagnosticSnapshots !== undefined && (!Array.isArray(value.diagnosticSnapshots) ||
        value.diagnosticSnapshots.length > 100 || value.diagnosticSnapshots.some(snapshot => !isOwnedDiagnosticSnapshot(snapshot, id, value.worktree)) ||
        new Set(value.diagnosticSnapshots.map(snapshot => snapshot.path)).size !== value.diagnosticSnapshots.length)) ||
      (value.cleanupRemoval !== undefined && (!isIdentity(value.cleanupRemoval) ||
        path.dirname(value.cleanupRemoval.path) !== path.dirname(value.worktreePath) ||
        !value.cleanupRemoval.path.startsWith(path.join(path.dirname(value.worktreePath), `cleanup-${id}-`)) ||
        !isUuid(path.basename(value.cleanupRemoval.path).slice(`cleanup-${id}-`.length)) ||
        value.cleanupRemoval.dev !== value.worktree?.dev || value.cleanupRemoval.ino !== value.worktree?.ino)) ||
      (value.disposableRemoval !== undefined && !isDisposableRemovalReceipt(value.disposableRemoval, path.join(this.dependencies.dataDir, "forge-workers", "disposable-removals", id))) ||
      (value.cleanupDiscardPending !== undefined && value.cleanupDiscardPending !== true) ||
      (value.cleanupRemovalContents !== undefined && (!value.cleanupRemoval || !isForgeRemovalContents(value.cleanupRemovalContents))) ||
      typeof value.prepared !== "boolean" ||
      typeof value.launchPending !== "boolean" ||
      (value.launchPreparation !== undefined && (!value.launchPending || !value.launchPreparation ||
        typeof value.launchPreparation.attemptId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(value.launchPreparation.attemptId) ||
        (value.launchPreparation.tabId !== undefined && (typeof value.launchPreparation.tabId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(value.launchPreparation.tabId))))) ||
      (value.launchBootId !== undefined && !isUuid(value.launchBootId)) ||
      typeof value.baseCommit !== "string" ||
      (value.batchSubset !== undefined && (!isOwnedBatchSubset(value.batchSubset) || value.role !== "worker" ||
        value.batchSubset.sourceId === id || value.baseCommit !== "" && value.baseCommit !== value.batchSubset.baseSha)) ||
      (value.checkoutAllocation !== undefined && (!value.batchSubset || value.prepared || value.cleaned ||
        !isIdentity(value.checkoutAllocation) || !isDurableDirectoryIdentity(value.checkoutAllocation.durable) ||
        !isIdentity(value.gitDirectory) || !isDurableDirectoryIdentity(value.gitDirectory.durable) ||
        typeof value.gitConfigHash !== "string" || !/^[a-f0-9]{64}$/u.test(value.gitConfigHash) ||
        !isCheckoutAllocationContents(value.checkoutAllocationContents) ||
        path.dirname(value.checkoutAllocation.path) !== path.dirname(value.worktreePath) ||
        !path.basename(value.checkoutAllocation.path).startsWith(`allocating-${id}-`) ||
        !isUuid(path.basename(value.checkoutAllocation.path).slice(`allocating-${id}-`.length)) ||
        !isIdentity(value.worktree) || !sameDirectoryIdentity({ ...value.checkoutAllocation, path: value.worktreePath }, value.worktree))) ||
      (value.checkoutAllocationContents !== undefined && !value.checkoutAllocation) ||
      (value.role === "reviewer") !== (value.branch === "") ||
      (value.role === "reviewer" && value.branchOwned) ||
      (value.prepared &&
        (!value.gitDirectory ||
          !value.gitConfigHash ||
          !/^[a-f0-9]{40,64}$/iu.test(value.baseCommit))) ||
      !isIdentity(value.repository) ||
      !isIdentity(value.worktree) ||
      value.repository.path !== value.repositoryPath ||
      value.worktree.path !== value.worktreePath ||
      value.repositoryPath !== this.checkoutPath(id) ||
      value.worktreePath !== value.repositoryPath ||
      (value.gitDirectory !== undefined &&
        (!isIdentity(value.gitDirectory) ||
          value.gitDirectory.path !== path.join(value.worktreePath, ".git"))) ||
      (value.gitConfigHash !== undefined &&
        !/^[a-f0-9]{64}$/u.test(value.gitConfigHash)) ||
      (value.publishedSync !== undefined &&
        (value.role !== "worker" || !isCommitSha(value.publishedSync.expectedLocalHeadSha) || !isCommitSha(value.publishedSync.expectedRemoteHeadSha) ||
          value.publishedSync.confirmed !== undefined && value.publishedSync.confirmed !== true)) ||
      (value.issueRebase !== undefined &&
        (value.role !== "worker" || !isOwnedIssueRebase(value.issueRebase))) ||
      (value.baseUpdate !== undefined &&
        (value.role !== "worker" || !isOwnedBaseUpdate(value.baseUpdate))) ||
      (value.role === "reviewer" && value.prepared && !isCommitSha(value.reviewBaseSha)) ||
      (value.reviewRefresh !== undefined &&
        (value.role !== "reviewer" || !isReviewRefresh(value.reviewRefresh))) ||
      (value.reviewConversation !== undefined &&
        (value.role !== "reviewer" || !isReviewConversationBinding(value.reviewConversation))) ||
      (value.batchConversationRequired !== undefined && value.batchConversationRequired !== true) ||
      ((value.batchConversation !== undefined) !== (value.batchConversationRequired === true)) ||
      (value.batchConversation !== undefined &&
        (value.role !== "worker" || !isReviewConversationBinding(value.batchConversation))) ||
      (value.claudeConversation !== undefined && !isClaudeConversationBinding(value.claudeConversation, value.role)) ||
      !isPublicationOwnership(value) ||
      (value.checkoutEvidence !== undefined && !isCheckoutEvidenceReceipt(value.checkoutEvidence)) ||
      (value.checkoutEvidenceRemovalStarted !== undefined && (value.checkoutEvidenceRemovalStarted !== true ||
        !value.checkoutEvidence?.manifestSha256)) ||
      (value.gitHistory !== undefined && !isGitHistoryReceipt(value.gitHistory)) ||
      (value.additionalCheckoutEvidence !== undefined && (!value.checkoutEvidence || !Array.isArray(value.additionalCheckoutEvidence) ||
        value.additionalCheckoutEvidence.length > 4096 || value.additionalCheckoutEvidence.some(receipt => !isCheckoutEvidenceReceipt(receipt)) ||
        new Set([value.checkoutEvidence.archiveId, ...value.additionalCheckoutEvidence.map(receipt => receipt.archiveId)]).size !== value.additionalCheckoutEvidence.length + 1)) ||
      (value.evidenceRetirement !== undefined && (!value.evidenceRetirement ||
        typeof value.evidenceRetirement.attemptId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(value.evidenceRetirement.attemptId) ||
        !isCommitSha(value.evidenceRetirement.commitSha) || !isRetainedEvidencePaths(value.evidenceRetirement.paths))) ||
      (value.explicitRetainedPaths !== undefined && !isRetainedPaths(value.explicitRetainedPaths)) ||
      (value.branchPublication !== undefined &&
        (value.role !== "worker" || !value.branchPublication || !isCommitSha(value.branchPublication.headSha) ||
          typeof value.branchPublication.confirmed !== "boolean" ||
          value.branchPublication.attemptId !== undefined && (typeof value.branchPublication.attemptId !== "string" ||
            !publicationAttemptMatchesHead(value, value.branchPublication.attemptId, value.branchPublication.headSha, value.branchPublication.confirmed)) ||
          value.branchPublication.lease !== undefined && !isPublicationLease(value.branchPublication.lease) ||
          value.branchPublication.continuation !== undefined && (!isContinuationPublication(value.branchPublication.continuation) ||
            value.branchPublication.lease !== undefined || value.branchPublication.attemptId !== value.branchPublication.continuation.attemptId ||
            !sameContinuationRepository(value.branchPublication.continuation, value.expectedRepository, value.branch)))) ||
      (value.completedRewrite !== undefined &&
        (value.role !== "worker" || !isOwnedCompletedRewrite(value.completedRewrite) ||
          value.completedRewrite.retired && (!value.cleaned || value.gitPending || value.completedRewrite.confirmed || value.completedRewrite.dispatch !== undefined) ||
          value.completedRewrite.dispatch !== undefined && (!value.gitPending ||
            value.completedRewrite.dispatch.execution.directory !== path.join(path.resolve(this.dependencies.dataDir), "forge-workers", "executions", value.completedRewrite.dispatch.execution.executionId)) ||
          !value.publicationHandoffs?.[value.completedRewrite.attemptId] ||
          !value.completedRewrite.confirmed && value.publicationHandoffs[value.completedRewrite.attemptId]!.headSha !== value.completedRewrite.headSha)) ||
      (value.retainedWorkspace !== undefined &&
        (!value.cleaned || !value.retainedWorkspace || value.retainedWorkspace.worktreePath !== value.worktreePath ||
          (value.retainedWorkspace.reason !== undefined && (typeof value.retainedWorkspace.reason !== "string" || !value.retainedWorkspace.reason.trim() || value.retainedWorkspace.reason.length > 4096)) ||
          !isRetainedPaths(value.retainedWorkspace.retainedPaths) || !value.retainedWorkspace.retainedPaths.length)) ||
      (value.branch !== "" && value.branch !== `cloudx/forge/${id}`)
    )
      throw new Error(
        "Worker workspace ownership record is missing or invalid.",
      );
    assertForgeOrigin(value.origin, value.expectedRepository);
    return value;
  }

  private checkoutPath(id: string): string {
    return path.join(
      path.resolve(this.dependencies.dataDir),
      "forge-workers",
      "checkouts",
      safeId(id),
    );
  }

  private manifest(id: string): JsonStateFile {
    return new ForgeWorkspaceEvidenceState(
      this.dependencies.dataDir,
      `forge-workers/workspaces/${safeId(id)}.json`,
      "Forge workspace ownership",
    );
  }

  private async runGit(
    cwd: string,
    args: string[],
    signal?: AbortSignal,
    environment?: NodeJS.ProcessEnv,
    transport: ForgeGitTransport = "https",
    supervision?: GitSupervision,
  ): Promise<string> {
    if (args[0] === "status") environment = { ...environment, GIT_OPTIONAL_LOCKS: "0" };
    const fields = { ...ForgeRuntime.logContext.getStore(), command: args[0] };
    const started = performance.now();
    const diagnostic: GitDiagnostic = {};
    forgeLog(this.dependencies.logger, "debug", "git.started", fields);
    try {
      const result = this.dependencies.git
        ? await this.dependencies.git(cwd, args, signal, transport === "owned_file" ? { ...environment, GIT_ALLOW_PROTOCOL: "file" } : environment)
        : await git(cwd, args, signal, environment, diagnostic, transport, supervision);
      forgeLog(this.dependencies.logger, "debug", "git.completed", {
        ...fields, durationMs: Math.round(performance.now() - started),
      });
      return result;
    } catch (error) {
      forgeLog(this.dependencies.logger, "warn", "git.failed", {
        ...fields, durationMs: Math.round(performance.now() - started),
        outcome: diagnostic.outcome ?? (signal?.aborted ? "cancelled" : "failed"),
        ...(diagnostic.exitCode === undefined ? {} : { exitCode: diagnostic.exitCode }),
      });
      throw error;
    }
  }

  private async access(
    repository: ForgeRepository,
    role: ForgeCredentialRole,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const access = await this.dependencies.gitAccess(repository, role, signal);
    signal?.throwIfAborted();
    assertForgeOrigin(access.cloneUrl, repository);
    if (
      !access.authorization ||
      /[\r\n\0]/u.test(access.authorization) ||
      access.authorization.length > 64_000
    )
      throw new Error("Forge Git authorization is invalid.");
    return access;
  }

  private async runOwnedGit(
    owned: OwnedWorkspace,
    args: string[],
    signal?: AbortSignal,
    authorization?: string,
    transport: ForgeGitTransport = "https",
  ): Promise<string> {
    if (transport === "owned_file" && authorization)
      throw new Error("Owned local Git fetches must not carry network authorization.");
    owned.gitPending = true;
    await this.manifest(owned.id).write(owned);
    try {
      return await this.runGit(
        owned.worktreePath,
        args,
        signal,
        authorization ? this.gitAuthorization(owned, authorization) : undefined,
        transport,
      );
    } finally {
      owned.gitPending = false;
      await this.manifest(owned.id).write(owned);
    }
  }

  private gitAuthorization(owned: OwnedWorkspace, authorization: string): NodeJS.ProcessEnv {
    return {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: `http.${owned.origin}.extraHeader`,
      GIT_CONFIG_VALUE_1: `Authorization: ${authorization}`,
    };
  }

  private async configHash(owned: Pick<OwnedWorkspace, "worktreePath">): Promise<string> {
    const handle = await fs.open(
      path.join(owned.worktreePath, ".git", "config"),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 64_000)
        throw new Error("Worker Git configuration is invalid.");
      const content = Buffer.alloc(64_001);
      const { bytesRead } = await handle.read(content, 0, content.length, 0);
      if (bytesRead > 64_000 || bytesRead !== stat.size)
        throw new Error("Worker Git configuration changed while reading.");
      return createHash("sha256")
        .update(content.subarray(0, bytesRead))
        .digest("hex");
    } finally {
      await handle.close();
    }
  }

  private async assertCheckout(owned: OwnedWorkspace): Promise<void> {
    if (owned.gitPending)
      throw new Error(
        "A worker Git operation is unresolved; its checkout was preserved.",
      );
    await this.assertIdentity(owned.worktree);
    if (!owned.gitDirectory)
      throw new Error("Worker Git directory ownership is missing.");
    await this.assertIdentity(owned.gitDirectory);
    if (
      owned.gitConfigHash &&
      (await this.configHash(owned)) !== owned.gitConfigHash
    )
      throw new Error(
        "Worker Git configuration or origin changed; its checkout was preserved.",
      );
  }

  private async assertQuiescent(owned: OwnedWorkspace): Promise<void> {
    if (owned.launchPending)
      throw new Error(
        "A worker launch is unresolved; its checkout was preserved.",
      );
    const directory = path.join(
      this.dependencies.dataDir,
      "forge-workers",
      "tabs",
    );
    if (
      !(await requireSafeDirectory(this.dependencies.dataDir, directory, {
        create: false,
        label: "Forge tab ownership directory",
      }))
    )
      return;
    for (const name of await fs.readdir(directory)) {
      if (!name.endsWith(".json")) continue;
      const tab = await this.tabManifest(name.slice(0, -5)).read<OwnedTab>();
      if (tab?.workerId === owned.id && !tab.closed && !tab.quiescent)
        throw new Error(
          "Stop the worker process before publishing or removing its checkout.",
        );
    }
  }

  private async assertCleanupQuiescent(owned: OwnedWorkspace): Promise<void> {
    await this.assertQuiescent(owned);
    const directories = [owned.worktreePath, owned.cleanupRemoval?.path, owned.disposableRemoval?.state !== "removed" ? owned.disposableRemoval?.stagePath : undefined].filter((directory): directory is string => Boolean(directory));
    if (this.dependencies.sessions.listTabs().some(tab =>
      !["completed", "stopped", "failed"].includes(tab.status) && directories.some(directory =>
        tab.cwd === directory || tab.cwd.startsWith(`${directory}${path.sep}`))))
      throw new Error("An active session still uses this checkout; its files were preserved.");
  }

  private tabManifest(tabId: string): JsonStateFile {
    return new JsonStateFile(
      this.dependencies.dataDir,
      `forge-workers/tabs/${safeId(tabId)}.json`,
      "Forge tab ownership",
    );
  }

  private turnReceipt(workerId: string, attemptId: string): JsonStateFile {
    return new JsonStateFile(
      this.dependencies.dataDir,
      `forge-workers/turns/${safeId(workerId)}/${safeId(attemptId)}.json`,
      "Forge native turn receipt",
    );
  }

  private async recordQuiescence(tabId: string, captured?: OwnedTab): Promise<void> {
    const owned = captured ??
      await this.tabManifest(tabId).read<OwnedTab>() ?? this.ownedTabs.get(tabId);
    if (!owned) throw new Error("Worker tab ownership record is missing.");
    owned.quiescent = true;
    await this.tabManifest(tabId).write(owned);
    this.ownedTabs.set(tabId, owned);
    if (owned.hardwareOwner) await this.dependencies.hardware?.ended(owned.hardwareOwner);
  }

  private async captureHistory(tabId: string): Promise<void> {
    const tab = this.dependencies.sessions.getTab(tabId);
    const workerId = tab.pluginMetadata?.["forge-workers"]?.workerId;
    if (typeof workerId !== "string") throw new Error("Worker history requires its owned worker identity.");
    const session = this.dependencies.sessions.getSession(tabId);
    if (!session.attachTerminal) throw new Error("This worker does not support terminal history.");
    const { screen, dispose } = await session.attachTerminal(() => {});
    try { await this.history.write(workerId, { tabId, capturedAt: new Date().toISOString(), screen }); }
    finally { dispose(); }
  }

  private async captureTab(tab: WorkspaceTab, owned: OwnedTab): Promise<void> {
    const hardwareOwner = await this.dependencies.hardware?.owner(tab.id);
    if (hardwareOwner) {
      if (hardwareOwner.ownerPluginId !== "forge" || hardwareOwner.workerId !== owned.workerId || hardwareOwner.attemptId !== owned.attemptId)
        throw new Error("Hardware owner does not match the exact Forge worker attempt.");
      owned.hardwareOwner = hardwareOwner;
    }
    owned.observedBootId ??= (await executionEnvironment()).bootId;
    const contextPath = tab.contextPath
      ? path.resolve(tab.contextPath)
      : undefined;
    const context = contextPath ? this.dependencies.sessions.getContextDirectory(tab.id) : undefined;
    if (
      contextPath &&
      (!context || path.dirname(contextPath) !== context.path)
    )
      throw new Error(
        "Worker tab context is outside its owned context directory.",
      );
    const launchPath = path.join(
      path.resolve(this.dependencies.dataDir),
      "codex-launches",
      safeId(tab.id),
    );
    if (context) {
      if (!(await this.assertContextIdentity(context))) throw new Error("Worker context directory disappeared.");
      owned.context = { ...context };
    }
    if (
      await requireSafeDirectory(
        this.dependencies.dataDir,
        path.dirname(launchPath),
        { create: false, label: "Codex launch directory" },
      )
    )
      owned.launch = await optionalIdentity(launchPath);
    await this.tabManifest(tab.id).write(owned);
  }

  private async removeContext(expected: DirectoryIdentity): Promise<void> {
    const context = await this.openContext(expected);
    if (!context) return;
    try { await context.remove(); } finally { await context.close(); }
  }

  private async assertContextIdentity(expected: DirectoryIdentity): Promise<boolean> {
    const context = await this.openContext(expected);
    if (!context) return false;
    await context.close();
    return true;
  }

  private async openContext(expected: DirectoryIdentity) {
    const contextDirectory = path.join(
      path.resolve(this.dependencies.dataDir),
      "context",
    );
    if (
      !isIdentity(expected) ||
      path.dirname(expected.path) !== contextDirectory
    )
      throw new Error("Worker context ownership record is invalid.");
    await requireSafeDirectory(this.dependencies.dataDir, contextDirectory, {
      create: false,
      label: "Worker context directory",
    });
    return openOwnedDirectoryNoFollow(contextDirectory, expected.path, "Worker context", expected).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  }

  // Claude overlays hold links and generated settings only. Conversations stay
  // in the user's Claude session store, so the overlay is always disposable.
  private async removeClaudeLaunch(tabId: string): Promise<void> {
    const launchPath = claudeOverlayPath(path.resolve(this.dependencies.dataDir), safeId(tabId));
    if (!await requireSafeDirectory(this.dependencies.dataDir, path.dirname(launchPath), { create: false, label: "Claude launch directory" })) return;
    await fs.rm(launchPath, { recursive: true, force: true });
  }

  private async removeLaunch(
    expected: DirectoryIdentity,
    tabId: string,
    conversation?: ReviewConversationBinding,
  ): Promise<void> {
    const launchPath = path.join(
      path.resolve(this.dependencies.dataDir),
      "codex-launches",
      safeId(tabId),
    );
    if (!isIdentity(expected) || expected.path !== launchPath)
      throw new Error("Worker launch ownership record is invalid.");
    await requireSafeDirectory(
      this.dependencies.dataDir,
      path.dirname(launchPath),
      { create: false, label: "Codex launch directory" },
    );
    const current = await optionalIdentity(launchPath);
    if (!current) return;
    assertDirectoryIdentity(expected, current, "Worker launch");
    if (conversation) await retireReviewSessionView(this.dependencies.dataDir, tabId, expected, conversation);
    else await fs.rm(launchPath, { recursive: true });
  }

  private async directory(candidate: string): Promise<DirectoryIdentity> {
    if (
      !(await requireSafeDirectory(this.dependencies.dataDir, candidate, {
        create: false,
        label: "Forge owned directory",
      }))
    )
      throw new Error("Worker directory disappeared.");
    return identity(candidate);
  }

  private async assertIdentity(expected: DirectoryIdentity): Promise<void> {
    const current = await this.directory(expected.path);
    assertDirectoryIdentity(expected, current, "Worker directory");
  }

  private serialize<T>(id: string, name: string, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    const key = this.manifest(id).filePath;
    const fields = { workerId: id, operation: name };
    const queued = performance.now();
    forgeLog(this.dependencies.logger, "debug", "runtime.queued", fields);
    const run = (ForgeRuntime.operations.get(key) ?? Promise.resolve()).then(() =>
      ForgeRuntime.logContext.run(fields, async () => {
        const started = performance.now();
        forgeLog(this.dependencies.logger, "info", "runtime.started", {
          ...fields, queueDurationMs: Math.round(started - queued),
        });
        try {
          const result = await operation();
          forgeLog(this.dependencies.logger, "info", "runtime.completed", {
            ...fields, durationMs: Math.round(performance.now() - started),
          });
          return result;
        } catch (error) {
          forgeLog(this.dependencies.logger, "warn", "runtime.failed", {
            ...fields, durationMs: Math.round(performance.now() - started),
            outcome: signal?.aborted ? "cancelled" : "failed",
          });
          throw error;
        }
      }),
    );
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    ForgeRuntime.operations.set(key, settled);
    void settled.then(() => {
      if (ForgeRuntime.operations.get(key) === settled)
        ForgeRuntime.operations.delete(key);
    });
    return run;
  }
}

class ForgeWorkspaceEvidenceState extends JsonStateFile {
  override async write(value: unknown): Promise<void> {
    const owned = value as Partial<OwnedWorkspace>;
    if (owned?.checkoutEvidence || owned?.gitHistory || owned?.disposableRemoval) await writeEvidenceReceipt(this, value);
    else await super.write(value);
  }
}

function safeId(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(id))
    throw new Error("Invalid Forge worker id.");
  return id;
}

function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(value);
}

function isCheckoutAllocationContents(value: unknown): value is ForgeRemovalContents[] {
  return isForgeRemovalContents(value) && value.some(entry => entry.path === ".git") &&
    value.every(entry => entry.path === ".git" || entry.path.startsWith(".git/"));
}

function isOwnedBatchSubset(value: unknown): value is OwnedBatchSubset {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const subset = value as Partial<OwnedBatchSubset>;
  return typeof subset.sourceId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(subset.sourceId) &&
    isCommitSha(subset.sourceHeadSha) && isCommitSha(subset.headSha) && isCommitSha(subset.baseSha) &&
    subset.headSha !== subset.baseSha &&
    Array.isArray(subset.excludedCommits) && subset.excludedCommits.length <= 1000 &&
    subset.excludedCommits.every(isCommitSha) && new Set(subset.excludedCommits).size === subset.excludedCommits.length &&
    (subset.excludedCommits.length ? subset.excludedCommits.at(-1) === subset.sourceHeadSha : subset.headSha === subset.sourceHeadSha) &&
    !subset.excludedCommits.includes(subset.headSha) &&
    isRetainedEvidencePaths(subset.excludedPaths);
}

function isRetainedPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 10_000 && value.every(file => typeof file === "string" && Boolean(file) && file.length <= 4096 &&
    !file.includes("\0") && !file.includes("\\") && !/^[a-z]:/iu.test(file) && !path.isAbsolute(file) &&
    file.split("/").every(part => part && part !== "." && part !== "..")) &&
    new Set(value).size === value.length;
}

function samePaths(left: string[], right: string[]): boolean {
  const expected = [...right].sort();
  return left.length === right.length && [...left].sort().every((file, index) => file === expected[index]);
}

function isRetainedEvidencePaths(value: unknown): value is string[] {
  return isRetainedPaths(value) && value.every(file => !file.split("/").includes(".git"));
}

function publicationFiles(files: string[], evidence: string[]): string[] {
  return [...new Set([...files, ...evidence])].sort();
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function explicitRetentionReason(explicitPaths: string[] = [], retainedPaths: string[]): string | undefined {
  const retained = explicitPaths.filter(file => retainedPaths.some(retained => file === retained || file.startsWith(`${retained}/`) || retained.startsWith(`${file}/`)));
  if (retained.length) return `Explicitly retained evidence (${retained.length} paths): ${retained.map(file => JSON.stringify(file)).join(", ").slice(0, 3800)}. Recover this evidence before discarding the checkout.`;
  const generatedSource = retainedPaths.filter(isGeneratedForgePath);
  if (generatedSource.length) return `Local source and repository state was preserved: ${generatedSource.map(file => JSON.stringify(file)).join(", ").slice(0, 3800)}. Recover this evidence before discarding the checkout.`;
}

function isPublicationOwnership(value: OwnedWorkspace): boolean {
  if (value.publicationAttemptId === undefined && value.publicationHandoffs === undefined) return true;
  if (value.role !== "worker" || typeof value.publicationAttemptId !== "string" ||
      !value.publicationHandoffs || typeof value.publicationHandoffs !== "object" || Array.isArray(value.publicationHandoffs) ||
      !Object.hasOwn(value.publicationHandoffs, value.publicationAttemptId)) return false;
  return Object.entries(value.publicationHandoffs).every(([attemptId, handoff]) =>
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(attemptId) && handoff && typeof handoff === "object" &&
    isCommitSha(handoff.headSha) && isRetainedPaths(handoff.retainedPaths) &&
    (handoff.retainedEvidencePaths === undefined || isRetainedEvidencePaths(handoff.retainedEvidencePaths)) &&
    (handoff.disposableGeneratedPaths === undefined || isRetainedEvidencePaths(handoff.disposableGeneratedPaths) &&
      handoff.disposableGeneratedPaths.every(file => !/[\u0000-\u001f\u007f-\u009f]/u.test(file) &&
        !publicationFiles(handoff.retainedPaths, handoff.retainedEvidencePaths ?? []).some(retained => pathsOverlap(file, retained))) &&
      isDisposableOutputs(handoff.disposableOutputs) && samePaths(handoff.disposableGeneratedPaths, handoff.disposableOutputs.map(output => output.path))) &&
    (handoff.evidenceFingerprint === undefined || typeof handoff.evidenceFingerprint === "string" && /^[a-f0-9]{64}$/u.test(handoff.evidenceFingerprint)) &&
    typeof handoff.fingerprint === "string" && /^[a-f0-9]{64}$/u.test(handoff.fingerprint));
}

function publicationAttemptMatchesHead(owned: OwnedWorkspace, attemptId: string, headSha: string, confirmed: boolean): boolean {
  const handoffHead = owned.publicationHandoffs?.[attemptId]?.headSha;
  return handoffHead === headSha || Boolean(confirmed && owned.baseUpdate?.expectedHeadSha === headSha &&
    owned.baseUpdate.headSha && owned.baseUpdate.headSha === handoffHead);
}

function isOwnedBaseUpdate(value: unknown): value is OwnedBaseUpdate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const update = value as Partial<OwnedBaseUpdate>;
  return isCommitSha(update.expectedHeadSha) && typeof update.baseBranch === "string" &&
    Boolean(update.baseBranch) && update.baseBranch === update.baseBranch.trim() &&
    !update.baseBranch.startsWith("-") && !/[\r\n\0]/u.test(update.baseBranch) &&
    (update.targetHeadSha === undefined || isCommitSha(update.targetHeadSha)) &&
    (update.headSha === undefined || Boolean(update.targetHeadSha) && isCommitSha(update.headSha));
}

function isOwnedIssueRebase(value: unknown): value is OwnedIssueRebase {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rebase = value as Partial<OwnedIssueRebase>;
  return isOwnedBaseUpdate(value) && isCommitSha(rebase.originalHeadSha) && isCommitSha(rebase.targetHeadSha) &&
    (rebase.publication === undefined || rebase.publication !== null && typeof rebase.publication === "object" && Boolean(rebase.headSha) &&
      rebase.publication.headSha === rebase.headSha && rebase.publication.expectedRemoteHeadSha === rebase.expectedHeadSha &&
      typeof rebase.publication.confirmed === "boolean");
}

function isReviewRefresh(value: unknown): value is OwnedReviewRefresh {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const refresh = value as Partial<OwnedReviewRefresh>;
  return isCommitSha(refresh.headSha) && isCommitSha(refresh.baseSha) &&
    typeof refresh.baseBranch === "string" && Boolean(refresh.baseBranch.trim()) &&
    !refresh.baseBranch.startsWith("-") && !/[\r\n\0]/u.test(refresh.baseBranch);
}

export function assertForgeOrigin(
  origin: string,
  repository: ForgeRepository,
): void {
  const api = validateRepository(repository);
  const hostname =
    repository.provider === "github" && api.hostname === "api.github.com"
      ? "github.com"
      : api.hostname;
  let remote: URL;
  try {
    remote = new URL(origin);
  } catch {
    throw new Error(
      "Origin must be the configured forge repository's HTTPS clone URL.",
    );
  }
  if (
    remote.protocol !== "https:" ||
    remote.search ||
    remote.hash ||
    remote.username ||
    remote.password ||
    remote.port !== api.port
  )
    throw new Error("Origin must use HTTPS without embedded secrets.");
  const remoteHost = remote.hostname;
  let remotePath = remote.pathname.replace(/^\//u, "");
  remotePath = remotePath.replace(/\.git$/u, "");
  const expectedPath = repository.projectPath;
  const matchesPath =
    repository.provider === "github"
      ? remotePath.toLowerCase() === expectedPath.toLowerCase()
      : remotePath === expectedPath;
  if (
    remoteHost.toLowerCase() !== hostname.toLowerCase() ||
    !matchesPath ||
    /[\r\n]/u.test(origin)
  )
    throw new Error("Origin does not match the configured forge repository.");
}

function isIdentity(value: unknown): value is DirectoryIdentity {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.path === "string" &&
    typeof item.dev === "string" &&
    typeof item.ino === "string" &&
    (item.durable === undefined || isDurableDirectoryIdentity(item.durable))
  );
}

async function identity(directory: string): Promise<DirectoryIdentity> {
  return readDirectoryIdentity(directory, "Worker directory");
}

async function optionalIdentity(
  directory: string,
): Promise<DirectoryIdentity | undefined> {
  try {
    return await identity(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function renameNewCheckout(allocation: DirectoryIdentity, destination: string): Promise<void> {
  if (process.platform !== "linux" || path.dirname(allocation.path) !== path.dirname(destination))
    throw new Error("Batch subset allocation requires Linux renameat2 within its owned checkout parent.");
  const parentPath = path.dirname(allocation.path);
  const expectedParent = await readDirectoryIdentity(parentPath, "Batch subset allocation parent");
  const parent = await fs.open(parentPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let source: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    assertDirectoryIdentity(expectedParent, await directoryIdentityFromHandle(parent, parentPath, "Batch subset allocation parent"), "Batch subset allocation parent");
    source = await fs.open(allocation.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    assertDirectoryIdentity(allocation, await directoryIdentityFromHandle(source, allocation.path, "Batch subset allocation"), "Batch subset allocation");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("python3", ["-I", "-S", "-c", checkoutAllocationRename, path.basename(allocation.path), path.basename(destination)],
        { stdio: ["ignore", "pipe", "ignore", parent.fd, source!.fd] });
      let output = "";
      let failure: Error | undefined;
      const timeout = setTimeout(() => {
        failure = new Error("Batch subset allocation rename exceeded its deadline; its directories were preserved.");
        child.kill("SIGKILL");
      }, 10_000);
      child.stdout!.on("data", chunk => {
        output += chunk;
        if (output.length > 256) {
          failure = new Error("Batch subset allocation rename returned invalid output; its directories were preserved.");
          child.kill("SIGKILL");
        }
      });
      child.once("error", error => {
        clearTimeout(timeout);
        reject(new Error("Batch subset allocation requires Python 3 and Linux renameat2 support.", { cause: error }));
      });
      child.once("close", code => {
        clearTimeout(timeout);
        if (!failure && code === 0 && !output) return resolve();
        const error = failure ?? new Error(output === "SOURCE_CHANGED\n"
          ? "Batch subset allocation ownership changed; the replacement and retained directories were preserved."
          : output === "EEXIST\n"
          ? "An unknown path appeared at the subset checkout destination; both directories were preserved."
          : "Batch subset allocation requires Python 3, Linux renameat2 and filesystem RENAME_NOREPLACE support; its directories were preserved.");
        if (/^E[A-Z0-9]+\n$/u.test(output)) Object.assign(error, { code: output.trim() });
        reject(error);
      });
    });
    assertDirectoryIdentity(expectedParent, await readDirectoryIdentity(parentPath, "Batch subset allocation parent"), "Batch subset allocation parent");
  } finally { await Promise.all([source?.close(), parent.close()]); }
}

const checkoutAllocationRename = String.raw`
import ctypes, errno, os, stat, sys
expected = os.fstat(4)
def same_source(name):
    current = os.stat(name, dir_fd=3, follow_symlinks=False)
    return stat.S_ISDIR(current.st_mode) and (current.st_dev, current.st_ino, current.st_uid) == (expected.st_dev, expected.st_ino, expected.st_uid)
libc = ctypes.CDLL(None, use_errno=True)
renameat2 = libc.renameat2
renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
renameat2.restype = ctypes.c_int
if not same_source(sys.argv[1]):
    print("SOURCE_CHANGED")
    sys.exit(1)
if renameat2(3, os.fsencode(sys.argv[1]), 3, os.fsencode(sys.argv[2]), 1) != 0:
    print(errno.errorcode.get(ctypes.get_errno(), "EUNKNOWN"))
    sys.exit(1)
if not same_source(sys.argv[2]):
    print("SOURCE_CHANGED")
    sys.exit(1)
os.fsync(3)
`;

interface GitDiagnostic {
  outcome?: "timeout" | "cancelled" | "output_limit" | "spawn_failed" | "exit_code";
  exitCode?: number | null;
}

interface GitSupervision {
  execution: ForgeExecution;
  launched?: true;
  release(): Promise<void>;
}

// No Git process can start until its owner durably records the dispatched phase.
const gitLaunchGate = 'import os, sys\nif os.read(0, 1) != b"1": sys.exit(125)\nos.dup2(os.open(os.devnull, os.O_RDONLY), 0)\nos.execvpe("git", ["git", *sys.argv[1:]], os.environ)';

async function git(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  environment?: NodeJS.ProcessEnv,
  diagnostic: GitDiagnostic = {},
  transport: ForgeGitTransport = "https",
  supervision?: GitSupervision,
): Promise<string> {
  signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    ...environment,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: transport === "owned_file" ? "file" : "https",
    GIT_ASKPASS: "/bin/false",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C",
    LC_ALL: "C",
  };
  for (const key of [
    "PATH",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
    "SystemRoot",
    "TEMP",
    "TMP",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const gitArgs = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "credential.helper=",
    "-c",
    "credential.interactive=false",
    "-c",
    "http.followRedirects=false",
    "-c",
    "http.sslVerify=true",
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    ...args,
  ];
  const child = spawn(
    supervision ? "python3" : "git",
    supervision ? ["-I", "-S", "-c", terminalSupervisorSource, supervision.execution.directory,
      String(process.pid), JSON.stringify(supervision.execution), "python3", "-I", "-S", "-c", gitLaunchGate, ...gitArgs] : gitArgs,
    {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: [supervision ? "pipe" : "ignore", "pipe", "pipe"],
    },
  );
  if (supervision && child.pid) supervision.launched = true;
  const supervisor = supervision && child.pid ? new TerminalSupervisor({
    pid: child.pid,
    onExit: listener => {
      const exited = (exitCode: number | null) => listener({ exitCode: exitCode ?? 125 });
      child.once("exit", exited);
      return { dispose: () => { child.off("exit", exited); } };
    },
    kill: requestedSignal => { child.kill(requestedSignal as NodeJS.Signals); },
  }, supervision.execution.directory, supervision.execution) : undefined;
  child.stdin?.on("error", () => undefined);
  let rejectOwnership: ((error: unknown) => void) | undefined;
  const unresolvedOwnership = new Promise<never>((_resolve, reject) => { rejectOwnership = reject; });
  void unresolvedOwnership.catch(() => undefined);
  const output: Buffer[] = [];
  const errorOutput: Buffer[] = [];
  let bytes = 0;
  let failure: unknown;
  const stop = (reason: unknown, outcome: GitDiagnostic["outcome"]): void => {
    if (failure) return;
    diagnostic.outcome = outcome;
    failure = reason ?? new Error("Git command was cancelled.");
    if (supervisor) void supervisor.terminate().catch(error => { rejectOwnership!(error); });
    else if (child.pid) {
      try {
        process.kill(
          process.platform === "win32" ? child.pid : -child.pid,
          "SIGKILL",
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure = error;
      }
    }
  };
  const collect = (chunk: Buffer, retain: boolean): void => {
    bytes += chunk.length;
    if (bytes > 2_000_000)
      stop(new Error("Git command exceeded its output limit."), "output_limit");
    else (retain ? output : errorOutput).push(chunk);
  };
  child.stdout!.on("data", (chunk: Buffer) => collect(chunk, true));
  child.stderr!.on("data", (chunk: Buffer) => collect(chunk, false));
  const abort = (): void => stop(signal?.reason, "cancelled");
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(
    () => stop(new Error("Git command exceeded its five minute deadline."), "timeout"),
    300_000,
  );
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", (error) => {
      diagnostic.outcome = "spawn_failed";
      failure = error;
    });
    child.once("close", resolve);
  });
  try {
    if (supervision && supervisor) {
      try {
        await supervisor.ready();
        if (failure) throw failure;
        await supervision.release();
        if (failure) throw failure;
        await new Promise<void>((resolve, reject) => child.stdin!.end("1", (error?: Error | null) => error ? reject(error) : resolve()));
      } catch (error) {
        stop(error, diagnostic.outcome ?? "spawn_failed");
      }
    }
    const code = await Promise.race([closed, unresolvedOwnership]);
    const supervisedExit = await supervisor?.completion;
    if (supervisedExit?.error) throw supervisedExit.error;
    diagnostic.exitCode = code;
    if (failure) throw failure;
    if (code !== 0) {
      diagnostic.outcome = "exit_code";
      if (args[0] === "push" && /refusing to allow a GitHub App to create or update workflow\b/iu.test(Buffer.concat(errorOutput).toString("utf8")))
        throw new Error("GitHub rejected workflow changes. Grant the worker App Workflows: write permission and approve it for this installation, then retry publishing.");
      if (args[0] === "push" && /\[(?:remote )?rejected\].*\((?:non-fast-forward|fetch first|stale info)\)/iu.test(Buffer.concat(errorOutput).toString("utf8")))
        throw new Error("Git rejected publication because the remote branch no longer matches the expected history or exact source lease. Refresh the published head before continuing; local work was preserved.");
      throw Object.assign(new Error(`Git ${args[0]} failed with exit code ${code}.`), { code });
    }
    return Buffer.concat(output).toString("utf8");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export interface ClaudeConversationBinding {
  key: "reviewConversation" | "batchConversation";
  sessionId: string;
}

function isClaudeConversationBinding(value: unknown, role: unknown): value is ClaudeConversationBinding {
  return isRecord(value) &&
    (value.key === "reviewConversation" && role === "reviewer" || value.key === "batchConversation" && role === "worker") &&
    typeof value.sessionId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value.sessionId) &&
    Object.keys(value).length === 2;
}

function isPublicationLease(value: unknown): value is ForgePublicationLease {
  return isRecord(value) && ["ci_repair", "rebase"].includes(String(value.purpose)) && isCommitSha(value.expectedRemoteHeadSha);
}

function isContinuationPublication(value: unknown): value is ForgeContinuationPublication {
  return isRecord(value) && isRecord(value.repository) &&
    ["github", "gitlab"].includes(String(value.repository.provider)) && typeof value.repository.apiUrl === "string" &&
    typeof value.repository.projectPath === "string" && typeof value.branch === "string" && Boolean(value.branch) &&
    typeof value.attemptId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(value.attemptId) && isCommitSha(value.previousHeadSha);
}

function copyContinuationPublication(value: ForgeContinuationPublication): ForgeContinuationPublication {
  if (!isContinuationPublication(value)) throw new Error("Continuation publication requires its exact repository, branch, attempt and original commit.");
  validateRepository(value.repository);
  return { repository: { ...value.repository }, branch: value.branch, attemptId: value.attemptId, previousHeadSha: value.previousHeadSha };
}

function sameContinuationRepository(value: ForgeContinuationPublication, repository: ForgeRepository, branch: string): boolean {
  return value.repository.provider === repository.provider && value.repository.apiUrl === repository.apiUrl &&
    value.repository.projectPath === repository.projectPath && value.branch === branch;
}

function sameContinuationPublication(left: ForgeContinuationPublication, right: ForgeContinuationPublication): boolean {
  return sameContinuationRepository(left, right.repository, right.branch) && left.attemptId === right.attemptId && left.previousHeadSha === right.previousHeadSha;
}

function isOwnedCompletedRewrite(value: unknown): value is OwnedCompletedRewrite {
  return isRecord(value) && typeof value.attemptId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(value.attemptId) &&
    isCommitSha(value.previousHeadSha) && isCommitSha(value.headSha) && value.previousHeadSha !== value.headSha && typeof value.confirmed === "boolean" &&
    (value.retired === undefined || value.retired === true) &&
    (value.dispatch === undefined || !value.confirmed && !value.retired && isRecord(value.dispatch) &&
      ["prepared", "dispatched"].includes(String(value.dispatch.phase)) && isRecord(value.dispatch.owner) &&
      isUuid(value.dispatch.owner.bootId) && typeof value.dispatch.owner.pidNamespace === "string" && /^pid:\[\d+\]$/u.test(value.dispatch.owner.pidNamespace) &&
      Number.isSafeInteger(value.dispatch.owner.pid) && (value.dispatch.owner.pid as number) > 0 &&
      typeof value.dispatch.owner.started === "string" && /^\d+$/u.test(value.dispatch.owner.started) &&
      isRecord(value.dispatch.execution) && isUuid(value.dispatch.execution.executionId) &&
      value.dispatch.execution.bootId === value.dispatch.owner.bootId && value.dispatch.execution.pidNamespace === value.dispatch.owner.pidNamespace &&
      typeof value.dispatch.execution.directory === "string" && isRecord(value.dispatch.execution.receiptDirectory) &&
      value.dispatch.execution.receiptDirectory.path === value.dispatch.execution.directory &&
      typeof value.dispatch.execution.receiptDirectory.dev === "string" && /^\d+$/u.test(value.dispatch.execution.receiptDirectory.dev) &&
      typeof value.dispatch.execution.receiptDirectory.ino === "string" && /^\d+$/u.test(value.dispatch.execution.receiptDirectory.ino) &&
      (value.dispatch.execution.receiptDirectory.durable === undefined || isDurableDirectoryIdentity(value.dispatch.execution.receiptDirectory.durable)));
}

async function gitOwnerIdentity(pid: number): Promise<{ started: string; state: string } | undefined> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (!fields[19] || !fields[0]) throw new Error("Completed rewrite dispatch owner identity could not be read.");
    return { started: fields[19], state: fields[0] };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

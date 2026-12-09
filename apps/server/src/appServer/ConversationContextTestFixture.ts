import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type { AgentAccount } from "@cloudx/shared";
import { onTestFinished, vi } from "vitest";

import { ArtifactStore } from "../../../../scripts/release/artifact-store.mjs";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import {
  manifestDigest,
  type ReleaseManifest,
} from "../../../../scripts/release/manifest.mjs";
import {
  admitDomainWriters,
  registerCoexistenceApproval,
  registerStateDomain,
  setProviderDefault,
  type ProviderRuntime,
  type ProviderJournalState,
  type ServiceQueryInput,
} from "../../../../scripts/release/provider-state.mjs";
import {
  InstallationOwner,
  type AccountAuthorityCheckpoint,
  type ConversationContextAccountBinding,
  type ConversationContextTarget,
} from "../../../../scripts/release/release-owner.mjs";
import {
  AgentAccountStore,
  type ConversationContextAuthoritySnapshot,
  type ConversationContextGrant,
} from "../agents/AgentAccountStore.js";
import { TabContextService } from "../context/TabContextService.js";
import type { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore, type AppServerContext } from "../sessionStore.js";
import type { AppServerTransport } from "./AppServerClient.js";

export async function createConversationContextFixture(
  options: {
    runtime?: LifecycleRuntime;
    sessionsDomain?: LifecycleDomainAdmission;
    workspaceDomain?: LifecycleDomainAdmission;
  } = {},
) {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-context-owner-"),
  );
  const cwd = await fs.realpath(root);
  const dataDir = path.join(root, "data");
  await fs.mkdir(dataDir);
  const account: AgentAccount = {
    id: "explicit-context-account",
    providerId: "codex",
    label: "Controlled context account",
    kind: "subscription",
    isDefault: true,
    createdAt: "2026-12-04T00:00:00.000Z",
  };
  await fs.writeFile(
    path.join(dataDir, "agent-accounts.json"),
    JSON.stringify({ version: 1, accounts: [account], importedProviders: [], credentialWriters: [] }),
  );
  const source = new AbortController();
  const authority: ConversationContextAuthoritySnapshot = {
    accountId: account.id,
    principalId: "controlled-principal",
    credentialRevision: "credential-1",
    sourceId: "controlled-source",
    sourceRevision: "source-1",
    nativePolicyRevision: "policy-1",
    meaning: {
      principalId: "controlled-principal",
      sourceId: "controlled-source",
      dataAccess: "codex-recent-conversations",
    },
    summary: ["Read recent conversation metadata from the controlled source."],
    signal: source.signal,
    assertCurrent: () => source.signal.throwIfAborted(),
  };
  const accounts = new AgentAccountStore(
    dataDir,
    { HOME: path.join(root, "home") },
    {
      conversationContextAuthority: { inspect: vi.fn(async () => authority) },
    },
  );
  await fs.writeFile(
    path.join(dataDir, "agent-accounts.json"),
    JSON.stringify({
      version: 1,
      importedProviders: [],
      credentialWriters: [],
      accounts: [
        {
          ...account,
          conversationContextPermission: {
            purpose: "conversation-context",
            decision: "allow",
            revision: 1,
            meaning: authority.meaning,
          },
        },
      ],
    }),
  );
  const binding = {
    generation: "controlled-generation",
    manifestDigest: "a".repeat(64),
  };
  const runtime =
    options.runtime ??
    new LifecycleRuntime({
      ...binding,
      readSelection: () => ({ lifecycle: binding, web: binding }),
      settle: async () => {},
    });
  if (!options.runtime) await runtime.openAdmission();
  const domain = options.sessionsDomain ?? runtime.domain("sessions");
  const sessions = new SessionStore(
    new PluginRegistry(),
    new PathPolicy([cwd]),
    new TabContextService(path.join(root, "context")),
  );
  sessions.setLifecycleAdmission(domain, options.workspaceDomain);
  onTestFinished(async () => {
    await sessions.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  const journal = new ReleaseJournal(path.join(root, "installation"));
  const store = new ArtifactStore({ root: path.join(root, "artifacts") });
  // Only artifact availability is controlled. The original owners validate every authority binding.
  vi.spyOn(store, "has").mockResolvedValue(true);
  const component = {
    id: "native",
    version: "controlled",
    digest: `sha256:${"b".repeat(64)}`,
    size: 1,
    installedBytes: 1,
    inodes: 2,
    source: {
      format: "tar" as const,
      url: "https://invalid.example/controlled-never-downloaded",
      provenance: "controlled-source-test",
    },
    dependencies: [],
    files: [],
  };
  const manifest: ReleaseManifest = {
    schema: 3,
    release: "controlled",
    platform: `${process.platform}-${process.arch}`,
    components: [component],
    contracts: { lifecycle: 1, broker: 1, state: "controlled" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 1,
      fixtureInodes: 2,
      headroomBytes: 1,
      headroomInodes: 2,
    },
    checks: [],
  };
  const selectedRuntime: ProviderRuntime = {
    id: "controlled-native",
    provider: "codex",
    manifestDigest: manifestDigest(manifest),
    entryComponentIds: [component.id],
    components: [component.digest],
  };
  const policyDigest = `sha256:${"c".repeat(64)}`,
    configurationDigest = `sha256:${"d".repeat(64)}`;
  const domainRoot = path.join(root, "native-state");
  await fs.mkdir(domainRoot);
  await journal.withTransaction((state) => {
    const providers = state as unknown as ProviderJournalState;
    state.operations.controlled = {
      id: "controlled",
      attempt: "controlled",
      expectedGeneration: 0,
      previous: null,
      stage: "ready",
      diagnostic: null,
      receipt: null,
      manifestDigest: selectedRuntime.manifestDigest,
      manifest,
    };
    registerStateDomain(providers, {
      id: "controlled-domain",
      provider: "codex",
      roots: [{ purpose: "home", path: domainRoot }],
      origin: "new",
      ownership: {
        status: "exclusive",
        receiptDigest: `sha256:${"e".repeat(64)}`,
      },
      configurationDigest,
      accountPolicyDigest: policyDigest,
    });
    registerCoexistenceApproval(providers, {
      id: "controlled-writers",
      provider: "codex",
      runtimes: [selectedRuntime],
      configurationDigest,
      accountPolicyDigest: policyDigest,
      resumePairs: [],
      evidenceDigest: `sha256:${"f".repeat(64)}`,
    });
    admitDomainWriters(providers, {
      domainId: "controlled-domain",
      approvalId: "controlled-writers",
    });
    setProviderDefault(providers, {
      provider: "codex",
      domainId: "controlled-domain",
      runtimeId: selectedRuntime.id,
    });
  });
  const accountBinding: ConversationContextAccountBinding = {
    purpose: "conversation-context",
    accountId: account.id,
    permissionRevision: 1,
    principalId: authority.principalId,
    credentialRevision: authority.credentialRevision,
    sourceId: authority.sourceId,
    sourceRevision: authority.sourceRevision,
    nativePolicyRevision: authority.nativePolicyRevision,
    meaning: { ...authority.meaning },
  };
  const target: ConversationContextTarget = {
    approvalReceiptRef: "controlled-updater-target",
    domainId: "controlled-domain",
    runtime: selectedRuntime,
    policyDigest,
    configurationDigest,
  };
  const identity = runtime.identity();
  const checkpoint: AccountAuthorityCheckpoint = {
    receiptId: "controlled-account-checkpoint",
    binding: {
      account: accountBinding,
      successor: {
        instanceId: identity.instanceId,
        generation: identity.generation,
      },
      permissionCheckpointId: "controlled-permission-checkpoint",
      predecessor: null,
      target,
    },
    proof: { kind: "initialization", receiptRef: "controlled-initialization" },
  };
  const installation = new InstallationOwner({
    journal,
    store,
    serviceRuntime: runtime,
    serviceAccountAuthority: {
      assertCurrent: (grant, scope) =>
        accounts.assertConversationContextServiceGrant(
          grant as ConversationContextGrant,
          scope,
        ),
    },
    accountAuthorityCheckpointSource: {
      currentAccountAuthorityCheckpoint: async () => checkpoint.receiptId,
      readAccountAuthorityCheckpoint: async (ref) =>
        ref === checkpoint.receiptId ? structuredClone(checkpoint) : undefined,
    },
    approvedTargetSource: {
      assertCurrentApprovedTarget: () => {},
      readApprovedTargetReceipt: async (ref) =>
        ref === target.approvalReceiptRef
          ? {
              receiptId: ref,
              account: structuredClone(accountBinding),
              target: structuredClone(target),
            }
          : undefined,
    },
  });
  accounts.bindInstallationOwner(installation);
  const executions = new WeakMap<
    AppServerContext,
    ServiceQueryInput["execution"]
  >();
  const serviceExecution = (
    owner: AppServerContext,
  ): ServiceQueryInput["execution"] => {
    owner.assertActive();
    let execution = executions.get(owner);
    if (!execution) {
      execution = {
        executionId: randomUUID(),
        bootId: randomUUID(),
        pidNamespace: "pid:[1234]",
        owner: {
          kind: "service",
          serviceId: "voice-context",
          lifecycleInstanceId: identity.instanceId,
          lifecycleGeneration: identity.generation,
          taskId: randomUUID(),
          voiceRequestId: randomUUID(),
        },
      };
      executions.set(owner, execution);
    }
    return execution;
  };
  let listener: ((message: Record<string, unknown>) => void) | undefined;
  const transport: AppServerTransport = {
    send: vi.fn((message) => {
      if (typeof message.id === "number")
        listener?.({ id: message.id, result: { data: [] } });
    }),
    onMessage: (callback) => {
      listener = callback;
    },
    close: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  const permission = async (decision: "allow" | "revoke") => {
    const view = await accounts.conversationContextView(account.id);
    return accounts.setConversationContextPermission({
      accountId: account.id,
      purpose: "conversation-context",
      decision,
      expectedView: view.viewRevision,
    });
  };
  const authorization = {
    accounts,
    installation,
    checkpointRef: checkpoint.receiptId,
    serviceExecution,
  };
  return {
    root,
    cwd,
    dataDir,
    accountId: account.id,
    accounts,
    sessions,
    domain,
    transport,
    runtime,
    journal,
    installation,
    checkpointRef: checkpoint.receiptId,
    authorization,
    authority,
    source,
    allow: () => permission("allow"),
    revoke: () => permission("revoke"),
    withGrant: <T,>(
      operation: (
        owner: AppServerContext,
        grant: ConversationContextGrant,
      ) => Promise<T>,
    ) =>
      sessions.withAppServerContext(undefined, async (owner) => {
        const grant = await accounts.authorizeConversationContext(
          account.id,
          owner,
          installation,
          {
            query: { method: "thread/list", cwd, limit: 10 },
            checkpointRef: checkpoint.receiptId,
            execution: serviceExecution(owner),
          },
        );
        owner.bindConversationContext(accounts, grant);
        return operation(owner, grant);
      }),
  };
}

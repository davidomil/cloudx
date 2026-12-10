import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { manifestDigest } from "./manifest.mjs";
import { ReleaseJournal, dependencyRoots } from "./journal.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import {
  registerStateDomain,
  registerCoexistenceApproval,
  admitDomainWriters,
} from "./provider-state.mjs";
import { AgentAccountStore } from "../../apps/server/src/agents/AgentAccountStore.ts";

const digest = (text) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
const directories = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

async function fixture(provider = "codex") {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-ordinary-journal-"),
  );
  directories.push(directory);
  const journal = new ReleaseJournal(directory);
  const manifest = {
    components: [
      { id: "native", digest: digest("native"), dependencies: ["adapter"] },
      { id: "adapter", digest: digest("adapter"), dependencies: ["helper"] },
      { id: "helper", digest: digest("helper"), dependencies: [] },
    ],
  };
  const runtime = {
    id: `approved-${provider}`,
    provider,
    manifestDigest: manifestDigest(manifest),
    entryComponentIds: ["native"],
    components: manifest.components.map((c) => c.digest).sort(),
  };
  const input = {
    leaseId: "original-plan",
    provider,
    domainId: "original-domain",
    runtimeId: runtime.id,
    accountId: "explicit-account",
    principalId: "original-principal",
    sourceId: "original-source",
    sourceRevision: "source-1",
    credentialRevision: "credential-1",
    nativePolicyRevision: "policy-1",
    policyDigest: digest("account-policy"),
    configurationDigest: digest("configuration"),
    operation: {
      kind: "voice-plan",
      model: provider === "codex" ? "gpt-5" : "claude-sonnet-4-5",
      promptDigest: digest("prompt"),
      schemaDigest: digest("schema"),
    },
    execution: {
      executionId: randomUUID(),
      bootId: randomUUID(),
      pidNamespace: "pid:[1234]",
      owner: {
        kind: "service",
        serviceId: "voice-planner",
        lifecycleInstanceId: randomUUID(),
        lifecycleGeneration: "generation-7",
        taskId: randomUUID(),
        voiceRequestId: randomUUID(),
        attemptId: randomUUID(),
      },
    },
  };
  await journal.withTransaction((state) => {
    state.operations.approved = {
      id: "approved",
      stage: "ready",
      manifestDigest: runtime.manifestDigest,
      manifest,
    };
    registerStateDomain(state, {
      id: input.domainId,
      provider,
      origin: "new",
      roots: [{ purpose: "home", path: path.join(directory, "original-home") }],
      ownership: {
        status: "exclusive",
        receiptDigest: digest("original-domain"),
      },
      accountPolicyDigest: input.policyDigest,
      configurationDigest: input.configurationDigest,
    });
    registerCoexistenceApproval(state, {
      id: "original-writers",
      provider,
      runtimes: [runtime],
      accountPolicyDigest: input.policyDigest,
      configurationDigest: input.configurationDigest,
      resumePairs: [],
      evidenceDigest: digest("approved-writer-set"),
    });
    admitDomainWriters(state, {
      domainId: input.domainId,
      approvalId: "original-writers",
    });
  });
  let inTransaction = false;
  const transaction = journal.withTransaction.bind(journal);
  journal.withTransaction = vi.fn((change) =>
    transaction((state) => {
      inTransaction = true;
      try {
        const result = change(state);
        expect(result?.then).toBeUndefined();
        return result;
      } finally {
        inTransaction = false;
      }
    }),
  );
  const requestGrant = {};
  const accountGrant = {};
  let current = true;
  const requestOwner = {
    assertCurrent: vi.fn((grant, execution) => {
      if (
        grant !== requestGrant ||
        !current ||
        JSON.stringify(execution) !== JSON.stringify(input.execution)
      )
        throw new Error("Original request is no longer current.");
    }),
  };
  const accountOwner = {
    assertExecutionCurrent: vi.fn((grant, binding) => {
      if (
        grant !== accountGrant ||
        !current ||
        binding.accountId !== input.accountId ||
        binding.principalId !== input.principalId ||
        binding.sourceRevision !== input.sourceRevision ||
        binding.credentialRevision !== input.credentialRevision ||
        binding.nativePolicyRevision !== input.nativePolicyRevision
      )
        throw new Error("Original account/source/policy is no longer current.");
    }),
  };
  const store = {
    has: vi.fn(async () => {
      expect(inTransaction).toBe(false);
      return true;
    }),
  };
  const serviceRuntime = {
    identity: () => ({
      instanceId: input.execution.owner.lifecycleInstanceId,
      generation: input.execution.owner.lifecycleGeneration,
    }),
    admit: vi.fn(async () => {
      expect(inTransaction).toBe(false);
    }),
  };
  const receipts = new Map();
  const originalOptions = {
    journal,
    store,
    serviceRuntime,
    serviceAccountAuthority: accountOwner,
    serviceExecutionAuthority: requestOwner,
    ordinaryServiceLaunchAuthority: {
      readLaunchReceipt: vi.fn(async (ref) => {
        expect(inTransaction).toBe(false);
        return receipts.get(ref);
      }),
    },
    settlementAuthority: {
      verifySettlement: vi.fn(async ({ receiptRef }) => {
        expect(inTransaction).toBe(false);
        const receipt = receipts.get(receiptRef);
        if (!receipt) throw new Error("Original settlement remains unknown.");
        return receipt;
      }),
    },
  };
  const owner = new InstallationOwner(originalOptions);
  const options = { requestGrant, accountGrant };
  return {
    owner,
    originalOptions,
    journal,
    input,
    runtime,
    options,
    receipts,
    store,
    requestOwner,
    accountOwner,
    directory,
    permitLegacyTransaction: () => {
      journal.withTransaction = transaction;
    },
    invalidate: () => {
      current = false;
    },
  };
}

it("persists one complete ordinary intent and count in the original FULL journal before dispatch", async () => {
  const f = await fixture();
  const before = await f.journal.read();
  const target = await f.owner.resolveServiceExecutionTarget(
    f.input,
    f.options,
  );
  expect((await f.journal.read()).revision).toBe(before.revision);
  expect(target.runtime).toEqual(f.runtime);
  const { launchScope: scope } = await f.owner.acceptServiceExecution(
    f.input,
    f.options,
  );
  const state = await f.journal.read();
  expect(state.leases[f.input.leaseId]).toMatchObject({
    kind: "pending",
    stage: "accepted",
    components: f.runtime.components,
  });
  expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({
    [f.runtime.id]: 1,
  });
  expect(state.revision).toBe(before.revision + 1);
  expect(state.providerDefaults).toEqual({});
  expect(f.store.has).not.toHaveBeenCalled();
  await f.owner.verifyServiceExecutionDependencies({ scope, ...f.options });
  await f.owner.dispatchServiceExecution({ scope, ...f.options });
  expect((await f.journal.read()).leases[f.input.leaseId].stage).toBe(
    "dispatched",
  );
  expect(f.store.has).toHaveBeenCalledTimes(6);
});

it.each(["account", "request", "lifecycle"])(
  "refuses missing original %s authority before artifact work or journal mutation",
  async (missing) => {
    const f = await fixture();
    const before = await f.journal.read();
    const setup = { ...f.originalOptions };
    if (missing === "account") delete setup.serviceAccountAuthority;
    if (missing === "request") delete setup.serviceExecutionAuthority;
    if (missing === "lifecycle") delete setup.serviceRuntime;
    const owner = new InstallationOwner(setup);
    await expect(
      owner.acceptServiceExecution(f.input, f.options),
    ).rejects.toThrow();
    expect(f.store.has).not.toHaveBeenCalled();
    expect(await f.journal.read()).toEqual(before);
  },
);

it.each(["account", "request"])(
  "rejects a caller-created %s grant without issuing private-purpose permission",
  async (foreign) => {
    const f = await fixture();
    const before = await f.journal.read();
    await expect(
      f.owner.acceptServiceExecution(f.input, {
        ...f.options,
        [foreign === "account" ? "accountGrant" : "requestGrant"]: {},
      }),
    ).rejects.toThrow();
    expect(f.store.has).not.toHaveBeenCalled();
    expect(await f.journal.read()).toEqual(before);
    expect(f.accountOwner.assertCurrent).toBeUndefined();
  },
);

it("rechecks currentness after dependency awaits and retains its already protected intent", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceExecution(
    f.input,
    f.options,
  );
  const before = await f.journal.read();
  f.store.has.mockImplementationOnce(async () => {
    f.invalidate();
    return true;
  });
  await expect(
    f.owner.verifyServiceExecutionDependencies({ scope, ...f.options }),
  ).rejects.toThrow("no longer current");
  expect(await f.journal.read()).toEqual(before);
});

it("preserves the original dependency failure and complete pending roots before preparation", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceExecution(
    f.input,
    f.options,
  );
  const failure = new Error("Original artifact observation failed.");
  f.store.has.mockRejectedValueOnce(failure);
  await expect(
    f.owner.verifyServiceExecutionDependencies({ scope, ...f.options }),
  ).rejects.toBe(failure);
  const state = await f.journal.read();
  expect(state.leases[f.input.leaseId].stage).toBe("accepted");
  expect([...dependencyRoots(state)].sort()).toEqual(f.runtime.components);
});

it("does not admit or release ordinary service leases through the general lease API", async () => {
  const f = await fixture();
  await expect(
    f.owner.acquireLease({
      id: "bypass",
      kind: "pending",
      components: f.runtime.components,
      consumer: { type: "service-execution" },
      runtime: f.runtime,
    }),
  ).rejects.toThrow("service admission");
  const { launchScope: scope } = await f.owner.acceptServiceExecution(
    f.input,
    f.options,
  );
  // The ordinary consumer marker itself is sufficient to close the generic path.
  await f.journal.withTransaction((state) => {
    delete state.leases[scope.resourceId].execution;
  });
  f.permitLegacyTransaction();
  await expect(
    f.owner.releaseLease({ leaseId: scope.resourceId, receiptRef: "invented" }),
  ).rejects.toThrow("service settlement");
  expect((await f.journal.read()).leases[scope.resourceId].kind).toBe(
    "pending",
  );
});

it("retains the accepted intent when cancellation prevents dispatch", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceExecution(
    f.input,
    f.options,
  );
  const controller = new AbortController();
  const failure = new Error("Original request canceled.");
  controller.abort(failure);
  await expect(
    f.owner.dispatchServiceExecution({
      scope,
      ...f.options,
      signal: controller.signal,
    }),
  ).rejects.toBe(failure);
  const state = await f.journal.read();
  expect(state.leases[f.input.leaseId].stage).toBe("accepted");
  expect([...dependencyRoots(state)].sort()).toEqual(f.runtime.components);
});

it("does not wait for original launch or settlement under journal locks and consumes exact receipts once", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceExecution(
    f.input,
    f.options,
  );
  await f.owner.dispatchServiceExecution({ scope, ...f.options });
  f.receipts.set("original-launch", {
    receiptId: "original-launch",
    outcome: "started",
    scope,
    processReceiptDigest: digest("original-process"),
    identityReceiptDigest: digest("original-identity"),
  });
  await f.owner.recordServiceExecutionLaunch({
    scope,
    receiptRef: "original-launch",
  });
  await expect(
    f.owner.completeServiceExecution({ scope, receiptRef: "unknown" }),
  ).rejects.toThrow("remains unknown");
  expect((await f.journal.read()).leases[f.input.leaseId].kind).toBe("live");
  f.receipts.set("original-completion", {
    receiptId: "original-completion",
    outcome: "completed",
    scope: {
      purpose: "execution",
      resourceId: scope.resourceId,
      revision: scope.revision,
      execution: scope.execution,
    },
    admissionClosed: true,
    effectsSettled: true,
    writerLeaseReleased: true,
  });
  await f.owner.completeServiceExecution({
    scope,
    receiptRef: "original-completion",
  });
  expect(
    await f.owner.reconcileServiceExecution({
      scope,
      receiptRef: "original-completion",
    }),
  ).toEqual({ status: "released", receiptRef: "original-completion" });
  await expect(
    f.owner.completeServiceExecution({
      scope,
      receiptRef: "original-completion",
    }),
  ).rejects.toThrow();
});

it("reconstructs unknown dispatch as protected work and never replays it", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceExecution(
    f.input,
    f.options,
  );
  await f.owner.dispatchServiceExecution({ scope, ...f.options });
  await f.owner.quarantineServiceExecution({
    scope,
    reason: "Original launch outcome is unknown.",
  });
  const reconstructed = new InstallationOwner(f.originalOptions);
  await expect(
    reconstructed.dispatchServiceExecution({ scope, ...f.options }),
  ).rejects.toThrow();
  await expect(
    reconstructed.reconcileServiceExecution({ scope, receiptRef: "unknown" }),
  ).rejects.toThrow();
  const state = await f.journal.read();
  expect(state.leases[f.input.leaseId]).toMatchObject({
    kind: "pending",
    stage: "quarantined",
    quarantinedFrom: "dispatched",
  });
  expect([...dependencyRoots(state)].sort()).toEqual(f.runtime.components);
});

it.each(["accepted", "dispatched", "live", "quarantined"])(
  "reconstructs %s ordinary work as a durable account credential-mutation fence",
  async (stage) => {
    const f = await fixture();
    const { launchScope: scope } = await f.owner.acceptServiceExecution(
      f.input,
      f.options,
    );
    if (stage !== "accepted")
      await f.owner.dispatchServiceExecution({ scope, ...f.options });
    if (stage === "live") {
      f.receipts.set("original-launch", {
        receiptId: "original-launch",
        outcome: "started",
        scope,
        processReceiptDigest: digest("original-process"),
        identityReceiptDigest: digest("original-identity"),
      });
      await f.owner.recordServiceExecutionLaunch({
        scope,
        receiptRef: "original-launch",
      });
    }
    if (stage === "quarantined")
      await f.owner.quarantineServiceExecution({
        scope,
        reason: "Original writer remains unknown.",
      });
    const before = await f.journal.read();
    const reconstructed = new InstallationOwner(f.originalOptions);
    await expect(
      reconstructed.fenceAccountCredentialMutation(
        f.input.accountId,
        "deletion",
      ),
    ).rejects.toThrow("must settle");
    expect(await f.journal.read()).toEqual(before);
    expect([...dependencyRoots(await f.journal.read())].sort()).toEqual(
      f.runtime.components,
    );
  },
);

it("permits credential mutation only after original once-only settlement releases the ordinary allocation", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceExecution(
    f.input,
    f.options,
  );
  f.receipts.set("original-non-dispatch", {
    receiptId: "original-non-dispatch",
    outcome: "not-dispatched",
    scope: {
      purpose: "execution",
      resourceId: scope.resourceId,
      revision: scope.revision,
      execution: scope.execution,
    },
    admissionClosed: true,
    effectsSettled: true,
    writerLeaseReleased: true,
  });
  await f.owner.completeServiceExecution({
    scope,
    receiptRef: "original-non-dispatch",
  });
  await f.owner.fenceAccountCredentialMutation(f.input.accountId, "deletion");
  expect(
    (await f.journal.read()).handoffs[`account-authority:${f.input.accountId}`]
      .credentialWriter,
  ).toBe("unresolved-deletion");
});

async function accountFixture(provider = "codex") {
  const f = await fixture(provider);
  const dataDir = path.join(f.directory, "accounts");
  await fs.mkdir(dataDir);
  await fs.writeFile(
    path.join(dataDir, "agent-accounts.json"),
    JSON.stringify({
      version: 1,
      importedProviders: [],
      credentialWriters: [],
      accounts: [
        {
          id: f.input.accountId,
          providerId: provider,
          label: "Explicit account A",
          kind: "subscription",
          isDefault: true,
          createdAt: "2026-12-04T00:00:00.000Z",
        },
      ],
    }),
  );
  const controller = new AbortController();
  const { leaseId, execution, operation, ...binding } = f.input;
  let originalSnapshot;
  const authority = {
    inspect: vi.fn(async (account) => {
      const accountHome = accounts.home(account);
      const nativeHome =
        provider === "codex"
          ? path.join(f.directory, "original-home")
          : undefined;
      originalSnapshot = {
        binding,
        command: `/approved/${provider}`,
        environment: {
          HOME: dataDir,
          ...(nativeHome ? { CODEX_HOME: nativeHome } : {}),
        },
        accountHome,
        nativeHome,
        providerHome: accounts.providerHome(provider),
        accountEnvironment:
          provider === "codex"
            ? { CODEX_HOME: accountHome }
            : { CLAUDE_CONFIG_DIR: accountHome },
        signal: controller.signal,
        assertCurrent() {
          if (this !== originalSnapshot)
            throw new Error("Original snapshot receiver changed.");
          controller.signal.throwIfAborted();
        },
      };
      return originalSnapshot;
    }),
  };
  const accounts = new AgentAccountStore(
    dataDir,
    { HOME: dataDir },
    { plannerExecutionAuthority: authority },
  );
  const view = await accounts.configuredPlannerAccounts(operation.model);
  const request = Object.freeze({
    execution,
    model: operation.model,
    signal: controller.signal,
    selection: Object.freeze({
      plannerAccountId: f.input.accountId,
      plannerAccountRevision: view.revision,
    }),
  });
  accounts.bindPlannerRequests({
    assertPlannerRequest(candidate, expected) {
      controller.signal.throwIfAborted();
      if (
        candidate !== request ||
        JSON.stringify(expected) !== JSON.stringify(execution)
      )
        throw new Error("Foreign original request.");
    },
  });
  const owner = new InstallationOwner({
    ...f.originalOptions,
    serviceAccountAuthority: {
      assertExecutionCurrent: (grant, scope) =>
        accounts.assertPlannerExecutionGrant(grant, scope),
    },
    serviceExecutionAuthority: {
      assertCurrent: (grant, expected) =>
        accounts.assertPlannerRequest(grant, expected),
    },
  });
  accounts.bindInstallationOwner(owner);
  return {
    ...f,
    accounts,
    owner,
    request,
    authority,
    controller,
    snapshot: () => originalSnapshot,
  };
}

it.each(["codex", "claude"])(
  "reserves through the actual AccountStore and original journal before any %s runner preparation",
  async (provider) => {
    const f = await accountFixture(provider);
    const permission = vi.spyOn(f.accounts, "conversationContextView");
    const run = vi.fn(async (prepared) => {
      const state = await f.journal.read();
      expect(state.leases[prepared.scope.resourceId]).toMatchObject({
        kind: "pending",
        stage: "accepted",
        components: f.runtime.components,
      });
      expect(prepared.scope).toMatchObject({
        provider,
        accountId: f.input.accountId,
        principalId: f.input.principalId,
        sourceId: f.input.sourceId,
        sourceRevision: f.input.sourceRevision,
        credentialRevision: f.input.credentialRevision,
        nativePolicyRevision: f.input.nativePolicyRevision,
        runtime: f.runtime,
      });
      expect(prepared.command).toBe(`/approved/${provider}`);
      await prepared.dispatch();
      expect(
        (await f.journal.read()).leases[prepared.scope.resourceId].stage,
      ).toBe("dispatched");
      return "A runner result does not settle original native writers.";
    });
    await expect(
      f.accounts.runPlannerExecution(f.request, f.input.operation, run),
    ).rejects.toThrow("launch/effect/writer settlement is not available");
    expect(run).toHaveBeenCalledOnce();
    expect(permission).not.toHaveBeenCalled();
    const state = await f.journal.read();
    const [lease] = Object.values(state.leases);
    expect(lease).toMatchObject({
      kind: "pending",
      stage: "quarantined",
      quarantinedFrom: "dispatched",
    });
    expect([...dependencyRoots(state)].sort()).toEqual(f.runtime.components);
  },
);

it("cancels the original AccountStore preparation after reservation without running or dropping its protected intent", async () => {
  const f = await accountFixture();
  const failure = new Error(
    "Original account request canceled during dependency verification.",
  );
  f.store.has.mockImplementationOnce(async () => {
    f.controller.abort(failure);
    return true;
  });
  const run = vi.fn();
  await expect(
    f.accounts.runPlannerExecution(f.request, f.input.operation, run),
  ).rejects.toBe(failure);
  expect(run).not.toHaveBeenCalled();
  const state = await f.journal.read();
  const [lease] = Object.values(state.leases);
  expect(lease).toMatchObject({
    kind: "pending",
    stage: "quarantined",
    quarantinedFrom: "accepted",
  });
  expect([...dependencyRoots(state)].sort()).toEqual(f.runtime.components);
});

it("keeps the original launch tuple when the producer snapshot changes across dependency awaits", async () => {
  const f = await accountFixture();
  let approved;
  f.store.has.mockImplementationOnce(async () => {
    const snapshot = f.snapshot();
    approved = {
      command: snapshot.command,
      accountHome: snapshot.accountHome,
      providerHome: snapshot.providerHome,
      nativeHome: snapshot.nativeHome,
      environment: { ...snapshot.environment },
      accountEnvironment: { ...snapshot.accountEnvironment },
    };
    snapshot.command = "/foreign/native";
    snapshot.accountHome = "/foreign/account";
    snapshot.providerHome = "/foreign/provider";
    snapshot.nativeHome = "/foreign/native-home";
    snapshot.environment.HOME = "/foreign/home";
    snapshot.accountEnvironment.CODEX_HOME = "/foreign/credential";
    snapshot.assertCurrent = () => {
      throw new Error(
        "A replacement currentness callback is not the original authority.",
      );
    };
    return true;
  });
  const run = vi.fn(async (prepared) => {
    expect(prepared).toMatchObject(approved);
  });
  await expect(
    f.accounts.runPlannerExecution(f.request, f.input.operation, run),
  ).rejects.toThrow("launch/effect/writer settlement is not available");
  expect(run).toHaveBeenCalledOnce();
});

it("binds the original ordinary operation before asynchronous account authority inspection", async () => {
  const f = await accountFixture();
  const originalOperation = structuredClone(f.input.operation);
  const inspect = f.authority.inspect.getMockImplementation();
  f.authority.inspect.mockImplementationOnce(async (account, request) => {
    f.input.operation.promptDigest = digest(
      "changed while inspecting authority",
    );
    return inspect(account, request);
  });
  const run = vi.fn(async (prepared) => {
    expect(prepared.scope.operation).toEqual(originalOperation);
  });
  await expect(
    f.accounts.runPlannerExecution(f.request, f.input.operation, run),
  ).rejects.toThrow("launch/effect/writer settlement is not available");
  expect(run).toHaveBeenCalledOnce();
});

it("refuses an asynchronous currentness flag before admitting any ordinary account work", async () => {
  const f = await accountFixture();
  const before = await f.journal.read();
  const inspect = f.authority.inspect.getMockImplementation();
  f.authority.inspect.mockImplementationOnce(async (account, request) => {
    const snapshot = await inspect(account, request);
    snapshot.assertCurrent = async () => undefined;
    return snapshot;
  });
  const run = vi.fn();
  await expect(
    f.accounts.runPlannerExecution(f.request, f.input.operation, run),
  ).rejects.toThrow("synchronous");
  expect(run).not.toHaveBeenCalled();
  expect(await f.journal.read()).toEqual(before);
});

it("accepts only the original live prepared handle and its exact reserved input meaning", async () => {
  const f = await accountFixture();
  let captured;
  const run = vi.fn(async (prepared) => {
    captured = prepared;
    expect(() =>
      AgentAccountStore.assertPreparedPlannerExecution(prepared, {
        model: f.request.model,
        prompt: "prompt",
        schema: "schema",
      }),
    ).not.toThrow();
    for (const meaning of [
      { model: "another-model", prompt: "prompt", schema: "schema" },
      { model: f.request.model, prompt: "another prompt", schema: "schema" },
      { model: f.request.model, prompt: "prompt", schema: "another schema" },
    ])
      expect(() =>
        AgentAccountStore.assertPreparedPlannerExecution(prepared, meaning),
      ).toThrow("reserved operation");
    expect(() =>
      AgentAccountStore.assertPreparedPlannerExecution({ ...prepared }),
    ).toThrow("original reserved planner execution");
  });
  await expect(
    f.accounts.runPlannerExecution(f.request, f.input.operation, run),
  ).rejects.toThrow("launch/effect/writer settlement is not available");
  expect(run).toHaveBeenCalledOnce();
  expect(() =>
    AgentAccountStore.assertPreparedPlannerExecution(captured),
  ).toThrow("original reserved planner execution");
});

it.each(["missing", "environment-mismatch", "outside-domain"])(
  "refuses %s Codex native-home authority before runner work",
  async (difference) => {
    const f = await accountFixture();
    const inspect = f.authority.inspect.getMockImplementation();
    f.authority.inspect.mockImplementationOnce(async (account, request) => {
      const snapshot = await inspect(account, request);
      if (difference === "missing") delete snapshot.nativeHome;
      if (difference === "environment-mismatch")
        snapshot.environment.CODEX_HOME = "/foreign/home";
      if (difference === "outside-domain")
        snapshot.nativeHome = snapshot.environment.CODEX_HOME = "/foreign/home";
      return snapshot;
    });
    const run = vi.fn();
    await expect(
      f.accounts.runPlannerExecution(f.request, f.input.operation, run),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    const state = await f.journal.read();
    if (difference === "outside-domain") {
      expect(Object.values(state.leases)[0]).toMatchObject({
        kind: "pending",
        stage: "quarantined",
        quarantinedFrom: "accepted",
      });
      expect([...dependencyRoots(state)].sort()).toEqual(f.runtime.components);
    } else expect(state.leases).toEqual({});
  },
);

it("joins the original failed planner after return and preserves its credentials during later deletion", async () => {
  const f = await accountFixture();
  const account = (
    await f.accounts.resolvePlannerSelection(
      f.request.selection,
      f.request.model,
    )
  ).account;
  const credentialHome = f.accounts.home(account);
  await fs.mkdir(credentialHome, { recursive: true });
  const credential = path.join(credentialHome, "source-fixture");
  await fs.writeFile(
    credential,
    "Original owned credential fixture; no native format.",
  );
  const primary = new Error("Original planner writer did not settle.");
  await expect(
    f.accounts.runPlannerExecution(f.request, f.input.operation, async () => {
      throw primary;
    }),
  ).rejects.toBe(primary);
  const failure = await f.accounts
    .delete(f.input.accountId)
    .catch((error) => error);
  expect(failure.launchError.message).toContain("must settle");
  expect(failure.cleanupError).toBe(primary);
  expect(await fs.readFile(credential, "utf8")).toBe(
    "Original owned credential fixture; no native format.",
  );
  expect(
    await fs.readFile(
      path.join(f.directory, "accounts", "agent-accounts.json"),
      "utf8",
    ),
  ).toContain(f.input.accountId);
  expect(Object.values((await f.journal.read()).leases)[0]).toMatchObject({
    stage: "quarantined",
    quarantinedFrom: "accepted",
  });
});

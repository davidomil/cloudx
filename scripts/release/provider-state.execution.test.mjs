import { createHash, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { manifestDigest } from "./manifest.mjs";
import { dependencyRoots } from "./journal.mjs";
import { verifySettlement } from "./completion-proof.mjs";
import {
  registerStateDomain,
  registerCoexistenceApproval,
  admitDomainWriters,
  setProviderDefault,
  admitServiceExecution,
  resolveServiceExecutionTarget,
  recordServiceExecutionDispatch,
  verifyServiceExecutionLaunch,
  recordServiceExecutionLaunch,
  quarantineServiceExecution,
  completeServiceExecution,
  reconcileServiceExecution,
  admitServiceQuery,
  quarantineServiceQuery,
  completeServiceQuery,
} from "./provider-state.mjs";

const digest = (value) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

function fixture(provider = "codex") {
  const manifest = {
    components: [
      {
        id: "native",
        digest: digest(`${provider}-native`),
        dependencies: ["adapter"],
      },
      {
        id: "adapter",
        digest: digest("adapter"),
        dependencies: ["node", "helper"],
      },
      { id: "node", digest: digest("node"), dependencies: [] },
      { id: "helper", digest: digest("helper"), dependencies: [] },
    ],
  };
  const runtime = {
    id: `${provider}-approved`,
    provider,
    manifestDigest: manifestDigest(manifest),
    entryComponentIds: ["native"],
    components: manifest.components.map((c) => c.digest).sort(),
  };
  const state = {
    revision: 4,
    operations: {
      approved: {
        stage: "ready",
        manifestDigest: runtime.manifestDigest,
        manifest,
      },
    },
    leases: {},
    domains: {},
    bindings: {},
    providerDefaults: {},
    coexistenceApprovals: {},
    pendingRebinds: {},
    consumedSettlements: {},
  };
  const input = {
    leaseId: "ordinary-plan",
    provider,
    domainId: "approved-domain",
    runtimeId: runtime.id,
    accountId: "chosen-account",
    principalId: "original-principal",
    sourceId: "original-source",
    sourceRevision: "source-7",
    credentialRevision: "credential-8",
    nativePolicyRevision: "native-policy-9",
    policyDigest: digest("policy"),
    configurationDigest: digest("configuration"),
    operation: {
      kind: "voice-plan",
      model: provider === "codex" ? "gpt-5" : "claude-sonnet-4",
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
  registerStateDomain(state, {
    id: input.domainId,
    provider,
    origin: "new",
    roots: [{ purpose: "state", path: `/approved/${provider}` }],
    ownership: {
      status: "exclusive",
      receiptDigest: digest("original-domain-owner"),
    },
    configurationDigest: input.configurationDigest,
    accountPolicyDigest: input.policyDigest,
  });
  registerCoexistenceApproval(state, {
    id: "complete-writers",
    provider,
    runtimes: [runtime],
    configurationDigest: input.configurationDigest,
    accountPolicyDigest: input.policyDigest,
    resumePairs: [],
    evidenceDigest: digest("original-approved-writer-set"),
  });
  admitDomainWriters(state, {
    domainId: input.domainId,
    approvalId: "complete-writers",
  });
  return { state, input, runtime };
}

async function launchProof(scope, receiptId = "original-launch") {
  return verifyServiceExecutionLaunch(
    {
      async readLaunchReceipt() {
        return {
          receiptId,
          outcome: "started",
          scope,
          processReceiptDigest: digest("original-launch"),
          identityReceiptDigest: digest("original-identity"),
        };
      },
    },
    scope,
    receiptId,
  );
}

async function settlement(scope, outcome, receiptId = "original-settlement") {
  const expected = {
    purpose: "execution",
    resourceId: scope.resourceId,
    revision: scope.revision,
    execution: scope.execution,
  };
  return verifySettlement(
    {
      async verifySettlement() {
        return {
          receiptId,
          scope: expected,
          outcome,
          admissionClosed: true,
          effectsSettled: true,
          writerLeaseReleased: true,
        };
      },
    },
    expected,
    receiptId,
  );
}

function privateInput(input) {
  const { attemptId, ...owner } = input.execution.owner;
  return {
    leaseId: "private-query",
    provider: "codex",
    domainId: input.domainId,
    runtimeId: input.runtimeId,
    accountId: input.accountId,
    sourceId: input.sourceId,
    policyDigest: input.policyDigest,
    configurationDigest: input.configurationDigest,
    query: { method: "thread/list", cwd: "/approved/project", limit: 10 },
    execution: {
      ...input.execution,
      executionId: randomUUID(),
      owner: { ...owner, serviceId: "voice-context", taskId: randomUUID() },
    },
  };
}

it.each(["codex", "claude"])(
  "reserves the explicit %s ordinary operation and full closure without private consent or defaults",
  (provider) => {
    const { state, input, runtime } = fixture(provider);
    const before = structuredClone(state);
    const target = resolveServiceExecutionTarget(state, input);
    expect(state).toEqual(before);
    expect(target.runtime).toEqual(runtime);
    const { launchScope: scope } = admitServiceExecution(state, input);
    expect(scope).toMatchObject({
      kind: "service-execution",
      operation: input.operation,
      accountId: input.accountId,
      sourceId: input.sourceId,
      sourceRevision: input.sourceRevision,
      credentialRevision: input.credentialRevision,
      nativePolicyRevision: input.nativePolicyRevision,
      writerSet: { approvalId: "complete-writers", runtimes: [runtime] },
    });
    expect(state.leases[input.leaseId]).toMatchObject({
      kind: "pending",
      stage: "accepted",
      components: runtime.components,
    });
    expect(state.domains[input.domainId].runtimeExecutionCounts).toEqual({
      [runtime.id]: 1,
    });
    expect(state.providerDefaults).toEqual({});
    expect(state.bindings).toEqual({});
    expect([...dependencyRoots(state)].sort()).toEqual(runtime.components);
  },
);

it("protects the entire approved writer set while binding the chosen runtime and ignoring unrelated defaults", () => {
  const f = fixture();
  const manifest = structuredClone(f.state.operations.approved.manifest);
  manifest.components[0].digest = digest("second-native");
  const second = {
    ...f.runtime,
    id: "second-runtime",
    manifestDigest: manifestDigest(manifest),
    components: manifest.components.map((entry) => entry.digest).sort(),
  };
  f.state.operations.second = {
    stage: "ready",
    manifestDigest: second.manifestDigest,
    manifest,
  };
  registerCoexistenceApproval(f.state, {
    id: "two-original-writers",
    provider: "codex",
    runtimes: [f.runtime, second],
    accountPolicyDigest: f.input.policyDigest,
    configurationDigest: f.input.configurationDigest,
    resumePairs: [],
    evidenceDigest: digest("two-approved-writers"),
  });
  admitDomainWriters(f.state, {
    domainId: f.input.domainId,
    approvalId: "two-original-writers",
  });
  f.state.providerDefaults.codex = {
    provider: "codex",
    domainId: "unrelated-domain",
    runtimeId: "default-b",
  };
  const { launchScope: scope } = admitServiceExecution(f.state, f.input);
  expect(scope.runtime).toEqual(f.runtime);
  expect(scope.writerSet.runtimes).toEqual([f.runtime, second]);
  expect([...dependencyRoots(f.state)].sort()).toEqual(
    [...new Set([...f.runtime.components, ...second.components])].sort(),
  );
  expect(f.state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({
    [f.runtime.id]: 1,
  });
});

it.each([
  ["missing principal", (f) => delete f.input.principalId],
  ["missing source revision", (f) => delete f.input.sourceRevision],
  ["missing credential revision", (f) => delete f.input.credentialRevision],
  [
    "missing native policy revision",
    (f) => delete f.input.nativePolicyRevision,
  ],
  [
    "private query operation",
    (f) =>
      (f.input.operation = {
        method: "thread/list",
        cwd: "/private",
        limit: 10,
      }),
  ],
  ["open command", (f) => (f.input.operation.command = "arbitrary")],
  ["missing prompt meaning", (f) => delete f.input.operation.promptDigest],
  ["missing schema meaning", (f) => delete f.input.operation.schemaDigest],
  [
    "context execution",
    (f) => {
      f.input.execution.owner.serviceId = "voice-context";
      delete f.input.execution.owner.attemptId;
    },
  ],
  ["wrong policy", (f) => (f.input.policyDigest = digest("foreign"))],
  [
    "wrong configuration",
    (f) => (f.input.configurationDigest = digest("foreign")),
  ],
  [
    "incomplete closure",
    (f) =>
      f.state.coexistenceApprovals[
        "complete-writers"
      ].runtimes[0].components.pop(),
  ],
  [
    "unknown writer",
    (f) =>
      (f.state.domains[f.input.domainId].runtimeExecutionCounts.foreign = 1),
  ],
  [
    "unresolved owner",
    (f) =>
      (f.state.domains[f.input.domainId].ownership.status =
        "external-unresolved"),
  ],
])("refuses %s before changing the journal", (_name, change) => {
  const f = fixture();
  change(f);
  const before = structuredClone(f.state);
  expect(() => admitServiceExecution(f.state, f.input)).toThrow();
  expect(f.state).toEqual(before);
});

it("cannot use ordinary execution fields to admit private conversation reads", () => {
  const { state, input } = fixture();
  const before = structuredClone(state);
  expect(() => admitServiceQuery(state, input)).toThrow();
  expect(state).toEqual(before);
});

it.each(["ordinary", "private"])(
  "retains quarantined %s work as a same-domain admission fence for the other consumer",
  (first) => {
    const f = fixture();
    setProviderDefault(f.state, {
      provider: f.input.provider,
      domainId: f.input.domainId,
      runtimeId: f.input.runtimeId,
    });
    const query = privateInput(f.input);
    if (first === "ordinary") {
      const { launchScope: scope } = admitServiceExecution(f.state, f.input);
      quarantineServiceExecution(f.state, {
        scope,
        reason: "Original ordinary writer is unresolved.",
      });
    } else {
      const { launchScope: scope } = admitServiceQuery(f.state, query);
      quarantineServiceQuery(f.state, {
        scope,
        reason: "Original private writer is unresolved.",
      });
    }
    const before = structuredClone(f.state);
    expect(() =>
      first === "ordinary"
        ? admitServiceQuery(f.state, query)
        : admitServiceExecution(f.state, f.input),
    ).toThrow("quarantined");
    expect(f.state).toEqual(before);
  },
);

it.each([
  ["ordinary", "leaseId"],
  ["ordinary", "executionId"],
  ["private", "leaseId"],
  ["private", "executionId"],
])(
  "refuses consumed %s %s replay through the other service consumer",
  async (first, field) => {
    const f = fixture();
    setProviderDefault(f.state, {
      provider: f.input.provider,
      domainId: f.input.domainId,
      runtimeId: f.input.runtimeId,
    });
    const query = privateInput(f.input);
    const original = first === "ordinary" ? f.input : query;
    const { launchScope: scope } =
      first === "ordinary"
        ? admitServiceExecution(f.state, original)
        : admitServiceQuery(f.state, original);
    const proof = await settlement(scope, "not-dispatched");
    if (first === "ordinary")
      completeServiceExecution(f.state, { scope, proof });
    else completeServiceQuery(f.state, { scope, proof });
    const next = first === "ordinary" ? query : f.input;
    if (field === "leaseId") next.leaseId = original.leaseId;
    else next.execution.executionId = original.execution.executionId;
    const before = structuredClone(f.state);
    expect(() =>
      first === "ordinary"
        ? admitServiceQuery(f.state, next)
        : admitServiceExecution(f.state, next),
    ).toThrow();
    expect(f.state).toEqual(before);
  },
);

it.each(["leaseId", "executionId", "taskId", "voiceRequestId", "attemptId"])(
  "refuses replay of original %s while pending and after trusted non-dispatch",
  async (field) => {
    const f = fixture();
    const { launchScope: scope } = admitServiceExecution(f.state, f.input);
    const next = structuredClone(f.input);
    next.leaseId = "next-plan";
    next.execution.executionId = randomUUID();
    for (const key of ["taskId", "voiceRequestId", "attemptId"])
      next.execution.owner[key] = randomUUID();
    if (field === "leaseId") next.leaseId = f.input.leaseId;
    else if (field === "executionId")
      next.execution.executionId = f.input.execution.executionId;
    else next.execution.owner[field] = f.input.execution.owner[field];
    expect(() => admitServiceExecution(f.state, next)).toThrow();
    completeServiceExecution(f.state, {
      scope,
      proof: await settlement(scope, "not-dispatched"),
    });
    const before = structuredClone(f.state);
    expect(() => admitServiceExecution(f.state, next)).toThrow();
    expect(f.state).toEqual(before);
  },
);

it.each(["ownership", "writer-set", "operation"])(
  "refuses changed %s at dispatch and retains protected roots",
  (difference) => {
    const f = fixture();
    const { launchScope: scope } = admitServiceExecution(f.state, f.input);
    if (difference === "ownership")
      f.state.domains[f.input.domainId].ownership.receiptDigest =
        digest("new owner");
    if (difference === "writer-set")
      f.state.coexistenceApprovals["complete-writers"].evidenceDigest =
        digest("new approval");
    if (difference === "operation")
      scope.operation.promptDigest = digest("new prompt");
    expect(() => recordServiceExecutionDispatch(f.state, { scope })).toThrow();
    expect(f.state.leases[f.input.leaseId].stage).toBe("accepted");
    expect([...dependencyRoots(f.state)].sort()).toEqual(f.runtime.components);
  },
);

it("requires original dispatch, launch and once-only full settlement", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceExecution(f.state, f.input);
  const proof = await launchProof(scope);
  expect(() =>
    recordServiceExecutionLaunch(f.state, { scope, proof }),
  ).toThrow();
  recordServiceExecutionDispatch(f.state, { scope });
  expect(() =>
    recordServiceExecutionLaunch(f.state, {
      scope,
      proof: structuredClone(proof),
    }),
  ).toThrow();
  recordServiceExecutionLaunch(f.state, { scope, proof });
  const before = structuredClone(f.state);
  expect(() =>
    completeServiceExecution(f.state, { scope, proof: structuredClone(proof) }),
  ).toThrow();
  expect(f.state).toEqual(before);
  expect(() =>
    recordServiceExecutionLaunch(f.state, { scope, proof }),
  ).toThrow();
  expect(() =>
    completeServiceExecution(f.state, { scope, proof: {} }),
  ).toThrow();
  const notDispatched = await settlement(scope, "not-dispatched");
  expect(() =>
    completeServiceExecution(f.state, { scope, proof: notDispatched }),
  ).toThrow();
  completeServiceExecution(f.state, {
    scope,
    proof: await settlement(scope, "completed"),
  });
  expect(f.state.leases).toEqual({});
  expect(f.state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({});
  expect(
    reconcileServiceExecution(f.state, {
      scope,
      receiptRef: "original-settlement",
    }),
  ).toEqual({ status: "released", receiptRef: "original-settlement" });
  expect(() => completeServiceExecution(f.state, { scope, proof })).toThrow();
});

it("retains quarantined intent and roots when the original outcome is unknown", () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceExecution(f.state, f.input);
  recordServiceExecutionDispatch(f.state, { scope });
  quarantineServiceExecution(f.state, {
    scope,
    reason: "Original dispatch did not settle.",
  });
  expect(f.state.leases[f.input.leaseId]).toMatchObject({
    kind: "pending",
    stage: "quarantined",
    quarantinedFrom: "dispatched",
  });
  expect(() =>
    reconcileServiceExecution(f.state, { scope, receiptRef: "unknown" }),
  ).toThrow();
  const next = structuredClone(f.input);
  next.leaseId = "next";
  next.execution.executionId = randomUUID();
  for (const key of ["taskId", "voiceRequestId", "attemptId"])
    next.execution.owner[key] = randomUUID();
  expect(() => admitServiceExecution(f.state, next)).toThrow();
  expect([...dependencyRoots(f.state)].sort()).toEqual(f.runtime.components);
});

it("requires an ordinary launch authority and preserves its exact failure", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceExecution(f.state, f.input);
  await expect(
    verifyServiceExecutionLaunch(undefined, scope, "missing"),
  ).rejects.toThrow();
  const failure = new Error("Original launch observation failed.");
  const readLaunchReceipt = vi.fn(async () => {
    throw failure;
  });
  await expect(
    verifyServiceExecutionLaunch({ readLaunchReceipt }, scope, "failed"),
  ).rejects.toBe(failure);
  expect(f.state.leases[f.input.leaseId].stage).toBe("accepted");
});

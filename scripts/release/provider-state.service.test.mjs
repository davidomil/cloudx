import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { manifestDigest } from "./manifest.mjs";
import { ReleaseJournal, dependencyRoots } from "./journal.mjs";
import { verifySettlement } from "./completion-proof.mjs";
import {
  registerStateDomain,
  registerCoexistenceApproval,
  admitDomainWriters,
  setProviderDefault,
  admitServiceQuery,
  resolveServiceQueryTarget,
  recordServiceQueryDispatch,
  verifyServiceQueryLaunch,
  recordServiceQueryLaunch,
  quarantineServiceQuery,
  completeServiceQuery,
  reconcileServiceQuery,
  verifyConversationLaunch,
  admitConversationLaunch,
} from "./provider-state.mjs";

const digest = (text) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
const directories = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

function fixture() {
  const manifest = {
    components: [
      { id: "native", digest: digest("native"), dependencies: ["adapter"] },
      { id: "adapter", digest: digest("adapter"), dependencies: ["helper"] },
      { id: "helper", digest: digest("helper"), dependencies: [] },
    ],
  };
  const runtime = {
    id: "pinned-native",
    provider: "codex",
    manifestDigest: manifestDigest(manifest),
    entryComponentIds: ["native"],
    components: manifest.components.map(({ digest }) => digest).sort(),
  };
  const state = {
    revision: 3,
    operations: {
      prepared: {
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
  const domain = {
    id: "authorized-domain",
    provider: "codex",
    origin: "new",
    roots: [{ purpose: "state", path: "/authorized/native-state" }],
    ownership: { status: "exclusive", receiptDigest: digest("owner receipt") },
    configurationDigest: digest("approved configuration"),
    accountPolicyDigest: digest("approved account policy"),
  };
  registerStateDomain(state, domain);
  registerCoexistenceApproval(state, {
    id: "complete-writer-set",
    provider: "codex",
    runtimes: [runtime],
    configurationDigest: domain.configurationDigest,
    accountPolicyDigest: domain.accountPolicyDigest,
    resumePairs: [],
    evidenceDigest: digest("reviewed native fixture evidence"),
  });
  admitDomainWriters(state, {
    domainId: domain.id,
    approvalId: "complete-writer-set",
  });
  setProviderDefault(state, {
    provider: "codex",
    domainId: domain.id,
    runtimeId: runtime.id,
  });
  const input = {
    leaseId: "service-query-lease",
    provider: "codex",
    domainId: domain.id,
    runtimeId: runtime.id,
    accountId: "explicit-account",
    sourceId: "explicit-source",
    policyDigest: domain.accountPolicyDigest,
    configurationDigest: domain.configurationDigest,
    query: { method: "thread/list", cwd: "/authorized/project", limit: 10 },
    execution: {
      executionId: randomUUID(),
      bootId: randomUUID(),
      pidNamespace: "pid:[1234]",
      owner: {
        kind: "service",
        serviceId: "voice-context",
        lifecycleInstanceId: randomUUID(),
        lifecycleGeneration: "generation-7",
        taskId: randomUUID(),
        voiceRequestId: randomUUID(),
      },
    },
  };
  return { state, runtime, input };
}

async function launchProof(scope, receiptRef = "original-launch") {
  return verifyServiceQueryLaunch(
    {
      async readLaunchReceipt() {
        return {
          receiptId: receiptRef,
          outcome: "started",
          scope,
          processReceiptDigest: digest("original helper ready"),
          identityReceiptDigest: digest("observed native identity"),
        };
      },
    },
    scope,
    receiptRef,
  );
}

it("does not treat an approved Claude runtime as support for the Codex voice query", () => {
  const f = fixture();
  const runtime = { ...f.runtime, id: "claude-pinned", provider: "claude" };
  registerStateDomain(f.state, {
    id: "claude-domain",
    provider: "claude",
    origin: "new",
    roots: [{ purpose: "state", path: "/authorized/claude-state" }],
    ownership: {
      status: "exclusive",
      receiptDigest: digest("claude fixture owner"),
    },
    accountPolicyDigest: f.input.policyDigest,
    configurationDigest: f.input.configurationDigest,
  });
  registerCoexistenceApproval(f.state, {
    id: "claude-writers",
    provider: "claude",
    runtimes: [runtime],
    accountPolicyDigest: f.input.policyDigest,
    configurationDigest: f.input.configurationDigest,
    resumePairs: [],
    evidenceDigest: digest("claude fixture approval"),
  });
  admitDomainWriters(f.state, {
    domainId: "claude-domain",
    approvalId: "claude-writers",
  });
  setProviderDefault(f.state, {
    provider: "claude",
    domainId: "claude-domain",
    runtimeId: runtime.id,
  });
  const before = structuredClone(f.state);
  expect(() =>
    admitServiceQuery(f.state, {
      ...f.input,
      provider: "claude",
      domainId: "claude-domain",
      runtimeId: runtime.id,
    }),
  ).toThrow();
  expect(f.state).toEqual(before);
});

async function completionProof(
  scope,
  outcome = "completed",
  receiptRef = "original-settlement",
) {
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
          receiptId: receiptRef,
          scope: expected,
          outcome,
          admissionClosed: true,
          effectsSettled: true,
          writerLeaseReleased: true,
        };
      },
    },
    expected,
    receiptRef,
  );
}

it("accepts one explicit service intent and its entire dependency lease without creating a conversation or default", () => {
  const f = fixture();
  const { leaseId, launchScope: scope } = admitServiceQuery(f.state, f.input);
  expect(leaseId).toBe(f.input.leaseId);
  expect(scope).toMatchObject({
    kind: "service-query",
    accountId: f.input.accountId,
    sourceId: f.input.sourceId,
    query: f.input.query,
    runtime: f.runtime,
    revision: 3,
  });
  expect(f.state.leases[leaseId]).toMatchObject({
    kind: "pending",
    stage: "accepted",
    components: f.runtime.components,
    execution: f.input.execution,
  });
  expect(f.state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({
    "pinned-native": 1,
  });
  expect(f.state.bindings).toEqual({});
  expect(f.state.providerDefaults.codex).toEqual({
    provider: "codex",
    domainId: f.input.domainId,
    runtimeId: f.input.runtimeId,
  });
});

it("resolves the current complete service target without granting account authority or admitting an intent", () => {
  const f = fixture();
  const before = structuredClone(f.state);
  expect(resolveServiceQueryTarget(f.state, f.input)).toEqual({
    runtime: f.runtime,
    roots: f.state.domains[f.input.domainId].roots,
  });
  expect(f.state).toEqual(before);
});

it("does not let the service owner enter a conversation-producing admission path", async () => {
  const f = fixture();
  const trusted = { readLaunchReceipt: vi.fn() };
  await expect(
    verifyConversationLaunch(
      trusted,
      { execution: f.input.execution },
      "original-launch",
    ),
  ).rejects.toThrow("service");
  expect(trusted.readLaunchReceipt).not.toHaveBeenCalled();
  const before = structuredClone(f.state);
  expect(() =>
    admitConversationLaunch(f.state, {
      provider: f.input.provider,
      accountId: f.input.accountId,
      policyDigest: f.input.policyDigest,
      executionId: f.input.execution.executionId,
      leaseId: f.input.leaseId,
      execution: f.input.execution,
    }),
  ).toThrow("service");
  expect(f.state).toEqual(before);
});

it.each([
  ["missing account", (input) => delete input.accountId],
  ["missing source", (input) => delete input.sourceId],
  ["missing domain", (input) => delete input.domainId],
  ["missing runtime", (input) => delete input.runtimeId],
  ["foreign provider", (input) => (input.provider = "claude")],
  ["wrong policy", (input) => (input.policyDigest = digest("another policy"))],
  [
    "wrong configuration",
    (input) => (input.configurationDigest = digest("another configuration")),
  ],
  ["unapproved runtime", (input) => (input.runtimeId = "newest")],
  ["relative cwd", (input) => (input.query.cwd = "project")],
  ["unresolved cwd", (input) => (input.query.cwd = "/authorized/../project")],
  ["different native method", (input) => (input.query.method = "thread/start")],
  ["unbounded query", (input) => (input.query.limit = 100000)],
  ["extra query input", (input) => (input.query.conversationId = "fabricated")],
  [
    "foreign owner",
    (input) => (input.execution.owner.serviceId = "other-service"),
  ],
  [
    "missing generation",
    (input) => delete input.execution.owner.lifecycleGeneration,
  ],
  ["extra fake tab", (input) => (input.execution.owner.tabId = "fake-tab")],
])("refuses %s before changing intent, counters or leases", (_name, change) => {
  const f = fixture();
  change(f.input);
  const before = structuredClone(f.state);
  expect(() => admitServiceQuery(f.state, f.input)).toThrow();
  expect(f.state).toEqual(before);
});

it.each([
  "unresolved ownership",
  "incomplete closure",
  "unapproved retained writer",
])("refuses %s before admission", (difference) => {
  const f = fixture();
  if (difference === "unresolved ownership")
    f.state.domains[f.input.domainId].ownership.status = "external-unresolved";
  if (difference === "incomplete closure")
    f.state.coexistenceApprovals[
      "complete-writer-set"
    ].runtimes[0].components.pop();
  if (difference === "unapproved retained writer")
    f.state.domains[f.input.domainId].runtimeExecutionCounts.unknown = 1;
  const before = structuredClone(f.state);
  expect(() => admitServiceQuery(f.state, f.input)).toThrow();
  expect(f.state).toEqual(before);
});

it("persists original dispatch intent before accepting a native launch proof", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  const proof = await launchProof(scope);
  expect(() => recordServiceQueryLaunch(f.state, { scope, proof })).toThrow(
    "dispatch",
  );
  recordServiceQueryDispatch(f.state, { scope });
  expect(f.state.leases[scope.resourceId].stage).toBe("dispatched");
  recordServiceQueryLaunch(f.state, { scope, proof });
  expect(f.state.leases[scope.resourceId]).toMatchObject({
    kind: "live",
    stage: "live",
    processReceiptDigest: digest("original helper ready"),
  });
  expect(f.state.bindings).toEqual({});
  expect(() => recordServiceQueryDispatch(f.state, { scope })).toThrow();
  expect(() => recordServiceQueryLaunch(f.state, { scope, proof })).toThrow();
});

it.each([
  "accountId",
  "sourceId",
  "configurationDigest",
  "policyDigest",
  "query",
  "runtime",
  "execution",
  "revision",
])("rejects a changed %s on every service transition", async (field) => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  const other = structuredClone(scope);
  if (field === "query") other.query.cwd = "/other/project";
  else if (field === "runtime") other.runtime.id = "another-runtime";
  else if (field === "execution")
    other.execution.owner.lifecycleGeneration = "generation-8";
  else if (field === "revision") other.revision++;
  else other[field] = field.endsWith("Digest") ? digest("other") : "other";
  const before = structuredClone(f.state);
  const proof = await completionProof(other, "not-dispatched");
  for (const operation of [
    () => recordServiceQueryDispatch(f.state, { scope: other }),
    () => recordServiceQueryLaunch(f.state, { scope: other, proof: {} }),
    () =>
      quarantineServiceQuery(f.state, {
        scope: other,
        reason: "unknown original outcome",
      }),
    () => completeServiceQuery(f.state, { scope: other, proof }),
    () =>
      reconcileServiceQuery(f.state, { scope: other, receiptRef: "unknown" }),
  ])
    expect(operation).toThrow();
  expect(f.state).toEqual(before);
});

it("requires original launch authority, exact scope/ref and an unforgeable proof", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  await expect(
    verifyServiceQueryLaunch(undefined, scope, "original-launch"),
  ).rejects.toThrow("authority");
  const trusted = {
    readLaunchReceipt: vi.fn(async () => ({
      receiptId: "original-launch",
      outcome: "started",
      scope: { ...scope, sourceId: "different" },
      processReceiptDigest: digest("ready"),
      identityReceiptDigest: digest("identity"),
    })),
  };
  await expect(
    verifyServiceQueryLaunch(trusted, scope, "original-launch"),
  ).rejects.toThrow("exact admitted");
  await expect(
    verifyServiceQueryLaunch(trusted, scope, "another-ref"),
  ).rejects.toThrow();
  recordServiceQueryDispatch(f.state, { scope });
  const proof = await launchProof(scope);
  expect(() =>
    recordServiceQueryLaunch(f.state, { scope, proof: structuredClone(proof) }),
  ).toThrow("verified");
  recordServiceQueryLaunch(f.state, { scope, proof });
});

it("refuses copied, stale or duplicate settlement receipts without releasing another task", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  const proof = await completionProof(scope, "not-dispatched");
  expect(() =>
    completeServiceQuery(f.state, { scope, proof: structuredClone(proof) }),
  ).toThrow("trusted verified");
  const stale = await completionProof(
    { ...scope, revision: scope.revision + 1 },
    "not-dispatched",
  );
  expect(() => completeServiceQuery(f.state, { scope, proof: stale })).toThrow(
    "does not match",
  );
  completeServiceQuery(f.state, { scope, proof });
  const next = structuredClone(f.input);
  next.leaseId = "new-request-lease";
  next.execution.executionId = randomUUID();
  next.execution.owner.taskId = randomUUID();
  next.execution.owner.voiceRequestId = randomUUID();
  const { launchScope: nextScope } = admitServiceQuery(f.state, next);
  const repeatedReceipt = await completionProof(
    nextScope,
    "not-dispatched",
    proof.receiptId,
  );
  const before = structuredClone(f.state);
  expect(() =>
    completeServiceQuery(f.state, { scope: nextScope, proof: repeatedReceipt }),
  ).toThrow("already consumed");
  expect(f.state).toEqual(before);
});

it("refuses a launch receipt reference already consumed by an original task", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  recordServiceQueryDispatch(f.state, { scope });
  const proof = await launchProof(scope);
  recordServiceQueryLaunch(f.state, { scope, proof });
  completeServiceQuery(f.state, { scope, proof: await completionProof(scope) });
  const next = structuredClone(f.input);
  next.leaseId = "new-request-lease";
  next.execution.executionId = randomUUID();
  next.execution.owner.taskId = randomUUID();
  next.execution.owner.voiceRequestId = randomUUID();
  const { launchScope: nextScope } = admitServiceQuery(f.state, next);
  recordServiceQueryDispatch(f.state, { scope: nextScope });
  const repeatedReceipt = await launchProof(nextScope, proof.receiptId);
  const before = structuredClone(f.state);
  expect(() =>
    recordServiceQueryLaunch(f.state, {
      scope: nextScope,
      proof: repeatedReceipt,
    }),
  ).toThrow("already been consumed");
  expect(f.state).toEqual(before);
});

it.each([
  "missing selection",
  "incomplete selected lease",
  "compatible historical runtime",
])(
  "requires explicit current installation policy rather than %s",
  (difference) => {
    const f = fixture();
    if (difference === "missing selection")
      delete f.state.providerDefaults.codex;
    if (difference === "incomplete selected lease")
      f.state.leases["provider-default:codex"].components.pop();
    if (difference === "compatible historical runtime") {
      const historical = {
        ...structuredClone(f.runtime),
        id: "historical-compatible",
      };
      f.state.coexistenceApprovals["complete-writer-set"].runtimes.push(
        historical,
      );
      f.input.runtimeId = historical.id;
    }
    const before = structuredClone(f.state);
    expect(() => admitServiceQuery(f.state, f.input)).toThrow(
      "selected provider runtime",
    );
    expect(f.state).toEqual(before);
  },
);

it("checks finite retained service metadata without traversing native history or conversation bindings", () => {
  const f = fixture();
  const previousFixture = fixture();
  const template = admitServiceQuery(
    previousFixture.state,
    previousFixture.input,
  ).launchScope;
  for (let index = 0; index < 64; index++) {
    const previous = structuredClone(f.input);
    previous.leaseId = `retained-lease-${index}`;
    previous.execution.executionId = randomUUID();
    previous.execution.owner.taskId = randomUUID();
    previous.execution.owner.voiceRequestId = randomUUID();
    f.state.consumedSettlements[`retained-receipt-${index}`] = {
      kind: "service-query-settlement",
      serviceQueryScope: {
        ...structuredClone(template),
        resourceId: previous.leaseId,
        execution: previous.execution,
      },
      scope: {
        purpose: "execution",
        resourceId: previous.leaseId,
        revision: template.revision,
        execution: previous.execution,
      },
    };
  }
  f.state.bindings = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error("Do not enumerate conversations.");
      },
    },
  );
  const { leaseId } = admitServiceQuery(f.state, f.input);
  expect(f.state.leases[leaseId].stage).toBe("accepted");
  expect(Object.keys(f.state.consumedSettlements)).toHaveLength(64);
});

it("refuses malformed original service metadata and inconsistent counters before changing any state", () => {
  for (const corrupt of [
    (f) =>
      (f.state.consumedSettlements.unknown = {
        kind: "service-query-settlement",
        serviceQueryScope: {},
      }),
    (f) =>
      (f.state.consumedSettlements.unknown = {
        purpose: "service-query-launch",
        scope: {},
      }),
    (f) =>
      (f.state.domains[f.input.domainId].runtimeExecutionCounts[f.runtime.id] =
        -2),
  ]) {
    const f = fixture();
    corrupt(f);
    const before = structuredClone(f.state);
    expect(() => admitServiceQuery(f.state, f.input)).toThrow();
    expect(f.state).toEqual(before);
  }
});

it("holds unknown outcomes and blocks new service tasks in the affected domain", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  recordServiceQueryDispatch(f.state, { scope });
  quarantineServiceQuery(f.state, {
    scope,
    reason: "original helper completion is missing",
  });
  expect(f.state.leases[scope.resourceId]).toMatchObject({
    kind: "pending",
    stage: "quarantined",
    quarantinedFrom: "dispatched",
  });
  expect(dependencyRoots(f.state)).toEqual(new Set(f.runtime.components));
  expect(() =>
    completeServiceQuery(f.state, { scope, proof: { exited: true } }),
  ).toThrow();
  expect(() =>
    reconcileServiceQuery(f.state, { scope, receiptRef: "not-recorded" }),
  ).toThrow();
  const next = structuredClone(f.input);
  next.leaseId = "another-lease";
  next.execution.executionId = randomUUID();
  next.execution.owner.taskId = randomUUID();
  next.execution.owner.voiceRequestId = randomUUID();
  expect(() => admitServiceQuery(f.state, next)).toThrow("quarantined");
  recordServiceQueryLaunch(f.state, { scope, proof: await launchProof(scope) });
  expect(f.state.leases[scope.resourceId].stage).toBe("quarantined");
  completeServiceQuery(f.state, { scope, proof: await completionProof(scope) });
  expect(f.state.leases[scope.resourceId]).toBeUndefined();
  expect(f.state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({});
});

it("blocks an already accepted service from dispatching after another task quarantines their domain", async () => {
  const f = fixture();
  const { launchScope: original } = admitServiceQuery(f.state, f.input);
  const next = structuredClone(f.input);
  next.leaseId = "already-accepted-lease";
  next.execution.executionId = randomUUID();
  next.execution.owner.taskId = randomUUID();
  next.execution.owner.voiceRequestId = randomUUID();
  const { launchScope: waiting } = admitServiceQuery(f.state, next);
  recordServiceQueryDispatch(f.state, { scope: original });
  quarantineServiceQuery(f.state, {
    scope: original,
    reason: "original helper completion is missing",
  });
  const before = structuredClone(f.state);
  expect(() => recordServiceQueryDispatch(f.state, { scope: waiting })).toThrow(
    "quarantined",
  );
  expect(f.state).toEqual(before);
  expect(f.state.leases[waiting.resourceId].stage).toBe("accepted");

  recordServiceQueryLaunch(f.state, {
    scope: original,
    proof: await launchProof(original),
  });
  completeServiceQuery(f.state, {
    scope: original,
    proof: await completionProof(original),
  });
  recordServiceQueryDispatch(f.state, { scope: waiting });
  expect(f.state.leases[waiting.resourceId].stage).toBe("dispatched");
  expect(f.state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({
    "pinned-native": 1,
  });
});

it("settles a never-dispatched service only on original non-dispatch proof", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  expect(() => completeServiceQuery(f.state, { scope, proof: {} })).toThrow();
  expect(() =>
    completeServiceQuery(f.state, { scope, proof: undefined }),
  ).toThrow();
  const completed = await completionProof(scope);
  expect(() =>
    completeServiceQuery(f.state, { scope, proof: completed }),
  ).toThrow("not-dispatched");
  const proof = await completionProof(scope, "not-dispatched");
  completeServiceQuery(f.state, { scope, proof });
  expect(f.state.leases[scope.resourceId]).toBeUndefined();
  expect(f.state.consumedSettlements[proof.receiptId]).toEqual({
    kind: "service-query-settlement",
    scope: proof.scope,
    serviceQueryScope: scope,
  });
  expect(
    reconcileServiceQuery(f.state, { scope, receiptRef: proof.receiptId }),
  ).toEqual({ status: "released", receiptRef: proof.receiptId });
  expect(() => completeServiceQuery(f.state, { scope, proof })).toThrow();
});

it("does not release a known started service using a contradictory non-dispatch proof", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  recordServiceQueryDispatch(f.state, { scope });
  recordServiceQueryLaunch(f.state, { scope, proof: await launchProof(scope) });
  const proof = await completionProof(scope, "not-dispatched");
  expect(() => completeServiceQuery(f.state, { scope, proof })).toThrow(
    "started",
  );
  expect(f.state.leases[scope.resourceId].kind).toBe("live");
});

it("reconciles only the exact original consumed record without a second consumption or replay", async () => {
  const f = fixture();
  const { launchScope: scope } = admitServiceQuery(f.state, f.input);
  const proof = await completionProof(scope, "not-dispatched");
  completeServiceQuery(f.state, { scope, proof });
  const before = structuredClone(f.state);
  for (const change of [
    (value) => value.revision++,
    (value) => (value.execution.owner.lifecycleGeneration = "generation-8"),
    (value) => (value.sourceId = "other-source"),
    (value) => (value.query.cwd = "/other/project"),
    (value) => (value.resourceId = "other-lease"),
  ]) {
    const other = structuredClone(scope);
    change(other);
    expect(() =>
      reconcileServiceQuery(f.state, {
        scope: other,
        receiptRef: proof.receiptId,
      }),
    ).toThrow();
  }
  expect(() =>
    reconcileServiceQuery(f.state, { scope, receiptRef: "other-ref" }),
  ).toThrow();
  expect(
    reconcileServiceQuery(f.state, { scope, receiptRef: proof.receiptId })
      .status,
  ).toBe("released");
  expect(f.state).toEqual(before);
  for (const change of [
    () => {},
    (input) => (input.leaseId = "replacement-lease"),
    (input) => {
      input.leaseId = "replacement-lease";
      input.execution.executionId = randomUUID();
    },
    (input) => {
      input.leaseId = "replacement-lease";
      input.execution.owner.taskId = randomUUID();
    },
  ]) {
    const input = structuredClone(f.input);
    change(input);
    expect(() => admitServiceQuery(f.state, input)).toThrow("already");
  }
});

async function durableFixture() {
  const f = fixture();
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-service-query-journal-"),
  );
  directories.push(directory);
  const journal = new ReleaseJournal(directory);
  await journal.withTransaction((state) => {
    for (const table of [
      "operations",
      "leases",
      "domains",
      "bindings",
      "providerDefaults",
      "coexistenceApprovals",
      "pendingRebinds",
      "consumedSettlements",
    ])
      Object.assign(state[table], f.state[table]);
  });
  return { ...f, journal };
}

it("persists intent, dispatch, launch, quarantine and exact settlement through the real journal", async () => {
  const f = await durableFixture();
  const reopened = () => new ReleaseJournal(f.journal.root);
  await expect(
    f.journal.withTransaction((state) => {
      admitServiceQuery(state, f.input);
      throw new Error("crash before accepted intent commit");
    }),
  ).rejects.toThrow("crash");
  const unaccepted = await reopened().read();
  expect(unaccepted.leases[f.input.leaseId]).toBeUndefined();
  expect(unaccepted.domains[f.input.domainId].runtimeExecutionCounts).toEqual(
    {},
  );
  const { launchScope: scope } = await f.journal.withTransaction((state) =>
    admitServiceQuery(state, f.input),
  );
  const originalLaunch = await launchProof(scope);
  for (const [stage, transition] of [
    ["accepted", undefined],
    ["dispatched", (state) => recordServiceQueryDispatch(state, { scope })],
    [
      "live",
      (state) =>
        recordServiceQueryLaunch(state, { scope, proof: originalLaunch }),
    ],
    [
      "quarantined",
      (state) =>
        quarantineServiceQuery(state, {
          scope,
          reason: "original completion unavailable",
        }),
    ],
  ]) {
    if (transition) {
      await expect(
        f.journal.withTransaction((state) => {
          transition(state);
          throw new Error("crash before transaction commit");
        }),
      ).rejects.toThrow("crash");
      expect((await reopened().read()).leases[scope.resourceId].stage).not.toBe(
        stage,
      );
      await f.journal.withTransaction(transition);
    }
    const state = await reopened().read();
    expect(state.leases[scope.resourceId].stage).toBe(stage);
    expect(state.leases[scope.resourceId].components).toEqual(
      f.runtime.components,
    );
    expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({
      "pinned-native": 1,
    });
    expect(state.bindings).toEqual({});
    if (stage !== "quarantined") continue;
    const proof = await completionProof(scope);
    await expect(
      f.journal.withTransaction((state) => {
        completeServiceQuery(state, { scope, proof });
        throw new Error("crash before settlement commit");
      }),
    ).rejects.toThrow("crash");
    expect((await reopened().read()).leases[scope.resourceId]).toBeDefined();
    expect(
      (await reopened().read()).consumedSettlements[proof.receiptId],
    ).toBeUndefined();
    await f.journal.withTransaction((state) =>
      completeServiceQuery(state, { scope, proof }),
    );
    const recovered = await reopened().read();
    expect(recovered.leases[scope.resourceId]).toBeUndefined();
    expect(
      reconcileServiceQuery(recovered, { scope, receiptRef: proof.receiptId })
        .status,
    ).toBe("released");
    expect(recovered.domains[f.input.domainId].runtimeExecutionCounts).toEqual(
      {},
    );
  }
});

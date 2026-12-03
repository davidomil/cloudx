import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { manifestDigest as digestManifest } from "./manifest.mjs";
import { ReleaseJournal, dependencyRoots } from "./journal.mjs";
import { verifySettlement } from "./completion-proof.mjs";
import {
  registerStateDomain,
  registerCoexistenceApproval,
  admitDomainWriters,
  setProviderDefault,
  registerLegacyConversation,
  resolveLegacyConversation,
  resolveConversationLaunch,
  verifyConversationLaunch,
  admitConversationLaunch,
  recordConversationLaunch,
  completeConversationExecution,
  prepareDormantRebind,
  commitDormantRebind,
  finalizeDormantRebind,
  cancelDormantRebind,
} from "./provider-state.mjs";

const digest = (text) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
const policyDigest = digest("account and launch policy");
const configurationDigest = digest("effective native state configuration");
const component = (id, dependencies = []) => ({
  id,
  digest: digest(id),
  dependencies,
});
const directories = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

function fixture() {
  const manifest = {
    components: [
      component("adapter"),
      component("node"),
      ...["a", "b", "c"].map((id) => component(id, ["adapter", "node"])),
    ],
  };
  const manifestDigest = digestManifest(manifest);
  const state = {
    schema: 1,
    revision: 0,
    active: null,
    operations: { approved: { stage: "ready", manifestDigest, manifest } },
    leases: {},
    domains: {},
    bindings: {},
    providerDefaults: {},
    coexistenceApprovals: {},
    pendingRebinds: {},
    consumedSettlements: {},
  };
  const runtime = (id) => ({
    id,
    provider: "codex",
    manifestDigest,
    entryComponentIds: [id],
    components: ["adapter", "node", id].map(digest).sort(),
  });
  const runtimes = Object.fromEntries(
    ["a", "b", "c"].map((id) => [id, runtime(id)]),
  );
  const domain = {
    id: "original",
    provider: "codex",
    roots: [
      { purpose: "home", path: "/native/original" },
      { purpose: "database", path: "/native/sqlite" },
    ],
    origin: "legacy",
    ownership: {
      status: "exclusive",
      receiptDigest: digest("exclusive source owner"),
    },
    configurationDigest,
    accountPolicyDigest: policyDigest,
  };
  const approve = (ids, resumePairs = []) => {
    const approval = {
      id: `approval-${ids.join("-")}`,
      provider: "codex",
      runtimes: ids.map((id) => runtimes[id]),
      configurationDigest,
      accountPolicyDigest: policyDigest,
      resumePairs,
      evidenceDigest: digest(`reviewed fixture ${ids}`),
    };
    registerCoexistenceApproval(state, approval);
    return approval.id;
  };
  registerStateDomain(state, domain);
  const approvalId = approve(["a"]);
  admitDomainWriters(state, { domainId: domain.id, approvalId });
  setProviderDefault(state, {
    provider: "codex",
    domainId: domain.id,
    runtimeId: "a",
  });
  const imported = (conversationId = "thread-1") =>
    registerLegacyConversation(state, {
      provider: "codex",
      conversationId,
      domainId: domain.id,
      accountId: "account-1",
      policyDigest,
      provenance: {
        status: "verified",
        runtime: runtimes.a,
        launchReceiptDigest: digest("original launch"),
        identityReceiptDigest: digest(conversationId),
      },
    });
  const launch = (conversationId = "thread-1") => ({
    provider: "codex",
    conversationId,
    accountId: "account-1",
    policyDigest,
    executionId: "11111111-1111-4111-8111-111111111111",
    leaseId: "execution-lease-1",
    execution: {
      executionId: "11111111-1111-4111-8111-111111111111",
      bootId: "22222222-2222-4222-8222-222222222222",
      pidNamespace: "pid:[1234]",
      owner: {
        kind: "forge",
        workerId: "fixture-worker",
        attemptId: "fixture-attempt",
        tabId: "fixture-tab",
      },
    },
  });
  return { state, runtimes, domain, approve, imported, launch };
}

async function verifiedLaunch(
  scope,
  conversationId = scope.conversationId,
  receiptRef = randomUUID(),
) {
  return verifyConversationLaunch(
    {
      async readLaunchReceipt() {
        return {
          receiptId: receiptRef,
          scope,
          outcome: "started",
          conversationId,
          processReceiptDigest: digest("broker process identity"),
          identityReceiptDigest: digest(conversationId),
        };
      },
    },
    scope,
    receiptRef,
  );
}

async function verifiedCompletion(lease, receiptRef = randomUUID()) {
  return verifySettlement(
    {
      async verifySettlement({ scope }) {
        return { receiptId: receiptRef, scope, outcome: "completed" };
      },
    },
    {
      purpose: "execution",
      resourceId: lease.id,
      revision: lease.admissionRevision,
      execution: lease.execution,
    },
    receiptRef,
  );
}

it("registers original state paths in place without manufacturing historical runtime provenance", () => {
  const f = fixture();
  registerLegacyConversation(f.state, {
    provider: "codex",
    conversationId: "historical",
    domainId: "original",
    accountId: "account-1",
    policyDigest,
    provenance: {
      status: "unresolved",
      reason: "missing-runtime-provenance",
      retainedComponents: [digest("original native artifact")],
    },
  });
  expect(f.state.domains.original.roots).toEqual(f.domain.roots);
  expect(f.state.bindings["codex:historical"].provenance.status).toBe(
    "unresolved",
  );
  expect(f.state.leases["resume:codex:historical"].components).toEqual([
    digest("original native artifact"),
  ]);
  expect(() =>
    resolveConversationLaunch(f.state, f.launch("historical")),
  ).toThrow("provenance");
  expect(() => resolveConversationLaunch(f.state, f.launch("missing"))).toThrow(
    "binding",
  );
});

it("resolves an existing conversation binding before the new-conversation default", () => {
  const f = fixture();
  f.imported();
  const approvalId = f.approve(["a", "b"]);
  admitDomainWriters(f.state, { domainId: "original", approvalId });
  setProviderDefault(f.state, {
    provider: "codex",
    domainId: "original",
    runtimeId: "b",
  });
  expect(resolveConversationLaunch(f.state, f.launch()).runtime.id).toBe("a");
  expect(
    resolveConversationLaunch(f.state, {
      ...f.launch(),
      conversationId: undefined,
    }).runtime.id,
  ).toBe("b");
});

it("requires an explicit full writer set and never infers A+C from A+B and B+C", () => {
  const f = fixture();
  f.imported();
  f.approve(["a", "b"]);
  const bc = f.approve(["b", "c"]);
  expect(() =>
    admitDomainWriters(f.state, { domainId: "original", approvalId: bc }),
  ).toThrow("retained writer");
  expect(f.state.domains.original.approvalId).toBe("approval-a");
});

it("rejects omitted dependencies and mutable runtime identities even in a reviewed writer set", () => {
  const f = fixture();
  const approvalId = f.approve(["a", "b"]);
  const approval = structuredClone(f.state.coexistenceApprovals[approvalId]);
  approval.id = "incomplete-runtime";
  approval.runtimes[1].components = [digest("b")];
  expect(() => registerCoexistenceApproval(f.state, approval)).toThrow(
    "closure",
  );
  approval.id = "changed-runtime";
  approval.runtimes[0] = { ...f.runtimes.b, id: "a" };
  approval.runtimes[1] = f.runtimes.b;
  expect(() => registerCoexistenceApproval(f.state, approval)).toThrow(
    "runtime identity",
  );
});

it.each(["account", "policy"])(
  "rejects a resumed conversation with a different %s before acquiring a launch lease",
  (difference) => {
    const f = fixture();
    f.imported();
    const input = {
      ...f.launch(),
      ...(difference === "account"
        ? { accountId: "account-2" }
        : { policyDigest: digest("other policy") }),
    };
    const before = structuredClone(f.state);
    expect(() => admitConversationLaunch(f.state, input)).toThrow(difference);
    expect(f.state).toEqual(before);
  },
);

it("keeps external writer ownership unresolved and rejects overlapping domain paths", () => {
  const f = fixture();
  const external = {
    ...f.domain,
    id: "external",
    roots: [{ purpose: "home", path: "/external/native" }],
    ownership: {
      status: "external-unresolved",
      receiptDigest: digest("unresolved external writers"),
    },
  };
  registerStateDomain(f.state, external);
  expect(() =>
    admitDomainWriters(f.state, {
      domainId: "external",
      approvalId: "approval-a",
    }),
  ).toThrow("ownership");
  expect(() =>
    registerStateDomain(f.state, {
      ...external,
      id: "overlap",
      roots: [{ purpose: "home", path: "/native/original/child" }],
    }),
  ).toThrow("overlap");
  expect(() =>
    registerStateDomain(f.state, {
      ...external,
      id: "filesystem-root",
      roots: [{ purpose: "home", path: "/" }],
    }),
  ).toThrow("overlap");
});

it("checks newly imported historical writers before admitting work through an existing default", () => {
  const f = fixture();
  registerLegacyConversation(f.state, {
    provider: "codex",
    conversationId: "late-history",
    domainId: "original",
    accountId: "account-1",
    policyDigest,
    provenance: {
      status: "verified",
      runtime: f.runtimes.b,
      launchReceiptDigest: digest("historical b launch"),
      identityReceiptDigest: digest("historical b identity"),
    },
  });
  const before = structuredClone(f.state);
  expect(() =>
    admitConversationLaunch(f.state, {
      ...f.launch(),
      conversationId: undefined,
    }),
  ).toThrow("retained writer");
  expect(f.state).toEqual(before);
});

it("requires the selected default's complete lease before admitting new work", () => {
  const f = fixture();
  f.state.leases["provider-default:codex"].components = [digest("a")];
  const before = structuredClone(f.state);
  expect(() =>
    admitConversationLaunch(f.state, {
      ...f.launch(),
      conversationId: undefined,
    }),
  ).toThrow("default dependency lease");
  expect(f.state).toEqual(before);
});

it("protects a pending launch and its exact closure until confirmed native completion", async () => {
  const f = fixture();
  f.imported();
  const admitted = admitConversationLaunch(f.state, f.launch());
  expect(f.state.leases["execution-lease-1"]).toMatchObject({
    kind: "pending",
    components: f.runtimes.a.components,
  });
  expect(() =>
    admitConversationLaunch(f.state, {
      ...f.launch(),
      executionId: "concurrent",
      leaseId: "concurrent",
    }),
  ).toThrow("execution");
  recordConversationLaunch(f.state, {
    leaseId: "execution-lease-1",
    proof: await verifiedLaunch(admitted.launchScope),
  });
  expect(f.state.leases["execution-lease-1"].kind).toBe("live");
  expect(() =>
    completeConversationExecution(f.state, { leaseId: "execution-lease-1" }),
  ).toThrow("verified");
  completeConversationExecution(f.state, {
    leaseId: "execution-lease-1",
    proof: await verifiedCompletion(f.state.leases["execution-lease-1"]),
  });
  expect(f.state.leases["execution-lease-1"]).toBeUndefined();
  expect(f.state.leases["resume:codex:thread-1"].components).toEqual(
    f.runtimes.a.components,
  );
});

it("binds a new native identity to its already leased runtime without replacing an existing binding", async () => {
  const f = fixture();
  const launch = { ...f.launch(), conversationId: undefined };
  const admitted = admitConversationLaunch(f.state, launch);
  const proof = await verifiedLaunch(admitted.launchScope, "native-new");
  recordConversationLaunch(f.state, {
    leaseId: launch.leaseId,
    proof,
  });
  expect(f.state.bindings["codex:native-new"]).toMatchObject({
    runtime: f.runtimes.a,
    domainId: "original",
    accountId: "account-1",
  });
  expect(f.state.leases["resume:codex:native-new"].components).toEqual(
    f.runtimes.a.components,
  );
  expect(() =>
    recordConversationLaunch(f.state, {
      leaseId: launch.leaseId,
      proof: { ...proof, conversationId: "different-id" },
    }),
  ).toThrow();
});

it("keeps pending code protected when a caller supplies digests or a copied launch proof", async () => {
  const f = fixture();
  f.imported();
  const admitted = admitConversationLaunch(f.state, f.launch());
  const proof = await verifiedLaunch(admitted.launchScope);
  const before = structuredClone(f.state);
  expect(() =>
    recordConversationLaunch(f.state, {
      leaseId: admitted.leaseId,
      conversationId: "thread-1",
      processReceiptDigest: digest("caller process"),
      identityReceiptDigest: digest("caller identity"),
    }),
  ).toThrow("verified native launch");
  expect(() =>
    recordConversationLaunch(f.state, {
      leaseId: admitted.leaseId,
      proof: structuredClone(proof),
    }),
  ).toThrow("verified native launch");
  expect(() =>
    completeConversationExecution(f.state, {
      leaseId: admitted.leaseId,
      completionReceiptDigest: digest("caller completion"),
    }),
  ).toThrow("verified settlement");
  expect(f.state).toEqual(before);
});

it("requires a trusted launch authority and rejects its mismatched account scope", async () => {
  const f = fixture();
  f.imported();
  const admitted = admitConversationLaunch(f.state, f.launch());
  await expect(
    verifyConversationLaunch(undefined, admitted.launchScope, "receipt"),
  ).rejects.toThrow("authority");
  const wrongAccount = await verifiedLaunch({
    ...admitted.launchScope,
    accountId: "account-2",
  });
  expect(() =>
    recordConversationLaunch(f.state, {
      leaseId: admitted.leaseId,
      proof: wrongAccount,
    }),
  ).toThrow("exact admission");
  await expect(
    verifyConversationLaunch(
      {
        async readLaunchReceipt() {
          return {
            receiptId: "receipt",
            outcome: "started",
            conversationId: "thread-1",
            scope: { ...admitted.launchScope, accountId: "account-2" },
            processReceiptDigest: digest("process"),
            identityReceiptDigest: digest("identity"),
          };
        },
      },
      admitted.launchScope,
      "receipt",
    ),
  ).rejects.toThrow("exact admitted execution");
});

it("binds a pending new launch to its original closure after the default changes", async () => {
  const f = fixture();
  const admitted = admitConversationLaunch(f.state, {
    ...f.launch(),
    conversationId: undefined,
  });
  admitDomainWriters(f.state, {
    domainId: "original",
    approvalId: f.approve(["a", "b"]),
  });
  setProviderDefault(f.state, {
    provider: "codex",
    domainId: "original",
    runtimeId: "b",
  });
  recordConversationLaunch(f.state, {
    leaseId: admitted.leaseId,
    proof: await verifiedLaunch(
      admitted.launchScope,
      "original-runtime-thread",
    ),
  });
  expect(f.state.bindings["codex:original-runtime-thread"].runtime).toEqual(
    f.runtimes.a,
  );
  expect(
    f.state.leases["resume:codex:original-runtime-thread"].components,
  ).toEqual(f.runtimes.a.components);
});

it("rejects completion from another admission revision or owner", async () => {
  const f = fixture();
  f.imported();
  const admitted = admitConversationLaunch(f.state, f.launch());
  const lease = f.state.leases[admitted.leaseId];
  const wrongRevision = await verifiedCompletion({
    ...lease,
    admissionRevision: lease.admissionRevision + 1,
  });
  const wrongOwner = await verifiedCompletion({
    ...lease,
    execution: {
      ...lease.execution,
      owner: { ...lease.execution.owner, attemptId: "different-attempt" },
    },
  });
  const before = structuredClone(f.state);
  for (const proof of [wrongRevision, wrongOwner])
    expect(() =>
      completeConversationExecution(f.state, {
        leaseId: admitted.leaseId,
        proof,
      }),
    ).toThrow("owner and revision");
  expect(f.state).toEqual(before);
});

it("never reuses a previously consumed native launch receipt for a later execution", async () => {
  const f = fixture();
  f.imported();
  const admitted = admitConversationLaunch(f.state, f.launch());
  recordConversationLaunch(f.state, {
    leaseId: admitted.leaseId,
    proof: await verifiedLaunch(
      admitted.launchScope,
      "thread-1",
      "reused-receipt",
    ),
  });
  completeConversationExecution(f.state, {
    leaseId: admitted.leaseId,
    proof: await verifiedCompletion(f.state.leases[admitted.leaseId]),
  });
  const next = f.launch();
  next.executionId = next.execution.executionId =
    "33333333-3333-4333-8333-333333333333";
  const readmitted = admitConversationLaunch(f.state, next);
  const reused = await verifiedLaunch(
    readmitted.launchScope,
    "thread-1",
    "reused-receipt",
  );
  const before = structuredClone(f.state);
  expect(() =>
    recordConversationLaunch(f.state, {
      leaseId: readmitted.leaseId,
      proof: reused,
    }),
  ).toThrow("already been consumed");
  expect(f.state).toEqual(before);
});

function rebindFixture() {
  const f = fixture();
  f.imported();
  const approvalId = f.approve(["a", "b"], [{ from: "a", to: "b" }]);
  admitDomainWriters(f.state, { domainId: "original", approvalId });
  const rebind = {
    id: "rebind-1",
    provider: "codex",
    conversationId: "thread-1",
    runtimeId: "b",
    accountId: "account-1",
    policyDigest,
  };
  return { ...f, rebind };
}

it("keeps both prepared rebind writers in every replacement coexistence approval", () => {
  const f = rebindFixture();
  prepareDormantRebind(f.state, f.rebind);
  expect(f.state.domains.original.runtimeRebindCounts).toEqual({ a: 1, b: 1 });
  expect(() =>
    admitDomainWriters(f.state, {
      domainId: "original",
      approvalId: "approval-a",
    }),
  ).toThrow("retained writer");
  cancelDormantRebind(f.state, "rebind-1");
  admitDomainWriters(f.state, {
    domainId: "original",
    approvalId: "approval-a",
  });
  expect(f.state.domains.original.runtimeRebindCounts).toEqual({});
});

it("retains the previous writer until the committed rebind releases its old resume lease", () => {
  const f = rebindFixture();
  prepareDormantRebind(f.state, f.rebind);
  commitDormantRebind(f.state, "rebind-1");
  setProviderDefault(f.state, {
    provider: "codex",
    domainId: "original",
    runtimeId: "b",
  });
  const onlyB = f.approve(["b"]);
  expect(() =>
    admitDomainWriters(f.state, { domainId: "original", approvalId: onlyB }),
  ).toThrow("retained writer");
  finalizeDormantRebind(f.state, "rebind-1");
  admitDomainWriters(f.state, { domainId: "original", approvalId: onlyB });
  expect(f.state.domains.original.runtimeRebindCounts).toEqual({});
  expect(resolveConversationLaunch(f.state, f.launch()).runtime.id).toBe("b");
});

it("retains both resume closures across the binding commit and releases only the obsolete lease", () => {
  const f = rebindFixture();
  prepareDormantRebind(f.state, f.rebind);
  expect(f.state.leases["rebind:rebind-1"].components).toEqual(
    f.runtimes.b.components,
  );
  expect(f.state.leases["resume:codex:thread-1"].components).toEqual(
    f.runtimes.a.components,
  );
  commitDormantRebind(f.state, "rebind-1");
  expect(f.state.bindings["codex:thread-1"].runtime.id).toBe("b");
  expect(f.state.leases["resume:codex:thread-1"]).toBeDefined();
  expect(() => admitConversationLaunch(f.state, f.launch())).toThrow("rebind");
  finalizeDormantRebind(f.state, "rebind-1");
  expect(f.state.leases["resume:codex:thread-1"]).toBeUndefined();
  expect(f.state.bindings["codex:thread-1"].resumeLeaseId).toBe(
    "rebind:rebind-1",
  );
  expect(f.state.leases["rebind:rebind-1"].components).toEqual(
    f.runtimes.b.components,
  );
  expect(resolveConversationLaunch(f.state, f.launch()).runtime.id).toBe("b");
});

it.each(["pending", "live"])(
  "rejects dormant rebinding while an execution is %s",
  async (kind) => {
    const f = rebindFixture();
    const admitted = admitConversationLaunch(f.state, f.launch());
    if (kind === "live")
      recordConversationLaunch(f.state, {
        leaseId: "execution-lease-1",
        proof: await verifiedLaunch(admitted.launchScope),
      });
    expect(() => prepareDormantRebind(f.state, f.rebind)).toThrow("execution");
    expect(f.state.pendingRebinds).toEqual({});
    expect(f.state.leases["rebind:rebind-1"]).toBeUndefined();
  },
);

it("does not treat writer coexistence as permission to resume with a different runtime", () => {
  const f = fixture();
  f.imported();
  admitDomainWriters(f.state, {
    domainId: "original",
    approvalId: f.approve(["a", "b"]),
  });
  expect(() =>
    prepareDormantRebind(f.state, {
      id: "rebind-1",
      provider: "codex",
      conversationId: "thread-1",
      runtimeId: "b",
      accountId: "account-1",
      policyDigest,
    }),
  ).toThrow("resume");
});

it("cancels an uncommitted rebind without dropping the original resume target", () => {
  const f = rebindFixture();
  prepareDormantRebind(f.state, f.rebind);
  cancelDormantRebind(f.state, "rebind-1");
  expect(f.state.bindings["codex:thread-1"].runtime.id).toBe("a");
  expect(f.state.leases["resume:codex:thread-1"]).toBeDefined();
  expect(f.state.leases["rebind:rebind-1"]).toBeUndefined();
});

it("does not infer a rollback resume edge after rebinding", () => {
  const f = rebindFixture();
  prepareDormantRebind(f.state, f.rebind);
  commitDormantRebind(f.state, "rebind-1");
  finalizeDormantRebind(f.state, "rebind-1");
  expect(() =>
    prepareDormantRebind(f.state, {
      ...f.rebind,
      id: "rollback",
      runtimeId: "a",
    }),
  ).toThrow("resume");
});

it("keeps unknown historical account and policy unresolved until original provenance is supplied", () => {
  const f = fixture();
  registerLegacyConversation(f.state, {
    provider: "codex",
    conversationId: "unknown",
    domainId: "original",
    accountId: null,
    policyDigest: null,
    provenance: {
      status: "unresolved",
      reason: "missing-provenance",
      retainedComponents: [],
    },
  });
  expect(f.state.bindings["codex:unknown"].accountId).toBeNull();
  expect(() => resolveConversationLaunch(f.state, f.launch("unknown"))).toThrow(
    "provenance",
  );
  expect(() =>
    resolveLegacyConversation(f.state, {
      ...f.launch("unknown"),
      runtime: f.runtimes.a,
    }),
  ).toThrow("provenance");
  resolveLegacyConversation(f.state, {
    ...f.launch("unknown"),
    runtime: f.runtimes.a,
    launchReceiptDigest: digest("original historical launch"),
    identityReceiptDigest: digest("original historical identity"),
  });
  expect(f.state.domains.original.unresolvedBindingCount).toBe(0);
  expect(
    resolveConversationLaunch(f.state, f.launch("unknown")).runtime.id,
  ).toBe("a");
});

it("changes the allowed writer set using runtime counters without the reducer enumerating historical bindings", () => {
  const f = fixture();
  f.imported();
  const approvalId = f.approve(["a", "b"]);
  f.state.bindings = new Proxy(f.state.bindings, {
    ownKeys() {
      throw new Error(
        "This reducer must not enumerate historical conversations.",
      );
    },
  });
  admitDomainWriters(f.state, { domainId: "original", approvalId });
  expect(f.state.domains.original.approvalId).toBe(approvalId);
});

async function durableFixture() {
  const f = rebindFixture();
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-provider-journal-"),
  );
  directories.push(directory);
  const journal = new ReleaseJournal(directory);
  await journal.withTransaction((state) => {
    for (const table of [
      "operations",
      "domains",
      "bindings",
      "leases",
      "providerDefaults",
      "coexistenceApprovals",
      "pendingRebinds",
      "consumedSettlements",
    ])
      Object.assign(state[table], f.state[table]);
  });
  return { ...f, journal };
}

it("recovers both resume targets from the real journal on either side of the binding commit", async () => {
  const f = await durableFixture();
  await f.journal.withTransaction((state) =>
    prepareDormantRebind(state, f.rebind),
  );
  let state = await f.journal.read();
  expect(dependencyRoots(state).has(digest("a"))).toBe(true);
  expect(dependencyRoots(state).has(digest("b"))).toBe(true);
  expect(state.bindings["codex:thread-1"].runtime.id).toBe("a");
  await expect(
    f.journal.withTransaction((state) => {
      commitDormantRebind(state, "rebind-1");
      throw new Error("termination before durable commit");
    }),
  ).rejects.toThrow("termination");
  expect((await f.journal.read()).bindings["codex:thread-1"].runtime.id).toBe(
    "a",
  );
  await f.journal.withTransaction((state) =>
    commitDormantRebind(state, "rebind-1"),
  );
  state = await f.journal.read();
  expect(state.bindings["codex:thread-1"].runtime.id).toBe("b");
  expect(state.leases["resume:codex:thread-1"]).toBeDefined();
  expect(state.leases["rebind:rebind-1"]).toBeDefined();
  await f.journal.withTransaction((state) =>
    finalizeDormantRebind(state, "rebind-1"),
  );
  expect(
    (await f.journal.read()).leases["resume:codex:thread-1"],
  ).toBeUndefined();
});

it("serializes launch, dormant rebinding and collection through the same installation authority", async () => {
  const f = await durableFixture();
  let entered, failed, release;
  const admitted = new Promise((resolve, reject) => {
    entered = resolve;
    failed = reject;
  });
  const held = f.journal.withTransaction(async (state) => {
    admitConversationLaunch(state, f.launch());
    entered();
    await new Promise((resolve) => {
      release = resolve;
    });
  });
  void held.catch(failed);
  let rebinding, collection;
  let rebindEntered = false,
    collectionEntered = false;
  try {
    await admitted;
    rebinding = f.journal
      .withTransaction((state) => {
        rebindEntered = true;
        prepareDormantRebind(state, f.rebind);
      })
      .catch((error) => error);
    collection = f.journal.withTransaction((state) => {
      collectionEntered = true;
      return dependencyRoots(state);
    });
    expect(rebindEntered).toBe(false);
    expect(collectionEntered).toBe(false);
  } finally {
    release();
    await held;
  }
  expect((await rebinding).message).toContain("execution");
  expect((await collection).has(digest("a"))).toBe(true);
  expect((await f.journal.read()).leases["execution-lease-1"].kind).toBe(
    "pending",
  );
});

it("rejects mismatched resume lease ownership and incomplete replacement closures", () => {
  const f = rebindFixture();
  f.state.leases["resume:codex:thread-1"].consumer.conversationId =
    "other-thread";
  expect(() => resolveConversationLaunch(f.state, f.launch())).toThrow(
    "consumer",
  );
  f.state.leases["resume:codex:thread-1"].consumer.conversationId = "thread-1";
  prepareDormantRebind(f.state, f.rebind);
  f.state.leases["rebind:rebind-1"].components = [digest("b")];
  expect(() => commitDormantRebind(f.state, "rebind-1")).toThrow("dependency");
  expect(f.state.bindings["codex:thread-1"].runtime.id).toBe("a");
});

it("does not replace another consumer lease when selecting a provider default", () => {
  const f = fixture();
  f.state.leases["provider-default:codex"] = {
    id: "provider-default:codex",
    kind: "live",
    components: [digest("original consumer")],
    consumer: { type: "other-owner" },
  };
  expect(() =>
    setProviderDefault(f.state, {
      provider: "codex",
      domainId: "original",
      runtimeId: "a",
    }),
  ).toThrow("another consumer");
  expect(f.state.leases["provider-default:codex"].components).toEqual([
    digest("original consumer"),
  ]);
});

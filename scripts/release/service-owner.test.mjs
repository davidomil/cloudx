import { expect, it, vi } from "vitest";
import {
  validateExecutionIdentity,
  verifySettlement,
} from "./completion-proof.mjs";
import { admitServiceQuery } from "./provider-state.mjs";

const executionId = "11111111-1111-4111-8111-111111111111";
const bootId = "22222222-2222-4222-8222-222222222222";
const lifecycleInstanceId = "33333333-3333-4333-8333-333333333333";
const taskId = "44444444-4444-4444-8444-444444444444";
const voiceRequestId = "55555555-5555-4555-8555-555555555555";
const attemptId = "66666666-6666-4666-8666-666666666666";
const policyDigest = `sha256:${"a".repeat(64)}`;

function serviceExecution(serviceId = "voice-context") {
  return {
    executionId,
    bootId,
    pidNamespace: "pid:[1234]",
    owner: {
      kind: "service",
      serviceId,
      lifecycleInstanceId,
      lifecycleGeneration: "generation-7",
      taskId,
      voiceRequestId,
      ...(serviceId === "voice-planner" ? { attemptId } : {}),
    },
  };
}

it("keeps the exact historical voice-context owner without a planner attempt", () => {
  const execution = serviceExecution();
  const validated = validateExecutionIdentity(execution);
  expect(validated).toEqual(execution);
  expect(validated).not.toBe(execution);
  expect(validated.owner).not.toBe(execution.owner);
  expect(Object.keys(validated.owner).sort()).toEqual([
    "kind",
    "lifecycleGeneration",
    "lifecycleInstanceId",
    "serviceId",
    "taskId",
    "voiceRequestId",
  ]);
});

it("accepts the distinct original voice-planner owner with its attempt", () => {
  const execution = serviceExecution("voice-planner");
  const validated = validateExecutionIdentity(execution);
  expect(validated).toEqual(execution);
  execution.owner.attemptId = "77777777-7777-4777-8777-777777777777";
  expect(validated.owner.attemptId).toBe(attemptId);
});

it.each([
  ["a planner attempt on historical context", (execution) => {
    execution.owner.attemptId = attemptId;
  }, "voice-context"],
  ["a missing planner attempt", (execution) => {
    delete execution.owner.attemptId;
  }, "voice-planner"],
  ["an unsupported service", (execution) => {
    execution.owner.serviceId = "other-service";
  }, "voice-planner"],
  ["a fake Forge tab", (execution) => {
    execution.owner.tabId = "invented-tab";
  }, "voice-planner"],
  ["an arbitrary operation", (execution) => {
    execution.owner.operation = "thread/list";
  }, "voice-planner"],
  ["a command", (execution) => {
    execution.owner.command = "codex";
  }, "voice-planner"],
])("refuses %s as a service execution owner", (_name, change, serviceId) => {
  const execution = serviceExecution(serviceId);
  change(execution);
  expect(() => validateExecutionIdentity(execution)).toThrow(
    "complete exact execution binding",
  );
});

it.each(["lifecycleInstanceId", "taskId", "voiceRequestId", "attemptId"])(
  "requires the planner's original UUID %s",
  (field) => {
    for (const value of [undefined, "", "not-a-uuid", 7]) {
      const execution = serviceExecution("voice-planner");
      if (value === undefined) delete execution.owner[field];
      else execution.owner[field] = value;
      expect(() => validateExecutionIdentity(execution)).toThrow(
        "complete exact execution binding",
      );
    }
  },
);

it.each(["", "generation with spaces", "g".repeat(129), 7])(
  "refuses an invalid planner lifecycle generation %s",
  (generation) => {
    const execution = serviceExecution("voice-planner");
    execution.owner.lifecycleGeneration = generation;
    expect(() => validateExecutionIdentity(execution)).toThrow(
      "complete exact execution binding",
    );
  },
);

it("cannot use a planner identity to inspect or admit a private conversation query", () => {
  const inspectState = vi.fn(() => {
    throw new Error("A planner must not inspect private query state.");
  });
  const state = new Proxy({}, { get: inspectState });
  const input = {
    leaseId: "planner-cannot-be-private-query",
    execution: serviceExecution("voice-planner"),
    provider: "codex",
    domainId: "explicit-domain",
    runtimeId: "explicit-runtime",
    accountId: "explicit-account",
    sourceId: "explicit-source",
    policyDigest,
    configurationDigest: policyDigest,
    query: { method: "thread/list", cwd: "/controlled/project", limit: 10 },
  };
  expect(() => admitServiceQuery(state, input)).toThrow();
  expect(inspectState).not.toHaveBeenCalled();
});

it("requires trusted original settlement for a planner instead of accepting identity as completion", async () => {
  const scope = {
    purpose: "execution",
    resourceId: "original-planner-lease",
    revision: 3,
    execution: serviceExecution("voice-planner"),
  };
  await expect(verifySettlement(undefined, scope, "planner-settlement"))
    .rejects.toThrow("trusted completion authority");
});

it.each(["admissionClosed", "effectsSettled", "writerLeaseReleased"])(
  "does not release planner ownership without original %s evidence",
  async (missingEvidence) => {
    const scope = {
      purpose: "execution",
      resourceId: "original-planner-lease",
      revision: 3,
      execution: serviceExecution("voice-planner"),
    };
    const receipt = {
      receiptId: "planner-settlement",
      scope,
      outcome: "completed",
      admissionClosed: true,
      effectsSettled: true,
      writerLeaseReleased: true,
    };
    delete receipt[missingEvidence];
    const authority = { verifySettlement: vi.fn(async () => receipt) };
    await expect(verifySettlement(authority, scope, receipt.receiptId))
      .rejects.toThrow("service effects and writer lease release");
    expect(authority.verifySettlement).toHaveBeenCalledOnce();
  },
);

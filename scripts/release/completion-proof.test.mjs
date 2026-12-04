import { expect, it, vi } from "vitest";
import {
  consumeSettlement,
  isVerifiedSettlement,
  requireVerifiedSettlement,
  validateExecutionIdentity,
  verifySettlement,
} from "./completion-proof.mjs";

function scope(purpose = "execution") {
  return {
    purpose,
    resourceId: "lease-1",
    revision: 3,
    execution: {
      executionId: "11111111-1111-4111-8111-111111111111",
      bootId: "22222222-2222-4222-8222-222222222222",
      pidNamespace: "pid:[42]",
      owner: {
        kind: "forge",
        workerId: "worker-1",
        attemptId: "attempt-1",
        tabId: "tab-1",
      },
    },
  };
}

function authority(proof) {
  return { verifySettlement: vi.fn(async () => proof) };
}

it("keeps a lease held when only the parent exit or a caller completion flag is known", async () => {
  for (const evidence of [
    "parent-is-dead",
    { exited: true },
    { descendantsSettled: true },
  ]) {
    await expect(
      verifySettlement(undefined, scope(), evidence),
    ).rejects.toThrow("trusted completion authority");
  }
});

it.each(["completed", "not-dispatched", "tree-fenced"])(
  "accepts an exact %s receipt verified by the execution owner",
  async (outcome) => {
    const expected = scope();
    const proof = { receiptId: "receipt-1", scope: expected, outcome };
    const trusted = authority(proof);
    expect(await verifySettlement(trusted, expected, "receipt-1")).toEqual(
      proof,
    );
    expect(trusted.verifySettlement).toHaveBeenCalledWith({
      scope: expected,
      receiptRef: "receipt-1",
    });
  },
);

it.each([
  [
    "resource",
    (value) => {
      value.resourceId = "lease-2";
    },
  ],
  [
    "revision",
    (value) => {
      value.revision++;
    },
  ],
  [
    "purpose",
    (value) => {
      value.purpose = "preparation";
    },
  ],
  [
    "execution",
    (value) => {
      value.execution.executionId = "33333333-3333-4333-8333-333333333333";
    },
  ],
  [
    "boot",
    (value) => {
      value.execution.bootId = "33333333-3333-4333-8333-333333333333";
    },
  ],
  [
    "PID namespace",
    (value) => {
      value.execution.pidNamespace = "pid:[43]";
    },
  ],
  [
    "worker",
    (value) => {
      value.execution.owner.workerId = "worker-2";
    },
  ],
  [
    "attempt",
    (value) => {
      value.execution.owner.attemptId = "attempt-2";
    },
  ],
  [
    "tab",
    (value) => {
      value.execution.owner.tabId = "tab-2";
    },
  ],
])(
  "rejects a stale or reused receipt for another %s",
  async (_label, change) => {
    const expected = scope();
    const recorded = structuredClone(expected);
    change(recorded);
    await expect(
      verifySettlement(
        authority({
          receiptId: "receipt-1",
          scope: recorded,
          outcome: "completed",
        }),
        expected,
        "receipt-1",
      ),
    ).rejects.toThrow("does not match");
  },
);

it("requires the same receipt reference that the authority verified", async () => {
  const expected = scope();
  await expect(
    verifySettlement(
      authority({
        receiptId: "receipt-2",
        scope: expected,
        outcome: "completed",
      }),
      expected,
      "receipt-1",
    ),
  ).rejects.toThrow("does not match");
});

it("rejects unresolved supervision even after the parent has exited", async () => {
  const expected = scope("preparation");
  await expect(
    verifySettlement(
      authority({
        receiptId: "receipt-1",
        scope: expected,
        outcome: "parent-exited",
      }),
      expected,
      "receipt-1",
    ),
  ).rejects.toThrow("descendant completion");
});

it("requires the writer authority to confirm admission, effects and exclusive lease release", async () => {
  const expected = scope("writer-handoff");
  const proof = {
    receiptId: "receipt-1",
    scope: expected,
    outcome: "tree-fenced",
    admissionClosed: true,
    effectsSettled: true,
    writerLeaseReleased: true,
  };
  expect(
    await verifySettlement(authority(proof), expected, "receipt-1"),
  ).toEqual(proof);
  for (const field of [
    "admissionClosed",
    "effectsSettled",
    "writerLeaseReleased",
  ]) {
    await expect(
      verifySettlement(
        authority({ ...proof, [field]: false }),
        expected,
        "receipt-1",
      ),
    ).rejects.toThrow("writer admission");
  }
  await expect(
    verifySettlement(
      authority({ ...proof, outcome: "completed" }),
      expected,
      "receipt-1",
    ),
  ).rejects.toThrow("writer admission");
});

it("does not let authority mutation replace the requested owner or revision", async () => {
  const expected = scope();
  const trusted = {
    async verifySettlement({ scope: supplied }) {
      supplied.revision++;
      return { receiptId: "receipt-1", scope: supplied, outcome: "completed" };
    },
  };
  await expect(
    verifySettlement(trusted, expected, "receipt-1"),
  ).rejects.toThrow("does not match");
  expect(expected.revision).toBe(3);
});

it("rejects an incomplete same-boot binding before calling the authority", async () => {
  const expected = scope();
  delete expected.execution.owner.tabId;
  const trusted = authority(undefined);
  await expect(
    verifySettlement(trusted, expected, "receipt-1"),
  ).rejects.toThrow("exact execution binding");
  expect(trusted.verifySettlement).not.toHaveBeenCalled();
});

it("rejects copied receipt objects and freezes the verified owner binding", async () => {
  const expected = scope();
  const proof = await verifySettlement(
    authority({
      receiptId: "receipt-1",
      scope: expected,
      outcome: "completed",
    }),
    expected,
    "receipt-1",
  );
  expect(isVerifiedSettlement(proof)).toBe(true);
  expect(requireVerifiedSettlement(proof, expected)).toBe("receipt-1");
  expect(() => {
    proof.scope.revision++;
  }).toThrow(TypeError);
  expect(() => {
    proof.scope.execution.owner.tabId = "tab-2";
  }).toThrow(TypeError);
  expect(() =>
    requireVerifiedSettlement(structuredClone(proof), expected),
  ).toThrow("trusted verified settlement");
  expect(() => requireVerifiedSettlement({ ...proof }, expected)).toThrow(
    "trusted verified settlement",
  );
});

it("consumes a verified receipt once in the releasing transaction", async () => {
  const expected = scope();
  const proof = await verifySettlement(
    authority({
      receiptId: "receipt-1",
      scope: expected,
      outcome: "completed",
    }),
    expected,
    "receipt-1",
  );
  const state = { consumedSettlements: {} };
  expect(consumeSettlement(state, proof, expected)).toBe("receipt-1");
  expect(state.consumedSettlements["receipt-1"]).toEqual(expected);
  expect(() => consumeSettlement(state, proof, expected)).toThrow(
    "already consumed",
  );
  expect(() =>
    consumeSettlement(structuredClone(state), proof, expected),
  ).toThrow("already consumed");
});

it("does not consume a proof after owner replacement or a stale revision", async () => {
  const expected = scope();
  const proof = await verifySettlement(
    authority({
      receiptId: "receipt-1",
      scope: expected,
      outcome: "completed",
    }),
    expected,
    "receipt-1",
  );
  const state = { consumedSettlements: {} };
  expect(() =>
    consumeSettlement(state, proof, {
      ...expected,
      revision: expected.revision + 1,
    }),
  ).toThrow("does not match");
  expect(state.consumedSettlements).toEqual({});
});

it("rejects serialized identity types that only coerce to valid strings", () => {
  const execution = scope().execution;
  for (const field of ["executionId", "bootId", "pidNamespace"]) {
    expect(() =>
      validateExecutionIdentity({ ...execution, [field]: [execution[field]] }),
    ).toThrow("exact execution binding");
  }
});

it("binds preparation proof to the exact release attempt and manifest", async () => {
  const expected = {
    ...scope("preparation"),
    attempt: "33333333-3333-4333-8333-333333333333",
    manifestDigest: `sha256:${"a".repeat(64)}`,
  };
  const proof = await verifySettlement(
    authority({
      receiptId: "receipt-1",
      scope: expected,
      outcome: "completed",
    }),
    expected,
    "receipt-1",
  );
  expect(requireVerifiedSettlement(proof, expected)).toBe("receipt-1");
  expect(() =>
    requireVerifiedSettlement(proof, {
      ...expected,
      attempt: "44444444-4444-4444-8444-444444444444",
    }),
  ).toThrow("does not match");
  expect(() =>
    requireVerifiedSettlement(proof, {
      ...expected,
      manifestDigest: `sha256:${"b".repeat(64)}`,
    }),
  ).toThrow("does not match");
});

function serviceScope() {
  const expected = scope();
  expected.execution.owner = {
    kind: "service",
    serviceId: "voice-context",
    lifecycleInstanceId: "33333333-3333-4333-8333-333333333333",
    lifecycleGeneration: "generation-7",
    taskId: "44444444-4444-4444-8444-444444444444",
    voiceRequestId: "55555555-5555-4555-8555-555555555555",
  };
  return expected;
}

it("accepts a genuine service execution without a tab, conversation or worker identity", () => {
  const expected = serviceScope();
  expect(validateExecutionIdentity(expected.execution)).toEqual(
    expected.execution,
  );
});

it.each([
  ["service", "serviceId", "another-service"],
  ["instance", "lifecycleInstanceId", "instance"],
  ["generation", "lifecycleGeneration", "x".repeat(129)],
  ["generation type", "lifecycleGeneration", ["generation-7"]],
  ["task", "taskId", "task"],
  ["request", "voiceRequestId", "request"],
  ["extra tab", "tabId", "tab-1"],
])(
  "rejects an invalid service %s before consulting an authority",
  async (_name, key, value) => {
    const expected = serviceScope();
    expected.execution.owner[key] = value;
    const trusted = authority({
      receiptId: "receipt-1",
      scope: expected,
      outcome: "completed",
    });
    await expect(
      verifySettlement(trusted, expected, "receipt-1"),
    ).rejects.toThrow("exact execution binding");
    expect(trusted.verifySettlement).not.toHaveBeenCalled();
  },
);

it.each(["completed", "not-dispatched", "tree-fenced"])(
  "requires original service effects and writer release for %s settlement",
  async (outcome) => {
    const expected = serviceScope();
    const receipt = {
      receiptId: "service-settled",
      scope: expected,
      outcome,
      admissionClosed: true,
      effectsSettled: true,
      writerLeaseReleased: true,
    };
    for (const field of [
      "admissionClosed",
      "effectsSettled",
      "writerLeaseReleased",
    ]) {
      await expect(
        verifySettlement(
          authority({ ...receipt, [field]: false }),
          expected,
          receipt.receiptId,
        ),
      ).rejects.toThrow("service effects");
    }
    expect(
      await verifySettlement(authority(receipt), expected, receipt.receiptId),
    ).toEqual(receipt);
  },
);

it("does not replace a service owner or generation in verified settlement", async () => {
  const expected = serviceScope();
  const proof = await verifySettlement(
    authority({
      receiptId: "service-settled",
      scope: expected,
      outcome: "completed",
      admissionClosed: true,
      effectsSettled: true,
      writerLeaseReleased: true,
    }),
    expected,
    "service-settled",
  );
  for (const key of [
    "lifecycleInstanceId",
    "lifecycleGeneration",
    "taskId",
    "voiceRequestId",
  ]) {
    const other = structuredClone(expected);
    other.execution.owner[key] =
      key === "lifecycleGeneration"
        ? "generation-8"
        : "66666666-6666-4666-8666-666666666666";
    expect(() => requireVerifiedSettlement(proof, other)).toThrow(
      "does not match",
    );
  }
});

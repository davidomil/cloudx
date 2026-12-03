import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { CandidateSupervisor } from "./candidate-supervisor.mjs";
import { validateExecutionIdentity } from "./completion-proof.mjs";

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});
const bootId = "11111111-1111-4111-8111-111111111111";
const digest = `sha256:${"a".repeat(64)}`;
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "candidate-authority-"));
  roots.push(root);
  const manager = {
    identity: async () => ({ bootId, pidNamespace: "pid:[10]" }),
  };
  const supervisor = new CandidateSupervisor({
    root,
    hostInstanceId: randomUUID(),
    manager,
  });
  const operation = {
    id: "update",
    attempt: randomUUID(),
    manifestDigest: digest,
    settlementRevision: 3,
  };
  const binding = await supervisor.allocate(operation);
  Object.assign(operation, {
    preparationExecution: binding.execution,
    preparationAllocationDigest: binding.allocationDigest,
  });
  return { root, manager, supervisor, operation, binding };
}
it("allocates a genuine installation-owned execution once and preserves its original host across restart", async () => {
  const f = await fixture();
  expect(f.binding.execution.owner).toMatchObject({
    kind: "installation",
    operationId: "update",
    attemptId: f.operation.attempt,
  });
  expect(f.binding.execution.owner).not.toHaveProperty("workerId");
  const restarted = new CandidateSupervisor({
    root: f.root,
    hostInstanceId: randomUUID(),
    manager: f.manager,
  });
  expect(await restarted.allocate(f.operation)).toEqual(f.binding);
});
it("seals a known closed allocation as not-dispatched and never infers that from missing evidence", async () => {
  const f = await fixture();
  const settled = await f.supervisor.settlementFor(f.operation);
  expect(
    (
      await f.supervisor.verifySettlement({
        scope: settled.scope,
        receiptRef: settled.receiptRef,
      })
    ).outcome,
  ).toBe("not-dispatched");
  await fs.rename(
    path.join(f.root, f.operation.attempt),
    path.join(f.root, "substituted"),
  );
  await fs.mkdir(path.join(f.root, f.operation.attempt));
  await expect(f.supervisor.settlementFor(f.operation)).rejects.toThrow();
});
it("rejects preparation receipts for writer handoff, Forge execution and foreign attempts", async () => {
  const f = await fixture();
  const settled = await f.supervisor.settlementFor(f.operation);
  for (const scope of [
    { ...settled.scope, purpose: "writer-handoff" },
    { ...settled.scope, purpose: "execution" },
    { ...settled.scope, attempt: randomUUID() },
    { ...settled.scope, revision: 99 },
    { ...settled.scope, manifestDigest: `sha256:${"b".repeat(64)}` },
    {
      ...settled.scope,
      execution: { ...settled.scope.execution, bootId: randomUUID() },
    },
    {
      ...settled.scope,
      execution: { ...settled.scope.execution, pidNamespace: "pid:[99]" },
    },
    {
      ...settled.scope,
      execution: {
        ...settled.scope.execution,
        owner: { kind: "forge", workerId: "w", attemptId: "a", tabId: "t" },
      },
    },
  ])
    await expect(
      f.supervisor.verifySettlement({ scope, receiptRef: settled.receiptRef }),
    ).rejects.toThrow();
});
it("rejects a conflicting allocation without replacing the original evidence", async () => {
  const f = await fixture();
  await expect(
    f.supervisor.allocate({
      ...f.operation,
      manifestDigest: `sha256:${"b".repeat(64)}`,
    }),
  ).rejects.toThrow("different request");
  expect(await f.supervisor.allocate(f.operation)).toEqual(f.binding);
});
it("refuses missing or changed final evidence instead of trusting an in-memory proof", async () => {
  const f = await fixture();
  const settled = await f.supervisor.settlementFor(f.operation);
  const finalFile = path.join(f.root, f.operation.attempt, "final.json");
  const final = JSON.parse(await fs.readFile(finalFile, "utf8"));
  await fs.writeFile(
    finalFile,
    JSON.stringify({ ...final, outcome: "completed" }),
  );
  await expect(
    f.supervisor.verifySettlement({
      scope: settled.scope,
      receiptRef: settled.receiptRef,
    }),
  ).rejects.toThrow("substituted");
});
it("rejects ownership without a kind and mixed Forge/installation claims", () => {
  const execution = {
    executionId: randomUUID(),
    bootId,
    pidNamespace: "pid:[10]",
    owner: {
      kind: "installation",
      hostInstanceId: randomUUID(),
      operationId: "update",
      attemptId: randomUUID(),
    },
  };
  expect(validateExecutionIdentity(execution)).toEqual(execution);
  expect(() =>
    validateExecutionIdentity({
      ...execution,
      owner: { ...execution.owner, workerId: "w" },
    }),
  ).toThrow();
  const { kind, ...owner } = execution.owner;
  expect(() => validateExecutionIdentity({ ...execution, owner })).toThrow();
});

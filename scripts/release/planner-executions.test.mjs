import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { plannerLimits, reservePlannerAllocation, sealPlannerAllocation, readPlannerSource, readPlannerCommand, readPlannerResult } from "./planner-executions.mjs";

it("reserves the entire proof allowance before an allocation and keeps sealed proof bytes charged", () => {
  const ledger = { schema: 1, kind: "planner-enrollments", custody: "original-host", allocations: [] };
  const record = { id: randomUUID(), kind: "source", stage: "reserved", proof: {} };
  reservePlannerAllocation(ledger, record);
  expect(ledger.allocations[0].reservedBytes).toBe(plannerLimits.allocationBytes);
  sealPlannerAllocation(ledger, record.id, "source-retained", { originalMutationId: record.id });
  expect(ledger.allocations[0].reservedBytes).toBeGreaterThan(Buffer.byteLength(JSON.stringify(ledger.allocations[0])));
  expect(ledger.allocations[0].reservedBytes).toBeLessThan(1024);
  expect(ledger.allocations[0].proof.originalMutationId).toBe(record.id);
});

it("refuses additional reservations before their effects once custody bytes are fully reserved", () => {
  const ledger = { schema: 1, kind: "planner-enrollments", custody: "original-host", allocations: [] };
  for (let allocation = 0; allocation < 7; allocation++) reservePlannerAllocation(ledger, { id: randomUUID(), kind: "preparation", stage: "reserved", proof: {} });
  const before = structuredClone(ledger);
  expect(() => reservePlannerAllocation(ledger, { id: randomUUID(), kind: "preparation", stage: "reserved", proof: {} })).toThrow(/capacity/);
  expect(ledger).toEqual(before);
});

it("refuses oversized metadata without deleting prior evidence", () => {
  const ledger = { schema: 1, kind: "planner-enrollments", custody: "original-host", allocations: [] };
  const id = randomUUID();
  reservePlannerAllocation(ledger, { id, kind: "source", stage: "reserved", proof: {} });
  const before = structuredClone(ledger);
  expect(() => sealPlannerAllocation(ledger, id, "source-retained", { invalid: "x".repeat(plannerLimits.allocationBytes) })).toThrow(/capacity/);
  expect(ledger).toEqual(before);
});

it("accepts only closed dedicated source commands and correlated original replies", () => {
  const command = { kind: "publish-planner-source", mutationId: randomUUID(), documentDigest: `sha256:${"a".repeat(64)}` };
  expect(readPlannerCommand(command)).toEqual(command);
  expect(() => readPlannerCommand({ ...command, approved: true })).toThrow();
  expect(() => readPlannerResult({ stage: "source-retained", source: {} }, command)).toThrow();
  expect(() => readPlannerCommand({ kind: "admit-planner-execution", approved: true })).toThrow();
});

it("keeps API-key-generation principals distinct from provider or history identity", () => {
  const generation = randomUUID();
  const source = { kind: "owned-api-key-generation", providerId: "claude", accountId: "claude-owned-source",
    sourceId: `api-key-source:${generation}`, principalId: `api-key-generation:${generation}`, credentialRevision: generation,
    sourceRevision: `sha256:${"a".repeat(64)}`, storeId: randomUUID(), lifecycleInstanceId: randomUUID(),
    lifecycleGeneration: "2", manifestDigest: `sha256:${"b".repeat(64)}` };
  expect(readPlannerSource(source)).toEqual(source);
  expect(() => readPlannerSource({ ...source, kind: "provider-principal" })).toThrow();
  expect(() => readPlannerSource({ ...source, principalId: source.accountId })).toThrow();
  expect(() => readPlannerSource({ ...source, historyPermission: true })).toThrow();
  const publish = { kind: "publish-planner-source", mutationId: generation, documentDigest: `sha256:${"c".repeat(64)}` };
  expect(readPlannerResult({ stage: "source-retained", source }, publish)).toEqual({ stage: "source-retained", source });
  expect(() => readPlannerResult({ stage: "source-retained", source }, { ...publish, mutationId: randomUUID() })).toThrow();
});

it("refuses the1025th monotonic allocation while preserving its original sealed records", () => {
  const ledger = { schema: 1, kind: "planner-enrollments", custody: "original-host",
    allocations: Array.from({ length: 1024 }, () => ({ id: randomUUID(), kind: "source", stage: "source-retained", proof: {}, reservedBytes: 256 })) };
  const before = structuredClone(ledger);
  expect(() => reservePlannerAllocation(ledger, { id: randomUUID(), kind: "source", stage: "reserved", proof: {} })).toThrow(/capacity/);
  expect(ledger).toEqual(before);
});

it("does not seal the same allocation twice or accept understated UTF-8 capacity", () => {
  const ledger = { schema: 1, kind: "planner-enrollments", custody: "original-host", allocations: [] };
  const id = randomUUID();
  reservePlannerAllocation(ledger, { id, kind: "source", stage: "reserved", proof: {} });
  expect(() => sealPlannerAllocation(ledger, id, "source-retained", { invalid: "λ".repeat(plannerLimits.allocationBytes / 2) })).toThrow(/capacity/);
  sealPlannerAllocation(ledger, id, "source-retained", { originalMutationId: id });
  const before = structuredClone(ledger);
  expect(() => sealPlannerAllocation(ledger, id, "source-retained", {})).toThrow(/reserved/);
  expect(ledger).toEqual(before);
});

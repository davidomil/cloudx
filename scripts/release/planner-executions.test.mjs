import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { readPlannerSource, readPlannerCommand, readPlannerResult } from "./planner-executions.mjs";

it("accepts only closed dedicated source commands and correlated original replies", () => {
  const command = { kind: "publish-planner-source", mutationId: randomUUID(), documentDigest: `sha256:${"a".repeat(64)}` };
  expect(readPlannerCommand(command)).toEqual(command);
  expect(() => readPlannerCommand({ ...command, approved: true })).toThrow();
  expect(() => readPlannerResult({ stage: "source-retained", source: {} }, command)).toThrow();
  expect(() => readPlannerCommand({ kind: "admit-planner-execution", approved: true })).toThrow();
  expect(() => readPlannerCommand({ kind: "reserve-planner-source", mutationId: randomUUID(), documentDigest: command.documentDigest })).toThrow();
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

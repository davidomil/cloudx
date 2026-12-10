import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { readApplicationDependencyCommand } from "./application-dependencies.mjs";
import { readCredentialMutationResult } from "./credential-mutations.mjs";

const mutation = (purpose = "delete-owned-unlaunched") => ({ mutationId: randomUUID(), accountId: "codex-owned", storeId: randomUUID(), lifecycleInstanceId: randomUUID(), providerId: "codex", purpose });
const digest = `sha256:${"a".repeat(64)}`;
const allocation = () => ({ custodyId: "original-host", sequence: "1", nonce: randomUUID() });

it.each(["delete-owned-unlaunched", "create-api-key"])("accepts only the closed original %s mutation begin command", purpose => {
  const command = { kind: "begin-credential-mutation", mutation: { ...mutation(purpose), ...(purpose === "create-api-key" ? { providerId: "claude", accountId: "claude-owned" } : {}) }, before: digest, allocation: allocation() };
  expect(readApplicationDependencyCommand(command)).toEqual(command);
  expect(() => readApplicationDependencyCommand({ ...command, approved: true })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...command, kind: "begin-account-deletion" })).toThrow();
});

it("accepts only complete deletion effect and account-document checkpoints", () => {
  const command = { kind: "settle-credential-mutation", mutation: mutation(), before: digest, allocation: allocation(),
    checkpoint: { documentDigest: digest, effectDigest: digest } };
  expect(readApplicationDependencyCommand(command)).toEqual(command);
  expect(() => readApplicationDependencyCommand({ ...command, checkpoint: { documentDigest: digest } })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...command, mutation: { ...command.mutation, storeId: "foreign" } })).toThrow();
});

it("enrolls only fixed Claude inspection steps and references exact completed executions", () => {
  const scope = { mutation: { ...mutation("create-api-key"), providerId: "claude", accountId: "claude-owned" }, before: digest, allocation: allocation() };
  const reserve = { kind: "reserve-credential-execution", ...scope, step: "policy-version" };
  expect(readApplicationDependencyCommand(reserve)).toEqual(reserve);
  expect(() => readApplicationDependencyCommand({ ...reserve, step: "arbitrary-command" })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...reserve, command: "/usr/bin/claude" })).toThrow();
  const complete = { kind: "complete-credential-execution", ...scope, executionId: randomUUID() };
  expect(readApplicationDependencyCommand(complete)).toEqual(complete);
  expect(() => readApplicationDependencyCommand({ ...complete, completed: true })).toThrow();
});

it("reserves only a new original intent and retires only an exact allocated durable account checkpoint", () => {
  const reserve = { kind: "reserve-credential-mutation", mutation: mutation(), before: digest };
  expect(readApplicationDependencyCommand(reserve)).toEqual(reserve);
  expect(() => readApplicationDependencyCommand({ ...reserve, allocation: allocation() })).toThrow();
  const retire = { ...reserve, kind: "retire-credential-mutation", allocation: allocation(), documentDigest: digest };
  expect(readApplicationDependencyCommand(retire)).toEqual(retire);
  expect(() => readApplicationDependencyCommand({ ...retire, documentDigest: undefined })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...retire, allocation: { ...retire.allocation, sequence: "01" } })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...retire, consumed: true })).toThrow();
});

it("accepts only an issued allocation reply and the exact completed retirement acknowledgement", () => {
  const command = { kind: "reserve-credential-mutation", mutation: mutation(), before: digest };
  const result = { stage: "reserved", mutationId: command.mutation.mutationId, allocation: allocation() };
  expect(readCredentialMutationResult(result, command)).toEqual(result);
  const refusal = { stage: "capacity-refused", mutationId: command.mutation.mutationId, reason: "proof-capacity" };
  expect(readCredentialMutationResult(refusal, command)).toEqual(refusal);
  expect(() => readCredentialMutationResult({ ...refusal, allocation: result.allocation }, command)).toThrow();
  expect(() => readCredentialMutationResult({ ...refusal, reason: "unknown-operation" }, command)).toThrow();
  expect(() => readCredentialMutationResult({ ...result, allocation: { ...result.allocation, sequence: 1 } }, command)).toThrow();
  const retire = { ...command, kind: "retire-credential-mutation", allocation: result.allocation, documentDigest: digest };
  const acknowledgement = { stage: "retired", mutationId: command.mutation.mutationId };
  expect(readCredentialMutationResult(acknowledgement, retire)).toEqual(acknowledgement);
  expect(() => readCredentialMutationResult(refusal, retire)).toThrow();
  expect(() => readCredentialMutationResult({ ...acknowledgement, stage: "settled" }, retire)).toThrow();
  expect(() => readCredentialMutationResult({ ...acknowledgement, mutationId: randomUUID() }, retire)).toThrow();
});

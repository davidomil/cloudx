import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { readApplicationDependencyCommand } from "./application-dependencies.mjs";

const mutation = (purpose = "delete-owned-unlaunched") => ({ mutationId: randomUUID(), accountId: "codex-owned", storeId: randomUUID(), lifecycleInstanceId: randomUUID(), providerId: "codex", purpose });
const digest = `sha256:${"a".repeat(64)}`;

it.each(["delete-owned-unlaunched", "create-api-key"])("accepts only the closed original %s mutation begin command", purpose => {
  const command = { kind: "begin-credential-mutation", mutation: { ...mutation(purpose), ...(purpose === "create-api-key" ? { providerId: "claude", accountId: "claude-owned" } : {}) }, before: digest };
  expect(readApplicationDependencyCommand(command)).toEqual(command);
  expect(() => readApplicationDependencyCommand({ ...command, approved: true })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...command, kind: "begin-account-deletion" })).toThrow();
});

it("accepts only complete deletion effect and account-document checkpoints", () => {
  const command = { kind: "settle-credential-mutation", mutation: mutation(), before: digest,
    checkpoint: { documentDigest: digest, effectDigest: digest } };
  expect(readApplicationDependencyCommand(command)).toEqual(command);
  expect(() => readApplicationDependencyCommand({ ...command, checkpoint: { documentDigest: digest } })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...command, mutation: { ...command.mutation, storeId: "foreign" } })).toThrow();
});

it("enrolls only fixed Claude inspection steps and references exact completed executions", () => {
  const scope = { mutation: { ...mutation("create-api-key"), providerId: "claude", accountId: "claude-owned" }, before: digest };
  const reserve = { kind: "reserve-credential-execution", ...scope, step: "policy-version" };
  expect(readApplicationDependencyCommand(reserve)).toEqual(reserve);
  expect(() => readApplicationDependencyCommand({ ...reserve, step: "arbitrary-command" })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...reserve, command: "/usr/bin/claude" })).toThrow();
  const complete = { kind: "complete-credential-execution", ...scope, executionId: randomUUID() };
  expect(readApplicationDependencyCommand(complete)).toEqual(complete);
  expect(() => readApplicationDependencyCommand({ ...complete, completed: true })).toThrow();
});

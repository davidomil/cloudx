import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { readApplicationDependencyCommand } from "./application-dependencies.mjs";

const mutation = () => ({ mutationId: randomUUID(), accountId: "codex-owned", storeId: randomUUID(), lifecycleInstanceId: randomUUID() });
const digest = `sha256:${"a".repeat(64)}`;

it("accepts only the closed original owned-account deletion begin command", () => {
  const command = { kind: "begin-account-deletion", mutation: mutation(), before: digest };
  expect(readApplicationDependencyCommand(command)).toEqual(command);
  expect(() => readApplicationDependencyCommand({ ...command, approved: true })).toThrow();
});

it("accepts only complete deletion effect and account-document checkpoints", () => {
  const command = { kind: "settle-account-deletion", mutation: mutation(), before: digest,
    checkpoint: { documentDigest: digest, effectDigest: digest } };
  expect(readApplicationDependencyCommand(command)).toEqual(command);
  expect(() => readApplicationDependencyCommand({ ...command, checkpoint: { documentDigest: digest } })).toThrow();
  expect(() => readApplicationDependencyCommand({ ...command, mutation: { ...command.mutation, storeId: "foreign" } })).toThrow();
});

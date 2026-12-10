import { expect, it, vi } from "vitest";
import { TerminalSupervisor } from "./TerminalSupervisor.js";

vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  readFileSync: vi.fn(() => `1234 (fake-supervisor) ${["S", ...Array(18).fill("0"), "777"].join(" ")}`),
  watch: vi.fn(() => { throw new Error("Owner validation must not watch host files."); }),
}));

const contextOwner = {
  kind: "service" as const,
  serviceId: "voice-context" as const,
  lifecycleInstanceId: "33333333-3333-4333-8333-333333333333",
  lifecycleGeneration: "generation-7",
  taskId: "44444444-4444-4444-8444-444444444444",
  voiceRequestId: "55555555-5555-4555-8555-555555555555",
};
const plannerOwner = {
  ...contextOwner,
  serviceId: "voice-planner" as const,
  attemptId: "66666666-6666-4666-8666-666666666666",
};

function execution(owner: object) {
  return {
    executionId: "11111111-1111-4111-8111-111111111111",
    bootId: "22222222-2222-4222-8222-222222222222",
    pidNamespace: "pid:[1234]",
    directory: "/controlled/supervisor",
    owner,
  };
}

function supervisorFor(owner: object) {
  const process = { pid: 1234, onExit: vi.fn(), kill: vi.fn() };
  const binding = execution(owner) as ConstructorParameters<typeof TerminalSupervisor>[2];
  return new TerminalSupervisor(process, "/controlled/supervisor", binding);
}

function ownsReceipt(owner: object, receivedOwner: unknown = owner): boolean {
  const binding = execution(owner);
  const supervisor = Object.assign(Object.create(TerminalSupervisor.prototype), {
    process: { pid: 1234 },
    execution: binding,
    started: "777",
  }) as { ownsReceipt(receipt: Record<string, unknown>): boolean };
  return supervisor.ownsReceipt({
    pid: 1234,
    executionId: binding.executionId,
    bootId: binding.bootId,
    pidNamespace: binding.pidNamespace,
    started: "777",
    owner: receivedOwner,
  });
}

it("preserves original nonempty Forge owner IDs without requiring UUIDs", () => {
  const owner = { workerId: "worker-one", attemptId: "attempt-one", tabId: "tab-one" };
  expect(() => supervisorFor(owner)).not.toThrow();
  expect(ownsReceipt(owner, { ...owner })).toBe(true);
  expect(ownsReceipt(owner, { ...owner, attemptId: "another-attempt" })).toBe(false);
});

it("preserves the exact historical voice-context owner in admission and receipts", () => {
  expect(() => supervisorFor(contextOwner)).not.toThrow();
  expect(ownsReceipt(contextOwner, { ...contextOwner })).toBe(true);
  const withPlannerAttempt = { ...contextOwner, attemptId: plannerOwner.attemptId };
  expect(() => supervisorFor(withPlannerAttempt)).toThrow("Terminal execution owner is invalid");
  expect(ownsReceipt(contextOwner, withPlannerAttempt)).toBe(false);
});

it("accepts a distinct planner owner with its original attempt before registering fake process exit", () => {
  expect(() => supervisorFor(plannerOwner)).not.toThrow();
});

it("accepts a receipt for the exact planner request, task and attempt", () => {
  expect(ownsReceipt(plannerOwner, { ...plannerOwner })).toBe(true);
});

const invalidPlannerOwners: [string, (owner: Record<string, unknown>) => void][] = [
  ["missing attempt", (owner: Record<string, unknown>) => { delete owner.attemptId; }],
  ["invalid attempt", (owner: Record<string, unknown>) => { owner.attemptId = "not-a-uuid"; }],
  ["missing request", (owner: Record<string, unknown>) => { delete owner.voiceRequestId; }],
  ["invalid request", (owner: Record<string, unknown>) => { owner.voiceRequestId = 7; }],
  ["invalid lifecycle owner", (owner: Record<string, unknown>) => { owner.lifecycleInstanceId = "not-a-uuid"; }],
  ["invalid task", (owner: Record<string, unknown>) => { owner.taskId = "not-a-uuid"; }],
  ["invalid generation", (owner: Record<string, unknown>) => { owner.lifecycleGeneration = "generation with spaces"; }],
  ["unknown service", (owner: Record<string, unknown>) => { owner.serviceId = "other-service"; }],
  ["fake Forge tab", (owner: Record<string, unknown>) => { owner.tabId = "invented-tab"; }],
  ["arbitrary command", (owner: Record<string, unknown>) => { owner.command = "codex"; }],
];

it.each(invalidPlannerOwners)("refuses planner admission and receipts with %s", (_name, change) => {
  const owner: Record<string, unknown> = { ...plannerOwner };
  change(owner);
  expect(() => supervisorFor(owner)).toThrow("Terminal execution owner is invalid");
  expect(ownsReceipt(plannerOwner, owner)).toBe(false);
});

it.each(["lifecycleInstanceId", "lifecycleGeneration", "taskId", "voiceRequestId", "attemptId"])(
  "refuses a valid planner receipt belonging to another %s",
  (field) => {
    const foreign = {
      ...plannerOwner,
      [field]: field === "lifecycleGeneration"
        ? "generation-8"
        : "77777777-7777-4777-8777-777777777777",
    };
    expect(ownsReceipt(plannerOwner, foreign)).toBe(false);
  },
);

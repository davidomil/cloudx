import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createAgentExec } from "./AgentExec.js";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { CodexExecVoicePlanner, runCodexExec } from "../voice/VoicePlanner.js";
import type { PlannerRequest } from "./PlannerExecution.js";

const request = {
  model: "gpt-5",
  selection: {
    plannerAccountId: "codex-a",
    plannerAccountRevision: "a".repeat(64),
  },
  signal: new AbortController().signal,
  execution: {
    executionId: "11111111-1111-1111-1111-111111111111",
    bootId: "22222222-2222-2222-2222-222222222222",
    pidNamespace: "pid:[1234]",
    owner: {
      kind: "service",
      serviceId: "voice-planner",
      lifecycleInstanceId: "33333333-3333-3333-3333-333333333333",
      lifecycleGeneration: "generation-1",
      taskId: "44444444-4444-4444-4444-444444444444",
      voiceRequestId: "55555555-5555-5555-5555-555555555555",
      attemptId: "66666666-6666-6666-6666-666666666666",
    },
  },
} as PlannerRequest;
async function schema() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "planner-exec-"));
  const file = path.join(root, "schema.json");
  await fs.writeFile(file, '{"type":"object"}');
  return file;
}
it("real voice planner refuses a missing allocation before invoking a runner", async () => {
  const exec = vi.fn();
  const planner = new CodexExecVoicePlanner("gpt-5", undefined, {}, exec);
  await expect(
    planner.plan({ transcript: "run", context: {} }),
  ).rejects.toThrow(/original explicitly selected/);
  expect(exec).not.toHaveBeenCalled();
});
it("direct voice native execution refuses an unreserved request before temporary files or process work", async () => {
  const temp = vi.spyOn(fs, "mkdtemp");
  try {
    await expect(
      runCodexExec("gpt-5", "run", { plannerRequest: request }),
    ).rejects.toThrow(/complete service lease/);
    expect(temp).not.toHaveBeenCalled();
  } finally {
    temp.mockRestore();
  }
});
it("the shared runner obtains the ordinary intent before any provider preparation", async () => {
  const schemaPath = await schema();
  const error = new Error("original admission refused");
  const reserve = vi.fn(async () => {
    throw error;
  });
  const codex = vi.fn();
  const exec = createAgentExec(
    { runPlannerExecution: reserve } as unknown as AgentAccountStore,
    codex,
  );
  await expect(
    exec("gpt-5", "prompt", { plannerRequest: request, schemaPath }),
  ).rejects.toBe(error);
  expect(reserve).toHaveBeenCalledWith(
    request,
    expect.objectContaining({
      kind: "voice-plan",
      model: "gpt-5",
      promptDigest: expect.stringMatching(/^sha256:/),
      schemaDigest: expect.stringMatching(/^sha256:/),
    }),
    expect.any(Function),
  );
  expect(codex).not.toHaveBeenCalled();
});
it("the original reserved account environment reaches the Codex runner without ambient replacement", async () => {
  const schemaPath = await schema();
  const prepared = {
    account: { id: "codex-a" },
    environment: { CODEX_HOME: "/owned/a" },
    signal: new AbortController().signal,
  };
  const reserve = vi.fn(async (_request, _operation, run) => run(prepared));
  const codex = vi.fn(async () => "result");
  await expect(
    createAgentExec(
      { runPlannerExecution: reserve } as unknown as AgentAccountStore,
      codex,
    )("gpt-5", "prompt", { plannerRequest: request, schemaPath }),
  ).resolves.toBe("result");
  expect(codex).toHaveBeenCalledWith(
    "gpt-5",
    "prompt",
    expect.objectContaining({
      preparedPlanner: prepared,
      plannerRequest: request,
      signal: prepared.signal,
    }),
  );
});
it("an explicit account view cannot replace missing managed source/policy authority", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "planner-account-"));
  await fs.writeFile(
    path.join(root, "agent-accounts.json"),
    JSON.stringify({
      version: 1,
      accounts: [
        {
          id: "codex-a",
          providerId: "codex",
          label: "A",
          kind: "subscription",
          isDefault: false,
          createdAt: "2026-12-04T00:00:00.000Z",
        },
      ],
      importedProviders: [],
    }),
  );
  const accounts = new AgentAccountStore(root, { HOME: root });
  accounts.bindPlannerRequests({
    assertPlannerRequest: (given) => {
      expect(given).toBe(selected);
    },
  });
  const view = await accounts.configuredPlannerAccounts("gpt-5");
  const selected = {
    ...request,
    selection: {
      plannerAccountId: "codex-a",
      plannerAccountRevision: view.revision,
    },
  };
  const run = vi.fn();
  await expect(
    accounts.runPlannerExecution(
      selected,
      {
        kind: "voice-plan",
        model: "gpt-5",
        promptDigest: `sha256:${"a".repeat(64)}`,
        schemaDigest: `sha256:${"b".repeat(64)}`,
      },
      run,
    ),
  ).rejects.toThrow(/managed credential\/source\/policy/);
  expect(run).not.toHaveBeenCalled();
});

it("direct native/preparation exports reject structural prepared lookalikes before effects", async () => {
  const fake = {
    assertCurrent: vi.fn(),
    dispatch: vi.fn(),
    command: "/foreign",
    environment: {},
  };
  await expect(
    runCodexExec("gpt-5", "prompt", {
      schemaContent: "{}",
      preparedPlanner: fake as never,
    }),
  ).rejects.toThrow(/original reserved planner execution/);
  const { prepareClaudeExecutionLaunch } =
    await import("./claude/ClaudeExecutionLaunch.js");
  await expect(
    prepareClaudeExecutionLaunch({} as never, {
      cwd: "/owned",
      preparedPlanner: fake as never,
      account: undefined as never,
      writer: undefined as never,
    }),
  ).rejects.toThrow(/original reserved planner execution/);
  expect(fake.assertCurrent).not.toHaveBeenCalled();
  expect(fake.dispatch).not.toHaveBeenCalled();
});

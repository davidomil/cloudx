import { expect, it, vi } from "vitest";
import type { VoiceActionPlan } from "@cloudx/shared";
import { VoiceController } from "./VoiceController.js";
import type { PlannerRequest } from "../agents/PlannerExecution.js";
import type { VoicePlannerInput } from "./VoicePlanner.js";
const choice = {
  plannerAccountId: "codex-a",
  plannerAccountRevision: "a".repeat(64),
};
function fixture() {
  let model = "gpt-5";
  let admission = "active";
  let original: VoiceController;
  const identity = {
    instanceId: "11111111-1111-1111-1111-111111111111",
    generation: "generation-1",
    bootId: "22222222-2222-2222-2222-222222222222",
    pidNamespace: "pid:[1234]",
  };
  const accounts = {
    bindPlannerRequests: vi.fn((owner) => {
      original = owner;
    }),
    resolvePlannerSelection: vi.fn(async () => ({})),
  };
  const context = vi.fn(async () => ({}));
  const executeVoiceAction = vi.fn(async () => ({}));
  const plan = vi.fn(
    async (input: VoicePlannerInput): Promise<VoiceActionPlan> => ({
      transcript: input.transcript,
      summary: "",
      actions: [],
    }),
  );
  const voice = new VoiceController(
    {
      createUnhandledVoiceAction: () => undefined,
      executeVoiceAction,
    } as never,
    { plan },
    { context },
    undefined,
    {},
    {
      accounts: accounts as never,
      model: () => model,
      runtime: { identity: () => ({ ...identity, admission }) } as never,
    },
  );
  return {
    voice,
    accounts,
    context,
    plan,
    executeVoiceAction,
    identity,
    setModel: () => {
      model = "claude-sonnet-4";
    },
    closeAdmission: () => {
      admission = "draining";
    },
    owner: () => original,
  };
}
it("refuses absent explicit choice before private context and planner work", async () => {
  const f = fixture();
  await expect(f.voice.handleTranscript("run")).rejects.toThrow(
    /confirm a current planner account/,
  );
  expect(f.context).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
  await f.voice.dispose();
});
it("owns the exact active allocation, keeps private choice separate, and rejects replay after completion", async () => {
  const f = fixture();
  let captured: PlannerRequest | undefined;
  f.plan.mockImplementation(async (input) => {
    const request = input.plannerRequest;
    if (!request) throw new Error("The planner did not receive its original request.");
    captured = request;
    f.owner().assertPlannerRequest(request, request.execution);
    expect(() =>
      f.owner().assertPlannerRequest({ ...request }, request.execution),
    ).toThrow(/exact original/);
    return { transcript: input.transcript, summary: "", actions: [] };
  });
  const requestId = "33333333-3333-3333-3333-333333333333";
  await f.voice.handleTranscript("run", undefined, undefined, {
    ...choice,
    contextAccountId: "private-account",
    voiceRequestId: requestId,
  });
  if (!captured) throw new Error("The planner did not capture its original request.");
  const request = captured;
  expect(request.execution.owner.voiceRequestId).toBe(requestId);
  expect(request.selection).toEqual(choice);
  expect((f.context.mock.calls[0] as unknown[])[2]).toBe("private-account");
  expect(() =>
    f.voice.assertPlannerRequest(request, request.execution),
  ).toThrow(/exact original/);
  await f.voice.dispose();
});
it.each(["model", "lifecycle", "cancel"])(
  "rechecks original %s after private context before planning",
  async (change) => {
    const f = fixture();
    const caller = new AbortController();
    f.context.mockImplementation(async () => {
      if (change === "model") f.setModel();
      if (change === "lifecycle") f.closeAdmission();
      if (change === "cancel") caller.abort(new Error("canceled"));
      return {};
    });
    await expect(
      f.voice.handleTranscript("run", undefined, undefined, {
        ...choice,
        signal: caller.signal,
      }),
    ).rejects.toThrow();
    expect(f.plan).not.toHaveBeenCalled();
    await f.voice.dispose();
  },
);
it("a planner wait cannot execute actions after original lifecycle admission changes", async () => {
  const f = fixture();
  f.plan.mockImplementation(async (input) => {
    f.closeAdmission();
    return {
      transcript: input.transcript,
      summary: "",
      actions: [{ id: "run", action: "run", input: {}, dependsOn: [] }],
    };
  });
  await expect(
    f.voice.handleTranscript("run", undefined, undefined, choice),
  ).rejects.toThrow(/lifecycle admission changed/);
  expect(f.executeVoiceAction).not.toHaveBeenCalled();
  await f.voice.dispose();
});

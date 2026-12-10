import type { HookCallContext } from "@cloudx/plugin-api";
import { describe, expect, it, vi } from "vitest";

import type { VoiceController } from "../voice/VoiceController.js";
import { AudioAiPlugin } from "./AudioAiPlugin.js";

const plannerSelection = { plannerAccountId: "account-a", plannerAccountRevision: "a".repeat(64) };
const hookContext: HookCallContext = { caller: { kind: "plugin", pluginId: "audio-ai" } };

describe("AudioAiPlugin", () => {
  it("rejects submitted transcripts when voice commands are disabled", async () => {
    const voice = { handleTranscript: vi.fn() } as unknown as VoiceController;
    const plugin = new AudioAiPlugin(() => voice, () => false);
    const hook = plugin.hooks.find((candidate) => candidate.id === "audio-ai.submitTranscript");

    await expect(hook!.execute({ transcript: "open terminal" }, hookContext)).rejects.toThrow("Voice commands are disabled in Cloudx settings.");
    expect(voice.handleTranscript).not.toHaveBeenCalled();
  });

  it("submits transcripts to the voice controller when enabled", async () => {
    const result = {
      accepted: true,
      plan: { transcript: "open terminal", summary: "Open terminal", actions: [] },
      results: []
    };
    const voice = { handleTranscript: vi.fn(async () => result) } as unknown as VoiceController;
    const plugin = new AudioAiPlugin(() => voice, () => true);
    const hook = plugin.hooks.find((candidate) => candidate.id === "audio-ai.submitTranscript");
    const controller = new AbortController();

    await expect(hook!.execute({ ...plannerSelection, transcript: " open terminal ", activeTabId: "tab-1", clientContext: { activeWindowId: "window-1" } }, { ...hookContext, signal: controller.signal })).resolves.toEqual(result);
    expect(voice.handleTranscript).toHaveBeenCalledWith("open terminal", "tab-1", { activeWindowId: "window-1" }, { source: "audio-ai-hook", signal: controller.signal, ...plannerSelection, contextAccountId: undefined });
  });

  it("declares explicit ordinary account choice in the actual hook schema", () => {
    const plugin = new AudioAiPlugin(() => ({}) as VoiceController);
    const hook = plugin.hooks[0]!;
    expect(hook.inputSchema.required).toEqual(["transcript", "plannerAccountId", "plannerAccountRevision"]);
    expect(hook.inputSchema.properties).toMatchObject({ plannerAccountId: { type: "string" }, plannerAccountRevision: { type: "string" } });
  });

  it.each([{}, { plannerAccountId: "account-a" }, { ...plannerSelection, plannerAccountRevision: "stale" }])("refuses absent or malformed hook choice before voice work %j", async selection => {
    const handleTranscript = vi.fn();
    const hook = new AudioAiPlugin(() => ({ handleTranscript }) as unknown as VoiceController).hooks[0]!;
    await expect(hook.execute({ transcript: "run", ...selection, clientContext: plannerSelection }, hookContext)).rejects.toThrow("Choose and confirm");
    expect(handleTranscript).not.toHaveBeenCalled();
  });

  it("keeps private context selection independent of the ordinary planner account", async () => {
    const handleTranscript = vi.fn(async () => ({ accepted: true, plan: { transcript: "run", summary: "", actions: [] }, results: [] }));
    const hook = new AudioAiPlugin(() => ({ handleTranscript }) as unknown as VoiceController).hooks[0]!;
    await hook.execute({ transcript: "run", ...plannerSelection, contextAccountId: "context-b" }, hookContext);
    expect(handleTranscript).toHaveBeenCalledWith("run", undefined, undefined, { source: "audio-ai-hook", signal: undefined, ...plannerSelection, contextAccountId: "context-b" });
  });

  it("rejects when caller cancellation aborts plugin-triggered voice work", async () => {
    const voice = {
      handleTranscript: vi.fn((_transcript, _activeTabId, _clientContext, options: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
      }))
    } as unknown as VoiceController;
    const plugin = new AudioAiPlugin(() => voice);
    const hook = plugin.hooks.find((candidate) => candidate.id === "audio-ai.submitTranscript")!;
    const controller = new AbortController();
    const execution = hook.execute({ ...plannerSelection, transcript: "open terminal" }, { ...hookContext, signal: controller.signal });

    controller.abort(new Error("server shutting down"));

    await expect(execution).rejects.toThrow("server shutting down");
  });
});

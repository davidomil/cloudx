import type { CreatePluginSessionInput, HookDefinition, PluginSession, WorkspacePlugin } from "@cloudx/plugin-api";
import { AGENT_ACCOUNT_ID_PATTERN, parsePlannerAccountSelection, type UiContributionDescriptor } from "@cloudx/shared";
import type { VoiceController } from "../voice/VoiceController.js";

export const AUDIO_AI_PLUGIN_ID = "audio-ai";

export class AudioAiPlugin implements WorkspacePlugin {
  readonly id = AUDIO_AI_PLUGIN_ID;
  readonly acronym = "AI";
  readonly displayName = "Audio AI";
  readonly description = "Owns microphone and typed AI control UI for Cloudx.";
  readonly panelKind = "placeholder" as const;
  readonly creatable = false;
  readonly requiresDirectory = false;
  readonly actions = [];
  readonly hooks: HookDefinition[];
  readonly uiContributions: UiContributionDescriptor[] = [
    {
      id: "audio-ai.topbar.voiceControl",
      owner: { kind: "plugin", pluginId: AUDIO_AI_PLUGIN_ID },
      slot: "app.topbar.actions",
      renderer: "audio-ai.voice-control",
      title: "Record voice command",
      order: 300
    },
    {
      id: "audio-ai.footer.voiceConsole",
      owner: { kind: "plugin", pluginId: AUDIO_AI_PLUGIN_ID },
      slot: "app.footer.actions",
      renderer: "audio-ai.voice-console",
      title: "Voice command console",
      order: 0
    }
  ];

  constructor(
    private readonly voiceProvider: () => VoiceController,
    private readonly voiceCommandsEnabled: () => boolean = () => true
  ) {
    this.hooks = [
      {
        id: "audio-ai.submitTranscript",
        owner: { kind: "plugin", pluginId: AUDIO_AI_PLUGIN_ID },
        title: "Submit Voice Transcript",
        description: "Submit a typed or transcribed voice command to the Cloudx voice controller.",
        exposures: ["plugin", "ui", "automation"],
        automationSafety: "external",
        inputSchema: {
          type: "object",
          properties: {
            transcript: { type: "string", description: "Text command to submit to Cloudx AI control." },
            plannerAccountId: { type: "string", description: "Explicit configured account confirmed for this request." },
            plannerAccountRevision: { type: "string", description: "Current planner account-view revision from /api/voice/planner-accounts." },
            contextAccountId: { type: "string", description: "Separate private conversation-context account; ordinary planner choice grants no private access." },
            activeTabId: { type: "string", description: "Tab used as the active AI context.", "x-cloudx-option-source": "workspace.tabs" },
            clientContext: { type: "object", description: "Optional UI context object passed to the voice controller." }
          },
          required: ["transcript", "plannerAccountId", "plannerAccountRevision"],
          additionalProperties: false
        },
        outputSchema: {
          type: "object",
          properties: {
            accepted: { type: "boolean", description: "True when the transcript was accepted by the voice controller." },
            plan: {
              type: "object",
              properties: {
                transcript: { type: "string", description: "Transcript processed by the voice controller." },
                summary: { type: "string", description: "Short summary of the planned voice action." }
              },
              additionalProperties: true
            }
          },
          additionalProperties: true
        },
        execute: async (input, context) => {
          if (!this.voiceCommandsEnabled()) {
            throw new Error("Voice commands are disabled in Cloudx settings.");
          }
          const selection = parsePlannerAccountSelection(input);
          const contextAccountId = optionalString(input.contextAccountId, "contextAccountId");
          if (contextAccountId !== undefined && !AGENT_ACCOUNT_ID_PATTERN.test(contextAccountId))
            throw new Error("Choose an explicit conversation context account.");
          const clientContext = typeof input.clientContext === "object" && input.clientContext !== null && !Array.isArray(input.clientContext) ? (input.clientContext as Record<string, unknown>) : undefined;
          const result = await this.voiceProvider().handleTranscript(requireString(input.transcript, "transcript"), optionalString(input.activeTabId, "activeTabId"), clientContext, {
            source: "audio-ai-hook",
            signal: context.signal,
            ...selection,
            contextAccountId
          });
          return result as unknown as Record<string, unknown>;
        }
      }
    ];
  }

  descriptor() {
    return {
      id: this.id,
      acronym: this.acronym,
      displayName: this.displayName,
      description: this.description,
      panelKind: this.panelKind,
      creatable: this.creatable,
      requiresDirectory: this.requiresDirectory,
      configFields: [],
      hooks: this.hooks.map((hook) => ({
        id: hook.id,
        owner: hook.owner,
        title: hook.title,
        description: hook.description,
        inputSchema: hook.inputSchema,
        outputSchema: hook.outputSchema,
        exposures: hook.exposures,
        defaultForVoice: hook.defaultForVoice,
        handlesUnhandledVoice: hook.handlesUnhandledVoice
      })),
      uiContributions: this.uiContributions,
      actions: this.actions
    };
  }

  createSession(_input: CreatePluginSessionInput): PluginSession {
    throw new Error("Audio AI cannot be opened as a tab.");
  }
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireString(value, name);
}

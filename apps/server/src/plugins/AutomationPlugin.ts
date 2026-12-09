import type { CreatePluginSessionInput, HookDefinition, PluginSession, PluginSessionSnapshot, PluginVoiceContext, WorkspacePlugin } from "@cloudx/plugin-api";
import { isAutomationGraphDocument, type AutomationGroup, type AutomationRunStatus, type AutomationTestCase, type AutomationTestCaseExpected, type WorkspaceTab } from "@cloudx/shared";

import type { AutomationService } from "../automation/AutomationService.js";

export const AUTOMATION_PLUGIN_ID = "automation";
type AutomationGroupInput = Pick<AutomationGroup, "id" | "name" | "enabled" | "graph" | "testCases">;

export class AutomationPlugin implements WorkspacePlugin {
  readonly id = AUTOMATION_PLUGIN_ID;
  readonly acronym = "AUT";
  readonly displayName = "Automation";
  readonly description = "Build and run trigger-based Cloudx workflows.";
  readonly panelKind = "automation" as const;
  readonly creatable = true;
  readonly requiresDirectory = false;
  readonly actions = [];
  readonly hooks: HookDefinition[];

  constructor(private readonly serviceProvider: () => AutomationService) {
    this.hooks = [
      {
        id: "automation.catalog.get",
        owner: { kind: "plugin", pluginId: this.id },
        title: "Get Automation Catalog",
        description: "Return automation trigger, function, primitive, and converter nodes.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => await this.serviceProvider().catalog() as unknown as Record<string, unknown>
      },
      {
        id: "automation.groups.list",
        owner: { kind: "plugin", pluginId: this.id },
        title: "List Automation Groups",
        description: "Return saved automation groups.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => ({ groups: await this.serviceProvider().listGroups() })
      },
      {
        id: "automation.groups.save",
        owner: { kind: "plugin", pluginId: this.id },
        title: "Save Automation Group",
        description: "Create or update an automation group.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: {
          type: "object",
          properties: {
            group: { type: "object" }
          },
          required: ["group"],
          additionalProperties: false
        },
        execute: async (input) => ({ group: await this.serviceProvider().saveGroup(requireGroup(input.group)) })
      },
      {
        id: "automation.groups.setEnabled",
        owner: { kind: "plugin", pluginId: this.id },
        title: "Set Automation Enabled",
        description: "Enable or disable an automation group.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: {
          type: "object",
          properties: {
            groupId: { type: "string" },
            enabled: { type: "boolean" }
          },
          required: ["groupId", "enabled"],
          additionalProperties: false
        },
        execute: async (input) => ({ group: await this.serviceProvider().setEnabled(requireString(input.groupId, "groupId"), requireBoolean(input.enabled, "enabled")) })
      },
      {
        id: "automation.groups.delete",
        owner: { kind: "plugin", pluginId: this.id },
        title: "Delete Automation Group",
        description: "Delete a saved automation group.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: {
          type: "object",
          properties: {
            groupId: { type: "string" }
          },
          required: ["groupId"],
          additionalProperties: false
        },
        execute: async (input) => ({ groups: await this.serviceProvider().deleteGroup(requireString(input.groupId, "groupId")) })
      },
      {
        id: "automation.graph.validate",
        owner: { kind: "plugin", pluginId: this.id },
        title: "Validate Automation Graph",
        description: "Validate graph connectivity, node references, and data-edge types.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: {
          type: "object",
          properties: {
            graph: { type: "object" }
          },
          required: ["graph"],
          additionalProperties: false
        },
        execute: async (input) => await this.serviceProvider().validate(requireGroupGraph(input.graph)) as unknown as Record<string, unknown>
      },
      {
        id: "automation.runs.startTest",
        owner: { kind: "plugin", pluginId: this.id },
        title: "Start Test Run",
        description: "Run an automation group once with synthetic trigger payload.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: {
          type: "object",
          properties: {
            groupId: { type: "string" },
            payload: { type: "object" },
            graph: { type: "object" },
            testCaseId: { type: "string" },
            testCase: { type: "object" }
          },
          required: ["groupId"],
          additionalProperties: false
        },
        execute: async (input) => await this.serviceProvider().startTest(
          requireString(input.groupId, "groupId"),
          recordOrUndefined(input.payload, "payload"),
          graphOrUndefined(input.graph),
          optionalString(input.testCaseId, "testCaseId"),
          testCaseOrUndefined(input.testCase, "testCase")
        ) as unknown as Record<string, unknown>
      },
      {
        id: "automation.runs.cancel",
        owner: { kind: "plugin", pluginId: this.id },
        title: "Cancel Run",
        description: "Cancel a running automation run when cancellation is possible.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: {
          type: "object",
          properties: {
            runId: { type: "string" }
          },
          required: ["runId"],
          additionalProperties: false
        },
        execute: async (input) => await this.serviceProvider().cancelRun(requireString(input.runId, "runId")) as unknown as Record<string, unknown>
      },
      {
        id: "automation.runs.history",
        owner: { kind: "plugin", pluginId: this.id },
        title: "Run History",
        description: "Return recent automation runs and traces.",
        exposures: ["plugin", "ui", "http"],
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => await this.serviceProvider().listRuns() as unknown as Record<string, unknown>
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
      hooks: this.hooks,
      actions: this.actions
    };
  }

  createSession(input: CreatePluginSessionInput): PluginSession {
    return new AutomationSession(input.tab);
  }
}

class AutomationSession implements PluginSession {
  constructor(public readonly tab: WorkspaceTab) {}

  hasExited(): boolean {
    return true;
  }

  snapshot(): PluginSessionSnapshot {
    return {
      tabId: this.tab.id,
      pluginId: this.tab.pluginId,
      title: this.tab.title,
      cwd: this.tab.cwd,
      status: this.tab.status,
      state: {}
    };
  }

  voiceContext(): PluginVoiceContext {
    return {
      kind: "automation",
      cwd: this.tab.cwd,
      status: this.tab.status,
      summary: "Automation editor for trigger-based Cloudx workflows."
    };
  }

  handleAction(): Record<string, unknown> {
    throw new Error("Automation actions are exposed as hooks.");
  }
}

function requireGroup(value: unknown): AutomationGroupInput {
  const group = requireRecord(value, "group");
  return {
    id: requireString(group.id, "group.id"),
    name: requireString(group.name, "group.name"),
    enabled: requireBoolean(group.enabled, "group.enabled"),
    graph: requireGroupGraph(group.graph, "group.graph"),
    testCases: testCasesOrUndefined(group.testCases, "group.testCases")
  };
}

function requireGroupGraph(value: unknown, name = "graph"): AutomationGroup["graph"] {
  if (!isAutomationGraphDocument(value)) {
    throwInputError(`${name} must be an automation graph document.`);
  }
  return value;
}

function recordOrUndefined(value: unknown, name: string): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireRecord(value, name);
}

function graphOrUndefined(value: unknown): AutomationGroup["graph"] | undefined {
  return value === undefined ? undefined : requireGroupGraph(value);
}

function testCasesOrUndefined(value: unknown, name: string): AutomationTestCase[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throwInputError(`${name} must be an array.`);
  }
  return value.map((entry, index) => requireTestCase(entry, `${name}[${index}]`));
}

function testCaseOrUndefined(value: unknown, name: string): AutomationTestCase | undefined {
  return value === undefined ? undefined : requireTestCase(value, name);
}

function requireTestCase(value: unknown, name: string): AutomationTestCase {
  const testCase = requireRecord(value, name);
  return {
    id: requireString(testCase.id, `${name}.id`),
    name: requireString(testCase.name, `${name}.name`),
    payload: requireRecord(testCase.payload, `${name}.payload`),
    expected: expectedOrUndefined(testCase.expected, `${name}.expected`)
  };
}

function expectedOrUndefined(value: unknown, name: string): AutomationTestCaseExpected | undefined {
  if (value === undefined) {
    return undefined;
  }
  const expected = requireRecord(value, name);
  return {
    status: statusOrUndefined(expected.status, `${name}.status`),
    errorIncludes: expected.errorIncludes === undefined ? undefined : requireString(expected.errorIncludes, `${name}.errorIncludes`),
    traceIncludes: traceIncludesOrUndefined(expected.traceIncludes, `${name}.traceIncludes`)
  };
}

function statusOrUndefined(value: unknown, name: string): AutomationRunStatus | undefined {
  if (value === undefined || value === "queued" || value === "running" || value === "succeeded" || value === "failed" || value === "cancelled") {
    return value;
  }
  throwInputError(`${name} must be one of queued, running, succeeded, failed, or cancelled.`);
}

function traceIncludesOrUndefined(value: unknown, name: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throwInputError(`${name} must be an array of strings.`);
  }
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : requireString(value, name);
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throwInputError(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throwInputError(`${name} must be a boolean.`);
  }
  return value;
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throwInputError(`${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function throwInputError(message: string): never {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = 400;
  throw error;
}

import { createServer } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { WorkspaceTab } from "@cloudx/shared";
import type { PluginSession } from "@cloudx/plugin-api";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import { CodexTerminalPlugin } from "../plugins/CodexTerminalPlugin.js";
import { CodexStateSources } from "../plugins/CodexStateSources.js";
import { AgentCooperationContext } from "../cooperationAgent/AgentCooperationContext.js";
import { NativeAgentFeedbackPort } from "../cooperationAgent/NativeAgentFeedbackPort.js";
import { HumanRequestService, nativeHumanRequestCreate } from "./HumanRequestService.js";

const codex = process.env.CLOUDX_NATIVE_CODEX;
it.skipIf(!codex).each(["question", "approval"] as const)("answers a real pinned native worker %s through the authority without starting another turn", async kind => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-human-"));
  const home = path.join(root, "home"); const dataDir = path.join(root, "data");
  const sources = new CodexStateSources(dataDir, { CODEX_HOME: home });
  let sentQuestion = false; let answered: string | undefined; let calls = 0;
  const provider = createServer((request, response) => {
    let body = ""; request.setEncoding("utf8"); request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const input = JSON.parse(body); const title = input.text?.format?.schema?.properties?.title;
      const toolResult = (input.input ?? []).find((item: any) => item.type === "function_call_output" && item.call_id === "call_cutover");
      if (toolResult) answered = toolResult.output;
      const ask = !title && !sentQuestion; if (ask) { sentQuestion = true; calls += 1; }
      const text = title ? '{"title":"Scoped ADR question"}' : "Continued from the scoped answer.";
      const item = ask ? { type: "function_call", id: "fc_cutover", call_id: "call_cutover", namespace: "functions", name: kind === "question" ? "request_user_input" : "exec_command", arguments: JSON.stringify(kind === "approval" ? { cmd: "printf native-scoped-test", sandbox_permissions: "require_escalated", justification: "Approve the exact native test command" } : { questions: [{ id: "cutover", header: "ADR 304", question: "Approve this exact architecture cutover?", options: [{ label: "Approve", description: "Perform only the ADR cutover" }, { label: "Decline", description: "Keep the current architecture" }] }] }) } :
        { type: "message", id: `msg_${title ? "title" : "final"}`, role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [{ type: "response.created", response: { id: "resp_cutover", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        ...(ask ? [] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text }]),
        { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { id: "resp_cutover", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const port = (provider.address() as { port: number }).port;
  let session: PluginSession | undefined; let native: NativeAgentFeedbackPort | undefined; let service: HumanRequestService | undefined;
  try {
    await fs.mkdir(home, { mode: 0o700 });
    await fs.writeFile(path.join(home, "config.toml"), [
      '# CloudX launch preferences: {"yoloMode":false,"defaultSkills":{"imagegen":false}}', 'check_for_update_on_startup = false', 'features.default_mode_request_user_input = true',
      'model = "cloudx-native"', 'model_provider = "cloudx-native"', 'approval_policy = "on-request"', 'sandbox_mode = "workspace-write"',
      '[model_providers.cloudx-native]', 'name = "CloudX native fixture"', `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false',
      `[projects.${JSON.stringify(root)}]`, 'trust_level = "trusted"', ''
    ].join("\n"));
    const tab: WorkspaceTab = { id: "native-question", pluginId: "codex-terminal", ownerPluginId: "forge", title: "ADR request", cwd: root, status: "running", createdAt: "", updatedAt: "", indicator: { color: "green", label: "", updatedAt: "" } };
    let executionId: string | undefined;
    const contexts = new AgentCooperationContext({ dataDir, endpoint: () => "http://127.0.0.1:1/api/cooperation/agent", binding: () => ({ tabId: tab.id, boardId: null, assignmentGeneration: 0, providerId: "codex", executionId }) });
    native = new NativeAgentFeedbackPort({ contexts });
    service = new HumanRequestService({ dataDir, native, resolveOwner: async value => nativeHumanRequestCreate(value, {
      owner: { kind: "forge", id: "worker", label: "Improvements" }, scope: { key: "ADR-304", action: "Approve ADR 304", tabId: tab.id, executionId: value.executionId, attemptId: "attempt", issueNumbers: [303, 304], headSha: "a".repeat(40) }
    }), continueRequest: async () => { throw new Error("The live request must not start a successor turn."); } }); await service.initialize();
    const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, CLOUDX_ASSISTANT_BIN: codex, SHELL: "/bin/sh", TERM: "xterm-256color" };
    const binding = { workerId: "worker", attemptId: "attempt", receiptPath: path.join(root, "turn.json") };
    session = await new CodexTerminalPlugin(new NodePtyTerminalProcessFactory(), undefined, dataDir, sources, env).createSession({ tab, cwd: root, agentTurn: binding,
      runtimeContext: await contexts.augmentRuntimeContext(tab), initialInput: { prompt: "Ask the configured scoped question." },
      controls: { closeTab: () => undefined, setTabIndicator: () => undefined, setRestoreInput: async input => { executionId = input.codexExecutionId as string; await contexts.prepare(tab.id); } }
    });
    const terminal = session; terminal.onData?.(chunk => { if (chunk.includes("\u001b[6n")) terminal.write?.("\u001b[1;1R"); });
    await expect.poll(async () => { await service!.refreshNative(tab.id); return service!.list().length ? "waiting" : terminal.snapshot().recentOutput; }, { timeout: 20000 }).toBe("waiting");
    const waiting = service.list()[0]!;
    expect(waiting).toMatchObject({ status: "waiting", scope: { issueNumbers: [303, 304] }, native: { resolution: "pending" } });
    const before = JSON.parse(await fs.readFile(binding.receiptPath, "utf8")); expect(before.status).toBe("running");
    await service.answer(waiting.id, { revision: waiting.revision, scopeKey: waiting.scope.key, submissionId: "real-native-answer", answers: kind === "question" ? { cutover: "Decline" } : {}, ...(kind === "approval" ? { decision: "request_changes" as const } : {}) });
    await expect.poll(async () => JSON.parse(await fs.readFile(binding.receiptPath, "utf8")).status, { timeout: 10000 }).toBe("completed");
    if (kind === "question") expect(answered).toContain("Decline");
    else expect(answered).toMatch(/reject|denied|declined/i);
    expect(calls).toBe(1);
    const after = JSON.parse(await fs.readFile(binding.receiptPath, "utf8")); expect(after.turnId).toBe(before.turnId);
    expect(service.list()[0]).toMatchObject({ answer: { provenance: "cloudx", ...(kind === "question" ? { answers: { cutover: "Decline" } } : { decision: "request_changes" }) }, delivery: { state: "delivered" } });
    await terminal.handleAction("finish", { threadId: after.threadId, turnId: after.turnId });
  } finally {
    service?.close(); native?.close(); await session?.terminate?.(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve()));
    await sources.dispose(); await fs.rm(root, { recursive: true, force: true });
  }
}, 40000);

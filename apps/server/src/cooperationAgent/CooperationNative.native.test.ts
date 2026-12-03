import { createServer } from "node:http";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { expect, it } from "vitest";
import type { PluginSession } from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";

import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { ClaudeSettingsService } from "../agents/claude/ClaudeSettingsService.js";
import { CodexTerminalPlugin } from "../plugins/CodexTerminalPlugin.js";
import { RulesSkillsCatalogService } from "../rulesSkills/RulesSkillsCatalogService.js";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import { AgentCooperationContext } from "./AgentCooperationContext.js";
import { NativeAgentFeedbackPort } from "./NativeAgentFeedbackPort.js";
import { ClaudeCooperationNativeProbe } from "./ClaudeCooperationNative.fixture.js";
import { COOPERATION_RULES, COOPERATION_SKILLS } from "./cooperationContributions.js";

const claude = process.env.CLOUDX_NATIVE_CLAUDE;
const visible = (value = "") => stripVTControlCharacters(value).replace(/\s+/gu, "");

// Executes the production TUI launcher and normal MCP child against a local
// synthetic provider. No personal credentials or external model service.
it.skipIf(!claude).each(["default", "hold", "refuse"] as const)("native Claude preserves its original session and composer with %s inbound policy", async inbound => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-coop-native-claude-"));
  const dataDir = path.join(root, "data");
  const home = path.join(root, "home");
  const probePaths: { launchDir: string; nativePath?: string } = { launchDir: path.join(dataDir, "claude-launches", "native-claude") };
  const probe = new ClaudeCooperationNativeProbe(probePaths);
  const requests: Array<Record<string, unknown>> = [];
  let imagePath: string | undefined;
  let requestedImage = false;
  let receivedImage = false;
  const draft = "USER_DRAFT_MUST_SURVIVE";
  const activeFeedback = new HeldNativeResponse();
  const queuedDraft = new HeldNativeResponse();
  const providerResponses: Promise<void>[] = [];
  const provider = createServer((request, response) => {
    const handling = (async () => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      response.setHeader("content-type", "application/json");
      if (request.url?.includes("count_tokens")) { response.end('{"input_tokens":10}'); return; }
      if (!request.url?.includes("/messages")) { response.end("{}"); return; }
      const input = JSON.parse(raw);
      requests.push(input);
      const latest = input.messages?.at(-1);
      if (latest?.role === "user" && Array.isArray(latest.content) && latest.content.some((block: { type: string; tool_use_id?: string }) => block.type === "tool_result" && block.tool_use_id === "image-read"))
        receivedImage = JSON.stringify(latest.content).includes('"type":"image"');
      const readImage = Boolean(imagePath && !requestedImage && JSON.stringify(latest).includes("event-image"));
      if (readImage) requestedImage = true;
      const text = JSON.stringify(input.messages).includes("CLOUDX_COOPERATION_EVENTS:") ? "Synthetic board feedback answer" : "Synthetic board initial answer";
      response.setHeader("content-type", "text/event-stream");
      const emit = (type: string, value: unknown) => response.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
      emit("message_start", { type: "message_start", message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: input.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } });
      emit("content_block_start", { type: "content_block_start", index: 0, content_block: readImage ? { type: "tool_use", id: "image-read", name: "Read", input: {} } : { type: "text", text: "" } });
      emit("content_block_delta", { type: "content_block_delta", index: 0, delta: readImage
        ? { type: "input_json_delta", partial_json: JSON.stringify({ file_path: imagePath }) }
        : { type: "text_delta", text } });
      const latestText = JSON.stringify(latest?.content);
      if (latestText?.includes(draft)) await queuedDraft.hold();
      else if (latestText?.includes("CLOUDX_COOPERATION_EVENTS:event-native")) await activeFeedback.hold();
      emit("content_block_stop", { type: "content_block_stop", index: 0 });
      emit("message_delta", { type: "message_delta", delta: { stop_reason: readImage ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
      emit("message_stop", { type: "message_stop" });
      response.end();
    })();
    providerResponses.push(handling);
    void handling.catch(error => response.destroy(error));
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const port = (provider.address() as { port: number }).port;
  let session: PluginSession | undefined;
  let native: NativeAgentFeedbackPort | undefined;
  let primaryFailure = false;
  try {
    await fs.mkdir(home, { recursive: true });
    if (inbound !== "default") {
      await fs.mkdir(path.join(home, ".claude"));
      await fs.writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ crossSessionInbound: inbound }));
    }
    const env = {
      PATH: process.env.PATH, HOME: home, SHELL: "/bin/sh", TERM: "xterm-256color", CLOUDX_CLAUDE_BIN: claude,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1"
    };
    const accounts = new AgentAccountStore(dataDir, env);
    const account = await accounts.create({ providerId: "claude", label: "Local synthetic fixture", kind: "api-key", apiKey: "sk-ant-synthetic-local-only" });
    const settings = new ClaudeSettingsService(dataDir, () => path.join(home, ".claude"), env);
    const catalog = new RulesSkillsCatalogService(dataDir);
    for (const rule of COOPERATION_RULES) await catalog.saveSystemRule(rule);
    for (const skill of COOPERATION_SKILLS) await catalog.saveSystemSkill(skill);
    const tab: WorkspaceTab = { id: "native-claude", pluginId: "codex-terminal", title: "Native cooperation", cwd: root, status: "running", createdAt: "", updatedAt: "", indicator: { color: "green", label: "", updatedAt: "" } };
    let executionId: string | undefined;
    const contexts = new AgentCooperationContext({ dataDir, endpoint: () => "http://127.0.0.1:1/api/cooperation/agent", binding: () => ({ tabId: tab.id, boardId: "board-native", assignmentGeneration: 1, providerId: "claude", executionId }) });
    const runtimeContext = await contexts.augmentRuntimeContext(tab);
    const plugin = new CodexTerminalPlugin(new NodePtyTerminalProcessFactory(), undefined, dataDir, undefined, env, {
      accounts, claudeSettings: { read: async () => ({ ...await settings.read(), permissionMode: "acceptEdits", autoTrustWorkspace: true }) }
    });
    session = await plugin.createSession({
      tab, cwd: root, runtimeContext, initialInput: { agent: { providerId: "claude", accountId: account.id }, model: "claude-sonnet-4-5", prompt: "Begin this synthetic board session." },
      controls: { setTabIndicator: () => undefined, closeTab: () => undefined, setRestoreInput: async input => {
        executionId = input.codexExecutionId as string;
        await contexts.prepare(tab.id);
      } }
    });
    const nativePath = await contexts.nativeReceiptPath(tab.id);
    probePaths.nativePath = nativePath;
    const terminal = session;
    session.onData?.(chunk => { if (chunk.includes("\u001b[6n")) terminal.write?.("\u001b[1;1R"); });
    let acceptedSyntheticKey = false;
    await expect.poll(async () => {
      const output = terminal.snapshot().recentOutput ?? "";
      if (!acceptedSyntheticKey && visible(output).includes("DoyouwanttousethisAPIkey?")) {
        acceptedSyntheticKey = true;
        terminal.write?.("\u001b[A\r");
      }
      return visible(output);
    }, { timeout: 20000 }).toContain("Syntheticboardinitialanswer");
    const identityPath = path.join(dataDir, "claude-launches", tab.id, ".cloudx-conversation.json");
    const originalIdentity = await probe.bindOriginal();
    await probe.waitForStartup();
    terminal.write?.(draft);
    native = new NativeAgentFeedbackPort({ contexts });
    probe.admission = { state: "submitting" };
    const delivery = await native.deliver({ recipientTabId: tab.id, assignmentGeneration: 1, boardId: "board-native", boardRevision: 2, eventIds: ["event-native"], text: "Explain the user's selected note section on the assigned board." });
    probe.expectDelivery(delivery, inbound);
    if (inbound !== "default") {
      expect(requests.some(request => JSON.stringify(request.messages).includes("CLOUDX_COOPERATION_EVENTS:event-native"))).toBe(false);
      expect(JSON.parse(await fs.readFile(identityPath, "utf8")).sessionId).toBe(originalIdentity.sessionId);
      expect(visible(terminal.snapshot().recentOutput)).toContain(draft);
      return;
    }
    await expect.poll(() => activeFeedback.held, { timeout: 10000 }).toBe(true);
    expect(JSON.parse(await fs.readFile(identityPath, "utf8")).sessionId).toBe(originalIdentity.sessionId);
    expect(visible(terminal.snapshot().recentOutput)).toContain(draft);
    const feedbackRequest = requests.find(request => JSON.stringify(request).includes("event-native"));
    expect(feedbackRequest).toBeDefined();
    expect(JSON.stringify(feedbackRequest)).not.toContain(draft);
    const readTranscript = async () => (await fs.readFile(originalIdentity.transcriptPath, "utf8"))
      .split("\n").slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
    const readTurn = async () => JSON.parse(await fs.readFile(path.join(probePaths.launchDir, ".cloudx-turn.json"), "utf8"));
    const activeStopExists = async (promptId: string) => {
      const files = (await fs.readdir(probePaths.launchDir)).filter(name => /^\.cloudx-turn-stop\.[a-f0-9-]+\.json$/u.test(name));
      const stops = await Promise.all(files.map(async name => {
        try { return JSON.parse(await fs.readFile(path.join(probePaths.launchDir, name), "utf8")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
      }));
      return stops.some(stop => stop?.payload?.prompt_id === promptId);
    };
    // Provider admission can precede Claude's asynchronous transcript flush.
    await expect.poll(async () => (await readTranscript()).some(record => record.type === "user" && record.promptId &&
      JSON.stringify(record.message?.content).includes("CLOUDX_COOPERATION_EVENTS:event-native")),
    { timeout: 10000 }).toBe(true);
    const beforeQueue = await readTurn();
    const beforeRecords = await readTranscript();
    const activePrompt = beforeRecords.find(record => record.type === "user" && record.promptId &&
      JSON.stringify(record.message?.content).includes("CLOUDX_COOPERATION_EVENTS:event-native"));
    expect(activePrompt?.promptId).toBeTypeOf("string");
    const summariesBeforeQueue = beforeRecords.filter(record => record.type === "system" && record.subtype === "stop_hook_summary").length;

    // Enter queues the draft while the preceding response cannot reach Stop.
    terminal.write?.("\r");
    await expect.poll(async () => {
      const receipt = await readTurn();
      return { running: receipt.status === "running", precedingNativeId: receipt.turnId === activePrompt.promptId,
        submitted: receipt.promptGeneration !== beforeQueue.promptGeneration };
    }, { timeout: 10000 }).toEqual({ running: true, precedingNativeId: true, submitted: true });
    expect(activeFeedback.held).toBe(true);
    expect(await activeStopExists(activePrompt.promptId)).toBe(false);
    expect((await readTranscript()).filter(record => record.type === "system" && record.subtype === "stop_hook_summary")).toHaveLength(summariesBeforeQueue);

    activeFeedback.release();
    await expect.poll(() => queuedDraft.held, { timeout: 10000 }).toBe(true);
    await expect.poll(async () => {
      const records = await readTranscript();
      return { summaryWritten: records.filter(record => record.type === "system" && record.subtype === "stop_hook_summary").length > summariesBeforeQueue,
        precedingStopCleaned: !await activeStopExists(activePrompt.promptId) };
    }, { timeout: 10000 }).toEqual({ summaryWritten: true, precedingStopCleaned: true });
    const submittedDraft = (await readTranscript()).find(record => record.type === "user" && record.message?.content === draft);
    expect(submittedDraft?.promptId).toBeTypeOf("string");
    expect(submittedDraft.promptId).not.toBe(activePrompt.promptId);
    await expect.poll(async () => {
      const currentTurn = JSON.parse(await fs.readFile(nativePath, "utf8")).currentTurn;
      return { status: currentTurn?.status, exactDraft: currentTurn?.providerTurnId === submittedDraft.promptId };
    }, { timeout: 10000 }).toEqual({ status: "running", exactDraft: true });
    expect(await readTurn()).toMatchObject({ status: "running" });

    queuedDraft.release();
    await expect.poll(async () => {
      const currentTurn = JSON.parse(await fs.readFile(nativePath, "utf8")).currentTurn;
      const receipt = await readTurn();
      return { native: currentTurn?.status, receipt: receipt.status,
        exactDraft: currentTurn?.providerTurnId === submittedDraft.promptId && receipt.turnId === submittedDraft.promptId };
    }, { timeout: 10000 }).toEqual({ native: "completed", receipt: "completed", exactDraft: true });
    const originalImage = await fs.readFile("docs/design/cooperation/examples/assets/reference.png");
    const sourceImagePath = path.join(root, "original-board.png");
    await fs.writeFile(sourceImagePath, originalImage);
    const asset = { id: "asset-native", mime: "image/png" as const, sha256: createHash("sha256").update(originalImage).digest("hex"), byteLength: originalImage.length, width: 1200, height: 800, relativePath: "assets/reference.png" };
    imagePath = (await contexts.materializeAsset(await contexts.prepare(tab.id), { asset, localPath: sourceImagePath })).localPath;
    expect(await fs.readFile(imagePath)).toEqual(originalImage);
    const imageDelivery = await native.deliver({ recipientTabId: tab.id, assignmentGeneration: 1, boardId: "board-native", boardRevision: 3, eventIds: ["event-image"], text: `Open the original board image with Read at ${imagePath}.` });
    expect(["unknown", "nativeAccepted"]).toContain(imageDelivery.state);
    await expect.poll(async () => JSON.parse(await fs.readFile(nativePath, "utf8")).deliveries.find((entry: { eventIds: string[] }) => entry.eventIds.includes("event-image"))?.state,
      { timeout: 10000 }).toBe("nativeAccepted");
    await expect.poll(() => receivedImage, { timeout: 10000 }).toBe(true);
    await expect.poll(async () => {
      const records = (await fs.readFile(originalIdentity.transcriptPath, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
      const imagePrompt = records.find(record => record.type === "user" && record.promptId &&
        JSON.stringify(record.message?.content).includes("CLOUDX_COOPERATION_EVENTS:event-image"));
      const currentTurn = JSON.parse(await fs.readFile(nativePath, "utf8")).currentTurn;
      const receipt = JSON.parse(await fs.readFile(path.join(probePaths.launchDir, ".cloudx-turn.json"), "utf8"));
      return { native: currentTurn?.status, receipt: receipt.status,
        exactPrompt: Boolean(imagePrompt?.promptId && currentTurn?.providerTurnId === imagePrompt.promptId && receipt.turnId === imagePrompt.promptId) };
    }, { timeout: 10000 }).toEqual({ native: "completed", receipt: "completed", exactPrompt: true });
    const transcript = await fs.readFile(originalIdentity.transcriptPath, "utf8");
    expect(transcript).toContain('"operation":"enqueue"');
    expect(transcript).toContain("CLOUDX_COOPERATION_EVENTS:event-native");
  } catch (error) {
    primaryFailure = true;
    await probe.fail(error, {
      directory: process.env.CLOUDX_COOPERATION_NATIVE_DIAGNOSTICS_DIR, inbound,
      terminal: stripVTControlCharacters(session?.snapshot().recentOutput ?? "")
    });
  } finally {
    activeFeedback.release();
    queuedDraft.release();
    const sessionCleanup = await Promise.allSettled([Promise.resolve().then(async () => {
      native?.close();
      await session?.terminate?.();
    })]);
    const closed = new Promise<void>(resolve => provider.close(() => resolve()));
    provider.closeAllConnections();
    const responseCleanup = await Promise.allSettled(providerResponses);
    await closed;
    const directoryCleanup = await Promise.allSettled([fs.rm(root, { recursive: true, force: true })]);
    if (!primaryFailure) {
      const failed = [...sessionCleanup, ...responseCleanup, ...directoryCleanup].find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
  }
}, 45000);

// Hold the provider stream before end_turn, so Claude cannot run its Stop yet.
class HeldNativeResponse {
  held = false;
  private finish!: () => void;
  private readonly released = new Promise<void>(resolve => { this.finish = resolve; });

  async hold() { this.held = true; await this.released; }
  release() { this.held = false; this.finish(); }
}

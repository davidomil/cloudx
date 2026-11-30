import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";

import { isRecord, type WorkspaceTab } from "@cloudx/shared";
import { AppServerClient, StdioAppServerTransport } from "../appServer/AppServerClient.js";
import { CodexConversationRecovery } from "./CodexConversationRecovery.js";
import { CodexStateSources } from "./CodexStateSources.js";
import { CodexTerminalPlugin } from "./CodexTerminalPlugin.js";
import { verifyCodexRuntime } from "./CodexRuntimeVerification.js";
import { completedNativeTurn, completedVerificationTurn, filesystemWorkspaceRoots, readVerificationTranscript } from "./CodexVerificationTranscript.js";
import type { PluginSession, PluginTabControls } from "@cloudx/plugin-api";
import { NodePtyTerminalProcess, NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import { SessionStateStore } from "../workspace/SessionStateStore.js";

const codexBinary = process.env.CLOUDX_NATIVE_CODEX;

// Opt in with CLOUDX_NATIVE_CODEX=/absolute/path/to/codex; no credentials or model service are used.
it.skipIf(!codexBinary)("requires selection after native resume changes conversations before another prompt", async () => {
  expect(path.isAbsolute(codexBinary!)).toBe(true);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-recovery-"));
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  const sources = new CodexStateSources(data, { CODEX_HOME: home });
  let client: AppServerClient | undefined;
  let stopped: Promise<unknown> | undefined;
  try {
    await fs.mkdir(home, { mode: 0o700 });
    await fs.writeFile(path.join(home, "config.toml"), [
      'model = "cloudx-native"',
      'model_provider = "cloudx-native"',
      '[model_providers.cloudx-native]',
      'name = "CloudX native test"',
      'base_url = "http://127.0.0.1:1/v1"',
      'wire_api = "responses"',
      'requires_openai_auth = false',
      ''
    ].join("\n"));
    const tab: WorkspaceTab = {
      id: "native-recovery", pluginId: "codex-terminal", title: "Native recovery", cwd: home,
      status: "failed", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
      indicator: { color: "red", label: "Exited", updatedAt: new Date(0).toISOString() }
    };
    await sources.bind(tab.id, await sources.resolve());
    const recovery = new CodexConversationRecovery(sources.viewPath(tab.id));
    const native = spawn(codexBinary!, [...recovery.launchArgs(), "app-server", "--listen", "stdio://"], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home },
      stdio: ["pipe", "pipe", "ignore"]
    });
    stopped = new Promise(resolve => native.once("close", resolve));
    const transport = new StdioAppServerTransport({ process: native, stop: () => { native.kill("SIGKILL"); } });
    client = new AppServerClient(transport);
    await client.request("initialize", {
      clientInfo: { name: "cloudx_native_recovery", version: "1" },
      capabilities: { experimentalApi: true }
    });
    transport.send({ method: "initialized", params: {} });

    const original = await client.request("thread/start", { cwd: home, model: "cloudx-native", modelProvider: "cloudx-native" }) as { thread: { id: string } };
    const prompt = await client.request("turn/start", {
      threadId: original.thread.id,
      input: [{ type: "text", text: "Observe the original conversation.", text_elements: [] }]
    }) as { turn: { id: string } };
    await expect.poll(() => recovery.read()?.sessionId, { timeout: 5_000 }).toBe(original.thread.id);
    await client.request("turn/interrupt", { threadId: original.thread.id, turnId: prompt.turn.id });

    const selected = await client.request("thread/start", { cwd: home, model: "cloudx-native", modelProvider: "cloudx-native" }) as { thread: { id: string } };
    await client.request("thread/inject_items", {
      threadId: selected.thread.id,
      items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "A different saved conversation." }] }]
    });
    await client.request("thread/unsubscribe", { threadId: selected.thread.id });
    const resumed = await client.request("thread/resume", { threadId: selected.thread.id, excludeTurns: false }) as { thread: { id: string } };
    expect(resumed.thread.id).toBe(selected.thread.id);
    expect(selected.thread.id).not.toBe(original.thread.id);
    await recovery.requireTranscript(selected.thread.id, home);
    await recovery.requireTranscript(original.thread.id, home);

    // Kill after native resume, without submitting another turn that could refresh the hook receipt.
    const killed = once(native, "close", { signal: AbortSignal.timeout(5_000) });
    client.close();
    await killed;
    expect(recovery.read()?.sessionId).toBe(original.thread.id);

    const plugin = new CodexTerminalPlugin({ spawn: async () => { throw new Error("Recovery description must not launch a process."); } }, undefined, data, sources);
    const description = await plugin.describeRecovery({
      tab, cwd: home, initialInput: { resume: { mode: "session", sessionId: original.thread.id } },
      controls: { closeTab: () => undefined, setTabIndicator: () => undefined }
    });
    expect(description.canResume).toBe(false);
    expect(description).not.toHaveProperty("conversationId");
    expect(description.message).toMatch(/select a saved session/i);
  } finally {
    client?.close();
    await stopped;
    await sources.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);

it.skipIf(!codexBinary).each([
  { name: "preserves launch permissions and native conversation evidence through new, idle resume, process loss and migration", transition: "new" },
  { name: "preserves native permission changes through first-prompt editing and process loss", transition: "edit" },
  { name: "preserves native permission changes through new and process loss", transition: "restricted-new" },
  { name: "preserves configured permissions and roots through native new and process loss", transition: "configured" }
].map(({ name, transition }) => [name, transition]))("%s", async (_name, transition) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-selection-"));
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  const skills = path.join(data, "rules-skills");
  const configuredRoot = path.join(root, "configured-workspace");
  const sources = new CodexStateSources(data, { CODEX_HOME: home });
  const tab: WorkspaceTab = {
    id: "native-selection", pluginId: "codex-terminal", title: "Native selection", cwd: root,
    status: "failed", createdAt: "", updatedAt: "",
    indicator: { color: "red", label: "Exited", updatedAt: "" }
  };
  const requests: string[] = [];
  const provider = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const input = JSON.parse(body);
      const purpose = input.text?.format?.schema?.properties?.title ? "title" : "conversation";
      requests.push(purpose);
      const text = purpose === "title" ? '{"title":"Native selection recovery"}' : "The conversation is saved.";
      const item = { type: "message", id: `msg_${purpose}`, role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id: `resp_${purpose}`, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: `resp_${purpose}`, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const port = (provider.address() as { port: number }).port;
  let terminal: PluginSession | undefined;
  let stopObserving: (() => void) | undefined;
  let output = "";
  let executionId: string;
  let restartedExecutionId: string;
  const recovery = new CodexConversationRecovery(sources.viewPath(tab.id));
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, CLOUDX_ASSISTANT_BIN: codexBinary, SHELL: "/bin/sh", TERM: "xterm-256color" };
  const production = new CodexTerminalPlugin(new NodePtyTerminalProcessFactory(), undefined, data, sources, env);
  const launch = async (sessionId?: string) => {
    output = "";
    terminal = await production.createSession({
      tab, cwd: root,
      initialInput: sessionId ? { resume: { mode: "session", sessionId } } : undefined,
      controls: { closeTab: () => undefined, setTabIndicator: () => undefined }
    });
    terminal.onData!(data => {
      output = (output + data).slice(-32_768);
      if (data.includes("\u001b[6n")) terminal!.write!("\u001b[1;1R");
    });
    return terminal.restoreInput!()!.codexExecutionId as string;
  };
  const visibleOutput = () => stripVTControlCharacters(output).replace(/\s+/gu, "");
  const submit = (text: string) => terminal!.write!(`\u001b[200~${text}\u001b[201~\r`);
  const readTranscript = async () => {
    const file = recovery.read()?.transcriptPath;
    if (!file) return [];
    try { return (await fs.readFile(file, "utf8")).split("\n").slice(0, -1).map(line => JSON.parse(line)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  };
  const completeTurn = async (text: string) => {
    await terminal!.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    const firstNewEvent = (await readTranscript()).length;
    const threadId = recovery.read()!.sessionId;
    await terminal!.handleAction("enter_text", { text, submit: true });
    let completed: ReturnType<typeof completedVerificationTurn>;
    await expect.poll(async () => {
      completed = completedVerificationTurn(await readTranscript(), firstNewEvent, threadId, "The conversation is saved.");
      return completed;
    }, { timeout: 10_000 }).toMatchObject({ threadId, turnId: expect.any(String) });
    await terminal!.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    return completed!;
  };
  try {
    await fs.mkdir(home, { mode: 0o700 });
    await fs.mkdir(configuredRoot);
    await fs.writeFile(path.join(home, "config.toml"), [
      `# CloudX launch preferences: ${JSON.stringify({ yoloMode: transition !== "configured", defaultSkills: { imagegen: false } })}`,
      'model = "cloudx-native"', 'model_provider = "cloudx-native"',
      'check_for_update_on_startup = false',
      'approval_policy = "on-request"', 'sandbox_mode = "read-only"',
      '[sandbox_workspace_write]', `writable_roots = [${JSON.stringify(configuredRoot)}]`,
      '[model_providers.cloudx-native]', 'name = "CloudX native test"',
      `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false',
      `[projects.${JSON.stringify(root)}]`, 'trust_level = "trusted"', ''
    ].join("\n"));
    executionId = await launch();
    await expect.poll(() => recovery.read()?.sessionId ?? output, { timeout: 15_000 }).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
    const original = recovery.read()!.sessionId;
    expect(requests).toEqual([]);
    const input = { tab, cwd: root, initialInput: { codexExecutionId: executionId }, controls: { closeTab: () => undefined, setTabIndicator: () => undefined } };
    const plugin = new CodexTerminalPlugin({ spawn: async () => { throw new Error("Description cannot launch a process."); } }, undefined, data, sources);
    expect(await plugin.describeRecovery(input)).toMatchObject({ canResume: false, message: expect.stringMatching(/transcript.*unavailable/i) });

    // Reopening the observer models a web-server reconnect while the bridge remains alive.
    let observed: string | undefined;
    stopObserving = new CodexConversationRecovery(sources.viewPath(tab.id)).observe(identity => { observed = identity.sessionId; }, error => { throw error; });
    expect(observed).toBe(original);
    stopObserving();
    const initialTurn = await completeTurn("Save this native test conversation.");
    await expect.poll(() => requests.includes("title"), { timeout: 5_000 }).toBe(true);
    await expect.poll(() => plugin.describeRecovery(input)).toMatchObject({ canResume: true, conversationId: original });
    expect(initialTurn.context).toMatchObject({
      approval_policy: transition === "configured" ? "on-request" : "never",
      sandbox_policy: { type: transition === "configured" ? "read-only" : "danger-full-access" }
    });
    expect(initialTurn.workspaceRoots).toEqual(expect.arrayContaining([root, configuredRoot, skills]));

    let selected = original;
    if (transition !== "new") {
      submit("/permissions");
      await expect.poll(visibleOutput).toContain("1.Askforapproval");
      output = "";
      terminal!.write!("1");
      await expect.poll(visibleOutput).toContain("Permissionselectionrequested:Askforapproval");
      if (transition === "edit") {
        terminal!.write!("\u001b");
        await new Promise(resolve => setTimeout(resolve, 150));
        terminal!.write!("\u001b");
        await new Promise(resolve => setTimeout(resolve, 150));
        terminal!.write!("\r");
      } else submit("/new");
      if (transition === "edit") {
        await expect.poll(visibleOutput, { timeout: 5_000 }).toContain("Conversationrevertedtothispoint.");
        expect(recovery.read()?.sessionId).toBe(original);
      } else await expect.poll(() => recovery.read()?.sessionId, { timeout: 5_000 }).not.toBe(original);
      selected = recovery.read()!.sessionId;
      expect(selected).toBeTruthy();
      output = "";
      const restrictedTurn = await completeTurn(transition === "edit" ? "" : "Save the selected restricted conversation.");
      expect(restrictedTurn.context).toMatchObject({
        approval_policy: "on-request", sandbox_policy: { type: "workspace-write", writable_roots: expect.arrayContaining([skills]) }
      });
      expect(restrictedTurn.workspaceRoots).toEqual(expect.arrayContaining([root, configuredRoot, skills]));
    } else {
      submit("/new");
      await expect.poll(() => recovery.read()?.sessionId, { timeout: 5_000 }).not.toBe(original);
      expect(recovery.read()!.sessionId).toBeTruthy();
      expect(requests.filter(value => value === "conversation")).toHaveLength(1);
      output = "";
      const newTurn = await completeTurn("Save the new unrestricted conversation.");
      expect(newTurn.context).toMatchObject({
        approval_policy: "never", sandbox_policy: { type: "danger-full-access" }
      });
      expect(newTurn.workspaceRoots).toEqual(expect.arrayContaining([root, configuredRoot, skills]));
      submit(`/resume ${original}`);
      await expect.poll(() => recovery.read()?.sessionId === original ? original : output, { timeout: 5_000 }).toBe(original);
    }
    const conversationCount = 2;
    expect(requests.filter(value => value === "conversation")).toHaveLength(conversationCount);

    // The terminal supervisor stops both the visible TUI and backend. No prompt is replayed.
    await expect.poll(() => terminal!.restoreInput!()).toMatchObject({ codexExecutionId: executionId, resume: { mode: "session", sessionId: selected } });
    const savedInput = terminal!.restoreInput!()!;
    await terminal!.terminate!();
    terminal = undefined;
    const persisted = new CodexConversationRecovery(sources.viewPath(tab.id)).read();
    expect(persisted).toMatchObject({ sessionId: selected, selection: { tabId: tab.id, executionId } });
    expect(await plugin.describeRecovery(input)).toMatchObject({ canResume: true, conversationId: selected });
    if (transition === "new") await expectMigrationSnapshotPreservesNativeConversation({ data, home, sources, tab, initialInput: savedInput });
    const replacementRoot = path.join(root, "configured-after-restart");
    await fs.mkdir(replacementRoot);
    const configPath = path.join(home, "config.toml");
    await fs.writeFile(configPath, (await fs.readFile(configPath, "utf8")).replace(JSON.stringify(configuredRoot), JSON.stringify(replacementRoot)));
    restartedExecutionId = await launch(selected);
    await expect.poll(() => {
      const identity = new CodexConversationRecovery(sources.viewPath(tab.id)).read();
      return identity?.selection?.executionId === restartedExecutionId ? identity : output;
    }, { timeout: 10_000 }).toMatchObject({ sessionId: selected, selection: { executionId: restartedExecutionId } });
    expect(requests.filter(value => value === "conversation")).toHaveLength(conversationCount);
    output = "";
    const restoredTurn = await completeTurn("Verify the restored conversation permissions and saved roots.");
    expect(restoredTurn.context).toMatchObject({
      approval_policy: transition === "new" ? "never" : "on-request",
      sandbox_policy: { type: transition === "new" ? "danger-full-access" : "workspace-write" }
    });
    expect(restoredTurn.workspaceRoots).toEqual(expect.arrayContaining([root, configuredRoot, skills]));
    expect(restoredTurn.workspaceRoots).not.toContain(replacementRoot);
    expect(recovery.read()!.sessionId).toBe(selected);
  } finally {
    stopObserving?.();
    await terminal?.terminate?.();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await sources.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 45_000);

async function expectMigrationSnapshotPreservesNativeConversation({ data, home, sources, tab, initialInput }: {
  data: string; home: string; sources: CodexStateSources; tab: WorkspaceTab; initialInput: Record<string, unknown>;
}) {
  const view = sources.viewPath(tab.id);
  const receipt = JSON.parse(await fs.readFile(path.join(view, ".cloudx-conversation.json"), "utf8"));
  expect(receipt).toMatchObject({ version: 2, authority: "selected", tabId: tab.id, executionId: initialInput.codexExecutionId });
  expect(receipt.transcriptPath.startsWith(`${path.join(view, "sessions")}${path.sep}`)).toBe(true);
  expect(await fs.realpath(path.join(view, "sessions"))).toBe(path.join(home, "sessions"));
  expect(await sources.readBinding(tab.id)).toMatchObject({ sourceId: "shared", home });
  const transcriptPath = await fs.realpath(receipt.transcriptPath);
  expect(transcriptPath).not.toBe(receipt.transcriptPath);

  await new SessionStateStore(data).save({ version: 1, activeTabId: tab.id, sessions: [{ tab, initialInput }] });
  await fs.writeFile(path.join(data, "workspace.json"), JSON.stringify({ windows: [{
    id: "native-window", name: "Native recovery", defaultCwd: tab.cwd, createdAt: tab.createdAt, updatedAt: tab.updatedAt,
    layout: { activePaneId: "native-pane", root: { type: "pane", pane: { id: "native-pane", tabIds: [tab.id] } } }
  }] }));
  const originals = new Map(await Promise.all([
    "sessions.json", "workspace.json", `codex-launches/${tab.id}/.cloudx-source.json`, `codex-launches/${tab.id}/.cloudx-conversation.json`
  ].map(async relative => [relative, await fs.readFile(path.join(data, relative))] as const)));
  const transcript = await fs.readFile(receipt.transcriptPath);
  const { snapshotTerminalRecovery } = await import(new URL("../../../../scripts/terminal-upgrade-recovery.mjs", import.meta.url).href);
  const backup = snapshotTerminalRecovery({ dataDir: data, log: () => undefined });
  expect(backup).toBeTypeOf("string");
  for (const [relative, original] of originals) {
    expect(await fs.readFile(path.join(data, relative))).toEqual(original);
    expect(await fs.readFile(path.join(backup, relative))).toEqual(original);
  }
  expect(await fs.readFile(receipt.transcriptPath)).toEqual(transcript);
  expect(await fs.readFile(path.join(backup, "transcripts", `${tab.id}.jsonl`))).toEqual(transcript);
  expect(JSON.parse(await fs.readFile(path.join(backup, "manifest.json"), "utf8")).conversations).toEqual([{
    tabId: tab.id, lastObservedSessionId: receipt.sessionId, transcriptPath, snapshot: `transcripts/${tab.id}.jsonl`
  }]);
}

it.skipIf(!codexBinary).each([false, true])("verifies the updater's production tab launch with coalesced input: %s", async coalesceInput => {
  const evidence: string[] = [];
  const write = NodePtyTerminalProcess.prototype.write;
  let bufferedInput = "";
  // A busy native reader can consume prompt text and Enter together, regardless of write timing.
  const writeSpy = coalesceInput ? vi.spyOn(NodePtyTerminalProcess.prototype, "write").mockImplementation(function (this: NodePtyTerminalProcess, data) {
    if (data === "\u001b[1;1R") return write.call(this, data);
    bufferedInput += data;
    if (bufferedInput.endsWith("\r")) {
      write.call(this, bufferedInput);
      bufferedInput = "";
    }
  }) : undefined;
  try {
    await verifyCodexRuntime({ assistantBin: codexBinary!, onOutput: text => evidence.push(text) });
    expect(evidence).toEqual([
      "Selected conversation saved before any model prompt.\n",
      "Synthetic local-provider turn preserved selection, launch permissions and workspace/skills roots.\n",
      "Resumed Forge turn matched the selected thread, native completion and final shutdown.\n"
    ]);
  } finally {
    writeSpy?.mockRestore();
  }
}, 35_000);

it.skipIf(!codexBinary).each([
  { action: "resume", scope: "all", pending: undefined },
  { action: "fork", scope: "all", pending: undefined },
  { action: "new", scope: "all", pending: undefined },
  { action: "cancel", scope: "all", pending: undefined },
  { action: "resume", scope: "workspace", pending: "reconciliation" },
  { action: "new", scope: "workspace", pending: "reconciliation" },
  { action: "cancel", scope: "workspace", pending: "reconciliation" },
  { action: "resume", scope: "all", pending: "preview" },
  { action: "cancel", scope: "all", pending: "preview" },
  { action: "resume", scope: "session", pending: undefined }
])("hands native startup $action ($scope, pending $pending) to one selected conversation before a prompt", async ({ action, scope, pending }) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-picker-"));
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  const trace = path.join(root, "processes.jsonl");
  const pendingPath = path.join(root, "pending.json");
  const forwardedPath = path.join(root, "forwarded");
  const delayPath = path.join(root, "delay");
  const wrapper = path.join(root, "codex");
  const sources = new CodexStateSources(data, { CODEX_HOME: home });
  const tab: WorkspaceTab = { id: "picker", pluginId: "codex-terminal", title: "Picker", cwd: root, status: "failed", createdAt: "", updatedAt: "", indicator: { color: "red", label: "Exited", updatedAt: "" } };
  const recovery = new CodexConversationRecovery(sources.viewPath(tab.id));
  let requests = 0;
  const provider = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests++;
      const item = { type: "message", id: "msg_saved", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "Saved picker conversation.", annotations: [] }] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id: "resp_saved", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Saved picker conversation." },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "resp_saved", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  let terminal: PluginSession | undefined;
  let output = "";
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, CLOUDX_ASSISTANT_BIN: wrapper, SHELL: "/bin/sh", TERM: "xterm-256color" };
  const production = new CodexTerminalPlugin(new NodePtyTerminalProcessFactory(), undefined, data, sources, env);
  const controls = { closeTab: () => undefined, setTabIndicator: () => undefined };
  const launch = async (resume?: Record<string, unknown>) => {
    output = "";
    terminal = await production[resume ? "recoverSession" : "createSession"]({ tab, cwd: root, workspaceId: "native-picker-workspace",
      initialInput: resume ? { resume } : undefined, controls });
    terminal.onData!(chunk => {
      output = (output + chunk).slice(-65_536);
      if (chunk.includes("\u001b[6n")) terminal!.write!("\u001b[1;1R");
    });
    return terminal.restoreInput!()!.codexExecutionId;
  };
  const pids = async () => (await fs.readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { pid: number; backend: boolean; proxyPid?: number });
  const visible = () => stripVTControlCharacters(output).replace(/\s+/gu, "");
  try {
    await fs.mkdir(home, { mode: 0o700 });
    // Only the stdin proxy delays a real native request. Selection, provenance,
    // process ownership and the provider stay on the production launch path.
    await fs.writeFile(wrapper, `#!/usr/bin/env python3
import os,sys,json,signal,subprocess,threading
a=sys.argv[1:]
backend='app-server' in a
if ${action === "fork" ? "True" : "False"} and 'resume' in a: a[a.index('resume')]='fork'
delay=open(${JSON.stringify(delayPath)}).read() if backend and os.path.exists(${JSON.stringify(delayPath)}) else ''
if not delay:
    with open(${JSON.stringify(trace)}, 'a') as f: f.write(json.dumps({'pid':os.getpid(),'backend':backend})+'\\n')
    os.execv(${JSON.stringify(codexBinary)}, [${JSON.stringify(codexBinary)}]+a)
native=subprocess.Popen([${JSON.stringify(codexBinary)}]+a,stdin=subprocess.PIPE)
with open(${JSON.stringify(trace)}, 'a') as f: f.write(json.dumps({'pid':native.pid,'backend':True,'proxyPid':os.getpid()})+'\\n')
write_lock=threading.Lock()
delayed=None
def forward(line):
    with write_lock:
        native.stdin.write(line.encode())
        native.stdin.flush()
def release(line,request_id):
    with open(${JSON.stringify(forwardedPath)},'w') as f: f.write(str(request_id))
    forward(line)
def stop(sig,frame):
    native.send_signal(sig)
    raise SystemExit(128+sig)
signal.signal(signal.SIGTERM,stop)
signal.signal(signal.SIGINT,stop)
try:
    for line in sys.stdin:
        message=json.loads(line)
        hold=(delay=='reconciliation' and message.get('method')=='thread/list' and message.get('params',{}).get('useStateDbOnly') is False) or (delay=='preview' and message.get('method')=='thread/read')
        if hold and not os.path.exists(${JSON.stringify(pendingPath)}):
            with open(${JSON.stringify(`${pendingPath}.tmp`)},'x') as f: f.write(json.dumps(message))
            os.rename(${JSON.stringify(`${pendingPath}.tmp`)},${JSON.stringify(pendingPath)})
            delayed=threading.Timer(5,release,args=(line,message['id']))
            delayed.daemon=True
            delayed.start()
        else: forward(line)
finally:
    if delayed:
        delayed.cancel()
        delayed.join()
    native.stdin.close()
    try: native.wait(timeout=2)
    except subprocess.TimeoutExpired:
        native.kill()
        native.wait()
`, { mode: 0o755 });
    await fs.writeFile(path.join(home, "config.toml"), [
      `# CloudX launch preferences: ${JSON.stringify({ yoloMode: true, defaultSkills: { imagegen: false } })}`,
      'model = "cloudx-native"', 'model_provider = "cloudx-native"', 'check_for_update_on_startup = false',
      '[features]', 'thread_title = false',
      '[model_providers.cloudx-native]', 'name = "CloudX native picker test"',
      `base_url = "http://127.0.0.1:${(provider.address() as { port: number }).port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false',
      `[projects.${JSON.stringify(root)}]`, 'trust_level = "trusted"', ''
    ].join("\n"));
    await launch();
    await expect.poll(() => recovery.read()?.sessionId ?? output, { timeout: 15_000 }).toMatch(/^[a-f0-9-]{36}$/u);
    const savedId = recovery.read()!.sessionId;
    await terminal!.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    await terminal!.handleAction("enter_text", { text: "Save the picker recovery conversation.", submit: true });
    await expect.poll(visible, { timeout: 10_000 }).toContain("Savedpickerconversation.");
    await terminal!.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    await terminal!.terminate!();
    terminal = undefined;
    await recovery.requireTranscript(savedId, home);
    expect(JSON.parse(await fs.readFile(path.join(data, "codex-workspaces", `${savedId}.json`), "utf8")))
      .toMatchObject({ sessionId: savedId, workspaceId: "native-picker-workspace", cwd: root, owned: false });
    const beforePicker = (await pids()).length;
    const beforeRequests = requests;
    if (pending) await fs.writeFile(delayPath, pending);
    const executionId = await launch(scope === "session" ? { mode: "session", sessionId: savedId } : { mode: "picker", all: scope === "all" });
    let pickerBackend: Awaited<ReturnType<typeof pids>>[number] | undefined;
    if (scope !== "session") {
      await expect.poll(visible, { timeout: 10_000 }).toContain(action === "fork" ? "Forkaprevioussession" : "Resumeaprevioussession");
      await expect.poll(visible, { timeout: 10_000 }).toContain("Savethepickerrecoveryconversation.");
      expect(recovery.read()).toBeUndefined();
      pickerBackend = (await pids()).slice(beforePicker).find(process => process.backend)!;
      if (pending === "preview") terminal!.write!("\u0005");
      if (pending) {
        await expect.poll(async () => {
          try { return JSON.parse(await fs.readFile(pendingPath, "utf8")); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
        }, { timeout: 10_000 }).toMatchObject(pending === "reconciliation"
          ? { method: "thread/list", params: { cwd: root, useStateDbOnly: false } }
          : { method: "thread/read", params: { threadId: savedId } });
        await expect(fs.access(forwardedPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
      terminal!.write!(action === "cancel" ? "\u0003" : action === "new" ? "\u001b" : "\r");
    }
    if (action === "cancel") {
      await expect.poll(() => terminal!.hasExited!(), { timeout: 10_000 }).toBe(true);
      expect(recovery.read()).toBeUndefined();
    } else {
      await expect.poll(() => recovery.read()?.selection?.executionId === executionId ? recovery.read() : output, { timeout: 10_000 }).toMatchObject({ selection: { tabId: tab.id, executionId } });
      if (pending) await expect(fs.access(forwardedPath)).rejects.toMatchObject({ code: "ENOENT" });
      const selected = recovery.read()!.sessionId;
      expect(selected === savedId).toBe(action === "resume");
      expect(terminal!.hasExited!()).toBe(false);
      await expect.poll(() => terminal!.restoreInput!()).toMatchObject({ resume: { mode: "session", sessionId: selected } });
      if (pickerBackend) {
        await expect(fs.access(`/proc/${pickerBackend.pid}`)).rejects.toMatchObject({ code: "ENOENT" });
        if (pickerBackend.proxyPid) await expect(fs.access(`/proc/${pickerBackend.proxyPid}`)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect((await pids()).slice(beforePicker).filter(process => process.backend)).toHaveLength(scope === "session" ? 1 : 2);
      const freshReader = new CodexConversationRecovery(sources.viewPath(tab.id));
      expect(freshReader.readForExecution(tab.id, executionId)).toMatchObject({ sessionId: selected });
      await terminal!.handleAction("wait_until_ready", { timeoutMs: 10_000 });
      await terminal!.handleAction("enter_text", { text: "/status", submit: true });
      await expect.poll(visible).toContain(selected);
    }
    expect(requests).toBe(beforeRequests);
    expect(output).not.toMatch(/401 Unauthorized|CloudX native worker bridge:/u);
    await terminal!.terminate!();
    terminal = undefined;
    for (const { pid, proxyPid } of await pids()) {
      await expect(fs.access(`/proc/${pid}`)).rejects.toMatchObject({ code: "ENOENT" });
      if (proxyPid) await expect(fs.access(`/proc/${proxyPid}`)).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    await terminal?.terminate?.();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await sources.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 45_000);

it.skipIf(!codexBinary)("requires explicit recovery after cached child-to-Main navigation", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-foreground-"));
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  const requests: { input?: { type: string; call_id?: string; output?: string }[] }[] = [];
  const provider = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const input = JSON.parse(body);
      requests.push(input);
      const text = input.text?.format?.schema?.properties?.title ? '{"title":"Native foreground recovery"}' : "The synthetic agent finished.";
      const spawning = requests.length === 1;
      const item = spawning ? {
        type: "function_call", id: "fc_spawn", call_id: "call_spawn", namespace: "multi_agent_v1", name: "spawn_agent",
        arguments: JSON.stringify({ message: "Return the synthetic child response.", fork_context: false })
      } : {
        type: "message", id: "msg_foreground", role: "assistant", phase: "final_answer", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }]
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id: "resp_foreground", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        ...(spawning ? [] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text }]),
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "resp_foreground", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const sources = new CodexStateSources(data, { CODEX_HOME: home });
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, CLOUDX_ASSISTANT_BIN: codexBinary, SHELL: "/bin/sh", TERM: "xterm-256color" };
  const production = new CodexTerminalPlugin(new NodePtyTerminalProcessFactory(), undefined, data, sources, env);
  const tab: WorkspaceTab = {
    id: "native-foreground", pluginId: "codex-terminal", title: "Native foreground", cwd: root, status: "running", createdAt: "", updatedAt: "",
    indicator: { color: "green", label: "Running", updatedAt: "" }
  };
  const controls = { closeTab: () => undefined, setTabIndicator: () => undefined, setRestoreInput: vi.fn() };
  const recovery = new CodexConversationRecovery(sources.viewPath(tab.id));
  let terminal: PluginSession | undefined;
  let output = "";
  const visible = () => stripVTControlCharacters(output).replace(/\s+/gu, "");
  const selectAgent = async (position: string, sessionId: string) => {
    await terminal!.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    output = "";
    await terminal!.handleAction("enter_text", { text: "/subagents", submit: true });
    await expect.poll(visible, { timeout: 10_000 }).toContain("Subagents");
    output = "";
    terminal!.write!(position);
    await terminal!.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    await terminal!.handleAction("enter_text", { text: "/status", submit: true });
    await expect.poll(visible, { timeout: 10_000 }).toContain(sessionId);
  };
  try {
    await fs.mkdir(home, { mode: 0o700 });
    await fs.writeFile(path.join(home, "config.toml"), [
      '# CloudX launch preferences: {"yoloMode":true,"defaultSkills":{"imagegen":false}}',
      'model = "cloudx-native"', 'model_provider = "cloudx-native"', 'check_for_update_on_startup = false',
      '[features]', 'multi_agent = true',
      '[model_providers.cloudx-native]', 'name = "Native foreground test"',
      `base_url = "http://127.0.0.1:${(provider.address() as { port: number }).port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false',
      `[projects.${JSON.stringify(root)}]`, 'trust_level = "trusted"', ""
    ].join("\n"));
    terminal = await production.createSession({ tab, cwd: root, controls });
    terminal.onData!(chunk => {
      output = (output + chunk).slice(-65_536);
      if (chunk.includes("\u001b[6n")) terminal!.write!("\u001b[1;1R");
    });
    await expect.poll(() => recovery.read()?.sessionId ?? output, { timeout: 15_000 }).toMatch(/^[a-f0-9-]{36}$/u);
    const parent = recovery.read()!.sessionId;
    await terminal.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    await terminal.handleAction("enter_text", { text: "Spawn an agent for the native foreground test.", submit: true });
    await expect.poll(visible, { timeout: 10_000 }).toContain("Thesyntheticagentfinished.");
    const childResult = () => requests.flatMap(request => request.input ?? []).find(item => item.type === "function_call_output" && item.call_id === "call_spawn")?.output;
    await expect.poll(childResult, { timeout: 10_000 }).toEqual(expect.any(String));
    const child = JSON.parse(childResult()!).agent_id as string;
    expect(child).not.toBe(parent);
    await selectAgent("2", child);
    await selectAgent("1", parent);
    await expect.poll(() => terminal!.restoreInput!()).not.toHaveProperty("resume");
    expect(controls.setRestoreInput).toHaveBeenLastCalledWith(expect.objectContaining({ codexIdentityError: expect.stringContaining("Select a saved session") }));
    const restored = terminal.restoreInput!()!;
    await terminal.terminate!();
    terminal = undefined;

    const afterRestart = new CodexConversationRecovery(sources.viewPath(tab.id));
    expect(() => afterRestart.read()).toThrow("Select a saved session");
    const plugin = new CodexTerminalPlugin({ spawn: async () => { throw new Error("Recovery description cannot launch a process."); } }, undefined, data, sources);
    const description = await plugin.describeRecovery({ tab, cwd: root, initialInput: restored, controls });
    expect(description).toMatchObject({ canResume: false, message: expect.stringContaining("Select a saved session") });
    expect(description).not.toHaveProperty("conversationId");
    expect(description).not.toHaveProperty("startupFailed");
    await afterRestart.requireTranscript(parent, home);
    await afterRestart.requireTranscript(child, home);
  } finally {
    await terminal?.terminate?.();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await sources.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);

it.skipIf(!codexBinary)("opens confirmed native forks independently while source history, permissions and recovery remain intact", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-fork-"));
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  const configuredRoot = path.join(root, "configured-workspace");
  const skills = path.join(data, "rules-skills");
  const sources = new CodexStateSources(data, { CODEX_HOME: home });
  const requests: Array<{ model?: string; input?: unknown; text?: { format?: { schema?: { properties?: { title?: unknown } } } } }> = [];
  const answer = "The native fork branch completed its own turn.";
  const provider = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const input = JSON.parse(body);
      requests.push(input);
      const text = input.text?.format?.schema?.properties?.title ? '{"title":"Native fork recovery"}' : answer;
      const item = { type: "message", id: "msg_fork", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id: "resp_fork", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "resp_fork", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const port = (provider.address() as { port: number }).port;
  const sessions = new Set<PluginSession>();
  type Branch = { tab: WorkspaceTab; terminal: PluginSession; recovery: CodexConversationRecovery; output: string };
  const branches: Branch[] = [];
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, CLOUDX_ASSISTANT_BIN: codexBinary, SHELL: "/bin/sh", TERM: "xterm-256color" };
  const production = new CodexTerminalPlugin(new NodePtyTerminalProcessFactory(), undefined, data, sources, env);
  const controls: PluginTabControls = {
    closeTab: () => undefined,
    setTabIndicator: () => undefined,
    openSiblingTab: vi.fn(async input => {
      const branch = await launch(`native-fork-${branches.length + 1}`, input.initialInput, input.cwd);
      branches.push(branch);
    })
  };
  const launch = async (id: string, initialInput?: Record<string, unknown>, cwd = root): Promise<Branch> => {
    const tab: WorkspaceTab = { id, pluginId: "codex-terminal", title: id, cwd, status: "failed", createdAt: "", updatedAt: "",
      indicator: { color: "red", label: "Exited", updatedAt: "" } };
    const terminal = await production.createSession({ tab, cwd, workspaceId: "native-fork-workspace", initialInput, controls });
    sessions.add(terminal);
    const branch = { tab, terminal, recovery: new CodexConversationRecovery(sources.viewPath(tab.id)), output: "" };
    terminal.onData!(chunk => {
      branch.output = (branch.output + chunk).slice(-65_536);
      if (chunk.includes("\u001b[6n")) terminal.write!("\u001b[1;1R");
    });
    return branch;
  };
  const transcript = (branch: Branch) => readVerificationTranscript(branch.recovery.read()?.transcriptPath);
  const conversationRequests = () => requests.filter(request => !request.text?.format?.schema?.properties?.title);
  const visible = (branch: Branch) => stripVTControlCharacters(branch.output).replace(/\s+/gu, "");
  const complete = async (branch: Branch, text: string) => {
    await branch.terminal.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    const firstNewEvent = (await transcript(branch)).length;
    const firstNewRequest = requests.length;
    const threadId = branch.recovery.read()!.sessionId;
    await branch.terminal.handleAction("enter_text", { text, submit: true });
    let completed: ReturnType<typeof completedNativeTurn>;
    await expect.poll(async () => {
      completed = completedNativeTurn(await transcript(branch), firstNewEvent, threadId, answer);
      return completed;
    }, { timeout: 10_000 })
      .toMatchObject({ threadId, turnId: expect.any(String) });
    await branch.terminal.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    const submitted = requests.slice(firstNewRequest).filter(request => !request.text?.format?.schema?.properties?.title);
    expect(submitted).toHaveLength(1);
    const input = submitted[0]!.input;
    expect(Array.isArray(input)).toBe(true);
    const messages = (input as unknown[]).filter(isRecord);
    const textOf = (message: Record<string, unknown>) => Array.isArray(message.content)
      ? message.content.filter(isRecord).flatMap(content => typeof content.text === "string" ? [content.text] : []).join("\n") : "";
    expect(messages.some(message => message.role === "user" && textOf(message) === text)).toBe(true);
    // Paginated fork rollouts can omit inherited roots. Inspect the native model input for this exact submission.
    const filesystem = messages.flatMap(message => [...textOf(message).matchAll(/<filesystem>[\s\S]*?<\/filesystem>/gu)].map(match => match[0])).at(-1);
    expect(filesystem).toBeDefined();
    return { ...completed!, workspaceRoots: filesystemWorkspaceRoots(filesystem!), events: await transcript(branch) };
  };
  const expectRestricted = (turn: Awaited<ReturnType<typeof complete>>) => {
    expect(turn.context).toMatchObject({
      model: "cloudx-native", approval_policy: "on-request", active_permission_profile: { id: ":workspace" },
      sandbox_policy: { type: "workspace-write", writable_roots: expect.arrayContaining([skills]) }
    });
    expect(turn.workspaceRoots).toEqual(expect.arrayContaining([root, configuredRoot, skills]));
  };
  try {
    await fs.mkdir(home, { mode: 0o700 });
    await fs.mkdir(configuredRoot);
    await fs.writeFile(path.join(home, "config.toml"), [
      '# CloudX launch preferences: {"yoloMode":true,"defaultSkills":{"imagegen":false}}',
      'model = "cloudx-native"', 'model_provider = "cloudx-native"', 'check_for_update_on_startup = false',
      'approval_policy = "on-request"', 'sandbox_mode = "read-only"',
      '[sandbox_workspace_write]', `writable_roots = [${JSON.stringify(configuredRoot)}]`,
      '[model_providers.cloudx-native]', 'name = "CloudX native forks"',
      `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false',
      `[projects.${JSON.stringify(root)}]`, 'trust_level = "trusted"', ''
    ].join("\n"));
    const source = await launch("native-fork-source");
    await expect.poll(() => source.recovery.read()?.sessionId ?? source.output, { timeout: 15_000 }).toMatch(/^[a-f0-9-]{36}$/u);
    const original = source.recovery.read()!.sessionId;
    const executionId = source.terminal.restoreInput!()!.codexExecutionId;
    const originalTurn = await complete(source, "This message is shared history at the native fork point.");
    expect(originalTurn.context).toMatchObject({
      approval_policy: "never", sandbox_policy: { type: "danger-full-access" }
    });
    source.output = "";
    source.terminal.write!("\u001b[200~/permissions\u001b[201~\r");
    await expect.poll(() => visible(source)).toContain("1.Askforapproval");
    source.output = "";
    source.terminal.write!("1");
    await expect.poll(() => visible(source)).toContain("Permissionselectionrequested:Askforapproval");
    await source.terminal.handleAction("wait_until_ready", { timeoutMs: 10_000 });
    source.terminal.write!("\u001b[200~/fork\u001b[201~\r");
    await expect.poll(() => branches.length, { timeout: 15_000 }).toBe(1);
    const child = branches[0]!;
    await expect.poll(() => child.recovery.read()?.sessionId ?? child.output, { timeout: 10_000 }).toMatch(/^[a-f0-9-]{36}$/u);
    const childId = child.recovery.read()!.sessionId;
    expect(childId).not.toBe(original);
    expect(child.terminal.restoreInput!()!.codexExecutionId).not.toBe(executionId);
    expect(source.recovery.read()).toMatchObject({ sessionId: original, selection: { tabId: source.tab.id, executionId } });
    expect(source.terminal.restoreInput!()).toMatchObject({ codexExecutionId: executionId, resume: { mode: "session", sessionId: original } });
    expect(child.terminal.restoreInput!()).toMatchObject({ resume: { mode: "session", sessionId: childId } });
    expect(conversationRequests()).toHaveLength(1);
    const childTurn = await complete(child, "This message belongs only to the child branch.");
    expectRestricted(childTurn);
    expect(childTurn.events[0]?.payload).toMatchObject({ forked_from_id: original });
    expect(JSON.stringify(conversationRequests().at(-1)?.input).includes("This message is shared history at the native fork point.")).toBe(true);
    expect(JSON.stringify(await transcript(source))).not.toContain("This message belongs only to the child branch.");
    const sourceTurn = await complete(source, "This message belongs only to the original source.");
    expectRestricted(sourceTurn);
    expect(JSON.stringify(await transcript(child))).not.toContain("This message belongs only to the original source.");
    source.terminal.write!("\u001b[200~/fork\u001b[201~\r");
    await expect.poll(() => branches.length, { timeout: 15_000 }).toBe(2);
    const second = branches[1]!;
    await expect.poll(() => second.recovery.read()?.sessionId ?? second.output, { timeout: 10_000 }).toMatch(/^[a-f0-9-]{36}$/u);
    const secondId = second.recovery.read()!.sessionId;
    expect([original, childId]).not.toContain(secondId);
    expect(controls.openSiblingTab).toHaveBeenCalledTimes(2);
    expect(conversationRequests()).toHaveLength(3);
    const saved = [source, child, second].map(branch => ({ branch, identity: branch.recovery.read()!, input: branch.terminal.restoreInput!()! }));
    for (const { branch } of saved) { await branch.terminal.terminate!(); sessions.delete(branch.terminal); }
    for (const { branch, identity, input } of saved) {
      expect(branch.recovery.read()).toEqual(identity);
      expect(await production.describeRecovery({ tab: branch.tab, cwd: root, initialInput: input, controls }))
        .toMatchObject({ canResume: true, conversationId: identity.sessionId });
      const restored = await launch(branch.tab.id, input);
      await expect.poll(() => restored.recovery.read()?.sessionId ?? restored.output, { timeout: 10_000 }).toBe(identity.sessionId);
      expect(restored.terminal.restoreInput!()!.codexExecutionId).not.toBe(identity.selection!.executionId);
      const restoredTurn = await complete(restored, `Continue the restored ${branch.tab.id} independently.`);
      expectRestricted(restoredTurn);
      if (identity.sessionId === childId) expect(JSON.stringify(restoredTurn.events)).not.toContain("This message belongs only to the original source.");
      else expect(JSON.stringify(restoredTurn.events)).not.toContain("This message belongs only to the child branch.");
    }
    expect(conversationRequests()).toHaveLength(6);
    expect(controls.openSiblingTab).toHaveBeenCalledTimes(2);
  } finally {
    await Promise.all([...sessions].map(session => session.terminate?.()));
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await sources.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 90_000);

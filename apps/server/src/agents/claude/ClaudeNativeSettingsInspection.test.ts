import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

import { inspectClaudeNativeSettings } from "./ClaudeNativeSettings.js";
import { runAgentCli, type AgentCliOptions, type AgentCliResult } from "../agentCli.js";

const secret = "PRIVATE-account-settings-credential-prompt-output";
const input = { command: secret, settingsPath: secret, cwd: secret, env: { ANTHROPIC_API_KEY: secret } };
const payloads = {
  initialize: { claude_code_version: "2.1.331", account: { email: secret } },
  get_settings: { effective: { env: { PRIVATE: secret } }, sources: [{ source: secret, settings: { model: secret } }] },
  get_hooks_listing: { hooks: [{ command: secret }], policy: { allDisabled: true } }
};
type Request = keyof typeof payloads;
const ids = Object.keys(payloads) as Request[];
const reply = (request_id: string, response: unknown, subtype = "success") => JSON.stringify({ type: "control_response", response: { subtype, request_id, response } });
const valid = () => ids.map(id => reply(id, payloads[id]));
const result = (lines = valid(), code: number | null = 0): AgentCliResult => ({ code, stdout: lines.join("\n") + "\n", stderr: secret });
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
async function directory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-inspection-diagnostic-")); roots.push(root); return root;
}
async function failure(run: () => Promise<AgentCliResult>, diagnosticsDirectory?: string, signal?: AbortSignal) {
  const error = await inspectClaudeNativeSettings({ ...input, diagnosticsDirectory, signal }, run).then(() => undefined, error => error);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).not.toContain(secret);
  expect(error.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(secret);
  expect(error.message.length).toBeLessThan(900);
  return JSON.parse(error.message.slice(error.message.indexOf("{"), error.message.lastIndexOf("}") + 1));
}

it("correlates reordered native replies without exposing their contents", async () => {
  const observed = await inspectClaudeNativeSettings(input, async () => result([
    JSON.stringify({ type: "system", private: secret }), ...valid().reverse()
  ]));
  expect(observed).toEqual({ version: "2.1.331", account: payloads.initialize.account,
    effective: payloads.get_settings.effective, sources: payloads.get_settings.sources, hooks: payloads.get_hooks_listing });
});

it.each([
  ["process-exit", result(valid(), 1)], ["process-exit", result(valid(), null)],
  ["framing", result([secret])], ["framing", result([...valid(), '{"private":"' + secret])],
  ["response-envelope", result(["null"])],
  ["response-envelope", result([JSON.stringify({ type: "control_response", response: secret })])],
  ["response-envelope", result([reply("initialize", secret)])],
  ["response-identity", result([reply(secret, payloads.initialize)])],
  ["response-identity", result([reply("", payloads.initialize)])],
  ["duplicate-response", result([...valid(), valid()[0]!])],
  ["response-error", result([reply("get_settings", secret, secret)])],
  ["missing-response", result(valid().slice(1))],
  ["missing-response", result([])],
  ["initialize-schema", result([reply("initialize", { claude_code_version: secret, account: {} }), ...valid().slice(1)])],
  ["initialize-schema", result([reply("initialize", { claude_code_version: "2.1.331", account: secret }), ...valid().slice(1)])],
  ["settings-schema", result([valid()[0]!, reply("get_settings", { effective: secret, sources: [] }), valid()[2]!])],
  ["settings-schema", result([valid()[0]!, reply("get_settings", { effective: {}, sources: secret }), valid()[2]!])],
  ["sources-schema", result([valid()[0]!, reply("get_settings", { effective: {}, sources: [{ source: secret, settings: secret }] }), valid()[2]!])],
  ["sources-schema", result([valid()[0]!, reply("get_settings", { effective: {}, sources: [null] }), valid()[2]!])],
  ["hooks-schema", result([...valid().slice(0, 2), reply("get_hooks_listing", { hooks: secret, policy: {} })])],
  ["hooks-schema", result([...valid().slice(0, 2), reply("get_hooks_listing", { hooks: [], policy: secret })])],
  ["output-limit", result([secret.repeat(100_000)])]
] as const)("classifies %s and persists only safe structural evidence (case %#)", async (reason, native) => {
  const root = await directory();
  const diagnostics = path.join(root, "diagnostics");
  const observed = await failure(async () => native, diagnostics);
  expect(observed).toMatchObject({ schemaVersion: 1, failure: reason, processCompleted: true, capture: "written" });
  const file = path.join(diagnostics, "claude-settings-inspection.json");
  const text = await fs.readFile(file, "utf8");
  expect(text).not.toContain(secret);
  expect(text.length).toBeLessThan(700);
  const { capture, ...persisted } = observed;
  expect(JSON.parse(text)).toEqual(persisted);
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  expect((await fs.stat(diagnostics)).mode & 0o777).toBe(0o700);
});

it.each(ids)("identifies a missing %s reply using only the expected identity", async missing => {
  const observed = await failure(async () => result(ids.filter(id => id !== missing).map(id => reply(id, payloads[id]))));
  expect(observed).toMatchObject({ failure: "missing-response", request: missing, missing: [missing], received: ids.filter(id => id !== missing) });
});

it("normalizes thrown runner errors without retaining messages, paths or causes", async () => {
  expect(await failure(async () => { throw new Error(secret, { cause: secret }); })).toMatchObject({ failure: "execution", processCompleted: false, capture: "disabled" });
  const abort = new AbortController(); abort.abort(secret);
  expect(await failure(async () => { throw new Error(secret); }, undefined, abort.signal)).toMatchObject({ failure: "cancelled" });
});

it("retains the first failure and bounds the artifact count", async () => {
  const root = await directory();
  await failure(async () => result([]), root);
  const file = path.join(root, "claude-settings-inspection.json");
  const first = await fs.readFile(file, "utf8");
  expect(await failure(async () => result([secret]), root)).toMatchObject({ failure: "framing", capture: "first-failure-preserved" });
  expect(await fs.readdir(root)).toEqual(["claude-settings-inspection.json"]);
  expect(await fs.readFile(file, "utf8")).toBe(first);
});

it("reports a capture failure without leaking filesystem errors or hiding the inspection failure", async () => {
  const root = await directory();
  const blocker = path.join(root, secret); await fs.writeFile(blocker, "");
  expect(await failure(async () => result([]), path.join(blocker, "child"))).toMatchObject({ failure: "missing-response", capture: "failed" });
});

it("does not write an artifact for successful inspections", async () => {
  const root = await directory();
  await inspectClaudeNativeSettings({ ...input, diagnosticsDirectory: root }, async () => result());
  expect(await fs.readdir(root)).toEqual([]);
});

it("waits for a deferred settings reply before EOF, even when hooks reply first", async () => {
  const root = await directory();
  const script = `
    const readline = require('node:readline');
    const payloads = ${JSON.stringify(payloads)};
    let inputClosed = false;
    process.stdin.on('end', () => { inputClosed = true; });
    const lines = readline.createInterface({ input: process.stdin });
    lines.on('line', line => {
      const item = JSON.parse(line);
      if (item.type !== 'control_request' || item.request_id !== item.request.subtype) process.exit(9);
      const id = item.request_id;
      const send = () => process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id, response: payloads[id] } }) + '\\n');
      if (id === 'get_settings') setTimeout(() => { if (!inputClosed) send(); }, 20);
      else send();
    });
  `;
  const launch = (_command: string, _args: string[], options: AgentCliOptions) =>
    runAgentCli(process.execPath, ["-e", script], { ...options, cwd: root, env: { PATH: process.env.PATH } });
  const observed = await inspectClaudeNativeSettings(input, launch);
  expect(observed.version).toBe("2.1.331");
  expect(observed.effective).toEqual(payloads.get_settings.effective);
});

it.each([
  ["output-limit", ["-e", "process.stdout.write('x'.repeat(3 * 1024 * 1024)); process.stdin.resume()"], {}],
  ["timeout", ["-e", "process.stdin.resume()"], { timeoutMs: 100 }],
  ["spawn", [], {}]
] as const)("classifies a real runner %s failure without retaining private output", async (reason, args, overrides) => {
  const observed = await failure(() => runAgentCli(reason === "spawn" ? "/cloudx-absent-native-executable" : process.execPath, [...args], {
    stdin: "", closeStdinWhen: () => false, maxOutputBytes: 2 * 1024 * 1024, timeoutMs: 1000, ...overrides,
  }));
  expect(observed.failure).toBe(reason);
});

it("ends input on complete replies or invalid frames and waits for incomplete frames", async () => {
  let close!: NonNullable<AgentCliOptions["closeStdinWhen"]>;
  await inspectClaudeNativeSettings(input, async (_command, _args, options) => { close = options.closeStdinWhen!; return result(); });
  expect(close(valid().slice(0, 2).join("\n") + "\n")).toBe(false);
  expect(close(valid().join("\n"))).toBe(false);
  expect(close(valid().reverse().join("\r\n") + "\r\n")).toBe(true);
  expect(close(JSON.stringify({ type: "system", content: secret }) + "\n")).toBe(false);
  expect(close('{"partial":')).toBe(false);
  for (const line of [secret, "null", JSON.stringify({ type: "control_response", response: secret }),
    reply(secret, {}), reply("initialize", secret), reply("initialize", {}, "error"), valid()[0]! + "\n" + valid()[0]!]) {
    expect(close(line + "\n")).toBe(true);
  }
});

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCodexVersion } from "../../../../scripts/codex-updater.mjs";
import { readDirectoryIdentity } from "../directoryIdentity.js";
import { JsonStateFile } from "../jsonStateFile.js";
import * as evidence from "../forge/ForgeEvidenceFiles.js";
import type { ReviewConversationBinding } from "../forge/ForgeReviewConversation.js";
import { CodexHistoryMaintenance, type NativeHistoryRetirement } from "./CodexHistoryMaintenance.js";
import { CodexStateSources } from "./CodexStateSources.js";

vi.mock("../../../../scripts/codex-updater.mjs", () => ({ readCodexVersion: vi.fn(async () => "0.166.0") }));
const cleanup: Array<() => Promise<void>> = [];
const admit = <T>(task: () => Promise<T>) => task();
afterEach(async () => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.mocked(readCodexVersion).mockResolvedValue("0.166.0"); for (const run of cleanup.splice(0).reverse()) await run(); });

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-retirement-"));
  const home = path.join(root, "native"), data = path.join(root, "data");
  await fs.mkdir(home);
  const sources = new CodexStateSources(data, { CODEX_HOME: home });
  cleanup.push(async () => { await sources.dispose(); await fs.rm(root, { recursive: true, force: true }); });
  const tabId = randomUUID(), threadId = randomUUID();
  const view = await sources.bind(tabId, await sources.resolve());
  const binding: ReviewConversationBinding = { source: await sources.resolve(), sqliteHome: await readDirectoryIdentity(home, "Native source"), sqliteHomeVerified: true, originView: await readDirectoryIdentity(view, "Native view"), creating: false, threadId };
  await fs.mkdir(path.join(home, "sessions"));
  const rollout = path.join(home, "sessions", `${threadId}.jsonl`);
  const original = "history".repeat(100_000);
  await fs.writeFile(rollout, original);
  await fs.writeFile(path.join(home, "auth.json"), "private");
  const receipt = new JsonStateFile(data, `codex-history-retirement/worker-${threadId}.json`, "Native retirement");
  const service = new CodexHistoryMaintenance(data);
  const disposable = vi.fn(async () => {});
  return { data, home, binding, original, rollout, receipt, service, disposable };
}

describe("owned native history maintenance", () => {
  it.each(["0.156.1", "0.157.1", "0.166.0", "0.999.0"])("retains history on %s without an atomic native eligibility operation", async version => {
    const f = await fixture();
    vi.mocked(readCodexVersion).mockResolvedValue(version);
    const result = await f.service.retire("worker", f.binding, f.disposable, admit);
    expect(result).toMatchObject({ state: "retained", selectedVersion: null, reason: expect.stringMatching(/atomic/) });
    expect(readCodexVersion).not.toHaveBeenCalled();
    expect(f.disposable).not.toHaveBeenCalled();
    expect(result.reclaimedBytes).toBeUndefined();
    expect(await fs.readFile(f.rollout, "utf8")).toBe(f.original);
    expect(await fs.readFile(path.join(f.home, "auth.json"), "utf8")).toBe("private");
    expect(await f.receipt.read()).toEqual({ binding: f.binding, result, capabilityId: expect.any(String) });
  });

  it("preserves history when the native version cannot be established", async () => {
    const f = await fixture();
    vi.mocked(readCodexVersion).mockRejectedValue(new Error("Version unavailable"));
    expect(await f.service.retire("worker", f.binding, f.disposable, admit)).toMatchObject({ state: "retained", selectedVersion: null });
    expect(await fs.readFile(f.rollout, "utf8")).toBe(f.original);
  });

  it("retains unsupported history without inspecting active, recovering or held work", async () => {
    const f = await fixture();
    f.disposable.mockRejectedValue(new Error("Active recovery hold"));
    expect(await f.service.retire("worker", f.binding, f.disposable, admit)).toMatchObject({ state: "retained", reason: expect.stringContaining("atomic") });
    expect(f.disposable).not.toHaveBeenCalled();
    expect(await fs.readFile(f.rollout, "utf8")).toBe(f.original);
  });

  it("preserves historical bindings whose effective SQLite home was never verified", async () => {
    const f = await fixture();
    delete f.binding.sqliteHomeVerified;
    expect(await f.service.retire("worker", f.binding, f.disposable, admit)).toMatchObject({ state: "retained", reason: expect.stringContaining("effective-configuration receipt") });
    expect(f.disposable).not.toHaveBeenCalled();
  });

  it("needs no retirement admission when native deletion is unsupported", async () => {
    const f = await fixture();
    const refused = vi.fn(async () => { throw new Error("Pending resume owns this conversation"); });
    expect(await f.service.retire("worker", f.binding, f.disposable, refused)).toMatchObject({ state: "retained", reason: expect.stringContaining("atomic") });
    expect(refused).not.toHaveBeenCalled();
    expect(f.disposable).not.toHaveBeenCalled();
    expect(await fs.readFile(f.rollout, "utf8")).toBe(f.original);
  });

  it("reuses the exact unsupported decision across repeated polls and owner restarts without native work or evidence rewrites", async () => {
    const f = await fixture();
    const write = vi.spyOn(evidence, "writeEvidenceReceipt");
    const admitted = vi.fn();
    const admission = <T>(task: () => Promise<T>): Promise<T> => { admitted(); return task(); };
    const first = await f.service.retire("worker", f.binding, f.disposable, admission);
    const before = await fs.stat(f.receipt.filePath, { bigint: true });
    for (let poll = 0; poll < 3; poll++) expect(await f.service.retire("worker", f.binding, f.disposable, admission)).toEqual(first);
    expect(await new CodexHistoryMaintenance(f.data).retire("worker", f.binding, f.disposable, admission)).toEqual(first);
    const after = await fs.stat(f.receipt.filePath, { bigint: true });
    expect({ ino: after.ino, mtime: after.mtimeNs, ctime: after.ctimeNs }).toEqual({ ino: before.ino, mtime: before.mtimeNs, ctime: before.ctimeNs });
    expect(write).toHaveBeenCalledTimes(1);
    expect(readCodexVersion).not.toHaveBeenCalled();
    expect(f.disposable).not.toHaveBeenCalled();
    expect(admitted).not.toHaveBeenCalled();
  });

  it.each([undefined, "earlier-capability-policy"])("reconsiders a retained receipt from capability policy %s exactly once", async capabilityId => {
    const f = await fixture();
    await f.receipt.write({ binding: f.binding, capabilityId, result: {
      state: "retained", threadId: f.binding.threadId, selectedVersion: "0.166.0", reason: "Earlier decision.",
    } });
    const write = vi.spyOn(evidence, "writeEvidenceReceipt");
    const result = await f.service.retire("worker", f.binding, f.disposable, admit);
    expect(result).toMatchObject({ state: "retained", selectedVersion: null, reason: expect.stringMatching(/atomic/) });
    expect(await f.service.retire("worker", f.binding, f.disposable, admit)).toEqual(result);
    expect(write).toHaveBeenCalledTimes(1);
    expect(readCodexVersion).not.toHaveBeenCalled();
  });

  it.each(["source", "sqliteHome", "originView"] as const)("rejects a changed %s identity instead of inheriting a cached decision", async field => {
    const f = await fixture();
    await f.service.retire("worker", f.binding, f.disposable, admit);
    const before = await fs.readFile(f.receipt.filePath, "utf8");
    const changed = { ...f.binding, [field]: { ...f.binding[field], ino: "999999999" } };
    await expect(f.service.retire("worker", changed, f.disposable, admit)).rejects.toThrow("ownership changed");
    expect(await fs.readFile(f.receipt.filePath, "utf8")).toBe(before);
    expect(await fs.readFile(f.rollout, "utf8")).toBe(f.original);
  });

  it("records a different conversation as a separate owned decision", async () => {
    const f = await fixture();
    const original = await f.service.retire("worker", f.binding, f.disposable, admit);
    const binding = { ...f.binding, threadId: randomUUID() };
    expect(await f.service.retire("worker", binding, f.disposable, admit)).toMatchObject({ state: "retained", threadId: binding.threadId });
    expect(await f.receipt.read()).toMatchObject({ binding: f.binding, result: original });
  });

  it.each(["removing", "removed"] as const)("keeps an earlier %s receipt without replaying or relabeling native deletion", async state => {
    const f = await fixture();
    const result: NativeHistoryRetirement = { state, threadId: f.binding.threadId!, selectedVersion: "0.166.0", reason: "Historical native operation receipt." };
    await f.receipt.write({ binding: f.binding, result });
    expect(await f.service.retire("worker", f.binding, f.disposable, admit)).toEqual(result);
    expect(f.disposable).not.toHaveBeenCalled();
    expect(await fs.readFile(f.rollout, "utf8")).toBe(f.original);
  });

  it("rejects changed receipt ownership while preserving both the receipt and history", async () => {
    const f = await fixture();
    const saved = { binding: { ...f.binding, creating: true }, result: { state: "removing", threadId: f.binding.threadId } };
    await f.receipt.write(saved);
    await expect(f.service.retire("worker", f.binding, f.disposable, admit)).rejects.toThrow("ownership changed");
    expect(await f.receipt.read()).toEqual(saved);
    expect(await fs.readFile(f.rollout, "utf8")).toBe(f.original);
  });
});

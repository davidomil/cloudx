import { afterEach, describe, expect, it, vi } from "vitest";
import { readTerminalDiagnostics, readTerminalPressure, rebuildTerminalMirror } from "./api.js";

afterEach(() => vi.unstubAllGlobals());
const screen = { pendingBytes: 10, pendingChunks: 2, pendingOperations: 1, oldestPendingMs: 5,
  incompleteSequenceBytes: 0, activeParseBytes: 0, parsedBytes: 30, parsedBatches: 1, lastProgressAt: 10,
  lastParseMs: 2, maxParseMs: 3, lastAttachMs: null, maxAttachMs: 0, attachTimeouts: 0 };
const mirror = { tabId: "tab/a b", recoverable: true, recovering: false, rebuilds: 0, screen,
  native: { turnStatus: "completed", goalStatus: "blocked", errorState: "historical", errorCode: "serverOverloaded", errorKind: "retry" } };
const totals = { memoryHigh: 5, socketThrottled: 3, oom: 0, oomKill: 0, cpuThrottled: null };
const resources = { scope: "web-process-cgroup", sampledAt: 10, intervalMs: null, eventLoopUtilization: null,
  memoryPressure: { someAvg10: 0, fullAvg10: 0 }, totals, deltas: { memoryHigh: null, socketThrottled: null, oom: null, oomKill: null, cpuThrottled: null } };

describe("terminal mirror transport", () => {
  it("reads uncached, cancellable diagnostics scoped to the exact tab and excludes extra bodies", async () => {
    const fetch = vi.fn(async () => Response.json({ ...mirror, transcript: "secret", screen: { ...screen, output: "private" }, native: { ...mirror.native, message: "prompt" } }));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    expect(await readTerminalDiagnostics(mirror.tabId, signal)).toEqual(mirror);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/tabs/tab%2Fa%20b/terminal-diagnostics", { signal, cache: "no-store", headers: undefined });
  });

  it.each([{ ...mirror, tabId: "other" }, { ...mirror, screen: { ...screen, pendingBytes: -1 } }, { ...mirror, screen: { ...screen, parsedBatches: "unknown" } }, { ...mirror, native: { ...mirror.native, errorState: "overloaded" } }])("rejects mismatched or malformed diagnostics", async value => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(value)));
    await expect(readTerminalDiagnostics(mirror.tabId)).rejects.toThrow();
  });

  it("requests only a mirror rebuild and verifies the exact tab acknowledgement", async () => {
    const fetch = vi.fn(async () => Response.json({ rebuilt: true, tabId: mirror.tabId }));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    await rebuildTerminalMirror(mirror.tabId, signal);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/tabs/tab%2Fa%20b/terminal-mirror/rebuild", { method: "POST", body: "{}", signal, headers: { "content-type": "application/json" } });
    fetch.mockImplementation(async () => Response.json({ rebuilt: true, tabId: "other" }));
    await expect(rebuildTerminalMirror(mirror.tabId)).rejects.toThrow("not confirmed");
  });

  it("preserves unknown first-sample deltas and rejects bad resource readings", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(resources)));
    expect(await readTerminalPressure()).toEqual(resources);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...resources, eventLoopUtilization: 50 })));
    await expect(readTerminalPressure()).rejects.toThrow("Invalid terminal resource sample");
  });
});

import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertRuntimeBinding,
  assertRuntimeSelection,
  runtimeIdentity,
  sameRuntime,
} from "./RuntimeIdentity.js";

const binding = { generation: "web-1", manifestDigest: "a".repeat(64) };
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", originalPlatform);
});

describe("common runtime identity", () => {
  it.each(["web", "lifecycle", "broker"] as const)(
    "preserves the immutable %s identity and terminal output protocol 2",
    (component) => {
      Object.defineProperty(process, "platform", { value: "linux" });
      const read = vi.spyOn(fs, "readFileSync").mockImplementation((file) => {
        if (file === `/proc/${process.pid}/stat`)
          return `123 (runtime worker) ${Array(19).fill("0").join(" ")} 987654`;
        if (file === "/proc/sys/kernel/random/boot_id") return "boot-id\n";
        throw new Error(`Unexpected identity read: ${String(file)}`);
      });
      const readlink = vi.spyOn(fs, "readlinkSync").mockReturnValue("pid:[304]");
      const identity = runtimeIdentity(component, binding);
      expect(identity).toEqual({
        ...binding,
        protocolVersion: 1,
        terminalOutputProtocol: 2,
        component,
        pid: process.pid,
        processStarted: "987654",
        bootId: "boot-id",
        pidNamespace: "pid:[304]",
        instanceId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
      });
      expect(Object.isFrozen(identity)).toBe(true);
      expect(runtimeIdentity(component, binding).instanceId).not.toBe(identity.instanceId);
      expect(readlink).toHaveBeenCalledWith("/proc/self/ns/pid");
      expect(read).toHaveBeenCalledWith(`/proc/${process.pid}/stat`, "utf8");
      expect(read).toHaveBeenCalledWith("/proc/sys/kernel/random/boot_id", "utf8");
    },
  );

  it("leaves Linux birth identity fields null on other platforms", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const read = vi.spyOn(fs, "readFileSync");
    const readlink = vi.spyOn(fs, "readlinkSync");
    expect(runtimeIdentity("web", binding)).toMatchObject({
      processStarted: null,
      bootId: null,
      pidNamespace: null,
    });
    expect(read).not.toHaveBeenCalled();
    expect(readlink).not.toHaveBeenCalled();
  });

  it("propagates Linux identity observation failures without a fallback", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const failure = new Error("PID namespace is unavailable.");
    vi.spyOn(fs, "readlinkSync").mockImplementation(() => { throw failure; });
    expect(() => runtimeIdentity("web", binding)).toThrow(failure);
  });

  it("compares generation and manifest digest without comparing process identity", () => {
    expect(sameRuntime(binding, { ...binding })).toBe(true);
    expect(sameRuntime(binding, { ...binding, generation: "web-2" })).toBe(false);
    expect(sameRuntime(binding, { ...binding, manifestDigest: "b".repeat(64) })).toBe(false);
  });

  it.each(["1", "web._:-1", "a".repeat(128)])("accepts the existing generation syntax: %s", (generation) => {
    expect(() => assertRuntimeBinding({ ...binding, generation })).not.toThrow();
  });

  it.each([
    undefined, null, false, 1, "web", [], {},
    { ...binding, generation: "" },
    { ...binding, generation: "_web" },
    { ...binding, generation: "web/1" },
    { ...binding, generation: "a".repeat(129) },
    { ...binding, generation: 1 },
    { ...binding, manifestDigest: undefined },
    { ...binding, manifestDigest: "a".repeat(63) },
    { ...binding, manifestDigest: "a".repeat(65) },
    { ...binding, manifestDigest: "A".repeat(64) },
    { ...binding, manifestDigest: `sha256:${binding.manifestDigest}` },
  ])("rejects invalid bindings with the original plain error: %j", (value) => {
    expect(() => assertRuntimeBinding(value)).toThrowError(new Error("Invalid runtime generation identity."));
    expect(() => runtimeIdentity("web", value as typeof binding)).toThrowError(new Error("Invalid runtime generation identity."));
  });

  it("accepts independent web and lifecycle bindings without changing selection", () => {
    const selection = { web: binding, lifecycle: { generation: "lifecycle-2", manifestDigest: "b".repeat(64) } };
    expect(assertRuntimeSelection(selection)).toBeUndefined();
    expect(selection.web).toBe(binding);
  });

  it.each([undefined, null, false, 0, "", "selection", []])(
    "preserves the unavailable selection error and status 503: %j",
    (value) => {
      expect(() => assertRuntimeSelection(value)).toThrowError(expect.objectContaining({
        constructor: Error,
        message: "No active runtime selection is available.",
        statusCode: 503,
      }));
    },
  );

  it.each([{}, { web: binding }, { lifecycle: binding }, { web: binding, lifecycle: {} }, { web: {}, lifecycle: binding }])(
    "does not replace malformed binding errors with unavailable errors: %j",
    (value) => {
      try {
        assertRuntimeSelection(value);
        expect.fail("The malformed selection must fail validation.");
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({ message: "Invalid runtime generation identity." });
        expect(error).not.toHaveProperty("statusCode");
      }
    },
  );
});

import { PluginSessionPreconditionError, PluginSessionNotStartedError } from "@cloudx/plugin-api";
import { describe, expect, it } from "vitest";
import { MAX_FORGE_EXECUTION_FAILURE_CAUSES, MAX_FORGE_EXECUTION_FAILURE_FRAMES } from "@cloudx/shared";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { ArtifactModule } from "../../../../scripts/release/artifact-module.mjs";
import { appendForgeCleanupFailure, forgeErrorFields, forgeExecutionFailure, forgeExecutionRecoveryMessage } from "./ForgeLog.js";
import { ForgeExecutionOwnershipError } from "./ForgeExecution.js";
import { ForgeRequestFailures } from "./providers/ForgeRequestFailures.js";
import { ForgeMutationUncertainError, ForgeMergeNotStartedError, ForgeProviderError, ForgeProviderUnavailableError } from "./providers/ForgeProvider.js";

describe("Forge log error fields", () => {
  it("distinguishes CloudX status codes from remote HTTP status and unwraps unstarted merges", () => {
    const failure = new ForgeProviderUnavailableError("rate_limited", "request", { retryable: true, retryAfterMs: 120_000 });
    for (const error of [failure, new ForgeMergeNotStartedError(failure)]) {
      expect(forgeErrorFields(error)).toEqual({ failure: "rate_limited", statusCode: 502, retryable: true, retryAfterMs: 120_000 });
      expect(forgeErrorFields(error)).not.toHaveProperty("httpStatus");
    }
  });

  it("labels a local uncertain write separately from provider rejection", () => {
    const error = new ForgeMutationUncertainError(new ForgeProviderUnavailableError("connection"));
    expect(forgeErrorFields(error)).toEqual({ failure: "mutation_uncertain", statusCode: 409, dispatch: "unknown" });
    expect(forgeErrorFields(error)).not.toHaveProperty("httpStatus");
  });

  it("keeps preflight failures and transport causes separate from provider rejection", () => {
    const failures = new ForgeRequestFailures({ provider: "github", apiUrl: "https://api.github.com", projectPath: "a/b" }, "worker", "/repos/a/b/pulls", "POST", "request");
    expect(forgeErrorFields(failures.prepare())).toMatchObject({ failure: "request_not_started", dispatch: "not_started", phase: "prepare" });
    const error = failures.transport(Object.assign(new Error("private"), { code: "EAI_AGAIN" }), new AbortController().signal, true);
    expect(forgeErrorFields(error)).toEqual({ failure: "mutation_uncertain", statusCode: 409, dispatch: "unknown", phase: "fetch", providerFailure: "connection", causeCodes: ["EAI_AGAIN"] });
  });

  it("excludes raw messages, causes and arbitrary error properties", () => {
    expect(forgeErrorFields(new ForgeProviderError("private-provider-error", 403)))
      .toEqual({ failure: "provider_rejected", statusCode: 403 });
    for (const error of [new Error("private-error"), { name: "private-name", code: "private-code" }, "private-token", null])
      expect(forgeErrorFields(error)).toEqual({ failure: "unknown" });
  });
});

describe("Forge execution failure diagnostics", () => {
  it("uses its own code location without declaring the checkout directory as a runtime resource", async () => {
    const file = fileURLToPath(new URL("./ForgeLog.ts", import.meta.url));
    const module = new ArtifactModule({ file, source: await readFile(file, "utf8") });
    expect(module.resources).toEqual([]);
    expect(module.unresolvedResources).toEqual([]);
  });

  it("keeps safe cause relationships and source locations while excluding private exception values", () => {
    const cause = Object.assign(new TypeError("private-cause"), { code: "ENOENT", path: "/private/home/token" });
    const error = new AggregateError([new RangeError("private-child")], "private-message", { cause });
    error.stack = `Error: private-token\n    at private-function (/private/home/token:1:2)\n    at private-function (${fileURLToPath(import.meta.url)}:12:3)`;
    const diagnostic = forgeExecutionFailure(error, "attempt");
    expect(diagnostic).toMatchObject({ attemptId: "attempt", truncated: false, causes: [
      { type: "AggregateError", frames: [{ path: "apps/server/src/forge/ForgeLog.test.ts", line: 12, column: 3 }] },
      { type: "TypeError", code: "ENOENT", parent: 0, relation: "cause" },
      { type: "RangeError", parent: 0, relation: "aggregate" },
    ] });
    expect(JSON.stringify(diagnostic)).not.toContain("private");
    expect(JSON.stringify(diagnostic)).not.toContain(fileURLToPath(new URL("../../../../", import.meta.url)));
  });

  it("bounds aggregate trees, source frames and cyclic causes", () => {
    const error = new AggregateError(Array.from({ length: 100 }, () => new Error("private")));
    error.stack = `Error: private\n${Array.from({ length: 100 }, () => `    at private (${fileURLToPath(import.meta.url)}:12:3)`).join("\n")}`;
    Object.assign(error, { cause: error });
    const diagnostic = forgeExecutionFailure(error);
    expect(diagnostic.causes).toHaveLength(MAX_FORGE_EXECUTION_FAILURE_CAUSES);
    expect(diagnostic.causes[0].frames).toHaveLength(MAX_FORGE_EXECUTION_FAILURE_FRAMES);
    expect(diagnostic.truncated).toBe(true);
    const cycle = new Error("private");
    Object.assign(cycle, { cause: cycle });
    expect(forgeExecutionFailure(cycle)).toMatchObject({ causes: [{ type: "Error" }], truncated: true });
  });

  it("does not read arbitrary getters or retain unapproved error names and codes", () => {
    const getter = () => { throw new Error("private getter executed"); };
    const error = Object.defineProperties({}, { code: { get: getter }, cause: { get: getter }, stack: { get: getter } });
    expect(forgeExecutionFailure(error).causes).toEqual([{ type: "unknown" }]);
    class PrivateError extends Error {}
    const diagnostic = forgeExecutionFailure(Object.assign(new PrivateError("private-token"), { code: "PRIVATE_TOKEN" }));
    expect(diagnostic.causes[0]).toMatchObject({ type: "unknown" });
    expect(diagnostic.causes[0]).not.toHaveProperty("code");
    expect(JSON.stringify(diagnostic)).not.toContain("private");
    expect(forgeExecutionFailure(new Proxy({}, { getOwnPropertyDescriptor: getter })).truncated).toBe(true);
  });

  it.each(["claude_bypass_consent", "claude_bypass_disabled", "personality_template_missing"] as const)("retains only the trusted %s precondition and bounded action", reason => {
    const failure = forgeExecutionFailure(new PluginSessionNotStartedError(new PluginSessionPreconditionError(reason)));
    expect(failure.precondition).toBe(reason);
    expect(forgeExecutionRecoveryMessage(failure)).toMatch(/Claude|personality template/);
    const forged = Object.assign(new Error("private setup action"), { reason });
    expect(forgeExecutionFailure(forged).precondition).toBeUndefined();
    expect(forgeExecutionFailure(Object.assign(new PluginSessionPreconditionError(reason), { reason: "private" })).precondition).toBeUndefined();
    expect(JSON.stringify(forgeExecutionFailure(forged))).not.toContain("private");
  });

  it("keeps ownership recovery ahead of setup advice in a combined diagnostic", () => {
    const failure = forgeExecutionFailure(new ForgeExecutionOwnershipError("private", "host_reboot"));
    failure.precondition = "claude_bypass_consent";
    expect(forgeExecutionRecoveryMessage(failure)).toContain("Reboot the host");
  });

  it("keeps the trusted repository-settings action without copying exception text", () => {
    const failure = forgeExecutionFailure(new ForgeExecutionOwnershipError("private contents", "repository_settings"));
    expect(failure.recovery).toBe("repository_settings");
    expect(forgeExecutionRecoveryMessage(failure)).toContain("must match the current Forge settings");
    expect(forgeExecutionRecoveryMessage(failure)).toContain("Resume");
    expect(JSON.stringify(failure)).not.toContain("private contents");
  });

  it.each(["wait", "restore_evidence", "host_reboot"] as const)("explains the effective %s recovery action and service restart limit", recovery => {
    const message = forgeExecutionRecoveryMessage({ occurredAt: new Date().toISOString(), causes: [{ type: "Error" }], truncated: false, recovery });
    expect(message).toContain("Resume");
    expect(message).toContain("Restarting only CloudX");
    if (recovery === "host_reboot") expect(message).toContain("Reboot the host");
  });
});


describe("Retained cleanup diagnostics", () => {
  function failure(code: string, cause?: Error) {
    return forgeExecutionFailure(Object.assign(new Error("private exception", { cause }), { code }), "attempt-1");
  }

  it("retains the first cleanup and later distinct failures without changing their cause relationships", () => {
    const first = failure("EIO", Object.assign(new Error("private cause"), { code: "EPIPE" }));
    const later = failure("EACCES");
    const combined = appendForgeCleanupFailure(first, later);
    expect(combined).toMatchObject({ attemptId: first.attemptId, occurredAt: first.occurredAt, truncated: false, causes: [
      { type: "Error", code: "EIO" },
      { type: "Error", code: "EPIPE", parent: 0, relation: "cause" },
      { type: "Error", code: "EACCES", parent: 0, relation: "cleanup" },
    ] });
    expect(appendForgeCleanupFailure(combined, first)).toEqual(combined);
    expect(appendForgeCleanupFailure(combined, later)).toEqual(combined);
    expect(first.causes[0].parent).toBeUndefined();
    expect(JSON.stringify(combined)).not.toContain("private");
  });

  it("keeps a later independent cleanup distinct from an earlier causal descendant", () => {
    const first = { ...failure("EIO"), causes: [
      { type: "Error" as const, code: "EIO" as const },
      { type: "Error" as const, code: "EACCES" as const, parent: 0, relation: "cause" as const },
    ] };
    const later = { ...first, causes: [{ type: "Error" as const, code: "EACCES" as const }] };
    const combined = appendForgeCleanupFailure(first, later);
    expect(combined.causes).toEqual([...first.causes, { type: "Error", code: "EACCES", parent: 0, relation: "cleanup" }]);
    expect(appendForgeCleanupFailure(combined, later)).toEqual(combined);
    expect(appendForgeCleanupFailure(combined, first)).toEqual(combined);
  });

  it("never replaces existing causes when later failures exceed the bound", () => {
    const first = failure("EIO");
    let retained = first;
    for (const code of ["EACCES", "ENOSPC", "EPERM", "EPIPE", "ENOENT", "EEXIST", "ETIMEDOUT", "ENOTDIR"])
      retained = appendForgeCleanupFailure(retained, failure(code));
    const before = structuredClone(retained);
    const repeated = appendForgeCleanupFailure(retained, failure("ENOENT"));
    expect(retained.truncated).toBe(true);
    expect(retained.causes.length).toBeLessThanOrEqual(MAX_FORGE_EXECUTION_FAILURE_CAUSES);
    expect(retained.causes.some(cause => cause.code === "EIO")).toBe(true);
    expect(retained.occurredAt).toBe(first.occurredAt);
    expect(repeated.causes).toEqual(before.causes);
    expect(appendForgeCleanupFailure(retained, first)).toEqual(retained);
  });

  it("retains truncation even for repeated failures and refuses to mix attempts", () => {
    const first = failure("EIO");
    expect(appendForgeCleanupFailure(first, { ...first, truncated: true }).truncated).toBe(true);
    expect(appendForgeCleanupFailure(first, { ...failure("EACCES"), attemptId: "attempt-2" })).toBe(first);
  });
});

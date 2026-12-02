import { expect, it } from "vitest";

import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError, PluginSessionPreconditionError } from "./index.js";

it("keeps explicit launch and cleanup phases under the session ownership marker", () => {
  const launch = new Error("Launch failed.");
  const cleanup = new Error("First cleanup failed.");
  const failure = new PluginSessionLaunchCleanupError(launch, cleanup, "Ownership remains unresolved.");

  expect(failure).toBeInstanceOf(PluginSessionOwnershipError);
  expect(failure.launchError).toBe(launch);
  expect(failure.cleanupError).toBe(cleanup);
  expect((failure.cause as AggregateError).errors).toEqual([launch, cleanup]);
});

it("retains the first phase failures when another lifecycle owner also fails cleanup", () => {
  const launch = new Error("Launch failed.");
  const firstCleanup = new Error("First cleanup failed.");
  const laterCleanup = new Error("Later cleanup failed.");
  const first = new PluginSessionLaunchCleanupError(launch, firstCleanup, "Preparation cleanup failed.");
  const later = new PluginSessionLaunchCleanupError(first, laterCleanup, "Runtime cleanup also failed.");

  expect(later.launchError).toBe(launch);
  expect(later.cleanupError).toBe(firstCleanup);
  expect((later.cause as AggregateError).errors).toEqual([first, laterCleanup]);
});

it("keeps arbitrary aggregate errors in their declared phase without guessing their meaning", () => {
  const aggregate = new AggregateError([new Error("Unknown first failure."), new Error("Unknown second failure.")]);
  const cleanup = new Error("Known cleanup failure.");
  const failure = new PluginSessionLaunchCleanupError(aggregate, cleanup, "Declared phase boundary.");

  expect(failure.launchError).toBe(aggregate);
  expect(failure.cleanupError).toBe(cleanup);
});

it.each(["claude_bypass_consent", "claude_bypass_disabled", "personality_template_missing"] as const)("carries only the known %s precondition and a fixed message", reason => {
  const failure = new PluginSessionPreconditionError(reason);
  expect(failure.reason).toBe(reason);
  expect(failure.message).toBe("Worker launch requires a configuration change.");
  expect(failure).not.toBeInstanceOf(PluginSessionOwnershipError);
});

import { expect, it } from "vitest";
import { MAX_FORGE_EXECUTION_FAILURE_CAUSES } from "@cloudx/shared";

import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError, PluginSessionPreconditionError } from "./index.js";

it("keeps explicit launch and cleanup phases under the session ownership marker", () => {
  const launch = new Error("Launch failed.");
  const cleanup = new Error("First cleanup failed.");
  const failure = new PluginSessionLaunchCleanupError(launch, cleanup, "Ownership remains unresolved.");

  expect(failure).toBeInstanceOf(PluginSessionOwnershipError);
  expect(failure.launchError).toBe(launch);
  expect(failure.cleanupError).toBe(cleanup);
  expect(failure.cleanupErrors).toEqual([cleanup]);
  expect(failure.cleanupErrorsTruncated).toBe(false);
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
  expect(later.cleanupErrors).toEqual([firstCleanup, laterCleanup]);
  expect(later.cleanupErrorsTruncated).toBe(false);
  expect(first.cleanupErrors).toEqual([firstCleanup]);
  expect((later.cause as AggregateError).errors).toEqual([first, laterCleanup]);
});

it("retains each distinct cleanup object once without changing earlier phase lists", () => {
  const launch = new Error("Launch failed.");
  const firstCleanup = new Error("Cleanup failed.");
  const differentCleanup = new Error("Cleanup failed.");
  const first = new PluginSessionLaunchCleanupError(launch, firstCleanup, "Preparation cleanup failed.");
  const repeated = new PluginSessionLaunchCleanupError(first, firstCleanup, "Preparation cleanup still failed.");
  const later = new PluginSessionLaunchCleanupError(repeated, differentCleanup, "Runtime cleanup failed.");

  expect(repeated.cleanupErrors).toEqual([firstCleanup]);
  expect(later.cleanupErrors).toHaveLength(2);
  expect(later.cleanupErrors[0]).toBe(firstCleanup);
  expect(later.cleanupErrors[1]).toBe(differentCleanup);
  expect(first.cleanupErrors).toEqual([firstCleanup]);
  expect(Object.isFrozen(first.cleanupErrors)).toBe(true);
  expect(Object.isFrozen(later.cleanupErrors)).toBe(true);
});

it("bounds distinct cleanup failures while retaining the primary, first cleanup and truncation", () => {
  const launch = new Error("Launch failed.");
  const cleanups = Array.from({ length: MAX_FORGE_EXECUTION_FAILURE_CAUSES + 2 }, (_, index) => new Error(`Cleanup ${index} failed.`));
  let failure = new PluginSessionLaunchCleanupError(launch, cleanups[0], "Preparation cleanup failed.");
  for (const cleanup of cleanups.slice(1, MAX_FORGE_EXECUTION_FAILURE_CAUSES))
    failure = new PluginSessionLaunchCleanupError(failure, cleanup, "Later cleanup failed.");
  expect(failure.cleanupErrors).toHaveLength(MAX_FORGE_EXECUTION_FAILURE_CAUSES);
  expect(failure.cleanupErrorsTruncated).toBe(false);
  for (const cleanup of cleanups.slice(MAX_FORGE_EXECUTION_FAILURE_CAUSES))
    failure = new PluginSessionLaunchCleanupError(failure, cleanup, "Later cleanup failed.");
  failure = new PluginSessionLaunchCleanupError(failure, cleanups[0], "First cleanup failed again.");

  expect(failure.launchError).toBe(launch);
  expect(failure.cleanupError).toBe(cleanups[0]);
  expect(failure.cleanupErrors).toEqual(cleanups.slice(0, MAX_FORGE_EXECUTION_FAILURE_CAUSES));
  expect(failure.cleanupErrorsTruncated).toBe(true);
});

it("keeps arbitrary aggregate errors in their declared phase without guessing their meaning", () => {
  const aggregate = new AggregateError([new Error("Unknown first failure."), new Error("Unknown second failure.")]);
  const cleanup = new Error("Known cleanup failure.");
  const failure = new PluginSessionLaunchCleanupError(aggregate, cleanup, "Declared phase boundary.");

  expect(failure.launchError).toBe(aggregate);
  expect(failure.cleanupError).toBe(cleanup);
  expect(failure.cleanupErrors).toEqual([cleanup]);
});

it("does not infer additional phases inside an explicitly declared cleanup error", () => {
  const launch = new Error("Launch failed.");
  const nested = new PluginSessionLaunchCleanupError(new Error("Other launch."), new Error("Other cleanup."), "Other lifecycle.");
  const aggregate = new AggregateError([new Error("Unknown failure."), nested]);
  const failure = new PluginSessionLaunchCleanupError(launch, aggregate, "Declared phase boundary.");
  const later = new PluginSessionLaunchCleanupError(failure, nested, "Another explicit cleanup boundary.");

  expect(failure.cleanupErrors).toEqual([aggregate]);
  expect(later.cleanupErrors).toEqual([aggregate, nested]);
  expect(later.launchError).toBe(launch);
  expect(later.cleanupError).toBe(aggregate);
});

it.each(["claude_bypass_consent", "claude_bypass_disabled", "personality_template_missing"] as const)("carries only the known %s precondition and a fixed message", reason => {
  const failure = new PluginSessionPreconditionError(reason);
  expect(failure.reason).toBe(reason);
  expect(failure.message).toBe("Worker launch requires a configuration change.");
  expect(failure).not.toBeInstanceOf(PluginSessionOwnershipError);
});

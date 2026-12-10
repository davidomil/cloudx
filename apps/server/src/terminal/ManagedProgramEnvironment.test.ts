import { expect, it } from "vitest";
import { hasManagedProgramEnvironmentOverrides, isManagedProgramEnvironment } from "./ManagedProgramEnvironment.js";
import * as shared from "../../../../scripts/release/managed-program-environment.mjs";

it("re-exports the same pure functions without a TS policy implementation", () => {
  expect(hasManagedProgramEnvironmentOverrides).toBe(shared.hasManagedProgramEnvironmentOverrides);
  expect(isManagedProgramEnvironment).toBe(shared.isManagedProgramEnvironment);
});

it("retains the complete admitted string map without merging ambient values", () => {
  expect(isManagedProgramEnvironment({ HOME: "/owned/home", PATH: "/explicit", ANTHROPIC_API_KEY: "inert-private-value" })).toBe(true);
  expect(isManagedProgramEnvironment({})).toBe(true);
});

it.each(["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "PYTHONPATH", "PYTHONHOME", "MALLOC_TRACE", "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "GCONV_PATH", "GLIBC_TUNABLES", "LOCPATH"])("keeps the exact original denylist for %s", key => {
  expect(hasManagedProgramEnvironmentOverrides({ [key]: "inert" })).toBe(true);
  expect(isManagedProgramEnvironment({ [key]: "inert" })).toBe(false);
});

it.each(["NODE_OPTIONS_SUFFIX", "NODE_PATH_SUFFIX", "BUN_OPTIONS_SUFFIX", "GCONV_PATH_SUFFIX", "GLIBC_TUNABLES_SUFFIX", "LOCPATH_SUFFIX", "lowercase_python"])("does not silently expand the original denylist to %s", key => {
  expect(hasManagedProgramEnvironmentOverrides({ [key]: "inert" })).toBe(false);
});

it("preserves the original key-only helper semantics for one-shots", () => {
  expect(hasManagedProgramEnvironmentOverrides({ UNSET: undefined })).toBe(false);
  expect(isManagedProgramEnvironment({ UNSET: undefined })).toBe(false);
});

it.each([null, [], { HOME: 1 }, { "BAD=NAME": "inert" }, { HOME: "bad\0value" }])("refuses malformed sealed maps (%#)", value => {
  expect(isManagedProgramEnvironment(value)).toBe(false);
});

it("refuses hidden fields and accessors rather than dropping them during cloning", () => {
  const hidden = Object.defineProperty({}, "LD_PRELOAD", { value: "inert" });
  const accessor = Object.defineProperty({}, "HOME", { enumerable: true, get() { throw Error("Do not evaluate a caller getter"); } });
  expect(isManagedProgramEnvironment(hidden)).toBe(false);
  expect(isManagedProgramEnvironment(accessor)).toBe(false);
});

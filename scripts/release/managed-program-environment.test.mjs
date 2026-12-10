import { expect, it } from "vitest";
import { hasManagedProgramEnvironmentOverrides, isManagedProgramEnvironment } from "./managed-program-environment.mjs";

const originalOverrides = environment => Object.keys(environment).some(key => /^(?:LD_|DYLD_|PYTHON|MALLOC_|NODE_OPTIONS$|NODE_PATH$|BUN_OPTIONS$|GCONV_PATH$|GLIBC_TUNABLES$|LOCPATH$)/u.test(key));

it.each(["LD_PRELOAD", "LD_LIBRARY_PATH", "LD_", "DYLD_INSERT_LIBRARIES", "DYLD_", "PYTHONHOME", "PYTHONPATH", "PYTHON", "MALLOC_TRACE", "MALLOC_",
  "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "GCONV_PATH", "GLIBC_TUNABLES", "LOCPATH"])("retains the exact key-only refusal for %s", name => {
  for (const value of ["inert-private-value", "", undefined]) {
    const environment = { [name]: value };
    expect(hasManagedProgramEnvironmentOverrides(environment)).toBe(originalOverrides(environment));
    expect(isManagedProgramEnvironment(environment)).toBe(false);
  }
});

it.each(["NODE_OPTIONS_SUFFIX", "NODE_PATH_SUFFIX", "BUN_OPTIONS_SUFFIX", "GCONV_PATH_SUFFIX", "GLIBC_TUNABLES_SUFFIX", "LOCPATH_SUFFIX",
  "lowercase_python", "LD", "DYLD", "MALLOC", "HOME", "ANTHROPIC_API_KEY"])("does not broaden the original deny-list to %s", name => {
  const environment = { [name]: "inert-private-value" };
  expect(hasManagedProgramEnvironmentOverrides(environment)).toBe(originalOverrides(environment));
  expect(isManagedProgramEnvironment(environment)).toBe(true);
});

it("keeps one-shot undefined values without admitting them in a sealed complete map", () => {
  expect(hasManagedProgramEnvironmentOverrides({ UNSET: undefined })).toBe(false);
  expect(isManagedProgramEnvironment({ UNSET: undefined })).toBe(false);
  expect(isManagedProgramEnvironment({})).toBe(true);
});

it.each([null, undefined, [], "HOME", 1, Object.create(null), { HOME: 3 }, { "BAD=NAME": "inert" }, { "BAD\0NAME": "inert" }, { HOME: "inert\0value" }])(
  "refuses malformed sealed map %# without changing the key-only contract", value => {
    expect(isManagedProgramEnvironment(value)).toBe(false);
  });

it("rejects hidden, symbolic, inherited and accessor fields without evaluating secret getters", () => {
  const hidden = Object.defineProperty({}, "HOME", { value: "inert" });
  const accessor = Object.defineProperty({}, "HOME", { enumerable: true, get() { throw new Error("The reader must not evaluate this getter."); } });
  const symbolic = { HOME: "/owned", [Symbol("private")]: "inert" };
  for (const environment of [hidden, accessor, symbolic, Object.create({ HOME: "/inherited" })]) expect(isManagedProgramEnvironment(environment)).toBe(false);
});

it("checks the exact serialized byte bound without dropping or hashing secret values", () => {
  const maximum = 2 * 1024 * 1024;
  const environment = { VALUE: "a".repeat(maximum - Buffer.byteLength(JSON.stringify({ VALUE: "" }))) };
  expect(Buffer.byteLength(JSON.stringify(environment))).toBe(maximum);
  expect(isManagedProgramEnvironment(environment)).toBe(true);
  expect(isManagedProgramEnvironment({ VALUE: environment.VALUE + "a" })).toBe(false);
  expect(isManagedProgramEnvironment({ VALUE: "\n".repeat(maximum / 2) })).toBe(false);
});

it("does not merge the ambient process or mutate the original admitted map", () => {
  const environment = Object.freeze({ HOME: "/owned", SOURCE_FIXTURE_SECRET: "inert-private-value", LANG: "日本語" });
  expect(isManagedProgramEnvironment(environment)).toBe(true);
  expect(environment).toEqual({ HOME: "/owned", SOURCE_FIXTURE_SECRET: "inert-private-value", LANG: "日本語" });
});

import { expect, it } from "vitest";
import * as hosts from "./host.mjs";

it("requires the original received host source before reading trust or opening an endpoint", async () => {
  expect(hosts.createManagedReleaseHost).toBeTypeOf("function");
  await expect(hosts.createManagedReleaseHost({ startup: {}, originalAllocation: {} })).rejects.toThrow(/original|received|startup/);
});

it.each(["trustedKeys", "executionProfile", "managerIO", "allowLocalSources"])("does not accept a caller %s as managed authority", async name => {
  expect(hosts.createManagedReleaseHost).toBeTypeOf("function");
  await expect(hosts.createManagedReleaseHost({ startup: {}, originalAllocation: {}, [name]: {} })).rejects.toThrow(/closed|original/);
});

import { expect, it, vi } from "vitest";
import { runtimeBuild } from "./RuntimeBuild.js";
import { buildServer } from "../server.js";

const fixture = vi.hoisted(() => ({
  config: { host: "127.0.0.1", port: 0, dataDir: "/inert" },
  app: { listen: vi.fn().mockResolvedValue(undefined), close: vi.fn() },
  record: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../config.js", () => ({ loadConfig: () => fixture.config }));
vi.mock("../server.js", () => ({ buildServer: vi.fn().mockImplementation(async () => fixture.app) }));
vi.mock("../terminal/TerminalRuntimeReceipt.js", () => ({ recordTerminalRuntime: fixture.record }));
vi.mock("../lifecycle/ProcessShutdownController.js", () => ({
  ProcessShutdownController: class {
    start() {}
    dispose() {}
  },
}));

it("composes the monolithic entry with its actual captured RuntimeBuild evidence", async () => {
  await import("../index.js");
  expect(buildServer).toHaveBeenCalledExactlyOnceWith(fixture.config, undefined, undefined, expect.any(Function));
  const readRuntimeMetadata = vi.mocked(buildServer).mock.calls[0]![3]!;
  expect(readRuntimeMetadata()).toBe(runtimeBuild.identity);
  expect(readRuntimeMetadata()).toBe(runtimeBuild.identity);
  expect(fixture.record).toHaveBeenCalledExactlyOnceWith(fixture.config.dataDir, "web");
  expect(fixture.app.listen).toHaveBeenCalledExactlyOnceWith({ host: fixture.config.host, port: fixture.config.port });
});

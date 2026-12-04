import { beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({
  materialize: vi.fn(),
  verify: vi.fn(),
  remove: vi.fn(),
  record: vi.fn(),
  pin: vi.fn(),
  status: vi.fn(),
}));
vi.mock("../AgentAccountStore.js", () => ({
  AgentAccountStore: class {
    static assertPreparedPlannerExecution(prepared: {
      assertCurrent: () => void;
    }) {
      prepared.assertCurrent();
    }
  },
}));
vi.mock("node:fs/promises", () => ({
  default: {
    mkdir: vi.fn(async () => undefined),
    lstat: vi.fn(async () => ({ isDirectory: () => true, dev: 1, ino: 2 })),
    rm: f.remove,
  },
}));
vi.mock("./ClaudeSettingsService.js", () => ({
  ClaudeSettingsService: class {
    async read() {
      return { launchMode: undefined, autoTrustWorkspace: false, skills: [] };
    }
  },
}));
vi.mock("./ClaudeHomeOverlay.js", () => ({
  claudeOverlayPath: () => "/owned/overlay",
  claudeUserStatePath: () => "/ambient/wrong",
  materializeClaudeHomeOverlay: f.materialize,
}));
vi.mock("./ClaudeManagedExecutable.js", () => ({ pinClaudeExecutable: f.pin }));
vi.mock("./ClaudeNativeSettings.js", () => ({
  verifyClaudeNativeAccount: f.verify,
}));
vi.mock("../AgentLaunchRecords.js", () => ({
  AgentLaunchRecords: class {
    record = f.record;
  },
}));
vi.mock("../agentCli.js", async (original) => ({
  ...(await original<typeof import("../agentCli.js")>()),
  readAgentProviderStatus: f.status,
}));
import { prepareClaudeExecutionLaunch } from "./ClaudeExecutionLaunch.js";
import type { PreparedPlannerExecution } from "../PlannerExecution.js";

function fixture(key: boolean) {
  const accounts = {
    dataDir: "/owned/data",
    resolve: vi.fn(async () => {
      throw Error("must not default");
    }),
    providerHome: vi.fn(() => "/ambient/provider"),
    home: vi.fn(() => "/ambient/account"),
    launchEnv: vi.fn(async () => {
      throw Error("must not reread credentials");
    }),
  };
  const prepared = {
    account: {
      id: "claude-a",
      providerId: "claude",
      kind: key ? "api-key" : "subscription",
    },
    command: "/approved/claude",
    environment: { HOME: "/owned/home", ANTHROPIC_API_KEY: "ambient-wrong" },
    accountEnvironment: key
      ? { ANTHROPIC_API_KEY: "original-fixture-key" }
      : {},
    accountHome: "/owned/credentials/a",
    providerHome: "/owned/policy/a",
    userStatePath: "/owned/native-state/a",
    assertCurrent: vi.fn(),
    dispatch: vi.fn(async () => undefined),
  } as unknown as PreparedPlannerExecution;
  return { accounts, prepared };
}
beforeEach(() => {
  vi.clearAllMocks();
  f.pin.mockResolvedValue(undefined);
  f.status.mockResolvedValue({ version: "2.1.316" });
  f.remove.mockResolvedValue(undefined);
  f.verify.mockResolvedValue(undefined);
  f.record.mockResolvedValue(undefined);
  f.materialize.mockResolvedValue({
    settingsPath: "/owned/settings",
    instructionsPath: "/owned/instructions",
    configurationArgs: [],
    launchPolicy: {},
  });
});
it.each([true, false])(
  "prepares exact selected Claude account/source/policy without default or ambient credential replacement (api key=%s)",
  async (key) => {
    const { accounts, prepared } = fixture(key);
    const launch = await prepareClaudeExecutionLaunch(accounts as never, {
      cwd: "/owned/work",
      preparedPlanner: prepared,
    });
    expect(accounts.resolve).not.toHaveBeenCalled();
    expect(accounts.launchEnv).not.toHaveBeenCalled();
    expect(launch.accountId).toBe("claude-a");
    expect(launch.env.ANTHROPIC_API_KEY).toBe(
      key ? "original-fixture-key" : undefined,
    );
    expect(f.materialize).toHaveBeenCalledWith(
      expect.objectContaining({
        accountHome: "/owned/credentials/a",
        providerHome: "/owned/policy/a",
        userStatePath: "/owned/native-state/a",
      }),
    );
    expect(f.verify.mock.calls[0]![0]).toMatchObject({
      command: "/approved/claude",
    });
    await launch.dispose();
  },
);
it("preserves both the original preparation failure and rejected cleanup", async () => {
  const primary = new Error("original verification failed"),
    cleanup = new Error("original cleanup failed");
  f.verify.mockRejectedValue(primary);
  f.remove.mockRejectedValue(cleanup);
  const { accounts, prepared } = fixture(true);
  const error = await prepareClaudeExecutionLaunch(accounts as never, {
    cwd: "/owned/work",
    preparedPlanner: prepared,
  }).catch((error) => error);
  expect(error.launchError).toBe(primary);
  expect(error.cleanupError).toBe(cleanup);
});

it.each(["pin", "status"])(
  "revocation during %s refuses all later preparation and useful input",
  async (stage) => {
    const { accounts, prepared } = fixture(true);
    let current = true;
    vi.mocked(prepared.assertCurrent).mockImplementation(() => {
      if (!current) throw new Error("revoked");
    });
    (stage === "pin" ? f.pin : f.status).mockImplementation(async () => {
      current = false;
      return { version: "2.1.316" };
    });
    await expect(
      prepareClaudeExecutionLaunch(accounts as never, {
        cwd: "/owned/work",
        preparedPlanner: prepared,
      }),
    ).rejects.toThrow("revoked");
    expect(f.materialize).not.toHaveBeenCalled();
    expect(f.verify).not.toHaveBeenCalled();
    expect(f.record).not.toHaveBeenCalled();
    if (stage === "pin") expect(f.status).not.toHaveBeenCalled();
  },
);

it("refuses executable changes before a native status probe", async () => {
  const { accounts, prepared } = fixture(true);
  f.pin.mockImplementation(async (env) => {
    env.CLOUDX_CLAUDE_BIN = "/foreign/claude";
  });
  await expect(
    prepareClaudeExecutionLaunch(accounts as never, {
      cwd: "/owned/work",
      preparedPlanner: prepared,
    }),
  ).rejects.toThrow(/executable changed/);
  expect(f.status).not.toHaveBeenCalled();
  expect(f.materialize).not.toHaveBeenCalled();
  expect(f.verify).not.toHaveBeenCalled();
});

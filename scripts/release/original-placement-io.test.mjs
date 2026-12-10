import { afterEach, beforeEach, expect, it, vi } from "vitest";

const source = vi.hoisted(() => ({
  execFile: vi.fn(),
  lstat: vi.fn(),
  realpath: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original()),
  execFile: source.execFile,
}));
vi.mock("node:fs/promises", async (original) => ({
  default: {
    ...(await original()).default,
    lstat: source.lstat,
    realpath: source.realpath,
  },
}));

import { originalPlacementIO } from "./original-placement-io.mjs";

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(process, "geteuid").mockReturnValue(1000);
  source.realpath.mockImplementation(async (file) => file);
  source.lstat.mockImplementation(async (file) => ({
    uid: 1000,
    mode: 0o40700,
    isDirectory: () => file === "/run/user/1000",
    isSocket: () => file === "/run/user/1000/bus",
  }));
  source.execFile.mockImplementation((_file, _args, _options, callback) =>
    callback(null, "observed"),
  );
});
afterEach(() => vi.restoreAllMocks());

it("connects only to the current user's private bus with a closed environment", async () => {
  vi.stubEnv("XDG_RUNTIME_DIR", "/foreign/runtime");
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/foreign/bus");
  try {
    await expect(
      originalPlacementIO.exec("/usr/bin/systemctl", ["--user", "show"]),
    ).resolves.toBe("observed");
    expect(source.execFile).toHaveBeenCalledWith(
      "/usr/bin/systemctl",
      ["--user", "show"],
      {
        timeout: 10_000,
        maxBuffer: 256 * 1024,
        env: {
          PATH: "/usr/bin:/bin",
          LANG: "C",
          SYSTEMD_PAGER: "cat",
          XDG_RUNTIME_DIR: "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        },
      },
      expect.any(Function),
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps root placement on the system bus without user bus inheritance", async () => {
  process.geteuid.mockReturnValue(0);
  await expect(
    originalPlacementIO.exec("/usr/bin/systemctl", ["--system", "show"]),
  ).resolves.toBe("observed");
  expect(source.lstat).not.toHaveBeenCalled();
  expect(source.execFile.mock.calls[0][2].env).toEqual({
    PATH: "/usr/bin:/bin",
    LANG: "C",
    SYSTEMD_PAGER: "cat",
  });
});

it.each([
  ["foreign directory", { uid: 1001 }],
  ["public directory", { mode: 0o40755 }],
  ["non-directory runtime", { isDirectory: () => false }],
])("refuses a %s before contacting a manager", async (_name, changed) => {
  const original = source.lstat.getMockImplementation();
  source.lstat.mockImplementation(async (file) => ({
    ...(await original(file)),
    ...(file === "/run/user/1000" ? changed : {}),
  }));
  await expect(
    originalPlacementIO.exec("/usr/bin/systemctl", ["--user", "show"]),
  ).rejects.toThrow(/private runtime directory and bus socket/);
  expect(source.execFile).not.toHaveBeenCalled();
});

it.each([
  ["foreign socket", { uid: 1001 }],
  ["non-socket bus", { isSocket: () => false }],
])("refuses a %s before contacting a manager", async (_name, changed) => {
  const original = source.lstat.getMockImplementation();
  source.lstat.mockImplementation(async (file) => ({
    ...(await original(file)),
    ...(file.endsWith("/bus") ? changed : {}),
  }));
  await expect(
    originalPlacementIO.exec("/usr/bin/busctl", ["--user", "call"]),
  ).rejects.toThrow(/private runtime directory and bus socket/);
  expect(source.execFile).not.toHaveBeenCalled();
});

it("refuses a redirected runtime path before contacting a manager", async () => {
  source.realpath.mockResolvedValue("/foreign/runtime");
  await expect(
    originalPlacementIO.exec("/usr/bin/busctl", ["--user", "call"]),
  ).rejects.toThrow(/private runtime directory and bus socket/);
  expect(source.execFile).not.toHaveBeenCalled();
});

it("preserves a missing runtime or bus error without a system-manager retry", async () => {
  const failure = Object.assign(new Error("missing bus"), { code: "ENOENT" });
  source.lstat.mockRejectedValue(failure);
  await expect(
    originalPlacementIO.exec("/usr/bin/systemctl", ["--user", "show"]),
  ).rejects.toBe(failure);
  expect(source.execFile).not.toHaveBeenCalled();
});

it("preserves the bounded command's failure without another dispatch", async () => {
  const failure = new Error("manager unavailable");
  source.execFile.mockImplementation((_file, _args, _options, callback) =>
    callback(failure),
  );
  await expect(
    originalPlacementIO.exec("/usr/bin/systemctl", ["--user", "show"]),
  ).rejects.toBe(failure);
  expect(source.execFile).toHaveBeenCalledTimes(1);
});

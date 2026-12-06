import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InstallerRunner,
  parseArgs,
  ubuntuBootstrapPlan,
} from "./install-cloudx.mjs";
import { SERVICE_NAMES } from "./install-update.mjs";
import {
  SettingsUpdater,
  UPDATE_TIMEOUT_MS,
  UPDATE_UNIT,
  processBelongsToService,
} from "./settings-update.mjs";

const TARGET_COMMIT = "b".repeat(40);
const temporary = [];

it("reports the Forge worker before staging an update and lets a recovered worker retry", () => {
  const f = installation();
  const stateFile = path.join(f.options.dataDir, `plugin-data/forge-${createHash("sha256").update("forge").digest("hex")}.json`);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const worker = { id: "worker-149", kind: "issue", number: 129, changeNumber: 131, status: "completed", mergeAttempted: true };
  fs.writeFileSync(stateFile, JSON.stringify([worker]));
  const forgeBlocker = { kind: "forge", workerId: worker.id, issueNumber: 129, changeNumber: 131,
    message: expect.stringContaining("active or has unresolved work"), recoveryAction: expect.stringContaining("Stop or recover") };
  expect(f.updater.status()).toMatchObject({ available: true, forgeBlocker });
  expect(f.updater.start(TARGET_COMMIT)).toMatchObject({ available: true, forgeBlocker });
  expect(f.calls.some(([command]) => command === "systemd-run")).toBe(false);
  expect(f.host.staged).toEqual([]);
  fs.writeFileSync(stateFile, JSON.stringify([{ ...worker, mergeAttempted: undefined }]));
  expect(f.updater.start(TARGET_COMMIT)).toMatchObject({ available: true, run: { state: "running" } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  temporary.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

function installation({ home, checkout = "checkout" } = {}) {
  if (!home) {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cloudx-settings-update-"));
    temporary.push(home);
  }
  const repoRoot = path.join(home, checkout);
  vi.stubEnv("XDG_RUNTIME_DIR", path.join(home, "runtime"));
  const dataDir = path.join(repoRoot, ".cloudx");
  const systemdDir = path.join(home, ".config/systemd/user");
  const envPath = path.join(home, ".config/cloudx/cloudx.env");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(systemdDir, { recursive: true });
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, `CLOUDX_DATA_DIR=${dataDir}\n`);
  SERVICE_NAMES.forEach((name) =>
    fs.writeFileSync(path.join(systemdDir, name), "installed unit\n"),
  );
  const calls = [];
  const host = {
    unit: { LoadState: "not-found", ActiveState: "inactive" },
    now: new Date("2026-09-15T12:00:00.000Z"),
    dirty: false,
    sudo: true,
    launch: true,
    runtime: { requiresInterruption: false, reasons: [], blockers: [], services: [], stopServices: [] },
    staged: [],
    coordinator(args) { completeCoordinator(args.at(-1), host.now); },
  };
  const options = {
    repoRoot,
    home,
    dataDir,
    serverPid: 456,
    now: () => host.now,
    runtimeInspector: () => host.runtime,
    stageCoordinator: record => {
      const coordinator = path.join(home, ".local/state/cloudx/settings-update", record.run.id, "fixture-coordinator");
      const source = "export {};\n";
      fs.mkdirSync(path.join(coordinator, "scripts"), { recursive: true });
      const manifest = ["settings-update.mjs", "managed-update.mjs"].map(name => {
        const relative = `scripts/${name}`;
        fs.writeFileSync(path.join(coordinator, relative), source, { mode: 0o600 });
        return { path: relative, type: "file", mode: 0o600, size: Buffer.byteLength(source), sha256: createHash("sha256").update(source).digest("hex") };
      });
      fs.writeFileSync(path.join(coordinator, "bundle.json"), JSON.stringify(manifest));
      host.staged.push(coordinator);
      return coordinator;
    },
    readCgroup: (pid) =>
      pid === process.pid
        ? "0::/user.slice/cloudx-settings-update.service\n"
        : "0::/user.slice/cloudx.service\n",
    commands: {
      inspect(command, args, commandOptions) {
        calls.push([command, args, commandOptions]);
        if (command === "systemctl") {
          const name = args[2];
          const state =
            name === UPDATE_UNIT
              ? host.unit
              : {
                  Id: name,
                  LoadState: fs.existsSync(path.join(systemdDir, name)) ? "loaded" : "not-found",
                  WorkingDirectory: repoRoot,
                  EnvironmentFiles: `${envPath} (ignore_errors=no)`,
                  FragmentPath: path.join(systemdDir, name),
                  NeedDaemonReload: "no",
                  DropInPaths: "",
                  ActiveState: "active",
                  MainPID: "123",
                  ControlGroup: "/user.slice/cloudx.service",
                  ...host.service,
                  ...host.services?.[name],
                };
          return Object.entries(state)
            .map(([key, value]) => `${key}=${value}`)
            .join("\n");
        }
        if (command === "sudo") {
          if (!host.sudo) throw new Error("sensitive command output");
          return "";
        }
        if (command === "git") {
          if (args[0] === "status") return host.dirty ? " M source.ts" : "";
          if (args.includes("--show-toplevel")) return repoRoot;
          if (args.includes("HEAD")) return "a".repeat(40);
          throw new Error("Unexpected mutating Git command");
        }
        if (command === "systemd-run") {
          if (typeof host.launch === "function") return host.launch(args);
          if (!host.launch) throw new Error("secret host failure");
          host.unit = {
            LoadState: "loaded",
            ActiveState: "active",
            Description: args
              .find((arg) => arg.startsWith("--description="))
              .slice(14),
            ControlGroup: "/user.slice/cloudx-settings-update.service",
          };
          return "";
        }
        if (command === process.execPath)
          return host.coordinator(args, commandOptions);
        throw new Error(`Unexpected command: ${command}`);
      },
    },
  };
  return {
    updater: new SettingsUpdater(options),
    options,
    host,
    calls,
    repoRoot,
    home,
    systemdDir,
    envPath,
  };
}

describe("installed Settings updater", () => {
  it("keeps Settings update preflight available with terminal memory properties", () => {
    const f = installation();
    expect(f.updater.preflight()).toBeUndefined();
    vi.stubEnv("XDG_CONFIG_HOME", path.join(f.home, ".config"));
    vi.stubEnv("XDG_RUNTIME_DIR", path.join(f.home, "runtime"));
    const files = [["MemoryHigh", "59055800320"], ["MemoryMax", "68719476736"]].map(([property, value]) => {
      const file = path.join(f.home, ".config/systemd/user.control/cloudx-terminal.service.d", `50-${property}.conf`);
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `[Service]\n${property}=${value}\n`);
      return file;
    });
    f.host.services = { "cloudx-terminal.service": { DropInPaths: files.join(" ") } };
    expect(f.updater.preflight()).toBeUndefined();
    expect(f.updater.status()).toEqual({ available: true });
    expect(f.updater.start(TARGET_COMMIT)).toMatchObject({ available: true, run: { state: "running" } });
  });

  it("disables Settings update preflight for an execution-changing terminal drop-in", () => {
    const f = installation();
    vi.stubEnv("XDG_CONFIG_HOME", path.join(f.home, ".config"));
    vi.stubEnv("XDG_RUNTIME_DIR", path.join(f.home, "runtime"));
    const file = path.join(f.systemdDir, "cloudx-terminal.service.d/override.conf");
    fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, "[Service]\nMemoryHigh=24G\nExecStart=/another/broker\n");
    f.host.services = { "cloudx-terminal.service": { DropInPaths: file } };
    expect(f.updater.preflight()).toContain("standard installed");
    expect(f.updater.start(TARGET_COMMIT)).toMatchObject({ available: false });
    expect(f.calls.some(([command]) => command === "systemd-run")).toBe(false);
  });

  it("remeasures capacity without advancing a saved failed run or changing its target", () => {
    const { updater, host, calls } = installation();
    const started = updater.start(TARGET_COMMIT);
    const saved = updater.read(started.run.id);
    saved.transition = { capacity: { stage: 'build-staging', checkedAt: new Date().toISOString(), filesystems: [] } };
    saved.run = { ...saved.run, state: 'failed', resumable: true, component: 'capacity', cause: 'Insufficient space' };
    updater.save(saved);
    host.unit = { LoadState: 'not-found', ActiveState: 'inactive' };
    calls.length = 0;
    let available = 0;
    updater.capacityHost = () => ({ preflightCapacity(record, stage) {
      expect(stage).toBe('build-staging');
      record.run.capacity = { stage, checkedAt: new Date().toISOString(), filesystems: [] };
      if (!available) throw new Error('Still needs 12.70 GiB');
      record.run.message = 'Capacity checked';
    } });
    expect(updater.reassessCapacity(TARGET_COMMIT, saved.run.id).run).toMatchObject({ id: saved.run.id, state: 'failed', resumable: true, cause: 'Still needs 12.70 GiB' });
    available = 1;
    const reassessed = updater.reassessCapacity(TARGET_COMMIT, saved.run.id);
    expect(reassessed.run).toMatchObject({ id: saved.run.id, targetCommit: TARGET_COMMIT, state: 'failed', resumable: true });
    expect(reassessed.run.cause).toBeUndefined();
    expect(updater.read(saved.run.id)).toEqual(saved);
    expect(calls.some(([command]) => command === 'systemd-run')).toBe(false);
    expect(() => updater.reassessCapacity('a'.repeat(40), saved.run.id)).toThrow('saved update changed');
  });

  it('rejects a capacity snapshot when an external update resumes during the scan without overwriting its journal', () => {
    const { updater, host } = installation();
    const started = updater.start(TARGET_COMMIT);
    const saved = updater.read(started.run.id);
    saved.run = { ...saved.run, state: 'failed', resumable: true };
    updater.save(saved);
    host.unit = { LoadState: 'not-found', ActiveState: 'inactive' };
    updater.capacityHost = options => ({ preflightCapacity(record) {
      const external = updater.read(saved.run.id);
      external.run = { ...external.run, state: 'running', resumable: false, message: 'External CLI resumed the update' };
      updater.save(external);
      host.unit = { LoadState: 'loaded', ActiveState: 'active', Description: `CloudX Settings update ${saved.run.id}` };
      record.run.message = 'Scan finished';
      options.save(record);
    } });
    expect(() => updater.reassessCapacity(TARGET_COMMIT, saved.run.id)).toThrow('changed during capacity reassessment');
    expect(updater.read(saved.run.id).run).toMatchObject({ state: 'running', resumable: false, message: 'External CLI resumed the update' });
  });

  it("stages a no-start update without interruption consent and requires consent to activate its prepared run", () => {
    const { updater, host, calls } = installation();
    host.runtime.requiresInterruption = true;
    const started = updater.start(TARGET_COMMIT, { noStart: true });
    expect(started.run).toMatchObject({ state: "running", message: expect.stringContaining("without activating") });
    expect(updater.read(started.run.id)).toMatchObject({ noStart: true, confirmInterruption: false });
    host.coordinator = args => completeCoordinator(args.at(-1), host.now, { state: "prepared", phase: "prepared", resumable: true });
    expect(updater.run(started.run.id).state).toBe("prepared");
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    calls.length = 0;
    expect(updater.start(TARGET_COMMIT, { resumeRunId: started.run.id })).toMatchObject({ confirmation: { targetCommit: TARGET_COMMIT } });
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
    expect(updater.start(TARGET_COMMIT, { resumeRunId: started.run.id, confirmInterruption: true }).run.state).toBe("running");
    expect(updater.read(started.run.id)).toMatchObject({ noStart: false, confirmInterruption: true });
  });

  it("rejects no-start resume before launching restoration of an interrupted installation", () => {
    const { updater, host, calls } = installation();
    const started = updater.start(TARGET_COMMIT);
    const saved = updater.read(started.run.id);
    saved.transition = { mutating: true };
    saved.run = { ...saved.run, state: "failed", resumable: true };
    updater.save(saved);
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    calls.length = 0;
    expect(() => updater.start(TARGET_COMMIT, { resumeRunId: saved.run.id, noStart: true })).toThrow("restoration is pending");
    expect(calls).toEqual([]);
    expect(updater.read(saved.run.id)).toEqual(saved);
  });

  it("retains no-start when resume itself discovers an interrupted preparation coordinator", () => {
    const { updater, host } = installation();
    const started = updater.start(TARGET_COMMIT, { noStart: true });
    expect(updater.read(started.run.id).run.state).toBe("running");
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    host.now = new Date(host.now.getTime() + 60000);
    expect(updater.start(TARGET_COMMIT, { resumeRunId: started.run.id }).run.state).toBe("running");
    expect(updater.read(started.run.id).noStart).toBe(true);
  });

  it.each([undefined, "", "main", "a".repeat(39), "A".repeat(40), "--upload-pack=other"])(
    "rejects invalid target %j before inspecting or starting host services",
    (targetCommit) => {
      const { updater, calls } = installation();
      expect(() => updater.start(targetCommit)).toThrow("commit SHA");
      expect(calls).toEqual([]);
      expect(fs.existsSync(updater.stateDir)).toBe(false);
    },
  );

  it("persists the selected commit for the detached worker and rejects a corrupted target", () => {
    const { updater, calls } = installation();
    const started = updater.start(TARGET_COMMIT);
    const record = updater.read(started.run.id);
    expect(record.targetCommit).toBe(TARGET_COMMIT);
    updater.save({ ...record, targetCommit: "main" });
    expect(() => updater.run(started.run.id)).toThrow("commit SHA");
    expect(calls.some(([command]) => command === process.execPath)).toBe(false);
  });

  it("recognizes the Node child of the standard npm service without requiring MainPID equality", () => {
    const fixture = installation();
    expect(fixture.updater.status()).toEqual({ available: true });
    expect(fixture.calls.every(([command]) => command === "systemctl")).toBe(true);
    expect(fixture.calls.some(([command]) => command === "git")).toBe(false);
  });

  it.each([
    ["other checkout", { WorkingDirectory: "/tmp" }, "belongs to another checkout"],
    [
      "custom environment",
      { EnvironmentFiles: "/tmp/custom.env (ignore_errors=no)" },
      "does not match the standard Cloudx unit and environment file",
    ],
    ["custom unit", { FragmentPath: "/tmp/custom.service" }, "does not match the standard Cloudx unit and environment file"],
    ["drop-ins", { DropInPaths: "/tmp/custom.conf" }, "does not match the standard Cloudx unit and environment file"],
    ["unloaded unit", { LoadState: "not-found" }, "must be an existing, loaded user service"],
    ["unconfirmed unit", { NeedDaemonReload: "yes" }, "has an unconfirmed service definition"],
    ["different cgroup", { ControlGroup: "/user.slice/other.service" }, "standard installed"],
    ["inactive web service", { ActiveState: "inactive" }, "standard installed"],
  ])("disables %s without launching anything", (_name, service, reason) => {
    const { updater, host, calls } = installation();
    host.service = service;
    expect(updater.start(TARGET_COMMIT)).toMatchObject({
      available: false,
      unavailableReason: expect.stringContaining(reason),
    });
    expect(calls.every(([command]) => command === "systemctl")).toBe(true);
  });

  it("does not disclose untrusted service properties in a known checkout refusal", () => {
    const { updater, host, calls } = installation();
    host.service = { WorkingDirectory: "/private/SECRET_TOKEN=private\nprivate command output" };
    const status = updater.start(TARGET_COMMIT);
    expect(status).toMatchObject({ available: false, unavailableReason: expect.stringContaining("cloudx-asr.service belongs to another checkout.") });
    expect(JSON.stringify(status)).not.toMatch(/SECRET_TOKEN|private/);
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
    expect(host.staged).toEqual([]);
  });

  it("reports a missing saved configuration without disclosing its private path", () => {
    const { updater, envPath, calls, host } = installation();
    fs.unlinkSync(envPath);
    const status = updater.start(TARGET_COMMIT);
    expect(status).toMatchObject({ available: false, unavailableReason: expect.stringContaining("Saved Cloudx configuration is missing.") });
    expect(status.unavailableReason).not.toContain(envPath);
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
    expect(host.staged).toEqual([]);
  });

  it("bounds a custom service refusal without echoing its selected name", () => {
    const { options, host } = installation();
    const service = `${"a".repeat(1000)}.service`;
    host.service = { LoadState: "loaded", NeedDaemonReload: "yes" };
    const updater = new SettingsUpdater({ ...options, service, port: 3443 });
    expect(updater.preflight()).toBe("The selected user service has an unconfirmed service definition. Run systemctl --user daemon-reload and inspect the service before updating.");
  });

  it("allows a missing terminal unit while rejecting a mismatched persisted data directory", () => {
    const first = installation();
    fs.rmSync(path.join(first.systemdDir, "cloudx-terminal.service"));
    expect(first.updater.status().available).toBe(true);
    const second = installation();
    second.updater.dataDir = second.home;
    expect(second.updater.status().available).toBe(false);
  });

  it("provides a useful manual-checkout explanation when user systemd is unavailable", () => {
    const fixture = installation();
    fs.rmSync(fixture.systemdDir, { recursive: true });
    fixture.updater.commands = {
      inspect() {
        throw new Error("No user bus");
      },
    };
    expect(fixture.updater.status()).toMatchObject({
      available: false,
      unavailableReason: expect.stringContaining(
        "development or custom services",
      ),
    });
  });

  it("does not require sudo for an already installed managed update", () => {
    const { updater, host, calls } = installation();
    host.sudo = false;
    expect(updater.start(TARGET_COMMIT)).toMatchObject({ available: true, run: { state: "running" } });
    expect(calls.some(([command]) => command === "sudo")).toBe(false);
  });

  it("hands local work to the coordinator without fetching or changing the checkout in the request", () => {
    const fixture = installation();
    fixture.host.dirty = true;
    expect(fixture.updater.start(TARGET_COMMIT)).toMatchObject({ available: true, run: { state: "running" } });
    expect(fixture.calls.some(([command]) => command === "git")).toBe(false);
    expect(fixture.calls.some(([command]) => command === "systemd-run")).toBe(true);
  });

  it("launches an independent bounded service and reconnects to the same durable run", () => {
    const { updater, options, calls, repoRoot } = installation();
    const first = updater.start(TARGET_COMMIT);
    expect(first).toMatchObject({ available: true, run: { state: "running" } });
    const restartedServer = new SettingsUpdater({ ...options, serverPid: 789 });
    expect(restartedServer.start(TARGET_COMMIT)).toEqual(first);
    const launches = calls.filter(([command]) => command === "systemd-run");
    expect(launches).toHaveLength(1);
    expect(launches[0][1]).toEqual(
      expect.arrayContaining([
        "--user",
        "--collect",
        "--property=Type=exec",
        `--unit=${UPDATE_UNIT}`,
        `--property=RuntimeMaxSec=${UPDATE_TIMEOUT_MS / 1000}`,
        "--property=KillMode=control-group",
        `--property=WorkingDirectory=${updater.read(first.run.id).coordinator}`,
        path.join(updater.read(first.run.id).coordinator, "scripts/settings-update.mjs"),
        "run",
        first.run.id,
      ]),
    );
    expect(path.relative(repoRoot, updater.stateDir).startsWith("..")).toBe(
      true,
    );
    expect(fs.statSync(updater.recordPath(first.run.id)).mode & 0o777).toBe(
      0o600,
    );
    expect(
      calls.some(
        ([command, args]) =>
          command === "systemctl" && args.includes("restart"),
      ),
    ).toBe(false);
  });

  it("persists launch failure without exposing command output", () => {
    const { updater, host } = installation();
    host.launch = false;
    const started = updater.start(TARGET_COMMIT);
    expect(started.run).toMatchObject({
      state: "failed",
      finishedAt: host.now.toISOString(),
    });
    expect(updater.status().run).toEqual(started.run);
    expect(JSON.stringify(started)).not.toContain("secret");
  });

  it.each(["succeeded", "failed"])(
    "updates a reinstalled checkout after a %s update under the same home",
    (state) => {
      const previous = installation();
      const started = previous.updater.start(TARGET_COMMIT);
      if (state === "failed")
        previous.host.coordinator = () => {
          throw new Error("Installer failed");
        };
      const completed = previous.updater.run(started.run.id);
      expect(completed.state).toBe(state);
      fs.rmSync(previous.repoRoot, { recursive: true });

      const current = installation({
        home: previous.home,
        checkout: "reinstalled",
      });
      expect(current.updater.preflight()).toBeUndefined();
      expect(current.updater.status()).toEqual({ available: true });
      const next = current.updater.start(TARGET_COMMIT);
      expect(next).toMatchObject({
        available: true,
        run: { state: "running" },
      });
      expect(next.run.id).not.toBe(completed.id);
      expect(current.updater.status()).toEqual(next);
      expect(current.updater.run(next.run.id).state).toBe("succeeded");
      current.host.unit = { LoadState: "not-found", ActiveState: "inactive" };
      expect(new SettingsUpdater(current.options).status().run).toMatchObject({
        id: next.run.id,
        state: "succeeded",
      });
      expect(previous.updater.read(completed.id).run).toEqual(completed);
    },
  );

  it("ignores a failed launch attempt from the former checkout after reinstalling", () => {
    const previous = installation();
    const completed = previous.updater.start(TARGET_COMMIT);
    previous.updater.run(completed.run.id);
    previous.host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    previous.host.launch = false;
    const failed = previous.updater.start(TARGET_COMMIT);
    expect(failed.run.state).toBe("failed");
    expect(previous.updater.pointer("latest").id).toBe(completed.run.id);
    expect(previous.updater.pointer("attempt").id).toBe(failed.run.id);

    const current = installation({
      home: previous.home,
      checkout: "reinstalled",
    });
    expect(current.updater.status()).toEqual({ available: true });
    const next = current.updater.start(TARGET_COMMIT);
    expect(next.run.state).toBe("running");
    expect(next.run.id).not.toBe(failed.run.id);
    expect(current.updater.status()).toEqual(next);
    expect(previous.updater.read(failed.run.id).run).toEqual(failed.run);
  });

  it.each([
    { state: "running", service: "active" },
    { state: "succeeded", service: "active" },
    { state: "running", service: "inactive" },
  ])(
    "blocks another checkout with a $state record and an $service update service",
    ({ state, service }) => {
      const previous = installation();
      const started = previous.updater.start(TARGET_COMMIT);
      if (state === "succeeded") previous.updater.run(started.run.id);
      const recordPath = previous.updater.recordPath(started.run.id);
      const saved = fs.readFileSync(recordPath, "utf8");

      const current = installation({
        home: previous.home,
        checkout: "reinstalled",
      });
      current.host.unit = { ...previous.host.unit, ActiveState: service };
      expect(current.updater.preflight()).toBeUndefined();
      expect(() => current.updater.status()).toThrow(
        "Invalid stored update status",
      );
      expect(() => current.updater.start(TARGET_COMMIT)).toThrow(
        "Invalid stored update status",
      );
      expect(() => current.updater.run(started.run.id)).toThrow(
        "Invalid stored update status",
      );
      expect(current.calls.some(([command]) => command === "systemd-run")).toBe(
        false,
      );
      expect(fs.readFileSync(recordPath, "utf8")).toBe(saved);
    },
  );

  it("returns the winning run if another start wins the fixed-unit launch race", () => {
    const { updater, options, host } = installation();
    const first = updater.start(TARGET_COMMIT);
    const active = host.unit;
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    updater.finish(updater.read(first.run.id), "failed", "Test stale state");
    host.launch = () => {
      host.unit = active;
      const winner = updater.read(first.run.id);
      winner.run.state = "running";
      updater.save(winner);
      throw new Error("Unit already exists");
    };
    expect(new SettingsUpdater(options).start(TARGET_COMMIT).run.id).toBe(first.run.id);
  });

  it("rejects another modern start while the winning launch owns the operation lock", () => {
    const { updater, options, host } = installation();
    host.launch = (args) => {
      expect(() => new SettingsUpdater(options).start(TARGET_COMMIT)).toThrow("operation is in progress");
      host.unit = { LoadState: "loaded", ActiveState: "active", Description: `CloudX Settings update ${args.at(-1)}`,
        ControlGroup: "/user.slice/cloudx-settings-update.service" };
      return "";
    };
    expect(updater.start(TARGET_COMMIT).run.state).toBe("running");
  });

  it("keeps the winner after it completes while a concurrent launch fails", () => {
    const { updater, options, host } = installation();
    let winnerId;
    let loser;
    host.launch = (args) => {
      if (winnerId) {
        updater.run(winnerId);
        host.unit = { LoadState: "not-found", ActiveState: "inactive" };
        throw new Error("Unit was already loaded when submitted");
      }
      winnerId = args.at(-1);
      host.unit = {
        LoadState: "loaded",
        ActiveState: "active",
        Description: `CloudX Settings update ${winnerId}`,
        ControlGroup: "/user.slice/cloudx-settings-update.service",
      };
      const concurrent = new SettingsUpdater(options);
      concurrent.status = () => {
        updater.publish(updater.read(winnerId));
        return { available: true };
      };
      const inspectUnit = concurrent.unit.bind(concurrent);
      let inspections = 0;
      concurrent.unit = () =>
        inspections++ === 0 ? { running: false } : inspectUnit();
      // A retained older launcher does not participate in the newer operation lock.
      loser = concurrent.startLocked(TARGET_COMMIT);
      return "";
    };
    expect(updater.start(TARGET_COMMIT).run).toMatchObject({
      id: winnerId,
      state: "succeeded",
    });
    expect(loser.run.state).toBe("failed");
    expect(new SettingsUpdater(options).status().run).toMatchObject({
      id: winnerId,
      state: "succeeded",
    });
  });

  it.each([false, true])(
    "preserves an accepted job when the launch reply is lost, completed=%s",
    (completed) => {
      const { updater, host } = installation();
      host.launch = (args) => {
        const id = args.at(-1);
        host.unit = {
          LoadState: "loaded",
          ActiveState: "active",
          Description: `CloudX Settings update ${id}`,
          ControlGroup: "/user.slice/cloudx-settings-update.service",
        };
        if (completed) {
          updater.run(id);
          host.unit = { LoadState: "not-found", ActiveState: "inactive" };
        }
        throw new Error("Timed out waiting for launch acknowledgement");
      };
      expect(updater.start(TARGET_COMMIT).run.state).toBe(
        completed ? "succeeded" : "running",
      );
    },
  );

  it("reconciles an interrupted job after the launch grace period", () => {
    const { updater, host, options } = installation();
    const started = updater.start(TARGET_COMMIT);
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    expect(updater.status().run.state).toBe("running");
    host.now = new Date(host.now.getTime() + 30000);
    expect(new SettingsUpdater(options).status().run).toMatchObject({
      id: started.run.id,
      state: "failed",
      message: expect.stringContaining("interrupted"),
    });
  });

  it.each([true, false])(
    "reports coordinator success=%s from durable state after the bounded child exits",
    succeeds => {
      const { updater, host, calls } = installation();
      const started = updater.start(TARGET_COMMIT);
      const staged = updater.read(started.run.id).coordinator;
      host.coordinator = (args, options) => {
        expect(updater.status().run.state).toBe("running");
        expect(args).toEqual([path.join(staged, "scripts/managed-update.mjs"), updater.recordPath(started.run.id)]);
        expect(options.cwd).toBe(staged);
        expect(options.timeout).toBeLessThan(UPDATE_TIMEOUT_MS);
        expect(options.stdio[0]).toBe("ignore");
        if (!succeeds) throw new Error("secret coordinator details");
        completeCoordinator(args.at(-1), host.now);
        return "";
      };
      const completed = updater.run(started.run.id);
      expect(completed.state).toBe(succeeds ? "succeeded" : "failed");
      expect(completed.finishedAt).toBe(host.now.toISOString());
      expect(updater.status().run).toEqual(completed);
      expect(JSON.stringify(completed)).not.toContain("secret");
      expect(calls.filter(([command]) => command === process.execPath)).toHaveLength(1);
      expect(fs.statSync(path.join(updater.stateDir, `${started.run.id}.log`)).mode & 0o777).toBe(0o600);
    },
  );

  it("does not report success from a zero exit status without a durable verified result", () => {
    const { updater, host } = installation();
    const started = updater.start(TARGET_COMMIT);
    host.coordinator = () => "";
    expect(updater.run(started.run.id)).toMatchObject({ state: "failed", resumable: true, message: expect.stringContaining("interrupted") });
  });

  it("retains the coordinator's actionable failure after a nonzero exit", () => {
    const { updater, host } = installation();
    const started = updater.start(TARGET_COMMIT);
    host.coordinator = args => {
      completeCoordinator(args.at(-1), host.now, { state: "failed", phase: "restore", component: "documentation", resumable: true,
        message: "The documentation schema migration failed. The previous installation was restored; repair the source archive and resume." });
      throw new Error("private failure details");
    };
    expect(updater.run(started.run.id)).toMatchObject({ state: "failed", phase: "restore", component: "documentation", resumable: true,
      message: expect.stringContaining("previous installation was restored") });
  });

  it("runs the detached coordinator after the initiating web process has stopped", () => {
    const { updater, host, calls } = installation();
    const started = updater.start(TARGET_COMMIT);
    host.service = { ActiveState: "inactive", MainPID: "0" };
    updater.readCgroup = pid => {
      if (pid !== process.pid) throw new Error("The initiating web process is gone");
      return "0::/user.slice/cloudx-settings-update.service\n";
    };
    expect(updater.run(started.run.id).state).toBe("succeeded");
    expect(calls.filter(([command]) => command === process.execPath)).toHaveLength(1);
  });

  it("waits for explicit terminal interruption consent and exposes legacy recovery limits", () => {
    const { updater, options, host, calls } = installation();
    host.runtime = { ...host.runtime, requiresInterruption: true,
      reasons: [{ service: "cloudx.service", message: "ENOENT: terminal-runtime/web.json" }],
      recovery: { legacySessionIdentitiesUnavailable: true, warnings: ["Legacy in-memory tab identities cannot be restored."] } };
    const proposed = updater.start(TARGET_COMMIT);
    expect(proposed).toMatchObject({ available: true, confirmation: { targetCommit: TARGET_COMMIT,
      message: expect.stringContaining("cannot be restored") } });
    expect(proposed.run).toBeUndefined();
    expect(host.staged).toEqual([]);
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
    const reconnected = new SettingsUpdater(options);
    expect(reconnected.status().confirmation).toEqual(proposed.confirmation);
    const accepted = reconnected.start(TARGET_COMMIT, { confirmInterruption: true });
    expect(accepted.run.state).toBe("running");
    expect(updater.read(accepted.run.id).confirmInterruption).toBe(true);
    expect(reconnected.status().confirmation).toBeUndefined();
    expect(calls.filter(([command]) => command === "systemd-run")).toHaveLength(1);
  });

  it("surfaces a migration blocker before staging or starting the update", () => {
    const { updater, host, calls } = installation();
    host.runtime = { ...host.runtime, requiresInterruption: true,
      blockers: [{ service: "recovery", message: "Forge worker worker-1 has a pending launch. Stop or recover it through CloudX first." }] };
    expect(updater.start(TARGET_COMMIT, { confirmInterruption: true })).toMatchObject({ available: false,
      unavailableReason: expect.stringContaining("pending launch") });
    expect(host.staged).toEqual([]);
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
  });

  it("resumes the same durable UUID and selected commit with saved consent without resolving a remote or restaging", () => {
    const { updater, options, host, calls } = installation();
    host.runtime = { ...host.runtime, requiresInterruption: true };
    const original = updater.start(TARGET_COMMIT, { confirmInterruption: true });
    const saved = updater.read(original.run.id);
    saved.transition = { phase: "snapshot", snapshotVerified: true, recoveryIdentity: "preserved-backup" };
    updater.save(saved);
    host.coordinator = () => { throw new Error("Killed coordinator"); };
    expect(updater.run(original.run.id)).toMatchObject({ state: "failed", resumable: true });
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    host.now = new Date(host.now.getTime() + 60000);
    calls.length = 0;
    const reconnected = new SettingsUpdater({ ...options, serverPid: 789 });
    const resumed = reconnected.start(TARGET_COMMIT, { resumeRunId: original.run.id });
    expect(resumed).toMatchObject({ available: true, run: { id: original.run.id, targetCommit: TARGET_COMMIT,
      state: "running", resumable: false, startedAt: host.now.toISOString() } });
    expect(reconnected.read(original.run.id)).toMatchObject({ confirmInterruption: true, coordinator: saved.coordinator,
      targetCommit: TARGET_COMMIT, serverPid: 789, transition: saved.transition });
    expect(reconnected.read(original.run.id).run.finishedAt).toBeUndefined();
    expect(host.staged).toEqual([saved.coordinator]);
    expect(calls.some(([command]) => command === "git")).toBe(false);
    expect(calls.filter(([command]) => command === "systemd-run")).toHaveLength(1);
    expect(calls.find(([command]) => command === "systemd-run")[1].at(-1)).toBe(original.run.id);
  });

  it("rejects a changed target or nonresumable run before relaunch", () => {
    const { updater, host, calls } = installation();
    const original = updater.start(TARGET_COMMIT);
    host.coordinator = () => "";
    updater.run(original.run.id);
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    calls.length = 0;
    expect(() => updater.start("c".repeat(40), { resumeRunId: original.run.id })).toThrow("cannot be resumed");
    const saved = updater.read(original.run.id);
    saved.run.resumable = false;
    updater.save(saved);
    expect(() => updater.start(TARGET_COMMIT, { resumeRunId: original.run.id })).toThrow("cannot be resumed");
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
  });

  it("requests newly required interruption consent when resuming prepared work", () => {
    const { updater, host, calls } = installation();
    const original = updater.start(TARGET_COMMIT);
    host.coordinator = () => "";
    updater.run(original.run.id);
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    host.runtime = { ...host.runtime, requiresInterruption: true };
    calls.length = 0;
    const proposed = updater.start(TARGET_COMMIT, { resumeRunId: original.run.id });
    expect(proposed.confirmation).toMatchObject({ targetCommit: TARGET_COMMIT, message: expect.stringContaining("interrupt terminal processes") });
    expect(updater.status().confirmation).toEqual(proposed.confirmation);
    expect(updater.read(original.run.id).run.state).toBe("failed");
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
    expect(updater.start(TARGET_COMMIT, { resumeRunId: original.run.id, confirmInterruption: true }).run)
      .toMatchObject({ id: original.run.id, state: "running" });
  });

  it("rejects a historical failed run after a later update becomes current", () => {
    const { updater, host, calls } = installation();
    const first = updater.start(TARGET_COMMIT);
    host.coordinator = () => "";
    updater.run(first.run.id);
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    const later = updater.start(TARGET_COMMIT);
    updater.run(later.run.id);
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    calls.length = 0;
    expect(() => updater.start(TARGET_COMMIT, { resumeRunId: first.run.id })).toThrow("no longer the current run");
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
    expect(updater.status().run.id).toBe(later.run.id);
  });

  function interruptedMutation() {
    const fixture = installation();
    const started = fixture.updater.start(TARGET_COMMIT);
    const record = fixture.updater.read(started.run.id);
    record.run = { ...record.run, state: "failed", resumable: true };
    record.transition = { mutating: true, completed: ["prepare", "quiesce"],
      serviceTarget: { kind: "standard", serviceNames: SERVICE_NAMES }, environmentText: fs.readFileSync(fixture.envPath, "utf8") };
    fixture.updater.save(record);
    fixture.host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    fixture.calls.length = 0;
    return { ...fixture, record };
  }

  it("recovers an interrupted mutation with stale unit definitions and missing live environment before inspecting new migrations", () => {
    const { options, host, calls, envPath, record } = interruptedMutation();
    host.service = { NeedDaemonReload: "yes", ActiveState: "inactive", MainPID: "0" };
    fs.rmSync(envPath);
    const updater = new SettingsUpdater({ ...options, cli: true,
      runtimeInspector() { throw new Error("Restoration must precede a new runtime plan."); } });
    expect(updater.status()).toMatchObject({ available: true, run: { id: record.run.id, resumable: true } });
    expect(updater.start(TARGET_COMMIT, { resumeRunId: record.run.id }).run).toMatchObject({ id: record.run.id, state: "running" });
    const environmentFlag = calls.find(([command]) => command === "systemd-run")[1].find(arg => arg.startsWith("--property=EnvironmentFile="));
    const recoveryEnvironment = environmentFlag.slice("--property=EnvironmentFile=".length);
    expect(recoveryEnvironment).not.toBe(envPath);
    expect(fs.readFileSync(recoveryEnvironment, "utf8")).toBe(record.transition.environmentText);
    expect(fs.statSync(recoveryEnvironment).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(envPath)).toBe(false);
  });

  it.each(["other checkout", "other data", "other environment", "other coordinator", "other services"])("rejects mutation recovery with %s ownership", scenario => {
    const { options, host, calls, home, updater, record } = interruptedMutation();
    if (scenario === "other checkout") host.service = { WorkingDirectory: home };
    if (scenario === "other environment") host.service = { EnvironmentFiles: `${home}/foreign.env (ignore_errors=no)` };
    if (scenario === "other coordinator") record.coordinator = home;
    if (scenario === "other services") record.transition.serviceTarget.serviceNames = ["foreign.service"];
    updater.save(record);
    const recovery = new SettingsUpdater({ ...options, cli: true, ...(scenario === "other data" ? { dataDir: home } : {}) });
    expect(recovery.status().available).toBe(false);
    if (scenario === "other data") expect(() => recovery.start(TARGET_COMMIT, { resumeRunId: record.run.id })).toThrow("another installation");
    else expect(recovery.start(TARGET_COMMIT, { resumeRunId: record.run.id }).available).toBe(false);
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
  });

  it("blocks a fresh update while another run still requires restoration", () => {
    const { updater, calls } = interruptedMutation();
    expect(updater.start(TARGET_COMMIT)).toMatchObject({ available: false, unavailableReason: expect.stringContaining("Resume the interrupted update") });
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
  });

  it("discovers a custom service environment and reuses that saved identity for recovery", () => {
    const fixture = installation();
    const { host, options, home, calls } = fixture;
    const customEnvironment = path.join(home, "custom.env");
    fs.copyFileSync(fixture.envPath, customEnvironment);
    fs.writeFileSync(path.join(fixture.systemdDir, "cloudx-custom.service"), "custom installed unit\n");
    host.service = { EnvironmentFiles: `${customEnvironment} (ignore_errors=no)` };
    const custom = new SettingsUpdater({ ...options, cli: true, service: "cloudx-custom.service", port: 3456 });
    const started = custom.start(TARGET_COMMIT);
    const record = custom.read(started.run.id);
    expect(record.envPath).toBe(customEnvironment);
    record.run = { ...record.run, state: "failed", resumable: true };
    record.transition = { mutating: true, serviceTarget: { kind: "web", serviceNames: ["cloudx-custom.service"] },
      environmentText: fs.readFileSync(customEnvironment, "utf8") };
    custom.save(record);
    fs.rmSync(customEnvironment);
    host.service.NeedDaemonReload = "yes";
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    calls.length = 0;
    const recovered = new SettingsUpdater({ ...options, cli: true });
    expect(recovered.status().available).toBe(true);
    expect(recovered.start(TARGET_COMMIT, { resumeRunId: record.run.id }).run.state).toBe("running");
    expect(recovered.serviceName).toBe("cloudx-custom.service");
    expect(recovered.paths.envPath).toBe(customEnvironment);
    expect(calls.some(([command, args]) => command === "systemctl" && args[2] === "cloudx.service")).toBe(false);
  });

  it("rejects an altered staged coordinator when resuming and preserves recovery state", () => {
    const { updater, host, calls } = installation();
    const original = updater.start(TARGET_COMMIT);
    host.coordinator = () => "";
    updater.run(original.run.id);
    host.unit = { LoadState: "not-found", ActiveState: "inactive" };
    const record = updater.read(original.run.id);
    fs.writeFileSync(path.join(record.coordinator, "scripts/managed-update.mjs"), "modified");
    const before = fs.readFileSync(updater.recordPath(original.run.id));
    calls.length = 0;
    expect(() => updater.start(TARGET_COMMIT, { resumeRunId: original.run.id })).toThrow("verification failed");
    expect(fs.readFileSync(updater.recordPath(original.run.id))).toEqual(before);
    expect(calls.some(([command]) => command === "systemd-run")).toBe(false);
  });

  it("rejects browser-shaped worker IDs and workers outside their managed cgroup", () => {
    const { updater } = installation();
    expect(() => updater.run("../../anything")).toThrow(
      "Invalid update run identifier",
    );
    const started = updater.start(TARGET_COMMIT);
    updater.readCgroup = () => "0::/user.slice/unrelated.service\n";
    expect(() => updater.run(started.run.id)).toThrow("managed service");
  });
});

describe("unattended installer execution", () => {
  it("requires update mode and applies non-interactive sudo to commands", () => {
    expect(() => parseArgs(["--non-interactive"])).toThrow("requires --update");
    expect(parseArgs(["--update", "--non-interactive"])).toMatchObject({
      update: true,
      nonInteractive: true,
    });
    const runner = new InstallerRunner({
      dryRun: true,
      nonInteractive: true,
      log: () => {},
    });
    runner.run("sudo", ["apt-get", "update"]);
    runner.run("sudo", ["-n", "true"]);
    expect(runner.commands.map(({ args }) => args)).toEqual([
      ["-n", "apt-get", "update"],
      ["-n", "true"],
    ]);
    expect(
      ubuntuBootstrapPlan({ nonInteractive: true }).find(
        ([command]) => command === "sh",
      )[2],
    ).toContain("sudo -n -E bash");
  });

  it("checks cgroup membership at a service boundary on cgroup v1 and v2", () => {
    expect(
      processBelongsToService(
        "0::/user/cloudx.service/child\n",
        "/user/cloudx.service",
      ),
    ).toBe(true);
    expect(
      processBelongsToService(
        "3:name=systemd:/user/cloudx.service\n",
        "/user/cloudx.service",
      ),
    ).toBe(true);
    expect(
      processBelongsToService(
        "0::/user/cloudx.service-other\n",
        "/user/cloudx.service",
      ),
    ).toBe(false);
    expect(
      processBelongsToService(
        "3:cpu:/user/cloudx.service\n",
        "/user/cloudx.service",
      ),
    ).toBe(false);
    expect(processBelongsToService("0::/anything\n", "/")).toBe(false);
  });
});

function completeCoordinator(recordPath, now, outcome = {}) {
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  record.run = { ...record.run, state: "succeeded", phase: "complete", message: "The selected target runtime is running and verified.", finishedAt: now.toISOString(), ...outcome };
  fs.writeFileSync(recordPath, JSON.stringify(record));
}

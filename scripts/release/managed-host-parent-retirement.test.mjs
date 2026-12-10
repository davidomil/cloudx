import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";

const modeled = vi.hoisted(() => ({ native: undefined }));
vi.mock("node:module", async original => ({
  ...await original(), createRequire: () => () => modeled.native,
}));
const operations = ["observeSelf", "observeService", "claimMain", "restrictNotifications",
  "waitParentRetirement", "ready", "runtimeDependencies", "placeSelfScope", "observeSelfScope", "observeRoleScope"];
const compile = promisify(execFile);
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-parent-retirement-"));
afterAll(() => fs.rm(temporary, { recursive: true, force: true }));
const bytes = Buffer.from([127, 69, 76, 70, 0]);
const file = path.join(temporary, "modeled-not-loaded.node");
await fs.writeFile(file, bytes, { mode: 0o444 });
const observed = { self: { pid: 120, parentPID: 42 }, manager: { pid: 42 }, unit: { mainPID: 120 } };

it("retains the failed original service-observation phase instead of reporting only an ambiguous errno", async () => {
  const source = await fs.readFile(new URL("./native/managed-host-bridge.c", import.meta.url), "utf8");
  for (const phase of ["private-bus", "manager-credentials", "manager-pid", "manager-uid", "manager-unique-name",
    "manager-process", "manager-version", "self-pidfd", "GetUnitByPIDFD", "MainPID", "InvocationID", "manager-recheck"])
    expect(source).toContain(`"${phase}"`);
  expect(source).toContain("Managed host native operation failed closed at %s: %s");
  expect(source).toContain("after.phase ? after.phase : before.phase");
  for (const call of source.matchAll(/manager_credentials\(([^()]*)\)/g))
    expect(call[1].split(",")).toHaveLength(5);
});

it("retains real manager UID validation with documented augmentation and requires its bus effective UID to agree", async () => {
  const source = await fs.readFile(new URL("./native/managed-host-bridge.c", import.meta.url), "utf8");
  const credentials = source.slice(source.indexOf("static int manager_credentials"), source.indexOf("static int string_property"));
  expect(credentials).toContain("SD_BUS_CREDS_UID | SD_BUS_CREDS_EUID | SD_BUS_CREDS_UNIQUE_NAME | SD_BUS_CREDS_AUGMENT");
  expect(credentials).toContain("sd_bus_creds_get_uid(credentials, uid)");
  expect(credentials).toContain("sd_bus_creds_get_euid(credentials, &effective)");
  expect(credentials).toContain("*uid != effective");
  expect(credentials).toContain("result = -EPERM");
});

it("identifies each original manager proc operation and retains its first errno before closing", async () => {
  const source = await fs.readFile(new URL("./native/managed-host-bridge.c", import.meta.url), "utf8");
  const observer = source.slice(source.indexOf("static int observe_manager_process"), source.indexOf("static int open_private_bus_until"));
  for (const phase of ["manager-ns-pid", "manager-ns-mnt", "manager-ns-net", "manager-executable", "manager-stat-open", "manager-stat-read"])
    expect(observer).toContain(`"${phase}"`);
  expect(observer).toMatch(/readlink\(file, value, sizeof\(value\)\);\s+int failure = errno;\s+if \(length < 0\) return -failure/);
  expect(observer).toMatch(/read\(descriptor, status, sizeof\(status\)\);\s+(?:int )?failure = errno;\s+close\(descriptor\);\s+if \(length < 0\) return -failure/);
  expect(observer).toContain("return -EXDEV");
  expect(observer).not.toMatch(/sleep\(|retry|sd_bus_|napi_|setns\(|ptrace\(/);
});

it("adds only authenticated bus-owner context to the original observation exception before freeing it", async () => {
  const source = await fs.readFile(new URL("./native/managed-host-bridge.c", import.meta.url), "utf8");
  const observe = source.slice(source.indexOf("static int observe_service_until"), source.indexOf("static int observe_service("));
  expect(observe.indexOf("observed->bus_owner_authenticated = 1")).toBeGreaterThan(observe.indexOf("observed->manager_uid != observed->self.uid"));
  const error = source.slice(source.indexOf("static napi_value observation_error"), source.indexOf("static napi_value self_object"));
  expect(error).toContain("napi_create_error");
  for (const key of ["phase", "errno", "busOwner", "pid", "uid", "uniqueName"]) expect(error).toContain(`"${key}"`);
  expect(error).toContain("observed->bus_owner_authenticated");
  expect(error).not.toContain('"manager"');
  const operation = source.slice(source.indexOf("static napi_value operation("), source.indexOf("struct self_scope_record"));
  expect(operation.indexOf("observation_error(environment")).toBeLessThan(operation.indexOf("dispose_observation(&before)"));
  expect(operation).toContain("napi_throw(environment, failure)");
});

async function fixture() {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  modeled.native = { contract: "cloudx-managed-host-bridge-v2" };
  for (const method of operations) modeled.native[method] = vi.fn(() => structuredClone(observed));
  modeled.native.runtimeDependencies.mockReturnValue({ "libc.so.6": "/lib/libc.so.6", "libsystemd.so.0": "/lib/libsystemd.so.0" });
  const abi = { verifyLoaded: vi.fn(async () => {}), assertCurrent: vi.fn(async () => {}) };
  return { native: modeled.native, abi, bridge: new ManagedHostNativeBridge({ file,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    verifyHostABI: async () => abi }) };
}

it("preserves the original structured manager access error through the facade without another observation", async () => {
  const { bridge, native } = await fixture();
  const failure = Object.assign(Error("Original manager proc denied."), { phase: "manager-ns-pid", errno: 13,
    busOwner: { pid: 42, uid: 1002, uniqueName: ":1.2" } });
  native.observeService.mockImplementation(() => { throw failure; });
  await expect(bridge.observeService()).rejects.toBe(failure);
  expect(native.observeService).toHaveBeenCalledTimes(1);
  expect(failure.busOwner).toEqual({ pid: 42, uid: 1002, uniqueName: ":1.2" });
});

it("compiles the original parent helper under the actual optimized warning policy without linking or executing it", async () => {
  await compile("/usr/bin/cc", ["-std=c11", "-O2", "-fPIC", "-Wall", "-Wextra", "-Werror", "-S",
    fileURLToPath(new URL("./native/managed-host-parent.c", import.meta.url)), "-o", "/dev/null"],
  { timeout: 15000, maxBuffer: 65536 });
});

it("returns the actual asynchronous native retirement observation without supplying authority arguments", async () => {
  const { bridge, native } = await fixture();
  native.waitParentRetirement.mockResolvedValue(observed);
  await expect(bridge.waitParentRetirement()).resolves.toBe(observed);
  expect(native.waitParentRetirement).toHaveBeenCalledExactlyOnceWith();
});

it.each([undefined, 0, { pid: 100 }, { deadline: 60_000 }, { retired: true }, "READY=1"])(
  "refuses caller retirement input %j before native admission", async input => {
    const { bridge, native, abi } = await fixture();
    await expect(bridge.waitParentRetirement(input)).rejects.toThrow(/self-only|arguments/);
    expect(native.waitParentRetirement).not.toHaveBeenCalled();
    expect(abi.verifyLoaded).not.toHaveBeenCalled();
  },
);

it.each([Error("Original parent is not terminal."), 0, undefined])(
  "retains asynchronous retirement failure %j across facade calls", async failure => {
    const { bridge, native } = await fixture();
    native.waitParentRetirement.mockRejectedValue(failure);
    await expect(bridge.waitParentRetirement()).rejects.toBe(failure);
    await expect(bridge.ready()).rejects.toBe(failure);
    await expect(bridge.waitParentRetirement()).rejects.toBe(failure);
    expect(native.waitParentRetirement).toHaveBeenCalledOnce();
    expect(native.ready).not.toHaveBeenCalled();
  },
);

it("preserves combined native observation and cleanup failures without making READY eligible", async () => {
  const { bridge, native } = await fixture();
  const failures = [Error("Original parent poll failed."), Error("Original pidfd close failed."), Error("Async work disposal failed.")];
  const failure = new AggregateError(failures, "Original retirement failed.");
  native.waitParentRetirement.mockRejectedValue(failure);
  await expect(bridge.waitParentRetirement()).rejects.toBe(failure);
  await expect(bridge.ready()).rejects.toMatchObject({ errors: failures });
  expect(native.ready).not.toHaveBeenCalled();
});

it("does not resolve a pending native terminal join or automatically invoke READY", async () => {
  const { bridge, native } = await fixture();
  let terminal;
  native.waitParentRetirement.mockReturnValue(new Promise(resolve => { terminal = resolve; }));
  let joined = false;
  const pending = bridge.waitParentRetirement().then(value => { joined = true; return value; });
  await vi.waitFor(() => expect(native.waitParentRetirement).toHaveBeenCalledOnce());
  expect(joined).toBe(false);
  expect(native.ready).not.toHaveBeenCalled();
  terminal(observed);
  await expect(pending).resolves.toBe(observed);
  await bridge.ready();
  expect(native.ready).toHaveBeenCalledExactlyOnceWith();
});

it.each(operations)("requires the coordinated native export %s before any invocation", async method => {
  const { bridge, native } = await fixture();
  delete native[method];
  await expect(bridge.observeService()).rejects.toThrow(/export|contract/);
});

it("captures and joins the original ordinary pidfd with a fixed deadline, not a numeric reopen or child wait", async () => {
  const source = await fs.readFile(new URL("./native/managed-host-parent.c", import.meta.url), "utf8");
  expect(source).toContain("managed_host_capture_parent");
  expect(source).toContain("syscall(SYS_pidfd_open, before.parent_pid, 0)");
  expect(source).toContain("ppoll(&descriptor, 1, &remaining, NULL)");
  expect(source).not.toMatch(/waitid|waitpid|sd_event_add_child|sleep\(|PIDFD_THREAD/);
  const wait = source.slice(source.indexOf("int managed_host_wait_parent"));
  expect(wait).not.toContain("SYS_pidfd_open");
  expect(wait).toContain("POLLIN");
  expect(wait).toContain("POLLNVAL | POLLERR");
});

it("gates READY on the original native join and disposes original work before resolving", async () => {
  const source = await fs.readFile(new URL("./native/managed-host-bridge.c", import.meta.url), "utf8");
  expect(source).toContain("napi_create_async_work");
  expect(source).toContain("napi_add_async_cleanup_hook");
  expect(source).toContain("retirement.phase != PARENT_JOINED");
  expect(source.indexOf("capture_original_parent(&before)")).toBeLessThan(source.indexOf('"MAINPIDFD=1"'));
  const complete = source.slice(source.indexOf("static void retirement_complete"), source.indexOf("static napi_value wait_parent_retirement"));
  expect(complete.indexOf("napi_delete_async_work")).toBeLessThan(complete.indexOf("napi_resolve_deferred"));
  expect(complete).toContain("retirement_remaining");
  expect(complete).toContain("if (!object && !retirement_has_failure())");
});

it("uses one original deadline across capture, native work, manager observations and READY", async () => {
  const source = await fs.readFile(new URL("./native/managed-host-bridge.c", import.meta.url), "utf8");
  const parent = await fs.readFile(new URL("./native/managed-host-parent.c", import.meta.url), "utf8");
  expect(source.match(/managed_host_parent_deadline\(&retirement\.deadline\)/g)).toHaveLength(1);
  expect(parent).toContain("*deadline += 60000000;");
  expect(parent).toContain("now >= deadline");
  expect(source).toContain("observe_service_until(&work->observed, retirement.deadline)");
  expect(source).toContain("budget < 2000000 ? budget : 2000000");
  expect(source).toContain("sd_bus_set_method_call_timeout(bus, remaining < 1000000 ? remaining : 1000000)");
  const operation = source.slice(source.indexOf("static napi_value operation("), source.indexOf("struct self_scope_record"));
  expect(operation.indexOf("retirement.phase != PARENT_JOINED")).toBeLessThan(operation.indexOf('"READY=1"'));
  expect(operation.indexOf("retirement.phase = PARENT_READY")).toBeLessThan(operation.indexOf('"READY=1"'));
  expect(operation).toContain("atomic_compare_exchange_strong");
});

it("retains separate observation, descriptor-close, work and cleanup disposal failures", async () => {
  const source = await fs.readFile(new URL("./native/managed-host-bridge.c", import.meta.url), "utf8");
  for (const field of ["operation", "descriptor_close", "notification_close", "async_work", "work_disposal", "cleanup_disposal", "settlement"])
    expect(source).toContain(`errors->${field}`);
  const execute = source.slice(source.indexOf("static void retirement_execute"), source.indexOf("static void retirement_complete"));
  expect(execute).not.toMatch(/napi_(?:create|resolve|reject|call|set|get)/);
  expect(execute).toContain("work->close_failure = -errno");
  const disposal = source.slice(source.indexOf("static void retirement_dispose"), source.indexOf("static void retirement_cleanup"));
  expect(disposal.indexOf("if (retirement.active) return")).toBeLessThan(disposal.indexOf("close(descriptor)"));
  expect(disposal.indexOf("retirement.parent.descriptor = -1")).toBeLessThan(disposal.indexOf("close(descriptor)"));
});

it("coordinates the exact native, builder and self-smoke inventories without an optional older wait contract", async () => {
  const builder = await fs.readFile(new URL("./build-managed-host-bridge.mjs", import.meta.url), "utf8");
  const probe = await fs.readFile(new URL("../ci/managed-bridge-smoke.mjs", import.meta.url), "utf8");
  const native = await fs.readFile(new URL("./native/managed-host-bridge.c", import.meta.url), "utf8");
  expect(vm.runInNewContext(builder.match(/nativeExports: (\[[\s\S]*?\])/)[1])).toEqual(operations);
  expect(vm.runInNewContext(probe.match(/const operations = (\[[\s\S]*?\])/)[1])).toEqual(operations);
  const registration = native.slice(native.indexOf("NAPI_MODULE_INIT()"));
  const exported = [...registration.matchAll(/const char \*(?:names|scope_names)\[\] = \{([^}]+)\}/g)]
    .flatMap(match => [...match[1].matchAll(/"(\w+)"/g)].map(value => value[1]));
  exported.push(...[...registration.matchAll(/\.utf8name = "(\w+)"/g)].map(match => match[1]));
  expect(exported.sort()).toEqual([...operations].sort());
  expect(builder).toContain('["managed-host-bridge.c", "managed-host-kernel.c", "managed-host-parent.c"]');
});

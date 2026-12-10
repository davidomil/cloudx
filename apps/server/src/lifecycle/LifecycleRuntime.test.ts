import Fastify from "fastify";
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LifecycleRuntime,
  registerLifecycleControl,
} from "./LifecycleRuntime.js";
import type { RuntimeSelection } from "./RuntimeIdentity.js";

const lifecycle = { generation: "lifecycle-1", manifestDigest: "a".repeat(64) };
const web = { generation: "web-1", manifestDigest: "b".repeat(64) };
beforeEach(() => {
  const read = fs.readFileSync, readlink = fs.readlinkSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === `/proc/${process.pid}/stat`) return `1 (source-fixture) ${Array(20).fill("1").join(" ")}`;
    if (file === "/proc/sys/kernel/random/boot_id") return "11111111-1111-4111-8111-111111111111";
    return Reflect.apply(read, fs, [file, ...args]);
  }) as typeof read);
  vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (file === "/proc/self/ns/pid") return "pid:[304]";
    return Reflect.apply(readlink, fs, [file, ...args]);
  }) as typeof readlink);
});
afterEach(() => vi.restoreAllMocks());

describe("lifecycle owner admission", () => {
  it("S2 refuses a positive writer fence from a successful void settlement callback", async () => {
    const settle = vi.fn(async () => {});
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => ({ lifecycle, web }),
      settle,
    });
    await owner.openAdmission();
    await expect(owner.fence()).rejects.toThrow("writer settlement authority");
    expect(owner.identity().admission).toBe("draining");
    await expect(owner.admit(web)).rejects.toThrow("admission");
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it("S2 closes idle domain producers synchronously and shares one attempt across duplicate fences", async () => {
    const settle = vi.fn(async () => {});
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => ({ lifecycle, web }),
      settle,
    });
    owner.domain("forge");
    const hardware = owner.domain("hardware");
    await owner.openAdmission();
    const fencing = owner.fence();
    expect(owner.fence()).toBe(fencing);
    await expect(hardware.run(async () => {})).rejects.toThrow(
      "admission is closed",
    );
    await expect(fencing).rejects.toThrow("writer settlement authority");
    await expect(owner.fence()).rejects.toThrow("writer settlement authority");
    expect(settle).toHaveBeenCalledTimes(1);
    expect(() => owner.domain("late-writer")).toThrow("Cannot register");
  });

  it("S2 refuses global closure while accepted work can still enter another domain", async () => {
    const settle = vi.fn(async () => {});
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => ({ lifecycle, web }),
      settle,
    });
    const forge = owner.domain("forge");
    const sessions = owner.domain("sessions");
    await owner.openAdmission();
    let finish!: () => void;
    const effect = vi.fn();
    const accepted = forge.run(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      await sessions.run(async () => {
        effect();
      });
    });
    await Promise.resolve();
    const attempt = owner.fence();
    void attempt.catch(() => {});
    try {
      expect(owner.identity().admission).toBe("active");
      await expect(attempt).rejects.toMatchObject({
        statusCode: 409,
        domains: [expect.objectContaining({ domainId: "forge", pending: 1 })],
      });
      expect(forge.snapshot().admission).toBe("open");
      expect(sessions.snapshot().admission).toBe("open");
      expect(settle).not.toHaveBeenCalled();
    } finally {
      finish();
      await accepted;
      await attempt.catch(() => {});
    }
    expect(effect).toHaveBeenCalledOnce();
    await expect(owner.fence()).rejects.toThrow("writer settlement authority");
    expect(owner.identity().admission).toBe("draining");
    expect(settle).toHaveBeenCalledOnce();
  });
  it("keeps the selected lifecycle owner active when only the web generation changes", async () => {
    let selection: RuntimeSelection = { lifecycle, web };
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => selection,
      settle: vi.fn(),
    });
    await owner.openAdmission();
    await expect(owner.admit(web)).resolves.toBeUndefined();
    selection = {
      lifecycle,
      web: { generation: "web-2", manifestDigest: "c".repeat(64) },
    };
    await expect(owner.admit(web)).rejects.toThrow("web generation");
    await expect(owner.admit(selection.web)).resolves.toBeUndefined();
    expect(owner.identity()).toMatchObject({
      protocolVersion: 1,
      component: "lifecycle",
      ...lifecycle,
      pid: process.pid,
      admission: "active",
    });
  });

  it("rejects admission when selection changes while the request waits", async () => {
    let resolve!: (value: RuntimeSelection) => void;
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => ({ lifecycle, web }),
      settle: vi.fn(),
    });
    await owner.openAdmission();
    const pending = vi.fn(
      () =>
        new Promise<RuntimeSelection>((done) => {
          resolve = done;
        }),
    );
    const delayed = new LifecycleRuntime({
      ...lifecycle,
      readSelection: pending,
      settle: vi.fn(),
    });
    const admission = delayed.openAdmission();
    await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
    resolve({
      lifecycle: { generation: "successor", manifestDigest: "d".repeat(64) },
      web,
    });
    await expect(admission).rejects.toThrow("lifecycle generation");
    expect(delayed.identity().admission).toBe("passive");
  });

  it("closes admission before local settlement and cannot infer writer release", async () => {
    let finish!: () => void;
    const settle = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => ({ lifecycle, web }),
      settle,
    });
    await owner.openAdmission();
    const fencing = owner.fence();
    await expect(owner.admit(web)).rejects.toThrow("admission");
    expect(owner.identity().admission).toBe("draining");
    finish();
    await expect(fencing).rejects.toThrow("writer settlement authority");
    expect(settle).toHaveBeenCalledTimes(1);
    expect(owner.identity().admission).toBe("draining");
    await expect(owner.openAdmission()).rejects.toThrow("draining");
  });

  it("keeps active work with its owner when a safe handoff cannot settle", async () => {
    const settle = vi.fn(async () => {
      throw Object.assign(new Error("Hardware work is still active."), {
        statusCode: 409,
      });
    });
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => ({ lifecycle, web }),
      settle,
    });
    await owner.openAdmission();
    await expect(owner.fence()).rejects.toThrow(
      "Hardware work is still active",
    );
    expect(owner.identity().admission).toBe("draining");
    await expect(owner.admit(web)).rejects.toThrow("admission");
  });

  it("keeps admission closed after an uncertain settlement failure", async () => {
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => ({ lifecycle, web }),
      settle: async () => {
        throw new Error("Cleanup outcome is unknown.");
      },
    });
    await owner.openAdmission();
    await expect(owner.fence()).rejects.toThrow("Cleanup outcome is unknown");
    expect(owner.identity().admission).toBe("draining");
    await expect(owner.admit(web)).rejects.toThrow("admission");
    await expect(owner.openAdmission()).rejects.toThrow("draining");
  });

  it("exposes only versioned identity and deliberate admission/fence controls", async () => {
    const owner = new LifecycleRuntime({
      ...lifecycle,
      readSelection: () => ({ lifecycle, web }),
      settle: vi.fn(),
    });
    const app = Fastify();
    registerLifecycleControl(app, owner);
    try {
      expect((await app.inject("/internal/lifecycle")).json()).toMatchObject({
        component: "lifecycle",
        admission: "passive",
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/internal/lifecycle/admission",
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/internal/lifecycle/fence",
            payload: { force: true },
          })
        ).statusCode,
      ).toBe(400);
      const fenced = await app.inject({
        method: "POST",
        url: "/internal/lifecycle/fence",
        payload: {},
      });
      expect(fenced.statusCode).toBe(503);
      expect(fenced.json().message).toContain("writer settlement authority");
      expect(owner.identity().admission).toBe("draining");
    } finally {
      await app.close();
    }
  });
});

import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  LifecycleRuntime,
  registerLifecycleControl,
  type RuntimeSelection,
} from "./LifecycleRuntime.js";

const lifecycle = { generation: "lifecycle-1", manifestDigest: "a".repeat(64) };
const web = { generation: "web-1", manifestDigest: "b".repeat(64) };

describe("lifecycle owner admission", () => {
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
    resolve({
      lifecycle: { generation: "successor", manifestDigest: "d".repeat(64) },
      web,
    });
    await expect(admission).rejects.toThrow("lifecycle generation");
    expect(delayed.identity().admission).toBe("passive");
  });

  it("closes admission before settling and never reopens a successfully fenced owner", async () => {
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
    await fencing;
    expect(settle).toHaveBeenCalledTimes(1);
    expect(owner.identity().admission).toBe("fenced");
    await expect(owner.openAdmission()).rejects.toThrow("fenced");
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
    expect(owner.identity().admission).toBe("active");
    await expect(owner.admit(web)).resolves.toBeUndefined();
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
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/internal/lifecycle/fence",
            payload: {},
          })
        ).json(),
      ).toMatchObject({ admission: "fenced" });
    } finally {
      await app.close();
    }
  });
});

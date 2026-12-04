import { expect, it, vi } from "vitest";
import {
  LifecycleAdmissionClosedError,
  LifecycleDomainAdmission,
} from "./LifecycleDomainAdmission.js";
import { LifecycleRuntime } from "./LifecycleRuntime.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const binding = { generation: "owner-1", manifestDigest: "a".repeat(64) };
  const settle = vi.fn(async () => {});
  const runtime = new LifecycleRuntime({
    ...binding,
    readSelection: () => ({ lifecycle: binding, web: binding }),
    settle,
  });
  const workspace = runtime.domain("workspace");
  const sessions = runtime.domain("sessions");
  const domains = [workspace, sessions];
  return { runtime, workspace, sessions, domains, settle };
}

const snapshots = (domains: readonly LifecycleDomainAdmission[]) =>
  domains.map((domain) => domain.snapshot());

it("S2b reserves every declared domain before the callback's first microtask", async () => {
  const f = fixture();
  const release = deferred();
  const effect = vi.fn(async () => {
    expect(snapshots(f.domains).map((value) => value.pending)).toEqual([1, 1]);
    await release.promise;
    return "published";
  });
  const requested = [...f.domains];
  const accepted = f.runtime.run(requested, effect);
  requested.pop();
  expect(effect).not.toHaveBeenCalled();
  expect(snapshots(f.domains).map((value) => value.pending)).toEqual([1, 1]);
  release.resolve();
  await expect(accepted).resolves.toBe("published");
  expect(effect).toHaveBeenCalledOnce();
  expect(snapshots(f.domains).map((value) => value.pending)).toEqual([0, 0]);
});

it("S2b refuses a closed domain without even a transient partial reservation", async () => {
  const f = fixture();
  f.sessions.close();
  const before = snapshots(f.domains);
  const assertOpen = f.sessions.assertOpen.bind(f.sessions);
  vi.spyOn(f.sessions, "assertOpen").mockImplementation(() => {
    expect(f.workspace.snapshot().pending).toBe(0);
    assertOpen();
  });
  const effect = vi.fn(async () => {});
  const refused = LifecycleDomainAdmission.runAll(f.domains, effect);
  expect(snapshots(f.domains)).toEqual(before);
  await expect(refused).rejects.toBeInstanceOf(LifecycleAdmissionClosedError);
  expect(snapshots(f.domains)).toEqual(before);
  expect(effect).not.toHaveBeenCalled();
});

it.each([
  "empty",
  "duplicate",
  "same id",
  "foreign owner",
  "foreign generation",
  "missing",
  "impostor",
])(
  "S2b rejects an invalid direct reservation (%s) before any callback or pending entry",
  async (kind) => {
    const f = fixture();
    const binding = f.sessions.snapshot();
    const candidate =
      kind === "same id"
        ? new LifecycleDomainAdmission(binding)
        : kind === "foreign owner"
          ? new LifecycleDomainAdmission({
              ...binding,
              ownerInstanceId: "another-owner",
            })
          : kind === "foreign generation"
            ? new LifecycleDomainAdmission({
                ...binding,
                generation: "another-generation",
              })
            : kind === "impostor"
              ? { snapshot: () => binding, assertOpen: vi.fn() }
              : undefined;
    const domains =
      kind === "empty"
        ? []
        : kind === "duplicate"
          ? [f.workspace, f.workspace]
          : kind === "same id"
            ? [f.sessions, candidate]
            : [f.workspace, candidate];
    const effect = vi.fn(async () => {});
    const before = snapshots(f.domains);
    const refused = LifecycleDomainAdmission.runAll(
      domains as LifecycleDomainAdmission[],
      effect,
    );
    expect(snapshots(f.domains)).toEqual(before);
    await expect(refused).rejects.toThrow("domain");
    expect(effect).not.toHaveBeenCalled();
  },
);

it.each([
  "empty",
  "duplicate",
  "unregistered",
  "other runtime",
  "missing",
  "impostor",
])(
  "S2b requires exact domains registered by this runtime (%s)",
  async (kind) => {
    const f = fixture();
    const binding = f.sessions.snapshot();
    const other = fixture();
    const candidate =
      kind === "unregistered"
        ? new LifecycleDomainAdmission(binding)
        : kind === "other runtime"
          ? other.sessions
          : kind === "impostor"
            ? { snapshot: () => binding }
            : undefined;
    const domains =
      kind === "empty"
        ? []
        : kind === "duplicate"
          ? [f.workspace, f.workspace]
          : [f.workspace, candidate];
    const effect = vi.fn(async () => {});
    const before = snapshots([...f.domains, ...other.domains]);
    const refused = f.runtime.run(
      domains as LifecycleDomainAdmission[],
      effect,
    );
    expect(snapshots([...f.domains, ...other.domains])).toEqual(before);
    await expect(refused).rejects.toThrow("domain");
    expect(effect).not.toHaveBeenCalled();
  },
);

it("S2b preserves a declared cross-domain continuation and nested scope after await and closure", async () => {
  const f = fixture();
  const release = deferred();
  const effect = vi.fn();
  const accepted = f.runtime.run(f.domains, async () => {
    await release.promise;
    await f.workspace.run(async () => effect("placement"));
    await f.sessions.run(async () => effect("publication"));
    await f.runtime.run(f.domains, async () => {
      await Promise.resolve();
      effect("nested command");
    });
  });
  for (const domain of f.domains) domain.close();
  const closed = snapshots(f.domains);
  for (const domain of f.domains) domain.close();
  expect(snapshots(f.domains)).toEqual(closed);
  release.resolve();
  await accepted;
  await Promise.all(f.domains.map((domain) => domain.drain()));
  expect(effect.mock.calls).toEqual([
    ["placement"],
    ["publication"],
    ["nested command"],
  ]);
  expect(snapshots(f.domains).map((value) => value.pending)).toEqual([0, 0]);
});

it.each([false, true])(
  "S2b refuses a settled inner call's inherited closed-domain authority (fresh open bridge=%s)",
  async (bridge) => {
    const f = fixture();
    const helper = f.runtime.domain("helper");
    const entered = deferred(),
      lateRelease = deferred(),
      outerRelease = deferred();
    const effect = vi.fn(async () => {});
    let late!: Promise<void>;
    const outer = f.runtime.run(f.domains, async () => {
      await f.workspace.run(async () => {
        late = lateRelease.promise.then(() =>
          bridge
            ? helper.run(() => f.sessions.run(effect))
            : f.sessions.run(effect),
        );
      });
      entered.resolve();
      await outerRelease.promise;
    });
    await entered.promise;
    f.sessions.close();
    const before = f.sessions.snapshot();
    lateRelease.resolve();
    try {
      await expect(late).rejects.toBeInstanceOf(LifecycleAdmissionClosedError);
      expect(effect).not.toHaveBeenCalled();
      expect(f.sessions.snapshot()).toEqual(before);
      expect(helper.snapshot().pending).toBe(0);
    } finally {
      outerRelease.resolve();
      await outer;
    }
  },
);

it("S2b preserves a live inner call's continuation through its active outer domain", async () => {
  const f = fixture();
  const release = deferred();
  const effect = vi.fn(async () => {});
  const outer = f.runtime.run(f.domains, async () => {
    await release.promise;
    await f.workspace.run(async () => {
      await Promise.resolve();
      await f.sessions.run(effect);
    });
  });
  f.sessions.close();
  release.resolve();
  await outer;
  expect(effect).toHaveBeenCalledOnce();
  expect(snapshots(f.domains).map((value) => value.pending)).toEqual([0, 0]);
});

it("S2b preserves a child's own closed-domain reservation after its outer call ends", async () => {
  const f = fixture();
  const release = deferred();
  const effect = vi.fn(async () => {});
  let child!: Promise<void>;
  await f.runtime.run(f.domains, async () => {
    child = f.sessions.run(async () => {
      await release.promise;
      await f.sessions.run(effect);
    });
  });
  expect(snapshots(f.domains).map((value) => value.pending)).toEqual([0, 1]);
  f.sessions.close();
  release.resolve();
  await child;
  expect(effect).toHaveBeenCalledOnce();
  expect(snapshots(f.domains).map((value) => value.pending)).toEqual([0, 0]);
});

it("S2b never grants an undeclared closed domain through the shared control context", async () => {
  const f = fixture();
  f.sessions.close();
  const effect = vi.fn(async () => {});
  await f.workspace.run(async () => {
    await Promise.resolve();
    const before = snapshots(f.domains);
    await expect(f.sessions.run(effect)).rejects.toBeInstanceOf(
      LifecycleAdmissionClosedError,
    );
    await expect(f.runtime.run(f.domains, effect)).rejects.toBeInstanceOf(
      LifecycleAdmissionClosedError,
    );
    expect(snapshots(f.domains)).toEqual(before);
  });
  expect(effect).not.toHaveBeenCalled();
});

it.each([false, true])(
  "S2b retains an unawaited child independently and rejects its expired parent's callbacks (all domains=%s)",
  async (allDomains) => {
    const f = fixture();
    const childRelease = deferred(),
      lateRelease = deferred();
    const effect = vi.fn();
    let child!: Promise<void>, late!: Promise<void>;
    await f.runtime.run(f.domains, async () => {
      late = lateRelease.promise.then(() =>
        f.runtime.run(f.domains, async () => effect("expired parent")),
      );
      child = f.runtime.run(
        allDomains ? f.domains : [f.workspace],
        async () => {
          await childRelease.promise;
          await f.workspace.run(async () => effect("child workspace"));
          if (allDomains)
            await f.sessions.run(async () => effect("child sessions"));
          else
            await expect(
              f.sessions.run(async () => effect("borrowed parent")),
            ).rejects.toBeInstanceOf(LifecycleAdmissionClosedError);
        },
      );
    });
    for (const domain of f.domains) domain.close();
    expect(snapshots(f.domains).map((value) => value.pending)).toEqual([
      1,
      allDomains ? 1 : 0,
    ]);
    lateRelease.resolve();
    await expect(late).rejects.toBeInstanceOf(LifecycleAdmissionClosedError);
    let drained = false;
    const drain = Promise.all(f.domains.map((domain) => domain.drain())).then(
      () => {
        drained = true;
      },
    );
    await Promise.resolve();
    expect(drained).toBe(false);
    childRelease.resolve();
    await Promise.all([child, drain]);
    expect(effect.mock.calls).toEqual(
      allDomains
        ? [["child workspace"], ["child sessions"]]
        : [["child workspace"]],
    );
  },
);

it("S2b refuses close, drain and global fence from any active accepted callback before mutation", async () => {
  const f = fixture();
  const unrelated = fixture();
  await unrelated.runtime.openAdmission();
  const before = snapshots([...f.domains, ...unrelated.domains]);
  await f.workspace.run(async () => {
    await Promise.resolve();
    for (const domain of [f.workspace, f.sessions, ...unrelated.domains]) {
      expect(() => domain.close()).toThrow("accepted work");
      await expect(domain.drain()).rejects.toMatchObject({ statusCode: 409 });
    }
    await expect(unrelated.runtime.fence()).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(unrelated.runtime.identity().admission).toBe("active");
    expect(unrelated.settle).not.toHaveBeenCalled();
    expect(snapshots([f.sessions, ...unrelated.domains])).toEqual(
      before.slice(1),
    );
    expect(f.workspace.snapshot()).toMatchObject({
      admission: "open",
      pending: 1,
      closureAttemptId: undefined,
    });
  });
  expect(snapshots([...f.domains, ...unrelated.domains])).toEqual(before);
});

it("S2b permits control from an expired context without borrowing a separate active child", async () => {
  const f = fixture();
  const childRelease = deferred(),
    controlRelease = deferred();
  let child!: Promise<void>, control!: Promise<void>;
  await f.workspace.run(async () => {
    child = f.workspace.run(async () => {
      await childRelease.promise;
    });
    control = controlRelease.promise.then(() => {
      f.sessions.close();
    });
  });
  controlRelease.resolve();
  await control;
  expect(f.sessions.snapshot().admission).toBe("closed");
  expect(f.workspace.snapshot().pending).toBe(1);
  childRelease.resolve();
  await child;
});

it("S2b refuses controls from an expired inner context while its captured outer call is active", async () => {
  const f = fixture();
  const release = deferred();
  let late!: Promise<void>;
  await f.workspace.run(async () => {
    await f.sessions.run(async () => {
      late = release.promise.then(async () => {
        expect(() => f.workspace.close()).toThrow("accepted work");
        await expect(f.workspace.drain()).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(() => f.sessions.close()).toThrow("accepted work");
      });
    });
    expect(f.sessions.snapshot().pending).toBe(0);
    release.resolve();
    await late;
  });
  expect(snapshots(f.domains).map((value) => value.admission)).toEqual([
    "open",
    "open",
  ]);
});

it.each(["synchronous throw", "rejected promise"])(
  "S2b releases every declared call on %s without changing the failure",
  async (kind) => {
    const f = fixture();
    const failure = new Error("External outcome is unknown.");
    const accepted = f.runtime.run(
      f.domains,
      kind === "synchronous throw"
        ? () => {
            throw failure;
          }
        : async () => {
            await Promise.resolve();
            throw failure;
          },
    );
    expect(snapshots(f.domains).map((value) => value.pending)).toEqual([1, 1]);
    await expect(accepted).rejects.toBe(failure);
    expect(snapshots(f.domains).map((value) => value.pending)).toEqual([0, 0]);
    for (const domain of f.domains) {
      expect(domain.snapshot()).not.toHaveProperty("effectsSettled");
      expect(domain.snapshot()).not.toHaveProperty("writerLeaseReleased");
    }
  },
);

it("S2b keeps unresolved work reserved when a waiting caller cancels", async () => {
  const f = fixture();
  await f.runtime.openAdmission();
  const release = deferred(),
    cancel = deferred();
  const accepted = f.runtime.run(f.domains, () => release.promise);
  const failure = new Error("Caller stopped waiting.");
  const waiter = Promise.race([
    accepted,
    cancel.promise.then(() => {
      throw failure;
    }),
  ]);
  cancel.resolve();
  await expect(waiter).rejects.toBe(failure);
  const before = snapshots(f.domains);
  await expect(f.runtime.fence()).rejects.toMatchObject({ statusCode: 409 });
  expect(snapshots(f.domains)).toEqual(before);
  expect(f.runtime.identity().admission).toBe("active");
  expect(f.settle).not.toHaveBeenCalled();
  for (const domain of f.domains) domain.close();
  let drained = false;
  const drain = Promise.all(f.domains.map((domain) => domain.drain())).then(
    () => {
      drained = true;
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(snapshots(f.domains).map((value) => value.pending)).toEqual([1, 1]);
  release.resolve();
  await Promise.all([accepted, drain]);
  expect(snapshots(f.domains).map((value) => value.pending)).toEqual([0, 0]);
});

it("S2b declines a busy global fence atomically and never turns idle local drain into writer authority", async () => {
  const f = fixture();
  await f.runtime.openAdmission();
  const release = deferred();
  const accepted = f.runtime.run(f.domains, () => release.promise);
  const before = snapshots(f.domains);
  const refused = f.runtime.fence();
  expect(snapshots(f.domains)).toEqual(before);
  await expect(refused).rejects.toMatchObject({ statusCode: 409 });
  expect(f.runtime.identity().admission).toBe("active");
  release.resolve();
  await accepted;
  const fencing = f.runtime.fence();
  expect(f.runtime.fence()).toBe(fencing);
  expect(snapshots(f.domains).map((value) => value.admission)).toEqual([
    "closed",
    "closed",
  ]);
  const closed = snapshots(f.domains);
  expect(() => f.runtime.domain("late")).toThrow("Cannot register");
  expect(f.runtime.domain("workspace")).toBe(f.workspace);
  await expect(f.runtime.run(f.domains, async () => {})).rejects.toBeInstanceOf(
    LifecycleAdmissionClosedError,
  );
  await expect(fencing).rejects.toThrow("writer settlement authority");
  await expect(f.runtime.fence()).rejects.toThrow(
    "writer settlement authority",
  );
  expect(snapshots(f.domains)).toEqual(closed);
  expect(f.runtime.identity().admission).toBe("draining");
  expect(f.settle).toHaveBeenCalledOnce();
});

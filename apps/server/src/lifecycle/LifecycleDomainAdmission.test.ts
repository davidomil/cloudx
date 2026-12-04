import { expect, it, vi } from "vitest";
import {
  LifecycleAdmissionClosedError,
  LifecycleDomainAdmission,
} from "./LifecycleDomainAdmission.js";

const binding = {
  domainId: "forge",
  ownerInstanceId: "owner-1",
  generation: "generation-1",
};
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

it("identifies closure by type while preserving the existing 503 and message", async () => {
  const admission = new LifecycleDomainAdmission(binding);
  admission.close();
  expect(() => admission.assertOpen()).toThrow(LifecycleAdmissionClosedError);
  await expect(admission.run(async () => {})).rejects.toMatchObject({
    name: "LifecycleAdmissionClosedError",
    statusCode: 503,
    message: "Lifecycle forge admission is closed.",
  });
});

it("S2 closes direct and background admission before either can cause effects", async () => {
  const admission = new LifecycleDomainAdmission(binding);
  const effect = vi.fn(async () => {});
  admission.close();
  const closed = admission.snapshot();
  await expect(admission.run(effect)).rejects.toThrow("admission is closed");
  await expect(
    Promise.resolve().then(() => admission.run(effect)),
  ).rejects.toThrow("admission is closed");
  admission.close();
  expect(admission.snapshot()).toEqual(closed);
  expect(effect).not.toHaveBeenCalled();
});

it("S2 preserves accepted work and nested completion across admission closure", async () => {
  const admission = new LifecycleDomainAdmission(binding);
  const wait = deferred();
  const effect = vi.fn();
  const accepted = admission.run(async () => {
    await wait.promise;
    await admission.run(async () => {
      effect();
    });
  });
  expect(admission.snapshot()).toMatchObject({ ...binding, pending: 1 });
  admission.close();
  let drained = false;
  const drain = admission.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  wait.resolve();
  await Promise.all([accepted, drain]);
  expect(effect).toHaveBeenCalledTimes(1);
  expect(admission.snapshot()).toMatchObject({
    admission: "closed",
    pending: 0,
  });
});

it("S2 revokes delayed inherited contexts and cannot reuse them in another owner", async () => {
  const admission = new LifecycleDomainAdmission(binding);
  const successor = new LifecycleDomainAdmission({
    ...binding,
    ownerInstanceId: "owner-2",
  });
  const wait = deferred();
  const effect = vi.fn();
  let late!: Promise<void>;
  successor.close();
  await admission.run(async () => {
    late = wait.promise.then(() =>
      admission.run(async () => {
        effect();
      }),
    );
    await expect(
      successor.run(async () => {
        effect();
      }),
    ).rejects.toThrow("admission is closed");
  });
  admission.close();
  wait.resolve();
  await expect(late).rejects.toThrow("admission is closed");
  expect(effect).not.toHaveBeenCalled();
});

it("S2 isolates unrelated domains and keeps closure after failed accepted work", async () => {
  const forge = new LifecycleDomainAdmission(binding);
  const hardware = new LifecycleDomainAdmission({
    ...binding,
    domainId: "hardware",
  });
  const failure = new Error("Unknown external outcome");
  const accepted = forge.run(async () => {
    throw failure;
  });
  forge.close();
  await expect(accepted).rejects.toBe(failure);
  await forge.drain();
  await expect(forge.run(async () => {})).rejects.toThrow(
    "admission is closed",
  );
  await expect(hardware.run(async () => "usable")).resolves.toBe("usable");
  expect(forge.snapshot()).not.toHaveProperty("writerLeaseReleased");
  expect(forge.snapshot()).not.toHaveProperty("effectsSettled");
});

it("S2b refuses close and drain from accepted work before changing admission", async () => {
  const admission = new LifecycleDomainAdmission(binding);
  await admission.run(async () => {
    expect(() => admission.close()).toThrow("accepted work");
    await expect(admission.drain()).rejects.toThrow("accepted work");
    expect(admission.snapshot()).toMatchObject({
      admission: "open",
      pending: 1,
    });
  });
  admission.close();
  await admission.drain();
});

it.each([undefined, "", "bad/owner"])(
  "S2 rejects an incomplete or invalid owner binding: %s",
  (ownerInstanceId) => {
    expect(
      () =>
        new LifecycleDomainAdmission({
          ...binding,
          ownerInstanceId: ownerInstanceId as string,
        }),
    ).toThrow("owner binding");
  },
);

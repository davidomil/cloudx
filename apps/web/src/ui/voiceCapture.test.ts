import { describe, expect, it, vi } from "vitest";
import { startConfirmedVoiceCapture } from "./voiceCapture.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function media() {
  const stop = vi.fn();
  return {
    stop,
    stream: { getTracks: () => [{ stop }] } as unknown as MediaStream,
  };
}
function session() {
  return { stop: vi.fn(), cancel: vi.fn() };
}

describe("confirmed voice capture lifetime", () => {
  it("does not capture or connect an already-canceled request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Request closed"));
    const capture = vi.fn(),
      connect = vi.fn();
    await expect(
      startConfirmedVoiceCapture(controller.signal, capture, connect),
    ).rejects.toThrow("Request closed");
    expect(capture).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });
  it("stops late capture after unmount without admitting a WebSocket", async () => {
    const controller = new AbortController(),
      pending = deferred<MediaStream>(),
      audio = media(),
      connect = vi.fn();
    const work = startConfirmedVoiceCapture(
      controller.signal,
      () => pending.promise,
      connect,
    );
    controller.abort(new Error("Request closed"));
    pending.resolve(audio.stream);
    await expect(work).rejects.toThrow("Request closed");
    expect(audio.stop).toHaveBeenCalledOnce();
    expect(connect).not.toHaveBeenCalled();
  });
  it("stops an owned stream and cancels late connection before assignment", async () => {
    const controller = new AbortController(),
      pending = deferred<ReturnType<typeof session>>(),
      audio = media(),
      connected = session();
    const connect = vi.fn(() => pending.promise);
    const work = startConfirmedVoiceCapture(
      controller.signal,
      async () => audio.stream,
      connect,
    );
    await Promise.resolve();
    controller.abort(new Error("Request closed"));
    expect(audio.stop).toHaveBeenCalledOnce();
    pending.resolve(connected);
    await expect(work).rejects.toThrow("Request closed");
    expect(connected.cancel).toHaveBeenCalledOnce();
  });
  it("keeps the original connection error and stops capture when admission fails", async () => {
    const audio = media(),
      error = new Error("Planner account was removed");
    await expect(
      startConfirmedVoiceCapture(
        new AbortController().signal,
        async () => audio.stream,
        async () => {
          throw error;
        },
      ),
    ).rejects.toBe(error);
    expect(audio.stop).toHaveBeenCalledOnce();
  });
  it("returns only the connection for the original confirmed stream", async () => {
    const audio = media(),
      connected = session(),
      connect = vi.fn(async () => connected);
    await expect(
      startConfirmedVoiceCapture(
        new AbortController().signal,
        async () => audio.stream,
        connect,
      ),
    ).resolves.toBe(connected);
    expect(connect).toHaveBeenCalledExactlyOnceWith(audio.stream);
    expect(audio.stop).not.toHaveBeenCalled();
  });
});

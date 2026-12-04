import type { VoiceAudioStreamSession } from "../api.js";

/** Capture can finish after its request is canceled. It still owns that stream. */
export async function startConfirmedVoiceCapture(
  signal: AbortSignal,
  capture: () => Promise<MediaStream>,
  connect: (stream: MediaStream) => Promise<VoiceAudioStreamSession>,
): Promise<VoiceAudioStreamSession> {
  signal.throwIfAborted();
  const stream = await capture();
  let stopped = false;
  const stop = () => {
    if (!stopped) {
      stopped = true;
      stream.getTracks().forEach((track) => track.stop());
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) {
      stop();
      signal.throwIfAborted();
    }
    const session = await connect(stream);
    if (signal.aborted) {
      session.cancel();
      signal.throwIfAborted();
    }
    return session;
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

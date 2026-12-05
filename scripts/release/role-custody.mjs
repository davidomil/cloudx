import net from "node:net";
import { assert, canonicalJson } from "./manifest.mjs";

/** An original public Socket handle. This object is never reconstructed from a descriptor or PID. */
export class RoleCustodyChannel {
  #pending;
  #handler;
  #buffer = "";
  #failure;
  #responding = false;
  #queued;
  fault = null;
  constructor(socket) {
    RoleCustodyChannel.assertHandle(socket);
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => this.#receive(chunk));
    socket.on("error", (error) => this.#fail(error));
    socket.on("close", () =>
      this.#fail(
        new Error("Original role custody channel closed; retain all roots."),
      ),
    );
    socket.resume();
  }
  static assertHandle(handle) {
    assert(
      handle instanceof net.Socket &&
        !handle.destroyed &&
        handle.readable &&
        handle.writable &&
        !handle.connecting &&
        !handle.pending,
      "Original role custody requires an open received net.Socket handle.",
    );
  }
  listen(handler) {
    assert(
      !this.#handler && !this.#pending && !this.#responding,
      "Original role custody already has a receiver.",
    );
    this.#handler = handler;
  }
  request(message) {
    try {
      if (this.#failure) throw this.#failure.reason;
      assert(
        !this.fault && !this.#pending && !this.#handler && !this.#responding,
        "Original role custody is unavailable or already has pending work.",
      );
      assert(
        typeof message.challenge === "string" &&
          /^[a-f0-9-]{36}$/.test(message.challenge),
        "Original role custody requires a fresh bounded challenge.",
      );
      return new Promise((resolve, reject) => {
        const deadline = setTimeout(
          () =>
            this.#fail(
              new Error(
                "Original role custody ACK timed out; retain all roots.",
              ),
            ),
          10_000,
        );
        this.#pending = {
          challenge: message.challenge,
          resolve,
          reject,
          deadline,
          written: false,
          answered: false,
        };
        const pending = this.#pending;
        this.#send(message).then(
          () => {
            pending.written = true;
            this.#complete(pending);
          },
          (error) => this.#fail(error),
        );
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }
  async #send(message) {
    assert(!this.fault, "Original role custody channel is unknown.");
    const encoded = `${canonicalJson(message)}\n`;
    assert(
      Buffer.byteLength(encoded) <= 65536,
      "Original role custody message exceeds its byte budget.",
    );
    await new Promise((resolve, reject) =>
      this.socket.write(encoded, (error) =>
        error == null ? resolve() : reject(error),
      ),
    );
    if (this.#failure) throw this.#failure.reason;
  }
  #receive(chunk) {
    if (this.#failure) return;
    try {
      this.#buffer += chunk;
      assert(
        Buffer.byteLength(this.#buffer) <= 65536,
        "Original role custody input exceeds its byte budget.",
      );
      const end = this.#buffer.indexOf("\n");
      if (end < 0) return;
      assert(
        end === this.#buffer.length - 1,
        "Original role custody accepts one bounded message at a time.",
      );
      const message = JSON.parse(this.#buffer.slice(0, end));
      this.#buffer = "";
      assert(
        message && typeof message === "object" && !Array.isArray(message),
        "Invalid original role custody message.",
      );
      if (this.#pending) {
        const pending = this.#pending;
        assert(
          !pending.answered && message.challenge === pending.challenge,
          "Original role custody ACK has a foreign challenge.",
        );
        pending.answered = true;
        pending.response = message;
        this.#complete(pending);
      } else if (this.#responding) {
        assert(!this.#queued, "Original role custody has more than one queued peer request.");
        this.#queued = message;
      } else {
        assert(this.#handler, "Unsolicited original role custody message.");
        this.#respond(message);
      }
    } catch (error) {
      this.#fail(error);
    }
  }
  #respond(message) {
    const handler = this.#handler;
    this.#handler = undefined;
    this.#responding = true;
    Promise.resolve()
      .then(() => handler(message))
      .then(async (response) => {
        await this.#send(response);
        assert(!this.fault, "Original role custody changed during acknowledgement.");
        this.#handler = handler;
        this.#responding = false;
        if (this.#queued) {
          const queued = this.#queued;
          this.#queued = undefined;
          this.#respond(queued);
        }
      })
      .catch((error) => this.#fail(error));
  }
  #complete(pending) {
    if (
      this.#pending !== pending ||
      this.#failure ||
      !pending.written ||
      !pending.answered
    )
      return;
    this.#pending = undefined;
    clearTimeout(pending.deadline);
    pending.resolve(pending.response);
  }
  #fail(error) {
    if (!this.#failure) {
      this.#failure = { reason: error };
      this.fault =
        error instanceof Error
          ? error
          : new Error("Original role custody channel failed.", { cause: error });
    }
    if (!this.#pending) return;
    const pending = this.#pending;
    this.#pending = undefined;
    clearTimeout(pending.deadline);
    pending.reject(this.#failure.reason);
  }
}

export function assertCustodyOffer(state, allocation, transferId, stage) {
  const transfer = state.handoffs?.["original-bootstrap"];
  const offer = transfer?.roleCustody?.[allocation.allocationId];
  assert(
    transfer?.schema === 1 &&
      transfer.kind === "original-bootstrap" &&
      [
        "helper-custody",
        "selection-committed",
        "ownership-committed",
        "successor-custody",
        "complete",
      ].includes(transfer.stage) &&
      (transfer.stage !== "successor-custody" || stage === "committed") &&
      transfer.transferId === transferId &&
      transfer.operationId === state.active?.operationId &&
      transfer.attempt === state.operations?.[transfer.operationId]?.attempt &&
      offer?.transferId === transferId &&
      offer.stage === stage &&
      offer.allocationDigest === allocation.allocationDigest &&
      typeof offer.nonce === "string" &&
      /^[a-f0-9-]{36}$/.test(offer.nonce) &&
      typeof offer.fromHostInstanceId === "string" &&
      typeof offer.toHostInstanceId === "string" &&
      offer.fromHostInstanceId !== offer.toHostInstanceId,
    "Original role custody requires the exact durable bootstrap offer.",
  );
  return offer;
}

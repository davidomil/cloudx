import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("node:net", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: {
      Socket: class extends EventEmitter {
        readable = true;
        writable = true;
        destroyed = false;
        connecting = false;
        pending = false;
        setEncoding() {}
        write(data, done) {
          queueMicrotask(() => {
            done();
            this.peer.emit("data", data);
          });
        }
      },
    },
  };
});
import net from "node:net";
import { RoleCustodyChannel, assertCustodyOffer } from "./role-custody.mjs";
const challenge = "11111111-1111-4111-8111-111111111111";
function channels() {
  const sender = new net.Socket(),
    receiver = new net.Socket();
  sender.peer = receiver;
  receiver.peer = sender;
  return {
    sender,
    receiver,
    original: new RoleCustodyChannel(sender),
    received: new RoleCustodyChannel(receiver),
  };
}
afterEach(() => vi.useRealTimers());
it("requires the separately received original role ACK instead of a successful write callback", async () => {
  const f = channels();
  let answer;
  f.received.listen(
    (request) =>
      new Promise((resolve) => {
        answer = () =>
          resolve({ challenge: request.challenge, accepted: true });
      }),
  );
  let settled = false;
  const pending = f.original.request({ challenge }).then((value) => {
    settled = true;
    return value;
  });
  await new Promise((resolve) => queueMicrotask(resolve));
  expect(settled).toBe(false);
  answer();
  await expect(pending).resolves.toEqual({ challenge, accepted: true });
});
it("refuses a serializable socket lookalike", () => {
  expect(
    () =>
      new RoleCustodyChannel({
        readable: true,
        writable: true,
        destroyed: false,
      }),
  ).toThrow(/net.Socket handle/i);
});
it("retains a lost original channel as a sticky fault", async () => {
  const f = channels();
  const pending = f.original.request({ challenge });
  f.sender.emit("close");
  await expect(pending).rejects.toThrow(/channel closed/i);
  await expect(f.original.request({ challenge })).rejects.toThrow(
    /unavailable/i,
  );
});
it("refuses a matching-looking response with a different fresh challenge", async () => {
  const f = channels();
  const pending = f.original.request({ challenge });
  f.sender.emit(
    "data",
    `${JSON.stringify({ challenge: "22222222-2222-4222-8222-222222222222" })}\n`,
  );
  await expect(pending).rejects.toThrow(/foreign challenge/i);
});
it("bounds an unknown role response and never turns timeout into settlement", async () => {
  vi.useFakeTimers();
  const f = channels();
  const pending = f.original.request({ challenge });
  const rejected = expect(pending).rejects.toThrow(/ACK timed out/i);
  await vi.advanceTimersByTimeAsync(10_000);
  await rejected;
  expect(f.original.fault).toBeInstanceOf(Error);
});
it("requires a durable exact role offer under the original bootstrap attempt", () => {
  const allocation = { allocationId: "allocation", allocationDigest: "digest" };
  const offer = {
    transferId: "transfer",
    stage: "offered",
    allocationDigest: "digest",
    nonce: challenge,
    fromHostInstanceId: "old",
    toHostInstanceId: "new",
  };
  const state = {
    active: { operationId: "update" },
    operations: { update: { attempt: "attempt" } },
    handoffs: {
      "original-bootstrap": {
        schema: 1,
        kind: "original-bootstrap",
        stage: "selection-committed",
        transferId: "transfer",
        operationId: "update",
        attempt: "attempt",
        roleCustody: { allocation: offer },
      },
    },
  };
  expect(assertCustodyOffer(state, allocation, "transfer", "offered")).toBe(
    offer,
  );
  state.operations.update.attempt = "replayed";
  expect(() =>
    assertCustodyOffer(state, allocation, "transfer", "offered"),
  ).toThrow(/durable bootstrap offer/i);
});

it("retains only committed exact role custody offers after final successor delegation", () => {
  const allocation = { allocationId: "allocation", allocationDigest: "digest" };
  const offer = {
    transferId: "transfer",
    stage: "committed",
    allocationDigest: "digest",
    nonce: challenge,
    fromHostInstanceId: "old",
    toHostInstanceId: "new",
  };
  const transfer = {
    schema: 1,
    kind: "original-bootstrap",
    stage: "successor-custody",
    transferId: "transfer",
    operationId: "update",
    attempt: "attempt",
    roleCustody: { allocation: offer },
  };
  const state = {
    active: { operationId: "update" },
    operations: { update: { attempt: "attempt" } },
    handoffs: { "original-bootstrap": transfer },
  };
  expect(assertCustodyOffer(state, allocation, "transfer", "committed")).toBe(
    offer,
  );
  offer.stage = "offered";
  expect(() =>
    assertCustodyOffer(state, allocation, "transfer", "offered"),
  ).toThrow(/durable bootstrap offer/i);
  offer.stage = "committed";
  expect(() =>
    assertCustodyOffer(state, allocation, "foreign-transfer", "committed"),
  ).toThrow(/durable bootstrap offer/i);
  offer.allocationDigest = "foreign-allocation";
  expect(() =>
    assertCustodyOffer(state, allocation, "transfer", "committed"),
  ).toThrow(/durable bootstrap offer/i);
  offer.allocationDigest = "digest";
  state.operations.update.attempt = "replayed";
  expect(() =>
    assertCustodyOffer(state, allocation, "transfer", "committed"),
  ).toThrow(/durable bootstrap offer/i);
});

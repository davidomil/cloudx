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
        resume() { return this; }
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
    /channel closed/i,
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

function preselectionOffer() {
  const allocation = {
    allocationId: "allocation", allocationDigest: "digest", role: "web",
  };
  const selected = { launchRef: { operationId: "old", role: "web", allocationId: "allocation" } };
  const source = { hostInstanceId: "old", pid: 10 };
  const target = { hostInstanceId: "helper", pid: 20 };
  const offer = {
    transferId: "transfer", stage: "offered", allocationDigest: "digest", nonce: challenge,
    fromHostInstanceId: "old", toHostInstanceId: "helper", source, target,
    selected, mutator: { epoch: 4, identity: source, transferId: "previous-transfer" },
  };
  const previous = { operationId: "old", generation: 2, runtimes: { web: selected } };
  const transfer = {
    schema: 1, kind: "original-bootstrap", stage: "helper-custody",
    transferId: "transfer", operationId: "next", attempt: "attempt",
    previous: structuredClone(previous),
    selected: { operationId: "next", generation: 3, runtimes: { web: structuredClone(selected) } },
    helper: { stage: "placed", identity: target },
    mutator: { epoch: 5, identity: target, transferId: "transfer" },
    roleCustody: { allocation: offer },
  };
  const state = {
    active: previous, operations: { next: { stage: "ready", attempt: "attempt" } },
    handoffs: { "original-bootstrap": transfer },
  };
  return { state, allocation, transfer, offer };
}

it("permits only offered transport under the exact helper epoch and previous active selection", () => {
  const f = preselectionOffer();
  expect(assertCustodyOffer(f.state, f.allocation, "transfer", "offered")).toBe(f.offer);
  f.offer.stage = "committed";
  expect(() => assertCustodyOffer(f.state, f.allocation, "transfer", "committed"))
    .toThrow(/durable bootstrap offer/i);
});

it.each([
  ["ready operation", (f) => { f.state.operations.next.stage = "committed"; }],
  ["previous selection", (f) => { f.state.active.generation++; }],
  ["helper epoch", (f) => { f.transfer.mutator.epoch++; }],
  ["helper identity", (f) => { f.transfer.mutator.identity = { ...f.offer.target, pid: 21 }; }],
  ["retained selection", (f) => { f.transfer.selected.runtimes.web.launchRef.allocationId = "foreign"; }],
])("refuses preselection transport with a changed %s", (_name, change) => {
  const f = preselectionOffer();
  change(f);
  expect(() => assertCustodyOffer(f.state, f.allocation, "transfer", "offered"))
    .toThrow(/durable bootstrap offer/i);
});

it("joins the original request write completion with its matching peer ACK", async () => {
  const f = channels();
  let writeDone;
  f.sender.write = (_data, done) => { writeDone = done; };
  let settled = false;
  const pending = f.original.request({ challenge }).then((value) => {
    settled = true;
    return value;
  });
  f.sender.emit("data", `${JSON.stringify({ challenge, accepted: true })}\n`);
  await Promise.resolve();
  expect(settled).toBe(false);
  writeDone();
  await expect(pending).resolves.toEqual({ challenge, accepted: true });
});

it.each([false, 0, undefined])(
  "keeps an original channel error %s sticky even before an ACK",
  async (reason) => {
    const f = channels();
    const pending = f.original.request({ challenge });
    f.sender.emit("error", reason);
    await expect(pending).rejects.toBe(reason);
    expect(f.original.fault).toBeTruthy();
    await expect(f.original.request({ challenge })).rejects.toBe(reason);
  },
);

it.each([false, 0])(
  "does not let an early ACK hide request send failure %s",
  async (reason) => {
    const f = channels();
    let writeDone;
    f.sender.write = (_data, done) => { writeDone = done; };
    const pending = f.original.request({ challenge });
    f.sender.emit("data", `${JSON.stringify({ challenge, accepted: true })}\n`);
    writeDone(reason);
    await expect(pending).rejects.toBe(reason);
    expect(f.original.fault).toBeTruthy();
  },
);

it("holds the next sequential peer request until the original response write completes", async () => {
  const f = channels();
  const writes = [];
  f.receiver.write = (data, done) => {
    writes.push(done);
    queueMicrotask(() => f.sender.emit("data", data));
  };
  const handler = vi.fn((request) => ({ challenge: request.challenge }));
  f.received.listen(handler);
  await expect(f.original.request({ challenge })).resolves.toEqual({ challenge });
  const nextChallenge = "22222222-2222-4222-8222-222222222222";
  const next = f.original.request({ challenge: nextChallenge });
  // The peer has received the first response, but its original write is not settled.
  await new Promise((resolve) => queueMicrotask(resolve));
  expect(handler).toHaveBeenCalledTimes(1);
  expect(f.received.fault).toBeNull();
  writes[0]();
  await expect(next).resolves.toEqual({ challenge: nextChallenge });
  writes[1]();
  expect(handler).toHaveBeenCalledTimes(2);
});

it.each([false, 0])("does not process a queued peer after response write failure %s", async (reason) => {
  const f = channels();
  let written;
  f.receiver.write = (_data, done) => { written = done; };
  const handler = vi.fn((request) => ({ challenge: request.challenge }));
  f.received.listen(handler);
  const deliver = (value) => f.receiver.emit("data", `${JSON.stringify({ challenge: value })}\n`);
  deliver(challenge);
  await vi.waitFor(() => expect(written).toBeTypeOf("function"));
  deliver("22222222-2222-4222-8222-222222222222");
  written(reason);
  await vi.waitFor(() => expect(f.received.fault).toBeTruthy());
  expect(f.received.fault.cause).toBe(reason);
  expect(handler).toHaveBeenCalledTimes(1);
});

it("rechecks response custody after its asynchronous write callback", async () => {
  const f = channels();
  let current = true, written;
  const changed = new Error("Original preselection response phase changed.");
  f.receiver.write = vi.fn((_bytes, done) => { written = done; });
  f.received.listen((message) => message, () => {
    if (!current) throw changed;
  });
  f.receiver.emit("data", `${JSON.stringify({ challenge })}\n`);
  await vi.waitFor(() => expect(written).toBeTypeOf("function"));
  current = false;
  written();
  await vi.waitFor(() => expect(f.received.fault).toBe(changed));
  expect(f.receiver.write).toHaveBeenCalledTimes(1);
});

it("bounds the original response queue to one peer request", async () => {
  const f = channels();
  let written;
  f.receiver.write = (_data, done) => { written = done; };
  const handler = vi.fn((request) => ({ challenge: request.challenge }));
  f.received.listen(handler);
  const deliver = (value) => f.receiver.emit("data", `${JSON.stringify({ challenge: value })}\n`);
  deliver(challenge);
  await vi.waitFor(() => expect(written).toBeTypeOf("function"));
  deliver("22222222-2222-4222-8222-222222222222");
  deliver("33333333-3333-4333-8333-333333333333");
  expect(f.received.fault.message).toMatch(/more than one queued/i);
  written();
  await Promise.resolve();
  expect(handler).toHaveBeenCalledTimes(1);
});

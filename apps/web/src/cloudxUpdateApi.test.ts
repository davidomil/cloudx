import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCloudxUpdateStatus, startCloudxUpdate } from "./cloudxUpdateApi.js";

const request = {
  operationId: "11111111-1111-4111-8111-111111111111",
  expectedGeneration: 3,
  selection: { channel: "main" },
};
const status = {
  protocolVersion: 2,
  available: false,
  unavailableReason: "Host unavailable.",
  active: null,
  pendingOperationId: null,
  operations: [],
};
const acceptance = {
  protocolVersion: 2,
  operationId: request.operationId,
  stage: "preparing",
};

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => vi.unstubAllGlobals());

it("reads and validates protocol-2 status without caching", async () => {
  const signal = new AbortController().signal;
  vi.mocked(fetch).mockResolvedValue(Response.json(status));
  expect(await getCloudxUpdateStatus(signal)).toEqual(status);
  expect(fetch).toHaveBeenCalledWith("/api/system/update", {
    signal,
    cache: "no-store",
    headers: undefined,
  });
});

it("sends the exact validated command and accepts only its HTTP 202 acknowledgement", async () => {
  const signal = new AbortController().signal;
  vi.mocked(fetch).mockResolvedValue(
    Response.json(acceptance, { status: 202 }),
  );
  expect(await startCloudxUpdate(request, signal)).toEqual(acceptance);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/system/update", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal,
  });
});

it.each([200, 201, 204])(
  "does not accept HTTP %s as command acceptance",
  async (code) => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(code === 204 ? null : JSON.stringify(acceptance), {
        status: code,
      }),
    );
    await expect(startCloudxUpdate(request)).rejects.toThrow("202");
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it("rejects an acknowledgement for a different operation", async () => {
  vi.mocked(fetch).mockResolvedValue(
    Response.json(
      { ...acceptance, operationId: "another-operation" },
      { status: 202 },
    ),
  );
  await expect(startCloudxUpdate(request)).rejects.toThrow("does not match");
});

it.each([
  { ...acceptance, protocolVersion: 1 },
  { ...acceptance, stage: "succeeded" },
  { available: true },
])("rejects malformed acceptance %j", async (body) => {
  vi.mocked(fetch).mockResolvedValue(Response.json(body, { status: 202 }));
  await expect(startCloudxUpdate(request)).rejects.toThrow(
    "Invalid installation update acceptance",
  );
});

it.each([409, 403, 503])(
  "reports the exact HTTP %s rejection, not legacy status",
  async (code) => {
    vi.mocked(fetch).mockResolvedValue(
      Response.json(
        { error: "Exact installation host diagnostic." },
        { status: code },
      ),
    );
    await expect(startCloudxUpdate(request)).rejects.toMatchObject({
      status: code,
      message: "Exact installation host diagnostic.",
    });
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it("rejects invalid and legacy requests before sending a command", async () => {
  await expect(
    startCloudxUpdate({ ...request, selection: { channel: "../main" } }),
  ).rejects.toThrow();
  await expect(
    startCloudxUpdate({
      ...request,
      restoreSnapshotRunId: "old",
    } as typeof request),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("does not retry a disconnected command", async () => {
  vi.mocked(fetch).mockRejectedValue(new TypeError("Disconnected"));
  await expect(startCloudxUpdate(request)).rejects.toThrow("Disconnected");
  expect(fetch).toHaveBeenCalledOnce();
});

it("rejects old combined status before it reaches the controller", async () => {
  vi.mocked(fetch).mockResolvedValue(
    Response.json({ available: true, run: { state: "succeeded" } }),
  );
  await expect(getCloudxUpdateStatus()).rejects.toThrow(
    "Invalid installation update status",
  );
});

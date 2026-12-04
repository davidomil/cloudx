import fs from "node:fs/promises";
import { AgentAccountStore } from "./agents/AgentAccountStore.js";
import type { IncomingMessage } from "node:http";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PlannerAccountsView } from "@cloudx/shared";
vi.mock("sharp", () => ({
  default: () => {
    throw new Error(
      "Native image processing is outside source-only voice route fixtures.",
    );
  },
}));
vi.mock("./system/RuntimeBuild.js", () => ({
  runtimeBuild: {
    identity: {
      verification: "unverified",
      reason: "Source-only route fixture.",
    },
  },
}));
import { buildServer, type AppServices } from "./server.js";
import type { AppConfig } from "./config.js";
import { PathPolicy } from "./pathPolicy.js";

const choice = {
  plannerAccountId: "account-a",
  plannerAccountRevision: "a".repeat(64),
};
const view: PlannerAccountsView = {
  revision: choice.plannerAccountRevision,
  provider: "codex",
  model: "gpt-5.6-luna",
  accounts: [
    {
      id: "account-a",
      provider: "codex",
      label: "Account A",
      sourceSummary: "Managed home",
      policySummary: "Native policy requires admission",
    },
  ],
};
const query = new URLSearchParams(choice).toString();
async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "voice-planner-routes-"),
  );
  let model = view.model;
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 3001,
    trustedOrigins: ["http://localhost"],
    logLevel: "error",
    allowedRoots: [root],
    asrUrl: "http://127.0.0.1:1",
    asrTimeoutMs: 1000,
    voiceModel: view.model,
    dataDir: path.join(root, "data"),
    webDistDir: path.join(root, "missing-web"),
    appServerEnabled: false,
    automationStartDisabled: true,
    terminalReplayBytes: 1024,
    voiceAudioUploadMaxBytes: 1024 * 1024,
    documentationResponseMaxBytes: 1024,
    documentationUploadMaxBytes: 1024,
  };
  const resolvePlannerSelection = vi.fn(
    async (
      selection: typeof choice,
      currentModel: string,
      signal?: AbortSignal,
    ) => {
      signal?.throwIfAborted();
      if (
        selection.plannerAccountId !== choice.plannerAccountId ||
        selection.plannerAccountRevision !== choice.plannerAccountRevision ||
        currentModel !== view.model
      )
        throw Object.assign(new Error("Planner accounts or model changed."), {
          statusCode: 409,
        });
      return { selection };
    },
  );
  const handleTranscript = vi.fn(
    async (
      transcript: string,
      _tabId?: string,
      _context?: Record<string, unknown>,
      _options?: { signal?: AbortSignal },
    ) => ({
      accepted: true,
      plan: { transcript, summary: "", actions: [] },
      results: [],
    }),
  );
  const transcribe = vi.fn(async () => ({ text: "run" }));
  const transcribeStream = vi.fn(async (chunks: AsyncIterable<Buffer>) => {
    for await (const _chunk of chunks) {
    }
    return { text: "run" };
  });
  const configuredPlannerAccounts = vi.fn(async () => view);
  const services = {
    plugins: { list: () => [] },
    sessions: { listTabs: () => [], getActiveTabId: () => undefined },
    pathPolicy: new PathPolicy([root]),
    config: {
      getVoiceModel: () => model,
      isAiControlEnabled: () => true,
      isVoiceCommandsEnabled: () => true,
      isMicrophoneEnabled: () => true,
    },
    voice: { handleTranscript },
    asr: { transcribe, transcribeStream },
    agentAccounts: { configuredPlannerAccounts, resolvePlannerSelection },
  } as unknown as AppServices;
  const app = await buildServer(config, services);
  const errors: Error[] = [];
  app.addHook("onError", async (_request, _reply, error) => {
    errors.push(error);
  });
  app.addHook("onRequest", async (request) => {
    // injectWS writes numeric13; Node's real IncomingMessage supplies strings.
    if (request.ws)
      request.headers["sec-websocket-version"] = String(
        request.headers["sec-websocket-version"],
      );
  });
  const connect = async (url: string) => {
    const incoming = new EventEmitter() as unknown as IncomingMessage;
    // The plugin's in-memory upgrade request is a plain object. Supply the
    // original transport metadata/events consumed by origin and abort gates.
    try {
      return await app.injectWS(url, {
        headers: { host: "localhost", origin: "http://localhost" },
        rawHeaders: ["Host", "localhost", "Origin", "http://localhost"],
        on: incoming.on.bind(incoming),
        off: incoming.off.bind(incoming),
        once: incoming.once.bind(incoming),
        emit: incoming.emit.bind(incoming),
        removeListener: incoming.removeListener.bind(incoming),
        aborted: false,
      });
    } catch (error) {
      throw new AggregateError(
        [...errors, error],
        "In-memory original request upgrade failed.",
      );
    }
  };
  return {
    app,
    connect,
    services,
    configuredPlannerAccounts,
    resolvePlannerSelection,
    handleTranscript,
    transcribe,
    transcribeStream,
    changeModel: () => {
      model = "claude-sonnet-4";
    },
    close: async () => {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

describe("original ordinary voice request routes", () => {
  it("reads the original configured view with no status/import/launch path", async () => {
    const f = await fixture();
    try {
      const response = await f.app.inject("/api/voice/planner-accounts");
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual(view);
      expect(f.configuredPlannerAccounts).toHaveBeenCalledExactlyOnceWith(
        view.model,
      );
      expect(f.resolvePlannerSelection).not.toHaveBeenCalled();
      expect(f.handleTranscript).not.toHaveBeenCalled();
      expect(f.transcribe).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
  it.each(["manual", "upload", "websocket"])(
    "refuses a missing planner choice before %s work",
    async (kind) => {
      const f = await fixture();
      try {
        const response = await f.app.inject(
          kind === "manual"
            ? {
                method: "POST",
                url: "/api/voice/transcript",
                payload: {
                  transcript: "run",
                  clientContext: { plannerAccountId: "account-a" },
                  contextAccountId: "private-context",
                },
              }
            : kind === "upload"
              ? {
                  method: "POST",
                  url: "/api/voice/audio",
                  headers: { "content-type": "audio/webm" },
                  payload: Buffer.from("audio"),
                }
              : { method: "GET", url: "/ws/voice/audio" },
        );
        expect(response.statusCode).toBe(400);
        expect(response.body).toContain("Choose and confirm");
        expect(f.resolvePlannerSelection).not.toHaveBeenCalled();
        expect(f.handleTranscript).not.toHaveBeenCalled();
        expect(f.transcribe).not.toHaveBeenCalled();
        expect(f.transcribeStream).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    },
  );
  it.each(["manual", "upload", "websocket"])(
    "refuses a stale or removed account before %s work",
    async (kind) => {
      const f = await fixture();
      try {
        const stale = { ...choice, plannerAccountRevision: "b".repeat(64) };
        const search = new URLSearchParams(stale).toString();
        const response = await f.app.inject(
          kind === "manual"
            ? {
                method: "POST",
                url: "/api/voice/transcript",
                payload: { transcript: "run", ...stale },
              }
            : kind === "upload"
              ? {
                  method: "POST",
                  url: `/api/voice/audio?${search}`,
                  headers: { "content-type": "audio/webm" },
                  payload: Buffer.from("audio"),
                }
              : { method: "GET", url: `/ws/voice/audio?${search}` },
        );
        expect(response.statusCode).toBe(409);
        expect(f.resolvePlannerSelection).toHaveBeenCalledOnce();
        expect(f.handleTranscript).not.toHaveBeenCalled();
        expect(f.transcribe).not.toHaveBeenCalled();
        expect(f.transcribeStream).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    },
  );
  it("preserves ordinary A and separate private context through manual and upload requests", async () => {
    const f = await fixture();
    try {
      const manual = await f.app.inject({
        method: "POST",
        url: "/api/voice/transcript",
        payload: {
          transcript: "run",
          ...choice,
          contextAccountId: "private-context",
          clientContext: { plannerAccountId: "layout-b" },
        },
      });
      expect(manual.statusCode).toBe(200);
      expect(f.handleTranscript).toHaveBeenNthCalledWith(
        1,
        "run",
        undefined,
        { plannerAccountId: "layout-b" },
        expect.objectContaining({
          ...choice,
          source: "manual",
          contextAccountId: "private-context",
        }),
      );
      const upload = await f.app.inject({
        method: "POST",
        url: `/api/voice/audio?${query}`,
        headers: { "content-type": "audio/webm" },
        payload: Buffer.from("audio"),
      });
      expect(upload.statusCode).toBe(200);
      expect(f.handleTranscript).toHaveBeenNthCalledWith(
        2,
        "run",
        undefined,
        undefined,
        expect.objectContaining({
          ...choice,
          source: "audio-upload",
          contextAccountId: undefined,
        }),
      );
      expect(
        f.resolvePlannerSelection.mock.invocationCallOrder[1],
      ).toBeLessThan(f.transcribe.mock.invocationCallOrder[0]!);
    } finally {
      await f.close();
    }
  });
  it("rejects changed-model confirmation before audio transcription", async () => {
    const f = await fixture();
    f.changeModel();
    try {
      const response = await f.app.inject({
        method: "POST",
        url: `/api/voice/audio?${query}`,
        headers: { "content-type": "audio/webm" },
        payload: Buffer.from("audio"),
      });
      expect(response.statusCode).toBe(409);
      expect(f.transcribe).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
  it("keeps a canceled upload from entering the planner after ASR settles", async () => {
    const f = await fixture();
    let abort!: () => void;
    f.app.addHook("onRequest", async (request) => {
      abort = () => request.raw.emit("aborted");
    });
    f.transcribe.mockImplementation(async () => {
      abort();
      return { text: "run" };
    });
    try {
      const response = await f.app.inject({
        method: "POST",
        url: `/api/voice/audio?${query}`,
        headers: { "content-type": "audio/webm" },
        payload: Buffer.from("audio"),
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(f.handleTranscript).not.toHaveBeenCalled();
      const admittedSignal = f.resolvePlannerSelection.mock
        .calls[0]![2] as AbortSignal;
      expect(admittedSignal.aborted).toBe(true);
    } finally {
      await f.close();
    }
  });
  it("aborts the original planner request when its in-memory WebSocket closes", async () => {
    const f = await fixture();
    let entered!: () => void, aborted!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const canceled = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    f.handleTranscript.mockImplementation(
      async (transcript, _tab, _context, options) => {
        entered();
        await new Promise<void>((resolve) =>
          options!.signal!.addEventListener(
            "abort",
            () => {
              aborted();
              resolve();
            },
            { once: true },
          ),
        );
        return {
          accepted: true,
          plan: { transcript, summary: "", actions: [] },
          results: [],
        };
      },
    );
    try {
      await f.app.ready();
      const ws = await f.connect(`/ws/voice/audio?${query}`);
      ws.send(JSON.stringify({ type: "start" }));
      ws.send(Buffer.alloc(256, 1));
      ws.send(JSON.stringify({ type: "end" }));
      await started;
      ws.terminate();
      await canceled;
      expect(f.handleTranscript.mock.calls[0]![3]!.signal!.aborted).toBe(true);
    } finally {
      await f.close();
    }
  });
  it("admits the fake in-memory WebSocket before streaming and keeps its exact choice through the request", async () => {
    const f = await fixture();
    try {
      // Installed injectWS uses only PassThrough/Duplexify. It opens no listener.
      await f.app.ready();
      const ws = await f.connect(
        `/ws/voice/audio?${query}&contextAccountId=private-context`,
      );
      const result = new Promise((resolve) =>
        ws.on("message", (data) => {
          const value = JSON.parse(String(data));
          if (value.type === "result") resolve(value);
        }),
      );
      ws.send(
        JSON.stringify({
          type: "start",
          clientContext: { plannerAccountId: "layout-b" },
        }),
      );
      ws.send(Buffer.alloc(256, 1));
      ws.send(JSON.stringify({ type: "end" }));
      await result;
      expect(f.resolvePlannerSelection).toHaveBeenCalledExactlyOnceWith(
        choice,
        view.model,
        expect.any(AbortSignal),
      );
      expect(
        f.resolvePlannerSelection.mock.invocationCallOrder[0],
      ).toBeLessThan(f.transcribeStream.mock.invocationCallOrder[0]!);
      expect(f.handleTranscript).toHaveBeenCalledExactlyOnceWith(
        "run",
        undefined,
        { plannerAccountId: "layout-b" },
        expect.objectContaining({
          ...choice,
          source: "audio-websocket",
          contextAccountId: "private-context",
        }),
      );
      ws.close();
    } finally {
      await f.close();
    }
  });
});

function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>resolve=done);return{promise,resolve};}
for(const drift of [false,true])it('desired: upload admission rechecks actual current model after account await; drift='+drift,async()=>{
 const f=await fixture(),entered=deferred<void>(),read=deferred<any>();
 const originalStore=Object.assign(Object.create(AgentAccountStore.prototype),{
   contextGates:new Map(),
   readPlannerAccounts:async(model:string)=>{
     expect(model).toBe(view.model);entered.resolve();
     return read.promise;
   }
 });
 f.resolvePlannerSelection.mockImplementation((selection,model,signal)=>AgentAccountStore.prototype.resolvePlannerSelection.call(originalStore,selection,model,signal));
 const pending=f.app.inject({method:'POST',url:'/api/voice/audio?'+new URLSearchParams(choice),headers:{'content-type':'audio/webm'},payload:Buffer.from('audio')});
 try{
   const resultPromise=Promise.resolve(pending);await entered.promise;
   if(drift)f.changeModel();
   read.resolve({view,accounts:[{id:choice.plannerAccountId,providerId:'codex',label:'A',kind:'subscription',createdAt:'now',updatedAt:'now'}]});
   const result=await resultPromise;
   console.log(JSON.stringify({productionRoute:true,originalAccountResolver:true,modelChangedDuringAwait:drift,status:result.statusCode,asrCalls:f.transcribe.mock.calls.length,voiceCalls:f.handleTranscript.mock.calls.length,realProviderOrNative:0}));
   if(drift){expect(f.transcribe,'changed model must reject before ASR').not.toHaveBeenCalled();expect(result.statusCode).toBeGreaterThanOrEqual(400);}
   else{expect(result.statusCode).toBe(200);expect(f.transcribe).toHaveBeenCalledOnce();}
 }finally{read.resolve({view,accounts:[]});await f.close();}
});

function plannerAccountSnapshot() {
  return {
    view,
    accounts: [{
      id: choice.plannerAccountId,
      providerId: "codex" as const,
      label: "A",
      kind: "subscription" as const,
      createdAt: "now",
      updatedAt: "now",
    }],
  };
}

function holdOriginalAccountRead(f: Awaited<ReturnType<typeof fixture>>) {
  const entered = deferred<void>();
  const read = deferred<ReturnType<typeof plannerAccountSnapshot>>();
  const originalStore = Object.assign(Object.create(AgentAccountStore.prototype), {
    contextGates: new Map(),
    readPlannerAccounts: async (model: string) => {
      expect(model).toBe(view.model);
      entered.resolve();
      return read.promise;
    },
  });
  f.resolvePlannerSelection.mockImplementation((selection, model, signal) =>
    AgentAccountStore.prototype.resolvePlannerSelection.call(originalStore, selection, model, signal),
  );
  return { entered: entered.promise, release: () => read.resolve(plannerAccountSnapshot()) };
}

it.each([false, true])(
  "rechecks the original model before WebSocket upgrade; drift=%s",
  async (drift) => {
    const f = await fixture();
    const accountRead = holdOriginalAccountRead(f);
    let socket: Awaited<ReturnType<typeof f.connect>> | undefined;
    try {
      await f.app.ready();
      const pending = f.connect(`/ws/voice/audio?${query}`).then(
        (value) => ({ socket: value, error: undefined }),
        (error: unknown) => ({ socket: undefined, error }),
      );
      await accountRead.entered;
      expect(f.app.websocketServer.clients.size).toBe(0);
      expect(f.transcribeStream).not.toHaveBeenCalled();
      if (drift) f.changeModel();
      accountRead.release();
      const result = await pending;
      socket = result.socket;
      if (drift) {
        expect(socket).toBeUndefined();
        expect(result.error).toBeInstanceOf(AggregateError);
        if (!(result.error instanceof AggregateError))
          throw new Error("Changed-model WebSocket admission did not return its original failure.");
        expect(result.error.errors).toEqual(expect.arrayContaining([
          expect.objectContaining({ statusCode: 409 }),
        ]));
        expect(f.app.websocketServer.clients.size).toBe(0);
        expect(f.transcribeStream).not.toHaveBeenCalled();
        expect(f.handleTranscript).not.toHaveBeenCalled();
      } else {
        if (!socket) throw result.error;
        const admittedSocket = socket;
        const completed = new Promise<void>((resolve) => admittedSocket.on("message", (data) => {
          if (JSON.parse(String(data)).type === "result") resolve();
        }));
        admittedSocket.send(JSON.stringify({ type: "start" }));
        admittedSocket.send(Buffer.alloc(256, 1));
        admittedSocket.send(JSON.stringify({ type: "end" }));
        await completed;
        expect(f.transcribeStream).toHaveBeenCalledOnce();
        expect(f.handleTranscript).toHaveBeenCalledOnce();
      }
      expect(f.resolvePlannerSelection).toHaveBeenCalledExactlyOnceWith(choice, view.model, expect.any(AbortSignal));
    } finally {
      accountRead.release();
      socket?.terminate();
      await f.close();
    }
  },
);

it.each(["manual", "upload"])(
  "keeps canceled %s work before dispatch while the original account read waits",
  async (kind) => {
    const f = await fixture();
    const accountRead = holdOriginalAccountRead(f);
    let abortRequest!: () => void;
    f.app.addHook("onRequest", async (request) => {
      abortRequest = () => request.raw.emit("aborted");
    });
    try {
      const pending = f.app.inject(kind === "manual" ? {
        method: "POST",
        url: "/api/voice/transcript",
        payload: { transcript: "run", ...choice },
      } : {
        method: "POST",
        url: `/api/voice/audio?${query}`,
        headers: { "content-type": "audio/webm" },
        payload: Buffer.from("audio"),
      });
      const resultPromise = Promise.resolve(pending);
      await accountRead.entered;
      const signal = f.resolvePlannerSelection.mock.calls[0]![2]!;
      expect(signal.aborted).toBe(false);
      abortRequest();
      expect(signal.aborted).toBe(true);
      accountRead.release();
      const response = await resultPromise;
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(f.resolvePlannerSelection).toHaveBeenCalledOnce();
      expect(f.transcribe).not.toHaveBeenCalled();
      expect(f.handleTranscript).not.toHaveBeenCalled();
    } finally {
      accountRead.release();
      await f.close();
    }
  },
);

it("keeps a canceled WebSocket before upgrade while the original account read waits", async () => {
  const f = await fixture();
  const accountRead = holdOriginalAccountRead(f);
  let abortRequest!: () => void;
  f.app.addHook("onRequest", async (request) => {
    abortRequest = () => request.raw.emit("aborted");
  });
  let socket: Awaited<ReturnType<typeof f.connect>> | undefined;
  try {
    await f.app.ready();
    const pending = f.connect(`/ws/voice/audio?${query}`).then(
      (value) => ({ socket: value, error: undefined }),
      (error: unknown) => ({ socket: undefined, error }),
    );
    await accountRead.entered;
    const signal = f.resolvePlannerSelection.mock.calls[0]![2]!;
    expect(signal.aborted).toBe(false);
    expect(f.app.websocketServer.clients.size).toBe(0);
    abortRequest();
    expect(signal.aborted).toBe(true);
    accountRead.release();
    const result = await pending;
    socket = result.socket;
    expect(socket).toBeUndefined();
    expect(result.error).toBeInstanceOf(AggregateError);
    expect(f.app.websocketServer.clients.size).toBe(0);
    expect(f.resolvePlannerSelection).toHaveBeenCalledOnce();
    expect(f.transcribeStream).not.toHaveBeenCalled();
    expect(f.handleTranscript).not.toHaveBeenCalled();
  } finally {
    accountRead.release();
    socket?.terminate();
    await f.close();
  }
});

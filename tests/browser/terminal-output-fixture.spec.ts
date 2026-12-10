import { expect, test, type WebSocketRoute } from "@playwright/test";
import react from "@vitejs/plugin-react";
import { createServer as createHttpServer, type Server } from "node:http";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { parseTerminalOutputMessage } from "../../packages/shared/src/terminalOutput.js";
import { TerminalOutputFixture } from "./fixtures/terminal-output.js";

function terminalSocket(tabId = "tab with 界") {
  const frames: string[] = [];
  return {
    frames,
    url: () => `ws://fixture.invalid/ws/terminal/${encodeURIComponent(tabId)}`,
    send: (frame: string) => {
      frames.push(frame);
    },
    messages: () =>
      frames.map((frame) => {
        const message = parseTerminalOutputMessage(frame);
        expect(message).toBeDefined();
        return message!;
      }),
  };
}

test("attaches the decoded tab identity before any output", () => {
  const socket = terminalSocket();
  TerminalOutputFixture.attach(socket);
  expect(socket.messages()).toEqual([
    {
      type: "attached",
      tabId: "tab with 界",
      sessionAllocationId: "fixture-session:tab with 界",
      attachmentId: expect.any(String),
      connectionId: expect.any(String),
      sequence: 0,
      resumeIdentity: null,
    },
  ]);
});

test("binds replay and live output to one contiguous sequence without changing payloads", () => {
  const socket = terminalSocket();
  const output = TerminalOutputFixture.attach(socket);
  const screen = { data: "\x1bc界 café\r\n", cols: 120, rows: 40 };
  output.screen(screen);
  output.data("");
  output.data("\x1b[32mlive output\r\n");
  const [attached, ...messages] = socket.messages();
  const { tabId, sessionAllocationId, attachmentId, connectionId } = attached;
  const binding = { tabId, sessionAllocationId, attachmentId, connectionId };
  expect(messages).toEqual([
    { ...binding, ...screen, type: "screen", sequence: 1 },
    { ...binding, type: "data", data: "", sequence: 2 },
    { ...binding, type: "data", data: "\x1b[32mlive output\r\n", sequence: 3 },
  ]);
});

test("reconnects the same allocation with fresh attachment and connection identities and sequence zero", () => {
  const first = terminalSocket("same-tab");
  TerminalOutputFixture.attach(first).data("before close");
  const next = terminalSocket("same-tab");
  TerminalOutputFixture.attach(next).screen({
    data: "replay",
    cols: 80,
    rows: 24,
  });
  const previous = first.messages()[0];
  const [attached, replay] = next.messages();
  expect(attached.tabId).toBe(previous.tabId);
  expect(attached.sessionAllocationId).toBe(previous.sessionAllocationId);
  expect(attached.attachmentId).not.toBe(previous.attachmentId);
  expect(attached.connectionId).not.toBe(previous.connectionId);
  expect(attached.sequence).toBe(0);
  expect(replay.sequence).toBe(1);
  expect(replay.attachmentId).toBe(attached.attachmentId);
  expect(replay.connectionId).toBe(attached.connectionId);
});

test("keeps concurrent terminal bindings and sequences independent", () => {
  const first = terminalSocket("first");
  const second = terminalSocket("second");
  const firstOutput = TerminalOutputFixture.attach(first);
  const secondOutput = TerminalOutputFixture.attach(second);
  firstOutput.data("first output");
  secondOutput.data("second output");
  firstOutput.data("more first output");
  expect(first.messages().map((message) => message.sequence)).toEqual([
    0, 1, 2,
  ]);
  expect(second.messages().map((message) => message.sequence)).toEqual([0, 1]);
  expect(first.messages()[0].sessionAllocationId).not.toBe(
    second.messages()[0].sessionAllocationId,
  );
  expect(first.messages()[0].attachmentId).not.toBe(
    second.messages()[0].attachmentId,
  );
  expect(first.messages()[0].connectionId).not.toBe(
    second.messages()[0].connectionId,
  );
});

test("preserves real attachment and broker resume identities", () => {
  const socket = terminalSocket("broker-tab");
  const attachment = {
    sessionAllocationId: "real-session",
    attachmentId: "real-attachment",
    resumeIdentity: {
      brokerInstanceId: "broker-instance",
      allocationId: "broker-allocation",
    },
  };
  TerminalOutputFixture.attach(socket, attachment).data("broker output");
  const [attached, data] = socket.messages();
  expect(attached).toMatchObject({
    ...attachment,
    tabId: "broker-tab",
    type: "attached",
    sequence: 0,
  });
  expect(data).toMatchObject({
    sessionAllocationId: attachment.sessionAllocationId,
    attachmentId: attachment.attachmentId,
    sequence: 1,
  });
});

test("does not make legacy bare output valid for the production parser", () => {
  expect(
    parseTerminalOutputMessage(JSON.stringify({ type: "data", data: "bare" })),
  ).toBeUndefined();
  expect(
    parseTerminalOutputMessage(
      JSON.stringify({ type: "screen", data: "bare", cols: 80, rows: 24 }),
    ),
  ).toBeUndefined();
});

test.describe("fixture output through TerminalPanel", () => {
  let server: ViteDevServer;
  let httpServer: Server;
  let baseUrl: string;

  test.beforeAll(async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    httpServer = createHttpServer();
    server = await createServer({
      configFile: false,
      root: repoRoot,
      plugins: [react()],
      resolve: {
        alias: {
          "@cloudx/shared": path.join(repoRoot, "packages/shared/src/index.ts"),
        },
      },
      server: { middlewareMode: { server: httpServer }, ws: false },
      optimizeDeps: { entries: ["tests/browser/fixtures/terminal-copy.html"] },
    });
    httpServer.on("request", server.middlewares);
    await new Promise<void>((resolve) =>
      httpServer.listen(0, "127.0.0.1", resolve),
    );
    const address = httpServer.address();
    if (!address || typeof address === "string")
      throw new Error("Missing terminal fixture port.");
    baseUrl = `http://127.0.0.1:${address.port}/tests/browser/fixtures/terminal-copy.html`;
  });

  test.afterAll(async () => {
    await server?.close();
    await new Promise<void>((resolve, reject) =>
      httpServer.close((error) => (error ? reject(error) : resolve())),
    );
  });

  test.beforeEach(async ({ page }) => {
    await page.route("**/api/tabs/*/terminal-capabilities", (route) =>
      route.fulfill({
        json: { tabId: "copy-tab", providerId: "codex", commandCapture: false },
      }),
    );
  });

  test("preserves selection across a fresh attachment and accepts input after replay", async ({
    page,
  }) => {
    const connections: WebSocketRoute[] = [];
    const input: string[] = [];
    await page.routeWebSocket("**/ws/terminal/*", (socket) => {
      const output = TerminalOutputFixture.attach(socket);
      connections.push(socket);
      socket.onMessage((message) => {
        const event = JSON.parse(String(message));
        if (event.type === "input") input.push(event.data);
      });
      output.screen({
        data: connections.length === 1 ? "saved selection" : "replayed output",
        cols: 80,
        rows: 24,
      });
      output.data("\r\nlive output");
    });
    await page.goto(baseUrl);
    await expect(page.locator(".xterm-rows")).toContainText("saved selection");
    await page.evaluate(() =>
      window.testTerminal.select(0, 0, "saved selection".length),
    );
    const preview = page.getByRole("textbox", {
      name: "Selected terminal text",
    });
    await expect(preview).toHaveValue("saved selection");
    await connections[0].close({ code: 1000 });
    await expect.poll(() => connections.length).toBe(2);
    await expect(page.locator(".xterm-rows")).toContainText("replayed output");
    await expect(page.locator(".xterm-rows")).toContainText("live output");
    await expect(preview).toHaveValue("saved selection");
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("after reconnect");
    await expect.poll(() => input.join("")).toBe("after reconnect");
  });
});

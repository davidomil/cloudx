import { expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  startTerminalBroker,
  stopTestProcess,
} from "../../scripts/test-terminal-broker.mjs";
import {
  cleanupTerminalRecovery,
  type TerminalRecoveryOperations,
} from "../../scripts/test-terminal-recovery.mjs";

import { terminalSocketPath } from "../../apps/server/src/terminal/TerminalBrokerProtocol.js";
import { createTerminalRecoveryTest } from "./fixtures/terminal-recovery";

const repoRoot = path.resolve(import.meta.dirname, "../..");
let root: string;
let baseUrl: string;
let env: NodeJS.ProcessEnv;
let broker: ChildProcess;
let server: ChildProcess;
let logs = "";
let operations: TerminalRecoveryOperations;
let terminalIdentity: { pid: number; socketPath: string } | undefined;

const fixtureTest = createTerminalRecoveryTest({
  setup: async (owner) => {
    operations = owner;
    root = undefined!;
    server = undefined!;
    broker = undefined!;
    env = undefined!;
    logs = "";
    terminalIdentity = undefined;
    await setupFixture();
  },
  cleanup: async (owner, testInfo) => {
    try {
      await cleanupTerminalRecovery({
        server,
        broker,
        root,
        attachLogs: () =>
          testInfo.attach("terminal-recovery-server.log", {
            body: logs,
            contentType: "text/plain",
          }),
        onStep: (phase, state) => owner.record(phase, { state }),
      });
      for (const child of [server, broker]) {
        if (child)
          expect(child.exitCode !== null || child.signalCode !== null).toBe(
            true,
          );
      }
      if (env?.CLOUDX_DATA_DIR)
        await expect(
          fs.stat(terminalSocketPath(env.CLOUDX_DATA_DIR)),
        ).rejects.toMatchObject({ code: "ENOENT" });
      if (terminalIdentity)
        expect(() => process.kill(terminalIdentity!.pid, 0)).toThrow(
          expect.objectContaining({ code: "ESRCH" }),
        );
      if (root)
        await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await testInfo.attach("terminal-recovery-phases.json", {
        body: JSON.stringify(
          {
            status: testInfo.status,
            node: process.version,
            runtime: await recoveryRuntime(),
            terminalIdentity,
            events: owner.events,
          },
          null,
          2,
        ),
        contentType: "application/json",
      });
    }
  },
});

function test(
  title: string,
  body: (fixtures: { page: Page }) => Promise<void>,
) {
  fixtureTest(title, async ({ page }) =>
    operations.run("recovery behavior", () => body({ page })),
  );
}

async function recoveryRuntime() {
  return Object.fromEntries(
    await Promise.all(
      ["cpu.max", "memory.max", "memory.swap.max"].map(async (name) => [
        name,
        await fs.readFile(`/sys/fs/cgroup/${name}`, "utf8").then(
          (value) => value.trim(),
          (error) => String(error),
        ),
      ]),
    ),
  );
}

async function setupFixture() {
  await fs.access(path.join(repoRoot, "apps/web/dist/index.html"));
  logs = "";
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-modes-"));
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace);
  const imagegen = path.join(
    root,
    "codex-home",
    "skills",
    ".system",
    "imagegen",
  );
  await fs.mkdir(imagegen, { recursive: true });
  await fs.writeFile(
    path.join(imagegen, "SKILL.md"),
    "---\nname: imagegen\ndescription: Browser fixture only.\n---\nFixture data only.\n",
  );
  const fixture = path.join(root, "terminal.py");
  await fs.writeFile(
    fixture,
    `#!/usr/bin/env python3
import os, sys, tty, time, json
from pathlib import Path
tty.setraw(sys.stdin.fileno())
log = Path(${JSON.stringify(path.join(root, "input.bin"))})
log.write_bytes(b'')
Path(${JSON.stringify(path.join(root, "identity.json"))}).write_text(json.dumps({'pid': os.getpid()}))
os.write(1, b'NORMAL-BUFFER\\r\\n\\x1b[?1049h\\x1b[?1h\\x1b[?2004hREADY')
while True:
    data = os.read(0, 65536)
    with log.open('ab') as output:
        output.write(data)
    if data == b'f':
        for _ in range(80):
            os.write(1, b'output-before-update ' * 1024 + b'\\r\\n')
            time.sleep(0.005)
        os.write(1, b'\\x1b[2J\\x1b[HMODE-RECOVERED')
    elif data == b'n':
        os.write(1, b'\\x1b[?1049l')
    elif data == b's':
        os.write(1, b'\\x1b[2J\\x1b[HHEADER\\x1b[2;1Hone\\x1b[3;1Htwo\\x1b[4;1Hthree\\x1b[5;1HFOOTER\\x1b[2;4r\\x1b[4;1H')
    elif data == b't':
        os.write(1, b'\\r\\nNEXT')
    elif data == b'c':
        os.write(1, b'\\x1b[r\\x1b[0m\\x1b[2J\\x1b[HMARKER \\x1b[31')
    elif data == b'C':
        os.write(1, b'mRED\\x1b[0m')
    elif data == b'o':
        os.write(1, b'\\x1b[r\\x1b[2J\\x1b[HMARKER \\x1b]2;recovered')
    elif data == b'O':
        os.write(1, b'-title\\x07DONE')
    elif data == b'm':
        os.write(1, b'\\x1b[2J\\x1b[HMOUSE-READY\\x1b[?1000h\\x1b[?1006h')
    elif data == b'v':
        os.write(1, b'\\x1b[r\\x1b[0m\\x1b[2J\\x1b[HHEADER\\x1b[3;1HITEM: \\x1b[31;3m\\x1b7\\x1b[0m\\x1b[5;1HFOOTER')
    elif data == b'V':
        os.write(1, b'\\x1b8DONE\\x1b[0m')
    elif data == b'g':
        os.write(1, b'\\x1bc\\x1b[1;6H\\x1b[31;3m\\x1b7\\x1b[0m')
        for line in range(100):
            os.write(1, f'\\r\\nLINE-{line:03}'.encode())
        os.write(1, b'\\r\\nSCROLLBACK-READY')
`,
    { mode: 0o755 },
  );
  const port = await new Promise<number>((resolve, reject) => {
    const listener = net.createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address() as net.AddressInfo;
      listener.close(() => resolve(address.port));
    });
  });
  baseUrl = `http://127.0.0.1:${port}`;
  env = {
    ...process.env,
    CLOUDX_ALLOWED_ROOTS: workspace,
    CLOUDX_APP_SERVER_ENABLED: "false",
    CLOUDX_ASSISTANT_BIN: fixture,
    CLOUDX_ASR_URL: "http://127.0.0.1:9",
    CLOUDX_AUTOMATION_START_DISABLED: "true",
    CLOUDX_DATA_DIR: path.join(root, "data"),
    CLOUDX_DOCUMENTATION_URL: "http://127.0.0.1:9",
    CLOUDX_HOST: "127.0.0.1",
    CLOUDX_LOG_LEVEL: "warn",
    CLOUDX_PORT: String(port),
    CODEX_HOME: path.join(root, "codex-home"),
    CODEX_SQLITE_HOME: "",
    SHELL: "/bin/bash",
  };
  operations.signal.throwIfAborted();
  broker = await startTerminalBroker("apps/server/dist/terminal/broker.js", {
    cwd: repoRoot,
    env,
    execArgv: [],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    onSpawn(child) {
      broker = child;
      captureLogs(child);
    },
  });
  await startServer();
}

test("waits for delayed workspace bootstrap before creating the fixture terminal", async ({
  page,
}) => {
  const bootstrap = Promise.withResolvers<void>();
  await page.route("**/api/workspace", async (route) => {
    await bootstrap.promise;
    await route.continue();
  });
  await page.routeWebSocket("**/ws/workspace", async (socket) => {
    await bootstrap.promise;
    socket.connectToServer();
  });

  const opening = openFixtureTerminal(page);
  try {
    await expect(
      page.getByTitle("Workspace windows", { exact: true }),
    ).toHaveText("Window");
    await expect(page.getByTitle("Add tab to this pane")).toBeEnabled();
    // Keep bootstrap pending while the rendered controls are already actionable.
    await delay(1_000);
    await expect(
      page.getByRole("heading", { name: "New tab", exact: true }),
    ).toHaveCount(0);

    bootstrap.resolve();
    await opening;
    await recoverTerminal(page, "socket reconnect");
    await page.keyboard.type("s");
    await expect(page.locator(".xterm-rows > div").first()).toHaveText(
      "HEADER",
    );
  } finally {
    bootstrap.resolve();
    await Promise.allSettled([opening]);
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("keeps scroll margins while restored execution capabilities are revalidated", async ({
  page,
}) => {
  const revalidated = Promise.withResolvers<void>();
  let delayCapabilities = false;
  let pendingCapabilities = 0;
  await page.route("**/api/tabs/*/terminal-capabilities", async (route) => {
    if (delayCapabilities) {
      pendingCapabilities++;
      await revalidated.promise;
    }
    await route.continue();
  });
  try {
    await openFixtureTerminal(page);
    await page.keyboard.type("s");
    const rows = page.locator(".xterm-rows > div");
    await expect(rows.nth(4)).toHaveText("FOOTER");
    delayCapabilities = true;

    await recoverTerminal(page, "web-server restoration");
    await expect.poll(() => pendingCapabilities).toBeGreaterThan(0);
    await page.keyboard.type("t");

    await expect(rows.nth(3)).toHaveText("NEXT");
    await expect(rows.nth(0)).toHaveText("HEADER");
    await expect(rows.nth(1)).toHaveText("two");
    await expect(rows.nth(2)).toHaveText("three");
    await expect(rows.nth(4)).toHaveText("FOOTER");
    await expect(
      page.getByLabel("Codex command details", { exact: true }),
    ).toBeVisible();
  } finally {
    revalidated.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("preserves real xterm screen and input modes after replay truncation, reconnect, server restart, and reload", async ({
  page,
}) => {
  fixtureTest.setTimeout(60_000);
  await openFixtureTerminal(page);
  await page.keyboard.type("f");
  // The verifier shares two CPUs across the browsers, web servers, and brokers.
  await expect(page.locator(".xterm-rows")).toContainText("MODE-RECOVERED", {
    timeout: 20_000,
  });

  await recoverTerminal(page, "socket reconnect");
  await verifyInputModes(page, "socket");

  await recoverTerminal(page, "web-server restoration");
  await verifyInputModes(page, "server");

  await page.reload();
  await verifyInputModes(page, "reload");
  const largePaste = "🙂漢".repeat(50_000);
  const inputStart = (await fs.readFile(path.join(root, "input.bin"))).length;
  await paste(page, largePaste);
  const expectedPaste = Buffer.from(`\x1b[200~${largePaste}\x1b[201~`);
  await expect
    .poll(async () =>
      (await fs.readFile(path.join(root, "input.bin")))
        .subarray(inputStart)
        .equals(expectedPaste),
    )
    .toBe(true);
  await verifyInputModes(page, "after-large-paste");
  await page.keyboard.type("n");
  await expect(page.locator(".xterm-rows")).toContainText("NORMAL-BUFFER");
  await expect(page.locator(".xterm-rows")).not.toContainText("MODE-RECOVERED");
});

test("rebuilds only the web mirror from the browser while the native terminal keeps its identity and input modes", async ({
  page,
}) => {
  await openFixtureTerminal(page);
  await page.keyboard.type("s");
  const rows = page.locator(".xterm-rows > div");
  await expect(rows.nth(0)).toHaveText("HEADER");
  await expect(rows.nth(4)).toHaveText("FOOTER");
  const terminalRowsBefore = await rows.count();
  const identity = await readTerminalIdentity(page);
  const beforeInput = await fs.readFile(path.join(root, "input.bin"));
  const socketsBefore = await page.evaluate(
    () =>
      (window as unknown as { terminalTestSockets: WebSocket[] })
        .terminalTestSockets.length,
  );
  await page.getByText("Terminal connection", { exact: true }).click();
  await page
    .getByRole("button", { name: "Read terminal diagnostics", exact: true })
    .click();
  await expect(page.getByText("Mirror queue:", { exact: false })).toBeVisible();
  await expect(rows).toHaveCount(terminalRowsBefore);
  const response = page.waitForResponse((value) =>
    value.url().endsWith("/terminal-mirror/rebuild"),
  );
  await page
    .getByRole("button", { name: "Rebuild terminal mirror", exact: true })
    .click();
  expect((await response).status()).toBe(200);
  await expect(
    page.getByText(
      "Terminal mirror rebuilt. The native session keeps running.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(rows.nth(0)).toHaveText("HEADER");
  await expect(rows.nth(4)).toHaveText("FOOTER");
  await expect(rows).toHaveCount(terminalRowsBefore);
  expect(await readTerminalIdentity(page)).toEqual(identity);
  expect(await fs.readFile(path.join(root, "input.bin"))).toEqual(beforeInput);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { terminalTestSockets: WebSocket[] })
          .terminalTestSockets.length,
    ),
  ).toBe(socketsBefore);
  await page.screenshot({
    path: `test-results/terminal-mirror/rebuilt-${page.viewportSize()!.width}.png`,
  });
  await page.getByText("Terminal connection", { exact: true }).click();
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("t");
  await expect(rows.nth(3)).toHaveText("NEXT");
  await expect(rows.nth(4)).toHaveText("FOOTER");
});

test("reattaches after a mirror error while a browser rebuild is pending", async ({
  page,
}) => {
  await openFixtureTerminal(page);
  const identity = await readTerminalIdentity(page);
  const beforeInput = await fs.readFile(path.join(root, "input.bin"));
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/tabs/*/terminal-mirror/rebuild", async (route) => {
    requested.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await page.getByText("Terminal connection", { exact: true }).click();
    await page
      .getByRole("button", { name: "Rebuild terminal mirror", exact: true })
      .click();
    await requested.promise;
    await page.evaluate(() => {
      const socket = (
        window as unknown as { terminalTestSockets: WebSocket[] }
      ).terminalTestSockets.at(-1)!;
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "terminal-error",
            message:
              "The pending attachment was replaced. Rebuild this terminal mirror.",
          }),
        }),
      );
    });
    await expect(
      page.getByRole("heading", { name: "Terminal recovery", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".xterm-rows")).toHaveCount(0);
    release.resolve();
    await expect(
      page.getByText(
        "Terminal mirror rebuilt. The native session keeps running.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Terminal recovery", exact: true }),
    ).toHaveCount(0);
    await expect(page.locator(".xterm-rows")).toContainText("READY");
    expect(await readTerminalIdentity(page)).toEqual(identity);
    expect(await fs.readFile(path.join(root, "input.bin"))).toEqual(
      beforeInput,
    );
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { terminalTestSockets: WebSocket[] })
            .terminalTestSockets.length,
      ),
    ).toBe(2);
    expect(
      await page.evaluate(
        () =>
          (
            window as unknown as { terminalTestSockets: WebSocket[] }
          ).terminalTestSockets.filter(
            (socket) => socket.readyState === WebSocket.OPEN,
          ).length,
      ),
    ).toBe(1);
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

for (const recovery of [
  "socket reconnect",
  "web-server restoration",
] as const) {
  test(`preserves SGR mouse reports after ${recovery}`, async ({ page }) => {
    await openFixtureTerminal(page);
    await page.keyboard.type("m");
    await expect(page.locator(".xterm-rows")).toContainText("MOUSE-READY");
    const reports = await clickTerminalAndReadMouseReports(page);

    await recoverTerminal(page, recovery);

    expect(await clickTerminalAndReadMouseReports(page)).toBe(reports);
  });

  test(`preserves saved cursor position and attributes after ${recovery}`, async ({
    page,
  }) => {
    await openFixtureTerminal(page);
    await page.keyboard.type("v");
    await expect(page.locator(".xterm-rows > div").nth(4)).toHaveText("FOOTER");
    await restoreCursorAndCompleteItem(page);

    await page.keyboard.type("v");
    await expect(page.locator(".xterm-rows > div").nth(2)).toHaveText("ITEM: ");
    await recoverTerminal(page, recovery);

    await restoreCursorAndCompleteItem(page);
  });

  test(`preserves a saved cursor in scrollback when growing after ${recovery}`, async ({
    page,
  }) => {
    await openFixtureTerminal(page);
    const viewport = page.viewportSize()!;
    const rows = page.locator(".xterm-rows > div");
    const originalRows = await rows.count();
    expect(originalRows).toBeLessThan(100);
    const grownViewport = { ...viewport, height: viewport.height + 400 };

    await saveCursorBeforeScrollback(page);
    await growTerminalAndRestoreCursor(page, grownViewport, originalRows);
    const uninterruptedRows = await rows.allTextContents();

    await page.setViewportSize(viewport);
    await expect(rows).toHaveCount(originalRows);
    await saveCursorBeforeScrollback(page);
    await recoverTerminal(page, recovery);

    await growTerminalAndRestoreCursor(page, grownViewport, originalRows);
    await expect(rows).toHaveText(uninterruptedRows);
  });

  test(`preserves scroll margins after ${recovery}`, async ({ page }) => {
    await openFixtureTerminal(page);
    await page.keyboard.type("s");
    const rows = page.locator(".xterm-rows > div");
    await expect(rows.nth(0)).toHaveText("HEADER");
    await expect(rows.nth(4)).toHaveText("FOOTER");

    await recoverTerminal(page, recovery);
    await page.keyboard.type("t");

    await expect(rows.nth(3)).toHaveText("NEXT");
    await expect(rows.nth(0)).toHaveText("HEADER");
    await expect(rows.nth(1)).toHaveText("two");
    await expect(rows.nth(2)).toHaveText("three");
    await expect(rows.nth(4)).toHaveText("FOOTER");
  });

  test(`completes a split CSI sequence after ${recovery}`, async ({ page }) => {
    await openFixtureTerminal(page);
    const firstRow = page.locator(".xterm-rows > div").first();
    await page.keyboard.type("c");
    await expect(firstRow).toHaveText("MARKER ");

    await recoverTerminal(page, recovery);
    await page.keyboard.type("C");

    await expect(firstRow).toHaveText("MARKER RED");
    await expect(firstRow.locator(".xterm-fg-1")).toHaveText("RED");
  });

  test(`completes a split OSC sequence after ${recovery}`, async ({ page }) => {
    await openFixtureTerminal(page);
    const firstRow = page.locator(".xterm-rows > div").first();
    await page.keyboard.type("o");
    await expect(firstRow).toHaveText("MARKER ");

    await recoverTerminal(page, recovery);
    await page.keyboard.type("O");

    await expect(firstRow).toHaveText("MARKER DONE");
  });
}

async function openFixtureTerminal(page: Page) {
  return operations.run("open terminal", () => openTerminal(page));
}

async function openTerminal(page: Page) {
  await page.addInitScript(() => {
    const OriginalWebSocket = window.WebSocket;
    const sockets: WebSocket[] = [];
    const recovery = { screens: 0 };
    Object.assign(window, {
      terminalTestSockets: sockets,
      terminalTestRecovery: recovery,
    });
    window.WebSocket = class extends OriginalWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (!String(url).includes("/ws/terminal/")) return;
        sockets.push(this);
        this.addEventListener("message", (event) => {
          if (JSON.parse(event.data).type === "screen") recovery.screens++;
        });
      }
    };
  });
  await page.goto(baseUrl);
  await expect(
    page.getByTitle("Workspace windows", { exact: true }),
  ).toHaveText("Main");
  await page
    .locator(".workspace-pane.active")
    .getByTitle("Add tab to this pane")
    .click();
  await page.getByLabel("Plugin").selectOption("codex-terminal");
  await page.getByLabel("Title").fill("Terminal mode recovery");
  await expect(
    page.getByLabel("New tab directory", { exact: true }),
  ).toHaveValue(path.join(root, "workspace"));
  const creation = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/tabs",
  );
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const created = await creation;
  expect(created.request().postDataJSON()).toMatchObject({
    cwd: path.join(root, "workspace"),
  });
  expect(created.status(), await created.text()).toBe(201);
  await expect(
    page.getByLabel("Codex command details", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.locator(".terminal-panel").evaluate((panel) => {
        const screen = panel.querySelector(".xterm-screen")!;
        const viewport = panel.querySelector(".xterm-viewport")!;
        return (
          screen.getBoundingClientRect().height <=
          viewport.getBoundingClientRect().height + 0.5
        );
      }),
    )
    .toBe(true);
  await expect(page.locator(".xterm-rows")).toContainText("READY");
  await page.locator(".xterm-helper-textarea").focus();
  terminalIdentity = await readTerminalIdentity(page);
  operations.record("original terminal", terminalIdentity);
}

async function readTerminalIdentity(page: Page) {
  const { pid } = JSON.parse(
    await fs.readFile(path.join(root, "identity.json"), "utf8"),
  );
  const socketPath = await page.evaluate(
    () =>
      new URL(
        (
          window as unknown as { terminalTestSockets: WebSocket[] }
        ).terminalTestSockets.at(-1)!.url,
      ).pathname,
  );
  return { pid, socketPath };
}

async function recoverTerminal(
  page: Page,
  recovery: "socket reconnect" | "web-server restoration",
) {
  return operations.run(recovery, () => restoreTerminal(page, recovery));
}

async function restoreTerminal(
  page: Page,
  recovery: "socket reconnect" | "web-server restoration",
) {
  const screens = await screenCount(page);
  const connections = await page.evaluate(
    () =>
      (window as unknown as { terminalTestSockets: WebSocket[] })
        .terminalTestSockets.length,
  );
  if (recovery === "socket reconnect") {
    await page.evaluate(() => {
      const sockets = (
        window as unknown as { terminalTestSockets: WebSocket[] }
      ).terminalTestSockets;
      sockets.at(-1)!.close(4000, "Test transport interruption");
    });
  } else {
    await operations.run("stop web server for recovery", () =>
      stopTestProcess(server),
    );
    operations.signal.throwIfAborted();
    await startServer();
  }
  await operations.run("transport reconnect", () =>
    page.waitForFunction((previousConnections) => {
      const sockets = (
        window as unknown as { terminalTestSockets: WebSocket[] }
      ).terminalTestSockets;
      return (
        sockets.length > previousConnections &&
        sockets.at(-1)?.readyState === WebSocket.OPEN
      );
    }, connections),
  );
  await operations.run("terminal screen restoration", () =>
    expect
      .poll(() => screenCount(page), { intervals: [100] })
      .toBeGreaterThan(screens),
  );
  expect(await readTerminalIdentity(page)).toEqual(terminalIdentity);
  process.kill(terminalIdentity!.pid, 0);
  operations.record("terminal identity preserved", terminalIdentity);
  await page.locator(".xterm-helper-textarea").focus();
}

async function screenCount(page: Page) {
  return page.evaluate(
    () =>
      (window as unknown as { terminalTestRecovery: { screens: number } })
        .terminalTestRecovery.screens,
  );
}

async function verifyInputModes(page: Page, stage: string) {
  await expect(page.locator(".xterm-rows")).toContainText("MODE-RECOVERED");
  await page.locator(".xterm-helper-textarea").focus();
  const start = (await fs.readFile(path.join(root, "input.bin"))).length;
  await page.keyboard.press("ArrowUp");
  await paste(page, `${stage}-one\n${stage}-two`);
  const expected = `\x1bOA\x1b[200~${stage}-one\r${stage}-two\x1b[201~`;
  await expect
    .poll(async () =>
      (await fs.readFile(path.join(root, "input.bin")))
        .subarray(start)
        .toString(),
    )
    .toBe(expected);
}

async function clickTerminalAndReadMouseReports(page: Page) {
  const start = (await fs.readFile(path.join(root, "input.bin"))).length;
  await page.locator(".xterm-screen").click({ position: { x: 20, y: 10 } });
  const readReports = async () =>
    (await fs.readFile(path.join(root, "input.bin")))
      .subarray(start)
      .toString();
  await expect
    .poll(readReports)
    .toMatch(/^\x1b\[<0;(\d+);(\d+)M\x1b\[<0;\1;\2m$/);
  return readReports();
}

async function restoreCursorAndCompleteItem(page: Page) {
  await page.keyboard.type("V");
  const rows = page.locator(".xterm-rows > div");
  await expect(rows.nth(2)).toHaveText("ITEM: DONE");
  await expect(rows.nth(0)).toHaveText("HEADER");
  await expect(rows.nth(4)).toHaveText("FOOTER");
  const completed = rows.nth(2).locator(".xterm-fg-1");
  await expect(completed).toHaveText("DONE");
  await expect(completed).toHaveCSS("font-style", "italic");
}

async function saveCursorBeforeScrollback(page: Page) {
  await page.keyboard.type("g");
  await expect(page.locator(".xterm-rows")).not.toContainText("DONE");
  await expect(page.locator(".xterm-rows > div").last()).toHaveText(
    "SCROLLBACK-READY",
  );
}

async function growTerminalAndRestoreCursor(
  page: Page,
  viewport: { width: number; height: number },
  originalRows: number,
) {
  return operations.run(
    "scrollback growth and cursor restoration",
    async () => {
      await page.setViewportSize(viewport);
      const rows = page.locator(".xterm-rows > div");
      await expect.poll(() => rows.count()).toBeGreaterThan(originalRows + 10);
      await page.keyboard.type("V");
      const completed = rows.first().locator(".xterm-fg-1");
      await expect(completed).toHaveText("DONE");
      await expect(completed).toHaveCSS("font-style", "italic");
    },
  );
}

async function paste(page: Page, text: string) {
  await page.locator(".xterm-helper-textarea").evaluate((textarea, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    textarea.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
}

function captureLogs(child: ChildProcess) {
  child.stdout?.on("data", (chunk) => {
    logs = (logs + chunk.toString()).slice(-64 * 1024);
  });
  child.stderr?.on("data", (chunk) => {
    logs = (logs + chunk.toString()).slice(-64 * 1024);
  });
}

async function startServer() {
  return operations.run("server health", async (signal) => {
    signal.throwIfAborted();
    server = spawn(process.execPath, ["apps/server/dist/index.js"], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    captureLogs(server);
    await expect
      .poll(
        async () => {
          signal.throwIfAborted();
          if (server.exitCode !== null) throw new Error(logs);
          return fetch(`${baseUrl}/api/health`, { signal }).then(
            async (response) =>
              response.ok ? (await response.json()).status : response.status,
            () => {
              signal.throwIfAborted();
              return 0;
            },
          );
        },
        { timeout: fixtureTest.info().timeout, intervals: [100] },
      )
      .toBe("ok");
  });
}

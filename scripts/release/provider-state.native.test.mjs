import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { AppServerClient } from "../../apps/server/src/appServer/AppServerClient.ts";
import { OwnedAppServerTransport } from "../../apps/server/src/appServer/OwnedAppServerTransport.ts";

const candidate = process.env.CLOUDX_NATIVE_CODEX;
const previous = process.env.CLOUDX_PREVIOUS_NATIVE_CODEX;

// This bounded observation does not issue a production coexistence certificate.
it.skipIf(!candidate || !previous)(
  "observes concurrent native domain writers and exact resume across the explicitly supplied runtime pair",
  async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-provider-domain-native-"),
    );
    const home = path.join(root, "native-state");
    const clients = [];
    const requests = [];
    const answer = "The isolated provider domain turn completed.";
    const provider = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        requests.push(JSON.parse(body));
        const item = {
          type: "message",
          id: "msg_domain",
          role: "assistant",
          phase: "final_answer",
          status: "completed",
          content: [{ type: "output_text", text: answer, annotations: [] }],
        };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of [
          {
            type: "response.created",
            response: { id: "resp_domain", status: "in_progress", output: [] },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, status: "in_progress", content: [] },
          },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: "resp_domain",
              status: "completed",
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ])
          response.write(
            `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          );
        response.end();
      });
    });
    await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
    try {
      await fs.mkdir(home, { mode: 0o700 });
      const configuration = [
        "check_for_update_on_startup = false",
        'model = "cloudx-native"',
        'model_provider = "cloudx-native"',
        'approval_policy = "never"',
        'sandbox_mode = "danger-full-access"',
        "[model_providers.cloudx-native]",
        'name = "Isolated domain fixture"',
        `base_url = "http://127.0.0.1:${provider.address().port}/v1"`,
        'wire_api = "responses"',
        "requires_openai_auth = false",
        `[projects.${JSON.stringify(root)}]`,
        'trust_level = "trusted"',
        "",
      ].join("\n");
      await fs.writeFile(path.join(home, "config.toml"), configuration);
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        CODEX_HOME: home,
        CODEX_SQLITE_HOME: home,
      };
      const open = async (command) => {
        expect(path.isAbsolute(command)).toBe(true);
        const version = execFileSync(command, ["--version"], {
          env,
          encoding: "utf8",
        }).trim();
        expect(version).toMatch(/^codex-cli \d+\.\d+\.\d+/);
        const transport = await OwnedAppServerTransport.create({
          tabId: `native-domain-${clients.length}`,
          command,
          configurationArgs: [],
          cwd: root,
          env,
        });
        const client = new AppServerClient(transport);
        const completed = new Set();
        transport.onMessage((message) => {
          if (message.method === "turn/completed")
            completed.add(message.params.turn.id);
        });
        let closed = false;
        const close = async () => {
          if (closed) return;
          closed = true;
          try {
            await transport.finish();
          } finally {
            client.close();
            await transport.terminate();
          }
        };
        clients.push({ close });
        await client.initialize();
        const start = async () =>
          (
            await client.request("thread/start", {
              cwd: root,
              model: "cloudx-native",
              modelProvider: "cloudx-native",
              approvalPolicy: "never",
              sandbox: "danger-full-access",
              ephemeral: false,
            })
          ).thread;
        const turn = async (threadId, text) => {
          const result = await client.request("turn/start", {
            threadId,
            input: [{ type: "text", text, text_elements: [] }],
          });
          await expect
            .poll(() => completed.has(result.turn.id), { timeout: 10_000 })
            .toBe(true);
        };
        return { client, start, turn, close, version };
      };
      const original = await open(previous);
      const retained = await original.start();
      await original.turn(
        retained.id,
        "Retain this exact native conversation across the isolated runtime switch.",
      );
      await expect
        .poll(async () => fs.readFile(retained.path, "utf8").catch(() => ""), {
          timeout: 5_000,
        })
        .toContain(answer);
      await original.close();
      const concurrentOriginal = await open(previous);
      const concurrent = await concurrentOriginal.start();
      const selected = await open(candidate);
      const resumed = (
        await selected.client.request("thread/resume", {
          threadId: retained.id,
          excludeTurns: false,
        })
      ).thread;
      expect(resumed.id).toBe(retained.id);
      await Promise.all([
        selected.turn(
          retained.id,
          "Complete the resumed conversation with the selected runtime.",
        ),
        concurrentOriginal.turn(
          concurrent.id,
          "Complete independent concurrent work with the original runtime.",
        ),
      ]);
      await selected.close();
      await concurrentOriginal.close();
      const rollback = await open(previous);
      const recovered = (
        await rollback.client.request("thread/resume", {
          threadId: retained.id,
          excludeTurns: false,
        })
      ).thread;
      expect(recovered.id).toBe(retained.id);
      const transcript = await fs.readFile(recovered.path, "utf8");
      expect(transcript).toContain("Retain this exact native conversation");
      expect(transcript).toContain("Complete the resumed conversation");
      expect(await fs.readFile(path.join(home, "config.toml"), "utf8")).toBe(
        configuration,
      );
      expect(requests.length).toBeGreaterThanOrEqual(3);
      await rollback.close();
    } finally {
      for (const native of clients.reverse()) await native.close();
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  45_000,
);

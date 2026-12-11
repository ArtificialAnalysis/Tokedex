import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

import { headlessAgentBin } from "./headless-agent-bins.ts";
import { makeTreeWritable } from "./headless-agents.ts";
import { vibeSteps } from "./headless-agent-evidence.ts";
import { enforceClientPinsForRun } from "./pins.ts";
import { smokeEnvironment } from "./process.ts";
import { closeServer, listenLoopback, readJsonBody } from "../targets/http.ts";

test("Vibe runs a native Chat tool from streamed argument fragments and asks for usage", async ({
  onTestFinished,
  signal,
}) => {
  await enforceClientPinsForRun(["mistral-vibe"]);
  const home = await mkdtemp(join(tmpdir(), "vibe-native-chat-"));
  onTestFinished(async () => {
    await makeTreeWritable(home);
    await rm(home, { recursive: true, force: true });
  });
  const marker = randomUUID();
  await writeFile(join(home, "receipt.txt"), marker);
  const requests: {
    stream_options?: { include_usage?: boolean };
    messages: { role: string; content?: unknown }[];
  }[] = [];
  const server = createServer(async (req, res) => {
    if (
      req.url !== "/v1/chat/completions" ||
      req.method !== "POST" ||
      requests.length >= 2
    ) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = (await readJsonBody(
        req,
        1024 * 1024,
      )) as (typeof requests)[number];
      requests.push(body);
      const first = requests.length === 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (choices: unknown[], usage?: object) =>
        res.write(
          "data: " +
            JSON.stringify({
              id: "sample",
              model: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              choices,
              usage,
            }) +
            "\n\n",
        );
      if (first) {
        chunk([
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_bash",
                  type: "function",
                  function: { name: "bash", arguments: "" },
                },
              ],
            },
          },
        ]);
        chunk([
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  type: null,
                  function: {
                    name: null,
                    arguments: JSON.stringify({ command: "cat receipt.txt" }),
                  },
                },
              ],
            },
          },
        ]);
      } else {
        const output = body.messages.findLast(
          (m) => m.role === "tool",
        )?.content;
        const text = JSON.stringify(output)?.includes(marker)
          ? marker
          : "missing tool output";
        chunk([{ index: 0, delta: { role: "assistant", content: text } }]);
      }
      chunk([
        { index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" },
      ]);
      if (body.stream_options?.include_usage) {
        chunk([], {
          prompt_tokens: 100,
          completion_tokens: 10,
          total_tokens: 110,
        });
      }
      res.end("data: [DONE]\n\n");
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });
  const origin = await listenLoopback(server);
  onTestFinished(() => closeServer(server));
  const configDir = join(home, ".vibe");
  await mkdir(configDir);
  await writeFile(
    join(configDir, "config.toml"),
    [
      "experimental_target_runtime = true",
      "enable_subagents = false",
      "enable_background_processes = false",
      'active_model = "probe"',
      "[[providers]]",
      'name = "fixture"',
      'backend = "generic"',
      'api_style = "openai"',
      'api_key_env_var = "VIBE_FIXTURE_KEY"',
      `api_base = "${origin}/v1"`,
      "[[models]]",
      'name = "fixture"',
      'provider = "fixture"',
      'alias = "probe"',
    ].join("\n"),
  );
  const { stdout } = await promisify(execFile)(
    headlessAgentBin("mistral-vibe", {}),
    [
      "-p",
      "Read receipt.txt with bash and report its contents.",
      "--enabled-tools",
      "bash",
      "--auto-approve",
      "--output",
      "json",
    ],
    {
      cwd: home,
      env: {
        ...smokeEnvironment(),
        HOME: home,
        VIBE_HOME: configDir,
        VIBE_FIXTURE_KEY: "offline",
      },
      signal,
    },
  );
  expect(requests.map((body) => body.stream_options?.include_usage)).toEqual([
    true,
    true,
  ]);
  expect(vibeSteps(stdout).at(-1)).toEqual({ kind: "answer", text: marker });
});

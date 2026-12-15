import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serve } from "@hono/node-server";
import { computeMasterKeyVerifier, mintVirtualKey } from "@tokedex/gateway";
import { beforeAll, test } from "vitest";

import { executeCell } from "../clients/index.ts";
import { clientBinaries, enforceClientPinsForRun } from "../clients/pins.ts";
import { COPILOT_SHELL_TOOL } from "../config/client-tools.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import { advertisedToolNames, toolOutputAfter } from "../mock/classify.ts";
import {
  createCompiledGatewayApp,
  createCompiledGatewayDepsFromStore,
  createInstalledCompiledGatewayAuthority,
} from "../targets/compiled-gateway-dist.ts";
import { createProjectedNativeReply } from "../targets/compiled-client-native-replies.ts";
import { closeServer } from "../targets/http.ts";

const EFFORT = "low";
const UPSTREAM = "fixture-unlisted-model";
const PROVIDER_KEY = "fixture-provider-key";
const COMMAND = `printf ${TOOL_MARKER}`;
const PROVIDER_PROTOCOL = "openai.chat-completions";
const CASES = [
  {
    client: "codex-cli",
    protocol: "responses",
    slug: "fixture/codex",
  },
  {
    client: "claude-cli",
    protocol: "messages",
    slug: "fixture/claude-sonnet-5",
  },
  {
    client: "copilot-cli",
    protocol: "responses",
    slug: "fixture/copilot",
  },
] as const;

beforeAll(() =>
  enforceClientPinsForRun(
    CASES.map(({ client }) => client),
    { record: true },
  ),
);

for (const { client, protocol, slug } of CASES) {
  const subject =
    client === "codex-cli"
      ? "after Codex requires search on an unlisted model, a separate Responses control"
      : client;
  test.concurrent(
    `${subject} forwards its effort to a provider-hosted model through the compiled gateway`,
    async ({ onTestFinished }) => {
      const temporaryRoot = await mkdtemp(
        join(tmpdir(), "tokedex-hosted-effort-"),
      );
      onTestFinished(() => rm(temporaryRoot, { recursive: true, force: true }));
      const environment = {
        TOKEDEX_VERIFIER_ROOT: "0".repeat(64),
        FIREWORKS_API_KEY: PROVIDER_KEY,
      };
      const virtual = mintVirtualKey(undefined, environment);
      const { authority } = createInstalledCompiledGatewayAuthority();
      const disabled: unknown[] = [];
      const attempts: unknown[] = [];
      const declarations: unknown[][] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        const body = (await request.json()) as Record<string, unknown>;
        if (path.endsWith("/count_tokens"))
          return Response.json({ input_tokens: 10 });
        assert.ok(path.endsWith("/chat/completions"), path);
        assert.equal(body.model, UPSTREAM);
        assert.equal(
          request.headers.get("authorization"),
          `Bearer ${PROVIDER_KEY}`,
        );
        attempts.push(body.reasoning_effort);
        const tool =
          toolOutputAfter("chat-completions", body, TOOL_MARKER).length > 0
            ? undefined
            : (() => {
                const name =
                  client === "codex-cli"
                    ? "exec_command"
                    : client === "claude-cli"
                      ? "Bash"
                      : COPILOT_SHELL_TOOL;
                assert.ok(
                  advertisedToolNames("chat-completions", body).includes(name),
                  `provider request advertises ${name}`,
                );
                return {
                  id: "call_fixture_shell",
                  name,
                  arguments:
                    client === "codex-cli"
                      ? { cmd: COMMAND }
                      : {
                          command: COMMAND,
                          description: "Print the test marker",
                        },
                };
              })();
        return createProjectedNativeReply({
          providerDialectId: PROVIDER_PROTOCOL,
          model: UPSTREAM,
          stream: body.stream === true,
          text: `${TOOL_MARKER}. 97 is prime.`,
          ...(tool === undefined ? {} : { tool }),
        });
      };
      const { app, runtime } = createCompiledGatewayApp(
        createCompiledGatewayDepsFromStore({
          authority,
          installed: authority,
          baseEnv: environment,
          fetchImpl,
          operatorModels: {
            policy: { allowPrivateNetworkOrigins: false },
            onDisabled: (problem) => disabled.push(problem),
          },
          state: {
            config: {
              server: {
                port: 0,
                masterKeyVerifier: computeMasterKeyVerifier(
                  "fixture-master",
                  environment,
                ),
              },
              virtualKeys: [virtual.entry],
            },
            adminConfiguration: {
              schemaVersion: "admin-configuration.v2",
              aliases: { sourceEdits: {}, addresses: {} },
              publication: {
                baselineDigest: "",
                inputsDigest: "",
                outputDigest: "",
                bindingDigest: "",
              },
              customModels: [
                {
                  publicModelId: slug,
                  provider: "fireworks",
                  upstreamModelId: UPSTREAM,
                  protocol: PROVIDER_PROTOCOL,
                  listed: true,
                },
              ],
            },
          },
        }),
      );
      onTestFinished(() => runtime.close());
      assert.deepEqual(disabled, []);
      let server: ReturnType<typeof serve>;
      const baseUrl = await new Promise<string>((resolveOrigin, reject) => {
        server = serve(
          {
            fetch: async (request) => {
              if (
                client === "codex-cli" &&
                new URL(request.url).pathname === "/v1/responses"
              ) {
                const body = (await request.clone().json()) as {
                  tools: unknown[];
                };
                declarations.push(body.tools);
              }
              return app.fetch(request);
            },
            hostname: "127.0.0.1",
            port: 0,
          },
          ({ port }) => resolveOrigin(`http://127.0.0.1:${port}`),
        );
        server.once("error", reject);
      });
      onTestFinished(() => closeServer(server));
      const agentTurn = executeCell(
        {
          id: `hosted-effort-${client}`,
          scenario: "agent-tool-turn",
          client,
          protocol,
          slug,
          fidelity: "best_effort",
          static_limitation: undefined,
        },
        {
          ...clientBinaries(),
          stirrupPython: "",
          temporaryRoot,
          apiKey: virtual.token,
          baseUrl,
          contextWindow: 32768,
          reasoningEffort: EFFORT,
          requestHeaders: {},
        },
      );
      if (client === "codex-cli") {
        await assert.rejects(
          agentTurn,
          /422 Unprocessable Entity: This route cannot preserve the requested web search/u,
        );
        assert.ok(declarations.length > 0);
        for (const tools of declarations)
          assert.ok(
            tools.some(
              (tool) =>
                typeof tool === "object" &&
                tool !== null &&
                "type" in tool &&
                tool.type === "web_search" &&
                "external_web_access" in tool &&
                tool.external_web_access === false,
            ),
          );
        assert.deepEqual(attempts, []);
        // Separate protocol control. The unlisted model can still forward low
        // effort for both turns of an ordinary function-only Responses request.
        const call = async (input: unknown) => {
          const response = await fetch(baseUrl + "/v1/responses", {
            method: "POST",
            headers: {
              authorization: "Bearer " + virtual.token,
              "content-type": "application/json",
              "x-tokedex-fidelity-policy": "best_effort",
            },
            body: JSON.stringify({
              model: slug,
              input,
              reasoning: { effort: EFFORT },
              tools: [
                {
                  type: "function",
                  name: "exec_command",
                  parameters: {
                    type: "object",
                    properties: { cmd: { type: "string" } },
                  },
                },
              ],
            }),
          });
          const reply = (await response.json()) as {
            output: { type: string; call_id: string }[];
          };
          assert.equal(response.status, 200, JSON.stringify(reply));
          return reply.output;
        };
        const question = { role: "user", content: "Print " + TOOL_MARKER };
        const first = await call([question]);
        const tool = first.find((item) => item.type === "function_call");
        assert.ok(tool?.call_id);
        const final = await call([
          question,
          tool,
          {
            type: "function_call_output",
            call_id: tool.call_id,
            output: TOOL_MARKER,
          },
        ]);
        assert.ok(final.some((item) => item.type === "message"));
      } else await agentTurn;
      assert.ok(
        attempts.length >= 2,
        "tool request and follow-up reach the provider",
      );
      assert.ok(
        attempts.every((effort) => effort === EFFORT),
        JSON.stringify(attempts),
      );
    },
  );
}

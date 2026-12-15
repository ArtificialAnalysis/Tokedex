import assert from "node:assert/strict";
import { test } from "vitest";
import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";
import { CompiledGroupEngine } from "@tokedex/engine";
import {
  anthropicMessagesDialectBinding,
  openAiChatDialectBinding,
  openAiResponsesDialectBinding,
} from "../../../packages/engine/dist/serving/standard-bindings.js";
import { inspectAdmittedRouterRankings } from "../../../packages/engine/dist/catalogue/compiled-groups.js";
import { getInstalledRouterPlan } from "../../../packages/provider-runtime-assets/dist/trusted-composition.js";
import { getCompiledProviderConfiguration } from "../../../packages/provider-runtime-assets/dist/compiled-runtime-authority.js";

const plan = getInstalledRouterPlan();
const authority = getCompiledProviderConfiguration();
const groups = new Map(
  authority.deploymentGroups.map((group) => [group.groupId, group]),
);
const rankings = inspectAdmittedRouterRankings(plan);

// Four native provider replies to the same request. The offline transport
// carries the identity that the real engine selected while authorizing it.
const proofTool = {
  type: "function" as const,
  name: "read_proof",
  description: "Read the proof",
  parameters: { type: "object", properties: {} },
};

function upstreamReply(dialect: string, model: string, useTool: boolean) {
  const message = { role: "assistant", content: "ok" };
  switch (dialect) {
    case "openai.chat-completions":
      return {
        id: "test",
        object: "chat.completion",
        model,
        created: 1,
        choices: [
          {
            index: 0,
            message: useTool
              ? {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_proof",
                      type: "function",
                      function: { name: proofTool.name, arguments: "{}" },
                    },
                  ],
                }
              : message,
            finish_reason: useTool ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
    case "openai.responses":
      return {
        id: "resp_test",
        object: "response",
        model,
        status: "completed",
        output: useTool
          ? [
              {
                type: "function_call",
                id: "fc_proof",
                call_id: "call_proof",
                name: proofTool.name,
                arguments: "{}",
                status: "completed",
              },
            ]
          : [
              {
                id: "msg_test",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "ok", annotations: [] }],
              },
            ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
    case "anthropic.messages":
      return {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model,
        content: useTool
          ? [
              {
                type: "tool_use",
                id: "toolu_proof",
                name: proofTool.name,
                input: {},
              },
            ]
          : [{ type: "text", text: "ok" }],
        stop_reason: useTool ? "tool_use" : "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    case "google.generate-content":
      return {
        responseId: "test",
        modelVersion: model,
        candidates: [
          {
            content: {
              role: "model",
              parts: useTool
                ? [{ functionCall: { name: proofTool.name, args: {} } }]
                : [{ text: "ok" }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 1,
          candidatesTokenCount: 1,
          totalTokenCount: 2,
        },
      };
    default:
      throw new Error(`Missing offline provider reply for ${dialect}`);
  }
}

for (const router of plan.modelGroups.filter((row) => row.enabled)) {
  test(`${router.publicModelId} reaches each eligible Group as its only ready candidate`, async () => {
    let ready = new Set<string>();
    const calls: string[] = [];
    let useTool = false;
    const engine = new CompiledGroupEngine(
      plan.input,
      plan.createComposition(),
      {
        authentication: {
          isReady: ({ deployment }) => ready.has(deployment.deploymentId),
          resolve:
            ({ deployment }, operation) =>
            async (request) => ({
              ...request.headers,
              "x-test-deployment": deployment.deploymentId,
              "x-test-wire": operation.providerDialectId,
              "x-test-model": deployment.upstreamModelId,
            }),
        },
        continuationStore: createInMemoryContinuationLeaseStore(),
        // The synthetic endpoint label must also be a valid region for signed hosts.
        slotResolver: { resolve: () => "zz-synthetic-1" },
        fetchImpl: async (input, init) => {
          const outgoing = new Request(input, init);
          const headers = outgoing.headers;
          if (useTool)
            assert.match(
              JSON.stringify((await outgoing.json()).tools),
              /"name":"read_proof"/u,
              "the selected provider must receive the declared tool",
            );
          const id = headers.get("x-test-deployment");
          assert.ok(id && ready.has(id), `unexpected dispatch to ${id}`);
          calls.push(id);
          return Response.json(
            upstreamReply(
              headers.get("x-test-wire")!,
              headers.get("x-test-model")!,
              useTool,
            ),
          );
        },
      },
    );
    for (const route of router.clientDialects) {
      const ranking = rankings.find(
        (row) =>
          row.modelGroupId === router.modelGroupId &&
          row.id === route.clientDialectId,
      )!;
      const authored = router.models.flatMap((model) =>
        model.deploymentGroups
          .filter((group) => group.clientDialectId === route.clientDialectId)
          .map((group) => group.groupId),
      );
      assert.deepEqual(
        route.candidates.map((candidate) => candidate.groupId).sort(),
        authored.sort(),
      );
      for (const candidate of route.candidates) {
        const group = groups.get(candidate.groupId)!;
        const label = `${router.publicModelId} / ${candidate.groupId}`;
        ready = new Set(group.deploymentIds);
        calls.length = 0;
        useTool = group.capabilities.includes("tools.function-roundtrip");
        const ranked = ranking.ranking.order.includes(candidate.modelId);
        const explicit = ranking.efforts?.byEffort.find((slot) =>
          slot.ranking.order.includes(candidate.modelId),
        );
        const disabled = ranking.efforts?.disabled.order.includes(
          candidate.modelId,
        );
        const effort = explicit?.effort ?? (disabled ? "none" : undefined);
        const model = router.publicModelId;
        const messages = [{ role: "user", content: "Hello" }];
        const native =
          route.clientDialectId === "anthropic.messages"
            ? anthropicMessagesDialectBinding().codec.decode({
                model,
                messages,
                max_tokens: 4096,
                ...(useTool
                  ? {
                      tools: [
                        {
                          name: proofTool.name,
                          description: proofTool.description,
                          input_schema: proofTool.parameters,
                        },
                      ],
                    }
                  : {}),
                ...(effort && effort !== "none"
                  ? {
                      thinking: { type: "adaptive" },
                      output_config: { effort },
                    }
                  : {}),
              })
            : route.clientDialectId === "openai.responses"
              ? openAiResponsesDialectBinding().codec.decode({
                  model,
                  input: "Hello",
                  store: false,
                  ...(useTool ? { tools: [proofTool] } : {}),
                  ...(effort ? { reasoning: { effort } } : {}),
                })
              : openAiChatDialectBinding().codec.decode({
                  model,
                  messages,
                  ...(useTool
                    ? {
                        tools: [
                          {
                            type: "function",
                            function: {
                              name: proofTool.name,
                              description: proofTool.description,
                              parameters: proofTool.parameters,
                            },
                          },
                        ],
                      }
                    : {}),
                  ...(effort ? { reasoning_effort: effort } : {}),
                });
        const request = {
          ...native,
          fidelity: "best_effort" as const,
        };
        const address = {
          tenantId: authority.tenantId,
          publicModelId: router.publicModelId,
          clientDialectId: route.clientDialectId,
        };
        let why: unknown;
        const served: string[] = [];
        const run = () =>
          engine.respond(address, request, {
            ownerKey: "fixture",
            onServingReceipt(receipt) {
              assert.notEqual(receipt.kind, "provider-managed");
              if (receipt.kind !== "provider-managed") {
                assert.equal(receipt.serving.modelGroupId, router.modelGroupId);
                served.push(receipt.serving.groupId);
              }
            },
            onModelGroupAdmission: (rows) => {
              why = rows.find((row) => row.groupId === candidate.groupId);
            },
          });
        if (!ranked && !explicit && !disabled) {
          await assert.rejects(run, label);
          assert.deepEqual(calls, [], label);
        } else {
          try {
            const result = await run();
            if (useTool) {
              const call = result.responses[0]?.output.find(
                (item) => item.type === "function_call",
              );
              assert.equal(call?.name, proofTool.name, label);
              assert.deepEqual(JSON.parse(call.arguments), {}, label);
            }
          } catch (cause) {
            throw new Error(label + " " + JSON.stringify(why), { cause });
          }
          assert.equal(calls.length, 1, label);
          assert.deepEqual(served, [candidate.groupId], label);
        }
      }
    }
  });
}

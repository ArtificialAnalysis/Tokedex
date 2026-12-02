import { createEngine, type CompiledEngineOptions } from "@tokedex/engine";
import type {
  CanonicalResponseRequest,
  ProviderContinuationLease,
} from "@tokedex/core/ir";

import { CONTINUATION_TOOL_NAME } from "./continuation-loss.ts";

export async function seedContinuationToolTurn({
  compiled,
  ownerKey,
  clientDialectId,
  model,
  deploymentId,
  callId,
  request,
}: {
  compiled: CompiledEngineOptions["compiled"];
  ownerKey: string;
  clientDialectId: string;
  model: string;
  deploymentId: string;
  callId: string;
  request: CanonicalResponseRequest;
}) {
  const leases: ProviderContinuationLease[] = [];
  let calls = 0;
  const store = compiled.ports.continuationStore;
  const leaseTtlMs =
    compiled.ports.leaseTtlMs ?? compiled.ports.continuationStorageTtlMs;
  const engine = createEngine({
    mode: "compiled",
    compiled: {
      ...compiled,
      ports: {
        ...compiled.ports,
        ...(leaseTtlMs === undefined ? {} : { leaseTtlMs }),
        authentication: {
          ...compiled.ports.authentication,
          isReady: ({ deployment }) => deployment.deploymentId === deploymentId,
        },
        continuationStore: {
          put: async (lease) => {
            await store.put(lease);
            leases.push(structuredClone(lease));
          },
          resolve: (lookup) => store.resolve(lookup),
          consume: (lookup) => store.consume(lookup),
        },
        fetchImpl: async (input, init) => {
          calls += 1;
          const request = new Request(input, init);
          const body = (await request.json()) as { model?: string };
          const path = new URL(request.url).pathname;
          const nativeModel =
            body.model ??
            decodeURIComponent(path.split("/models/")[1]?.split(":")[0] ?? "");
          if (path.endsWith("/responses")) {
            return Response.json({
              id: "continuation_seed_response",
              object: "response",
              model: nativeModel,
              created_at: 1,
              status: "completed",
              output: [
                {
                  type: "function_call",
                  id: "continuation_seed_item",
                  call_id: callId,
                  name: CONTINUATION_TOOL_NAME,
                  arguments: JSON.stringify({ text: "client-owned-result" }),
                  status: "completed",
                },
              ],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            });
          }
          if (path.endsWith("/chat/completions")) {
            return Response.json({
              id: "continuation_seed_response",
              object: "chat.completion",
              model: nativeModel,
              created: 1,
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: callId,
                        type: "function",
                        function: {
                          name: CONTINUATION_TOOL_NAME,
                          arguments: JSON.stringify({
                            text: "client-owned-result",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: {
                prompt_tokens: 1,
                completion_tokens: 1,
                total_tokens: 2,
              },
            });
          }
          if (path.endsWith("/messages")) {
            return Response.json({
              id: "continuation_seed_message",
              type: "message",
              role: "assistant",
              model: nativeModel,
              content: [
                {
                  type: "tool_use",
                  id: callId,
                  name: CONTINUATION_TOOL_NAME,
                  input: { text: "client-owned-result" },
                },
              ],
              stop_reason: "tool_use",
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            });
          }
          if (path.endsWith(":generateContent")) {
            return Response.json({
              responseId: "continuation_seed_response",
              modelVersion: nativeModel,
              candidates: [
                {
                  index: 0,
                  finishReason: "STOP",
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          id: callId,
                          name: CONTINUATION_TOOL_NAME,
                          args: { text: "client-owned-result" },
                        },
                        thoughtSignature: "synthetic-continuation-signature",
                      },
                    ],
                  },
                },
              ],
              usageMetadata: {
                promptTokenCount: 1,
                candidatesTokenCount: 1,
                totalTokenCount: 2,
              },
            });
          }
          throw new Error(`no continuation seed wire for ${path}`);
        },
      },
    },
  });
  const identity = engine.configurationIdentity();
  const result = await engine.respond(
    {
      tenantId: identity.tenantId,
      clientDialectId,
      publicModelId: model,
    },
    { ...request, fidelity: "best_effort" },
    { ownerKey },
  );
  const call = result.responses
    .flatMap((response) => response.output)
    .find((item) => item.type === "function_call");
  if (call?.type !== "function_call" || leases.length === 0 || calls !== 1) {
    throw new Error(
      `continuation seed produced ${leases.length} leases and ${calls} calls without one tool result`,
    );
  }
  if (
    !leases.every(
      (lease) =>
        lease.ownerKey === ownerKey &&
        lease.target.originDeploymentId === deploymentId,
    )
  ) {
    throw new Error(
      "continuation seed escaped its owner or selected deployment",
    );
  }
  return {
    callId: call.callId,
    calls,
    leases,
    revision: identity.configurationRevision,
  };
}

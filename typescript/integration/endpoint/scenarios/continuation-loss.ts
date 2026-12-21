import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from "@tokedex/engine";
import { ONE_SHOT_PROMPT } from "../config/markers.ts";
import { MatrixError } from "../errors.ts";
import {
  compiledRoute,
  type CompiledAuthorityDocument,
} from "../targets/compiled-route.ts";

export function continuationChatEffort(
  authority: CompiledAuthorityDocument,
  model: string,
): "none" | undefined {
  const route = compiledRoute(authority, model, "chat-completions");
  if (route === undefined) return undefined;
  const group = authority.deploymentGroups.find(
    (entry) => entry.groupId === route.groupId,
  );
  const ids =
    group === undefined
      ? (authority.modelGroups
          ?.find((entry) => entry.modelGroupId === route.groupId)
          ?.clientDialects.find(
            (entry) => entry.clientDialectId === "openai.chat-completions",
          )
          ?.candidates.map((entry) => entry.groupId) ?? [])
      : [group.groupId];
  if (ids.length === 0) return undefined;
  // The continuation bodies carry tool history, which a Group that pins
  // effort none for tools serves exactly only when that effort is stated.
  return ids.every((id) =>
    authority.deploymentGroups
      .filter((entry) => entry.groupId === id)
      .map((entry) => singleWireOperation(entry))[0]
      ?.fidelityAdmission?.degradationDecisions?.some(
        (decision) =>
          decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
      ),
  )
    ? "none"
    : undefined;
}

export const CONTINUATION_TOOL_NAME = "client_echo";

export function continuationSeedBody(protocol: string, model: string) {
  const parameters = {
    type: "object",
    properties: { text: { type: "string" } },
  };
  const prompt = ONE_SHOT_PROMPT;
  if (protocol === "responses") {
    return {
      model,
      input: prompt,
      tools: [{ type: "function", name: CONTINUATION_TOOL_NAME, parameters }],
      max_output_tokens: 2048,
      store: false,
    };
  }
  if (protocol === "chat-completions") {
    return {
      model,
      messages: [{ role: "user", content: prompt }],
      tools: [
        {
          type: "function",
          function: { name: CONTINUATION_TOOL_NAME, parameters },
        },
      ],
      max_completion_tokens: 2048,
    };
  }
  if (protocol === "messages") {
    return {
      model,
      messages: [{ role: "user", content: prompt }],
      tools: [{ name: CONTINUATION_TOOL_NAME, input_schema: parameters }],
      max_tokens: 2048,
    };
  }
  throw new MatrixError(`unknown continuation loss protocol ${protocol}`);
}

export function continuationLossBody(
  protocol: string,
  model: string,
  callId: string,
  state?: "thinking",
  chatEffort?: "none",
) {
  if (state !== undefined && protocol !== "messages")
    throw new MatrixError(
      "thinking-state continuation controls require Messages grammar",
    );
  const prompt = ONE_SHOT_PROMPT;
  const argumentsJson = JSON.stringify({ text: "client-owned-result" });
  if (protocol === "responses") {
    return {
      model,
      input: [
        { role: "user", content: prompt },
        {
          type: "function_call",
          call_id: callId,
          name: CONTINUATION_TOOL_NAME,
          arguments: argumentsJson,
        },
        {
          type: "function_call_output",
          call_id: callId,
          output: "client-owned-result",
        },
      ],
      max_output_tokens: 2048,
      store: false,
    };
  }
  if (protocol === "chat-completions") {
    return {
      model,
      messages: [
        { role: "user", content: prompt },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: callId,
              type: "function",
              function: {
                name: CONTINUATION_TOOL_NAME,
                arguments: argumentsJson,
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: callId,
          content: "client-owned-result",
        },
      ],
      max_completion_tokens: 2048,
      ...(chatEffort === undefined ? {} : { reasoning_effort: chatEffort }),
    };
  }
  if (protocol === "messages") {
    return {
      model,
      messages: [
        { role: "user", content: prompt },
        {
          role: "assistant",
          content: [
            ...(state === "thinking"
              ? [
                  {
                    type: "thinking",
                    thinking: "client-owned reasoning",
                    signature: "synthetic-client-thinking-state",
                  },
                ]
              : []),
            {
              type: "tool_use",
              id: callId,
              name: CONTINUATION_TOOL_NAME,
              input: { text: "client-owned-result" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: callId,
              content: "client-owned-result",
            },
          ],
        },
      ],
      max_tokens: 2048,
    };
  }
  throw new MatrixError(`unknown continuation loss protocol ${protocol}`);
}

export type NativeToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};
export type NativeReplyOptions = {
  providerDialectId: string;
  model: string;
  stream: boolean;
  text: string;
  tool?: NativeToolCall;
};

function sse(events: readonly object[], doneSentinel: boolean = true) {
  return new Response(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}${doneSentinel ? "data: [DONE]\n\n" : ""}`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** Pure native upstream fixture; it does not select a client dialect or route. */
export function createProjectedNativeReply({
  providerDialectId,
  model,
  stream,
  text,
  tool,
}: NativeReplyOptions) {
  if (providerDialectId === "openai.chat-completions") {
    const message =
      tool === undefined
        ? { role: "assistant", content: text }
        : {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: tool.id,
                type: "function",
                function: {
                  name: tool.name,
                  arguments: JSON.stringify(tool.arguments),
                },
              },
            ],
          };
    const finishReason = tool === undefined ? "stop" : "tool_calls";
    const body = {
      id: "chatcmpl-compiled-client",
      object: "chat.completion",
      created: 1,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: finishReason,
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    if (!stream) return Response.json(body);
    const delta =
      tool === undefined
        ? { role: "assistant", content: text }
        : {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: tool.id,
                type: "function",
                function: {
                  name: tool.name,
                  arguments: JSON.stringify(tool.arguments),
                },
              },
            ],
          };
    return sse([
      {
        id: body.id,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason: null }],
      },
      {
        id: body.id,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      },
      {
        id: body.id,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [],
        usage: body.usage,
      },
    ]);
  }
  if (providerDialectId === "google.generate-content") {
    const part =
      tool === undefined
        ? { text }
        : {
            functionCall: {
              id: tool.id,
              name: tool.name,
              args: tool.arguments,
            },
            thoughtSignature: "opaque-google-signature",
          };
    const body = {
      responseId: "google-compiled-client",
      modelVersion: model,
      candidates: [
        {
          index: 0,
          content: { role: "model", parts: [part] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 1,
        candidatesTokenCount: 1,
        totalTokenCount: 2,
      },
    };
    // Google streams GenerateContentResponse JSON frames followed by EOF, not OpenAI's sentinel.
    return stream ? sse([body], false) : Response.json(body);
  }
  throw new Error("unsupported projected provider dialect");
}

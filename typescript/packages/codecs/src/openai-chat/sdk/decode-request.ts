import type { ToolChoice as LegacyToolChoice, ResponseFormat, ChatRequest } from '@tokedex/core';
import type { ToolChoice, TextFormat, CanonicalResponseRequest, ToolDefinition } from '@tokedex/core/ir';
import { jsonObject, canonicalProviderOptions } from './provider-options.js';
import { breakpoint, chatMessageItems } from './decode-messages.js';
import { markStrictBySchema } from '../../shared/strict-schema.js';

function canonicalToolChoice(choice: LegacyToolChoice): ToolChoice {
  return typeof choice === "string"
    ? choice
    : { type: "function", name: choice.name };
}

function canonicalTextFormat(format: ResponseFormat): TextFormat {
  if (format === "text") return { type: "text" };
  if (format === "json") return { type: "json_object" };
  return {
    type: "json_schema",
    name: format.name ?? "response",
    ...(format.description !== undefined
      ? { description: format.description }
      : {}),
    schema: jsonObject(format.jsonSchema, "$.responseFormat.jsonSchema"),
    ...(format.strict !== undefined ? { strict: format.strict } : {}),
  };
}

// `extra` is the per-call layer above `providerOptions`: in each namespace its
// keys win, and the merged bag then maps like any other provider options.
function withExtraOptions(request: ChatRequest): ChatRequest["providerOptions"] {
  if (request.extra === undefined) return request.providerOptions;
  const merged: Record<string, Readonly<Record<string, unknown>>> = { ...request.providerOptions };
  for (const [namespace, value] of Object.entries(request.extra)) {
    merged[namespace] = { ...merged[namespace], ...jsonObject(value, `$.extra.${namespace}`) };
  }
  return merged;
}

/** Public SDK Chat request -> canonical model request; the Core or Engine entry that runs it checks its bounds. */
export function decodeChatSdkRequest(
  request: ChatRequest,
): CanonicalResponseRequest {
  const tools: readonly ToolDefinition[] | undefined = request.tools?.map(
    (tool) => {
      const parameters =
        tool.jsonSchema === null
          ? null
          : tool.jsonSchema === undefined
            ? undefined
            : jsonObject(tool.jsonSchema, `$.tools.${tool.name}.parameters`);
      const definition: ToolDefinition = {
        type: "function",
        name: tool.name,
        description: tool.description,
        ...(parameters !== undefined ? { parameters } : {}),
        ...(tool.strictCompatible !== undefined
          ? { strict: tool.strictCompatible }
          : {}),
        ...breakpoint(tool),
      };
      return tool.strictCompatible === true ? markStrictBySchema(definition) : definition;
    },
  );
  const providerMapping = canonicalProviderOptions(withExtraOptions(request));
  return {
    model: request.model,
    input: request.messages.flatMap(chatMessageItems),
    ...(tools !== undefined ? { tools } : {}),
    ...(request.toolChoice !== undefined
      ? { toolChoice: canonicalToolChoice(request.toolChoice) }
      : {}),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(request.topP !== undefined ? { topP: request.topP } : {}),
    ...(request.maxOutputTokens !== undefined
      ? { maxOutputTokens: request.maxOutputTokens }
      : {}),
    ...(request.stream !== undefined ? { stream: request.stream } : {}),
    ...(request.streamOptions !== undefined
      ? { streamOptions: request.streamOptions }
      : {}),
    ...(request.stopSequences !== undefined
      ? { stop: request.stopSequences }
      : {}),
    ...(request.reasoning !== undefined
      ? {
          reasoning: {
            ...(request.reasoning.mode !== undefined
              ? { mode: request.reasoning.mode }
              : {}),
            ...(request.reasoning.effort !== undefined
              ? { effort: request.reasoning.effort }
              : {}),
            ...(request.reasoning.budgetTokens !== undefined
              ? { budgetTokens: request.reasoning.budgetTokens }
              : {}),
            ...(request.reasoning.display !== undefined
              ? { display: request.reasoning.display }
              : {}),
            ...(request.reasoning.includeThoughts !== undefined
              ? { includeThoughts: request.reasoning.includeThoughts }
              : {}),
            ...(request.reasoning.extensions !== undefined
              ? { extensions: request.reasoning.extensions }
              : {}),
          },
        }
      : {}),
    ...(request.responseFormat !== undefined
      ? { text: { format: canonicalTextFormat(request.responseFormat) } }
      : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(request.logprobs !== undefined
      ? {
          logprobs: {
            enabled: request.logprobs,
            // A count without the enable is an orphan: the wire never carries
            // `top_logprobs` unless `logprobs` is on.
            ...(request.topLogprobs !== undefined && request.logprobs
              ? { topLogprobs: request.topLogprobs }
              : {}),
          },
        }
      : {}),
    ...(request.parallelToolCalls !== undefined
      ? { parallelToolCalls: request.parallelToolCalls }
      : {}),
    ...(request.tags !== undefined
      ? { extensions: { "tokedex.sdk": { tags: request.tags } } }
      : {}),
    ...providerMapping,
  };
}

import type {
  AssistantMessage,
  AssistantReplay,
  AssistantReplayItem,
  BinarySource as LegacyBinarySource,
  ChatDelta,
  ChatRequest,
  ChatResponse,
  ContentPart as LegacyContentPart,
  FinishReason,
  Message,
  ResponseFormat,
  ResponseLogprobs,
  ToolCall,
  ToolChoice as LegacyToolChoice,
  Usage,
} from "@tokedex/core";
import {
  FidelityError,
  unsupported,
  createCanonicalIdGenerator,
  fidelityReport,
  sameToolArguments,
  functionCalls,
  outputText,
  refusalText,
  reasoningSummaryText,
  reasoningText,
  isCandidateModelStreamEvent,
  type AnthropicProviderOptions,
  type BinarySource,
  type CanonicalInput,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type FidelityDecision,
  type FidelityIssue,
  type FunctionCallItem,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type GoogleProviderOptions,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OpenAIProviderOptions,
  type OutputContentPart,
  type OutputItem,
  type PromptCacheBreakpoint,
  type PromptCacheOptions,
  type ProviderOptions,
  type ResponseCoordinate,
  type ProviderReplayState,
  type TextFormat,
  type TokenLogprob,
  type ToolChoice,
  type ToolDefinition,
  type Usage as CanonicalUsage,
} from "@tokedex/core/ir";
import { parseBase64DataUrl } from "../shared/data-url.js";
import { isChatReasoningEcho } from "./provider-canonical.js";
import { reasoningOrigin, withoutReasoningOrigin } from "../shared/reasoning-origin.js";

function jsonObject(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${path}: expected an object`);
  }
  return value as JsonObject;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function aliasedValue(
  value: Readonly<Record<string, unknown>>,
  canonicalKey: string,
  wireKey: string,
  path: string,
): unknown {
  if (
    canonicalKey !== wireKey &&
    hasOwn(value, canonicalKey) &&
    hasOwn(value, wireKey)
  ) {
    throw new TypeError(
      `${path}: cannot specify both ${canonicalKey} and ${wireKey}`,
    );
  }
  return hasOwn(value, canonicalKey) ? value[canonicalKey] : value[wireKey];
}

function nullableString(
  value: unknown,
  path: string,
): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string")
    throw new TypeError(`${path}: expected a string or null`);
  return value;
}

function nullableJsonObject(
  value: unknown,
  path: string,
): JsonObject | null | undefined {
  return value === undefined || value === null
    ? value
    : jsonObject(value, path);
}

function stringArray(
  value: unknown,
  path: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string")
  ) {
    throw new TypeError(`${path}: expected an array of strings`);
  }
  return value;
}

function jsonObjectArray(
  value: unknown,
  path: string,
): readonly JsonObject[] | null | undefined {
  if (value === undefined || value === null) return value;
  if (!Array.isArray(value))
    throw new TypeError(`${path}: expected an array or null`);
  return value.map((entry, index) => jsonObject(entry, `${path}[${index}]`));
}

function residualOptions(
  value: Readonly<Record<string, unknown>>,
  consumed: ReadonlySet<string>,
): JsonObject | undefined {
  const entries = Object.entries(value).filter(([key]) => !consumed.has(key));
  return entries.length === 0
    ? undefined
    : (Object.fromEntries(entries) as JsonObject);
}

interface CanonicalProviderMapping {
  readonly providerOptions?: ProviderOptions;
  readonly promptCache?: PromptCacheOptions;
}

function canonicalProviderOptions(
  source: ChatRequest["providerOptions"],
): CanonicalProviderMapping {
  if (source === undefined) return {};
  const other: Record<string, JsonObject> = {};
  let openai: OpenAIProviderOptions | undefined;
  let anthropic: AnthropicProviderOptions | undefined;
  let google: GoogleProviderOptions | undefined;
  let promptCache: PromptCacheOptions | undefined;

  for (const [namespace, raw] of Object.entries(source)) {
    const value = jsonObject(raw, `$.providerOptions.${namespace}`);
    if (namespace === "openai") {
      const prediction = nullableJsonObject(
        value["prediction"],
        "$.providerOptions.openai.prediction",
      );
      const moderation = nullableJsonObject(
        value["moderation"],
        "$.providerOptions.openai.moderation",
      );
      const safetyIdentifier = nullableString(
        aliasedValue(
          value,
          "safetyIdentifier",
          "safety_identifier",
          "$.providerOptions.openai",
        ),
        "$.providerOptions.openai.safety_identifier",
      );
      if (
        prediction !== undefined ||
        moderation !== undefined ||
        safetyIdentifier !== undefined
      ) {
        openai = {
          ...(prediction !== undefined ? { prediction } : {}),
          ...(moderation !== undefined ? { moderation } : {}),
          ...(safetyIdentifier !== undefined ? { safetyIdentifier } : {}),
        };
      }
      const key = nullableString(
        aliasedValue(
          value,
          "promptCacheKey",
          "prompt_cache_key",
          "$.providerOptions.openai",
        ),
        "$.providerOptions.openai.prompt_cache_key",
      );
      const retention = nullableString(
        aliasedValue(
          value,
          "promptCacheRetention",
          "prompt_cache_retention",
          "$.providerOptions.openai",
        ),
        "$.providerOptions.openai.prompt_cache_retention",
      );
      const promptCacheOptionsValue = aliasedValue(
        value,
        "promptCacheOptions",
        "prompt_cache_options",
        "$.providerOptions.openai",
      );
      const promptCacheOptions =
        promptCacheOptionsValue === undefined
          ? undefined
          : jsonObject(
              promptCacheOptionsValue,
              "$.providerOptions.openai.prompt_cache_options",
            );
      const mode = nullableString(
        promptCacheOptions?.["mode"],
        "$.providerOptions.openai.prompt_cache_options.mode",
      );
      const ttl = nullableString(
        promptCacheOptions?.["ttl"],
        "$.providerOptions.openai.prompt_cache_options.ttl",
      );
      const promptCacheOptionsResidual =
        promptCacheOptions === undefined
          ? undefined
          : residualOptions(promptCacheOptions, new Set(["mode", "ttl"]));
      if (
        key !== undefined ||
        retention !== undefined ||
        mode !== undefined ||
        ttl !== undefined
      ) {
        promptCache = {
          ...(key !== undefined ? { key } : {}),
          ...(retention !== undefined ? { retention } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(ttl !== undefined ? { ttl } : {}),
        };
      }
      const sourceResidual = residualOptions(
        value,
        new Set([
          "prediction",
          "moderation",
          "safetyIdentifier",
          "safety_identifier",
          "promptCacheKey",
          "prompt_cache_key",
          "promptCacheRetention",
          "prompt_cache_retention",
          "promptCacheOptions",
          "prompt_cache_options",
        ]),
      );
      if (
        sourceResidual !== undefined ||
        promptCacheOptionsResidual !== undefined
      ) {
        const promptCacheOptionsKey = hasOwn(value, "promptCacheOptions")
          ? "promptCacheOptions"
          : "prompt_cache_options";
        other[namespace] = {
          ...sourceResidual,
          ...(promptCacheOptionsResidual !== undefined
            ? { [promptCacheOptionsKey]: promptCacheOptionsResidual }
            : {}),
        };
      }
      continue;
    }
    if (namespace === "anthropic") {
      const betas = stringArray(
        value["betas"],
        "$.providerOptions.anthropic.betas",
      );
      const containerValue = value["container"];
      const container =
        containerValue === undefined ||
        containerValue === null ||
        typeof containerValue === "string"
          ? containerValue
          : jsonObject(containerValue, "$.providerOptions.anthropic.container");
      const outputConfig = nullableJsonObject(
        aliasedValue(
          value,
          "outputConfig",
          "output_config",
          "$.providerOptions.anthropic",
        ),
        "$.providerOptions.anthropic.output_config",
      );
      if (
        betas !== undefined ||
        container !== undefined ||
        outputConfig !== undefined
      ) {
        anthropic = {
          ...(betas !== undefined ? { betas } : {}),
          ...(container !== undefined ? { container } : {}),
          ...(outputConfig !== undefined ? { outputConfig } : {}),
        };
      }
      // Legacy Chat providerOptions have no request-scoped secret registry.
      // Keep mcpServers in the fail-closed residual lane rather than turning
      // cleartext authorization into canonical replayable state.
      const residual = residualOptions(
        value,
        new Set(["betas", "container", "outputConfig", "output_config"]),
      );
      if (residual !== undefined) other[namespace] = residual;
      continue;
    }
    if (namespace === "google") {
      const safetySettings = jsonObjectArray(
        value["safetySettings"],
        "$.providerOptions.google.safetySettings",
      );
      const cachedContent = nullableString(
        value["cachedContent"],
        "$.providerOptions.google.cachedContent",
      );
      if (safetySettings !== undefined || cachedContent !== undefined) {
        google = {
          ...(safetySettings !== undefined ? { safetySettings } : {}),
          ...(cachedContent !== undefined ? { cachedContent } : {}),
        };
      }
      const residual = residualOptions(
        value,
        new Set(["safetySettings", "cachedContent"]),
      );
      if (residual !== undefined) other[namespace] = residual;
      continue;
    }
    other[namespace] = value;
  }

  const providerOptions =
    openai !== undefined ||
    anthropic !== undefined ||
    google !== undefined ||
    Object.keys(other).length > 0
      ? {
          ...(openai !== undefined ? { openai } : {}),
          ...(anthropic !== undefined ? { anthropic } : {}),
          ...(google !== undefined ? { google } : {}),
          ...(Object.keys(other).length > 0 ? { other } : {}),
        }
      : undefined;
  return {
    ...(providerOptions !== undefined ? { providerOptions } : {}),
    ...(promptCache !== undefined ? { promptCache } : {}),
  };
}

function toCanonicalSource(source: LegacyBinarySource): BinarySource {
  switch (source.type) {
    case "url": {
      // A data URL is inline bytes, as the Chat wire decoder reads one; sent
      // on as a URL, a provider would take it for a remote reference.
      const inline = parseBase64DataUrl(source.url);
      if (inline !== undefined) return { type: "base64", ...inline };
      return {
        type: "url",
        url: source.url,
        ...(source.mediaType !== undefined ? { mediaType: source.mediaType } : {}),
      };
    }
    case "base64":
      return { type: "base64", mediaType: source.mediaType, data: source.data };
    case "bytes":
      return {
        type: "base64",
        mediaType: source.mediaType,
        data: Buffer.from(source.data).toString("base64"),
      };
    case "file_id":
      return {
        type: "file_id",
        fileId: source.fileId,
        ...(source.mediaType !== undefined ? { mediaType: source.mediaType } : {}),
        ...(source.provider !== undefined ? { provider: source.provider } : {}),
      };
  }
}

function breakpoint(carrier: {
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}): { readonly promptCacheBreakpoint?: PromptCacheBreakpoint } {
  return carrier.promptCacheBreakpoint !== undefined
    ? { promptCacheBreakpoint: carrier.promptCacheBreakpoint }
    : {};
}

function toCanonicalPart(part: LegacyContentPart): InputContentPart {
  switch (part.type) {
    case "text":
      return { type: "input_text", text: part.text, ...breakpoint(part) };
    case "image":
      return {
        type: "input_image",
        source: toCanonicalSource(part.source),
        ...(part.detail !== undefined ? { detail: part.detail } : {}),
        ...breakpoint(part),
      };
    case "audio":
      return { type: "input_audio", source: toCanonicalSource(part.source) };
    case "file":
      return {
        type: "input_file",
        source: toCanonicalSource(part.source),
        ...(part.filename !== undefined ? { filename: part.filename } : {}),
        ...breakpoint(part),
      };
    case "video":
      // Gemini's per-clip controls ride the part's Gemini extension, which
      // only the Gemini encoder reads; every other target refuses a video part.
      return {
        type: "input_video",
        source: toCanonicalSource(part.source),
        ...(part.videoMetadata !== undefined
          ? {
              extensions: {
                "google.gemini": {
                  videoMetadata: jsonObject(
                    part.videoMetadata,
                    "$.messages[].content[].videoMetadata",
                  ),
                },
              },
            }
          : {}),
      };
  }
}

function assistantItems(message: AssistantMessage): InputItem[] {
  if (message.replay !== undefined) return replayAssistantItems(message);
  const items: InputItem[] = [];
  const assistantMessageId = createCanonicalIdGenerator().next("message");
  if (
    message.reasoning !== undefined ||
    message.reasoningSignature !== undefined
  ) {
    items.push({
      type: "reasoning",
      assistantMessageId,
      content:
        message.reasoning !== undefined
          ? [{ type: "reasoning_text", text: message.reasoning }]
          : [],
      summary: [],
      ...(message.reasoningSignature !== undefined
        ? {
            providerState: [
              {
                type: "anthropic.thinking",
                signature: message.reasoningSignature,
              },
            ],
          }
        : {}),
    });
  }
  const content: OutputContentPart[] = [];
  if (typeof message.content === "string") {
    if (message.content !== "")
      content.push({
        type: "output_text",
        text: message.content,
        annotations: [],
      });
  } else {
    for (const part of message.content) {
      if (part.type !== "text") {
        throw new FidelityError([
          {
            path: "$.messages[].content",
            feature: `assistant ${part.type} history`,
            fidelity: "unsupported",
            reason:
              "the Chat SDK assistant model has no lossless output-content representation",
          },
        ]);
      }
      content.push({ type: "output_text", text: part.text, annotations: [] });
    }
  }
  if (message.refusal !== undefined)
    content.push({ type: "refusal", refusal: message.refusal });
  if (content.length > 0)
    items.push({
      type: "message",
      role: "assistant",
      assistantMessageId,
      content,
    });
  for (const call of message.toolCalls ?? []) {
    const argumentsText =
      typeof call.arguments === "string"
        ? call.arguments
        : JSON.stringify(call.arguments);
    let malformed = false;
    try {
      JSON.parse(argumentsText);
    } catch {
      malformed = true;
    }
    items.push({
      type: "function_call",
      assistantMessageId,
      callId: call.id,
      callIdSource: "provider",
      name: call.name,
      arguments: argumentsText,
      ...(malformed ? { argumentsMalformed: true } : {}),
      ...(call.signature !== undefined
        ? {
            providerState: [
              {
                type: "google.thought_signature",
                signature: call.signature,
                encoding: "base64",
              },
            ],
          }
        : {}),
    });
  }
  return items;
}

function replayAssistantItems(message: AssistantMessage): InputItem[] {
  const replay = message.replay;
  if (replay === undefined || replay.schemaVersion !== 1 || replay.items.length === 0) {
    throw new FidelityError([{ path: "$.messages[].replay", feature: "assistant replay", fidelity: "unsupported", reason: "invalid replay envelope" }], "request");
  }
  const ids = new Set<string>();
  for (const item of replay.items) {
    if (item.assistantMessageId !== replay.assistantMessageId) {
      throw new FidelityError([{ path: "$.messages[].replay.items", feature: "assistant replay grouping", fidelity: "unsupported" }], "request");
    }
    if (item.type === "message" && item.role !== "assistant") {
      throw new FidelityError([{ path: "$.messages[].replay.items", feature: "non-assistant replay message", fidelity: "unsupported" }], "request");
    }
    if (item.type !== "message" && item.type !== "reasoning" && item.type !== "function_call") {
      throw new FidelityError([{ path: "$.messages[].replay.items", feature: "unsupported replay item", fidelity: "unsupported" }], "request");
    }
    if (item.status !== undefined && item.status !== "completed") {
      throw new FidelityError([{ path: "$.messages[].replay.items", feature: "incomplete assistant replay", fidelity: "unsupported" }], "request");
    }
    if (item.id !== undefined) {
      if (ids.has(item.id)) throw new FidelityError([{ path: "$.messages[].replay.items", feature: "duplicate replay identity", fidelity: "unsupported" }], "request");
      ids.add(item.id);
    }
  }
  // The legacy fields are views of replay.  Compare only fields that callers
  // supplied beyond the required `content`; exact derived comparison follows
  // once all legacy content variants are representable in the view.
  const replayText = replay.items.flatMap((item) => item.type === "message" && Array.isArray(item.content)
    ? item.content.filter((part) => part.type === "output_text").map((part) => part.text)
    : []).join("");
  const content = typeof message.content === "string" ? message.content
    : Array.isArray(message.content) && message.content.every((part: LegacyContentPart) => part.type === "text")
      ? message.content.map((part: LegacyContentPart) => part.type === "text" ? part.text : "").join("")
      : undefined;
  if (content !== replayText) {
    throw new FidelityError([{ path: "$.messages[].content", feature: "assistant replay convenience view", fidelity: "unsupported", reason: "content contradicts replay" }], "request");
  }
  const calls = replay.items.filter((item): item is FunctionCallItem & { readonly id: string } => item.type === "function_call" && item.id !== undefined).map(legacyToolCall);
  if (message.toolCalls !== undefined && !sameToolArguments(JSON.stringify(message.toolCalls), JSON.stringify(calls))) {
    throw new FidelityError([{ path: "$.messages[].toolCalls", feature: "assistant replay convenience view", fidelity: "unsupported", reason: "toolCalls contradict replay" }], "request");
  }
  const reasoningItems = replay.items.filter((item): item is Extract<AssistantReplayItem, { type: "reasoning" }> => item.type === "reasoning");
  const replayReasoning = reasoningConvenienceText(reasoningItems);
  if (message.reasoning !== undefined && message.reasoning !== replayReasoning) {
    throw new FidelityError([{ path: "$.messages[].reasoning", feature: "assistant replay convenience view", fidelity: "unsupported", reason: "reasoning contradicts replay" }], "request");
  }
  const signatures = reasoningItems.flatMap((item) => item.providerState?.[0]?.type === "anthropic.thinking" || item.providerState?.[0]?.type === "minimax.thinking" ? [item.providerState[0].signature] : []);
  const replaySignature = signatures.length === 1 ? signatures[0] : undefined;
  // History stored from the legacy Gemini lane carries its thought signature
  // here too; the replay keeps the same signature on the reasoning part.
  const geminiSignatures = reasoningItems.flatMap((item) => item.content.flatMap((part) =>
    (part.providerState ?? []).flatMap((state) => state.type === "google.thought_signature" ? [state.signature] : [])));
  if (message.reasoningSignature !== undefined && message.reasoningSignature !== replaySignature && !geminiSignatures.includes(message.reasoningSignature)) {
    throw new FidelityError([{ path: "$.messages[].reasoningSignature", feature: "assistant replay convenience view", fidelity: "unsupported", reason: "reasoningSignature contradicts replay" }], "request");
  }
  return replay.items as InputItem[];
}

/** The canonical items one decoded Chat message becomes. */
export function chatMessageItems(message: Message): InputItem[] {
  switch (message.role) {
    case "system":
      // A breakpoint needs a part to ride, so a marked instruction becomes a
      // one-part message; an unmarked one keeps its string form.
      return [
        {
          type: "message",
          role: "system",
          content:
            message.promptCacheBreakpoint !== undefined
              ? [{ type: "input_text", text: message.content, ...breakpoint(message) }]
              : message.content,
        },
      ];
    case "user":
      return [
        {
          type: "message",
          role: "user",
          content:
            typeof message.content === "string"
              ? message.content
              : message.content.map(toCanonicalPart),
        },
      ];
    case "assistant":
      return assistantItems(message);
    case "tool":
      return [
        {
          type: "function_call_output",
          callId: message.toolCallId,
          output:
            typeof message.content === "string"
              ? message.content
              : message.content.map(toCanonicalPart),
          ...breakpoint(message),
        },
      ];
  }
}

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
      return {
        type: "function",
        name: tool.name,
        description: tool.description,
        ...(parameters !== undefined ? { parameters } : {}),
        ...(tool.strictCompatible !== undefined
          ? { strict: tool.strictCompatible }
          : {}),
        ...breakpoint(tool),
      };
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

/**
 * What a cross-dialect Chat Group does with reasoning text a client echoes
 * back unsigned: replay it where the target takes unsigned reasoning text,
 * omit it where the public projection permits that omission, or refuse it.
 */
export type ChatReasoningEchoHandling = "replay" | "omit" | "refuse";

function carriedReasoningState(item: InputItem): boolean {
  if (item.type !== "reasoning" || reasoningOrigin(item) === undefined || item.providerState?.length !== 1) return false;
  const state = item.providerState[0]!;
  if (state.type === "openai.reasoning") return item.encryptedContent !== undefined && state.encryptedContent === item.encryptedContent && state.itemId === item.id;
  return item.encryptedContent === undefined && (
    state.type === "anthropic.thinking" || state.type === "anthropic.redacted_thinking"
    || state.type === "bedrock.reasoning" || state.type === "bedrock.redacted_reasoning"
  );
}

/**
 * Admission for a Chat-public Group whose reviewed target uses another native
 * protocol. The public Chat decoder has already rejected its provider-parameter
 * lane, and the Group's sealed behavior bindings have already admitted any
 * reasoning control; refuse only replay state no Chat carrier can hold.
 */
export function canonicalizeCompiledOpenAiChatRequest(
  request: CanonicalResponseRequest,
  { reasoningEcho = "refuse" }: { readonly reasoningEcho?: ChatReasoningEchoHandling } = {},
): CanonicalResponseRequest {
  const ingress = request.extensions?.['tokedex.chat-public'];
  const echoed = ingress?.['unsignedReasoningEcho'] === true;
  if (
    ingress?.['unrepresentableAssistantFields'] === true
    || (echoed && reasoningEcho === "refuse")
    // Only text echoed in reasoning_content reaches the input to be replayed.
    || (echoed && reasoningEcho === "replay" && ingress?.['replayable'] !== true)
  ) {
    throw new FidelityError([
      unsupported(
        "$.messages",
        "assistant reasoning or signed replay state on a Chat cross-dialect Group",
        "the public Chat wire has no verified carrier for target-specific reasoning replay",
      ),
    ]);
  }
  for (const item of Array.isArray(request.input) ? request.input : []) {
    if (item.type !== "reasoning" && item.type !== "function_call") continue;
    // A Chat client carries this state in reasoning_details to a
    // cross-dialect target, so it reaches this projection; the Engine has
    // admitted it for the identity and capability that produced it. Only the
    // exact state a carrier decodes to passes; any other tagged state is
    // refused like untagged state.
    if (carriedReasoningState(item)) continue;
    const signedGoogleToolCall = item.type === "function_call"
      && item.providerState?.length === 1
      && item.providerState[0]?.type === "google.thought_signature";
    if (
      (item.type === "reasoning" && item.encryptedContent !== undefined)
      || (item.providerState !== undefined && !signedGoogleToolCall)
    ) {
      throw new FidelityError([
        unsupported(
          "$.input",
          "typed reasoning or tool replay state on a Chat cross-dialect Group",
          "the public Chat wire carries only one reviewed opaque Google tool signature",
        ),
      ]);
    }
  }
  const cloned = structuredClone(request);
  const clone = Array.isArray(cloned.input) ? { ...cloned, input: cloned.input.map(withoutReasoningOrigin) } : cloned;
  const { ['tokedex.chat-public']: _chatIngress, ...extensions } = clone.extensions ?? {};
  if (_chatIngress === undefined) return clone;
  // An echo admitted above is replayed as plain unsigned reasoning text, or
  // omitted where the Group reviews omitting it.
  const handled = !echoed || !Array.isArray(clone.input) ? clone
    : reasoningEcho === "omit" ? { ...clone, input: clone.input.filter((item) => !isChatReasoningEcho(item)) }
    : { ...clone, input: clone.input.map(withoutEchoMarker) };
  const { extensions: _ignored, ...withoutExtensions } = handled;
  return Object.keys(extensions).length > 0
    ? { ...withoutExtensions, extensions }
    : withoutExtensions;
}

function withoutEchoMarker(item: InputItem): InputItem {
  if (!isChatReasoningEcho(item) || item.type !== "reasoning") return item;
  const { ['tokedex.chat-public']: _marker, ...extensions } = item.extensions ?? {};
  const { extensions: _extensions, ...rest } = item;
  return Object.keys(extensions).length > 0 ? { ...rest, extensions } : rest;
}

function finishReason(response: CanonicalResponse, publicWire = false): FinishReason {
  switch (response.termination?.reason) {
    case "length":
      return "length";
    case "tool_calls":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    case "error":
    case "cancelled":
      return "error";
    case "stop":
    case "pause":
    case "unknown":
    case undefined:
      return response.output.some((item) => item.type === "function_call" || (publicWire && item.type === "custom_tool_call"))
        ? "tool_calls"
        : "stop";
  }
}

function responseLogprobs(response: CanonicalResponse): ResponseLogprobs | undefined {
  const parts = response.output.flatMap((item) => item.type === "message" && item.role === "assistant" && typeof item.content !== "string"
    ? item.content.filter((part) => part.type === "output_text")
    : []);
  for (const part of parts) {
    const logprobs = chatLogprobs(part);
    if (logprobs !== undefined) return logprobs;
  }
  // Another API's token logprobs: Chat's one choice carries every text part's tokens in order.
  const tokens = parts.flatMap((part) => part.logprobs ?? []);
  return tokens.length === 0 ? undefined : chatLogprobsFromTokens(tokens);
}

function legacyUsage(
  usage: CanonicalUsage | null | undefined,
): ChatResponse["usage"] {
  if (usage === undefined || usage === null)
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.outputTokensDetails?.reasoningTokens !== undefined
      ? { reasoningOutputTokens: usage.outputTokensDetails.reasoningTokens }
      : {}),
    ...(usage.inputTokensDetails?.cachedTokens !== undefined
      ? { cachedInputTokens: usage.inputTokensDetails.cachedTokens }
      : {}),
    ...(usage.inputTokensDetails?.cacheWriteTokens !== undefined
      ? { cacheCreationInputTokens: usage.inputTokensDetails.cacheWriteTokens }
      : {}),
  };
}

function signatureFor(item: FunctionCallItem): string | undefined {
  const state = item.providerState?.[0];
  return state?.type === "google.thought_signature"
    ? state.signature
    : undefined;
}

function reasoningSignatureFor(
  response: CanonicalResponse,
): string | undefined {
  for (const item of response.output) {
    if (item.type !== "reasoning") continue;
    const state = item.providerState?.[0];
    if (state?.type === "anthropic.thinking" || state?.type === "minimax.thinking") return state.signature;
  }
  return undefined;
}

function legacyToolCall(
  item: FunctionCallItem & { readonly id: string },
): ToolCall {
  let parsed: unknown = item.arguments;
  try {
    parsed = item.arguments === "" ? {} : JSON.parse(item.arguments);
  } catch {
    // Preserve malformed arguments as the model-emitted string.
  }
  const signature = signatureFor(item);
  return {
    id: item.callId,
    name: item.name,
    arguments: parsed,
    ...(signature !== undefined ? { signature } : {}),
  };
}

function hasExtensions(value: {
  readonly extensions?: Readonly<Record<string, unknown>>;
}): boolean {
  return (
    value.extensions !== undefined && Object.keys(value.extensions).length > 0
  );
}

// Extensions other than this dialect's own namespace have no Chat carrier.
function hasForeignExtensions(value: {
  readonly extensions?: Readonly<Record<string, unknown>>;
}): boolean {
  return Object.keys(value.extensions ?? {}).some((key) => key !== "openai.chat");
}

/** One canonical token as a Chat `logprobs.content` entry, or undefined when Chat has no field for part of it. */
function chatTokenLogprob(token: TokenLogprob, alternative: boolean): Record<string, unknown> | undefined {
  if (token.extensions !== undefined && Object.keys(token.extensions).length > 0) return undefined;
  if (alternative && token.topLogprobs !== undefined && token.topLogprobs.length > 0) return undefined;
  const top = alternative ? [] : (token.topLogprobs ?? []).map((entry) => chatTokenLogprob(entry, true));
  if (top.some((entry) => entry === undefined)) return undefined;
  return { token: token.token, logprob: token.logprob, bytes: token.bytes ?? null, ...(alternative ? {} : { top_logprobs: top }) };
}

/**
 * Token logprobs from another API (Responses `output_text.logprobs`) as Chat's
 * `choices[].logprobs`, whose `content` entries have the same shape. A token
 * whose alternatives have alternatives of their own, or that carries fields of
 * another dialect, has no Chat carrier.
 */
function chatLogprobsFromTokens(tokens: readonly TokenLogprob[]): ResponseLogprobs | undefined {
  const content = tokens.map((token) => chatTokenLogprob(token, false));
  return content.some((entry) => entry === undefined) ? undefined : { content, refusal: null };
}

/** The verbatim OpenAI `choices[].logprobs` object carried by the dialect extension. */
function chatLogprobs(value: {
  readonly extensions?: Readonly<Record<string, unknown>>;
}): ResponseLogprobs | undefined {
  const extension = value.extensions?.["openai.chat"];
  if (typeof extension !== "object" || extension === null) return undefined;
  const logprobs = (extension as Record<string, unknown>)["logprobs"];
  return typeof logprobs === "object" && logprobs !== null && !Array.isArray(logprobs)
    ? (logprobs as ResponseLogprobs)
    : undefined;
}

function stateIssue(
  states: readonly ProviderReplayState[] | undefined,
  path: string,
  feature: string,
  allowed: readonly ProviderReplayState["type"][],
): FidelityIssue[] {
  if (states === undefined) return [];
  if (states.length !== 1)
    return [
      unsupported(
        path,
        feature,
        "Chat has one carrier slot and cannot retain multiple or ambiguous replay states",
      ),
    ];
  const state = states[0];
  if (state === undefined || !allowed.includes(state.type)) {
    return [
      unsupported(
        path,
        feature,
        "Chat has no lossless carrier for this provider replay state",
      ),
    ];
  }
  return [];
}

function contentPartProjectionIssues(
  part: OutputContentPart,
  path: string,
  publicWire = false,
): FidelityIssue[] {
  if (hasForeignExtensions(part))
    return [unsupported(`${path}.extensions`, "content extensions")];
  // A content-part replay state can only be a Gemini thought signature, which
  // Google requires back solely on the first functionCall part of a step, so
  // the public Chat projection omits it instead of failing the response. The
  // signed tool-call carrier is unaffected.
  if (part.type === "output_text") {
    const issues: FidelityIssue[] = [];
    if (part.annotations.some((annotation) => !publicWire || annotation.type !== "url_citation"))
      issues.push(unsupported(`${path}.annotations`, "annotations"));
    // Token logprobs have an exact Chat carrier when the verbatim OpenAI
    // object rode along in the dialect extension, or when every token has
    // Chat's entry shape.
    if (part.logprobs !== undefined && part.logprobs.length > 0 && chatLogprobs(part) === undefined && chatLogprobsFromTokens(part.logprobs) === undefined)
      issues.push(unsupported(`${path}.logprobs`, "logprobs"));
    return issues;
  }
  if (part.type === "refusal") return [];
  if (part.type === "reasoning_text") return [];
  return [
    unsupported(
      path,
      part.type,
      "Chat has no corresponding content-part field",
    ),
  ];
}

function itemProjectionIssues(item: OutputItem, path: string, publicWire = false): FidelityIssue[] {
  const issues: FidelityIssue[] = [];
  if (publicWire && item.type === "web_search_call") {
    // The query-count marker is for billing, not client replay.
    const google = item.extensions?.["google.gemini"];
    if (hasExtensions(item) && !(google?.toolType === "GOOGLE_SEARCH_WEB"
      && Object.keys(google).length === 1 && Object.keys(item.extensions ?? {}).length === 1))
      issues.push(unsupported(`${path}.extensions`, "item extensions"));
    return issues;
  }
  if (hasExtensions(item))
    issues.push(unsupported(`${path}.extensions`, "item extensions"));
  if (publicWire && item.type === "custom_tool_call") {
    if (item.namespace !== undefined || item.caller !== undefined)
      issues.push(unsupported(path, "custom call metadata"));
    issues.push(...stateIssue(item.providerState, `${path}.providerState`, "custom replay state", []));
    return issues;
  }
  if (item.type === "reasoning") {
    const contentText = item.content.map((part) => part.text).join("");
    const summaryText = item.summary.map((part) => part.text).join("");
    if (item.encryptedContent !== undefined) {
      issues.push({
        ...unsupported(
          `${path}.encryptedContent`,
          "encrypted reasoning replay state",
          "Chat has no lossless carrier for encrypted Responses reasoning",
        ),
        code: "gateway.fidelity.encrypted_reasoning_projection",
      });
    }
    if (contentText !== "" && summaryText !== "") {
      issues.push(
        unsupported(
          `${path}.summary`,
          "simultaneous reasoning content and summary",
          "Chat has one reasoning-content lane and cannot preserve two distinct reasoning representations",
        ),
      );
    }
    issues.push(
      ...stateIssue(
        item.providerState,
        `${path}.providerState`,
        "reasoning replay state",
        ["anthropic.thinking", "minimax.thinking"],
      ),
    );
    item.content.forEach((part, index) =>
      issues.push(
        ...contentPartProjectionIssues(part, `${path}.content[${index}]`),
      ),
    );
    return issues;
  }
  if (item.type === "message" && item.role === "assistant") {
    if (item.name !== undefined)
      issues.push(unsupported(`${path}.name`, "assistant message name"));
    if (typeof item.content !== "string") {
      let hasText = false;
      let hasRefusal = false;
      item.content.forEach((part, index) =>
        issues.push(
          ...contentPartProjectionIssues(part, `${path}.content[${index}]`, publicWire),
        ),
      );
      for (const part of item.content) {
        hasText ||= part.type === "output_text";
        hasRefusal ||= part.type === "refusal";
      }
      if (hasText && hasRefusal)
        issues.push(
          unsupported(
            `${path}.content`,
            "interleaved text/refusal",
            "Chat has separate text and refusal lanes and cannot preserve their order",
          ),
        );
    }
    return issues;
  }
  if (item.type === "function_call") {
    if (item.namespace !== undefined || item.caller !== undefined)
      issues.push(unsupported(path, "function call metadata"));
    issues.push(
      ...stateIssue(
        item.providerState,
        `${path}.providerState`,
        "function call replay state",
        ["google.thought_signature"],
      ),
    );
    return issues;
  }
  issues.push(
    unsupported(
      path,
      item.type,
      "flat ChatResponse has no corresponding item field",
    ),
  );
  return issues;
}

export function chatProjectionIssues(
  response: CanonicalResponse,
  publicWire = false,
  /** The chunks were already sent in the order they arrived, so text after a tool call and plain reasoning after text kept their place. */
  streamed = false,
): FidelityIssue[] {
  const issues: FidelityIssue[] = [];
  if (response.termination?.reason === "pause")
    issues.push(
      unsupported(
        "$.responses[0].termination",
        "provider pause",
        "Chat finishReason has no continuation/pause carrier",
      ),
    );
  if (response.error != null)
    issues.push(
      unsupported(
        "$.responses[0].error",
        "response error",
        "ChatResponse has no error object carrier",
      ),
    );
  let lane = 0;
  let signedReasoningItems = 0;
  const searched = response.output.some((item) => item.type === "web_search_call" && item.status === "completed");
  response.output.forEach((item, outputIndex) => {
    const path = `$.responses[0].output[${outputIndex}]`;
    if (item.type === "reasoning") {
      const plain = item.summary.length === 0 && item.encryptedContent === undefined && item.providerState === undefined;
      if (lane > 0 && !(streamed && plain))
        issues.push({
          path,
          feature: "interleaved reasoning",
          fidelity: "unsupported",
          reason:
            "flat ChatResponse cannot retain reasoning after visible output",
        });
      issues.push(...itemProjectionIssues(item, path, publicWire));
      if (item.providerState?.[0]?.type === "anthropic.thinking" || item.providerState?.[0]?.type === "minimax.thinking" || item.providerState?.[0]?.type === "bedrock.reasoning")
        signedReasoningItems += 1;
      return;
    }
    if (item.type === "message" && item.role === "assistant") {
      if (lane > 1 && !streamed)
        issues.push({
          path,
          feature: "message after tool call",
          fidelity: "unsupported",
        });
      lane = 1;
      if (publicWire && !searched && typeof item.content !== "string" && item.content.some((part) =>
        part.type === "output_text" && part.annotations.some((annotation) => annotation.type === "url_citation"))) {
        issues.push(unsupported(path, "URL citation without a completed hosted search"));
      }
      issues.push(...itemProjectionIssues(item, path, publicWire));
      return;
    }
    if (item.type === "function_call" || (publicWire && item.type === "custom_tool_call")) {
      lane = 2;
      issues.push(...itemProjectionIssues(item, path, publicWire));
      return;
    }
    if (publicWire && item.type === "web_search_call" && item.status !== "completed" && item.status !== "failed")
      issues.push(unsupported(path, "unfinished web search"));
    issues.push(...itemProjectionIssues(item, path, publicWire));
  });
  if (signedReasoningItems > 1) {
    issues.push(
      unsupported(
        "$.responses[0].output",
        "multiple reasoning signatures",
        "ChatResponse has one reasoningSignature slot",
      ),
    );
  }
  return issues;
}

/** Canonical single response -> public SDK Chat response. */
export function encodeChatSdkResponse(
  result: ModelInvocationResult,
): ChatResponse {
  if (result.responses.length !== 1) {
    throw new FidelityError([
      {
        path: "$.responses",
        feature: "multiple candidates",
        fidelity: "unsupported",
        reason: "Chat SDK ChatResponse represents one candidate",
      },
    ]);
  }
  const response = result.responses[0];
  if (response === undefined)
    throw new FidelityError([
      {
        path: "$.responses",
        feature: "missing response",
        fidelity: "unsupported",
      },
    ]);
  const issues = chatProjectionIssues(response);
  if (issues.length > 0) throw new FidelityError(issues);
  return encodeProjectedChatResponse(response, true);
}

/**
 * The SDK can carry an ordered canonical replay turn beside the ordinary
 * Chat fields. Public Chat validates its own wire projection first and
 * uses only the shared fields, never the replay turn.
 */
export function encodeReplayableChatSdkResponse(
  result: ModelInvocationResult,
): ChatResponse {
  if (result.responses.length !== 1 || result.responses[0] === undefined) {
    throw new FidelityError([{ path: "$.responses", feature: "multiple or missing candidates", fidelity: "unsupported" }]);
  }
  const response = encodeProjectedChatResponse(result.responses[0], false);
  return result.fidelity === undefined ? response : { ...response, fidelity: result.fidelity };
}

function encodeProjectedChatResponse(response: CanonicalResponse, strict: boolean): ChatResponse {
  if (strict) {
    const issues = chatProjectionIssues(response);
    if (issues.length > 0) throw new FidelityError(issues);
  }
  const refusal = refusalText(response);
  const replay = assistantReplay(response);
  const reasoning = replay === null
    ? reasoningText(response) || reasoningSummaryText(response)
    : reasoningConvenienceText(replay.items.filter((item): item is Extract<AssistantReplayItem, { type: "reasoning" }> => item.type === "reasoning"));
  const reasoningSignature = unambiguousReasoningSignature(response);
  const logprobs = responseLogprobs(response);
  const assistant = replay === null ? null : {
    role: "assistant" as const,
    content: outputText(response),
    ...(refusal !== "" ? { refusal } : {}),
    ...(reasoning !== "" ? { reasoning } : {}),
    ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
    toolCalls: functionCalls(response).map(legacyToolCall),
    replay,
  };
  return {
    id: response.providerResponseId ?? response.id,
    provider: response.provider,
    model: response.model,
    text: outputText(response),
    assistant,
    ...(refusal !== "" ? { refusal } : {}),
    ...(reasoning !== "" ? { reasoning } : {}),
    ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
    toolCalls: functionCalls(response).map(legacyToolCall),
    ...(logprobs !== undefined ? { logprobs } : {}),
    finishReason: finishReason(response),
    usage: legacyUsage(response.usage),
  };
}

/** Chat has one reasoning lane: retain content when present, otherwise summary. */
function reasoningConvenienceText(
  items: ReadonlyArray<Extract<AssistantReplayItem, { type: "reasoning" }>>,
): string {
  return items.flatMap((item) =>
    (item.content.some((part) => part.text !== "") ? item.content : item.summary).map((part) => part.text),
  ).join("");
}

function assistantReplay(response: CanonicalResponse): AssistantReplay | null {
  // A response which did not complete cannot safely be appended as model
  // history, even if its visible convenience text is inspectable.
  if (response.status !== "completed" || response.termination?.reason === "error" || response.termination?.reason === "cancelled") return null;
  const items: AssistantReplayItem[] = [];
  let assistantMessageId: string | undefined;
  for (const item of response.output) {
    if (
      !((item.type === "message" && item.role === "assistant") ||
        item.type === "reasoning" || item.type === "function_call")
    ) return null;
    const id = item.assistantMessageId;
    if (assistantMessageId === undefined) assistantMessageId = id;
    if (assistantMessageId !== id) return null;
    if (item.status !== undefined && item.status !== "completed") return null;
    items.push(withoutTokenLogprobs(item));
  }
  if (assistantMessageId === undefined || items.length === 0) return null;
  return { schemaVersion: 1, assistantMessageId, items: returnedUnsignedByGemini(response, items) };
}

// Token logprobs describe how the answer was sampled, not what it said; no
// target takes them back as history.
function withoutTokenLogprobs(item: AssistantReplayItem): AssistantReplayItem {
  if (item.type !== "message" || !Array.isArray(item.content)) return item;
  if (!item.content.some((part) => part.type === "output_text" && (part.logprobs !== undefined || part.extensions?.["openai.chat"]?.logprobs !== undefined))) return item;
  return {
    ...item,
    content: item.content.map((part) => {
      if (part.type !== "output_text") return part;
      const { logprobs: _logprobs, extensions, ...rest } = part;
      const { logprobs: _raw, ...chat } = extensions?.["openai.chat"] ?? {};
      const kept = { ...extensions, ...(Object.keys(chat).length > 0 ? { "openai.chat": chat } : {}) };
      if (Object.keys(chat).length === 0) delete kept["openai.chat"];
      return { ...rest, ...(Object.keys(kept).length > 0 ? { extensions: kept } : {}) };
    }),
  };
}

// A Gemini model that does not think returns its calls with no thought
// signature, and takes them back that way. Marking them with the model that
// returned them lets a later turn to that model replay them as they arrived
// instead of treating them as unproven history.
function returnedUnsignedByGemini(response: CanonicalResponse, items: AssistantReplayItem[]): AssistantReplayItem[] {
  if (response.extensions?.["google.gemini"] === undefined) return items;
  const signed = items.some((item) => (item.type === "function_call" || item.type === "reasoning" || item.type === "message")
    && JSON.stringify(item).includes('"google.thought_signature"'));
  if (signed) return items;
  return items.map((item) => item.type !== "function_call" ? item
    : { ...item, extensions: { ...item.extensions, "google.gemini": { ...item.extensions?.["google.gemini"], returnedUnsigned: response.model } } });
}

function unambiguousReasoningSignature(response: CanonicalResponse): string | undefined {
  const signatures = response.output.flatMap((item) => item.type === "reasoning" && (item.providerState?.[0]?.type === "anthropic.thinking" || item.providerState?.[0]?.type === "minimax.thinking")
    ? [item.providerState[0].signature] : []);
  return signatures.length === 1 ? signatures[0] : undefined;
}

export function analyzeChatSdkResponse(result: ModelInvocationResult) {
  if (result.responses.length !== 1 || result.responses[0] === undefined) {
    return fidelityReport([
      {
        path: "$.responses",
        feature: "multiple or missing candidates",
        fidelity: "unsupported",
      },
    ]);
  }
  return fidelityReport(chatProjectionIssues(result.responses[0]));
}

function terminalDelta(response: CanonicalResponse, strict = true): ChatDelta {
  const issues = chatProjectionIssues(response);
  if (strict && issues.length > 0) throw new FidelityError(issues);
  const assistant = strict ? null : encodeProjectedChatResponse(response, false).assistant;
  return {
    finishReason: finishReason(response),
    usage: legacyUsage(response.usage),
    ...(assistant === null ? {} : { assistant }),
  };
}

function sameReplayState(
  left: ProviderReplayState,
  right: ProviderReplayState,
): boolean {
  if (left.type !== right.type) return false;
  if (left.type === "anthropic.thinking" && right.type === "anthropic.thinking")
    return left.signature === right.signature;
  if (left.type === "minimax.thinking" && right.type === "minimax.thinking")
    return left.signature === right.signature;
  if (
    left.type === "anthropic.redacted_thinking" &&
    right.type === "anthropic.redacted_thinking"
  )
    return left.data === right.data;
  if (
    left.type === "google.thought_signature" &&
    right.type === "google.thought_signature"
  )
    return (
      left.signature === right.signature && left.encoding === right.encoding
    );
  if (left.type === "openai.reasoning" && right.type === "openai.reasoning")
    return (
      left.itemId === right.itemId &&
      left.encryptedContent === right.encryptedContent
    );
  if (left.type === "openai.audio" && right.type === "openai.audio")
    return left.audioId === right.audioId;
  return false;
}

/** Isolated state for projecting one canonical invocation into Chat deltas. */
export interface ChatSdkStreamProjector {
  /** Project exactly one canonical event; an empty result is not public output. */
  project(event: ModelStreamEvent): ReadonlyArray<ChatDelta>;
}

/** Codec-local public lane; the SDK's ChatDelta remains function-only. */
export type ChatPublicDelta = ChatDelta & {
  readonly customToolCallDelta?: {
    readonly index: number;
    readonly id?: string;
    readonly name?: string;
    readonly input?: string;
  };
};

export function createChatPublicDeltaProjector(): { project(event: ModelStreamEvent): readonly ChatPublicDelta[] } {
  return createChatStreamProjector(false, true);
}

/**
 * Create one request-scoped Chat projection session. The session is also used
 * by the SDK gateway seam to align provider failover commitment with the first
 * Chat delta rather than with canonical framing events that Chat suppresses.
 */
export function createChatSdkStreamProjector(replayable = false): ChatSdkStreamProjector {
  return createChatStreamProjector(replayable, false);
}

function createChatStreamProjector(replayable: boolean, publicWire: boolean) {
  type ChatProjectionState = {
    readonly item: OutputItem;
    readonly outputIndex: number;
    readonly text: Set<number>;
    readonly reasoning: Set<number>;
    readonly reasoningSummary: Set<number>;
    readonly refusal: Set<number>;
    /** Text parts whose token logprobs have been sent. */
    readonly logprobs: Set<number>;
    toolArguments: boolean;
    /**
     * Some providers include the complete function arguments on the item
     * frame and then repeat that same value in the first arguments delta.
     * Keep this one-shot marker so Chat does not publish the bytes twice,
     * while still forwarding every genuinely subsequent delta.
     */
    itemArgumentsReplayPending?: string;
    replayState?: ProviderReplayState;
    replayEvent: boolean;
  };
  const toolIndices = new Map<string, number>();
  const items = new Map<string, ChatProjectionState>();
  const outputItems = new Map<number, string>();
  let nextToolIndex = 0;
  let publicOutputSeen = false;
  let openingUsage: Usage | undefined;
  const resetAttempt = (): void => {
    items.clear();
    outputItems.clear();
    toolIndices.clear();
    nextToolIndex = 0;
  };
  const projectionError = (
    path: string,
    feature: string,
    reason?: string,
  ): never => {
    throw new FidelityError([unsupported(path, feature, reason)]);
  };
  // A text part's token logprobs as Chat's, verbatim when they came from
  // Chat; tokens from another API are mapped entry by entry.
  const partLogprobs = (
    state: ChatProjectionState,
    contentIndex: number,
    tokens: readonly TokenLogprob[] | undefined,
    verbatim: ResponseLogprobs | undefined,
    strict = true,
  ): ResponseLogprobs | undefined => {
    const logprobs = verbatim ?? (tokens !== undefined && tokens.length > 0 ? chatLogprobsFromTokens(tokens) : undefined);
    // An item snapshot's issues are judged with the item.
    if (strict && logprobs === undefined && tokens !== undefined && tokens.length > 0)
      return projectionError("$.stream.logprobs", "logprobs", "These logprobs have no exact Chat carrier");
    if (logprobs !== undefined) state.logprobs.add(contentIndex);
    return logprobs;
  };
  const stateFor = (itemId: string, outputIndex: number, path: string) => {
    const state = items.get(itemId);
    if (state === undefined || state.outputIndex !== outputIndex) {
      return projectionError(
        path,
        "unknown or mismatched item identity",
        "Chat projection cannot correlate this event to an output item",
      );
    }
    return state;
  };
  const itemDeltas = (
    state: ChatProjectionState,
    item: OutputItem,
    path: string,
  ): ChatPublicDelta[] => {
    const issues = itemProjectionIssues(item, path, publicWire);
    if (!replayable && issues.length > 0) throw new FidelityError(issues);
    if (state.item.type !== item.type || state.item.id !== item.id)
      projectionError(path, "output item identity changed");
    if (state.item.type === "custom_tool_call" && item.type === "custom_tool_call") {
      if (state.item.callId !== item.callId || state.item.name !== item.name)
        projectionError(path, "custom call identity changed");
      const index = toolIndices.get(item.id);
      if (index !== undefined && !state.toolArguments) {
        state.toolArguments = true;
        return [{ customToolCallDelta: { index, input: item.input } }];
      }
      return [];
    }
    if (
      state.item.type === "function_call" &&
      item.type === "function_call" &&
      (state.item.callId !== item.callId || state.item.name !== item.name)
    ) {
      projectionError(path, "function call identity changed");
    }
    const priorReplay = state.replayState;
    const nextReplay =
      item.type === "reasoning" || item.type === "function_call"
        ? item.providerState?.[0]
        : undefined;
    if (
      priorReplay !== undefined &&
      nextReplay !== undefined &&
      !sameReplayState(priorReplay, nextReplay)
    ) {
      projectionError(
        `${path}.providerState`,
        "replay state changed for output item",
      );
    }
    if (item.type === "message" && item.role === "assistant") {
      if (typeof item.content === "string") {
        if (item.content !== "" && !state.text.has(0)) {
          state.text.add(0);
          return [{ text: item.content }];
        }
        return [];
      }
      const deltas: ChatDelta[] = [];
      for (const [index, part] of item.content.entries()) {
        if (
          part.type === "output_text" &&
          part.text !== "" &&
          !state.text.has(index)
        ) {
          state.text.add(index);
          const logprobs = partLogprobs(state, index, part.logprobs, chatLogprobs(part), false);
          deltas.push({ text: part.text, ...(logprobs !== undefined ? { logprobs } : {}) });
        } else if (
          part.type === "refusal" &&
          part.refusal !== "" &&
          !state.refusal.has(index)
        ) {
          state.refusal.add(index);
          deltas.push({ refusal: part.refusal });
        }
      }
      return deltas;
    }
    if (item.type === "reasoning") {
      const hasContent = item.content.some((part) => part.text !== "");
      const hasSummary = item.summary.some((part) => part.text !== "");
      if (
        !replayable && ((hasContent && state.reasoningSummary.size > 0) ||
        (hasSummary && state.reasoning.size > 0))
      ) {
        projectionError(
          `${path}.summary`,
          "simultaneous reasoning content and summary",
          "Chat has one reasoning-content lane and cannot preserve two distinct reasoning representations",
        );
      }
      const deltas: ChatDelta[] = [];
      for (const [index, part] of item.content.entries()) {
        if (part.text !== "" && !state.reasoning.has(index)) {
          state.reasoning.add(index);
          deltas.push({ reasoning: part.text });
        }
      }
      for (const [index, part] of item.summary.entries()) {
        // The one Chat reasoning lane prefers content. In replayable streams a
        // summary may arrive before content, so retain it in canonical replay
        // but delay public publication until the completed item proves that no
        // content lane superseded it.
        if (replayable && (hasContent || item.status !== "completed")) continue;
        if (part.text !== "" && !state.reasoningSummary.has(index)) {
          state.reasoningSummary.add(index);
          deltas.push({ reasoning: part.text });
        }
      }
      const replay = item.providerState?.[0];
      if ((replay?.type === "anthropic.thinking" || replay?.type === "minimax.thinking") && !state.replayEvent) {
        state.replayState = replay;
        state.replayEvent = true;
        deltas.push({ reasoningSignature: replay.signature });
      }
      return deltas;
    }
    if (item.type === "function_call") {
      const index = toolIndices.get(item.id);
      if (index === undefined) return [];
      if (item.arguments !== "" && !state.toolArguments) {
        state.toolArguments = true;
        return [{ toolCallDelta: { index, argumentsChunk: item.arguments } }];
      }
    }
    return [];
  };
  return {
    project(wrapped: ModelStreamEvent): readonly ChatPublicDelta[] {
      if (!isCandidateModelStreamEvent(wrapped)) throw new FidelityError([{ path: '$.stream', feature: 'invocation-level terminal', fidelity: 'unsupported' }]);
      if (
        wrapped.responseIndex !== 0 ||
        wrapped.inputIndex !== 0 ||
        wrapped.candidateIndex !== 0
      ) {
        throw new FidelityError([
          {
            path: "$.stream",
            feature: "multiple candidates",
            fidelity: "unsupported",
          },
        ]);
      }
      const event = wrapped.event;
      if (
        event.type === "response.created" &&
        !publicOutputSeen &&
        items.size > 0
      )
        resetAttempt();
      let deltas: ChatPublicDelta[];
      switch (event.type) {
        case "response.created": {
          // Held, never emitted here: a delta on framing alone would commit the route
          // and forfeit pre-output failover. It rides the first public delta instead.
          const opening = legacyUsage(event.response.usage);
          if (opening !== undefined && opening.inputTokens > 0) openingUsage = opening;
          deltas = [];
          break;
        }
        case "response.queued":
        case "response.in_progress":
          deltas = [];
          break;
        case "response.output_item.added": {
          const path = `$.stream.output[${event.outputIndex}]`;
          if (items.has(event.item.id) || outputItems.has(event.outputIndex))
            projectionError(path, "duplicate output item identity");
          const itemIssues = itemProjectionIssues(event.item, path, publicWire);
          if (!replayable && itemIssues.length > 0) throw new FidelityError(itemIssues);
          const state: ChatProjectionState = {
            item: event.item,
            outputIndex: event.outputIndex,
            text: new Set<number>(),
            reasoning: new Set<number>(),
            reasoningSummary: new Set<number>(),
            refusal: new Set<number>(),
            logprobs: new Set<number>(),
            toolArguments: false,
            replayEvent: false,
          };
          items.set(event.item.id, state);
          outputItems.set(event.outputIndex, event.item.id);
          if (publicWire && event.item.type === "custom_tool_call") {
            const index = nextToolIndex++;
            toolIndices.set(event.item.id, index);
            deltas = [{ customToolCallDelta: { index, id: event.item.callId, name: event.item.name, input: event.item.input } }];
            if (event.item.input !== "") {
              state.toolArguments = true;
              state.itemArgumentsReplayPending = event.item.input;
            }
          } else if (event.item.type === "function_call") {
            const index = nextToolIndex++;
            toolIndices.set(event.item.id, index);
            const signature = signatureFor(event.item);
            const replayState = event.item.providerState?.[0];
            if (replayState !== undefined) state.replayState = replayState;
            deltas = [
              {
                toolCallDelta: {
                  index,
                  id: event.item.callId,
                  name: event.item.name,
                  ...(event.item.arguments !== ""
                    ? { argumentsChunk: event.item.arguments }
                    : {}),
                  ...(signature !== undefined ? { signature } : {}),
                },
              },
            ];
            if (event.item.arguments !== "") {
              state.toolArguments = true;
              state.itemArgumentsReplayPending = event.item.arguments;
            }
          } else {
            deltas = itemDeltas(state, event.item, path);
          }
          break;
        }
        case "response.output_item.done": {
          const state = stateFor(
            event.item.id,
            event.outputIndex,
            `$.stream.output[${event.outputIndex}]`,
          );
          deltas = itemDeltas(
            state,
            event.item,
            `$.stream.output[${event.outputIndex}]`,
          );
          delete state.itemArgumentsReplayPending;
          break;
        }
        case "response.content_part.added":
        case "response.content_part.done": {
          const state = stateFor(
            event.itemId,
            event.outputIndex,
            `$.stream.output[${event.outputIndex}].content[${event.contentIndex}]`,
          );
          const path = `$.stream.output[${event.outputIndex}].content[${event.contentIndex}]`;
          const issues = contentPartProjectionIssues(event.part, path, publicWire);
          if (issues.length > 0) throw new FidelityError(issues);
          if (event.part.type === "output_text") {
            if (
              state.item.type !== "message" ||
              state.item.role !== "assistant"
            )
              return projectionError(path, "output text for non-message item");
            const logprobs = event.part.text !== "" && !state.text.has(event.contentIndex)
              ? partLogprobs(state, event.contentIndex, event.part.logprobs, chatLogprobs(event.part))
              : undefined;
            deltas =
              event.part.text !== "" && !state.text.has(event.contentIndex)
                ? (state.text.add(event.contentIndex),
                  [{ text: event.part.text, ...(logprobs !== undefined ? { logprobs } : {}) }])
                : [];
          } else if (event.part.type === "refusal") {
            if (
              state.item.type !== "message" ||
              state.item.role !== "assistant"
            )
              return projectionError(path, "refusal for non-message item");
            deltas =
              event.part.refusal !== "" &&
              !state.refusal.has(event.contentIndex)
                ? (state.refusal.add(event.contentIndex),
                  [{ refusal: event.part.refusal }])
                : [];
          } else if (event.part.type === "reasoning_text") {
            if (state.item.type !== "reasoning")
              return projectionError(
                path,
                "reasoning text for non-reasoning item",
              );
            if (!replayable && event.part.text !== "" && state.reasoningSummary.size > 0)
              return projectionError(
                path,
                "simultaneous reasoning content and summary",
              );
            deltas =
              event.part.text !== "" && !state.reasoning.has(event.contentIndex)
                ? (state.reasoning.add(event.contentIndex),
                  [{ reasoning: event.part.text }])
                : [];
          } else {
            return projectionError(
              path,
              event.part.type,
              "Chat has no corresponding content-part field",
            );
          }
          break;
        }
        case "response.output_text.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "message" || state.item.role !== "assistant")
            return projectionError(
              "$.stream",
              "output text for non-message item",
            );
          const delta = event.delta;
          if (delta === undefined)
            return projectionError(
              "$.stream.delta",
              "missing output text delta",
            );
          const streamedLogprobs = partLogprobs(state, event.contentIndex, event.logprobs, chatLogprobs(event));
          state.text.add(event.contentIndex);
          deltas = [{ text: delta, ...(streamedLogprobs !== undefined ? { logprobs: streamedLogprobs } : {}) }];
          break;
        }
        case "response.output_text.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "message" || state.item.role !== "assistant")
            return projectionError(
              "$.stream",
              "output text for non-message item",
            );
          const text = event.text;
          if (text === undefined)
            return projectionError("$.stream.text", "missing output text");
          deltas = [];
          // The finished text repeats the tokens its deltas carried; they are
          // sent here only when no delta sent them.
          const doneLogprobs = state.logprobs.has(event.contentIndex) ? undefined : partLogprobs(state, event.contentIndex, event.logprobs, undefined);
          if (!state.text.has(event.contentIndex) && text !== "") {
            state.text.add(event.contentIndex);
            deltas.push({ text, ...(doneLogprobs !== undefined ? { logprobs: doneLogprobs } : {}) });
          } else if (doneLogprobs !== undefined) {
            deltas.push({ logprobs: doneLogprobs });
          }
          break;
        }
        case "response.refusal.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "message" || state.item.role !== "assistant")
            return projectionError("$.stream", "refusal for non-message item");
          const delta = event.delta;
          if (delta === undefined)
            return projectionError("$.stream.delta", "missing refusal delta");
          state.refusal.add(event.contentIndex);
          deltas = [{ refusal: delta }];
          break;
        }
        case "response.refusal.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "message" || state.item.role !== "assistant")
            return projectionError("$.stream", "refusal for non-message item");
          const refusal = event.refusal;
          if (refusal === undefined)
            return projectionError("$.stream.refusal", "missing refusal");
          deltas =
            !state.refusal.has(event.contentIndex) && refusal !== ""
              ? (state.refusal.add(event.contentIndex), [{ refusal }])
              : [];
          break;
        }
        case "response.reasoning_text.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning text for non-reasoning item",
            );
          const delta = event.delta;
          if (delta === undefined)
            return projectionError(
              "$.stream.delta",
              "missing reasoning text delta",
            );
          if (!replayable && delta !== "" && state.reasoningSummary.size > 0)
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          state.reasoning.add(event.contentIndex);
          deltas = [{ reasoning: delta }];
          break;
        }
        case "response.reasoning_text.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning text for non-reasoning item",
            );
          const text = event.text;
          if (text === undefined)
            return projectionError("$.stream.text", "missing reasoning text");
          if (
            text !== "" &&
            !state.reasoning.has(event.contentIndex) &&
            !replayable && state.reasoningSummary.size > 0
          )
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          deltas =
            !state.reasoning.has(event.contentIndex) && text !== ""
              ? (state.reasoning.add(event.contentIndex), [{ reasoning: text }])
              : [];
          break;
        }
        case "response.reasoning_summary_part.added":
        case "response.reasoning_summary_part.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning summary for non-reasoning item",
            );
          const text = event.part.text;
          if (replayable) {
            // Do not mark this as emitted: summary-only items publish their
            // convenience text from output_item.done, after we know content
            // did not arrive later for the same item.
            deltas = [];
            break;
          }
          if (!replayable && text !== "" && state.reasoning.size > 0)
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          deltas =
            text !== "" && !state.reasoningSummary.has(event.summaryIndex)
              ? (state.reasoningSummary.add(event.summaryIndex),
                [{ reasoning: text }])
              : [];
          break;
        }
        case "response.reasoning_summary_text.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning summary for non-reasoning item",
            );
          if (event.summaryIndex === undefined)
            return projectionError(
              "$.stream.summaryIndex",
              "missing reasoning summary index",
            );
          if (event.delta === undefined)
            return projectionError(
              "$.stream.delta",
              "missing reasoning summary delta",
            );
          if (replayable) {
            deltas = [];
            break;
          }
          if (!replayable && event.delta !== "" && state.reasoning.size > 0)
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          state.reasoningSummary.add(event.summaryIndex);
          deltas = [{ reasoning: event.delta }];
          break;
        }
        case "response.reasoning_summary_text.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning summary for non-reasoning item",
            );
          if (event.summaryIndex === undefined)
            return projectionError(
              "$.stream.summaryIndex",
              "missing reasoning summary index",
            );
          if (event.text === undefined)
            return projectionError(
              "$.stream.text",
              "missing reasoning summary text",
            );
          if (replayable) {
            deltas = [];
            break;
          }
          if (
            event.text !== "" &&
            !state.reasoningSummary.has(event.summaryIndex) &&
            !replayable && state.reasoning.size > 0
          )
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          deltas =
            !state.reasoningSummary.has(event.summaryIndex) && event.text !== ""
              ? (state.reasoningSummary.add(event.summaryIndex),
                [{ reasoning: event.text }])
              : [];
          break;
        }
        case "response.provider_replay_state.added": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type === "custom_tool_call")
            return projectionError("$.stream", "custom replay state has no Chat carrier");
          if (event.state.type === "google.thought_signature") {
            // A content-part signature is optional replay state Google never
            // asks back, and it does not occupy the item's one carrier slot,
            // so it is dropped without disturbing tool-call signature state.
            if (event.contentIndex !== undefined) {
              deltas = [];
              break;
            }
            if (
              state.replayState !== undefined &&
              !sameReplayState(state.replayState, event.state)
            ) {
              return projectionError(
                "$.stream",
                "multiple or ambiguous replay states",
              );
            }
            state.replayEvent = true;
            state.replayState = event.state;
            if (state.item.type === "function_call") {
              const index = toolIndices.get(event.itemId);
              deltas =
                index === undefined
                  ? []
                  : [
                      {
                        toolCallDelta: {
                          index,
                          signature: event.state.signature,
                        },
                      },
                    ];
            } else
              return projectionError(
                "$.stream",
                "Google thought signature on non-tool output",
                "Chat has no lossless carrier for this replay state",
              );
            break;
          }
          if (
            (event.state.type !== "anthropic.thinking" && event.state.type !== "minimax.thinking") ||
            state.item.type !== "reasoning"
          )
            return projectionError(
              "$.stream",
              "provider replay state",
              "Chat only carries Messages thinking signatures on reasoningSignature",
            );
          if (state.replayEvent || state.replayState !== undefined)
            return projectionError(
              "$.stream",
              "multiple or ambiguous replay states",
            );
          state.replayEvent = true;
          state.replayState = event.state;
          deltas = [{ reasoningSignature: event.state.signature }];
          break;
        }
        case "response.function_call_arguments.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          const index = toolIndices.get(event.itemId);
          if (index === undefined)
            return projectionError(
              "$.stream",
              "function arguments for unknown item",
            );
          if (state.item.type !== "function_call")
            return projectionError(
              "$.stream",
              "function arguments for non-function item",
            );
          const delta = event.delta;
          if (delta === undefined)
            return projectionError(
              "$.stream.delta",
              "missing function arguments delta",
            );
          const replay = state.itemArgumentsReplayPending;
          delete state.itemArgumentsReplayPending;
          if (replay !== undefined && delta === replay) {
            deltas = [];
            break;
          }
          state.toolArguments = true;
          deltas = [{ toolCallDelta: { index, argumentsChunk: delta } }];
          break;
        }
        case "response.function_call_arguments.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          const index = toolIndices.get(event.itemId);
          if (index === undefined)
            return projectionError(
              "$.stream",
              "function arguments for unknown item",
            );
          if (state.item.type !== "function_call")
            return projectionError(
              "$.stream",
              "function arguments for non-function item",
            );
          const functionItem = state.item;
          const name = event.name;
          if (name === undefined)
            return projectionError("$.stream.name", "missing function name");
          if (name !== functionItem.name)
            return projectionError("$.stream.name", "function name changed");
          const value = event.value;
          if (value === undefined)
            return projectionError(
              "$.stream.value",
              "missing function arguments",
            );
          delete state.itemArgumentsReplayPending;
          deltas = state.toolArguments
            ? []
            : ((state.toolArguments = true),
              [{ toolCallDelta: { index, argumentsChunk: value } }]);
          break;
        }
        case "response.custom_tool_call_input.delta":
        case "response.custom_tool_call_input.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          const index = toolIndices.get(event.itemId);
          if (hasExtensions(event)) return projectionError("$.stream.extensions", "custom input extensions");
          if (!publicWire || state.item.type !== "custom_tool_call" || index === undefined)
            return projectionError("$.stream", "custom input for unsupported item");
          const value = event.type === "response.custom_tool_call_input.delta" ? event.delta : event.value;
          if (value === undefined) return projectionError("$.stream", "missing custom input");
          const replay = state.itemArgumentsReplayPending;
          delete state.itemArgumentsReplayPending;
          if (event.type === "response.custom_tool_call_input.delta") {
            deltas = replay !== undefined && replay === value ? [] : [{ customToolCallDelta: { index, input: value } }];
          } else {
            deltas = state.toolArguments ? [] : [{ customToolCallDelta: { index, input: value } }];
          }
          if (value !== "" || event.type === "response.custom_tool_call_input.done")
            state.toolArguments = true;
          break;
        }
        // Chat returns citations with the answer, once every text part and
        // source has arrived. Progress never becomes a client tool request.
        case "response.output_text.annotation.added":
          if (!publicWire || event.annotation.type !== "url_citation"
            || stateFor(event.itemId, event.outputIndex, "$.stream").item.type !== "message")
            return projectionError("$.stream", event.type, "Chat has no lossless carrier for this annotation");
          deltas = [];
          break;
        case "response.hosted_tool.progress":
          if (!publicWire || event.family !== "web_search_call"
            || stateFor(event.itemId, event.outputIndex, "$.stream").item.type !== "web_search_call")
            return projectionError("$.stream", event.type, "Chat has no lossless carrier for this hosted tool");
          deltas = [];
          break;
        case "response.mcp_call_arguments.delta":
        case "response.mcp_call_arguments.done":
        case "response.code_interpreter_call_code.delta":
        case "response.code_interpreter_call_code.done":
        case "response.audio.delta":
        case "response.audio.done":
        case "response.audio.transcript.delta":
        case "response.audio.transcript.done":
        case "opaque":
        case "error":
          return projectionError(
            "$.stream",
            event.type,
            "Chat has no lossless carrier for this semantic event",
          );
        case "response.completed":
        case "response.incomplete":
        case "response.failed":
          if (publicWire) {
            const issues = chatProjectionIssues(event.response, true, true);
            if (issues.length > 0) throw new FidelityError(issues);
            deltas = [];
            for (const state of items.values()) {
              const item = event.response.output[state.outputIndex];
              if (state.item.type === "web_search_call" && (item?.type !== "web_search_call" || item.id !== state.item.id))
                projectionError("$.stream.response.output", "search identity changed");
              if (state.item.type !== "custom_tool_call") continue;
              if (item === undefined || item.type !== "custom_tool_call" ||
                  item.id !== state.item.id || item.callId !== state.item.callId ||
                  item.name !== state.item.name)
                projectionError("$.stream.response.output", "custom call identity changed");
            }
            for (const [outputIndex, item] of event.response.output.entries()) {
              if (item.type !== "custom_tool_call") continue;
              if (items.has(item.id) || outputItems.has(outputIndex)) {
                const state = stateFor(item.id, outputIndex, "$.stream.response.output");
                deltas.push(...itemDeltas(state, item, "$.stream.response.output"));
              } else {
                const index = nextToolIndex++;
                toolIndices.set(item.id, index);
                deltas.push({ customToolCallDelta: { index, id: item.callId, name: item.name, input: item.input } });
              }
            }
            deltas.push({ finishReason: finishReason(event.response, true), usage: legacyUsage(event.response.usage) });
          } else deltas = [terminalDelta(event.response, !replayable)];
          break;
        default:
          return projectionError(
            "$.stream",
            "unhandled canonical event",
            "unhandled canonical event cannot be dropped",
          );
      }
      // Chat DTOs intentionally remain wire-shaped and have no fidelity field.
      // The canonical observer/result carries that metadata; commitment is
      // based only on actual public Chat deltas.
      const projected = deltas;
      // The held opening usage rides out with the first public delta that has none
      // of its own, so a dialect stating it up front can read it from that delta.
      if (openingUsage !== undefined && projected.length > 0) {
        const head = projected[0];
        if (head !== undefined && head.usage === undefined) projected[0] = { ...head, usage: openingUsage };
        openingUsage = undefined;
      }
      if (projected.length > 0) publicOutputSeen = true;
      return projected;
    },
  };
}

/** Canonical stream -> public SDK Chat deltas without changing event order. */
export async function* encodeChatSdkStream(
  events: AsyncIterable<ModelStreamEvent>,
): AsyncGenerator<ChatDelta, void, void> {
  const projector = createChatSdkStreamProjector();
  for await (const event of events) {
    for (const delta of projector.project(event)) yield delta;
  }
}

/** SDK stream projection with an appendable terminal carried from canonical state. */
export async function* encodeReplayableChatSdkStream(
  events: AsyncIterable<ModelStreamEvent>,
): AsyncGenerator<ChatDelta, void, void> {
  const projector = createReplayableChatSdkStreamProjector();
  for await (const wrapped of events) yield* projector.project(wrapped);
}

/**
 * The replayable SDK projection one canonical event at a time, for a host that
 * commits an attempt on the deltas its caller actually sees.
 */
export function createReplayableChatSdkStreamProjector(): ChatSdkStreamProjector {
  const projector = createChatSdkStreamProjector(true);
  // The decision rides the first delta after the event that carries it.
  let fidelity: FidelityDecision | undefined;
  let reported = false;
  return {
    project(wrapped) {
      const projected = projector.project(wrapped);
      const event = wrapped.event;
      if (!reported) fidelity ??= wrapped.fidelity;
      const assistant = event.type === "response.completed"
        ? encodeProjectedChatResponse(event.response, false).assistant
        : null;
      return projected.map((projectedDelta) => {
        const delta = !reported && fidelity !== undefined ? { ...projectedDelta, fidelity } : projectedDelta;
        if (delta !== projectedDelta) reported = true;
        return assistant !== null && delta.finishReason !== undefined ? { ...delta, assistant } : delta;
      });
    },
  };
}

export function singleCoordinate(): readonly ResponseCoordinate[] {
  return [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }];
}

export function canonicalInputItems(
  input: CanonicalInput,
): readonly InputItem[] {
  if (Array.isArray(input)) return input as readonly InputItem[];
  throw new FidelityError([
    { path: "$.input", feature: "non-item input", fidelity: "unsupported" },
  ]);
}

export function outputItemContent(
  item: OutputItem,
): readonly OutputContentPart[] {
  return item.type === "message" &&
    item.role === "assistant" &&
    Array.isArray(item.content)
    ? item.content
    : [];
}

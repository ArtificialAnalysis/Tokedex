import { admitCompiledAuthorityV2 } from './compiled-authority-v2.js';
import { resolveTenantEndpoint, type SlotReference } from '@tokedex/provider-configuration/tenant-slots';
import { adaptiveStateKindsV2, type AdaptiveCoverageObservationV2 } from "./adaptive-conformance-v2.js";
import assert from "node:assert/strict";
import { tool, type AssistantMessage, type ChatResponse, type ProviderClient } from "@tokedex/core";
import { decodeChatSdkRequest, encodeReplayableChatSdkResponse, encodeReplayableChatSdkStream } from "@tokedex/codecs/openai-chat";
import {
  createInMemoryContinuationLeaseStore,
  type Annotation,
  type CanonicalResponseRequest,
  type ModelStreamEvent,
  type OutputContentPart,
  type OutputItem,
} from "@tokedex/core/ir";
import {
  newStreamAccumulator,
  snapshotToChatResponse,
  createRequestAuthorizerRegistry,
} from "@tokedex/core/provider-utils";
import { CompiledGroupEngine, compileCatalogueAdapterBindings, createCompiledRoute, type CompiledAdapterBinding } from "@tokedex/engine";
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import {
  type CompiledDeployment,
  type CompiledProviderConfiguration,
} from "@tokedex/provider-configuration";
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getModelGroupStrategyRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();
const MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT = getModelGroupStrategyRegistrySnapshot();
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayModelGroupStrategyRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from "@tokedex/provider-runtime-assets/trusted-composition";
import * as z from "zod";
import type { ProviderExecutionV2 } from "./controlled-provider-fetch-v2.js";
import {
  createControlledProviderExecutionPortsV2,
  type ControlledProviderExecutionPortsV2,
  type ControlledProviderExecutionV2,
} from "./controlled-provider-fetch-v2.js";
import type { PostSdkCaseBindingV2 } from "./binding-v2.js";
import type { PortBindingV2 } from "./ports-v2.js";
import { POST_SDK_GATEWAY_CELLS_V2, type POST_SDK_RICH_SCENARIOS_V2 } from "./cohort-v2.js";
import { observeAdaptiveNativeReasoningV2 } from "./adaptive-response-observation-v2.js";
import { HistoryDiagnosticErrorV2, historyTextMismatchKindV2 } from "./history-diagnostic-v2.js";
import type { CallReservation } from '../framework/call-budget.js';

export type ConsumedSdkRichScenarioV2 =
  (typeof POST_SDK_RICH_SCENARIOS_V2)[number];
export interface ConsumedSdkRichStateV2 {
  first?: ChatResponse;
  firstResponsesOutput?: readonly OutputItem[];
  firstResponsesCallId?: string;
  secondResponsesOutput?: readonly OutputItem[];
  secondResponsesCallId?: string;
  adaptiveOutput?: readonly OutputItem[];
  adaptiveCoverage?: Pick<AdaptiveCoverageObservationV2, "reasoningPresent" | "signedState">;
  adaptiveCallId?: string;
  adaptiveContinuations?: ReturnType<
    typeof createInMemoryContinuationLeaseStore
  >;
}
const weatherTool = tool({
  name: "get_weather",
  description: "Get the weather for one city.",
  parameters: z.object({ city: z.string() }),
});
const responsesHistory = [
  {
    type: "message" as const,
    role: "user" as const,
    content: "The agreed retrieval code is alpha.",
  },
  {
    type: "message" as const,
    assistantMessageId: "post-sdk-history-alpha",
    role: "assistant" as const,
    content: "I will retain the agreed retrieval code.",
  },
  {
    type: "message" as const,
    role: "user" as const,
    content: "What retrieval code did we agree on? Reply only with it.",
  },
] as const satisfies CanonicalResponseRequest["input"];
const responseTool = {
  type: "function" as const,
  name: "get_weather",
  description: "Get the weather for one city.",
  parameters: {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
    additionalProperties: false,
  },
};
const adaptiveMathPrompt =
  "Work through this carefully before responding. Compute (37 × 29) + (18 × 7). Then decide whether the result is divisible by 5. Reply exactly as <number>, <yes|no>.";

const adaptiveToolPrompt =
  "Weather in Paris?";

function assertPositiveUsage(usage: unknown, scenarioId: string): void {
  const value = usage as {
    readonly inputTokens?: unknown;
    readonly outputTokens?: unknown;
    readonly totalTokens?: unknown;
  };
  assert.ok(
    typeof value.inputTokens === "number" &&
      typeof value.outputTokens === "number" &&
      typeof value.totalTokens === "number" &&
      Number.isSafeInteger(value.inputTokens) &&
      Number.isSafeInteger(value.outputTokens) &&
      Number.isSafeInteger(value.totalTokens) &&
      value.inputTokens > 0 &&
      value.outputTokens > 0 &&
      value.totalTokens >= value.inputTokens + value.outputTokens,
    `${scenarioId} reports positive coherent usage`,
  );
}
// This is intentionally independent from the production Responses encoder: it
// is a closed expected-wire oracle for terminal items the native decoder can
// admit into this three-turn test cohort.
function expectedNativeAnnotation(annotation: Annotation): Record<string, unknown> {
  if (annotation.type === "url_citation")
    return {
      type: annotation.type,
      url: annotation.url,
      title: annotation.title,
      start_index: annotation.startIndex,
      end_index: annotation.endIndex,
    };
  if (annotation.type === "file_citation")
    return {
      type: annotation.type,
      file_id: annotation.fileId,
      filename: annotation.filename,
      index: annotation.index,
    };
  if (annotation.type === "provider_citation") {
    if (annotation.dialect !== "openai.responses")
      throw new Error(`unsupported replay annotation dialect ${annotation.dialect}`);
    const toNative = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(toNative);
      if (value === null || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
          key.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
          toNative(entry),
        ]),
      );
    };
    return toNative(annotation.citation) as Record<string, unknown>;
  }
  throw new Error(`unsupported replay annotation ${(annotation as { type: string }).type}`);
}

function expectedNativeMessagePart(part: OutputContentPart): Record<string, unknown> {
  if (part.type === "output_text")
    return {
      type: part.type,
      text: part.text,
      annotations: part.annotations.map(expectedNativeAnnotation),
    };
  if (part.type === "reasoning_text") return { type: part.type, text: part.text };
  if (part.type === "refusal") return { type: part.type, refusal: part.refusal };
  if (part.type === "output_audio")
    return {
      type: part.type,
      ...(part.id == null ? {} : { id: part.id }),
      ...(part.data == null ? {} : { data: part.data }),
      ...(part.transcript == null ? {} : { transcript: part.transcript }),
      ...(part.expiresAt == null ? {} : { expires_at: part.expiresAt }),
    };
  throw new Error(`unsupported replay message content ${part.type}`);
}

function expectedNativeResponsesReplayItem(item: OutputItem): Record<string, unknown> {
  if (item.type === "reasoning")
    return {
      type: item.type,
      ...(item.id === undefined ? {} : { id: item.id }),
      summary: item.summary.map((part) => ({ type: part.type, text: part.text })),
      ...(item.content.length === 0
        ? {}
        : { content: item.content.map((part) => {
          if (part.type !== "reasoning_text")
            throw new Error(`unsupported replay reasoning content ${part.type}`);
          return { type: part.type, text: part.text };
        }) }),
      ...(item.encryptedContent == null ? {} : { encrypted_content: item.encryptedContent }),
    };
  if (item.type === "function_call")
    return {
      type: item.type,
      ...(item.id === undefined ? {} : { id: item.id }),
      call_id: item.callId,
      name: item.name,
      arguments: item.arguments,
    };
  if (item.type === "message") {
    if (item.name !== undefined)
      throw new Error("unsupported replay assistant message name");
    return {
      type: item.type,
      role: item.role,
      content: typeof item.content === "string"
        ? item.content
        : item.content.map(expectedNativeMessagePart),
      ...(item.id === undefined ? {} : { id: item.id }),
      ...(item.status === undefined ? {} : { status: item.status }),
      ...(item.phase == null ? {} : { phase: item.phase }),
    };
  }
  throw new Error(`unsupported replay item ${item.type}`);
}
const isResponses = (s: ConsumedSdkRichScenarioV2) =>
  s.cellId.startsWith("openai-responses");
const isTool = (kind: string) =>
  kind.includes("function") || kind.includes("signed-tool");
// These live stimuli need enough completion room to distinguish a provider
// truncation from a routing failure. Tool requests and their replays receive
// additional room for structured arguments; adaptive reasoning retains its
// separately reviewed 4096-token allowance.
const RICH_SIMPLE_MAX_OUTPUT_TOKENS = 1024;
const RICH_TOOL_REPLAY_MAX_OUTPUT_TOKENS = 2048;
const RICH_ADAPTIVE_MAX_OUTPUT_TOKENS = 4096;
function chatOrMessagesOutputCap(s: ConsumedSdkRichScenarioV2): number {
  if (s.kind.includes("adaptive")) return RICH_ADAPTIVE_MAX_OUTPUT_TOKENS;
  return isTool(s.kind)
    ? RICH_TOOL_REPLAY_MAX_OUTPUT_TOKENS
    : RICH_SIMPLE_MAX_OUTPUT_TOKENS;
}
const responseFidelity = (provider: ProviderClient) => ({
  policy: "strict" as const,
  providerProfileId: provider.profile?.id ?? "",
  fidelity: "native" as const,
  degradations: [],
});

/**
 * The encrypted continuation field is an opaque provider state token. Within
 * this reviewed Responses continuation cohort, a terminal reasoning item may
 * carry a different token from its earlier `output_item.done` counterpart.
 * Everything else remains byte-for-byte structurally identical, and the
 * terminal item is the only item retained for the next native request.
 */
export function assertResponsesStreamOutputCoherence(
  doneOutput: readonly OutputItem[],
  terminalOutput: readonly OutputItem[],
  requireStateOnReasoningItems: boolean,
  scenarioId: string,
): void {
  assert.equal(
    doneOutput.length,
    terminalOutput.length,
    `${scenarioId} done output count matches terminal output`,
  );
  for (const [index, doneItem] of doneOutput.entries()) {
    const terminalItem = terminalOutput[index]!;
    if (doneItem.type !== "reasoning" || terminalItem.type !== "reasoning") {
      assert.deepEqual(
        doneItem,
        terminalItem,
        `${scenarioId} terminal output coheres with ordered done items at ${index}`,
      );
      continue;
    }
    if (
      !requireStateOnReasoningItems &&
      doneItem.encryptedContent === undefined &&
      terminalItem.encryptedContent === undefined
    ) {
      assert.deepEqual(
        doneItem,
        terminalItem,
        `${scenarioId} terminal no-state reasoning coheres with ordered done item at ${index}`,
      );
      continue;
    }
    assert.ok(
      typeof doneItem.encryptedContent === "string" &&
        doneItem.encryptedContent.length > 0,
      `${scenarioId} done reasoning item has non-empty encrypted state at ${index}`,
    );
    assert.ok(
      typeof terminalItem.encryptedContent === "string" &&
        terminalItem.encryptedContent.length > 0,
      `${scenarioId} terminal reasoning item has non-empty encrypted state at ${index}`,
    );
    const { encryptedContent: _doneEncryptedContent, ...doneWithoutState } =
      doneItem;
    const {
      encryptedContent: _terminalEncryptedContent,
      ...terminalWithoutState
    } = terminalItem;
    assert.deepEqual(
      doneWithoutState,
      terminalWithoutState,
      `${scenarioId} terminal reasoning item changes only opaque encrypted state at ${index}`,
    );
  }
}

async function invokeResponses(
  provider: ProviderClient,
  s: ConsumedSdkRichScenarioV2,
  model: string,
  call: number,
  signal: AbortSignal,
  state: ConsumedSdkRichStateV2,
): Promise<"continue" | "passed"> {
  const threeTurn = s.kind === "function-encrypted-state-three-turn-tool-roundtrip-low";
  const tools = threeTurn ? call >= 2 : s.kind.includes("function-encrypted-state");
  const input =
    call === 1
      ? s.id === "openai-responses-buffered-reasoning-low"
        ? responsesHistory
        : "Weather in Paris?"
      : threeTurn && call === 2
        ? [
            { type: "message" as const, role: "user" as const, content: "Weather in Paris?" },
            ...(state.firstResponsesOutput ?? []),
            { type: "message" as const, role: "user" as const, content: "Use get_weather to check the weather in Paris now." },
          ]
      : [
          {
            type: "message" as const,
            role: "user" as const,
            content: "Weather in Paris?",
          },
          ...(state.firstResponsesOutput ?? []),
          ...(threeTurn ? [{ type: "message" as const, role: "user" as const, content: "Use get_weather to check the weather in Paris now." }] : []),
          ...(threeTurn ? state.secondResponsesOutput ?? [] : []),
          {
            type: "function_call_output" as const,
            callId: threeTurn ? state.secondResponsesCallId! : state.firstResponsesCallId!,
            output: '{"tempC":22}',
          },
        ];
  const request: CanonicalResponseRequest = {
    model,
    input,
    maxOutputTokens: 4096,
    reasoning: { effort: "low" },
    include: ["reasoning.encrypted_content"],
    ...(threeTurn ? { store: false } : {}),
    ...(tools
      ? {
          tools: [responseTool],
          toolChoice:
            threeTurn ? (call === 2 ? { type: "function" as const, name: "get_weather" } : "auto") : call === 1
              ? { type: "function" as const, name: "get_weather" }
              : ("auto" as const),
          parallelToolCalls: false,
        }
      : {}),
  };
  if (!s.kind.includes("stream") && !tools && !threeTurn) {
    assert.ok(provider.invoke);
    const result = await provider.invoke(request, {
      signal,
      fidelity: responseFidelity(provider),
    });
    const output = result.responses[0]?.output ?? [];
    assertPositiveUsage(result.responses[0]?.usage, s.id);
    assert.equal(
      output.find((item) => item.type === "message")?.type,
      "message",
    );
    assert.ok(
      output.some((item) => item.type === "reasoning"),
      `${s.id} buffered response carries reasoning`,
    );
    if (s.id === "openai-responses-buffered-reasoning-low") {
      const text = output
        .filter((item) => item.type === "message")
        .flatMap((item) =>
          typeof item.content === "string"
            ? [item.content]
            : item.content
                .filter((part) => part.type === "output_text")
                .map((part) => part.text),
        )
        .join("");
      assert.equal(
        text.trim(),
        "alpha",
        `${s.id} retains prior context`,
      );
    }
    return "passed";
  }
  assert.ok(provider.streamEvents);
  const events: ModelStreamEvent[] = [];
  for await (const e of provider.streamEvents(request, {
    signal,
    fidelity: responseFidelity(provider),
  }))
    events.push(e);
  const live = events.filter((e) => e.event.type !== "invocation.completed");
  const terminal = live.find((e) => e.event.type === "response.completed");
  assert.ok(terminal !== undefined, `${s.id} stream terminates`);
  assert.equal(
    live.some(
      (e) =>
        e.event.type === "error" ||
        e.event.type === "response.failed" ||
        e.event.type === "response.incomplete",
    ),
    false,
  );
  assert.equal(terminal.event.type, "response.completed");
  if (tools) assertPositiveUsage(terminal.event.response.usage, s.id);
  const terminalOutput = terminal.event.response.output;
  const doneByIndex = new Map<number, OutputItem>();
  for (const entry of live) {
    if (entry.event.type !== "response.output_item.done") continue;
    const index = entry.event.outputIndex;
    assert.ok(Number.isSafeInteger(index) && index >= 0, `${s.id} done item has output index`);
    assert.equal(doneByIndex.has(index), false, `${s.id} has no duplicate done output index`);
    doneByIndex.set(index, entry.event.item);
  }
  assert.equal(doneByIndex.size, terminalOutput.length, `${s.id} done output count matches terminal output`);
  const doneOutput = terminalOutput.map((_item, index) => {
    const item = doneByIndex.get(index);
    assert.ok(item !== undefined, `${s.id} has contiguous done output indices`);
    return item;
  });
  assertResponsesStreamOutputCoherence(
    doneOutput,
    terminalOutput,
    s.kind.includes("function-encrypted-state"),
    s.id,
  );
  if (threeTurn && call === 1) {
    assert.ok(terminalOutput.some((item) => item.type === "message" && Array.isArray(item.content) && item.content.some((part) => part.type === "output_text" && part.text.trim().length > 0)), `${s.id} bootstrap carries non-empty assistant text`);
    assert.ok(terminalOutput.some((item) => item.type === "reasoning" && item.encryptedContent && item.encryptedContent.length > 0), `${s.id} bootstrap carries encrypted reasoning`);
    state.firstResponsesOutput = terminalOutput;
    return "continue";
  }
  if (!tools || (threeTurn && call === 3) || (call !== 1 && !threeTurn)) {
    const text = live.find(
      (e) => e.event.type === "response.output_text.delta",
    );
    const delta =
      text?.event.type === "response.output_text.delta"
        ? text.event.delta
        : undefined;
    assert.ok(
      delta !== undefined && delta.length > 0,
      `${s.id} stream carries text`,
    );
    if (threeTurn && call === 3) {
      assert.ok(terminalOutput.some((item) => item.type === "message" && Array.isArray(item.content) && item.content.some((part) => part.type === "output_text" && part.text.trim().length > 0)), `${s.id} final terminal carries non-empty assistant text`);
    }
    if (s.kind.includes("reasoning"))
      assert.ok(
        live.some(
          (e) =>
            e.event.type.startsWith("response.reasoning_") ||
            (e.event.type === "response.output_item.done" &&
              e.event.item.type === "reasoning"),
        ),
        `${s.id} stream carries reasoning`,
      );
    return "passed";
  }
  const reasoningItems = terminalOutput.filter((item) => item.type === "reasoning");
  const functionCalls = terminalOutput.filter(
    (item) => item.type === "function_call",
  );
  assert.equal(functionCalls.length, 1, `${s.id} has one function call`);
  const functionCall = functionCalls[0]!;
  if (!threeTurn)
    assert.ok(
      reasoningItems.some(
        (item) => item.encryptedContent && item.encryptedContent.length > 0,
      ),
      `${s.id} captures encrypted state`,
    );
  assert.equal(functionCall.type, "function_call");
  assert.ok(functionCall.callId.length > 0);
  assert.equal(functionCall.name, "get_weather");
  if (threeTurn && call === 2) {
    assert.deepEqual(JSON.parse(functionCall.arguments), { city: "Paris" }, `${s.id} tool call selects Paris`);
    state.secondResponsesOutput = terminalOutput;
    state.secondResponsesCallId = functionCall.callId;
    return "continue";
  }
  state.firstResponsesOutput = terminalOutput;
  state.firstResponsesCallId = functionCall.callId;
  return "continue";
}

function capturedGoogleAssistant(state: ConsumedSdkRichStateV2): AssistantMessage {
  const assistant = state.first?.assistant;
  assert.ok(assistant?.replay?.items.length, "Google continuation requires the complete appendable assistant turn");
  return assistant;
}

function googleProviderCallId(call: { readonly callId: string; readonly callIdSource: "provider" | "router" }): { readonly id?: string } {
  assert.ok(call.callId.length > 0);
  assert.ok(call.callIdSource === "provider" || call.callIdSource === "router");
  return call.callIdSource === "provider" ? { id: call.callId } : {};
}

/** Independent wire oracle: retain every captured part and signature in order. */
function googleReplayParts(state: ConsumedSdkRichStateV2): readonly Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  const signature = (states: readonly { readonly type: string }[] | undefined) => {
    if (states === undefined || states.length === 0) return {};
    assert.equal(states.length, 1, "Google replay must not discard extra provider state");
    const entry = states[0] as { readonly type: string; readonly signature?: string };
    assert.equal(entry.type, "google.thought_signature");
    assert.ok(typeof entry.signature === "string" && entry.signature.length > 0);
    return { thoughtSignature: entry.signature };
  };
  for (const item of capturedGoogleAssistant(state).replay!.items) {
    assert.equal(item.status, "completed");
    if (item.type === "function_call") {
      parts.push({ functionCall: { name: item.name, args: JSON.parse(item.arguments) as unknown, ...googleProviderCallId(item) }, ...signature(item.providerState) });
    } else {
      if (item.type === "reasoning") {
        assert.equal(item.providerState, undefined, "Google reasoning state must remain attached to its part");
        assert.equal(item.summary.length, 0);
      }
      assert.ok(Array.isArray(item.content));
      for (const part of item.content) {
        assert.equal(part.type, item.type === "reasoning" ? "reasoning_text" : "output_text");
        assert.ok("text" in part);
        parts.push({ text: part.text, ...(item.type === "reasoning" ? { thought: true } : {}), ...signature(part.providerState) });
      }
    }
  }
  assert.ok(parts.length > 0);
  return parts;
}

const GOOGLE_RICH_MAX_OUTPUT_TOKENS = 4096;

type GoogleVisibleThoughtObservation =
  | { readonly kind: "observed"; readonly thought: string | undefined }
  | { readonly kind: "unobserved" };

/** Read a bounded clone so native thought absence is distinct from an unreadable response. */
async function observeGoogleVisibleThoughtText(response: Response, signal: AbortSignal): Promise<GoogleVisibleThoughtObservation> {
  if (signal.aborted || !response.ok) return { kind: "unobserved" };
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => { void reader?.cancel().catch(() => undefined); };
  try {
    reader = response.clone().body?.getReader();
    if (reader === undefined) return { kind: "unobserved" };
    signal.addEventListener("abort", abort, { once: true });
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("bounded Google thought observation deadline")), 60_000); });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (let reads = 0; ; reads += 1) {
      if (signal.aborted || reads >= 1024) return { kind: "unobserved" };
      const next = await Promise.race([reader.read(), deadline]);
      if (signal.aborted) return { kind: "unobserved" };
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 1_048_576) return { kind: "unobserved" };
      chunks.push(next.value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
    if (!record(raw) || !Array.isArray(raw.candidates) || raw.candidates.length !== 1 || !record(raw.candidates[0]) || !record(raw.candidates[0].content) || !Array.isArray(raw.candidates[0].content.parts) || !raw.candidates[0].content.parts.every(record)) return { kind: "unobserved" };
    let visibleThought: string | undefined;
    for (const part of raw.candidates[0].content.parts) {
      if (part.thought !== true || typeof part.text !== "string") continue;
      visibleThought = (visibleThought ?? "") + part.text;
    }
    return { kind: "observed", thought: visibleThought };
  } catch { return { kind: "unobserved" }; }
  finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    void reader?.cancel().catch(() => undefined);
  }
}

async function invokeGoogle(
  provider: ProviderClient,
  s: ConsumedSdkRichScenarioV2,
  model: string,
  call: number,
  signal: AbortSignal,
  state: ConsumedSdkRichStateV2,
  nativeVisibleReasoning: () => GoogleVisibleThoughtObservation,
): Promise<"continue" | "passed"> {
  const tools = isTool(s.kind);
  const request = {
    model,
    messages:
      call === 1 && s.kind === "history"
        ? [
            {
              role: "user" as const,
              content: "The agreed retrieval code is alpha.",
            },
            {
              role: "assistant" as const,
              content: "I will retain the agreed retrieval code.",
            },
            {
              role: "user" as const,
              content: "What retrieval code did we agree on? Reply only with it.",
            },
          ]
        : call === 1
          ? [{ role: "user" as const, content: "Weather in Paris?" }]
          : [
              { role: "user" as const, content: "Weather in Paris?" },
              capturedGoogleAssistant(state),
              ...(state.first?.toolCalls ?? []).map((item) => ({
                role: "tool" as const,
                toolCallId: item.id,
                content: '{"tempC":22}',
              })),
            ],
    ...(tools
      ? {
          tools: [weatherTool],
          toolChoice: call === 1 ? ("required" as const) : ("auto" as const),
        }
      : {}),
    ...(s.kind.includes("reasoning")
      ? { reasoning: { budgetTokens: 256, includeThoughts: true } }
      : {}),
    maxOutputTokens: GOOGLE_RICH_MAX_OUTPUT_TOKENS,
  };
  let result: ChatResponse;
  if (s.cellId === "google-generate-content-streamed") {
    assert.ok(provider.stream);
    const accumulator = newStreamAccumulator();
    for await (const delta of provider.stream(request, { signal }))
      accumulator.accumulate(delta);
    const snapshot = accumulator.snapshot();
    assert.equal(
      snapshot.finishReason,
      tools && call === 1 ? "tool_calls" : "stop",
    );
    const totalTokens = snapshot.usage?.totalTokens;
    assert.ok(typeof totalTokens === "number" && Number.isSafeInteger(totalTokens) && totalTokens > 0, "stream reports a positive total token count");
    result = snapshotToChatResponse(snapshot, {
      id: `google-${call}`,
      provider: provider.name,
      model,
    });
  } else result = await provider.chat(request, { signal });
  if (tools) assertPositiveUsage(result.usage, s.id);
  if (s.kind === "visible-reasoning-budget-256") {
    // Google may omit visible thought parts despite accepting the control. An
    // emitted part must survive the consumed-SDK decode byte-for-byte.
    assert.equal(result.finishReason, "stop", "visible reasoning must complete normally");
    assertPositiveUsage(result.usage, s.id);
    const observedThought = nativeVisibleReasoning();
    assert.equal(observedThought.kind, "observed", "Google visible thought response must be observed");
    if (observedThought.kind !== "observed") throw new Error("Google visible thought response was not observed");
    assert.equal(
      result.reasoning,
      observedThought.thought,
      "Google visible thought text must match the native response exactly",
    );
  }
  if (tools && call === 1) {
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0]?.name, "get_weather");
    assert.deepEqual(result.toolCalls[0]?.arguments, { city: "Paris" });
    assert.ok(
      result.toolCalls[0]?.signature &&
        result.toolCalls[0].signature.length > 0,
    );
    state.first = result;
    capturedGoogleAssistant(state);
    return "continue";
  }
  if (s.kind === "history")
    assert.equal(result.text.trim(), "alpha", `${s.id} retains prior context`);
  else assert.ok(result.text.length > 0);
  return "passed";
}

function compiledGroupEngine(
  compiled: CompiledProviderConfiguration,
  state: ConsumedSdkRichStateV2,
  credential: () => string,
  fetchImpl: typeof fetch,
  resolveSlot?: (reference: SlotReference) => string | undefined,
): CompiledGroupEngine {
  return new CompiledGroupEngine(compiled, {
    adapters: createTrustedDirectAdapterRegistry(ADAPTER_REGISTRY_SNAPSHOT),
    projections: createTrustedGatewayProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT),
    routingStrategies: createTrustedGatewayRoutingStrategyRegistry(ROUTING_STRATEGY_REGISTRY_SNAPSHOT),
    behaviors: createTrustedGatewayBehaviorRegistry(BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT),
    modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT),
    validator: { validate: (input: unknown) => admitCompiledAuthorityV2(input) },
  }, {
    authentication: { resolve: ({ tenantId, deployment }, operation) => createRequestAuthorizerRegistry({ kinds: ["static-header"] }).authorizer(resolveAuthProfile(operation), { tenantId, providerTenantId: deployment.providerTenantId, reference: deployment.credentialResolverRef.reference }, { candidateId: deployment.credentialResolverRef.reference, read: credential }), isReady: () => true },
    ...(resolveSlot === undefined ? {} : { slotResolver: { resolve: (_identity, ref) => resolveSlot(ref) } }),
    continuationStore: (state.adaptiveContinuations ??= createInMemoryContinuationLeaseStore()),
    fetchImpl,
  });
}

// A Chat client of a Group translated onto another dialect, served through the
// compiled Group as the SDK's Chat lane serves it.
function translatedChatClient(
  engine: CompiledGroupEngine,
  address: Parameters<CompiledGroupEngine["respond"]>[0],
): ProviderClient {
  const context = (signal: AbortSignal | undefined) => ({ ownerKey: "post-sdk-rich", signal: signal ?? new AbortController().signal });
  return {
    name: "post-sdk-translated-chat",
    capabilities: new Set(["streaming"] as const),
    chat: async (request, { signal }) =>
      encodeReplayableChatSdkResponse(await engine.respond(address, decodeChatSdkRequest(request), context(signal))),
    stream: (request, { signal }) =>
      encodeReplayableChatSdkStream(engine.stream(address, decodeChatSdkRequest({ ...request, stream: true }), context(signal))),
  };
}

async function invokeAdaptive(
  compiled: CompiledProviderConfiguration,
  s: ConsumedSdkRichScenarioV2,
  model: string,
  call: number,
  signal: AbortSignal,
  state: ConsumedSdkRichStateV2,
  fetchImpl: typeof fetch,
  credential: () => string,
  observeCoverage?: (observation: unknown) => void,
  resolveSlot?: (reference: SlotReference) => string | undefined,
): Promise<"continue" | "passed"> {
  let nativeReasoningPresent: boolean | "not-observed" = "not-observed";
  const engine = compiledGroupEngine(compiled, state, credential, async (request, init) => {
    const response = await fetchImpl(request, init);
    if (state.adaptiveOutput === undefined) nativeReasoningPresent = await observeAdaptiveNativeReasoningV2(response, signal);
    return response;
  }, resolveSlot);
  const address = {
    tenantId: "production",
    clientDialectId: "anthropic.messages",
    publicModelId: model,
  } as const;
  const reasoning = { mode: "adaptive" as const, effort: "high" as const };
  // Adaptive selection is deliberately unforced: a first eligible call may
  // return signed reasoning without a tool. One bounded second selection is
  // authorized; only a captured tool call permits the signed replay.
  if (state.adaptiveOutput === undefined && call <= 2) {
    const result = await engine.respond(
      address,
      { model, input: adaptiveToolPrompt, maxOutputTokens: 4096, reasoning, tools: [responseTool] },
      { ownerKey: "post-sdk-rich", signal },
    );
    const { out, toolCall, reasoningPresent, signedState } = assertAdaptiveInitialSelectionV2(result.responses[0], s.id, undefined, adaptiveStateKindsV2(compiled, model));
    assert.ok(nativeReasoningPresent === "not-observed" || nativeReasoningPresent === reasoningPresent, "adaptive native reasoning must survive decoding");
    observeCoverage?.({ phase: "selection", reasoningPresent, toolSelected: toolCall?.type === "function_call", signedState, signedReplay: "not-observed" });
    if (toolCall?.type !== "function_call") {
      // At most two unforced selections are authorized. A second completed
      // selection without a tool fails this rich contract after its settled
      // native request, so the runner never reserves a credential-only replay.
      if (call === 2)
        throw new Error("adaptive selection exhausted without a tool");
      return "continue";
    }
    state.adaptiveCoverage = { reasoningPresent, signedState };
    state.adaptiveOutput = out;
    state.adaptiveCallId = toolCall.callId;
    return "continue";
  }
  assert.ok(state.adaptiveOutput && state.adaptiveCallId);
  let text = false;
  let terminal = false;
  for await (const e of engine.stream(
    address,
    {
      model,
      input: [
        { type: "message", role: "user", content: adaptiveToolPrompt },
        ...state.adaptiveOutput,
        {
          type: "function_call_output",
          callId: state.adaptiveCallId,
          output: '{"tempC":22}',
        },
      ],
      reasoning,
      maxOutputTokens: 4096,
      tools: [responseTool],
      stream: true,
    },
    { ownerKey: "post-sdk-rich", signal },
  )) {
    if (e.event.type === "response.output_text.delta") text ||= (e.event.delta?.trim().length ?? 0) > 0;
    if (e.event.type === "response.completed") terminal = true;
    assert.equal(e.event.type === "error" || e.event.type === "response.failed" || e.event.type === "response.incomplete", false);
  }
  assert.ok(text && terminal, "adaptive replay must stream visible text before successful completion");
  assert.ok(state.adaptiveCoverage);
  observeCoverage?.({ phase: "replay", toolSelected: true, ...state.adaptiveCoverage, signedReplay: state.adaptiveCoverage.signedState });
  return "passed";
}

/** Exact original predicate: non-vacuity belongs to the associated item list, not each item content list. */
function reasoningPartsAreOriginalValid(items: readonly Extract<OutputItem, { type: "reasoning" }>[]): boolean {
  return items.every((item) => item.content.every((part) => part.type === "reasoning_text" && typeof part.text === "string"));
}

/** Shared initial-selection assertions; the diagnostic only adds closed observations. */
export function assertAdaptiveInitialSelectionV2(
  response: { readonly usage?: unknown; readonly output: readonly OutputItem[] } | undefined,
  scenarioId: string,
  observe?: (observation: unknown) => void,
  allowedStateKinds: readonly string[] = [],
) {
  try {
    assertPositiveUsage(response?.usage, scenarioId);
  } catch (error) {
    observe?.({ reachedStage: "usage", engineReturned: true, positiveUsage: false, reasoningPresent: "not-observed", toolPresent: "not-observed", associatedSignedReasoningPresent: "not-observed", reasoningPartsValid: "not-observed", visibleNoToolMessagePresent: "not-observed" });
    throw error;
  }
  const out = response?.output ?? [];
  const reasoning = out.filter((item): item is Extract<OutputItem, { type: "reasoning" }> => item.type === "reasoning");
  const reasoningPresent = reasoning.length > 0;
  const toolCall = out.find((item) => item.type === "function_call");
  const toolPresent = toolCall?.type === "function_call";
  let signedState: "observed" | "not-observed" = "not-observed";
  if (reasoningPresent) {
    const signed = reasoning.filter(item => item.providerState?.some(state => state.type === "anthropic.thinking" && typeof state.signature === "string" && state.signature.length > 0));
    const validState = reasoning.every(item => item.providerState !== undefined && item.providerState.length > 0 && item.providerState.every(state => allowedStateKinds.includes(state.type) && ((state.type === "anthropic.thinking" && typeof state.signature === "string" && state.signature.length > 0) || (state.type === "anthropic.redacted_thinking" && typeof state.data === "string" && state.data.length > 0)))) && (!toolPresent || (typeof toolCall.assistantMessageId === "string" && toolCall.assistantMessageId.length > 0 && reasoning.every(item => item.assistantMessageId === toolCall.assistantMessageId)));
    if (!validState) {
      observe?.({ reachedStage: toolPresent ? "signed-state" : "reasoning-state", engineReturned: true, positiveUsage: true, reasoningPresent: true, toolPresent, associatedSignedReasoningPresent: toolPresent ? false : "not-observed", reasoningPartsValid: "not-observed", visibleNoToolMessagePresent: "not-observed" });
      assert.ok(validState, "captured adaptive reasoning requires valid opaque state and tool-turn association");
    }
    const reasoningPartsValid = reasoningPartsAreOriginalValid(reasoning);
    if (!reasoningPartsValid) {
      observe?.({ reachedStage: "reasoning-state", engineReturned: true, positiveUsage: true, reasoningPresent: true, toolPresent, associatedSignedReasoningPresent: toolPresent ? signed.length > 0 : "not-observed", reasoningPartsValid: false, visibleNoToolMessagePresent: "not-observed" });
      assert.ok(reasoningPartsValid, "adaptive signed reasoning preserves each displayed or omitted thinking text part");
    }
    if (signed.length > 0) signedState = "observed";
  }
  if (toolPresent) {
    observe?.({ reachedStage: reasoningPresent ? "reasoning-content" : "tool-selection", engineReturned: true, positiveUsage: true, reasoningPresent, toolPresent: true, associatedSignedReasoningPresent: reasoningPresent ? signedState === "observed" : "not-observed", reasoningPartsValid: reasoningPresent ? true : "not-observed", visibleNoToolMessagePresent: "not-observed" });
  } else {
    const message = out.find((item) => item.type === "message");
    const visibleNoToolMessagePresent = message?.type === "message" && Array.isArray(message.content) && message.content.some((part) => part.type === "output_text" && part.text.trim().length > 0);
    observe?.({ reachedStage: "no-tool-visible", engineReturned: true, positiveUsage: true, reasoningPresent, toolPresent: false, associatedSignedReasoningPresent: "not-observed", reasoningPartsValid: "not-observed", visibleNoToolMessagePresent });
    assert.ok(visibleNoToolMessagePresent, "adaptive no-tool selection must be a completed visible response");
  }
  return { out, toolCall, reasoningPresent, signedState };
}

/**
 * One initial, unforced adaptive selection.  It deliberately records only the
 * original assertion boundaries and then preserves their normal stop-first
 * behavior; it never starts a continuation.
 */
async function invokeAdaptiveDiagnostic(
  compiled: CompiledProviderConfiguration,
  model: string,
  signal: AbortSignal,
  state: ConsumedSdkRichStateV2,
  fetchImpl: typeof fetch,
  credential: () => string,
  observe: (observation: unknown) => void,
  resolveSlot?: (reference: SlotReference) => string | undefined,
): Promise<"passed"> {
  let nativeReasoningPresent: boolean | "not-observed" = "not-observed";
  const observeWithNative = (observation: unknown) => observe({ ...(observation as Record<string, unknown>), nativeReasoningPresent });
  const engine = compiledGroupEngine(compiled, state, credential, async (request, init) => {
    const response = await fetchImpl(request, init);
    nativeReasoningPresent = await observeAdaptiveNativeReasoningV2(response, signal);
    return response;
  }, resolveSlot);
  const address = { tenantId: "production", clientDialectId: "anthropic.messages", publicModelId: model } as const;
  const reasoning = { mode: "adaptive" as const, effort: "high" as const };
  let result: Awaited<ReturnType<typeof engine.respond>>;
  try {
    result = await engine.respond(address, { model, input: adaptiveToolPrompt, maxOutputTokens: 4096, reasoning, tools: [responseTool] }, { ownerKey: "post-sdk-rich", signal });
  } catch (error) {
    observeWithNative({ reachedStage: "engine-return", engineReturned: false, positiveUsage: "not-observed", reasoningPresent: "not-observed", toolPresent: "not-observed", associatedSignedReasoningPresent: "not-observed", reasoningPartsValid: "not-observed", visibleNoToolMessagePresent: "not-observed" });
    throw error;
  }
  assertAdaptiveInitialSelectionV2(result.responses[0], "anthropic-adaptive-reasoning-signed-tool-continuation", observeWithNative, adaptiveStateKindsV2(compiled, model));
  return "passed";
}

// A run builds an execution for each case over the one authority it admitted,
// which is deep-frozen, so its bindings are approved once per authority rather
// than once per case.
const bindingsByAuthority = new WeakMap<CompiledProviderConfiguration, readonly CompiledAdapterBinding[]>();

function approvedBindings(input: CompiledProviderConfiguration): readonly CompiledAdapterBinding[] {
  const compiled = admitCompiledAuthorityV2(input);
  let bindings = bindingsByAuthority.get(compiled);
  if (bindings === undefined) {
    bindings = compileCatalogueAdapterBindings(
      compiled,
      createTrustedDirectAdapterRegistry(ADAPTER_REGISTRY_SNAPSHOT),
      { validate: (authority: unknown) => admitCompiledAuthorityV2(authority) },
      createTrustedGatewayBehaviorRegistry(BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT),
    );
    bindingsByAuthority.set(compiled, bindings);
  }
  return bindings;
}

export function createConsumedSdkRichExecutionV2(input: {
  readonly compiled: CompiledProviderConfiguration;
  readonly resolveSlot?: (reference: SlotReference) => string | undefined;
  readonly deployment: CompiledDeployment;
  readonly operationId: string;
  readonly scenario: ConsumedSdkRichScenarioV2;
  readonly state: ConsumedSdkRichStateV2;
  /** Invoked by the prepared executor after its controller reservation. */
  readonly resolveCredential?: (
    deployment: CompiledDeployment,
    reservation: CallReservation,
  ) => string;
  readonly releaseCredential?: (
    reservation: CallReservation,
  ) => void;
  /** Controller-only sealed branch for the distinct one-call diagnostic. */
  readonly adaptiveDiagnostic?: boolean;
  /** Closed failure labels for the sealed Anthropic history diagnostic or combined case. */
  readonly historyDiagnostic?: boolean;
}): ProviderExecutionV2 {
  const { compiled, deployment, scenario: s, state } = input;
  if (input.historyDiagnostic && (s.id !== "anthropic-buffered-history" || s.kind !== "history")) throw new Error("history diagnostic requires the exact Anthropic history scenario");
  const publicAnthropicModelId = () => {
    const group = compiled.deploymentGroups.find((candidate) => candidate.clientDialectId === "anthropic.messages" && candidate.deploymentIds.includes(deployment.deploymentId));
    assert.ok(group, "compiled Anthropic execution requires a public Group");
    return group.publicModelId;
  };
  const credential =
    (reservation: CallReservation) =>
    () =>
      input.resolveCredential?.(deployment, reservation) ??
      "post-sdk-synthetic-key";
  const release = (
    reservation: CallReservation,
  ) => input.releaseCredential?.(reservation);
  if (s.kind === "adaptive-signed-tool-continuation")
    return Object.freeze({
      mode: "compiled-engine",
      executeCompiled: async ({ fetchImpl, signal, reservation, observeDiagnostic, observeAdaptiveCoverage }) => {
        try {
          if (input.adaptiveDiagnostic) {
            if (observeDiagnostic === undefined) throw new Error("adaptive diagnostic observer is controller-issued only");
            return await invokeAdaptiveDiagnostic(compiled, publicAnthropicModelId(), signal, state, fetchImpl, credential(reservation), observeDiagnostic, input.resolveSlot);
          }
          return await invokeAdaptive(
            compiled,
            s,
            publicAnthropicModelId(),
            reservation.callNumber,
            signal,
            state,
            fetchImpl,
            credential(reservation),
            observeAdaptiveCoverage,
            input.resolveSlot,
          );
        } finally {
          release(reservation);
        }
      },
    });
  let nativeReasoningPresent: boolean | "not-observed" = "not-observed";
  let nativeVisibleReasoning: GoogleVisibleThoughtObservation = { kind: "unobserved" };
  const execute = async ({ provider, signal, reservation, observeAdaptiveCoverage }: {
    readonly provider: ProviderClient;
    readonly signal: AbortSignal;
    readonly reservation: CallReservation;
    readonly observeAdaptiveCoverage?: (observation: unknown) => void;
  }): Promise<"continue" | "passed"> => {
    try {
      const call = reservation.callNumber;
      if (isResponses(s))
        return invokeResponses(
          provider,
          s,
          deployment.upstreamModelId,
          call,
          signal,
          state,
        );
      if (s.cellId.startsWith("google-"))
        return invokeGoogle(
          provider,
          s,
          deployment.upstreamModelId,
          call,
          signal,
          state,
          () => nativeVisibleReasoning,
        );
      const messages =
        s.kind === "history"
          ? [
              {
                role: "user" as const,
                content: "The agreed retrieval code is alpha.",
              },
              {
                role: "assistant" as const,
                content: "I will retain the agreed retrieval code.",
              },
              {
                role: "user" as const,
                content:
                  "What retrieval code did we agree on? Reply only with it.",
              },
            ]
          : call === 1
            ? [
                {
                  role: "user" as const,
                  content: isTool(s.kind)
                    ? "Weather in Paris?"
                    : "Reply with alpha.",
                },
              ]
            : [
                { role: "user" as const, content: "Weather in Paris?" },
                {
                  role: "assistant" as const,
                  content: state.first?.text ?? "",
                  ...(state.first?.toolCalls.length
                    ? { toolCalls: state.first.toolCalls }
                    : {}),
                },
                ...(state.first?.toolCalls ?? []).map((item) => ({
                  role: "tool" as const,
                  toolCallId: item.id,
                  content: '{"tempC":22}',
                })),
              ];
      if (s.kind === "stream-text-terminal") {
        assert.ok(provider.stream);
        const accumulator = newStreamAccumulator();
        for await (const d of provider.stream(
          {
            model: deployment.upstreamModelId,
            messages,
            maxOutputTokens: chatOrMessagesOutputCap(s),
            streamOptions: { includeUsage: true },
          },
          { signal },
        ))
          accumulator.accumulate(d);
        const snapshot = accumulator.snapshot();
        assert.ok(snapshot.text.trim().length > 0);
        assert.equal(snapshot.finishReason, "stop");
        const totalTokens = snapshot.usage?.totalTokens;
        assert.ok(typeof totalTokens === "number" && Number.isSafeInteger(totalTokens) && totalTokens > 0, "stream reports a positive total token count");
        return "passed";
      }
      const adaptiveStateWitness = s.id === "anthropic-buffered-adaptive-signed-state-xhigh-math";
      let response: ChatResponse;
      try { response = await provider.chat(
        {
          model: deployment.upstreamModelId,
          messages: adaptiveStateWitness
            ? [{ role: "user" as const, content: adaptiveMathPrompt }]
            : messages,
          ...(isTool(s.kind)
            ? {
                tools: [weatherTool],
                toolChoice:
                  call === 1 ? ("required" as const) : ("auto" as const),
              }
            : {}),
          ...(adaptiveStateWitness
            ? { reasoning: { mode: "adaptive" as const, effort: "xhigh" as const } }
            : s.kind.includes("adaptive")
            ? {
                reasoning: {
                  mode: "adaptive" as const,
                  effort: "high" as const,
                },
              }
            : s.kind === "function-continuation"
              ? { reasoning: { effort: "none" as const } }
            : {}),
          maxOutputTokens: adaptiveStateWitness
            ? RICH_ADAPTIVE_MAX_OUTPUT_TOKENS
            : chatOrMessagesOutputCap(s),
        },
        { signal },
      ); } catch (error) {
        if (input.historyDiagnostic) throw new HistoryDiagnosticErrorV2("provider-return-failed");
        throw error;
      }
      if (isTool(s.kind)) assertPositiveUsage(response.usage, s.id);
      if (s.kind === "adaptive-reasoning-state") {
        // Sonnet 5 may omit thinking display while retaining its signed
        // provider state: https://platform.claude.com/docs/en/build-with-claude/thinking#controlling-thinking-display
        const reasoningPresent = response.reasoning !== undefined || response.reasoningSignature !== undefined;
        assert.ok(nativeReasoningPresent === "not-observed" || nativeReasoningPresent === reasoningPresent, "adaptive native reasoning must survive decoding");
        if (reasoningPresent) {
          assert.ok(adaptiveStateKindsV2(compiled, publicAnthropicModelId()).includes("anthropic.thinking"), "captured state must be declared by compiled Group");
          assert.equal(typeof response.reasoning, "string", `${s.id} preserves captured reasoning, including omitted display`);
          assert.ok(response.reasoningSignature && response.reasoningSignature.length > 0, `${s.id} preserves captured signed state`);
        }
        assert.equal(response.text, "1199, no", `${s.id} returns the deterministic final answer`);
        assert.equal(response.finishReason, "stop", `${s.id} stops normally`);
        assert.ok(
          Number.isSafeInteger(response.usage.inputTokens) && response.usage.inputTokens >= 0 &&
            Number.isSafeInteger(response.usage.outputTokens) && response.usage.outputTokens >= 0 &&
            Number.isSafeInteger(response.usage.totalTokens) && response.usage.totalTokens > 0,
          `${s.id} reports safe nonnegative usage with a positive total`,
        );
        observeAdaptiveCoverage?.({ phase: "buffered", toolSelected: false, reasoningPresent, signedState: reasoningPresent ? "observed" : "not-observed", signedReplay: "not-observed" });
      }
      if (isTool(s.kind) && call === 1) {
        assert.equal(response.toolCalls[0]?.name, "get_weather");
        state.first = response;
        return "continue";
      }
      if (s.kind === "history") {
        if (input.historyDiagnostic) {
          const mismatch = historyTextMismatchKindV2(response.text, response.finishReason);
          if (mismatch !== undefined) throw new HistoryDiagnosticErrorV2(mismatch);
        }
        assert.equal(
          response.text.trim(),
          "alpha",
          `${s.id} retains prior context`,
        );
      }
      else
        assert.ok(
          response.text.length > 0,
          `${s.id} final response carries text`,
        );
      return "passed";
    } finally {
      release(reservation);
    }
  };
  const cell = POST_SDK_GATEWAY_CELLS_V2.find((candidate) => candidate.id === s.cellId);
  if (cell !== undefined && "clientDialectId" in cell) {
    const group = compiled.deploymentGroups.find((candidate) => candidate.groupId === cell.groupId);
    assert.ok(group?.clientDialectId === cell.clientDialectId && group.deploymentIds.includes(deployment.deploymentId), "translated Chat execution requires its compiled Group");
    const address = { tenantId: "production", clientDialectId: group.clientDialectId, publicModelId: group.publicModelId } as const;
    return Object.freeze({
      mode: "compiled-engine",
      executeCompiled: ({ fetchImpl, signal, reservation, observeAdaptiveCoverage }) =>
        execute({
          provider: translatedChatClient(compiledGroupEngine(compiled, state, credential(reservation), fetchImpl, input.resolveSlot), address),
          signal,
          reservation,
          ...(observeAdaptiveCoverage === undefined ? {} : { observeAdaptiveCoverage }),
        }),
    });
  }
  const binding = approvedBindings(compiled).find((candidate) => candidate.deployment.deploymentId === deployment.deploymentId);
  assert.ok(binding, "consumed SDK deployment requires an approved binding");
  assert.deepEqual(binding.deployment, deployment);
  return Object.freeze({
    mode: "consumed-sdk",
    createProvider: ({ fetchImpl, reservation, signal }) =>
      createCompiledRoute(binding, {
        operationId: input.operationId,
        authentication: { resolve: ({ tenantId, deployment }, operation) => createRequestAuthorizerRegistry({ kinds: ["static-header"] }).authorizer(resolveAuthProfile(operation), { tenantId, providerTenantId: deployment.providerTenantId, reference: deployment.credentialResolverRef.reference }, { candidateId: deployment.credentialResolverRef.reference, read: credential(reservation) }), isReady: () => true },
        ...(input.resolveSlot === undefined ? {} : { slotResolver: { resolve: (_identity, ref) => input.resolveSlot!(ref) } }),
        fetchImpl: s.kind === "adaptive-reasoning-state" ? async (request, init) => {
          const response = await fetchImpl(request, init);
          nativeReasoningPresent = await observeAdaptiveNativeReasoningV2(response, signal);
          return response;
        } : s.kind === "visible-reasoning-budget-256" ? async (request, init) => {
          const response = await fetchImpl(request, init);
          nativeVisibleReasoning = await observeGoogleVisibleThoughtText(response, signal);
          return response;
        } : fetchImpl,
      }).provider,
    execute,
  });
}

export async function assertConsumedSdkRichNativeRequestV2(input: {
  readonly scenario: ConsumedSdkRichScenarioV2;
  readonly resolveSlot?: (reference: SlotReference) => string | undefined;
  readonly deployment: CompiledDeployment;
  readonly state: ConsumedSdkRichStateV2;
  readonly request: Request;
}): Promise<void> {
  const { scenario: s, deployment, state, request } = input;
  assert.equal(request.method, "POST");
  assert.equal(
    new URL(request.url).origin,
    new URL(resolveTenantEndpoint(deployment.providerApiOrigin, deployment.slots, deployment.slotResolverRefs, input.resolveSlot).origin).origin,
  );
  const body = await request.clone().text();
  const native = JSON.parse(body) as Record<string, unknown>;
  if (s.cellId.startsWith("google-")) {
    const url = new URL(request.url);
    const stream = s.cellId === "google-generate-content-streamed";
    assert.equal(
      url.pathname,
      `/v1beta/models/${encodeURIComponent(deployment.upstreamModelId)}:${stream ? "streamGenerateContent" : "generateContent"}`,
    );
    assert.equal(url.searchParams.get("alt"), stream ? "sse" : null);
    const contents = native.contents;
    assert.ok(Array.isArray(contents) && contents.length);
    if (s.kind === "history")
      assert.match(JSON.stringify(contents), /agreed retrieval code/u);
    assert.deepEqual(native.generationConfig, {
      maxOutputTokens: GOOGLE_RICH_MAX_OUTPUT_TOKENS,
      ...(s.kind.includes("reasoning") ? { thinkingConfig: { thinkingBudget: 256, includeThoughts: true } } : {}),
    });
    if (isTool(s.kind)) {
      assert.deepEqual(native.toolConfig, {
        functionCallingConfig: {
          mode: state.first === undefined ? "ANY" : "AUTO",
        },
      });
      if (state.first) {
        const item = state.first.toolCalls[0]!;
        const capturedCalls = capturedGoogleAssistant(state).replay!.items.filter((entry): entry is Extract<OutputItem, { type: "function_call" }> => entry.type === "function_call" && entry.callId === item.id);
        assert.equal(capturedCalls.length, 1, "Google function response requires one captured call identity");
        assert.equal(capturedCalls[0]!.name, item.name);
        const items = contents as readonly Record<string, unknown>[];
        const assistants = items.filter((x) => x.role === "model");
        assert.equal(assistants.length, 1);
        assert.deepEqual(assistants[0]?.parts, googleReplayParts(state));
        assert.deepEqual(
          items.find(
            (x) =>
              x.role === "user" &&
              JSON.stringify(x).includes("functionResponse"),
          )?.parts,
          [
            {
              functionResponse: {
                name: item.name,
                ...googleProviderCallId(capturedCalls[0]!),
                response: { result: '{"tempC":22}' },
              },
            },
          ],
        );
      }
    }
    return;
  }
  assert.ok(
    body.includes(deployment.upstreamModelId),
    `native request body must name ${deployment.upstreamModelId}`,
  );
  if (isResponses(s)) {
    assert.equal(new URL(request.url).pathname, "/v1/responses");
    assert.equal(native.max_output_tokens, 4096, "Responses requests retain the explicit total output cap");
    assert.deepEqual(native.reasoning, { effort: "low" });
    assert.deepEqual(native.include, ["reasoning.encrypted_content"]);
    if (s.kind === "function-encrypted-state-three-turn-tool-roundtrip-low")
      assert.equal(native.store, false);
    assert.equal(native.previous_response_id, undefined);
    const streaming =
      s.kind.includes("stream") || s.kind.includes("function-encrypted-state");
    assert.equal(native.stream, streaming);
    if (s.id === "openai-responses-buffered-reasoning-low") {
      const history = JSON.stringify(native.input);
      assert.match(history, /The agreed retrieval code is alpha\./u);
      assert.match(history, /I will retain the agreed retrieval code\./u);
      assert.match(
        history,
        /What retrieval code did we agree on\? Reply only with it\./u,
      );
    }
    if (s.kind.includes("function-encrypted-state")) {
      if (s.kind === "function-encrypted-state-three-turn-tool-roundtrip-low" && state.firstResponsesOutput === undefined) {
        assert.equal(native.tools, undefined);
        assert.equal(native.tool_choice, undefined);
        assert.equal(native.parallel_tool_calls, undefined);
        return;
      }
      assert.deepEqual(native.tools, [responseTool]);
      assert.deepEqual(
        native.tool_choice,
        (s.kind === "function-encrypted-state-three-turn-tool-roundtrip-low"
          ? state.secondResponsesOutput === undefined
          : state.firstResponsesOutput === undefined)
          ? { type: "function", name: "get_weather" }
          : "auto",
      );
      assert.equal(native.parallel_tool_calls, false);
      if (state.firstResponsesOutput && state.firstResponsesCallId && s.kind !== "function-encrypted-state-three-turn-tool-roundtrip-low") {
        const rows = native.input as readonly Record<string, unknown>[];
        assert.deepEqual(
          rows.map((row) => row.type),
          ["message", ...state.firstResponsesOutput.map((item) => item.type), "function_call_output"],
          "Responses replay preserves every captured output item in terminal order",
        );
        const capturedReasoning = state.firstResponsesOutput.find(
          (item) => item.type === "reasoning",
        );
        assert.equal(capturedReasoning?.type, "reasoning");
        assert.equal(
          rows.find((x) => x.type === "reasoning")?.encrypted_content,
          capturedReasoning?.encryptedContent,
        );
        assert.equal(
          rows.find((x) => x.type === "function_call")?.call_id,
          state.firstResponsesCallId,
        );
        assert.equal(
          rows.find((x) => x.type === "function_call_output")?.call_id,
          state.firstResponsesCallId,
        );
      }
    }
    if (s.kind === "function-encrypted-state-three-turn-tool-roundtrip-low") {
      const rows = native.input as readonly Record<string, unknown>[];
      if (state.secondResponsesOutput === undefined) {
        assert.deepEqual(rows, [
          { type: "message", role: "user", content: "Weather in Paris?" },
          ...state.firstResponsesOutput!.map(expectedNativeResponsesReplayItem),
          { type: "message", role: "user", content: "Use get_weather to check the weather in Paris now." },
        ]);
      } else {
        assert.deepEqual(rows, [
          { type: "message", role: "user", content: "Weather in Paris?" },
          ...state.firstResponsesOutput!.map(expectedNativeResponsesReplayItem),
          { type: "message", role: "user", content: "Use get_weather to check the weather in Paris now." },
          ...state.secondResponsesOutput.map(expectedNativeResponsesReplayItem),
          { type: "function_call_output", call_id: state.secondResponsesCallId, output: '{"tempC":22}' },
        ]);
      }
    }
    return;
  }
  if (s.cellId.startsWith("openai-chat")) {
    // The Chat Group is translated onto its Responses deployment.
    assert.equal(new URL(request.url).pathname, "/v1/responses");
    assert.equal(native.max_output_tokens, chatOrMessagesOutputCap(s), "translated Chat requests retain the scenario-appropriate total output cap");
    assert.equal(native.store, false, "a translated Chat request stores nothing upstream");
    assert.equal(native.previous_response_id, undefined);
    assert.equal(native.stream, s.cellId === "openai-chat-streamed");
    if (s.kind === "history")
      assert.match(
        JSON.stringify(native.input),
        /agreed retrieval code/u,
      );
    if (s.kind === "function-continuation") {
      assert.equal((native.reasoning as Record<string, unknown> | undefined)?.effort, "none");
      assert.equal(Array.isArray(native.tools), true);
    }
    if (s.kind === "function-continuation" && state.first) {
      const rows = native.input as readonly Record<string, unknown>[];
      const callId = state.first.toolCalls[0]?.id;
      assert.ok(callId !== undefined, "translated Chat continuation replays the captured call");
      assert.equal(rows.find((row) => row.type === "function_call")?.call_id, callId);
      assert.equal(rows.find((row) => row.type === "function_call_output")?.call_id, callId);
    }
    return;
  }
  assert.equal(new URL(request.url).pathname, "/v1/messages");
  assert.equal(native.max_tokens, chatOrMessagesOutputCap(s), "Messages requests retain the scenario-appropriate total output cap");
  assert.equal(
    native.stream,
    s.kind === "stream-text-terminal" ||
      (s.kind === "adaptive-signed-tool-continuation" &&
        state.adaptiveOutput !== undefined),
  );
  if (s.kind === "history")
    assert.match(
      JSON.stringify(native.messages),
      /agreed retrieval code/u,
    );
  if (s.id === "anthropic-buffered-adaptive-signed-state-xhigh-math") {
    assert.equal(new URL(request.url).origin, new URL(resolveTenantEndpoint(deployment.providerApiOrigin, deployment.slots, deployment.slotResolverRefs, input.resolveSlot).origin).origin);
    assert.equal(new URL(request.url).search, "");
    assert.deepEqual(native, {
      model: deployment.upstreamModelId,
      messages: [{ role: "user", content: adaptiveMathPrompt }],
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
      max_tokens: 4096,
      stream: false,
    });
    return;
  }
  if (s.kind.includes("adaptive")) {
    assert.deepEqual(native.thinking, { type: "adaptive" });
    assert.deepEqual(native.output_config, { effort: "high" });
  }
  if (s.kind === "adaptive-signed-tool-continuation") {
    assert.ok(Array.isArray(native.messages));
    assert.equal(native.messages.length, state.adaptiveOutput === undefined ? 1 : 3);
    assert.deepEqual(native.messages[0], {
      role: "user",
      content: [{ type: "text", text: "Weather in Paris?" }],
    }, "adaptive selection and replay retain the exact reasoning stimulus");
    assert.equal(native.tool_choice, undefined, "adaptive selection remains unforced");
  }
  if (s.kind === "adaptive-signed-tool-continuation" && state.adaptiveOutput) {
    const toolCall = state.adaptiveOutput.find(
      (item) => item.type === "function_call",
    );
    assert.equal(toolCall?.type, "function_call");
    const expectedAssistantContent: Record<string, unknown>[] = state.adaptiveOutput
      .filter(
        (item) =>
          "assistantMessageId" in item &&
          item.assistantMessageId === toolCall.assistantMessageId,
      )
      .flatMap((item): Record<string, unknown>[] => {
        if (item.type === "reasoning")
          return (item.providerState ?? []).map((state) => {
            if (state.type === "anthropic.redacted_thinking")
              return { type: "redacted_thinking", data: state.data };
            if (state.type !== "anthropic.thinking")
              throw new Error("adaptive continuation cannot replay unsupported reasoning state");
            return {
                type: "thinking",
                thinking: item.content.map((part) => part.text).join(""),
                signature: state.signature,
              };
          });
        if (item.type === "function_call")
          return [{
            type: "tool_use",
            id: item.callId,
            name: item.name,
            input: JSON.parse(item.arguments),
          }];
        if (item.type === "message" && Array.isArray(item.content))
          return item.content.map((part) => {
            if (part.type !== "output_text")
              throw new Error("adaptive continuation cannot replay unsupported assistant message content");
            return { type: "text", text: part.text };
          });
        throw new Error("adaptive continuation cannot replay unsupported assistant output item");
      });
    if (state.adaptiveOutput.some(item => item.type === "reasoning" && item.providerState?.some(part => part.type === "anthropic.thinking"))) {
      assert.ok(expectedAssistantContent.some(block => block.type === "thinking"), "adaptive continuation preserves captured opaque thinking state");
    }
    const assistant = (native.messages as readonly Record<string, unknown>[]).find(
      (message) => message.role === "assistant",
    );
    assert.ok(assistant && Array.isArray(assistant.content), "adaptive continuation replays an assistant turn");
    assert.deepEqual(
      assistant.content,
      expectedAssistantContent,
      "adaptive continuation preserves captured assistant thinking, tool association, and order",
    );
    const toolResult = (native.messages as readonly Record<string, unknown>[]).find(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        (message.content as readonly Record<string, unknown>[]).some(
          (block) => block.type === "tool_result",
        ),
    );
    assert.deepEqual(toolResult?.content, [
      { type: "tool_result", tool_use_id: toolCall.callId, content: '{"tempC":22}' },
    ]);
  }
}

export function createConsumedSdkRichCasePortsV2(input: {
  readonly compiled: CompiledProviderConfiguration;
  readonly resolveSlot?: (reference: SlotReference) => string | undefined;
  readonly caseBinding: PostSdkCaseBindingV2;
  readonly binding: PortBindingV2;
  readonly execution: ProviderExecutionV2;
  readonly rawFetch: typeof fetch;
  readonly assertNativeRequest: (request: Request) => void | Promise<void>;
}): ControlledProviderExecutionPortsV2 {
  const controlled: ControlledProviderExecutionV2 = Object.freeze(input);
  return createControlledProviderExecutionPortsV2(controlled);
}

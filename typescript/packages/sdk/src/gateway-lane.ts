import {
  OPENAI_CHAT_PROFILE, analyzeOpenAiChatRequest, createOpenAiChatStreamDecoder, createReplayableChatSdkStreamProjector,
  decodeChatSdkRequest, decodeOpenAiChatResponse, encodeOpenAiChatRequest, encodeReplayableChatSdkResponse, singleCoordinate,
} from '@tokedex/codecs/openai-chat';
import { OPENAI_RESPONSES_PROFILE, createResponsesStreamDecoder, decodeResponsesResponse, gatewayResponsesRequestCodec } from '@tokedex/codecs/responses';
import { ANTHROPIC_MESSAGES_PROFILE, analyzeAnthropicRequest, createAnthropicStreamDecoder, decodeAnthropicResponse, encodeAnthropicRequest } from '@tokedex/codecs/anthropic';
import { GEMINI_PROFILE, analyzeGeminiRequest, createGeminiStreamDecoder, decodeGeminiResponse, encodeGeminiRequest } from '@tokedex/codecs/google';
import { ConfigurationError, type ChatCallOptions, type ChatLane, type ChatRequest } from '@tokedex/core';
import { fidelityDecision, fidelityDecisionSchema, providerEgressContext, type CanonicalResponse, type FidelityDecision, type ModelStreamEvent, type ProviderIngressContext } from '@tokedex/core/ir';
import { anthropicMessagesDialectBinding, assertSingleCandidateRequest, FIDELITY_REPORT_HEADER, googleGenerateContentDialectBinding, openAiChatDialectBinding, openAiResponsesDialectBinding } from '@tokedex/engine';
import { gatewayFailure, toolReport } from './schema-failure.js';
import { keptCallDeadline } from './call-deadline.js';
import { nativePath, type NativeOperation } from './native.js';
import type { GatewayHost } from './gateway.js';
import type { RouterNativeCallOptions } from './router.js';

// Workflows need canonical responses and deltas. Only this client-side lane
// translates them; all native resources send the caller's wire body directly.
const DIALECTS = [
  { binding: openAiChatDialectBinding(), profile: OPENAI_CHAT_PROFILE, analyze: analyzeOpenAiChatRequest, encode: encodeOpenAiChatRequest, decode: decodeOpenAiChatResponse, stream: createOpenAiChatStreamDecoder },
  { binding: openAiResponsesDialectBinding(), profile: OPENAI_RESPONSES_PROFILE, ...gatewayResponsesRequestCodec, decode: decodeResponsesResponse, stream: createResponsesStreamDecoder },
  { binding: anthropicMessagesDialectBinding(), profile: ANTHROPIC_MESSAGES_PROFILE, analyze: analyzeAnthropicRequest, encode: encodeAnthropicRequest, decode: decodeAnthropicResponse,
    stream(context: ProviderIngressContext) {
      const decoder = createAnthropicStreamDecoder(context);
      return { decode: (value: unknown, event?: string) => decoder.decode(event, value), finish: () => decoder.finish() };
    } },
  { binding: googleGenerateContentDialectBinding(), profile: GEMINI_PROFILE, analyze: analyzeGeminiRequest, encode: encodeGeminiRequest, decode: decodeGeminiResponse, stream: createGeminiStreamDecoder },
] as const;

export function gatewayLane(host: GatewayHost, model: string, url: (path: string) => string, clientDialectId?: string, routing: Pick<RouterNativeCallOptions, 'providers' | 'providerOrder' | 'onServed'> = {}): ChatLane {
  let selected = DIALECTS.find((entry) => entry.binding.clientDialectId === clientDialectId);
  async function prepare(request: ChatRequest, streaming: boolean, options?: ChatCallOptions) {
    if (options?.admitFidelity) throw new TypeError('Pre-dispatch fidelity admission requires an embedded Router');
    const canonical = decodeChatSdkRequest({ ...request, model, stream: streaming });
    assertSingleCandidateRequest(canonical);
    if (!selected) {
      // Under the call's deadline: a call that has run out sends the gateway nothing, not even this list.
      const { data: models } = await host.discover(options?.signal, keptCallDeadline(options));
      const dialects = models.filter((row) => row.id === model).map((row) => row.client_dialect_id);
      // An unlisted but addressable Chat endpoint can still serve a named call.
      selected = DIALECTS.find((entry) => dialects.includes(entry.binding.clientDialectId)) ?? DIALECTS[0];
    }
    const { binding, profile, analyze, encode } = selected;
    const op: NativeOperation = { binding, body: {}, ...(binding.authentication === 'x-goog-api-key' ? { model } : {}) };
    const decision = fidelityDecision(profile, analyze(canonical, profile, options?.fidelity));
    const egress = providerEgressContext(profile, url(nativePath(op, streaming)), undefined, decision);
    const body = encode(canonical, egress);
    // Responses sends its ID on lifecycle events and omits it from item deltas.
    let responseId = 'resp_' + crypto.randomUUID();
    const context: ProviderIngressContext = {
      profile, requestModel: model,
      publicResponseIdFor(_, wireId) {
        responseId = wireId ?? responseId;
        return responseId;
      },
    };
    return { op: { ...op, body: streaming && selected === DIALECTS[0] ? { ...body, stream_options: { include_usage: true } } : body }, context, selected };
  }
  return {
    provider: 'tokedex', model,
    async chat(request, options) {
      const { op, context, selected } = await prepare(request, false, options);
      const body = await host.respond(op, { ...options, ...routing });
      const result = selected.decode(body, context);
      const report = body !== null && typeof body === 'object' && FIDELITY_REPORT_HEADER in body
        ? fidelityDecisionSchema.parse(body[FIDELITY_REPORT_HEADER]) : gatewayFailure(body, options?.fidelity) ?? result.fidelity;
      const fidelity = toolReport(result.responses[0]!, report, false, options?.fidelity);
      return encodeReplayableChatSdkResponse({ ...result, ...(fidelity && { fidelity }) });
    },
    async *stream(request, options) {
      const { op, context, selected } = await prepare(request, true, options);
      const decoder = selected.stream(context);
      const projector = createReplayableChatSdkStreamProjector();
      let terminal: CanonicalResponse | undefined;
      let fidelity: FidelityDecision | undefined;
      let sawCall = false;
      function* publish(events: readonly ModelStreamEvent[]) {
        for (const event of events) {
          sawCall ||= event.event.type === 'response.output_item.added' && (event.event.item.type === 'function_call' || event.event.item.type === 'custom_tool_call');
          if (event.event.type === 'response.completed' || event.event.type === 'response.incomplete') terminal = event.event.response;
          yield* projector.project(fidelity ? { ...event, fidelity } : event);
        }
      }
      for await (const frame of host.streamFrames(op, { ...options, ...routing, signal: options?.signal ?? new AbortController().signal })) {
        if (FIDELITY_REPORT_HEADER in frame.data) {
          fidelity = fidelityDecisionSchema.parse(frame.data[FIDELITY_REPORT_HEADER]);
        }
        fidelity ??= gatewayFailure(frame.data, options?.fidelity);
        yield* publish(decoder.decode(frame.data, frame.event));
      }
      yield* publish(decoder.finish());
      if (!terminal) throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Run stream ended without a terminal response' });
      fidelity = toolReport(terminal, fidelity, sawCall, options?.fidelity);
      return encodeReplayableChatSdkResponse({ responses: [terminal], coordinates: singleCoordinate(), ...(fidelity && { fidelity }) });
    },
  };
}

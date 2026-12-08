import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { openAiCompatibleHost } from '../../../providers/openai-compatible/src/hosts.js';
import { selectPostSdkGroupDeploymentV2 } from './binding-v2.js';
import { nativeRequestPredicateFromCompiledV2, type ExternalGatewayNativeRequestPredicateV2 } from './external-gateway-contract-v2.js';
import type {
  PostSdkOfflinePublicTextStreamCellV2,
  PostSdkReviewedClientDialectV2,
  PostSdkSupportedProviderDialectV2,
} from './offline-public-text-stream-inventory-v2.js';

/** Minimal facts shared by synthetic native replies and public request fixtures. */
export interface GatewayCellFixtureV2 {
  readonly model: string;
  readonly publicModelId?: string;
  readonly providerId?: string;
  readonly providerDialectId: PostSdkSupportedProviderDialectV2;
  readonly clientDialectId?: PostSdkReviewedClientDialectV2;
  readonly stream: boolean;
}

/** Obvious placeholders for every provider credential the compiled authority names. */
export const POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2 = Object.freeze({
  AGNES_API_KEY: 'post-sdk-synthetic-agnes-key',
  ANTHROPIC_API_KEY: 'post-sdk-synthetic-anthropic-key',
  ARCEE_API_KEY: 'post-sdk-synthetic-arcee-key',
  AZURE_API_KEY: 'post-sdk-synthetic-azure-key',
  BASETEN_API_KEY: 'post-sdk-synthetic-baseten-key',
  BITDEER_API_KEY: 'post-sdk-synthetic-bitdeer-key',
  CELERIS_API_KEY: 'post-sdk-synthetic-celeris-key',
  CEREBRAS_API_KEY: 'post-sdk-synthetic-cerebras-key',
  CLOUDFLARE_WORKERS_AI_API_KEY: 'post-sdk-synthetic-cloudflare-key',
  COHERE_API_KEY: 'post-sdk-synthetic-cohere-key',
  COMPACTIFAI_API_KEY: 'post-sdk-synthetic-multiverse-key',
  COREWEAVE_API_KEY: 'post-sdk-synthetic-coreweave-key',
  DATABRICKS_API_KEY: 'post-sdk-synthetic-databricks-key',
  CRUSOE_API_KEY: 'post-sdk-synthetic-crusoe-key',
  DASHSCOPE_API_KEY: 'post-sdk-synthetic-dashscope-key',
  DEEPINFRA_API_KEY: 'post-sdk-synthetic-deepinfra-key',
  DEEPSEEK_API_KEY: 'post-sdk-synthetic-deepseek-key',
  DIGITALOCEAN_API_KEY: 'post-sdk-synthetic-digitalocean-key',
  FIREWORKS_API_KEY: 'post-sdk-synthetic-fireworks-key',
  FRIENDLI_AI_API_KEY: 'post-sdk-synthetic-friendli-key',
  GEMINI_API_KEY: 'post-sdk-synthetic-google-key',
  GMI_API_KEY: 'post-sdk-synthetic-gmi-key',
  GROQ_API_KEY: 'post-sdk-synthetic-groq-key',
  HYPERBOLIC_API_KEY: 'post-sdk-synthetic-hyperbolic-key',
  INCO_API_KEY: 'post-sdk-synthetic-inco-key',
  LIQUID_API_KEY: 'post-sdk-synthetic-liquid-key',
  MAKORA_API_KEY: 'post-sdk-synthetic-makora-key',
  META_API_KEY: 'post-sdk-synthetic-meta-key',
  MINIMAX_API_KEY: 'post-sdk-synthetic-minimax-key',
  MISTRAL_API_KEY: 'post-sdk-synthetic-mistral-key',
  MOONSHOT_API_KEY: 'post-sdk-synthetic-moonshot-key',
  NEBIUS_API_KEY: 'post-sdk-synthetic-nebius-key',
  NOVITA_API_KEY: 'post-sdk-synthetic-novita-key',
  OPENAI_API_KEY: 'post-sdk-synthetic-openai-key',
  PARASAIL_API_KEY: 'post-sdk-synthetic-parasail-key',
  REKA_API_KEY: 'post-sdk-synthetic-reka-key',
  SAMBANOVA_API_KEY: 'post-sdk-synthetic-sambanova-key',
  SARVAM_API_KEY: 'post-sdk-synthetic-sarvam-key',
  SILICONFLOW_API_KEY: 'post-sdk-synthetic-siliconflow-key',
  STEPFUN_API_KEY: 'post-sdk-synthetic-stepfun-key',
  TENCENT_API_KEY: 'post-sdk-synthetic-tencent-key',
  TINKER_API_KEY: 'post-sdk-synthetic-tinker-key',
  TOGETHERAI_API_KEY: 'post-sdk-synthetic-togetherai-key',
  UPSTAGE_API_KEY: 'post-sdk-synthetic-upstage-key',
  VERDA_API_KEY: 'post-sdk-synthetic-verda-key',
  WAFER_API_KEY: 'post-sdk-synthetic-wafer-key',
  XAI_API_KEY: 'post-sdk-synthetic-xai-key',
  XIAOMI_API_KEY: 'post-sdk-synthetic-xiaomi-key',
  ZAI_API_KEY: 'post-sdk-synthetic-zai-key',
});

export function syntheticCredentialDigestForPredicateV2(predicate: ExternalGatewayNativeRequestPredicateV2): string {
  const keys: Readonly<Record<string, string>> = {
    'agnes-ng.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.AGNES_API_KEY,
    'alibaba.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.DASHSCOPE_API_KEY,
    'anthropic.api-key': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.ANTHROPIC_API_KEY,
    'arcee.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.ARCEE_API_KEY,
    'azure.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.AZURE_API_KEY,
    'azure.messages.key': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.AZURE_API_KEY,
    'baseten.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.BASETEN_API_KEY,
    'bitdeer.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.BITDEER_API_KEY,
    'celeris.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.CELERIS_API_KEY,
    'cerebras.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.CEREBRAS_API_KEY,
    'cloudflare.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.CLOUDFLARE_WORKERS_AI_API_KEY,
    'cohere.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.COHERE_API_KEY,
    'coreweave.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.COREWEAVE_API_KEY,
    'crusoe.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.CRUSOE_API_KEY,
    'databricks.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.DATABRICKS_API_KEY,
    'deepinfra.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.DEEPINFRA_API_KEY,
    'deepseek.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.DEEPSEEK_API_KEY,
    'digitalocean.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.DIGITALOCEAN_API_KEY,
    'fireworks.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.FIREWORKS_API_KEY,
    'friendli-ai.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.FRIENDLI_AI_API_KEY,
    'gmi.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.GMI_API_KEY,
    'google.api-key': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.GEMINI_API_KEY,
    'groq.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.GROQ_API_KEY,
    'hyperbolic.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.HYPERBOLIC_API_KEY,
    'inco.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.INCO_API_KEY,
    'kimi.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.MOONSHOT_API_KEY,
    'liquid-ai.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.LIQUID_API_KEY,
    'makora.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.MAKORA_API_KEY,
    'meta.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.META_API_KEY,
    'mistral.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.MISTRAL_API_KEY,
    'multiverse-computing.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.COMPACTIFAI_API_KEY,
    'nebius.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.NEBIUS_API_KEY,
    'novita.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.NOVITA_API_KEY,
    'openai.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.OPENAI_API_KEY,
    'parasail.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.PARASAIL_API_KEY,
    'reka-ai.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.REKA_API_KEY,
    'sambanova.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.SAMBANOVA_API_KEY,
    'sarvam.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.SARVAM_API_KEY,
    'siliconflow.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.SILICONFLOW_API_KEY,
    'stepfun.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.STEPFUN_API_KEY,
    'tencent.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.TENCENT_API_KEY,
    'thinking-machines.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.TINKER_API_KEY,
    'togetherai.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.TOGETHERAI_API_KEY,
    'upstage.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.UPSTAGE_API_KEY,
    'verda.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.VERDA_API_KEY,
    'wafer.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.WAFER_API_KEY,
    'xai.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.XAI_API_KEY,
    'xiaomi.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.XIAOMI_API_KEY,
    'zai.bearer': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.ZAI_API_KEY,
  };
  // MiniMax serves the Anthropic Messages wire with Anthropic's x-api-key
  // profile, so its account is told apart by its host.
  const sharedProfileHosts: Readonly<Record<string, string>> = { 'api.minimax.io': POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.MINIMAX_API_KEY };
  const key = sharedProfileHosts[new URL(predicate.url).hostname] ?? keys[predicate.authProfileId];
  if (key === undefined) throw new Error('offline gateway has no synthetic credential for the sealed auth profile');
  return createHash('sha256').update(key).digest('hex');
}
/** The same placeholders as `docker run --env` arguments. */
export const POST_SDK_SYNTHETIC_PROVIDER_KEY_DOCKER_ARGS_V2: readonly string[] = Object.freeze(
  Object.entries(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
);

/** The relay predicate a Group's sealed deployment gets: its native URL and credential header. */
export function nativeRequestPredicateForGroupV2(compiled: CompiledProviderConfiguration, groupId: string, stream: boolean): ExternalGatewayNativeRequestPredicateV2 {
  const { deployment } = selectPostSdkGroupDeploymentV2(compiled, groupId);
  return nativeRequestPredicateFromCompiledV2({ deployment, operation: deployment.operations[0]!, stream });
}

/** The normal gateway matrix must preserve its explicit public output ceiling. */
export async function assertGatewayCellNativeOutputCapV2(cell: GatewayCellFixtureV2, request: Request): Promise<void> {
  const body = await request.clone().json() as Record<string, unknown>;
  const chatKey = (cell.providerId === undefined ? undefined : openAiCompatibleHost(cell.providerId)?.maxTokensField) ?? 'max_completion_tokens';
  const key = cell.providerDialectId === 'google.generate-content' ? 'generationConfig' : cell.providerDialectId === 'anthropic.messages' ? 'max_tokens' : cell.providerDialectId === 'openai.responses' ? 'max_output_tokens' : chatKey;
  for (const other of ['generationConfig', 'max_tokens', 'max_output_tokens', 'max_completion_tokens']) if (other !== key) assert.equal(body[other], undefined, 'native request must not carry conflicting output caps');
  const value = key === 'generationConfig' ? (body[key] as Record<string, unknown> | undefined)?.maxOutputTokens : body[key];
  const expected = 4096;
  assert.equal(value, expected, 'native gateway request preserves its explicit total output cap');
}

/** Keep public ingress and native upstream model identities explicit in gateway matrices. */
export function nativeFixtureForPublicTextStreamCellV2(cell: PostSdkOfflinePublicTextStreamCellV2): GatewayCellFixtureV2 {
  return { model: cell.upstreamModelId, providerId: cell.providerId, providerDialectId: cell.providerDialectId, clientDialectId: cell.clientDialectId, stream: cell.stream };
}

export function publicFixtureForPublicTextStreamCellV2(cell: PostSdkOfflinePublicTextStreamCellV2): GatewayCellFixtureV2 {
  return { model: cell.publicModelId, providerId: cell.providerId, providerDialectId: cell.providerDialectId, clientDialectId: cell.clientDialectId, stream: cell.stream };
}

/** Assert the reviewed upstream request facts without deriving them from model names. */
export async function assertPublicTextStreamNativeRequestV2(
  cell: PostSdkOfflinePublicTextStreamCellV2,
  request: Request,
): Promise<void> {
  assert.equal(request.url, cell.nativeUrl);
  const body = await request.clone().json() as { model?: unknown; stream?: unknown };
  if (cell.providerDialectId !== 'google.generate-content') {
    assert.equal(body.model, cell.upstreamModelId);
    assert.equal(body.stream, cell.stream);
  }
}

/** Synthetic native replies and public calls for the reviewed gateway-cell matrix. */
export function nativeResponseForGatewayCellV2(cell: GatewayCellFixtureV2): Response {
  if (cell.providerDialectId === 'openai.chat-completions') {
    const body = { id: 'chatcmpl-post-sdk', object: 'chat.completion', created: 1, model: cell.model, choices: [{ index: 0, message: { role: 'assistant', content: 'offline' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    if (!cell.stream) return Response.json(body);
    const chunk = { id: body.id, object: 'chat.completion.chunk', created: 1, model: cell.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'offline' }, finish_reason: null }] };
    const terminal = { id: body.id, object: 'chat.completion.chunk', created: 1, model: cell.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
    // OpenAI emits completion usage as a final choices-free chunk. Retain
    // that wire ordering so the provider decoder completes its candidate
    // before projecting the public Messages terminal frame.
    const usage = { id: body.id, object: 'chat.completion.chunk', created: 1, model: cell.model, choices: [], usage: body.usage };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(terminal)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }
  if (cell.providerDialectId === 'openai.responses') {
    // Exercise both Responses phases at the real cross-public gateway boundaries.
    const phase = cell.clientDialectId === 'openai.chat-completions' || cell.clientDialectId === 'anthropic.messages'
      ? { phase: cell.stream ? 'commentary' : 'final_answer' } : {};
    const body = { id: 'resp-post-sdk', object: 'response', created_at: 1, model: cell.model, status: 'completed', output: [{ type: 'message', id: 'msg-post-sdk', role: 'assistant', status: 'completed', ...phase, content: [{ type: 'output_text', text: 'offline', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    if (!cell.stream) return Response.json(body);
    const item = { type: 'message', id: 'msg-post-sdk', role: 'assistant', status: 'in_progress', ...phase, content: [] };
    const part = { type: 'output_text', text: '', annotations: [] };
    const events = [
      { type: 'response.created', sequence_number: 0, response: { ...body, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item },
      { type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: item.id, content_index: 0, part },
      { type: 'response.output_text.delta', sequence_number: 3, response_id: body.id, item_id: item.id, output_index: 0, content_index: 0, delta: 'offline', logprobs: [] },
      { type: 'response.output_text.done', sequence_number: 4, output_index: 0, item_id: item.id, content_index: 0, text: 'offline', logprobs: [] },
      { type: 'response.content_part.done', sequence_number: 5, output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: 'offline' } },
      { type: 'response.output_item.done', sequence_number: 6, output_index: 0, item: body.output[0] },
      { type: 'response.completed', sequence_number: 7, response: body },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  }
  if (cell.providerDialectId === 'anthropic.messages') {
    const body = { id: 'msg-post-sdk', type: 'message', role: 'assistant', model: cell.model, content: [{ type: 'text', text: 'offline' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!cell.stream) return Response.json(body);
    const frames = [['message_start', { type: 'message_start', message: { ...body, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }], ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }], ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'offline' } }], ['content_block_stop', { type: 'content_block_stop', index: 0 }], ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }], ['message_stop', { type: 'message_stop' }]].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
    return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  }
  const body = { responseId: 'gemini-post-sdk', modelVersion: cell.model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'offline' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
  return cell.stream ? new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(body);
}

export type GatewayRequestV2 = {
  readonly path: string;
  readonly headers: HeadersInit;
  readonly body: string;
};

/**
 * A multi-turn public client. Its driver passes the key the gateway takes on
 * the public routes: a store-mode gateway's inference key, minted once the
 * gateway is up, or the master key of a gateway that accepts it there.
 */
export type GatewaySessionV2 = Readonly<{
  nextRequest: (previousPublicWire: string | undefined, publicKey: string) => GatewayRequestV2;
  assertResponse: (publicWire: string) => 'continue' | 'passed';
}>;

export function publicRequestForGatewayCellV2(cell: GatewayCellFixtureV2, publicKey: string): GatewayRequestV2 {
  const model = cell.publicModelId ?? cell.model;
  const clientDialectId = cell.clientDialectId ?? cell.providerDialectId;
  if (clientDialectId === 'openai.chat-completions') return { path: '/v1/chat/completions', headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, max_completion_tokens: 4096, messages: [{ role: 'user', content: 'hello' }], stream: cell.stream }) };
  if (clientDialectId === 'openai.responses') return { path: '/v1/responses', headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, max_output_tokens: 4096, input: 'hello', stream: cell.stream }) };
  if (clientDialectId === 'anthropic.messages') return { path: '/v1/messages', headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 4096, messages: [{ role: 'user', content: 'hello' }], stream: cell.stream }) };
  return { path: `/v1/models/${model}:${cell.stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, headers: { 'x-goog-api-key': publicKey, 'content-type': 'application/json' }, body: JSON.stringify({ generationConfig: { maxOutputTokens: 4096 }, contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }) };
}

export const CHAT_TO_ANTHROPIC_TOOL_CELL_V2 = Object.freeze({
  id: 'openai-chat-to-anthropic-messages-tool-roundtrip',
  groupId: 'openai-chat-claude-sonnet-5',
  deploymentId: 'anthropic-messages--claude-sonnet-5--default',
  model: 'anthropic/claude-sonnet-5',
  nativeModel: 'claude-sonnet-5',
  clientDialectId: 'openai.chat-completions',
  providerDialectId: 'anthropic.messages',
  stream: false,
} as const);

export const RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2 = Object.freeze({
  id: 'openai-responses-to-anthropic-messages-tool-roundtrip',
  groupId: 'openai-responses-claude-sonnet-5',
  deploymentId: 'anthropic-messages--claude-sonnet-5--default',
  model: 'anthropic/claude-sonnet-5',
  nativeModel: 'claude-sonnet-5',
  clientDialectId: 'openai.responses',
  providerDialectId: 'anthropic.messages',
  stream: false,
} as const);

export const RESPONSES_TO_GOOGLE_TOOL_CELL_V2 = Object.freeze({
  id: 'openai-responses-to-google-generate-content-signed-tool-roundtrip',
  groupId: 'openai-responses-gemini-3-5-flash-lite',
  deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default',
  model: 'google/gemini-3.5-flash-lite',
  nativeModel: 'gemini-3.5-flash-lite',
  clientDialectId: 'openai.responses',
  providerDialectId: 'google.generate-content',
  stream: true,
} as const);

/**
 * Cross-public Google tool replay is deliberately kept outside the sealed
 * measurement cohort. Gateway tests opt in only after the generated Group exists.
 */
export type CrossGoogleToolCellV2 = Readonly<{
  id: string;
  groupId: string;
  deploymentId: string;
  model: string;
  nativeModel: string;
  clientDialectId: 'openai.chat-completions' | 'anthropic.messages';
  providerDialectId: 'google.generate-content';
  stream: false;
}>;

export const CHAT_TO_GOOGLE_TOOL_CELL_V2: CrossGoogleToolCellV2 = Object.freeze({
  id: 'openai-chat-to-google-tool-roundtrip', groupId: 'openai-chat-gemini-3-5-flash-lite',
  deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default', model: 'google/gemini-3.5-flash-lite', nativeModel: 'gemini-3.5-flash-lite',
  clientDialectId: 'openai.chat-completions', providerDialectId: 'google.generate-content', stream: false,
});

export const MESSAGES_TO_GOOGLE_TOOL_CELL_V2: CrossGoogleToolCellV2 = Object.freeze({
  id: 'anthropic-messages-to-google-tool-roundtrip', groupId: 'anthropic-gemini-3-5-flash-lite-messages',
  deploymentId: 'google-generate-content--gemini-3.5-flash-lite--default', model: 'google/gemini-3.5-flash-lite', nativeModel: 'gemini-3.5-flash-lite',
  clientDialectId: 'anthropic.messages', providerDialectId: 'google.generate-content', stream: false,
});

export function crossGoogleToolFirstRequestV2(cell: CrossGoogleToolCellV2, publicKey: string): GatewayRequestV2 {
  const tool = cell.clientDialectId === 'openai.chat-completions'
    ? { type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }
    : { name: 'get_weather', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };
  return {
    path: cell.clientDialectId === 'openai.chat-completions' ? '/v1/chat/completions' : '/v1/messages',
    headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(cell.clientDialectId === 'openai.chat-completions'
      ? { model: cell.model, messages: [{ role: 'user', content: 'Weather in Paris?' }], tools: [tool] }
      : { model: cell.model, max_tokens: 32, messages: [{ role: 'user', content: 'Weather in Paris?' }], tools: [tool] }),
  };
}

export function crossGoogleToolSecondRequestV2(cell: CrossGoogleToolCellV2, firstWire: string, publicKey: string): GatewayRequestV2 {
  const first = JSON.parse(firstWire) as { choices?: readonly { message?: { tool_calls?: readonly { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown }; extra_content?: unknown }[] } }[]; content?: readonly { type?: unknown; id?: unknown; name?: unknown; input?: unknown; signature?: unknown }[] };
  const chat = first.choices?.[0]?.message?.tool_calls?.[0];
  const message = first.content?.[0];
  const id = cell.clientDialectId === 'openai.chat-completions' ? chat?.id : message?.id;
  const name = cell.clientDialectId === 'openai.chat-completions' ? chat?.function?.name : message?.name;
  const argumentsJson = cell.clientDialectId === 'openai.chat-completions' ? chat?.function?.arguments : JSON.stringify(message?.input);
  const signature = cell.clientDialectId === 'openai.chat-completions' ? chat?.extra_content : message?.signature;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof argumentsJson !== 'string') throw new Error('first public response omitted a usable signed tool call');
  const tool = cell.clientDialectId === 'openai.chat-completions'
    ? { type: 'function', function: { name, parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }
    : { name, input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };
  const body = cell.clientDialectId === 'openai.chat-completions'
    ? { model: cell.model, messages: [{ role: 'user', content: 'Weather in Paris?' }, { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: argumentsJson }, ...(signature === undefined ? {} : { extra_content: signature }) }] }, { role: 'tool', tool_call_id: id, content: '{"tempC":22}' }], tools: [tool] }
    : { model: cell.model, max_tokens: 32, messages: [{ role: 'user', content: 'Weather in Paris?' }, { role: 'assistant', content: [{ type: 'tool_use', id, name, input: JSON.parse(argumentsJson), ...(signature === undefined ? {} : { signature }) }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '{"tempC":22}' }] }], tools: [tool] };
  return { path: cell.clientDialectId === 'openai.chat-completions' ? '/v1/chat/completions' : '/v1/messages', headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

export function crossGoogleToolNativeResponseV2(cell: CrossGoogleToolCellV2, callNumber: number): Response {
  if (callNumber === 1) return Response.json({ responseId: 'google-tool-1', modelVersion: cell.nativeModel, candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { id: 'google_weather', name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: 'opaque-google-signature' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
  if (callNumber === 2) return Response.json({ responseId: 'google-tool-2', modelVersion: cell.nativeModel, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Paris is 22C.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } });
  throw new Error(`unexpected cross-public Google tool call ${callNumber}`);
}

export function assertCrossGoogleToolPublicTurnV2(cell: CrossGoogleToolCellV2, wire: string, callNumber: number): 'continue' | 'passed' {
  if (callNumber === 1) {
    const response = JSON.parse(wire) as { choices?: readonly unknown[]; content?: readonly unknown[] };
    assert.ok(cell.clientDialectId === 'openai.chat-completions' ? response.choices?.length === 1 : response.content?.length === 1);
    return 'continue';
  }
  assert.match(wire, /Paris is 22C\./u);
  return 'passed';
}

export function assertCrossGoogleToolNativeHistoryV2(body: { contents?: readonly unknown[] }): void {
  assert.deepEqual(body.contents, [
    { role: 'user', parts: [{ text: 'Weather in Paris?' }] },
    { role: 'model', parts: [{ functionCall: { id: 'google_weather', name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: 'opaque-google-signature' }] },
    { role: 'user', parts: [{ functionResponse: { id: 'google_weather', name: 'get_weather', response: { result: '{"tempC":22}' } } }] },
  ]);
}

/** The controller-counted native side of a cross-Google tool roundtrip; checks the history the second call carries. */
export function crossGoogleToolNativeFetchV2(cell: CrossGoogleToolCellV2): Readonly<{ rawFetch: typeof fetch; calls: () => number }> {
  let calls = 0;
  return {
    rawFetch: async (input, init) => {
      calls += 1;
      const request = input instanceof Request ? input : new Request(input, init);
      if (calls === 2) assertCrossGoogleToolNativeHistoryV2(await request.clone().json() as { contents?: readonly unknown[] });
      return crossGoogleToolNativeResponseV2(cell, calls);
    },
    calls: () => calls,
  };
}

export function chatToAnthropicToolFirstRequestV2(publicKey: string): GatewayRequestV2 {
  return {
    path: '/v1/chat/completions',
    headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: CHAT_TO_ANTHROPIC_TOOL_CELL_V2.model,
      messages: [{ role: 'user', content: 'Weather in Paris?' }],
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
    }),
  };
}

export function chatToAnthropicToolSecondRequestV2(firstPublicWire: string, publicKey: string): GatewayRequestV2 {
  const first = JSON.parse(firstPublicWire) as { choices?: readonly { message?: { tool_calls?: readonly { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } }[] } }[] };
  const toolCall = first.choices?.[0]?.message?.tool_calls?.[0];
  if (typeof toolCall?.id !== 'string' || toolCall.type !== 'function' || typeof toolCall.function?.name !== 'string' || typeof toolCall.function.arguments !== 'string') {
    throw new Error('first public Chat response omitted a usable tool call');
  }
  return {
    path: '/v1/chat/completions',
    headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: CHAT_TO_ANTHROPIC_TOOL_CELL_V2.model,
      messages: [
        { role: 'user', content: 'Weather in Paris?' },
        { role: 'assistant', content: null, tool_calls: [{ id: toolCall.id, type: toolCall.type, function: { name: toolCall.function.name, arguments: toolCall.function.arguments } }] },
        { role: 'tool', tool_call_id: toolCall.id, content: '{"tempC":22}' },
      ],
      tools: [{ type: 'function', function: { name: toolCall.function.name, parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
    }),
  };
}

export function chatToAnthropicToolNativeResponseV2(callNumber: number): Response {
  if (callNumber === 1) return Response.json({
    id: 'msg-tool-1', type: 'message', role: 'assistant', model: CHAT_TO_ANTHROPIC_TOOL_CELL_V2.nativeModel,
    content: [{ type: 'tool_use', id: 'toolu_weather', name: 'get_weather', input: { city: 'Paris' } }],
    stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  });
  if (callNumber === 2) return Response.json({
    id: 'msg-tool-2', type: 'message', role: 'assistant', model: CHAT_TO_ANTHROPIC_TOOL_CELL_V2.nativeModel,
    content: [{ type: 'text', text: 'Paris is 22C.' }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 },
  });
  throw new Error(`unexpected Chat-to-Anthropic tool call ${callNumber}`);
}

export function assertChatToolPublicTurnV2(wire: string, callNumber: number): 'continue' | 'passed' {
  assert.ok(callNumber === 1 || callNumber === 2);
  const body = JSON.parse(wire) as { error?: unknown; choices: { finish_reason: string; message: { content: string | null; tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[] } }[]; usage: { prompt_tokens: number; completion_tokens: number } };
  assert.equal(body.error, undefined);
  assert.equal(body.choices.length, 1);
  assert.ok(body.usage.prompt_tokens > 0 && body.usage.completion_tokens > 0);
  const choice = body.choices[0]!;
  assert.equal(choice.finish_reason, callNumber === 1 ? 'tool_calls' : 'stop');
  if (callNumber === 1) {
    assert.equal(choice.message.tool_calls?.length, 1);
    const tool = choice.message.tool_calls![0]!;
    assert.ok(tool.id.length > 0);
    assert.equal(tool.type, 'function');
    assert.equal(tool.function.name, 'get_weather');
    assert.deepEqual(JSON.parse(tool.function.arguments), { city: 'Paris' });
  } else assert.equal(choice.message.content, 'Paris is 22C.');
  return callNumber === 1 ? 'continue' : 'passed';
}

export function assertChatToolNativeHistoryV2(body: { messages?: readonly unknown[] }): void {
  // The router marks the earlier user turn as an Anthropic cache breakpoint.
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Weather in Paris?', cache_control: { type: 'ephemeral' } }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_weather', name: 'get_weather', input: { city: 'Paris' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_weather', content: '{"tempC":22}' }] },
  ]);
}

export function responsesToAnthropicToolRequestV2(previous: string | undefined, publicKey: string): GatewayRequestV2 {
  const base = { model: RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2.model, headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' } };
  if (previous === undefined) return {
    path: '/v1/responses', headers: base.headers,
    body: JSON.stringify({ model: base.model, input: 'Weather in Paris?', tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }),
  };
  const response = JSON.parse(previous) as { id?: string; output?: readonly { type?: string; call_id?: string }[] };
  if (typeof response.id !== 'string') throw new Error('Responses continuation omitted id');
  const callId = response.output?.find((item) => item.type === 'function_call')?.call_id;
  return {
    path: '/v1/responses', headers: base.headers,
    body: JSON.stringify(callId === undefined
      ? { model: base.model, previous_response_id: response.id, input: 'Summarize it' }
      : { model: base.model, previous_response_id: response.id, input: [{ type: 'function_call_output', call_id: callId, output: '{"tempC":22}' }] }),
  };
}

export function responsesToAnthropicToolNativeResponseV2(callNumber: number): Response {
  const content = callNumber === 1
    ? [{ type: 'tool_use', id: 'toolu_weather', name: 'get_weather', input: { city: 'Paris' } }]
    : [{ type: 'text', text: callNumber === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.' }];
  return Response.json({
    id: `msg-responses-${callNumber}`, type: 'message', role: 'assistant', model: RESPONSES_TO_ANTHROPIC_TOOL_CELL_V2.nativeModel, content,
    stop_reason: callNumber === 1 ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: callNumber, output_tokens: 1 },
  });
}

export function assertResponsesToolNativeHistoryV2(body: { messages?: readonly unknown[] }, callNumber: number): void {
  assert.ok(callNumber === 2 || callNumber === 3);
  // The router marks the two user turns before the newest as Anthropic cache
  // breakpoints; the tool result is the newest on the second call.
  const cache = { cache_control: { type: 'ephemeral' } };
  const history: unknown[] = [
    { role: 'user', content: [{ type: 'text', text: 'Weather in Paris?', ...cache }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_weather', name: 'get_weather', input: { city: 'Paris' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_weather', content: '{"tempC":22}', ...(callNumber === 3 ? cache : {}) }] },
  ];
  if (callNumber === 3) history.push(
    { role: 'assistant', content: [{ type: 'text', text: 'Paris is 22C.' }] },
    { role: 'user', content: [{ type: 'text', text: 'Summarize it' }] },
  );
  assert.deepEqual(body.messages, history);
}

function completedResponseFromWire(wire: string): { id: string; output: readonly { type?: string; call_id?: string }[] } {
  for (const frame of wire.split('\n\n')) {
    if (!frame.includes('event: response.completed')) continue;
    const data = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
    if (data === undefined) break;
    const parsed = JSON.parse(data) as { response?: { id?: unknown; output?: unknown } };
    if (typeof parsed.response?.id === 'string' && Array.isArray(parsed.response.output)) return { id: parsed.response.id, output: parsed.response.output as readonly { type?: string; call_id?: string }[] };
  }
  throw new Error('streamed Responses continuation omitted its completed public response');
}

export function responsesToGoogleToolRequestV2(previous: string | undefined, publicKey: string): GatewayRequestV2 {
  const base = { model: RESPONSES_TO_GOOGLE_TOOL_CELL_V2.model, headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' } };
  if (previous === undefined) return { path: '/v1/responses', headers: base.headers, body: JSON.stringify({ model: base.model, input: 'Weather in Paris?', stream: true, tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }) };
  const response = completedResponseFromWire(previous);
  const callId = response.output.find((item) => item.type === 'function_call')?.call_id;
  return { path: '/v1/responses', headers: base.headers, body: JSON.stringify(callId === undefined
    ? { model: base.model, previous_response_id: response.id, input: 'Summarize it', stream: true }
    : { model: base.model, previous_response_id: response.id, input: [{ type: 'function_call_output', call_id: callId, output: '{"tempC":22}' }], stream: true }) };
}

/**
 * Client-owned replay is intentionally independent of previous_response_id:
 * the public function item, including its opaque Google carrier, is echoed
 * alongside the tool result exactly as an SDK client would submit it.
 */
export function responsesToGoogleEchoedToolRequestV2(previous: string | undefined, publicKey: string): GatewayRequestV2 {
  const base = { model: RESPONSES_TO_GOOGLE_TOOL_CELL_V2.model, headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' } };
  if (previous === undefined) return { path: '/v1/responses', headers: base.headers, body: JSON.stringify({ model: base.model, input: 'Weather in Paris?', stream: true, tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }) };
  const completed = completedResponseFromWire(previous) as { id: string; output: readonly Record<string, unknown>[] };
  const call = completed.output.find((item) => item.type === 'function_call');
  if (typeof call?.id !== 'string' || call.id.length === 0 || typeof call.call_id !== 'string' || call.call_id.length === 0 || call.name !== 'get_weather' || call.arguments !== '{"city":"Paris"}' || JSON.stringify(call.extra_content) !== JSON.stringify({ google: { thought_signature: 'U0lHTkVE' } })) {
    throw new Error('first public Responses wire omitted the exact signed Google function item');
  }
  return {
    path: '/v1/responses', headers: base.headers,
    body: JSON.stringify({
      model: base.model,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Weather in Paris?' }] },
        call,
        { type: 'function_call_output', call_id: call.call_id, output: '{"tempC":22}' },
      ],
      stream: true,
      tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    }),
  };
}

export function responsesToGoogleToolNativeResponseV2(callNumber: number): Response {
  const part = callNumber === 1
    ? { functionCall: { name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: 'U0lHTkVE' }
    : { text: callNumber === 2 ? 'Paris is 22C.' : 'Summary: Paris is 22C.' };
  const body = { responseId: `gemini-responses-${callNumber}`, modelVersion: RESPONSES_TO_GOOGLE_TOOL_CELL_V2.nativeModel, candidates: [{ index: 0, content: { role: 'model', parts: [part] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: callNumber, candidatesTokenCount: 1, totalTokenCount: callNumber + 1 } };
  return new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

export function assertResponsesGoogleToolNativeHistoryV2(body: { contents?: readonly unknown[] }, callNumber: number, echoedFunctionCallId?: string): void {
  assert.ok(callNumber === 2 || callNumber === 3);
  const contents: unknown[] = [
    { role: 'user', parts: [{ text: 'Weather in Paris?' }] },
    { role: 'model', parts: [{ functionCall: { ...(echoedFunctionCallId === undefined ? {} : { id: echoedFunctionCallId }), name: 'get_weather', args: { city: 'Paris' } }, thoughtSignature: 'U0lHTkVE' }] },
    { role: 'user', parts: [{ functionResponse: { ...(echoedFunctionCallId === undefined ? {} : { id: echoedFunctionCallId }), name: 'get_weather', response: { result: '{"tempC":22}' } } }] },
  ];
  if (callNumber === 3) contents.push({ role: 'model', parts: [{ text: 'Paris is 22C.' }] }, { role: 'user', parts: [{ text: 'Summarize it' }] });
  assert.deepEqual(body.contents, contents);
}

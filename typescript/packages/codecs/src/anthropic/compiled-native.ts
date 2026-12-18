import {
  FidelityError,
  canonicalJson,
  canonicalStringify,
  createCanonicalIdGenerator,
  nativeRequestPreservationCapability,
  nativeRequestPreservation,
  type BinarySource,
  type CanonicalResponseRequest,
  type FidelityDegradation,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type ModelInvocationResult,
  type OutputItem,
  type PromptCacheBreakpoint,
  type ReasoningEffort,
  type SensitiveValueRegistry,
  type SensitiveValueResolver,
  type ToolChoice,
  type ToolDefinition,
} from '@tokedex/core/ir';
import { decodeMcpServers, encodeMcpServers } from './mcp-servers.js';
import { ANTHROPIC_NATIVE_TERMINATION_REASONS, anthropicStopReason } from './terminal-reason.js';
import { issueNativeRequestPreservationMarker } from '@tokedex/core/internal/native-request-preservation';
import { assertWireRequestBounds, WireParseError } from '../shared/errors.js';
import { base64FromUtf8, toWire } from '../shared/wire.js';
import { resolveAnthropicMaxOutputTokens } from './max-output-tokens.js';
import { ANTHROPIC_BETA_HEADER, parseAnthropicBetaHeader } from './beta-header.js';
import { ANTHROPIC_FILES_API_BETA, sendsAnthropicFileReference } from './files-api.js';
import { normalizeToolCallSignature } from '../shared/tool-call-signature.js';
import { withoutCacheBreakpoints } from '../shared/foreign-cache-breakpoint.js';
import {
  ADAPTIVE_DEFAULT_EFFORT,
  adaptiveManualBudgetTier,
  cappedManualBudget,
} from './thinking-support.js';
import { messagesWireSupport, type AnthropicMessagesWire } from './messages-wire.js';
import { validateAnthropicFallbackBlock } from './response-validation.js';
import { AnthropicSearches, citationAnnotation, publicCitation, publicSearchBlocks, validAnthropicSearchOptions, withRemainingSearchUses } from './web-search.js';
import { openAiReasoningSignature, publicOpenAiReasoningCarrier, publicRedactedThinkingData, publicRedactedThinkingState, publicThinkingSignature, publicThinkingState, type MessagesThinkingOrigin, type OpenAiReasoningCarrier } from './thinking-origin.js';
import { reasoningOrigin } from '../shared/reasoning-origin.js';

/**
 * The gateway's compiled Anthropic path has one native-only ingress/egress path.  It is
 * deliberately separate from the legacy Chat bridge: a Messages assistant
 * turn can interleave signed thinking, redacted thinking, text and tool calls,
 * while Chat has no carrier for that order or for redacted thinking.
 */

type NativeObject = Record<string, unknown>;
interface NativeRequestBodyState {
  readonly originalBody: JsonObject;
  readonly fingerprint: string;
  readonly reasoningSlots: readonly { readonly id: string; readonly message: number; readonly block: number }[];
}
const bodiesByCapability = new WeakMap<object, NativeRequestBodyState>();
export interface CompiledAnthropicRequestHeaders {
  readonly version?: string;
  readonly betas?: readonly string[];
}
const headersByCapability = new WeakMap<object, CompiledAnthropicRequestHeaders>();
const SUPPORTED_ANTHROPIC_VERSION = '2023-06-01';
const THINKING_DISPLAY_UPDATES_BETA = 'thinking-display-updates-2026-08-18';

export interface NativeRequestAssociation {
  readonly clientDialectId: string;
  readonly requestContractId: string;
}

function fingerprint(request: CanonicalResponseRequest): string {
  // Model and fidelity are router-owned: the former is substituted only by the
  // admitted deployment and the latter is selected from the sealed Group.
  const { model: _model, fidelity: _fidelity, ...controls } = request;
  const servers = controls.providerOptions?.anthropic?.mcpServers;
  if (servers == null) return canonicalStringify(controls);
  // Handles identify invocation-owned values without serializing a secret or
  // making branded references eligible for persisted canonical JSON.
  return canonicalStringify({ ...controls, providerOptions: { ...controls.providerOptions,
    anthropic: { ...controls.providerOptions?.anthropic, mcpServers: servers.map((server) => ({
      ...server, ...(server.authorizationToken === undefined ? {} : { authorizationToken: { invocationHandle: server.authorizationToken.handle } }),
    })) },
  } });
}

export function hasNativeRequestEnvelope(request: CanonicalResponseRequest): boolean {
  const capability = nativeRequestPreservationCapability(request);
  return capability !== undefined && bodiesByCapability.has(capability);
}

/** Narrow preserved native transport to text, function tools and validated reasoning controls. */
export function assertOperatorAnthropicNativeRequest(request: CanonicalResponseRequest): void {
  const capability = nativeRequestPreservationCapability(request);
  const state = capability === undefined ? undefined : bodiesByCapability.get(capability);
  if (state === undefined) return;
  if (state.fingerprint !== fingerprint(request)) throw new FidelityError([{ path: '$', feature: 'native request preservation integrity', fidelity: 'unsupported' }], 'request');
  const raw = state.originalBody;
  onlyKeys(raw, '$', ['model', 'system', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop_sequences', 'tools', 'tool_choice', 'metadata', 'thinking', 'output_config']);
  if (raw.output_config !== undefined) onlyKeys(object(raw.output_config, '$.output_config'), '$.output_config', ['effort']);
  const content = (value: unknown, path: string): void => {
    if (typeof value === 'string' || value === undefined || value === null) return;
    if (!Array.isArray(value)) bad(`${path}: expected text or text/function blocks`);
    value.forEach((entry: unknown, index) => {
      const at = `${path}[${index}]`;
      const block = object(entry, at);
      if (block.type === 'text') onlyKeys(block, at, ['type', 'text']);
      else if (block.type === 'tool_use') onlyKeys(block, at, ['type', 'id', 'name', 'input']);
      else if (block.type === 'tool_result') {
        onlyKeys(block, at, ['type', 'tool_use_id', 'content', 'is_error']);
        content(block.content, `${at}.content`);
      } else bad(`${at}: only text/function blocks are installed`);
    });
  };
  content(raw.system, '$.system');
  if (Array.isArray(raw.messages)) raw.messages.forEach((entry, index) => {
    const message = object(entry, `$.messages[${index}]`);
    onlyKeys(message, `$.messages[${index}]`, ['role', 'content']);
    content(message.content, `$.messages[${index}].content`);
  });
  if (Array.isArray(raw.tools)) raw.tools.forEach((entry, index) => {
    onlyKeys(object(entry, `$.tools[${index}]`), `$.tools[${index}]`, ['name', 'input_schema', 'description', 'strict']);
  });
}

/** Header facts are admitted at the native gateway boundary, never forwarded wholesale. */
export function compiledAnthropicRequestHeaders(request: CanonicalResponseRequest): CompiledAnthropicRequestHeaders | undefined {
  const capability = nativeRequestPreservationCapability(request);
  if (capability === undefined) return undefined;
  const headers = headersByCapability.get(capability);
  const state = bodiesByCapability.get(capability);
  if (headers === undefined || state === undefined) return headers;
  if (state.fingerprint !== fingerprint(request)) throw new FidelityError([{ path: '$', feature: 'native header preservation integrity', fidelity: 'unsupported' }], 'request');
  const betas = [...(headers.betas ?? [])];
  if (hasCompiledAnthropicMessageEffort(request) && !betas.includes('mid-conversation-output-config-2026-07-01')) betas.push('mid-conversation-output-config-2026-07-01');
  if (sendsAnthropicFileReference(request) && !betas.includes(ANTHROPIC_FILES_API_BETA)) betas.push(ANTHROPIC_FILES_API_BETA);
  // Explicit named attempts require a fallback beta. Keep any supplied
  // supported date and all unrelated tokens exactly; never select a date by
  // the model that ultimately serves the response.
  if ((Array.isArray(state.originalBody.fallbacks) || state.originalBody.fallbacks === 'default') && !betas.some((beta) => beta.startsWith('server-side-fallback-'))) betas.push('server-side-fallback-2026-07-01');
  if (state.originalBody.fallback_credit_token !== undefined && state.originalBody.fallback_credit_token !== null && !betas.some((beta) => beta.startsWith('fallback-credit-'))) betas.push('fallback-credit-2026-07-01');
  if (betas.length === (headers.betas?.length ?? 0)) return headers;
  if (parseAnthropicBetaHeader(betas.join(',')) === undefined) throw new FidelityError([{ path: '$.headers.anthropic-beta', feature: 'required native beta headers exceed bounded header capacity', fidelity: 'unsupported' }], 'request');
  return Object.freeze({ ...headers, betas: Object.freeze(betas) });
}

export interface CompiledAnthropicFallbackTarget {
  readonly model: string;
  readonly max_tokens?: number | null;
  readonly thinking?: JsonObject | null;
  readonly output_config?: JsonObject | null;
  readonly speed?: 'standard' | 'fast' | null;
}

export type CompiledAnthropicFallbackIntent =
  | { readonly kind: 'named'; readonly targets: readonly CompiledAnthropicFallbackTarget[] }
  | { readonly kind: 'default' }
  | { readonly kind: 'credit' };

function protectedBody(request: CanonicalResponseRequest, association: NativeRequestAssociation): NativeRequestBodyState | undefined {
  const capability = nativeRequestPreservationCapability(request);
  if (capability === undefined) return undefined;
  const marker = nativeRequestPreservation(request);
  const state = bodiesByCapability.get(capability);
  if (marker === undefined || state === undefined || state.fingerprint !== fingerprint(request)
    || canonicalStringify(marker.association) !== canonicalStringify(association)) {
    throw new FidelityError([{ path: '$', feature: 'native fallback preservation integrity', fidelity: 'unsupported' }], 'request');
  }
  return state;
}

function frozenJson<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) frozenJson(child);
    Object.freeze(value);
  }
  return value;
}

/** The native-only control has no cross-dialect or canonical item carrier. */
export function hasCompiledAnthropicMessageEffort(request: CanonicalResponseRequest): boolean {
  const capability = nativeRequestPreservationCapability(request);
  const state = capability === undefined ? undefined : bodiesByCapability.get(capability);
  if (state === undefined) return false;
  if (state.fingerprint !== fingerprint(request)) throw new FidelityError([{ path: '$', feature: 'native message effort preservation integrity', fidelity: 'unsupported' }], 'request');
  return Array.isArray(state.originalBody.messages) && state.originalBody.messages.some((message) => (message as JsonObject).output_config !== undefined);
}

/**
 * The reasoning effort a native request this codec preserved runs at when it
 * names none: the provider's default, which adaptive thinking also falls back
 * to. Undefined for a request this codec did not preserve.
 */
export function compiledNativeDefaultReasoningEffort(request: CanonicalResponseRequest): typeof ADAPTIVE_DEFAULT_EFFORT | undefined {
  const capability = nativeRequestPreservationCapability(request);
  return capability !== undefined && bodiesByCapability.has(capability) ? ADAPTIVE_DEFAULT_EFFORT : undefined;
}

/** Selected, validated intent; the original body and any credit token stay private. */
export function compiledAnthropicFallbackIntent(request: CanonicalResponseRequest, association: NativeRequestAssociation): CompiledAnthropicFallbackIntent | undefined {
  const body = protectedBody(request, association)?.originalBody;
  const raw = body?.fallbacks;
  if (raw === undefined || raw === null) return body?.fallback_credit_token != null ? Object.freeze({ kind: 'credit' }) : undefined;
  if (raw === 'default') return Object.freeze({ kind: 'default' });
  return frozenJson({ kind: 'named', targets: structuredClone(raw) as unknown as CompiledAnthropicFallbackTarget[] });
}

/** Exact native history for owned witness checks; credit tokens are never included. */
export function compiledAnthropicWitnessHistory(request: CanonicalResponseRequest, association: NativeRequestAssociation): {
  readonly prefix: JsonObject;
  readonly messages: readonly JsonObject[];
} {
  const body = protectedBody(request, association)?.originalBody;
  if (body === undefined || !Array.isArray(body.messages)) throw new FidelityError([{ path: '$.messages', feature: 'native witness preservation integrity', fidelity: 'unsupported' }], 'request');
  return {
    prefix: canonicalJson(Object.fromEntries(['system', 'tools'].filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]]))) as JsonObject,
    messages: structuredClone(body.messages) as readonly JsonObject[],
  };
}

/** The nongenerating API has no top-level chain execution or credit redemption. */
export function assertCompiledAnthropicCountControls(request: CanonicalResponseRequest, association: NativeRequestAssociation): void {
  const body = protectedBody(request, association)?.originalBody;
  if (body === undefined) return;
  const active = ['fallbacks', 'fallback_credit_token'].filter((key) => body[key] !== undefined && body[key] !== null);
  if (active.length > 0) throw new FidelityError(active.map((key) => ({ path: `$.${key}`, feature: 'generation-only control on native token counting', fidelity: 'unsupported' as const })), 'request');
}

/**
 * Analyze native overrides without changing the preserved transport body.
 * Valid native forms with no installed canonical capability are fidelity
 * refusals, rather than narrower top-level grammar errors.
 */
export function analyzeCompiledAnthropicFallbackRequest(request: CanonicalResponseRequest, association: NativeRequestAssociation, index: number, primary?: {
  readonly model: string;
  readonly ceiling?: number;
  readonly messagesWire?: AnthropicMessagesWire;
}): CanonicalResponseRequest {
  const state = protectedBody(request, association);
  const intent = compiledAnthropicFallbackIntent(request, association);
  const target = intent?.kind === 'named' ? intent.targets[index] : undefined;
  if (state === undefined || target === undefined) throw new FidelityError([{ path: '$.fallbacks', feature: 'native fallback analysis capability', fidelity: 'unsupported' }], 'request');
  const path = `$.fallbacks[${index}]`;
  const unsupported = (suffix: string): never => { throw new FidelityError([{ path: `${path}${suffix}`, feature: 'effective native fallback control lacks installed capability', fidelity: 'unsupported' }], 'request'); };
  if (Object.keys(state.originalBody).some((key) => !COMPILED_NATIVE_KEYS.has(key) && key !== 'fallbacks')) unsupported('');
  const nativeContext = state.originalBody.context_management as JsonObject | undefined | null;
  if (Array.isArray(nativeContext?.edits) && nativeContext.edits.length > 0) unsupported('.context_management');
  if (containsNativeCacheCarrier(state.originalBody)) unsupported('.cache_control');
  // The beta schema permits null but publishes no override precedence for
  // it. Keep the original bytes; do not invent an effective target control.
  for (const key of ['max_tokens', 'thinking', 'output_config', 'speed'] as const) if (Object.hasOwn(target, key) && target[key] === null) unsupported(`.${key}`);
  const effective = { ...state.originalBody, ...target };
  const thinking = effective.thinking as NativeObject | null | undefined;
  const output = effective.output_config as NativeObject | null | undefined;
  const inheritedOutput = state.originalBody.output_config as NativeObject | null | undefined;
  const inheritedThinking = state.originalBody.thinking as NativeObject | null | undefined;
  // Whole replacement versus partial merging is not a published native
  // override contract. Refuse a partial patch that could hide an inherited
  // meaningful control from target capability admission.
  if (target.output_config != null && inheritedOutput != null && Object.keys(inheritedOutput).some((key) => !Object.hasOwn(target.output_config!, key))) unsupported('.output_config');
  if (target.thinking != null && inheritedThinking != null && Object.keys(inheritedThinking).some((key) => !Object.hasOwn(target.thinking!, key))) unsupported('.thinking');
  if (output != null && Object.values(output).some((value) => value === null)) unsupported('.output_config');
  if (effective.speed !== undefined && effective.speed !== null && effective.speed !== 'standard') unsupported('.speed');
  if (thinking?.type === 'between_tools') unsupported('.thinking.type');
  if (thinking?.display === 'updates') unsupported('.thinking.display');
  if (thinking?.block_binding !== undefined && thinking.block_binding !== null) unsupported('.thinking.block_binding');
  if (output?.task_budget !== undefined && output.task_budget !== null) unsupported('.output_config.task_budget');
  if (thinking?.type === 'enabled' && output?.effort !== undefined && output.effort !== null) unsupported('.output_config.effort');
  const analyzed = JSON.parse(canonicalStringify(request)) as CanonicalResponseRequest;
  const { reasoning: _reasoning, text: _text, maxOutputTokens: _maximum, providerOptions, ...base } = analyzed;
  const normalizedThinking = thinking === undefined || thinking === null ? undefined : Object.fromEntries(Object.entries(thinking).filter(([, value]) => value !== null));
  const normalizedOutput = output === undefined || output === null ? undefined : Object.fromEntries(Object.entries(output).filter(([, value]) => value !== null));
  const controls = nativeReasoning(normalizedThinking, normalizedOutput);
  const text = nativeOutputFormat(normalizedOutput);
  // The native target inherits the concrete top-level maximum transmitted for
  // the primary, not its own model's default ceiling. Resolve against only the
  // primary's controls; target thinking must not change that inherited value.
  const maximum = effective.max_tokens === undefined
    ? preservedMaximum(withManualThinking(structuredClone(state.originalBody), primary?.model ?? request.model, primary?.messagesWire), primary?.model ?? request.model, primary?.ceiling)
    : effective.max_tokens;
  const anthropic = { ...providerOptions?.anthropic };
  delete anthropic.outputConfig;
  const nextOptions = { ...providerOptions, anthropic, ...controls.providerOptions };
  return {
    ...base, model: target.model,
    ...(maximum === undefined || maximum === null ? {} : { maxOutputTokens: maximum as number }),
    ...(controls.reasoning === undefined ? {} : { reasoning: controls.reasoning }),
    ...(text === undefined ? {} : { text }),
    ...(Object.keys(nextOptions).length === 0 ? {} : { providerOptions: nextOptions }),
  };
}

function compiledHeaders(headers: Headers | undefined): CompiledAnthropicRequestHeaders {
  if (headers === undefined) return Object.freeze({});
  const version = headers.get('anthropic-version');
  if (version !== null && version !== SUPPORTED_ANTHROPIC_VERSION) bad('unsupported anthropic-version on this gateway');
  const beta = headers.get(ANTHROPIC_BETA_HEADER);
  if (beta === null) return Object.freeze(version === null ? {} : { version });
  const betas = parseAnthropicBetaHeader(beta) ?? bad('anthropic-beta must contain bounded header tokens');
  return Object.freeze({ ...(version === null ? {} : { version }), betas });
}

export function assertCompiledAnthropicRequestAdmission(request: CanonicalResponseRequest, association: NativeRequestAssociation, publicModel: string): void {
  const envelope = nativeRequestPreservation(request);
  if (envelope === undefined || envelope.publicModel !== publicModel || canonicalStringify(envelope.association) !== canonicalStringify(association)) {
    throw new FidelityError([{ path: '$', feature: 'native request preservation admission', fidelity: 'unsupported' }]);
  }
}

/** Only a verified removal of entire signed reasoning items may rebind preservation. */
export function omitCompiledAnthropicReasoning(request: CanonicalResponseRequest, input: readonly InputItem[]): CanonicalResponseRequest {
  if (!hasNativeRequestEnvelope(request)) return { ...request, input };
  const marker = nativeRequestPreservation(request)!;
  const state = protectedBody(request, marker.association)!;
  if (!Array.isArray(request.input)) throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  const retained = new Set(input);
  const removed = request.input.filter((item) => !retained.has(item));
  const expected = request.input.filter((item) => retained.has(item));
  if (input.length !== expected.length || input.some((item, index) => item !== expected[index])
    || removed.some((item) => item.type !== 'reasoning' || item.providerState?.[0] === undefined)) {
    throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  }
  if (state.originalBody.fallback_credit_token != null) throw new FidelityError([{ path: '$.input', feature: 'reasoning omission changes a fallback-credit matched field', fidelity: 'unsupported' }]);
  const removedIds = new Set(removed.map((item) => 'id' in item ? item.id : undefined));
  const slots = state.reasoningSlots.filter((slot) => removedIds.has(slot.id));
  if (slots.length !== removed.length) throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  const messages = state.originalBody.messages as readonly JsonObject[];
  const originalBody = {
    ...state.originalBody,
    messages: messages.flatMap((message, messageIndex) => {
      const dropped = slots.filter((slot) => slot.message === messageIndex);
      if (dropped.length === 0) return [message];
      const content = (message.content as readonly JsonObject[]).filter((_block, index) => !dropped.some((slot) => slot.block === index));
      return content.length === 0 ? [] : [{ ...message, content }];
    }),
  };
  // Decode the rewritten body again to obtain fresh slot positions, using
  // the same protocol headers for header-gated controls.
  const headers = headersByCapability.get(nativeRequestPreservationCapability(request)!);
  const wireHeaders = new Headers();
  if (headers?.version !== undefined) wireHeaders.set('anthropic-version', headers.version);
  if (headers?.betas !== undefined) wireHeaders.set(ANTHROPIC_BETA_HEADER, headers.betas.join(','));
  const decoded = decodeCompiledAnthropicRequest(originalBody, marker.association, wireHeaders);
  const decodedState = bodiesByCapability.get(nativeRequestPreservationCapability(decoded)!)!;
  const result = { ...request, input };
  const capability = issueNativeRequestPreservationMarker(result, marker);
  const remaining = state.reasoningSlots.filter((slot) => !removedIds.has(slot.id));
  bodiesByCapability.set(capability, Object.freeze({ originalBody, fingerprint: fingerprint(result), reasoningSlots: decodedState.reasoningSlots.map((slot, index) => ({ ...slot, id: remaining[index]!.id })) }));
  if (headers !== undefined) headersByCapability.set(capability, headers);
  return result;
}

/**
 * The encrypted Responses reasoning a Messages client carried in thinking
 * signatures, by the reasoning item each block decoded to. The item itself
 * decodes as any thinking block does; only a Group whose bindings admit
 * provider continuation state reads this, through
 * `withCompiledAnthropicReasoning`.
 */
export function compiledAnthropicOpenAiReasoning(request: CanonicalResponseRequest): ReadonlyMap<InputItem, { readonly carrier: OpenAiReasoningCarrier } | { readonly invalid: string }> {
  const capability = nativeRequestPreservationCapability(request);
  const state = capability === undefined ? undefined : bodiesByCapability.get(capability);
  const found = new Map<InputItem, { readonly carrier: OpenAiReasoningCarrier } | { readonly invalid: string }>();
  if (state === undefined || state.fingerprint !== fingerprint(request) || !Array.isArray(request.input)) return found;
  const messages = state.originalBody.messages as readonly JsonObject[];
  for (const slot of state.reasoningSlots) {
    const block = (messages[slot.message]?.content as readonly JsonObject[] | undefined)?.[slot.block];
    const carried = block?.type === 'thinking' && typeof block.signature === 'string' ? publicOpenAiReasoningCarrier(block.signature) : undefined;
    const item = request.input.find((entry) => entry.type === 'reasoning' && entry.id === slot.id);
    if (carried !== undefined && item !== undefined) found.set(item, carried);
  }
  return found;
}

/** Replaces reasoning items one-for-one and rebinds native preservation to the result. */
export function withCompiledAnthropicReasoning(request: CanonicalResponseRequest, replacements: ReadonlyMap<InputItem, Extract<InputItem, { readonly type: 'reasoning' }>>): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  const input = request.input.map((item) => replacements.get(item) ?? item);
  if (!hasNativeRequestEnvelope(request)) return { ...request, input };
  const marker = nativeRequestPreservation(request)!;
  const state = protectedBody(request, marker.association)!;
  const ids = new Map([...replacements].map(([from, to]) => [from.type === 'reasoning' ? from.id : undefined, to.id]));
  if (ids.has(undefined) || [...ids.values()].some((id) => id === undefined)) throw new FidelityError([{ path: '$.input', feature: 'native reasoning rewrite integrity', fidelity: 'unsupported' }]);
  const result = { ...request, input };
  const capability = issueNativeRequestPreservationMarker(result, marker);
  bodiesByCapability.set(capability, Object.freeze({ ...state, fingerprint: fingerprint(result), reasoningSlots: state.reasoningSlots.map((slot) => ({ ...slot, id: ids.get(slot.id) ?? slot.id })) }));
  const headers = headersByCapability.get(nativeRequestPreservationCapability(request)!);
  if (headers !== undefined) headersByCapability.set(capability, headers);
  return result;
}

const NATIVE_OUTPUT_EFFORTS: ReadonlySet<unknown> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * States a Group's default effort on a preserved request whose caller named no
 * reasoning: the effort joins the original body as `output_config.effort` and
 * the canonical request as `reasoning.effort`, which is what decoding that body
 * gives, and preservation is rebound to the result; any other output control,
 * such as a format, stays beside it. A body that states thinking or an effort,
 * a server-side fallback or a fallback credit is refused: the default fills only
 * an omission, and a fallback inherits or matches the body's controls.
 */
export function withCompiledAnthropicDefaultEffort(request: CanonicalResponseRequest, effort: ReasoningEffort): CanonicalResponseRequest {
  const marker = nativeRequestPreservation(request);
  const state = marker === undefined ? undefined : protectedBody(request, marker.association);
  const refused = (path: string): never => { throw new FidelityError([{ path, feature: 'a Group default effort on a native request that carries reasoning or fallback controls', fidelity: 'unsupported' }], 'request'); };
  if (marker === undefined || state === undefined) throw new FidelityError([{ path: '$', feature: 'native default effort preservation integrity', fidelity: 'unsupported' }]);
  if (!NATIVE_OUTPUT_EFFORTS.has(effort)) refused('$.reasoning.effort');
  const body = state.originalBody;
  for (const key of ['thinking', 'fallbacks', 'fallback_credit_token']) if (Object.hasOwn(body, key)) refused(`$.${key}`);
  const config = body.output_config;
  if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config) || Object.hasOwn(config, 'effort'))) refused('$.output_config');
  if (hasCompiledAnthropicMessageEffort(request)) refused('$.messages');
  const result = { ...request, reasoning: { ...request.reasoning, effort } };
  const capability = issueNativeRequestPreservationMarker(result, marker);
  bodiesByCapability.set(capability, Object.freeze({ ...state, originalBody: { ...body, output_config: { ...(config as JsonObject | undefined), effort } }, fingerprint: fingerprint(result) }));
  const headers = headersByCapability.get(nativeRequestPreservationCapability(request)!);
  if (headers !== undefined) headersByCapability.set(capability, headers);
  return result;
}

export function rehydrateCompiledAnthropicRequest(
  request: CanonicalResponseRequest,
  association: NativeRequestAssociation,
  upstreamModel: string,
  ceiling?: number,
  messagesWire?: AnthropicMessagesWire,
  origin: MessagesThinkingOrigin = 'anthropic',
  secrets?: SensitiveValueResolver,
  purpose: 'generate' | 'count' = 'generate',
): JsonObject {
  const marker = nativeRequestPreservation(request);
  const capability = nativeRequestPreservationCapability(request);
  const body = capability === undefined ? undefined : bodiesByCapability.get(capability);
  if (marker === undefined || body === undefined) throw new FidelityError([{ path: '$', feature: 'native request preservation capability', fidelity: 'unsupported' }]);
  if (canonicalStringify(marker.association) !== canonicalStringify(association) || request.model !== upstreamModel || body.fingerprint !== fingerprint(request)) {
    throw new FidelityError([{ path: '$', feature: 'native request preservation integrity', fidelity: 'unsupported' }]);
  }
  const nativeBody = structuredClone(body.originalBody);
  restoreOriginThinkingSignatures(nativeBody, origin);
  const servers = request.providerOptions?.anthropic?.mcpServers;
  if (servers != null) (nativeBody as Record<string, unknown>).mcp_servers = encodeMcpServers(servers, secrets);
  const preserved = withHoistedInstructions(withManualThinking(withAdaptiveForRefusedPair(withOmittedReasoning(nativeBody, messagesWire), messagesWire), upstreamModel, messagesWire), messagesWire);
  assertFallbackCreditFieldsKept(body.originalBody, preserved);
  // Preservation replays what the caller sent, but the Messages wire requires a
  // maximum the caller may have omitted, so this lane resolves it the way the
  // canonical encoder does rather than letting the provider 400.
  return {
    ...preserved,
    model: upstreamModel,
    ...(purpose === 'count' || preserved.max_tokens !== undefined ? {} : {
      max_tokens: preservedMaximum(preserved, upstreamModel, ceiling),
    }),
  };
}

// Each assistant thinking block gets back the native signature its public
// envelope carried; another origin's signed or redacted state is refused.
function restoreOriginThinkingSignatures(nativeBody: JsonObject, origin: MessagesThinkingOrigin): void {
  for (const message of nativeBody.messages as readonly JsonObject[]) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content as JsonObject[]) {
      if (block.type === 'redacted_thinking') {
        const state = origin === 'anthropic' && typeof block.data === 'string' ? publicRedactedThinkingState(block.data) : undefined;
        if (state?.type !== 'anthropic.redacted_thinking') throw new FidelityError([{ path: '$.input', feature: 'foreign redacted thinking state', fidelity: 'unsupported' }]);
        (block as Record<string, unknown>).data = state.data;
        continue;
      }
      if (block.type !== 'thinking' || typeof block.signature !== 'string') continue;
      const state = publicThinkingState(block.signature);
      if (state === undefined) continue;
      if (state.type !== `${origin}.thinking`) throw new FidelityError([{ path: '$.input', feature: 'foreign signed reasoning state', fidelity: 'unsupported' }]);
      (block as Record<string, unknown>).signature = state.signature;
    }
  }
}

// Credit matches prompt fields exactly. These native transforms must not
// silently change a credited retry, even when ordinary best effort permits
// them; model substitution and maximum resolution remain independent.
function assertFallbackCreditFieldsKept(original: JsonObject, preserved: JsonObject): void {
  if (original.fallback_credit_token === undefined || original.fallback_credit_token === null) return;
  const changed = ['thinking', 'output_config', 'system', 'messages'].filter((key) => (
    Object.hasOwn(original, key) !== Object.hasOwn(preserved, key)
    || (Object.hasOwn(original, key) && canonicalStringify(original[key]) !== canonicalStringify(preserved[key]))
  ));
  if (changed.length > 0) throw new FidelityError(changed.map((key) => ({
    path: `$.${key}`, feature: 'native rewrite changes a fallback-credit matched field', fidelity: 'unsupported' as const,
  })), 'request');
}

function preservedMaximum(wire: JsonObject, model: string, ceiling?: number): number {
  const thinkingBudget = preservedThinkingBudget(wire);
  return resolveAnthropicMaxOutputTokens({
    model,
    ...(ceiling === undefined ? {} : { ceiling }),
    ...(thinkingBudget === undefined ? {} : { thinkingBudget }),
  });
}

// A model with only a manual thinking budget 400s on adaptive thinking and on
// `output_config.effort`, so the preserved body carries the budget the
// canonical encoder sends instead: the stated effort's tier, or Anthropic's
// default for adaptive thinking that names none, capped under a stated
// maximum. The analysis already refused a request no tier fits.
const isToolResultBlock = (block: unknown): boolean => (block as NativeObject | null)?.type === 'tool_result';
const isBlankTextBlock = (block: unknown): boolean => {
  const candidate = block as NativeObject | null;
  return candidate?.type === 'text' && typeof candidate.text === 'string' && candidate.text.trim() === '';
};

// A model without mid-conversation `system` turns 400s on one, so the
// preserved body places it exactly as the canonical encoder does: a leading
// one joins `system`, a later one becomes text in the adjacent user turn after
// any tool results that turn opens with, and a trailing assistant prefill
// sends it back to `system`. The analysis reports the hoist.
function withHoistedInstructions(wire: JsonObject, messagesWire: AnthropicMessagesWire | undefined): JsonObject {
  const messages = wire.messages;
  if (!Array.isArray(messages) || !messages.some((message) => (message as NativeObject).role === 'system')
    || messagesWireSupport(messagesWire, 'midConversationSystem', '$.input') === 'accepted') return wire;
  const systemBlocks = (content: unknown): unknown[] => typeof content === 'string'
    ? (content === '' ? [] : [{ type: 'text', text: content }])
    : [...(content as unknown[])];
  const userBlocks = (content: unknown): unknown[] => typeof content === 'string' ? [{ type: 'text', text: content }] : [...(content as unknown[])];
  const system = wire.system === undefined || wire.system === null ? [] : systemBlocks(wire.system);
  let systemChanged = false;
  const output: NativeObject[] = [];
  let started = false;
  let pending: unknown[] = [];
  const openUserTurn = (): unknown[] | undefined => {
    const last = output.at(-1);
    if (last?.role !== 'user') return undefined;
    if (!Array.isArray(last.content)) last.content = userBlocks(last.content);
    return last.content as unknown[];
  };
  const appendUser = (blocks: unknown[]): void => {
    if (pending.length > 0 && !blocks.every(isToolResultBlock)) {
      blocks = [...pending, ...blocks];
      pending = [];
    }
    const prior = openUserTurn();
    if (prior !== undefined) prior.push(...blocks);
    else output.push({ role: 'user', content: blocks });
  };
  for (const message of messages as NativeObject[]) {
    if (message.role === 'system') {
      const parts = systemBlocks(message.content);
      if (started) pending.push(...parts.filter((part) => !isBlankTextBlock(part)));
      else {
        system.push(...parts);
        systemChanged = true;
      }
      continue;
    }
    started = true;
    if (message.role === 'assistant') {
      const prior = pending.length > 0 ? openUserTurn() : undefined;
      if (prior !== undefined) {
        prior.push(...pending);
        pending = [];
      }
      output.push(message);
      continue;
    }
    if (pending.length === 0 && output.at(-1)?.role !== 'user') {
      output.push({ ...message });
      continue;
    }
    // The canonical encoder takes a user turn as runs of ordinary blocks
    // between its tool results, so a hoist lands after the leading results.
    let run: unknown[] = [];
    for (const block of userBlocks(message.content)) {
      if (!isToolResultBlock(block)) {
        run.push(block);
        continue;
      }
      if (run.length > 0) appendUser(run);
      run = [];
      appendUser([block]);
    }
    if (run.length > 0) appendUser(run);
  }
  if (pending.length > 0) {
    const last = openUserTurn();
    if (last !== undefined) last.push(...pending);
    else {
      system.push(...pending);
      systemChanged = true;
    }
  }
  const entries = Object.entries(wire).flatMap(([key, value]): [string, unknown][] => {
    if (key === 'messages') return [[key, output]];
    if (key === 'system') return systemChanged ? [[key, system]] : [[key, value]];
    return [[key, value]];
  });
  if (systemChanged && !Object.hasOwn(wire, 'system')) entries.unshift(['system', system]);
  return Object.fromEntries(entries) as JsonObject;
}

function withOmittedReasoning(wire: JsonObject, messagesWire: AnthropicMessagesWire | undefined): JsonObject {
  if (messagesWire?.omittedReasoning !== 'adaptive' || Object.hasOwn(wire, 'thinking')) return wire;
  return { ...wire, thinking: { type: 'adaptive' } } as JsonObject;
}

// A host that refuses a thinking budget beside an output effort gets adaptive
// thinking at that effort; the analysis reports the dropped budget.
function withAdaptiveForRefusedPair(wire: JsonObject, messagesWire: AnthropicMessagesWire | undefined): JsonObject {
  const thinking = wire.thinking as NativeObject | undefined;
  const effort = (wire.output_config as NativeObject | undefined)?.effort;
  if (messagesWire?.budgetWithEffort !== 'refused' || thinking?.type !== 'enabled' || effort === undefined || effort === null) return wire;
  const { budget_tokens: _budget, ...rest } = thinking;
  return { ...wire, thinking: { ...rest, type: 'adaptive' } } as JsonObject;
}

function withManualThinking(wire: JsonObject, model: string, messagesWire: AnthropicMessagesWire | undefined): JsonObject {
  const thinking = wire.thinking as NativeObject | undefined;
  const outputConfig = wire.output_config as NativeObject | undefined;
  const effort = outputConfig?.effort;
  const adaptiveRequested = thinking?.type === 'adaptive';
  const effortOnlyRequested = thinking === undefined && typeof effort === 'string';
  if (!adaptiveRequested && !effortOnlyRequested) return wire;
  if (messagesWireSupport(messagesWire, 'thinkingBlock', '$.reasoning') === 'absent') return wire;
  const adaptive = adaptiveRequested && messagesWireSupport(messagesWire, 'adaptiveThinking', '$.reasoning') === 'absent';
  const effortOnly = effortOnlyRequested && messagesWireSupport(messagesWire, 'outputEffort', '$.reasoning') === 'absent';
  if (!adaptive && !effortOnly) return wire;
  const tier = adaptiveManualBudgetTier(String(effort ?? ADAPTIVE_DEFAULT_EFFORT), adaptive && typeof effort === 'string' && messagesWireSupport(messagesWire, 'outputEffort', '$.reasoning') === 'accepted');
  const budget = tier === undefined ? undefined : cappedManualBudget(tier, typeof wire.max_tokens === 'number' ? wire.max_tokens : undefined);
  if (budget === undefined) throw new FidelityError([{ path: '$.reasoning', feature: `manual thinking budget on "${model}"`, fidelity: 'unsupported' }]);
  const manual = { type: 'enabled', budget_tokens: budget, ...(thinking !== undefined && 'display' in thinking ? { display: thinking.display } : {}) } as JsonObject;
  const { effort: _effort, ...config } = outputConfig ?? {};
  const keptConfig = messagesWireSupport(messagesWire, 'outputEffort', '$.reasoning') === 'accepted' ? outputConfig : config;
  const entries = Object.entries(wire).flatMap(([key, value]): [string, unknown][] => {
    if (key === 'thinking') return [[key, manual]];
    if (key === 'output_config') return keptConfig !== undefined && Object.keys(keptConfig).length > 0 ? [[key, keptConfig]] : [];
    return [[key, value]];
  });
  if (thinking === undefined) entries.push(['thinking', manual]);
  return Object.fromEntries(entries) as JsonObject;
}

function preservedThinkingBudget(wire: JsonObject): number | undefined {
  const thinking = wire.thinking;
  if (typeof thinking !== 'object' || thinking === null || Array.isArray(thinking)) return undefined;
  const budget = (thinking as NativeObject).budget_tokens;
  return (thinking as NativeObject).type === 'enabled' && typeof budget === 'number' ? budget : undefined;
}

function bad(message: string): never {
  throw new WireParseError(message);
}

function object(value: unknown, path: string): NativeObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) bad(`${path}: expected an object`);
  return value as NativeObject;
}

function string(value: unknown, path: string): string {
  if (typeof value !== 'string') bad(`${path}: expected a string`);
  return value;
}

function finiteJson(value: unknown, path: string): JsonObject {
  try {
    const json = canonicalJson(value);
    if (typeof json !== 'object' || json === null || Array.isArray(json)) bad(`${path}: expected a JSON object`);
    return json as JsonObject;
  } catch (error) {
    if (error instanceof WireParseError) throw error;
    return bad(`${path}: expected finite JSON`);
  }
}

function onlyKeys(value: NativeObject, path: string, keys: readonly string[]): void {
  const unexpected = Object.keys(value).find((key) => !keys.includes(key));
  if (unexpected !== undefined) bad(`${path}.${unexpected}: parameter is not installed on this gateway`);
}

function fallbackRequestKeys(value: NativeObject, path: string, keys: readonly string[]): void {
  // These native fields can contain opaque credit material. Even an unexpected
  // key is caller data, so diagnostics identify only the fixed schema path.
  if (Object.keys(value).some((key) => !keys.includes(key))) bad(`${path}: unexpected parameter`);
}

function fallbackNumber(value: unknown, path: string, minimum: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) bad(`${path}: expected a finite number >= ${minimum}`);
}

function fallbackChoice(value: unknown, path: string, choices: readonly string[]): void {
  if (value !== undefined && value !== null && (typeof value !== 'string' || !choices.includes(value))) bad(`${path}: expected ${choices.join(', ')} or null`);
}

function fallbackThinking(value: unknown, path: string): void {
  if (value === undefined || value === null) return;
  const thinking = object(value, path);
  if (thinking.type === 'disabled' || thinking.type === 'between_tools') {
    fallbackRequestKeys(thinking, path, ['type']);
    return;
  }
  if (thinking.type !== 'enabled' && thinking.type !== 'adaptive') bad(`${path}.type: expected enabled, adaptive, disabled, or between_tools`);
  fallbackRequestKeys(thinking, path, thinking.type === 'enabled' ? ['type', 'budget_tokens', 'display', 'block_binding'] : ['type', 'display', 'block_binding']);
  if (thinking.type === 'enabled') fallbackNumber(thinking.budget_tokens, `${path}.budget_tokens`, 1024);
  fallbackChoice(thinking.display, `${path}.display`, ['summarized', 'omitted', 'updates']);
  if (thinking.block_binding !== undefined && thinking.block_binding !== null) {
    const binding = object(thinking.block_binding, `${path}.block_binding`);
    fallbackRequestKeys(binding, `${path}.block_binding`, ['prefix_mismatch_behavior']);
    fallbackChoice(binding.prefix_mismatch_behavior, `${path}.block_binding.prefix_mismatch_behavior`, ['error', 'drop_block']);
  }
}

function fallbackOutputConfig(value: unknown, path: string): void {
  if (value === undefined || value === null) return;
  const output = object(value, path);
  fallbackRequestKeys(output, path, ['effort', 'format', 'task_budget']);
  fallbackChoice(output.effort, `${path}.effort`, ['low', 'medium', 'high', 'xhigh', 'max']);
  if (output.format !== undefined && output.format !== null) {
    const format = object(output.format, `${path}.format`);
    fallbackRequestKeys(format, `${path}.format`, ['type', 'schema']);
    if (format.type !== 'json_schema') bad(`${path}.format.type: expected json_schema`);
    object(format.schema, `${path}.format.schema`);
  }
  if (output.task_budget !== undefined && output.task_budget !== null) {
    const budget = object(output.task_budget, `${path}.task_budget`);
    fallbackRequestKeys(budget, `${path}.task_budget`, ['type', 'total', 'remaining']);
    if (budget.type !== 'tokens') bad(`${path}.task_budget.type: expected tokens`);
    fallbackNumber(budget.total, `${path}.task_budget.total`, 1024);
    if (budget.remaining !== undefined && budget.remaining !== null) fallbackNumber(budget.remaining, `${path}.task_budget.remaining`, 0);
  }
}

/** Lexical validation only; target permissions and effective model limits are separate authority. */
function validatePreservedFallbackRequest(raw: NativeObject, headers: CompiledAnthropicRequestHeaders): void {
  const fallbacks = raw.fallbacks;
  const activeFallbacks = fallbacks !== undefined && fallbacks !== null;
  if (activeFallbacks && fallbacks !== 'default') {
    if (!Array.isArray(fallbacks) || fallbacks.length > 3) bad('$.fallbacks: expected default or an array of at most three entries');
    const models = new Set<string>();
    fallbacks.forEach((value, index) => {
      const path = `$.fallbacks[${index}]`;
      const entry = object(value, path);
      fallbackRequestKeys(entry, path, ['model', 'max_tokens', 'output_config', 'speed', 'thinking']);
      const model = string(entry.model, `${path}.model`);
      if (model === '') bad(`${path}.model: expected a non-empty string`);
      if (models.has(model)) bad(`${path}.model: duplicate model identifier`);
      models.add(model);
      if (entry.max_tokens !== undefined && entry.max_tokens !== null) fallbackNumber(entry.max_tokens, `${path}.max_tokens`, 0);
      fallbackChoice(entry.speed, `${path}.speed`, ['standard', 'fast']);
      fallbackThinking(entry.thinking, `${path}.thinking`);
      fallbackOutputConfig(entry.output_config, `${path}.output_config`);
    });
  }
  const betas = headers.betas ?? [];
  if (activeFallbacks) {
    const fallbackBetas = betas.filter((beta) => beta.startsWith('server-side-fallback-'));
    if (fallbackBetas.some((beta) => beta !== 'server-side-fallback-2026-06-01' && beta !== 'server-side-fallback-2026-07-01')) bad('$.headers.anthropic-beta: unsupported server-side fallback date');
    if (fallbacks === 'default' && fallbackBetas.includes('server-side-fallback-2026-06-01') && !fallbackBetas.includes('server-side-fallback-2026-07-01')) bad('$.headers.anthropic-beta: default fallback requires the July date when a fallback date is supplied');
  }
  const credit = raw.fallback_credit_token;
  if (credit === undefined || credit === null) return;
  if (activeFallbacks) bad('$.fallback_credit_token: cannot combine with active fallbacks');
  if (typeof credit === 'string') return;
  const token = object(credit, '$.fallback_credit_token');
  fallbackRequestKeys(token, '$.fallback_credit_token', ['token', 'mode']);
  if (typeof token.token !== 'string' || token.token.length < 1 || token.token.length > 2048) bad('$.fallback_credit_token.token: expected a string of length 1..2048');
  if (token.mode !== undefined && token.mode !== 'strict' && token.mode !== 'best_effort') bad('$.fallback_credit_token.mode: expected strict or best_effort');
  if (betas.some((beta) => beta.startsWith('fallback-credit-')) && !betas.includes('fallback-credit-2026-07-01')) bad('$.headers.anthropic-beta: object fallback credit requires the July date when a credit date is supplied');
}

function cacheControl(value: unknown, path: string): PromptCacheBreakpoint | undefined {
  if (value === undefined) return undefined;
  const control = object(value, path);
  onlyKeys(control, path, ['type', 'ttl']);
  if (control.type !== 'ephemeral') bad(`${path}.type: expected "ephemeral"`);
  if (control.ttl !== undefined && typeof control.ttl !== 'string') bad(`${path}.ttl: expected a string`);
  return { type: 'prompt_cache_breakpoint', ...(control.ttl === undefined ? {} : { ttl: control.ttl }) };
}

// JSON schemas and tool arguments are application data, not Anthropic
// transport controls. A schema property named cache_control must remain
// valid while v1 rejects actual protocol cache-control carriers.
function cacheControlPaths(value: unknown, path: string): string[] {
  if (Array.isArray(value)) return value.flatMap((entry, index) => cacheControlPaths(entry, `${path}[${index}]`));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) => {
    if (key === 'cache_control') return [`${path}.cache_control`];
    return key === 'input_schema' || key === 'input' ? [] : cacheControlPaths(entry, `${path}.${key}`);
  });
}

// Named target admission examines only native cache carriers. JSON output
// schemas, tool arguments and metadata remain application data.
function containsNativeCacheCarrier(raw: JsonObject): boolean {
  const block = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const entry = value as JsonObject;
    if (Object.hasOwn(entry, 'cache_control')) return true;
    return entry.type === 'tool_result' && Array.isArray(entry.content) && entry.content.some(block);
  };
  return (Array.isArray(raw.tools) && raw.tools.some(block))
    || (Array.isArray(raw.system) && raw.system.some(block))
    || (Array.isArray(raw.messages) && raw.messages.some((message) => {
      if (typeof message !== 'object' || message === null || Array.isArray(message)) return false;
      const content = (message as JsonObject).content;
      return Array.isArray(content) && content.some(block);
    }));
}

function rejectV1CacheControls(raw: NativeObject): void {
  if (cacheControlPaths(raw, '$').length > 0) bad('Anthropic provider parameters are not installed on this gateway');
}

// A `file` source is a file uploaded through Anthropic's Files API, by the ID
// it issued: an Anthropic-owned reference, which admission binds to the one
// Anthropic account the route reaches before anything is sent.
function nativeSource(value: unknown, path: string): BinarySource {
  const source = object(value, path);
  if (source.type === 'url') {
    onlyKeys(source, path, ['type', 'url']);
    return { type: 'url', url: string(source.url, `${path}.url`) };
  }
  if (source.type === 'base64') {
    onlyKeys(source, path, ['type', 'media_type', 'data']);
    return { type: 'base64', mediaType: string(source.media_type, `${path}.media_type`), data: string(source.data, `${path}.data`) };
  }
  if (source.type === 'file') {
    onlyKeys(source, path, ['type', 'file_id']);
    const fileId = string(source.file_id, `${path}.file_id`);
    if (fileId === '') bad(`${path}.file_id: expected a non-empty string`);
    return { type: 'file_id', fileId, provider: 'anthropic' };
  }
  bad(`${path}: expected { type:"url", url }, { type:"base64", media_type, data } or { type:"file", file_id }`);
}

// A plain-text document is UTF-8 text: canonically, that file's bytes.
function nativeDocumentSource(value: unknown, path: string): BinarySource {
  const source = object(value, path);
  if (source.type !== 'text') return nativeSource(source, path);
  onlyKeys(source, path, ['type', 'media_type', 'data']);
  if (source.media_type !== 'text/plain') bad(`${path}.media_type: expected "text/plain"`);
  return { type: 'base64', mediaType: 'text/plain', data: base64FromUtf8(string(source.data, `${path}.data`)) };
}

// A document's `context` and `citations` switch have no canonical field, so
// they ride the part for the Anthropic encoder to send back; other encoders
// send the context as text and refuse citations.
function documentFields(block: NativeObject, path: string): JsonObject {
  const fields: Record<string, JsonObject[string]> = {};
  if (block.context !== undefined && block.context !== null) fields.context = string(block.context, `${path}.context`);
  if (block.citations !== undefined && block.citations !== null) {
    const citations = object(block.citations, `${path}.citations`);
    onlyKeys(citations, `${path}.citations`, ['enabled']);
    if (citations.enabled !== undefined && typeof citations.enabled !== 'boolean') bad(`${path}.citations.enabled: expected a boolean`);
    fields.citations = citations.enabled === undefined ? {} : { enabled: citations.enabled };
  }
  return fields;
}

function withFields<T extends InputContentPart>(part: T, fields: JsonObject): T {
  return Object.keys(fields).length === 0 ? part : { ...part, extensions: { 'anthropic.messages': fields } };
}

// A `content` source document is its blocks in order: each text block a
// plain-text file under the document's title, each image block an image. Every
// part records its place, and the first the document's own fields, so the
// Anthropic encoder can send the one document back.
function contentDocumentParts(source: NativeObject, path: string, title: string | undefined, fields: JsonObject, breakpoint: PromptCacheBreakpoint | undefined): InputContentPart[] {
  onlyKeys(source, path, ['type', 'content']);
  const content = source.content;
  if (typeof content !== 'string' && (!Array.isArray(content) || content.length === 0)) bad(`${path}.content: expected a string or a non-empty array of text and image blocks`);
  const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  return blocks.map((entry, index): InputContentPart => {
    const blockPath = typeof content === 'string' ? `${path}.content` : `${path}.content[${index}]`;
    const block = object(entry, blockPath);
    const place: JsonObject = { block: index, blocks: blocks.length, ...(typeof content === 'string' ? { text: true } : {}) };
    const extension = { contentSource: place, ...(index === 0 ? { ...fields, ...(title === undefined ? {} : { title }) } : {}) };
    const marker = breakpoint !== undefined && index === blocks.length - 1 ? { promptCacheBreakpoint: breakpoint } : {};
    if (block.type === 'text') {
      onlyKeys(block, blockPath, ['type', 'text']);
      const data = base64FromUtf8(string(block.text, `${blockPath}.text`));
      return withFields({ type: 'input_file', source: { type: 'base64', mediaType: 'text/plain', data }, ...(title === undefined ? {} : { filename: title }), ...marker }, extension);
    }
    if (block.type === 'image') {
      onlyKeys(block, blockPath, ['type', 'source']);
      return withFields({ type: 'input_image', source: nativeSource(block.source, `${blockPath}.source`), ...marker }, extension);
    }
    bad(`${blockPath}: expected a text or image block`);
  });
}

// `cache_control` is admitted wherever Anthropic's public Messages API takes
// it: tools, system and user text, user images, tool results and their text
// blocks, and assistant text and tool_use blocks; never thinking blocks. A
// native lane sends the caller's own body, so a breakpoint with no canonical
// carrier still reaches the provider exactly; a cross-dialect lane drops every
// breakpoint under its reviewed degradation.
function userParts(block: NativeObject, path: string): InputContentPart[] {
  if (block.type === 'text') {
    onlyKeys(block, path, ['type', 'text', 'cache_control']);
    const breakpoint = cacheControl(block.cache_control, `${path}.cache_control`);
    return [{ type: 'input_text', text: string(block.text, `${path}.text`), ...(breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint }) }];
  }
  if (block.type === 'image') {
    onlyKeys(block, path, ['type', 'source', 'cache_control']);
    const breakpoint = cacheControl(block.cache_control, `${path}.cache_control`);
    const marker = breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint };
    return [{ type: 'input_image', source: nativeSource(block.source, `${path}.source`), ...marker }];
  }
  if (block.type === 'document') {
    onlyKeys(block, path, ['type', 'source', 'title', 'context', 'citations', 'cache_control']);
    const breakpoint = cacheControl(block.cache_control, `${path}.cache_control`);
    const marker = breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint };
    const title = block.title === undefined || block.title === null ? undefined : string(block.title, `${path}.title`);
    const fields = documentFields(block, path);
    const raw = object(block.source, `${path}.source`);
    if (raw.type === 'content') return contentDocumentParts(raw, `${path}.source`, title, fields, breakpoint);
    const source = nativeDocumentSource(raw, `${path}.source`);
    // Anthropic URL documents are PDFs; naming the type keeps them file input
    // rather than bytes of unknown type. An uploaded document is named one
    // the same way: the Messages wire carries no type beside its ID.
    return [withFields({
      type: 'input_file', source: source.type === 'url' || source.type === 'file_id' ? { ...source, mediaType: 'application/pdf' } : source,
      ...(title === undefined ? {} : { filename: title }), ...marker,
    }, fields)];
  }
  bad(`${path}: unsupported user content block type "${String(block.type)}"`);
}

function toolResultContent(value: unknown, path: string): string | readonly InputContentPart[] {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) bad(`${path}: expected a string or an array of content blocks`);
  const typed = value.some((entry) => typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    && ((entry as NativeObject).type === 'image' || (entry as NativeObject).type === 'document'));
  if (!typed) {
    return value.map((entry, index) => {
      const block = object(entry, `${path}[${index}]`);
      onlyKeys(block, `${path}[${index}]`, ['type', 'text', 'cache_control']);
      cacheControl(block.cache_control, `${path}[${index}].cache_control`);
      if (block.type !== 'text') bad(`${path}[${index}]: expected a text block`);
      return string(block.text, `${path}[${index}].text`);
    }).join('');
  }
  return value.flatMap((entry, index) => userParts(object(entry, `${path}[${index}]`), `${path}[${index}]`));
}

function systemItems(value: unknown, path: string): InputItem[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value === '' ? [] : [{ type: 'message', role: 'system', content: value }];
  if (!Array.isArray(value)) bad(`${path}: expected a string or an array of text blocks`);
  return value.map((entry, index) => {
    const block = object(entry, `${path}[${index}]`);
    onlyKeys(block, `${path}[${index}]`, ['type', 'text', 'cache_control']);
    const breakpoint = cacheControl(block.cache_control, `${path}[${index}].cache_control`);
    if (block.type !== 'text') bad(`${path}[${index}]: expected a text block`);
    const text = string(block.text, `${path}[${index}].text`);
    return {
      type: 'message',
      role: 'system',
      content: breakpoint === undefined ? text : [{ type: 'input_text', text, promptCacheBreakpoint: breakpoint }],
    };
  });
}

function userItems(content: unknown, path: string): InputItem[] {
  if (typeof content === 'string') return [{ type: 'message', role: 'user', content }];
  if (!Array.isArray(content)) bad(`${path}: expected a string or an array of content blocks`);
  const output: InputItem[] = [];
  let parts: InputContentPart[] = [];
  const flush = (): void => {
    if (parts.length > 0) {
      output.push({ type: 'message', role: 'user', content: parts });
      parts = [];
    }
  };
  content.forEach((entry, index) => {
    const block = object(entry, `${path}[${index}]`);
    if (block.type !== 'tool_result') {
      parts.push(...userParts(block, `${path}[${index}]`));
      return;
    }
    onlyKeys(block, `${path}[${index}]`, ['type', 'tool_use_id', 'content', 'is_error', 'cache_control']);
    cacheControl(block.cache_control, `${path}[${index}].cache_control`);
    flush();
    const callId = string(block.tool_use_id, `${path}[${index}].tool_use_id`);
    if (block.is_error !== undefined && typeof block.is_error !== 'boolean') bad(`${path}[${index}].is_error: expected a boolean`);
    output.push({
      type: 'function_call_output', callId, output: toolResultContent(block.content, `${path}[${index}].content`),
      ...(block.is_error === undefined ? {} : { isError: block.is_error }),
    });
  });
  flush();
  return output;
}

function assistantItems(content: unknown, path: string, ids: ReturnType<typeof createCanonicalIdGenerator>): (InputItem | undefined)[] {
  const assistantMessageId = ids.next('message');
  if (typeof content === 'string') {
    return [{ type: 'message', role: 'assistant', assistantMessageId, content: [{ type: 'output_text', text: content, annotations: [] }] }];
  }
  if (!Array.isArray(content)) bad(`${path}: expected a string or an array of content blocks`);
  const signed = content.some((entry) => (entry?.type === 'thinking' && entry.signature) || entry?.type === 'redacted_thinking');
  const searches = new AnthropicSearches('history', signed);
  const hasSearch = content.some((entry) => (entry as NativeObject | null)?.type === 'web_search_tool_result');
  const items = content.map((entry, index): InputItem | undefined => {
    const block = object(entry, `${path}[${index}]`);
    const itemId = ids.next('item');
    if ((block.type === 'server_tool_use' && block.name === 'web_search') || block.type === 'web_search_tool_result') {
      const at = `${path}[${index}]`;
      onlyKeys(block, at, block.type === 'server_tool_use'
        ? ['type', 'id', 'name', 'input', 'caller', 'cache_control']
        : ['type', 'tool_use_id', 'content', 'caller', 'cache_control']);
      cacheControl(block.cache_control, `${at}.cache_control`);
      if (block.caller !== undefined && object(block.caller, `${at}.caller`).type !== 'direct') bad(`${at}: only direct web search is supported`);
      // Collapsing a non-adjacent pair into one item would reorder the signed prefix.
      if (signed && block.type === 'web_search_tool_result' && content[index - 1]?.id !== block.tool_use_id) {
        bad(`${at}: signed web search history requires adjacent calls and results`);
      }
      try {
        if (block.type === 'web_search_tool_result') return searches.result(block, assistantMessageId);
        searches.capture(block);
        // Keep the original block indices for signed thinking slots.
        return undefined;
      } catch { bad(`${at}: invalid web search history`); }
    }
    if (block.type === 'text') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'text', 'citations', 'cache_control']);
      cacheControl(block.cache_control, `${path}[${index}].cache_control`);
      // Only a search replay takes visible URLs out of native citations.
      const text = string(block.text, `${path}[${index}].text`);
      if (block.citations !== undefined && block.citations !== null && !Array.isArray(block.citations)) bad(`${path}[${index}].citations: expected an array`);
      const annotations = Array.isArray(block.citations)
        ? block.citations.map((citation, citationIndex) => {
          const at = `${path}[${index}].citations[${citationIndex}]`;
          try {
            // A native citation can be replayed as-is. Translated Messages
            // carry an empty handle, which is only a public URL annotation.
            const original = signed && typeof citation?.encrypted_index === 'string' && citation.encrypted_index !== '';
            return citationAnnotation(finiteJson(citation, at), text, hasSearch && !original);
          }
          catch { bad(`${at}: invalid citation`); }
        })
        : [];
      return { type: 'message', id: itemId, idSource: 'router', role: 'assistant', assistantMessageId, content: [{ type: 'output_text', text, annotations }] };
    }
    if (block.type === 'thinking') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'thinking', 'signature']);
      const thinking = string(block.thinking, `${path}[${index}].thinking`);
      if (block.signature !== undefined && typeof block.signature !== 'string') bad(`${path}[${index}].signature: expected a string`);
      // shared/tool-call-signature.ts: an empty signature is ABSENT, so a
      // client echoing the `signature: ""` placeholder does not mint replay custody.
      const signature = normalizeToolCallSignature(block.signature);
      const state = signature === undefined ? undefined : publicThinkingState(signature);
      return {
        type: 'reasoning', id: itemId, idSource: 'router', assistantMessageId, content: [{ type: 'reasoning_text', text: thinking }], summary: [],
        ...(state === undefined ? {} : { providerState: [state] }),
      };
    }
    if (block.type === 'redacted_thinking') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'data']);
      return {
        type: 'reasoning', id: itemId, idSource: 'router', assistantMessageId, content: [], summary: [],
        providerState: [publicRedactedThinkingState(string(block.data, `${path}[${index}].data`))],
      };
    }
    if (block.type === 'tool_use') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'id', 'name', 'input', 'signature', 'cache_control', 'caller', 'toolset_name']);
      if (block.caller !== undefined) {
        const caller = object(block.caller, `${path}[${index}].caller`);
        onlyKeys(caller, `${path}[${index}].caller`, ['type']);
        if (caller.type !== 'direct') bad(`${path}[${index}].caller: expected direct caller metadata`);
      }
      if (block.toolset_name !== undefined && block.toolset_name !== null) bad(`${path}[${index}].toolset_name: only null toolset metadata is admitted`);
      cacheControl(block.cache_control, `${path}[${index}].cache_control`);
      const callId = string(block.id, `${path}[${index}].id`);
      const name = string(block.name, `${path}[${index}].name`);
      // Messages carries an opaque Google tool-call signature in this native
      // `tool_use.signature` field.  It is the same normalized public carrier
      // used by the Messages stream projector, not an Anthropic reasoning
      // signature or a provider-selected interpretation of user input.
      const signature = normalizeToolCallSignature(block.signature);
      return {
        type: 'function_call', id: itemId, idSource: 'router', assistantMessageId, callId, callIdSource: 'provider', name,
        arguments: JSON.stringify(canonicalJson(block.input ?? {})),
        ...(signature === undefined ? {} : { providerState: [{ type: 'google.thought_signature', signature, encoding: 'base64' }] }),
      };
    }
    if (block.type === 'fallback') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'from', 'to', 'trigger']);
      for (const key of ['from', 'to']) {
        const endpoint = object(block[key], `${path}[${index}].${key}`);
        onlyKeys(endpoint, `${path}[${index}].${key}`, ['model']);
        const model = string(endpoint.model, `${path}[${index}].${key}.model`);
        if (model.length === 0) bad(`${path}[${index}].${key}.model: expected a nonempty string`);
      }
      // Replay parameters permit an optional object/null trigger; response
      // blocks have a distinct required typed trigger contract.
      if (block.trigger !== undefined && block.trigger !== null) object(block.trigger, `${path}[${index}].trigger`);
      return { type: 'opaque', id: itemId, idSource: 'router', assistantMessageId, dialect: 'anthropic.messages', nativeType: 'fallback', data: canonicalJson(block) as JsonObject };
    }
    bad(`${path}[${index}]: unsupported assistant content block type "${String(block.type)}"`);
  });
  try { searches.finish(); } catch { bad(`${path}: missing web search result`); }
  return items;
}

const COMPILED_NATIVE_KEYS = new Set([
  'model', 'system', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream',
  'stop_sequences', 'tools', 'tool_choice', 'thinking', 'output_config',
  'metadata', 'context_management',
]);

function optionalFinite(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) bad(`${path}: expected a finite number`);
  return value;
}

// Canonical tools have no carrier for eager_input_streaming or defer_loading,
// so only a preserved native body, which an Anthropic target receives
// verbatim, admits them.
function nativeTools(value: unknown, preserved: boolean): readonly ToolDefinition[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) bad('$.tools: expected an array');
  if (value.length === 0) return undefined;
  const tools = value.map((entry, index): ToolDefinition => {
    const tool = object(entry, `$.tools[${index}]`);
    if (tool.type === 'web_search_20250305' || tool.type === 'web_search_20260209' || tool.type === 'web_search_20260318') {
      const path = `$.tools[${index}]`;
      onlyKeys(tool, path, ['type', 'name', 'max_uses', 'allowed_domains', 'blocked_domains', 'cache_control']);
      cacheControl(tool.cache_control, `${path}.cache_control`);
      if (tool.name !== 'web_search') bad(`${path}.name: expected "web_search"`);
      const { type: _type, name: _name, cache_control: _cache, ...options } = tool;
      if (Object.keys(options).length === 0) return { type: 'web_search' };
      const search: ToolDefinition = { type: 'web_search', extensions: { 'anthropic.messages': finiteJson(options, path) } };
      if (!validAnthropicSearchOptions(search)) bad(`${path}: expected a positive max_uses and at most one non-empty domain list`);
      return search;
    }
    onlyKeys(tool, `$.tools[${index}]`, ['name', 'input_schema', 'description', 'strict', 'cache_control', ...(preserved ? ['eager_input_streaming', 'defer_loading'] : [])]);
    if (tool.eager_input_streaming !== undefined && typeof tool.eager_input_streaming !== 'boolean') bad(`$.tools[${index}].eager_input_streaming: expected a boolean`);
    if (tool.defer_loading !== undefined && typeof tool.defer_loading !== 'boolean') bad(`$.tools[${index}].defer_loading: expected a boolean`);
    cacheControl(tool.cache_control, `$.tools[${index}].cache_control`);
    const name = string(tool.name, `$.tools[${index}].name`);
    const schema = finiteJson(tool.input_schema, `$.tools[${index}].input_schema`);
    if (schema.type !== 'object') bad(`$.tools[${index}].input_schema.type: expected "object"`);
    if (tool.description !== undefined && typeof tool.description !== 'string') bad(`$.tools[${index}].description: expected a string`);
    if (tool.strict !== undefined && typeof tool.strict !== 'boolean') bad(`$.tools[${index}].strict: expected a boolean`);
    return {
      type: 'function', name, ...(tool.description === undefined ? {} : { description: tool.description }), parameters: schema,
      ...(tool.strict === undefined ? {} : { strict: tool.strict }),
    };
  });
  if (tools.some((tool) => tool.type === 'web_search') && tools.filter((tool) =>
    tool.type === 'web_search' || (tool.type === 'function' && tool.name === 'web_search')).length !== 1) {
    bad('$.tools: ambiguous web_search declaration');
  }
  return tools;
}

function nativeToolChoice(value: unknown, tools: readonly ToolDefinition[] | undefined): { readonly choice?: ToolChoice; readonly parallel?: boolean } {
  if (value === undefined) return {};
  const choice = object(value, '$.tool_choice');
  onlyKeys(choice, '$.tool_choice', choice.type === 'tool'
    ? ['type', 'name', 'disable_parallel_tool_use']
    : ['type', 'disable_parallel_tool_use']);
  const disable = choice.disable_parallel_tool_use;
  if (disable !== undefined && typeof disable !== 'boolean') bad('$.tool_choice.disable_parallel_tool_use: expected a boolean');
  const parallel = typeof disable === 'boolean' ? !disable : undefined;
  if (choice.type === 'auto') return { choice: 'auto', ...(parallel === undefined ? {} : { parallel }) };
  if (choice.type === 'none') return { choice: 'none', ...(parallel === undefined ? {} : { parallel }) };
  if (choice.type === 'any') return { choice: 'required', ...(parallel === undefined ? {} : { parallel }) };
  if (choice.type === 'tool') {
    const name = string(choice.name, '$.tool_choice.name');
    if (name === 'web_search' && tools?.some((tool) => tool.type === 'web_search')) {
      return { choice: { type: 'web_search' }, ...(parallel === undefined ? {} : { parallel }) };
    }
    if (!tools?.some((tool) => tool.type === 'function' && tool.name === name)) bad('$.tool_choice.name: must name a declared tool');
    return { choice: { type: 'function', name }, ...(parallel === undefined ? {} : { parallel }) };
  }
  bad('$.tool_choice.type: expected "auto", "none", "any", or "tool"');
}

function nativeOutputConfig(value: unknown): NativeObject | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) bad('$.output_config: expected an object');
  const output = value as NativeObject;
  if (Object.keys(output).some((key) => key !== 'effort' && key !== 'format')) {
    bad('Anthropic provider parameters are not installed on this gateway');
  }
  return output;
}

// Anthropic names no schema, but every cross-dialect json_schema carrier
// requires one, so the gateway uses the same default the public Chat
// decoder already applies to an unnamed schema.
const UNNAMED_STRUCTURED_OUTPUT = 'response';

function nativeOutputFormat(outputConfig: NativeObject | undefined): CanonicalResponseRequest['text'] | undefined {
  const value = outputConfig?.format;
  if (value === undefined) return undefined;
  const format = object(value, '$.output_config.format');
  onlyKeys(format, '$.output_config.format', ['type', 'schema']);
  if (format.type !== 'json_schema') bad('$.output_config.format.type: expected "json_schema"');
  const schema = finiteJson(format.schema, '$.output_config.format.schema');
  if (schema.type !== 'object') bad('$.output_config.format.schema.type: expected "object"');
  return { format: { type: 'json_schema', name: UNNAMED_STRUCTURED_OUTPUT, schema } };
}

interface NativeReasoning {
  readonly reasoning?: CanonicalResponseRequest['reasoning'];
  readonly providerOptions?: CanonicalResponseRequest['providerOptions'];
}

function nativeReasoning(thinking: unknown, outputConfig: NativeObject | undefined, betas?: readonly string[]): NativeReasoning {
  const effort = outputConfig?.effort;
  if (effort !== undefined && (typeof effort !== 'string' || !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort))) {
    bad('$.output_config.effort: expected a supported effort level');
  }
  const typedEffort = effort as ReasoningEffort | undefined;
  if (thinking === undefined) return typedEffort === undefined ? {} : { reasoning: { effort: typedEffort } };
  const raw = object(thinking, '$.thinking');
  const type = raw.type;
  if (type !== 'enabled' && type !== 'adaptive' && type !== 'disabled') bad('$.thinking.type: expected "enabled", "adaptive", or "disabled"');
  const nativeDisplay = raw.display;
  if (nativeDisplay === 'updates') {
    if (type === 'disabled') bad('$.thinking.display: "updates" requires adaptive or enabled thinking');
    if (!betas?.includes(THINKING_DISPLAY_UPDATES_BETA)) bad(`$.thinking.display: "updates" requires anthropic-beta: ${THINKING_DISPLAY_UPDATES_BETA}`);
  } else if (nativeDisplay !== undefined && nativeDisplay !== null && nativeDisplay !== 'summarized' && nativeDisplay !== 'omitted') {
    bad('$.thinking.display: expected "summarized", "omitted", "updates", or null');
  }
  // The canonical request retains the caller's choice to hide reasoning text.
  // The native envelope alone carries the beta-specific progress updates.
  const display = nativeDisplay === 'updates' ? 'omitted' : nativeDisplay;
  if (type !== 'enabled' && raw.budget_tokens !== undefined) bad(`$.thinking.budget_tokens: must be omitted when thinking.type is "${type}"`);
  const unknown = Object.keys(raw).filter((key) => !['type', 'budget_tokens', 'display'].includes(key));
  if (unknown.length > 0) bad(`$.thinking.${unknown[0]}: parameter is not installed on this gateway`);
  // `disabled` asks for no reasoning rather than for a level. It canonicalizes
  // to the effort every target codec already reads as "thinking off"; whether a
  // Group can state it is fidelity admission's call, not the grammar's.
  // Anthropic's output effort still governs text and tool calls with thinking
  // off, so it stays an Anthropic option instead of contradicting `none`.
  if (type === 'disabled') {
    return {
      reasoning: { effort: 'none', ...(display === undefined ? {} : { display }) },
      ...(typedEffort === undefined ? {} : { providerOptions: { anthropic: { outputConfig: { effort: typedEffort } } } }),
    };
  }
  if (type === 'enabled') {
    const budgetTokens = optionalFinite(raw.budget_tokens, '$.thinking.budget_tokens');
    if (budgetTokens === undefined) bad('$.thinking.budget_tokens: required finite number when thinking.type is "enabled"');
    // Beside a manual budget the output effort stays an Anthropic option, as
    // beside thinking off, rather than turning this native intent adaptive.
    return {
      reasoning: { mode: 'manual', budgetTokens, ...(display === undefined ? {} : { display }) },
      ...(typedEffort === undefined ? {} : { providerOptions: { anthropic: { outputConfig: { effort: typedEffort } } } }),
    };
  }
  return { reasoning: { mode: 'adaptive', ...(typedEffort === undefined ? {} : { effort: typedEffort }), ...(display === undefined ? {} : { display }) } };
}

function nativeMetadata(value: unknown): CanonicalResponseRequest['metadata'] | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const metadata = object(value, '$.metadata');
  const output: Record<string, string> = {};
  for (const [key, entry] of Object.entries(metadata)) output[key] = string(entry, `$.metadata.${key}`);
  return output;
}

function nativeContextManagement(value: unknown): CanonicalResponseRequest['contextManagement'] | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const context = object(value, '$.context_management');
  if (!Array.isArray(context.edits)) bad('$.context_management.edits: expected an array');
  return context.edits.map((entry, index) => finiteJson(entry, `$.context_management.edits[${index}]`));
}

/** Decode the native Messages history directly; no Chat-shaped content bridge. */
export function decodeCompiledAnthropicRequest(body: unknown, association?: NativeRequestAssociation, headers?: Headers, secrets?: SensitiveValueRegistry): CanonicalResponseRequest {
  assertWireRequestBounds(body);
  const raw = object(body, '$');
  // Same-native associations preserve reviewed opaque body extras verbatim.
  // Cross-dialect canonicalization revalidates the retained original body
  // immediately before it discards that preservation capability.
  if (association === undefined) {
    for (const key of Object.keys(raw)) if (!COMPILED_NATIVE_KEYS.has(key)) bad('Anthropic provider parameters are not installed on this gateway');
    rejectV1CacheControls(raw);
  }
  const mcpServers = decodeMcpServers(raw.mcp_servers, secrets);
  const model = raw.model;
  if (typeof model !== 'string' || model === '') bad('$.model: expected a non-empty string');
  const rawMessages = raw.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) bad('$.messages: expected a non-empty array');
  const ids = createCanonicalIdGenerator();
  const input: InputItem[] = [...systemItems(raw.system, '$.system')];
  const reasoningSlots: NativeRequestBodyState['reasoningSlots'][number][] = [];
  rawMessages.forEach((entry, index) => {
    const message = object(entry, `$.messages[${index}]`);
    onlyKeys(message, `$.messages[${index}]`, ['role', 'content', ...(association === undefined ? [] : ['output_config'])]);
    if (message.output_config !== undefined) {
      const path = `$.messages[${index}].output_config`;
      if (message.role !== 'system') bad(`${path}: only system messages carry per-message effort`);
      const config = object(message.output_config, path);
      onlyKeys(config, path, ['effort']);
      if (typeof config.effort !== 'string' || !['low', 'medium', 'high', 'xhigh', 'max'].includes(config.effort)) bad(`${path}.effort: expected a supported effort level`);
    }
    if (message.role === 'user') input.push(...userItems(message.content, `$.messages[${index}].content`));
    else if (message.role === 'assistant') {
      const items = assistantItems(message.content, `$.messages[${index}].content`, ids);
      items.forEach((item, block) => {
        if (item === undefined) return;
        if (item.type === 'reasoning') reasoningSlots.push({ id: item.id!, message: index, block });
        input.push(item);
      });
    }
    // A mid-conversation instruction keeps its history position here. Only a
    // cross-dialect target without positional instructions hoists it, and that
    // hoist is a reported degradation, never a silent codec rewrite.
    else if (message.role === 'system') input.push(...systemItems(message.content, `$.messages[${index}].content`));
    else bad(`$.messages[${index}].role: expected "user", "assistant", or "system"`);
  });
  const stop = raw.stop_sequences;
  if (stop !== undefined && (!Array.isArray(stop) || !stop.every((entry) => typeof entry === 'string'))) bad('$.stop_sequences: expected an array of strings');
  const tools = nativeTools(raw.tools, association !== undefined);
  const tool = nativeToolChoice(raw.tool_choice, tools);
  const outputConfig = nativeOutputConfig(raw.output_config);
  const admittedHeaders: CompiledAnthropicRequestHeaders = association === undefined ? {} : compiledHeaders(headers);
  const { reasoning, providerOptions: reasoningOptions } = nativeReasoning(raw.thinking, outputConfig, admittedHeaders.betas);
  const providerOptions = mcpServers === undefined ? reasoningOptions : {
    ...reasoningOptions, anthropic: { ...reasoningOptions?.anthropic, mcpServers },
  };
  const text = nativeOutputFormat(outputConfig);
  const temperature = optionalFinite(raw.temperature, '$.temperature');
  const topP = optionalFinite(raw.top_p, '$.top_p');
  const maxOutputTokens = optionalFinite(raw.max_tokens, '$.max_tokens');
  const metadata = nativeMetadata(raw.metadata);
  const contextManagement = nativeContextManagement(raw.context_management);
  if (raw.stream !== undefined && typeof raw.stream !== 'boolean') bad('$.stream: expected a boolean');
  const request: CanonicalResponseRequest = {
    model, input,
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(raw.stream === true ? { stream: true } : {}),
    ...(stop === undefined ? {} : { stop }),
    ...(tools === undefined ? {} : { tools }),
    ...(tool.choice === undefined ? {} : { toolChoice: tool.choice }),
    ...(tool.parallel === undefined ? {} : { parallelToolCalls: tool.parallel }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(text === undefined ? {} : { text }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(contextManagement === undefined ? {} : { contextManagement }),
    ...(providerOptions === undefined ? {} : { providerOptions }),
  };
  if (association !== undefined) {
    validatePreservedFallbackRequest(raw, admittedHeaders);
    const capability = issueNativeRequestPreservationMarker(request, { association, publicModel: model });
    bodiesByCapability.set(capability, Object.freeze({ originalBody: finiteJson(mcpServers === undefined ? raw : { ...raw, mcp_servers: mcpServers.map(({ authorizationToken: _token, ...server }) => toWire(server)) }, '$'), fingerprint: fingerprint(request), reasoningSlots }));
    headersByCapability.set(capability, admittedHeaders);
  }
  return request;
}

export const ANTHROPIC_BETA_DEGRADATION_PATH = '$.publicDialect.anthropicBeta';
export const ANTHROPIC_CACHE_CONTROL_DEGRADATION_PATH = '$.promptCacheBreakpoint';
export const ANTHROPIC_TOOL_DEFERRAL_DEGRADATION_PATH = '$.publicDialect.anthropicToolDeferral';

export interface CompiledCrossDialectAdmission {
  readonly policy: 'strict' | 'best_effort';
  /** The admitted search destination also speaks Messages. */
  readonly nativeSearch?: boolean;
  readonly degradationDecisions: readonly {
    readonly when: { readonly canonicalPath: string };
    readonly action: 'omit' | 'provider_default' | 'approximate' | 'forward_unhonoured';
    readonly resultContract: { readonly reportCode: string };
  }[];
}

// System and user content parts already have canonical cache carriers. Do
// not silently ignore a native breakpoint on a block without a carrier.
function carriedCacheBreakpoints(request: CanonicalResponseRequest): number {
  if (!Array.isArray(request.input)) return 0;
  let count = 0;
  for (const item of request.input as readonly InputItem[]) {
    const parts = item.type === 'message' ? item.content : item.type === 'function_call_output' ? item.output : undefined;
    if (Array.isArray(parts)) for (const part of parts) if (part.promptCacheBreakpoint !== undefined) count++;
  }
  return count;
}

export interface CompiledCrossDialectRequest {
  readonly request: CanonicalResponseRequest;
  readonly degradations: readonly FidelityDegradation[];
}

function approvedDrop(
  admission: CompiledCrossDialectAdmission | undefined,
  canonicalPath: string,
): CompiledCrossDialectAdmission['degradationDecisions'][number] | undefined {
  if (admission === undefined || admission.policy !== 'best_effort') return undefined;
  return admission.degradationDecisions.find((decision) => decision.when.canonicalPath === canonicalPath);
}

/**
 * Drop a native-only envelope only after this codec has retained evidence that
 * it parsed the complete public request and admitted its bounded headers.
 * The returned request is canonical data only, so it cannot later be
 * rehydrated as an Anthropic request by a different native target.
 */
export function canonicalizeCompiledAnthropicRequest(
  request: CanonicalResponseRequest,
  admission?: CompiledCrossDialectAdmission,
): CompiledCrossDialectRequest {
  const capability = nativeRequestPreservationCapability(request);
  const retained = capability === undefined ? undefined : bodiesByCapability.get(capability);
  if (
    capability === undefined ||
    retained === undefined ||
    !headersByCapability.has(capability) ||
    retained.fingerprint !== fingerprint(request)
  ) {
    throw new FidelityError([{ path: '$', feature: 'compiled Anthropic canonicalization admission', fidelity: 'unsupported' }]);
  }
  if (hasCompiledAnthropicMessageEffort(request)) {
    throw new FidelityError([{ path: '$.messages.output_config', feature: 'Anthropic per-message effort on a cross-dialect Group', fidelity: 'unsupported' }], 'request');
  }
  const headers = headersByCapability.get(capability)!;
  const nativeSearch = admission?.nativeSearch === true && admission.policy === 'best_effort'
    && (request.tools?.some((tool) => tool.type === 'web_search')
      || (Array.isArray(request.input) && request.input.some((item) => item.type === 'web_search_call')));
  const degradations: FidelityDegradation[] = [];
  if (!nativeSearch && headers.betas !== undefined && headers.betas.length > 0) {
    const decision = approvedDrop(admission, ANTHROPIC_BETA_DEGRADATION_PATH);
    if (decision === undefined) {
      throw new FidelityError([{ path: '$.headers.anthropic-beta', feature: 'Anthropic beta semantics on a cross-dialect Group', fidelity: 'unsupported' }]);
    }
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: ANTHROPIC_BETA_DEGRADATION_PATH,
      ...((retained.originalBody.thinking as NativeObject | undefined)?.display === 'updates' ? { relatedPaths: ['$.thinking.display'] } : {}),
      feature: 'Anthropic beta header',
      action: decision.action,
      source: 'anthropic.messages.anthropic-beta',
      target: 'provider_default',
      reason: `A non-Anthropic target has no carrier for any anthropic-beta value, so every requested value is dropped: ${headers.betas.join(', ')}.`,
    });
  }
  for (const key of Object.keys(retained.originalBody)) if (!COMPILED_NATIVE_KEYS.has(key)) bad('Anthropic provider parameters are not installed on this gateway');
  const eager = (Array.isArray(retained.originalBody.tools) ? retained.originalBody.tools : [])
    .flatMap((tool, index) => (typeof tool === 'object' && tool !== null && 'eager_input_streaming' in tool ? [`$.tools[${index}].eager_input_streaming`] : []));
  if (eager.length > 0) {
    throw new FidelityError(eager.map((path) => ({ path, feature: 'Anthropic eager input streaming on a cross-dialect Group', fidelity: 'unsupported' as const })));
  }
  const deferred = (Array.isArray(retained.originalBody.tools) ? retained.originalBody.tools : [])
    .flatMap((tool, index) => (typeof tool === 'object' && tool !== null && (tool as NativeObject).defer_loading === true ? [`$.tools[${index}].defer_loading`] : []));
  if (deferred.length > 0) {
    const decision = approvedDrop(admission, ANTHROPIC_TOOL_DEFERRAL_DEGRADATION_PATH);
    if (decision === undefined) {
      throw new FidelityError(deferred.map((path) => ({ path, feature: 'Anthropic deferred tool loading on a cross-dialect Group', fidelity: 'unsupported' as const })), 'request');
    }
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: ANTHROPIC_TOOL_DEFERRAL_DEGRADATION_PATH,
      relatedPaths: deferred,
      feature: 'Anthropic deferred tool loading',
      action: decision.action,
      source: 'anthropic.messages.tools.defer_loading',
      target: 'provider_default',
      reason: 'The target dialect cannot defer a tool, so every declared tool is loaded with the request.',
    });
  }
  let canonical = structuredClone(request);
  if (nativeSearch) {
    canonical = withRemainingSearchUses(canonical);
    if (headers.betas?.length) {
      const options = canonical.providerOptions;
      canonical = { ...canonical, providerOptions: { ...options, anthropic: { ...options?.anthropic, betas: headers.betas } } };
    }
  }
  const cached = cacheControlPaths(retained.originalBody, '$');
  if (cached.length > 0 && !(nativeSearch && carriedCacheBreakpoints(canonical) === cached.length)) {
    const decision = approvedDrop(admission, ANTHROPIC_CACHE_CONTROL_DEGRADATION_PATH);
    if (decision === undefined) {
      throw new FidelityError(cached.map((path) => ({ path, feature: 'Anthropic prompt-cache breakpoint on a cross-dialect Group', fidelity: 'unsupported' as const })));
    }
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: ANTHROPIC_CACHE_CONTROL_DEGRADATION_PATH,
      feature: 'Anthropic prompt-cache breakpoint',
      action: decision.action,
      source: 'anthropic.messages.cache_control',
      target: 'provider_default',
      reason: 'The target dialect has no per-block cache breakpoint, so the caller-chosen boundaries are not forwarded.',
    });
    canonical = withoutCacheBreakpoints(canonical);
  }
  return { request: canonical, degradations: Object.freeze(degradations) };
}

export interface CompiledAnthropicResponseMeta {
  readonly id: string;
  readonly model: string;
}

type NativeResponseBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature?: string }
  | { readonly type: 'redacted_thinking'; readonly data: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: JsonObject; readonly signature?: string }
  | JsonObject;

function googleToolUseSignature(state: Extract<OutputItem, { readonly type: 'function_call' }>['providerState'], path: string): string | undefined {
  if (state === undefined) return undefined;
  if (state.length !== 1) throw new FidelityError([{ path, feature: 'function-call replay state', fidelity: 'unsupported' }]);
  const entry = state[0];
  if (entry?.type !== 'google.thought_signature' || entry.encoding !== 'base64') {
    throw new FidelityError([{ path, feature: 'non-Google function-call replay state', fidelity: 'unsupported' }]);
  }
  const signature = normalizeToolCallSignature(entry.signature);
  if (signature === undefined) throw new FidelityError([{ path, feature: 'invalid Google function-call thought signature', fidelity: 'unsupported' }]);
  return signature;
}

function responseBlocks(output: readonly OutputItem[], checkedNative = false): NativeResponseBlock[] {
  let assistantMessageId: string | undefined;
  const blocks: NativeResponseBlock[] = [];
  const requireAssistantGroup = (id: string, path: string): void => {
    if (assistantMessageId === undefined) assistantMessageId = id;
    else if (assistantMessageId !== id) throw new FidelityError([{ path, feature: 'multiple Anthropic assistant turns', fidelity: 'unsupported' }]);
  };
  output.forEach((item, index) => {
    const path = `$.responses[0].output[${index}]`;
    if (item.type === 'message') {
      if (item.role !== 'assistant') throw new FidelityError([{ path, feature: 'non-assistant output message', fidelity: 'unsupported' }]);
      requireAssistantGroup(item.assistantMessageId, path);
      const content = typeof item.content === 'string' ? [{ type: 'output_text' as const, text: item.content, annotations: [] }] : item.content;
      content.forEach((part, partIndex) => {
        // A Gemini text-part thought signature is optional replay state: Google
        // requires it back only on the first functionCall part of a step, so
        // omitting it here costs the client nothing it can be asked for.
        // A Messages request cannot ask for logprobs, so any the provider sent go unanswered.
        if (part.type !== 'output_text') {
          throw new FidelityError([{ path: `${path}.content[${partIndex}]`, feature: 'non-native Anthropic assistant content', fidelity: 'unsupported' }]);
        }
        const citations = part.annotations.map((annotation) => publicCitation(annotation, `${path}.content[${partIndex}].annotations`));
        blocks.push({ type: 'text', text: part.text, ...(citations.length === 0 ? {} : { citations }) });
      });
      return;
    }
    if (item.type === 'reasoning') {
      requireAssistantGroup(item.assistantMessageId, path);
      const origin = reasoningOrigin(item);
      if (origin !== undefined && typeof item.encryptedContent === 'string' && item.encryptedContent !== '' && item.id !== undefined) {
        if (item.content.length > 0 && item.summary.length > 0) throw new FidelityError([{ path: `${path}.summary`, feature: 'simultaneous reasoning content and summary', fidelity: 'unsupported' }]);
        blocks.push({
          type: 'thinking', thinking: (item.content.length > 0 ? item.content : item.summary).map((part) => part.text).join(''),
          signature: openAiReasoningSignature({ origin, itemId: item.id, encryptedContent: item.encryptedContent }),
        });
        return;
      }
      // Empty canonical metadata is semantically absent.  Preserve the
      // fail-closed type checks for an actual replay state. Canonical parsing
      // admits at most one entry; an untyped empty array reaches here as none.
      const state = item.providerState?.[0];
      if (state?.type === 'anthropic.redacted_thinking' || state?.type === 'bedrock.redacted_reasoning') {
        if (item.content.length !== 0 || item.summary.length !== 0) throw new FidelityError([{ path, feature: 'redacted thinking with visible content', fidelity: 'unsupported' }]);
        blocks.push({ type: 'redacted_thinking', data: publicRedactedThinkingData(state) });
        return;
      }
      if (state !== undefined && state.type !== 'anthropic.thinking' && state.type !== 'minimax.thinking' && state.type !== 'bedrock.reasoning') throw new FidelityError([{ path: `${path}.providerState`, feature: 'non-Messages replay state', fidelity: 'unsupported' }]);
      // A provider that always summarizes (xAI) reaches a Messages client as
      // unsigned thinking, as Chat egress gives it reasoning_content.
      const summaryOnly = !checkedNative && state === undefined && item.content.length === 0;
      if (item.summary.length > 0 && !summaryOnly) throw new FidelityError([{ path: `${path}.summary`, feature: 'Anthropic reasoning summary', fidelity: 'unsupported' }]);
      const thinking = (summaryOnly ? item.summary : item.content).map((part) => part.text).join('');
      // Messages has no carrier for a reasoning item with neither text nor a signature.
      if (thinking === '' && state === undefined) return;
      blocks.push({
        type: 'thinking', thinking,
        ...(state?.type === 'anthropic.thinking' || state?.type === 'minimax.thinking' || state?.type === 'bedrock.reasoning' ? { signature: publicThinkingSignature(state) } : {}),
      });
      return;
    }
    if (item.type === 'function_call') {
      requireAssistantGroup(item.assistantMessageId, path);
      if (item.namespace !== undefined || item.caller !== undefined) throw new FidelityError([{ path, feature: 'function-call metadata', fidelity: 'unsupported' }]);
      const signature = googleToolUseSignature(item.providerState, `${path}.providerState`);
      let input: JsonObject;
      try { input = finiteJson(item.arguments === '' ? {} : JSON.parse(item.arguments), `${path}.arguments`); }
      catch (error) {
        if (error instanceof FidelityError) throw error;
        throw new FidelityError([{ path: `${path}.arguments`, feature: 'malformed function arguments', fidelity: 'unsupported' }]);
      }
      blocks.push({ type: 'tool_use', id: item.callId, name: item.name, input, ...(signature === undefined ? {} : { signature }) });
      return;
    }
    if (!checkedNative && item.type === 'web_search_call') {
      requireAssistantGroup(item.assistantMessageId, path);
      blocks.push(...publicSearchBlocks(item));
      return;
    }
    if (checkedNative && item.type === 'opaque' && item.nativeType === 'fallback' && item.dialect === 'anthropic.messages') {
      validateAnthropicFallbackBlock(item.data);
      blocks.push(canonicalJson(item.data) as JsonObject);
      return;
    }
    throw new FidelityError([{ path, feature: item.type, fidelity: 'unsupported' }]);
  });
  return blocks;
}

/** Native block comparison for a checked, request-bound projection. This is not target admission. */
export function compiledAnthropicNativeResponseBlocks(output: readonly OutputItem[]): readonly JsonObject[] {
  return canonicalJson(responseBlocks(output, true)) as readonly JsonObject[];
}

function terminalWire(response: ModelInvocationResult['responses'][number]): { readonly stop_reason: string | null; readonly stop_sequence: string | null } {
  const termination = response.termination;
  const native = termination?.nativeReason;
  if (native !== undefined && native !== null && ANTHROPIC_NATIVE_TERMINATION_REASONS.get(native) !== termination?.reason) {
    throw new FidelityError([{ path: '$.responses[0].termination', feature: `Anthropic native terminal reason ${native}`, fidelity: 'unsupported' }]);
  }
  const sequence = response.termination?.stopSequence
    ?? (typeof response.extensions?.['anthropic.messages']?.['stopSequence'] === 'string'
      ? response.extensions['anthropic.messages']['stopSequence']
      : undefined);
  if (sequence !== undefined && sequence !== null) {
    if (termination?.reason !== 'stop' || (native !== undefined && native !== null && native !== 'stop_sequence')) {
      throw new FidelityError([{ path: '$.responses[0].termination.stopSequence', feature: 'incoherent Anthropic stop sequence', fidelity: 'unsupported' }]);
    }
    return { stop_reason: 'stop_sequence', stop_sequence: sequence };
  }
  if (native !== undefined && native !== null) {
    if (native === 'stop_sequence') {
      throw new FidelityError([{ path: '$.responses[0].termination.stopSequence', feature: 'Anthropic stop_sequence without sequence', fidelity: 'unsupported' }]);
    }
    return { stop_reason: native, stop_sequence: null };
  }
  return anthropicStopReason(termination?.reason);
}

/** Buffered native Messages egress preserving canonical item order and state. */
export function encodeCompiledAnthropicResponse(result: ModelInvocationResult, meta: CompiledAnthropicResponseMeta): Readonly<Record<string, unknown>> {
  if (result.responses.length !== 1 || result.responses[0] === undefined) throw new FidelityError([{ path: '$.responses', feature: 'multiple or missing candidates', fidelity: 'unsupported' }]);
  const response = result.responses[0];
  const content = responseBlocks(response.output);
  const terminal = terminalWire(response);
  const usage = response.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const cached = usage.inputTokensDetails?.cachedTokens;
  const written = usage.inputTokensDetails?.cacheWriteTokens;
  const thinking = usage.outputTokensDetails?.reasoningTokens;
  const inputTokens = usage.inputTokens - (cached ?? 0) - (written ?? 0);
  if (inputTokens < 0) throw new FidelityError([{ path: '$.responses[0].usage', feature: 'invalid Anthropic cache usage', fidelity: 'unsupported' }]);
  return {
    id: meta.id, type: 'message', role: 'assistant', model: meta.model, content,
    stop_reason: terminal.stop_reason,
    stop_sequence: terminal.stop_sequence,
    ...(response.termination?.nativeReason === 'refusal' && response.termination.details !== undefined ? { stop_details: toWire(response.termination.details) } : {}),
    usage: {
      input_tokens: inputTokens, output_tokens: usage.outputTokens,
      ...(cached === undefined ? {} : { cache_read_input_tokens: cached }),
      ...(written === undefined ? {} : { cache_creation_input_tokens: written }),
      ...(thinking === undefined ? {} : { output_tokens_details: { thinking_tokens: thinking } }),
    },
  };
}

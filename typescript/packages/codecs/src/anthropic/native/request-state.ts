import {
  type JsonObject,
  type CanonicalResponseRequest,
  canonicalStringify,
  nativeRequestPreservationCapability,
  FidelityError,
  nativeRequestPreservation,
} from '@tokedex/core/ir';
import { onlyKeys, object, bad } from './wire-values.js';
import { sendsAnthropicFileReference, ANTHROPIC_FILES_API_BETA } from '../files-api.js';
import { parseAnthropicBetaHeader, ANTHROPIC_BETA_HEADER } from '../beta-header.js';
import { MESSAGES_SEARCH_TOOL } from '../web-search.js';
import { ADAPTIVE_DEFAULT_EFFORT } from '../thinking-support.js';

export interface NativeRequestBodyState {
  readonly originalBody: JsonObject;
  readonly fingerprint: string;
  readonly reasoningSlots: readonly { readonly id: string; readonly message: number; readonly block: number }[];
}

export const bodiesByCapability = new WeakMap<object, NativeRequestBodyState>();

export interface CompiledAnthropicRequestHeaders {
  readonly version?: string;
  readonly betas?: readonly string[];
}

export const headersByCapability = new WeakMap<object, CompiledAnthropicRequestHeaders>();

const SUPPORTED_ANTHROPIC_VERSION = '2023-06-01';

export const THINKING_DISPLAY_UPDATES_BETA = 'thinking-display-updates-2026-08-18';

export interface NativeRequestAssociation {
  readonly clientDialectId: string;
  readonly requestContractId: string;
}

export function fingerprint(request: CanonicalResponseRequest): string {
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

export function protectedBody(request: CanonicalResponseRequest, association: NativeRequestAssociation): NativeRequestBodyState | undefined {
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

export function frozenJson<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) frozenJson(child);
    Object.freeze(value);
  }
  return value;
}

/** The canonical tool omits the version. Compare the original declaration with the encoder's. */
export function usesBasicMessagesSearch(request: CanonicalResponseRequest): boolean {
  const capability = nativeRequestPreservationCapability(request);
  const tools = capability === undefined ? undefined : bodiesByCapability.get(capability)?.originalBody.tools;
  return Array.isArray(tools) && tools.some((tool) => (tool as JsonObject).type === MESSAGES_SEARCH_TOOL);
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

/** The nongenerating API has no top-level chain execution or credit redemption. */
export function assertCompiledAnthropicCountControls(request: CanonicalResponseRequest, association: NativeRequestAssociation): void {
  const body = protectedBody(request, association)?.originalBody;
  if (body === undefined) return;
  const active = ['fallbacks', 'fallback_credit_token'].filter((key) => body[key] !== undefined && body[key] !== null);
  if (active.length > 0) throw new FidelityError(active.map((key) => ({ path: `$.${key}`, feature: 'generation-only control on native token counting', fidelity: 'unsupported' as const })), 'request');
}

export function compiledHeaders(headers: Headers | undefined): CompiledAnthropicRequestHeaders {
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

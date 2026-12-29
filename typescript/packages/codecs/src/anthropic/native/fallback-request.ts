import { type JsonObject, type CanonicalResponseRequest, FidelityError, canonicalJson, canonicalStringify } from '@tokedex/core/ir';
import { type NativeRequestAssociation, protectedBody, frozenJson } from './request-state.js';
import type { AnthropicMessagesWire } from '../messages-wire.js';
import { COMPILED_NATIVE_KEYS, nativeReasoning, nativeOutputFormat } from './decode-request.js';
import { containsNativeCacheCarrier } from './cache-control.js';
import type { NativeObject } from './wire-values.js';
import { preservedMaximum } from './rehydrate-request.js';
import { withManualThinking } from './reasoning.js';
import { askedNativeBody } from './inert-fields.js';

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
  if (Object.keys(askedNativeBody(state.originalBody)).some((key) => !COMPILED_NATIVE_KEYS.has(key) && key !== 'fallbacks')) unsupported('');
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
    ...(maximum === undefined || maximum === null ? {} : { maxOutputTokens: maximum }),
    ...(controls.reasoning === undefined ? {} : { reasoning: controls.reasoning }),
    ...(text === undefined ? {} : { text }),
    ...(Object.keys(nextOptions).length === 0 ? {} : { providerOptions: nextOptions }),
  };
}

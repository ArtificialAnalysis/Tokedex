import type { CanonicalResponseRequest, FidelityIssue, FidelityPolicy, InputItem, InputMessageItem } from '@tokedex/core/ir';
import { messagesFieldsToWire } from './wire.js';

// The raw provider bags an encoder spreads over its wire body, in the order it
// spreads them. The encoders merge from these, and input admission reads the
// same values, so what admission judges is what the encoder sends.

/** A raw provider bag an encoder spreads over its wire body. */
export interface PassthroughBag {
  readonly location: 'providerOptions.other' | 'extensions';
  readonly namespace: string;
  readonly values: Readonly<Record<string, unknown>>;
}

export function passthroughBag(location: PassthroughBag['location'], namespace: string, values: Readonly<Record<string, unknown>> | null | undefined): PassthroughBag[] {
  return values == null ? [] : [{ location, namespace, values }];
}

/** Messages spreads the residual `anthropic` options, then the `anthropic.messages` extension beside them. */
export function messagesPassthroughBags(request: CanonicalResponseRequest): readonly PassthroughBag[] {
  return [
    ...passthroughBag('providerOptions.other', 'anthropic', request.providerOptions?.other?.['anthropic']),
    ...passthroughBag('extensions', 'anthropic.messages', request.extensions?.['anthropic.messages']),
  ].map((bag) => ({ ...bag, values: messagesFieldsToWire(bag.values) }));
}

/** One bag: the host's own residual options, else those under the name of the API's maker. */
function hostBag(request: CanonicalResponseRequest, host: string, maker: string): readonly PassthroughBag[] {
  const other = request.providerOptions?.other;
  const namespace = other?.[host] != null ? host : maker;
  return passthroughBag('providerOptions.other', namespace, other?.[namespace]);
}

/** Gemini spreads its host's residual options, then the `google.gemini` extension over them. */
export function geminiPassthroughBags(request: CanonicalResponseRequest, host: string): readonly PassthroughBag[] {
  return [
    ...hostBag(request, host, 'google'),
    ...passthroughBag('extensions', 'google.gemini', request.extensions?.['google.gemini']),
  ];
}

/** Whether Gemini sends an item in its system instruction rather than its contents. */
export function geminiSystemItem(item: InputItem): item is InputMessageItem & { readonly role: 'system' | 'developer' } {
  return item.type === 'message' && (item.role === 'system' || item.role === 'developer');
}

/** Chat Completions spreads its host's residual options alone. */
export function openAiChatPassthroughBags(request: CanonicalResponseRequest, host: string): readonly PassthroughBag[] {
  return hostBag(request, host, 'openai');
}

/** Where the caller wrote a bag's field. */
export function passthroughPath(bag: PassthroughBag, field: string): string {
  return `$.${bag.location}.${bag.namespace}.${field}`;
}

/**
 * A raw `stream` among the residual options that contradicts the call. The client sends the call's own, so best
 * effort serves the request without the raw one. One in the request's `extensions` is refused.
 */
export function overriddenStreamIssues(request: CanonicalResponseRequest, bags: readonly PassthroughBag[], family: 'openai' | 'anthropic', policy: FidelityPolicy): FidelityIssue[] {
  return bags.filter(({ location, values }) => location === 'providerOptions.other' && values['stream'] != null && values['stream'] !== (request.stream === true)).map((bag) => ({
    ...(policy === 'strict' ? {} : { code: `provider.${family}.raw_stream_omitted` }),
    path: passthroughPath(bag, 'stream'), feature: 'raw stream field', fidelity: policy === 'strict' ? 'unsupported' : 'lossless_transform',
    reason: 'The call sets how the answer is delivered: use the streaming method, or `stream` on the request.',
  }));
}

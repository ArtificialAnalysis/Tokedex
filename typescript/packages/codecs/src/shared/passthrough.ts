import type { CanonicalResponseRequest, InputItem, InputMessageItem } from '@tokedex/core/ir';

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

/** Gemini spreads the residual `google` options, then the `google.gemini` extension over them. */
export function geminiPassthroughBags(request: CanonicalResponseRequest): readonly PassthroughBag[] {
  return [
    ...passthroughBag('providerOptions.other', 'google', request.providerOptions?.other?.['google']),
    ...passthroughBag('extensions', 'google.gemini', request.extensions?.['google.gemini']),
  ];
}

/** Whether Gemini sends an item in its system instruction rather than its contents. */
export function geminiSystemItem(item: InputItem): item is InputMessageItem & { readonly role: 'system' | 'developer' } {
  return item.type === 'message' && (item.role === 'system' || item.role === 'developer');
}

/** Chat Completions spreads one bag: its host's residual options, else OpenAI's. */
export function openAiChatPassthroughBags(request: CanonicalResponseRequest, host: string): readonly PassthroughBag[] {
  const other = request.providerOptions?.other;
  return other?.[host] != null
    ? passthroughBag('providerOptions.other', host, other[host])
    : passthroughBag('providerOptions.other', 'openai', other?.['openai']);
}

// Cross-dialect wire spelling for the provider-neutral `ToolCall.signature`
// (core IR — an opaque per-call signature a provider requires back on replay;
// today only Google/Gemini signs tool calls).
//
// The OpenAI-flavored dialects (openai-chat, responses) spell it
// `extra_content.google.thought_signature` — the exact path Gemini's own
// OpenAI-compatibility layer uses, so OpenAI-SDK clients
// already written against Gemini-compat echo it back verbatim with no client
// changes. The Anthropic dialect does NOT use this shape: it reuses its native
// `signature` precedent (`thinking.signature`) as an optional `signature` field
// on `tool_use` blocks instead. That dialect still shares the presence rule
// below via `normalizeToolCallSignature`, so "does this call carry a signature"
// has exactly ONE answer everywhere.
//
// PRESENCE RULE (normative, all dialects, both directions): a signature exists
// iff it is a NON-EMPTY string. `undefined`, `null`, `''`, and any non-string
// all mean absent — nothing is emitted (the wire stays byte-identical to a
// no-signature call) and nothing is read back onto the IR. `''` is deliberately
// NOT a distinguishable "empty signature": no provider mints one, and treating
// it as present would let a blank key leak onto the wire where a strict
// validator can reject it.
//
// TRIPWIRE — the wire key is google-branded but the IR field is neutral. If a
// SECOND provider ever signs tool calls, its signatures would still round-trip
// correctly (the value is opaque end-to-end) but would be mislabeled `google`
// on this wire. That is the trigger to generalize: namespace `extra_content`
// per provider (e.g. a small core-keyed registry mapping provider → wire
// namespace) rather than adding another provider-branded branch here. Until
// then, this module is the ONLY place the google spelling lives — every codec
// touchpoint in every dialect goes through the four functions below.
//
// WHY THIS LIVES IN codecs/shared AND NOT THE GOOGLE PROVIDER PACKAGE (asked
// and settled at review): the dependency direction forbids it. Codecs run
// PRE-ROUTING — request decode can only key off wire shape, before any
// provider is chosen — so codecs cannot import providers/*. A provider-owned
// home would require runtime registration, making decode behavior depend on
// registration order. The cost of the branded key sitting here is also
// unusually low: the value is opaque end-to-end, so even a mislabeled second
// provider's signature would still round-trip correctly — the tripwire above
// triggers a refactor for honesty, not for correctness.

// The `extra_content` carrier shape used by the OpenAI-flavored dialects.
// Non-optional at every level: it is only ever CONSTRUCTED when there is a
// real signature, so a present carrier always carries a value.
export interface ToolCallSignatureExtra {
  readonly google: { readonly thought_signature: string };
}

// The single presence rule (see PRESENCE RULE above). Every emit site and the
// Anthropic ingress read run through this; the OpenAI-family reads reach it via
// `extractToolCallSignature`.
export function normalizeToolCallSignature(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// Build the `extra_content` carrier for a known-present signature.
export function toolCallSignatureExtra(signature: string): ToolCallSignatureExtra {
  return { google: { thought_signature: signature } };
}

// Conditional-spread fragment for an OpenAI-family wire tool-call / function_call
// object. Returns `{}` when the signature is absent by the presence rule, so the
// key is invisible on the wire (byte-identical to a call that never had one).
export function toolCallSignatureField(
  signature: string | undefined
): { extra_content?: ToolCallSignatureExtra } {
  const normalized = normalizeToolCallSignature(signature);
  return normalized === undefined ? {} : { extra_content: toolCallSignatureExtra(normalized) };
}

// Read a signature off an OpenAI-family `extra_content` VALUE (not the enclosing
// tool call — pass `raw['extra_content']`). Returns `undefined` for any shape
// that does not carry a non-empty string signature.
export function extractToolCallSignature(extraContent: unknown): string | undefined {
  if (!isObject(extraContent)) return undefined;
  const google = extraContent['google'];
  if (!isObject(google)) return undefined;
  return normalizeToolCallSignature(google['thought_signature']);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

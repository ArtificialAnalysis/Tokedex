import { SCHEMA_REMEDIES } from '../contracts/request-behavior.js';
import { FidelityError } from '@tokedex/core/ir';
import { GEMINI_GENERATION_CONTROL_REFUSED } from '@tokedex/codecs/google';
import { TOOL_FAMILIES } from '../contracts/tool-families.js';
import { requestRepresentationRefusal } from '../admission/fidelity.js';
import { refusedRequestFields } from '../contracts/errors.js';
import { MAX_BUFFERED_STREAM_BYTES, MAX_RESPONSE_CONTINUATION_RECORD_BYTES } from '../continuation/response-store-limits.js';
import { MAX_LEASE_BYTES, MAX_LOOKUP_KEY_BYTES, MAX_LOOKUP_KEYS } from '../continuation/lease-bounds.js';
import { NativeWitnessCapacityError } from '../fallback/native-fallback-witness.js';
import { alsoRefused } from '../admission/behaviour-admission.js';
import { cachedSearchOnlyMessage, CompiledFidelityRefusal, CompiledGroupError, CompiledProviderConfinementError, unsupportedSearchMessage, type CompiledGroupPublicReason, type CompiledGroupPublicTool, type CompiledInputModalityRefusal } from '../groups/compiled-group-errors.js';

function quotedList(values: readonly string[]): string {
  return values.map((value) => JSON.stringify(value)).join(' or ');
}

/**
 * What each requested capability a model may lack asks for, in the caller's
 * terms. Capability ids are closed catalogue identifiers, never caller text.
 */
const CAPABILITY_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  'reasoning.signed-state': 'the conversation history carries signed reasoning this model cannot take, such as thinking another model produced; remove those reasoning blocks from the history',
  'reasoning.redacted-state': 'the conversation history carries redacted reasoning this model cannot take, such as reasoning another model produced; remove it from the history',
  'continuation.signed-tool-state': 'the conversation history carries signed tool-call state this model cannot take, such as state another model produced; remove it from the history',
  'continuation.provider-state': 'the conversation history carries provider state this model cannot take, such as encrypted reasoning from another model or from a route that cannot replay it; remove it from the history',
  'reasoning.per-message-effort': 'a per-message reasoning effort is not supported by this model; omit it',
  'reasoning.include-thoughts': 'returning the model\'s thoughts is not supported by this model; omit the request for them',
  'reasoning.control': 'reasoning controls are not supported by this model; omit them',
  'conversation.history': 'conversation history is not supported by this model; send a single turn',
  'conversation.explicit-cache-breakpoints': 'prompt cache breakpoints are not supported by this model; omit them',
  'streaming.lifecycle': 'streaming is not supported by this model; send the request without streaming',
  'tools.function-roundtrip': 'function tools and tool calls are not supported by this model',
  'tools.custom-roundtrip': 'custom tool calls are not supported by this model',
  'tools.namespace': 'tool namespaces are not supported by this model',
});

/** The public wording of each admission refusal reason, the same on every gateway variant. */
export const COMPILED_GROUP_PUBLIC_REASON_MESSAGES: Readonly<Record<CompiledGroupPublicReason, (tool: string, values?: readonly string[], omitted?: boolean) => string>> = Object.freeze({
  'provider-confined': () => 'no provider permitted by the configured provider limit can serve this model',
  'chat-tools-require-effort-none': () => 'tools on this model require reasoning_effort "none" on Chat Completions; use /v1/responses for reasoning with tools',
  'chat-tools-require-effort-none-or-best-effort': () => 'tools on this model require reasoning_effort "none" on Chat Completions: send it, send x-tokedex-fidelity-policy: best_effort to have it sent for you, or use /v1/responses for reasoning with tools',
  'forced-tool-choice-requires-effort-none': () => 'a required or named tool_choice on this model needs reasoning effort ($.reasoning.effort) "none"; send "none", or send tool_choice "auto"',
  'forced-tool-choice-requires-effort-none-or-best-effort': () => 'a required or named tool_choice on this model needs reasoning effort ($.reasoning.effort) "none"; send "none", send x-tokedex-fidelity-policy: best_effort to have it sent for you, or send tool_choice "auto"',
  'schema-shape-unsupported': () => SCHEMA_REMEDIES['schema-shape-unsupported'],
  'schema-guarantee-unavailable': () => SCHEMA_REMEDIES['schema-guarantee-unavailable'],
  'parallel-tool-calls-false-requires-best-effort': () => 'this model cannot guarantee parallel_tool_calls: false; send x-tokedex-fidelity-policy: best_effort to have it forwarded without that guarantee, or omit it',
  'reasoning-effort-unadmitted': () => 'reasoning effort ($.reasoning.effort) is not supported by this model; omit it',
  'reasoning-control-unadmitted': (_tool, values = []) =>
    `${values[0] === undefined ? 'this reasoning control' : `the reasoning control ${values[0]}`} is not supported by this model; omit it`,
  'reasoning-effort-value-unadmitted': (_tool, values = [], omitted = false) => values.length === 0
    ? omitted ? 'this model serves no request with these reasoning settings ($.reasoning); change them' : 'reasoning effort ($.reasoning.effort) is not accepted by this model, which serves requests without one; omit it'
    : omitted ? `this model serves this request only with a reasoning effort ($.reasoning.effort); send ${quotedList(values)}`
      : `reasoning effort ($.reasoning.effort) on this model accepts only ${quotedList(values)}; send one of those or omit it`,
  'reasoning-effort-requires-best-effort': () => 'reasoning effort ($.reasoning.effort) is served by this model only approximately, and reported; send x-tokedex-fidelity-policy: best_effort, or omit it',
  // Raised in strict mode too, where the model would drop the summary at best effort, so the hint offers that opt-out.
  'reasoning-summary-unadmitted': () => 'reasoning.summary is not supported by this model at the requested fidelity; omit it, send x-tokedex-fidelity-policy: best_effort where the model drops it, or in Codex set model_reasoning_summary = "none"',
  'reasoning-summary-value-unadmitted': (_tool, values = []) => `reasoning.summary on this model accepts only ${quotedList(values)}; send one of those or omit it`,
  'output-limit-required': () => 'this model needs an output limit on the request: max_tokens for Messages, max_completion_tokens for Chat Completions, or max_output_tokens for Responses',
  'unadmitted-tool': (tool) => `${tool} is not supported by this model`,
  'unadmitted-tool-control': (_tool, values = []) => `${values[0]} of type "${values[1]}" is not supported by this model; omit it`,
  'unadmitted-nested-tool': (tool) => `${tool} contains a tool type this model does not support; only function tools can be nested`,
  'opaque-declaring-item': (_tool, values = []) => `${values[0]} carries a "${values[1]}" item as opaque data; send it as a typed item`,
  'unnestable-tool': (_tool, values = []) => `${values[0]} of type "${values[1]}" cannot be nested in a namespace; only function and custom tools can, so declare it at the top level`,
  'web-search-unsupported': (_tool, values = []) => unsupportedSearchMessage(values[0]),
  'cached-web-search-only': (_tool, values = []) => cachedSearchOnlyMessage(values[0]),
  'tool-requires-best-effort': (tool) => `${tool} is served by this model only at best effort, reshaped and reported; send x-tokedex-fidelity-policy: best_effort, or leave the tool out`,
  'hosted-tool-choice-auto-only': (tool) => `${tool} is served by this model only with tool_choice "auto"; send "auto" or omit tool_choice`,
  'continuation-state-unavailable': () => 'this tool result continues a turn whose router-held state is missing or incomplete (it expired, its deployment or configuration changed, or the history carries provider reasoning state this route could send to another credential); resend the conversation without provider reasoning state, or start a new turn',
  'file-reference-incompatible-route': () => 'an uploaded file ID can be read only by the provider that issued it, through the account that uploaded it, and this request cannot reach that account on a wire that carries the file; send the file inline or by URL, or address a model served there',
  'file-reference-ambiguous-owner': () => 'an uploaded file ID names no account, and this model is served through more than one account that could hold it, so the router sends it to none; send the file inline or by URL, or address a model served through one account',
  'capability-unadmitted': (_tool, values = []) => CAPABILITY_REFUSALS[values[0] ?? ''] ?? `this request needs ${values[0] === undefined ? 'a capability' : `the capability "${values[0]}"`}, which this model does not support`,
  'replayed-tool-signature-requires-best-effort': () => 'a replayed tool call\'s signature cannot be restored, because the conversation before it changed since this router returned it (for example, the client compacted its history); this model then serves the call only at best effort, with the provider\'s placeholder signature, and reported; send x-tokedex-fidelity-policy: best_effort',
});

/**
 * The public wording of an input the addressed model cannot take, the same on
 * every gateway variant. It names no gateway configuration.
 */
export function compiledInputModalityMessage(error: CompiledInputModalityRefusal): string {
  if (error.scope === 'file-reference') return `${error.publicModelId} cannot accept this file reference on the available route. Supply the file inline with its media type.`;
  const input = {
    'image-input-unsupported': 'image input',
    'document-input-unsupported': `document input${error.mediaType === undefined ? '' : ` (${error.mediaType})`}`,
    'audio-input-unsupported': 'audio input',
    'video-input-unsupported': 'video input',
  }[error.publicReason];
  return error.scope === 'route'
    ? `${error.publicModelId} cannot accept this ${input} on the available route`
    : `${error.publicModelId} does not accept ${input}`;
}

/**
 * Every gateway variant adds this to a strict refusal of a Messages document
 * that asks for citations from an upstream that cannot return them. The
 * refusal itself names only the input.
 */
export const DOCUMENT_CITATIONS_REFUSAL = 'a document asks for citations, which only Anthropic models return; send x-tokedex-fidelity-policy: best_effort to have it answered without citations, or set citations.enabled to false';
const DOCUMENT_CITATIONS_OMITTED = /^provider\.degradation\.[a-z_]+\.document_citations_omitted$/u;

/** Every gateway variant adds this to a strict refusal of an image detail the provider is not sent. */
export const IMAGE_DETAIL_REFUSAL = "an image asks for low or high detail, which the router cannot send to this model's provider; send x-tokedex-fidelity-policy: best_effort to have the image sent without it, or leave detail out";
const IMAGE_DETAIL_OMITTED = /^provider\.degradation\.[a-z_]+\.image_detail_omitted$/u;

/** Every gateway variant adds this to a strict refusal of a message name the provider is not sent. */
export const MESSAGE_NAME_REFUSAL = "a message carries a name, which this model's provider has no field for; send x-tokedex-fidelity-policy: best_effort to have the message sent without it, or leave name out";
const MESSAGE_NAME_OMITTED = /^provider\.degradation\.[a-z_]+\.message_name_omitted$/u;

/** Every gateway variant adds this to a strict refusal of a strict tool the provider cannot hold to its schema. */
export const STRICT_TOOL_REFUSAL = "a tool is strict, but this model's provider does not promise that a tool call matches its schema; send x-tokedex-fidelity-policy: best_effort to have the tool sent without strict, or leave strict out";
const STRICT_TOOL_OMITTED = /^provider\.degradation\.[a-z_]+\.strict_tool_schema_omitted$/u;

/** Every gateway variant adds this to a strict refusal of a conversation that holds a field the provider is not sent. */
export const UNKNOWN_FIELD_REFUSAL = "the conversation holds a field this model's provider is not sent; send x-tokedex-fidelity-policy: best_effort to have it served without that field, or leave the field out";
const UNKNOWN_FIELD_OMITTED = /^provider\.degradation\.[a-z_]+\.unknown_field_omitted$/u;

/** Every gateway variant refuses a Responses `background: true` request with this wording, as invalid. */
export const BACKGROUND_EXECUTION_REFUSAL = 'background execution is not implemented by this release';

/** Every gateway variant refuses, before dispatch, a stored Responses conversation too large to keep with this wording. */
export const STORED_TURN_TOO_LARGE_REFUSAL = `this conversation is too large to store for previous_response_id (a stored response keeps the whole conversation, inline files and images included, and is capped at ${MAX_RESPONSE_CONTINUATION_RECORD_BYTES / 1_000_000} MB); send store: false, and this turn cannot then be continued`;

/** Every gateway variant fails, after generation, a stored Responses turn its output pushed over the record bound with this wording. */
export const STORED_RESPONSE_TOO_LARGE_REFUSAL = `this response is too large to store for previous_response_id (a stored response keeps the whole conversation and its output, inline files and images included, and is capped at ${MAX_RESPONSE_CONTINUATION_RECORD_BYTES / 1_000_000} MB); send store: false, and this turn cannot then be continued`;

/** Every gateway variant fails a Chat or Messages tool-call turn too large for the router to keep for replay with this wording. */
export const PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL = `this tool-call turn is too large for the router to keep for replay (it keeps the conversation, inline files and images included, and is capped at ${MAX_RESPONSE_CONTINUATION_RECORD_BYTES / 1_000_000} MB); send a shorter conversation, or smaller files and images`;

/** Every gateway variant fails, after generation, a reply whose continuation state a shared lease store cannot keep with this wording. */
export const CONTINUATION_STATE_TOO_LARGE_REFUSAL = `this reply's continuation state exceeds what the router can keep for one turn (at most ${MAX_LOOKUP_KEYS} tool calls, ${MAX_LOOKUP_KEY_BYTES / 1024} KiB per tool call id and ${MAX_LEASE_BYTES / 1024} KiB in total)`;

/**
 * Every gateway variant refuses a request body over its transport cap with
 * this wording, before reading past the cap. It is a different bound from the
 * stored-conversation ones above: a body under it can still be too large to
 * store or keep for replay.
 */
export function requestBodyTooLargeRefusal(limitBytes: number): string {
  return `request body too large: this gateway accepts a request body of at most ${limitBytes} bytes (${Number((limitBytes / 1_000_000).toPrecision(3))} MB), inline files and images included after base64 encoding; send smaller or fewer files and images`;
}

/** Every gateway variant refuses an Anthropic fallback turn too large for its owned-state proof with this wording. */
export const NATIVE_WITNESS_TOO_LARGE_REFUSAL = `this conversation is too large for the router to prove the Anthropic fallback state it returned (the proof covers the whole conversation, inline files and images included, and is capped at ${MAX_BUFFERED_STREAM_BYTES / 1_000_000} MB); send a shorter conversation, smaller files and images, or no fallbacks`;

// Preserve the gateway's 512-code-unit detail budget, including the ellipsis.
const MAXIMUM_ERROR_DETAIL_LENGTH = 512;
// Cc: controls such as newline, tab and ESC terminal codes.
// Cf: invisible format characters, including zero-width marks and bidi overrides (U+202E).
// Zl/Zp: U+2028/U+2029 line and paragraph separators.
// Spaces prevent caller text from forging log lines, terminal escapes or reversed text.
const CHARACTERS_UNSAFE_IN_ERROR_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Decoder detail is caller-controlled, even when its error class is trusted. */
export function boundedRequestErrorDetail(detail: string): string | undefined {
  // Sanitizing a two-unit format character can shorten the prefix, so keep this cut whole too.
  const prefixEnd = (detail.codePointAt(MAXIMUM_ERROR_DETAIL_LENGTH - 1) ?? 0) > 0xffff
    ? MAXIMUM_ERROR_DETAIL_LENGTH - 1
    : MAXIMUM_ERROR_DETAIL_LENGTH;
  const prefix = detail.slice(0, prefixEnd).replace(CHARACTERS_UNSAFE_IN_ERROR_TEXT, ' ');
  let bounded = prefix;
  if (detail.length > MAXIMUM_ERROR_DETAIL_LENGTH) {
    // Reserve the ellipsis without cutting a UTF-16 surrogate pair in half.
    const end = (prefix.codePointAt(MAXIMUM_ERROR_DETAIL_LENGTH - 2) ?? 0) > 0xffff
      ? MAXIMUM_ERROR_DETAIL_LENGTH - 2
      : MAXIMUM_ERROR_DETAIL_LENGTH - 1;
    bounded = `${prefix.slice(0, end)}…`;
  }
  return bounded.trim() === '' ? undefined : bounded;
}

function publicReasonMessage(reason: CompiledGroupPublicReason, tool: CompiledGroupPublicTool | undefined, values: readonly string[] | undefined, omitted = false): string {
  const named = tool === undefined ? 'a declared tool' : `tools[${tool.index}] of type "${tool.type}"`;
  return COMPILED_GROUP_PUBLIC_REASON_MESSAGES[reason](named, values, omitted);
}

/** The public message of an admission refusal that names a reason, or undefined when it names none. */
export function compiledGroupPublicMessage(error: CompiledGroupError): string | undefined {
  return error.publicReason === undefined ? undefined : publicReasonMessage(error.publicReason, error.publicTool, error.publicValues, error.publicFieldOmitted);
}

/**
 * What the model refuses, when the refusal is of generation controls the
 * catalogue records it as refusing, named so the caller can drop them.
 */
function refusedGenerationControlsMessage(error: FidelityError): string | undefined {
  const paths = new Set(error.issues.filter((issue) => issue.code === GEMINI_GENERATION_CONTROL_REFUSED).map((issue) => issue.path));
  const refused = [
    ...(paths.has('$.presencePenalty') || paths.has('$.frequencyPenalty') ? ['presence or frequency penalties'] : []),
    ...(paths.has('$.logprobs') ? ['log probabilities'] : []),
  ];
  return refused.length === 0 ? undefined : `this model does not accept ${refused.join(' or ')}; remove them to have it answered`;
}

/**
 * A refused `parallel_tool_calls: false` with no reviewed loss: no route of
 * this model can promise one tool call per turn, whether the provider would
 * ignore the flag or the wire has no flag at all. One with a reviewed loss
 * names best effort instead (`parallel-tool-calls-false-requires-best-effort`).
 */
const PARALLEL_FALSE_REFUSALS = new Set(['provider.degradation.tools.parallel_false_unhonoured', 'provider.degradation.google.parallel_tool_calls_serialized']);
const PARALLEL_FALSE_REFUSAL = 'this model cannot guarantee parallel_tool_calls: false; omit it';

/**
 * The public message of a request-phase fidelity refusal. A refusal of a
 * degradation best effort would take also says how to get it served. One
 * that admission raised for more than one setting says what to change for
 * each, so the caller can fix them together.
 */
export function compiledRequestRefusalMessage(error: FidelityError): string {
  if (error instanceof CompiledProviderConfinementError) return `no provider permitted by ${error.source} can serve this model`;
  if (error instanceof CompiledFidelityRefusal && error.publicReason === 'output-limit-required') {
    return COMPILED_GROUP_PUBLIC_REASON_MESSAGES[error.publicReason]('');
  }
  const refusal = requestRepresentationRefusal(refusedRequestFields(error));
  // A combined refusal's remedies come from the refusals it joins, each once.
  const joined = alsoRefused(error);
  const remedies = [...new Set((joined === undefined ? [requestRefusalRemedy(error)] : [requestRefusalRemedy(joined.first), alsoRefusedRemedy(joined.rest)])
    .filter((remedy) => remedy !== undefined))];
  return remedies.length === 0 ? refusal : `${refusal}; ${remedies.join('; ')}`;
}

/** What a request-phase fidelity refusal asks the caller to change, when it says. */
function requestRefusalRemedy(error: FidelityError): string | undefined {
  if (error.issues.some((issue) => issue.feature === 'unsigned thinking')) {
    return 'this model requires a signature on thinking blocks. Remove unsigned thinking or allow best_effort';
  }
  if (error.issues.some((issue) => issue.feature === 'foreign signed reasoning item' || issue.feature === 'reasoning state from another provider or model')) {
    return 'this model cannot replay reasoning state from another provider or model. Remove the foreign thinking blocks';
  }
  const replay = TOOL_FAMILIES.find((family) => family.replayRefusal !== undefined && error.issues.some((issue) => issue.code === family.replayRefusal.code))?.replayRefusal;
  if (replay !== undefined) return replay.message;
  if (error instanceof NativeWitnessCapacityError) return NATIVE_WITNESS_TOO_LARGE_REFUSAL;
  if (error.issues.some((issue) => DOCUMENT_CITATIONS_OMITTED.test(issue.code ?? ''))) return DOCUMENT_CITATIONS_REFUSAL;
  if (error.issues.some((issue) => IMAGE_DETAIL_OMITTED.test(issue.code ?? ''))) return IMAGE_DETAIL_REFUSAL;
  if (error.issues.some((issue) => MESSAGE_NAME_OMITTED.test(issue.code ?? ''))) return MESSAGE_NAME_REFUSAL;
  if (error.issues.some((issue) => STRICT_TOOL_OMITTED.test(issue.code ?? ''))) return STRICT_TOOL_REFUSAL;
  if (error.issues.some((issue) => UNKNOWN_FIELD_OMITTED.test(issue.code ?? ''))) return UNKNOWN_FIELD_REFUSAL;
  const controls = refusedGenerationControlsMessage(error);
  if (controls !== undefined) return controls;
  if (!(error instanceof CompiledFidelityRefusal) && error.issues.some((issue) => PARALLEL_FALSE_REFUSALS.has(issue.code ?? ''))) return PARALLEL_FALSE_REFUSAL;
  return error instanceof CompiledFidelityRefusal ? publicReasonMessage(error.publicReason, undefined, undefined) : undefined;
}

/** What the rest of a request met once a refused setting was left out asks the caller to change. */
function alsoRefusedRemedy(error: unknown): string | undefined {
  if (error instanceof FidelityError) return requestRefusalRemedy(error);
  if (error instanceof CompiledGroupError) return compiledGroupPublicMessage(error);
  return undefined;
}

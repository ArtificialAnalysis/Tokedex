import {
  FidelityError,
  assertCanonicalInvocationRequest,
  assertModelInvocationResult,
  assertModelStreamEvent,
  createCanonicalIdGenerator,
  createInvocationSecretRegistry,
  fidelityReport,
  streamFidelityReport,
  isCandidateModelStreamEvent,
  isRouterItemId,
  isRouterReasoningId,
  type Annotation,
  type BinarySource,
  type CanonicalInvocationRequest,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type FidelityDecision,
  type FidelityReport,
  type IngressRequestContext,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type JsonValue,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type PromptCacheBreakpoint,
  type OutputContentPart,
  type OutputItem,
  type ProviderReplayState,
  type PublicEgressCodec,
  type PublicIngressCodec,
  type PublicIngressContext,
  type SensitiveValueRegistry,
  type ToolDefinition,
  type Usage,
} from '@tokedex/core/ir';
import { assertWireRequestBounds, WireParseError } from '../shared/errors.js';
import { AUDIO_FORMATS, audioFormatMediaType, openAiAudioFormat } from '../shared/audio-format.js';
import { parseBase64DataUrl } from '../shared/data-url.js';
import { base64FromUtf8, utf8FromBase64 } from '../shared/wire.js';
import { assertResponsesInputReplay } from './input-replay.js';
import { mergeExtension, textToWire, toolChoiceToWire } from './wire-common.js';

export type ResponsesPublicWireRequest = Readonly<Record<string, unknown>>;
export type ResponsesPublicWireResponse = Readonly<Record<string, unknown>>;
export type ResponsesPublicWireEvent = Readonly<Record<string, unknown>>;

/**
 * Versioned router metadata extension for public Responses egress. This is
 * deliberately outside the native OpenAI response/event fields: provider
 * codecs never receive it, and callers that do not opt into best-effort see
 * no additional wire member.
 */
const FIDELITY_METADATA_FIELD = 'x-tokedex-fidelity-v1';

// Responses defines encrypted_content as an opaque string. Replay state from
// any provider other than OpenAI rides that lane in a named envelope, so a
// Responses client round-trips it without learning provider-specific fields
// and the router can tell whose state comes back.
const ANTHROPIC_THINKING_ENVELOPE = 'tokedex.anthropic-thinking.v1:';
const MINIMAX_THINKING_ENVELOPE = 'tokedex.minimax-thinking.v1:';
const ANTHROPIC_REDACTED_THINKING_ENVELOPE = 'tokedex.anthropic-redacted-thinking.v1:';
const XAI_REASONING_ENVELOPE = 'tokedex.xai-reasoning.v1:';
const BEDROCK_REASONING_ENVELOPE = 'tokedex.bedrock-reasoning.v1:';
const BEDROCK_REDACTED_REASONING_ENVELOPE = 'tokedex.bedrock-redacted-reasoning.v1:';
// A router-issued reasoning item with no replay state at all (a Gemini thought,
// a Chat-lane reasoning_content) has nothing to pass back. A stateless client
// that asked for encrypted reasoning still needs an encrypted_content to carry
// the item into its next turn, so it gets this exact marker, which carries
// nothing and is dropped when it comes back.
const NO_REPLAY_STATE_MARKER = 'tokedex.no-replay-state.v1:';
// Some Messages hosts return visible thinking without a signature. Responses
// clients can echo only encrypted_content, losing both the text and the id.
// Carry exactly that public history. It confers no provider state or trust.
const UNSIGNED_THINKING = 'tokedex.unsigned-thinking.v1:';

// Opaque encrypted content (OpenAI's, or any not in a router envelope) that
// looks like a router envelope, or like this escape, rides in this escape and
// is decoded one layer, so no provider's bytes are read as another's state.
const OPAQUE_ENCRYPTED_CONTENT_ENVELOPE = 'tokedex.opaque-encrypted-content.v1:';
const RESERVED_ENCRYPTED_CONTENT_NAMESPACES = [
  ANTHROPIC_THINKING_ENVELOPE, MINIMAX_THINKING_ENVELOPE, ANTHROPIC_REDACTED_THINKING_ENVELOPE, XAI_REASONING_ENVELOPE,
  BEDROCK_REASONING_ENVELOPE, BEDROCK_REDACTED_REASONING_ENVELOPE, OPAQUE_ENCRYPTED_CONTENT_ENVELOPE, NO_REPLAY_STATE_MARKER, UNSIGNED_THINKING,
].map((envelope) => envelope.slice(0, -'v1:'.length));

function publicOpaqueEncryptedContent(value: string): string {
  return RESERVED_ENCRYPTED_CONTENT_NAMESPACES.some((namespace) => value.startsWith(namespace))
    ? `${OPAQUE_ENCRYPTED_CONTENT_ENVELOPE}${JSON.stringify(value)}`
    : value;
}

function opaqueEncryptedContent(encryptedContent: string | null | undefined): string | null | undefined {
  if (typeof encryptedContent !== 'string' || !encryptedContent.startsWith(OPAQUE_ENCRYPTED_CONTENT_ENVELOPE)) return encryptedContent;
  let raw: unknown;
  try { raw = JSON.parse(encryptedContent.slice(OPAQUE_ENCRYPTED_CONTENT_ENVELOPE.length)); } catch { raw = undefined; }
  if (typeof raw !== 'string' || raw === '') throw new WireParseError('$.encrypted_content: invalid opaque encrypted content envelope');
  return raw;
}

// The marker is dropped on the way in; it is never forwarded upstream. Anything
// else in its namespace, or the marker on an item the router did not issue, is
// refused rather than read as some provider's encrypted state.
function withoutNoReplayStateMarker(encryptedContent: string | null | undefined, id: string | undefined, path: string): string | null | undefined {
  if (typeof encryptedContent !== 'string' || !encryptedContent.startsWith(NO_REPLAY_STATE_MARKER.slice(0, -'v1:'.length))) return encryptedContent;
  if (encryptedContent !== NO_REPLAY_STATE_MARKER) throw new WireParseError(`${path}.encrypted_content: malformed no-replay-state marker`);
  if (id === undefined || !isRouterReasoningId(id)) throw new WireParseError(`${path}.encrypted_content: no-replay-state marker on a reasoning item the router did not issue`);
  return undefined;
}

function unsignedThinkingEnvelope(id: string, text: string): string {
  return UNSIGNED_THINKING + base64FromUtf8(JSON.stringify([id, text]));
}

function restoreUnsignedThinking(value: Record<string, unknown>, path: string): Record<string, unknown> {
  const carrier = value['encrypted_content'];
  if (value['type'] !== 'reasoning' || typeof carrier !== 'string' || !carrier.startsWith(UNSIGNED_THINKING.slice(0, -'v1:'.length))) return value;
  const invalid = () => new WireParseError(`${path}.encrypted_content: invalid unsigned thinking echo`);
  if (!carrier.startsWith(UNSIGNED_THINKING)) throw invalid();
  let pair: unknown;
  try { pair = JSON.parse(utf8FromBase64(carrier.slice(UNSIGNED_THINKING.length))); } catch { throw invalid(); }
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !isRouterReasoningId(pair[0])
    || typeof pair[1] !== 'string' || pair[1] === '' || (value['id'] !== undefined && value['id'] !== pair[0])) throw invalid();
  const [id, text] = pair;
  if (unsignedThinkingEnvelope(id, text) !== carrier) throw invalid();
  for (const [key, type] of [['content', 'reasoning_text'], ['summary', 'summary_text']] as const) {
    const parts = value[key];
    if (parts === undefined) continue;
    if (!Array.isArray(parts)) throw invalid();
    const echo = parts.map((part) => {
      const item = object(part, `${path}.${key}`);
      if (item['type'] !== type || typeof item['text'] !== 'string' || Object.keys(item).length !== 2) throw invalid();
      return item['text'];
    }).join('');
    if (echo !== '' && echo !== text) throw invalid();
  }
  return { ...value, id, content: [{ type: 'reasoning_text', text }], summary: [], encrypted_content: undefined };
}

function envelopedReplayState(encryptedContent: string | null | undefined) {
  if (typeof encryptedContent !== 'string') return undefined;
  if (encryptedContent.startsWith(OPAQUE_ENCRYPTED_CONTENT_ENVELOPE)) return undefined;
  if (encryptedContent.startsWith(MINIMAX_THINKING_ENVELOPE)) {
    const signature = encryptedContent.slice(MINIMAX_THINKING_ENVELOPE.length);
    if (signature === '') throw new WireParseError('$.encrypted_content: empty MiniMax thinking envelope');
    return { type: 'minimax.thinking' as const, signature };
  }
  if (encryptedContent.startsWith(ANTHROPIC_THINKING_ENVELOPE)) {
    return { type: 'anthropic.thinking' as const, signature: encryptedContent.slice(ANTHROPIC_THINKING_ENVELOPE.length) };
  }
  if (encryptedContent.startsWith(ANTHROPIC_REDACTED_THINKING_ENVELOPE)) {
    return { type: 'anthropic.redacted_thinking' as const, data: encryptedContent.slice(ANTHROPIC_REDACTED_THINKING_ENVELOPE.length) };
  }
  if (encryptedContent.startsWith(BEDROCK_REASONING_ENVELOPE)) {
    const signature = encryptedContent.slice(BEDROCK_REASONING_ENVELOPE.length);
    if (signature === '') throw new WireParseError('$.encrypted_content: empty Bedrock reasoning envelope');
    return { type: 'bedrock.reasoning' as const, signature };
  }
  if (encryptedContent.startsWith(BEDROCK_REDACTED_REASONING_ENVELOPE)) {
    const data = encryptedContent.slice(BEDROCK_REDACTED_REASONING_ENVELOPE.length);
    if (data === '') throw new WireParseError('$.encrypted_content: empty Bedrock redacted reasoning envelope');
    return { type: 'bedrock.redacted_reasoning' as const, data };
  }
  if (encryptedContent.startsWith(XAI_REASONING_ENVELOPE)) {
    const blob = encryptedContent.slice(XAI_REASONING_ENVELOPE.length);
    if (blob.length === 0) throw new WireParseError('$.encrypted_content: empty xAI reasoning envelope');
    return { type: 'xai.reasoning' as const, encryptedContent: blob };
  }
  return undefined;
}

function envelopedEncryptedContent(state: ProviderReplayState): string | undefined {
  if (state.type === 'anthropic.thinking') return `${ANTHROPIC_THINKING_ENVELOPE}${state.signature}`;
  if (state.type === 'minimax.thinking') return `${MINIMAX_THINKING_ENVELOPE}${state.signature}`;
  if (state.type === 'anthropic.redacted_thinking') return `${ANTHROPIC_REDACTED_THINKING_ENVELOPE}${state.data}`;
  if (state.type === 'xai.reasoning') return `${XAI_REASONING_ENVELOPE}${state.encryptedContent}`;
  if (state.type === 'bedrock.reasoning') return `${BEDROCK_REASONING_ENVELOPE}${state.signature}`;
  if (state.type === 'bedrock.redacted_reasoning') return `${BEDROCK_REDACTED_REASONING_ENVELOPE}${state.data}`;
  return undefined;
}

function publicFidelityMetadata(decision: FidelityDecision | undefined): Record<string, unknown> {
  if (decision === undefined || decision.policy !== 'best_effort') return {};
  return { [FIDELITY_METADATA_FIELD]: decision };
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WireParseError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new WireParseError(`${path}: expected a string`);
  return value;
}

function finite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new WireParseError(`${path}: expected a finite number`);
  return value;
}

function enumString<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
  path: string,
): Values[number] {
  if (typeof value !== 'string' || !values.includes(value)) {
    throw new WireParseError(`${path}: expected one of ${values.join(', ')}`);
  }
  return value as Values[number];
}

function optionalEnumString<const Values extends readonly string[]>(
  source: Record<string, unknown>,
  key: string,
  values: Values,
  path: string,
  nullable = false,
): Values[number] | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return undefined;
  if (nullable && source[key] === null) return null;
  return enumString(source[key], values, path);
}

/** Validate JSON without rewriting caller-owned keys. */
function exactJson(value: unknown, path = '$'): JsonValue {
  if (Array.isArray(value)) return value.map((entry, index) => exactJson(entry, `${path}[${index}]`));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, exactJson(entry, `${path}.${key}`)]));
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new WireParseError(`${path}: expected finite JSON`);
}

function exactObject(value: unknown, path: string): JsonObject {
  return exactJson(object(value, path), path) as JsonObject;
}

function mapKnownKeys(
  value: Record<string, unknown>,
  mappings: Readonly<Record<string, string>>,
  path: string,
): JsonObject {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [mappings[key] ?? key, exactJson(entry, `${path}.${key}`)]));
}

function mapKnownKeysToWire(
  value: Readonly<Record<string, unknown>>,
  mappings: Readonly<Record<string, string>>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [mappings[key] ?? key, entry]));
}

const WIRE_TO_CANONICAL_KEYS = {
  call_id: 'callId',
  server_label: 'serverLabel',
  container_id: 'containerId',
  approval_request_id: 'approvalRequestId',
  pending_safety_checks: 'pendingSafetyChecks',
  acknowledged_safety_checks: 'acknowledgedSafetyChecks',
  max_output_length: 'maxOutputLength',
  created_by: 'createdBy',
  vector_store_ids: 'vectorStoreIds',
  max_num_results: 'maxNumResults',
  ranking_options: 'rankingOptions',
  user_location: 'userLocation',
  search_context_size: 'searchContextSize',
  display_width: 'displayWidth',
  display_height: 'displayHeight',
  output_format: 'outputFormat',
  output_compression: 'outputCompression',
  input_fidelity: 'inputFidelity',
  server_url: 'serverUrl',
  connector_id: 'connectorId',
  file_ids: 'fileIds',
  encrypted_content: 'encryptedContent',
  allowed_tools: 'allowedTools',
  require_approval: 'requireApproval',
} as const;

const CANONICAL_TO_WIRE_KEYS = Object.fromEntries(
  Object.entries(WIRE_TO_CANONICAL_KEYS).map(([wire, canonical]) => [canonical, wire]),
) as Readonly<Record<string, string>>;

function logprobsFromWire(value: unknown, path: string): readonly {
  readonly token: string;
  readonly logprob: number;
  readonly bytes?: readonly number[] | null;
  readonly topLogprobs?: readonly unknown[];
  readonly textOffset?: number | null;
}[] {
  if (!Array.isArray(value)) throw new WireParseError(`${path}: expected an array`);
  return value.map((entry, index) => {
    const itemPath = `${path}[${index}]`;
    const row = object(entry, itemPath);
    const bytes = row['bytes'];
    if (bytes !== undefined && bytes !== null && (!Array.isArray(bytes) || bytes.some((byte) => !Number.isInteger(byte)))) {
      throw new WireParseError(`${itemPath}.bytes: expected an integer array or null`);
    }
    return attachExtension({
      token: string(row['token'], `${itemPath}.token`),
      logprob: finite(row['logprob'], `${itemPath}.logprob`),
      ...(bytes === null || Array.isArray(bytes) ? { bytes: bytes as readonly number[] | null } : {}),
      ...(Array.isArray(row['top_logprobs']) ? { topLogprobs: logprobsFromWire(row['top_logprobs'], `${itemPath}.top_logprobs`) } : {}),
      ...(row['text_offset'] === null || typeof row['text_offset'] === 'number' ? { textOffset: row['text_offset'] as number | null } : {}),
    }, extensionFor(row, new Set(['token', 'logprob', 'bytes', 'top_logprobs', 'text_offset'])));
  });
}

function logprobsToWire(value: readonly {
  readonly token: string;
  readonly logprob: number;
  readonly bytes?: readonly number[] | null;
  readonly topLogprobs?: readonly unknown[];
  readonly textOffset?: number | null;
  readonly extensions?: Readonly<Record<string, JsonObject>>;
}[], path: string): readonly unknown[] {
  return value.map((entry, index) => mergeExtension({
    token: entry.token,
    logprob: entry.logprob,
    ...(entry.bytes !== undefined ? { bytes: entry.bytes } : {}),
    ...(entry.topLogprobs !== undefined ? { top_logprobs: logprobsToWire(entry.topLogprobs as never, `${path}[${index}].topLogprobs`) } : {}),
    ...(entry.textOffset !== undefined ? { text_offset: entry.textOffset } : {}),
  }, entry, `${path}[${index}]`));
}

function extensionFor(value: Record<string, unknown>, known: ReadonlySet<string>): JsonObject | undefined {
  const residual = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !known.has(key))
      .map(([key, entry]) => [key, exactJson(entry, `$.${key}`)]),
  );
  return Object.keys(residual).length === 0 ? undefined : residual;
}

function attachExtension<T extends object>(value: T, extension: JsonObject | undefined): T {
  return extension === undefined
    ? value
    : { ...value, extensions: { 'openai.responses': extension } };
}

function base64DataUrl(value: string): BinarySource | undefined {
  const inline = parseBase64DataUrl(value);
  return inline === undefined ? undefined : { type: 'base64', ...inline };
}

function binarySource(raw: Record<string, unknown>, family: 'image' | 'file'): BinarySource {
  if (typeof raw['file_id'] === 'string') {
    return {
      type: 'file_id',
      fileId: raw['file_id'],
      ...(typeof raw['media_type'] === 'string' ? { mediaType: raw['media_type'] } : {}),
    };
  }
  const urlKey = family === 'image' ? 'image_url' : 'file_url';
  if (typeof raw[urlKey] === 'string') {
    const url = raw[urlKey];
    return base64DataUrl(url) ?? { type: 'url', url, ...(typeof raw['media_type'] === 'string' ? { mediaType: raw['media_type'] } : {}) };
  }
  if (typeof raw['file_data'] === 'string') {
    // OpenAI documents file_data as a data URL; bare base64 keeps its declared type.
    const inline = base64DataUrl(raw['file_data']);
    if (inline !== undefined) return inline;
    if (/^data:/iu.test(raw['file_data'])) throw new WireParseError(`input_${family}.file_data: expected a base64 data URL`);
    return { type: 'base64', mediaType: typeof raw['media_type'] === 'string' ? raw['media_type'] : 'application/octet-stream', data: raw['file_data'] };
  }
  throw new WireParseError(`input_${family}: expected a URL, file ID, or base64 payload`);
}

function promptCacheBreakpoint(value: Record<string, unknown>, path: string): PromptCacheBreakpoint | undefined {
  if (!Object.prototype.hasOwnProperty.call(value, 'prompt_cache_breakpoint')) return undefined;
  const marker = object(value['prompt_cache_breakpoint'], `${path}.prompt_cache_breakpoint`);
  const unexpected = Object.keys(marker).find((key) => key !== 'mode');
  if (unexpected !== undefined) {
    throw new WireParseError(`${path}.prompt_cache_breakpoint.${unexpected}: unsupported Responses cache breakpoint field`);
  }
  if (marker['mode'] !== 'explicit') {
    throw new WireParseError(`${path}.prompt_cache_breakpoint.mode: expected "explicit"`);
  }
  return { type: 'prompt_cache_breakpoint' };
}

function inputPart(raw: unknown, path: string): InputContentPart {
  const value = object(raw, path);
  const type = string(value['type'], `${path}.type`);
  if (type === 'input_text') {
    const breakpoint = promptCacheBreakpoint(value, path);
    return attachExtension(
      { type, text: string(value['text'], `${path}.text`), ...(breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint }) },
      extensionFor(value, new Set(['type', 'text', 'prompt_cache_breakpoint'])),
    );
  }
  if (type === 'input_image') {
    const breakpoint = promptCacheBreakpoint(value, path);
    return attachExtension({
      type,
      source: binarySource(value, 'image'),
      ...(breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint }),
      ...(Object.prototype.hasOwnProperty.call(value, 'detail')
        ? { detail: value['detail'] === null ? null : enumString(value['detail'], ['auto', 'low', 'high', 'original'], `${path}.detail`) }
        : {}),
    }, extensionFor(value, new Set(['type', 'image_url', 'file_id', 'media_type', 'detail', 'prompt_cache_breakpoint'])));
  }
  if (type === 'input_file') return attachExtension({
    type,
    source: binarySource(value, 'file'),
    ...(value['filename'] === null || typeof value['filename'] === 'string' ? { filename: value['filename'] } : {}),
    ...(Object.prototype.hasOwnProperty.call(value, 'detail')
      ? { detail: value['detail'] === null ? null : enumString(value['detail'], ['auto', 'low', 'high'], `${path}.detail`) }
      : {}),
  }, extensionFor(value, new Set(['type', 'file_url', 'file_id', 'file_data', 'media_type', 'filename', 'detail'])));
  if (type === 'input_audio') {
    const audio = object(value['input_audio'], `${path}.input_audio`);
    const format = string(audio['format'], `${path}.input_audio.format`);
    const mediaType = audioFormatMediaType(format);
    if (mediaType === undefined) throw new WireParseError(`${path}.input_audio.format: expected ${AUDIO_FORMATS.join(', ')} or a MIME type`);
    return attachExtension({
      type,
      source: { type: 'base64', mediaType, data: string(audio['data'], `${path}.input_audio.data`) },
      format,
    }, extensionFor(value, new Set(['type', 'input_audio'])));
  }
  throw new WireParseError(`${path}.type: unsupported Responses input content part ${type}`);
}

function annotationFromWire(raw: unknown, path: string): Annotation {
  const value = object(raw, path);
  const type = string(value['type'], `${path}.type`);
  if (type === 'url_citation') return {
    type,
    url: string(value['url'], `${path}.url`),
    title: typeof value['title'] === 'string' ? value['title'] : '',
    startIndex: typeof value['start_index'] === 'number' ? finite(value['start_index'], `${path}.start_index`) : 0,
    endIndex: typeof value['end_index'] === 'number' ? finite(value['end_index'], `${path}.end_index`) : 0,
  };
  if (type === 'file_citation') return {
    type,
    fileId: string(value['file_id'], `${path}.file_id`),
    filename: typeof value['filename'] === 'string' ? value['filename'] : '',
    index: typeof value['index'] === 'number' ? finite(value['index'], `${path}.index`) : 0,
  };
  if (type === 'container_file_citation') return {
    type,
    containerId: string(value['container_id'], `${path}.container_id`),
    fileId: string(value['file_id'], `${path}.file_id`),
    filename: typeof value['filename'] === 'string' ? value['filename'] : '',
    startIndex: typeof value['start_index'] === 'number' ? finite(value['start_index'], `${path}.start_index`) : 0,
    endIndex: typeof value['end_index'] === 'number' ? finite(value['end_index'], `${path}.end_index`) : 0,
  };
  if (type === 'file_path') return {
    type,
    fileId: string(value['file_id'], `${path}.file_id`),
    index: typeof value['index'] === 'number' ? finite(value['index'], `${path}.index`) : 0,
  };
  return { type: 'provider_citation', dialect: 'openai.responses', citation: exactObject(value, path) };
}

function outputPartFromWire(raw: unknown, path: string): OutputContentPart {
  const value = object(raw, path);
  const type = string(value['type'], `${path}.type`);
  if (type === 'output_text') {
    return attachExtension({
      type,
      text: typeof value['text'] === 'string' ? value['text'] : '',
      annotations: Array.isArray(value['annotations'])
        ? value['annotations'].map((entry, index) => annotationFromWire(entry, `${path}.annotations[${index}]`))
        : [],
      ...(Array.isArray(value['logprobs']) ? { logprobs: logprobsFromWire(value['logprobs'], `${path}.logprobs`) as never } : {}),
    }, extensionFor(value, new Set(['type', 'text', 'annotations', 'logprobs'])));
  }
  if (type === 'refusal') return attachExtension(
    { type, refusal: typeof value['refusal'] === 'string' ? value['refusal'] : '' },
    extensionFor(value, new Set(['type', 'refusal'])),
  );
  if (type === 'reasoning_text') return attachExtension(
    { type, text: typeof value['text'] === 'string' ? value['text'] : '' },
    extensionFor(value, new Set(['type', 'text'])),
  );
  if (type === 'output_audio') {
    const id = typeof value['id'] === 'string' ? value['id'] : undefined;
    return attachExtension({
      type,
      ...(id !== undefined ? { id, providerState: [{ type: 'openai.audio', audioId: id }] as const } : {}),
      ...(value['data'] === null || typeof value['data'] === 'string' ? { data: value['data'] } : {}),
      ...(value['transcript'] === null || typeof value['transcript'] === 'string' ? { transcript: value['transcript'] } : {}),
      ...(value['expires_at'] === null || typeof value['expires_at'] === 'number' ? { expiresAt: value['expires_at'] } : {}),
      ...(value['format'] === null || typeof value['format'] === 'string' ? { format: value['format'] } : {}),
    }, extensionFor(value, new Set(['type', 'id', 'data', 'transcript', 'expires_at', 'format'])));
  }
  throw new WireParseError(`${path}.type: unsupported Responses output content part ${type}`);
}

const TOOL_KEYS = new Set([
  'type', 'name', 'description', 'format', 'search_context_size', 'user_location', 'filters',
  'vector_store_ids', 'max_num_results', 'ranking_options', 'display_width', 'display_height',
  'environment', 'container', 'model', 'quality', 'size', 'output_format', 'output_compression',
  'background', 'input_fidelity', 'moderation', 'config', 'tools',
]);

const CONFIGURED_TOOL_TYPES = new Set(['namespace', 'tool_search', 'deferred']);

function decodeTool(raw: unknown, secrets: SensitiveValueRegistry, path: string): ToolDefinition {
  const value = object(raw, path);
  const type = string(value['type'], `${path}.type`);
  if (type === 'function') {
    const parameters = value['parameters'] === undefined
      ? undefined
      : value['parameters'] === null
        ? null
        : exactObject(value['parameters'], `${path}.parameters`);
    const outputSchema = value['output_schema'] === undefined
      ? undefined
      : value['output_schema'] === null
        ? null
        : exactObject(value['output_schema'], `${path}.output_schema`);
    return attachExtension({
      type,
      name: string(value['name'], `${path}.name`),
      ...(value['description'] === null || typeof value['description'] === 'string' ? { description: value['description'] } : {}),
      ...(parameters !== undefined ? { parameters } : {}),
      ...(value['strict'] === null || typeof value['strict'] === 'boolean' ? { strict: value['strict'] } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      ...(value['allowed_callers'] === null || Array.isArray(value['allowed_callers']) ? { allowedCallers: value['allowed_callers'] as never } : {}),
      ...(value['defer_loading'] === null || typeof value['defer_loading'] === 'boolean' ? { deferLoading: value['defer_loading'] } : {}),
    }, extensionFor(value, new Set(['type', 'name', 'description', 'parameters', 'strict', 'output_schema', 'allowed_callers', 'defer_loading'])));
  }
  if (type === 'mcp') {
    if (Object.hasOwn(value, 'authorization') && typeof value['authorization'] !== 'string') {
      throw new WireParseError(`${path}.authorization: expected a string`);
    }
    const headers = value['headers'] === undefined
      ? undefined
      : Object.fromEntries(Object.entries(object(value['headers'], `${path}.headers`)).map(([name, cleartext]) => {
          if (typeof cleartext !== 'string') throw new WireParseError(`${path}.headers.${name}: expected a string`);
          return [name, secrets.store(cleartext)];
        }));
    return attachExtension({
      type,
      serverLabel: string(value['server_label'], `${path}.server_label`),
      ...(typeof value['server_url'] === 'string' ? { serverUrl: value['server_url'] } : {}),
      ...(typeof value['connector_id'] === 'string' ? { connectorId: value['connector_id'] } : {}),
      ...(typeof value['authorization'] === 'string' ? { authorization: secrets.store(value['authorization']) } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(value['allowed_tools'] !== undefined ? { allowedTools: exactJson(value['allowed_tools'], `${path}.allowed_tools`) as never } : {}),
      ...(value['require_approval'] !== undefined ? { requireApproval: exactJson(value['require_approval'], `${path}.require_approval`) as never } : {}),
    }, extensionFor(value, new Set(['type', 'server_label', 'server_url', 'connector_id', 'authorization', 'headers', 'allowed_tools', 'require_approval'])));
  }
  const extension = extensionFor(value, TOOL_KEYS);
  if (CONFIGURED_TOOL_TYPES.has(type)) {
    const hasConfig = Object.prototype.hasOwnProperty.call(value, 'config');
    const topLevelConfig = Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== 'type' && key !== 'config' && TOOL_KEYS.has(key)),
    );
    if (hasConfig && Object.keys(topLevelConfig).length > 0) {
      throw new WireParseError(`${path}: cannot combine config with top-level configured-tool fields`);
    }
    const rawConfig = hasConfig ? object(value['config'], `${path}.config`) : topLevelConfig;
    const rawTools = rawConfig['tools'];
    let tools: JsonValue | undefined;
    if (rawTools !== undefined) {
      if (!Array.isArray(rawTools)) throw new WireParseError(`${hasConfig ? `${path}.config` : path}.tools: expected an array`);
      tools = rawTools.map((entry, index) => decodeTool(
        entry,
        secrets,
        `${hasConfig ? `${path}.config` : path}.tools[${index}]`,
      )) as unknown as JsonValue;
    }
    const config = {
      ...mapKnownKeys(rawConfig, WIRE_TO_CANONICAL_KEYS, hasConfig ? `${path}.config` : path),
      ...(tools !== undefined ? { tools } : {}),
    };
    return attachExtension({ type, config }, extension) as ToolDefinition;
  }
  const knownValue = Object.fromEntries(Object.entries(value).filter(([key]) => TOOL_KEYS.has(key)));
  const decoded = mapKnownKeys(knownValue, WIRE_TO_CANONICAL_KEYS, path);
  // A Code Interpreter container lists the files to mount as `file_ids`.
  const container = decoded['container'];
  if (type === 'code_interpreter' && container !== null && typeof container === 'object' && !Array.isArray(container)) {
    return attachExtension({ ...decoded, container: mapKnownKeys(container as Record<string, unknown>, WIRE_TO_CANONICAL_KEYS, `${path}.container`) }, extension) as unknown as ToolDefinition;
  }
  return attachExtension(decoded, extension) as unknown as ToolDefinition;
}

const ASSISTANT_ITEM_TYPES = new Set([
  'reasoning', 'function_call', 'custom_tool_call', 'file_search_call', 'web_search_call', 'computer_call',
  'code_interpreter_call', 'image_generation_call', 'mcp_call', 'mcp_list_tools', 'mcp_approval_request',
  'local_shell_call', 'shell_call', 'apply_patch_call', 'tool_search_call', 'program', 'compaction', 'context_compaction',
]);

// A provider-executed tool search returns its output inside the assistant message.
function isAssistantItem(row: Record<string, unknown>): boolean {
  return typeof row['type'] === 'string' && (ASSISTANT_ITEM_TYPES.has(row['type']) || (row['type'] === 'tool_search_output' && row['execution'] === 'server'));
}

const MESSAGE_ROLES = ['user', 'system', 'developer', 'assistant'] as const;
const RESPONSES_MODEL_ITEM_STATUSES = ['in_progress', 'completed', 'incomplete'] as const;
const RESPONSES_ITEM_STATUSES = [
  'in_progress', 'searching', 'interpreting', 'generating', 'completed', 'incomplete', 'failed',
] as const;
const MESSAGE_PHASES = ['commentary', 'final_answer'] as const;

const STRUCTURED_ITEM_KEYS = new Set([
  'type', 'id', 'status', 'role', 'queries', 'results', 'action', 'actions', 'call_id', 'output',
  'pending_safety_checks', 'acknowledged_safety_checks', 'container_id', 'code', 'outputs', 'result',
  'server_label', 'name', 'arguments', 'error', 'approval_request_id', 'approve', 'reason', 'operation',
  'environment', 'caller', 'created_by', 'max_output_length', 'execution', 'tools', 'fingerprint',
  'encrypted_content',
]);

function inputItemFromWire(
  raw: unknown,
  assistantMessageId: string,
  secrets: SensitiveValueRegistry,
  path: string,
): InputItem {
  const value = restoreUnsignedThinking(object(raw, path), path);
  // OpenAI accepts input-message objects in the compact `{ role, content }`
  // form. Native SDK clients use that form for user messages. It is
  // semantically identical to `type: "message"`; synthesize only that
  // discriminator while retaining the strict requirement for every
  // non-message input item.
  const type = value['type'] === undefined && value['role'] !== undefined
    ? 'message'
    : string(value['type'], `${path}.type`);
  const id = typeof value['id'] === 'string' ? value['id'] : undefined;
  if (type === 'item_reference') {
    if (Object.prototype.hasOwnProperty.call(value, 'status')) {
      throw new WireParseError(`${path}.status: unsupported for item_reference`);
    }
    return attachExtension(
      { type, id: string(value['id'], `${path}.id`) },
      extensionFor(value, new Set(['type', 'id'])),
    );
  }
  if (type === 'message') {
    const role = enumString(value['role'], MESSAGE_ROLES, `${path}.role`);
    const status = optionalEnumString(value, 'status', RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`);
    const phase = optionalEnumString(value, 'phase', MESSAGE_PHASES, `${path}.phase`, true);
    if (role !== 'assistant' && phase !== undefined) {
      throw new WireParseError(`${path}.phase: unsupported for ${role} message`);
    }
    const content = value['content'];
    const decodedContent = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part, index) => role === 'assistant'
            ? outputPartFromWire(part, `${path}.content[${index}]`)
            : inputPart(part, `${path}.content[${index}]`))
        : [];
    const common = {
      type,
      ...(id !== undefined ? { id } : {}),
      role,
      content: decodedContent,
      ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}),
    };
    const knownKeys = role === 'assistant'
      ? new Set(['type', 'id', 'role', 'content', 'name', 'status', 'phase'])
      : new Set(['type', 'id', 'role', 'content', 'name', 'phase']);
    return attachExtension(role === 'assistant'
      ? {
          ...common,
          role,
          assistantMessageId,
          ...(status !== undefined ? { status } : {}),
          ...(phase !== undefined ? { phase } : {}),
        }
      : { ...common, role }, extensionFor(value, knownKeys)) as InputItem;
  }
  if (type === 'reasoning') {
    const sentEncryptedContent = value['encrypted_content'] === null || typeof value['encrypted_content'] === 'string'
      ? value['encrypted_content']
      : undefined;
    const wireEncryptedContent = withoutNoReplayStateMarker(sentEncryptedContent, id, path);
    const envelopedState = envelopedReplayState(wireEncryptedContent);
    const encryptedContent = opaqueEncryptedContent(wireEncryptedContent);
    return attachExtension({
      type,
      ...(id !== undefined ? { id } : {}),
      assistantMessageId,
      content: Array.isArray(value['content'])
        ? value['content'].map((part, index) => outputPartFromWire(part, `${path}.content[${index}]`)).filter((part): part is Extract<OutputContentPart, { type: 'reasoning_text' }> => part.type === 'reasoning_text')
        : [],
      summary: Array.isArray(value['summary'])
        ? value['summary'].map((part, index) => {
            const summary = object(part, `${path}.summary[${index}]`);
            if (summary['type'] !== 'summary_text') throw new WireParseError(`${path}.summary[${index}].type: expected summary_text`);
            return { type: 'summary_text' as const, text: string(summary['text'], `${path}.summary[${index}].text`) };
          })
        : [],
      ...(encryptedContent !== undefined && envelopedState === undefined ? { encryptedContent } : {}),
      ...(value['status'] !== undefined
        ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) }
        : {}),
      ...(envelopedState !== undefined
        ? { providerState: [envelopedState] as const }
        : id !== undefined && (!isRouterReasoningId(id) || typeof encryptedContent === 'string')
          ? { providerState: [{ type: 'openai.reasoning', itemId: id, ...(typeof encryptedContent === 'string' ? { encryptedContent } : {}) }] as const }
          : {}),
    }, extensionFor(value, new Set(['type', 'id', 'content', 'summary', 'encrypted_content', 'status'])));
  }
  if (type === 'function_call') {
    let providerState: Extract<InputItem, { type: 'function_call' }>['providerState'];
    if (value['extra_content'] !== undefined) {
      const extra = value['extra_content'];
      const google = extra !== null && typeof extra === 'object' && !Array.isArray(extra)
        ? (extra as Record<string, unknown>)['google'] : undefined;
      const signature = google !== null && typeof google === 'object' && !Array.isArray(google)
        ? (google as Record<string, unknown>)['thought_signature'] : undefined;
      if (extra === null || typeof extra !== 'object' || Array.isArray(extra)
        || Object.keys(extra).length !== 1
        || google === null || typeof google !== 'object' || Array.isArray(google)
        || Object.keys(google).length !== 1
        || typeof signature !== 'string' || signature.length === 0) {
        throw new FidelityError([{ path: `${path}.extra_content`, feature: 'function replay carrier', fidelity: 'unsupported' }]);
      }
      providerState = [{ type: 'google.thought_signature', signature, encoding: 'base64' }];
    }
    return attachExtension({
      type,
      ...(id !== undefined ? { id } : {}),
      assistantMessageId,
      callId: string(value['call_id'], `${path}.call_id`),
      callIdSource: 'provider',
      name: string(value['name'], `${path}.name`),
      arguments: string(value['arguments'], `${path}.arguments`),
      ...(providerState !== undefined ? { providerState } : {}),
      ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}),
      ...(value['caller'] !== undefined ? { caller: exactObject(value['caller'], `${path}.caller`) } : {}),
      ...(value['status'] !== undefined
        ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) }
        : {}),
    }, extensionFor(value, new Set(['type', 'id', 'call_id', 'name', 'arguments', 'namespace', 'caller', 'status', 'extra_content'])));
  }
  if (type === 'function_call_output' || type === 'custom_tool_call_output') return attachExtension({
    type,
    ...(id !== undefined ? { id } : {}),
    callId: string(value['call_id'], `${path}.call_id`),
    output: Array.isArray(value['output'])
      ? value['output'].map((part, index) => inputPart(part, `${path}.output[${index}]`))
      : string(value['output'], `${path}.output`),
    ...(value['is_error'] === null || typeof value['is_error'] === 'boolean' ? { isError: value['is_error'] } : {}),
    ...(typeof value['name'] === 'string' ? { name: value['name'] } : {}),
    ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}),
    ...(value['caller'] !== undefined ? { caller: exactObject(value['caller'], `${path}.caller`) } : {}),
    ...(value['status'] !== undefined
      ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) }
      : {}),
  }, extensionFor(value, new Set(['type', 'id', 'call_id', 'output', 'is_error', 'name', 'namespace', 'caller', 'status']))) as InputItem;
  if (type === 'custom_tool_call') return attachExtension({
    type,
    ...(id !== undefined ? { id } : {}),
    assistantMessageId,
    callId: string(value['call_id'], `${path}.call_id`),
    callIdSource: 'provider',
    name: string(value['name'], `${path}.name`),
    input: string(value['input'], `${path}.input`),
    ...(typeof value['namespace'] === 'string' ? { namespace: value['namespace'] } : {}),
    ...(value['caller'] !== undefined ? { caller: exactObject(value['caller'], `${path}.caller`) } : {}),
    ...(value['status'] !== undefined
      ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) }
      : {}),
  }, extensionFor(value, new Set(['type', 'id', 'call_id', 'name', 'input', 'namespace', 'caller', 'status'])));
  if (type === 'additional_tools') {
    const role = enumString(value['role'], MESSAGE_ROLES, `${path}.role`);
    if (!Array.isArray(value['tools'])) throw new WireParseError(`${path}.tools: expected an array`);
    return attachExtension({
      type,
      ...(id !== undefined ? { id } : {}),
      role,
      ...(role === 'assistant' ? { assistantMessageId } : {}),
      tools: value['tools'].map((entry, index) => decodeTool(entry, secrets, `${path}.tools[${index}]`)),
    }, extensionFor(value, new Set(['type', 'id', 'role', 'tools']))) as InputItem;
  }
  if (type === 'compaction_trigger') return {
    type,
    ...(id !== undefined ? { id } : {}),
    payload: exactObject(Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'type' && key !== 'id')), path),
  };
  if (type === 'context_compaction') return attachExtension({
    type,
    ...(id !== undefined ? { id } : {}),
    assistantMessageId,
    ...(typeof value['encrypted_content'] === 'string' ? { encryptedContent: value['encrypted_content'] } : {}),
    ...(value['status'] !== undefined ? { status: enumString(value['status'], RESPONSES_MODEL_ITEM_STATUSES, `${path}.status`) } : {}),
  }, extensionFor(value, new Set(['type', 'id', 'encrypted_content', 'status'])));
  if (type === 'opaque') throw new WireParseError(`${path}.type: opaque is canonical-only; use the native Responses item type`);
  const knownValue = Object.fromEntries(Object.entries(value).filter(([key]) => STRUCTURED_ITEM_KEYS.has(key)));
  const knownStructuredType = ASSISTANT_ITEM_TYPES.has(type) || [
    'computer_call_output', 'mcp_approval_response', 'local_shell_call_output', 'shell_call_output',
    'apply_patch_call_output', 'tool_search_output', 'program_output',
  ].includes(type);
  if (!knownStructuredType) {
    return { type: 'opaque', ...(id !== undefined ? { id } : {}), assistantMessageId, dialect: 'openai.responses', nativeType: type, data: exactObject(value, path) };
  }
  if (Object.prototype.hasOwnProperty.call(value, 'status')) {
    knownValue['status'] = enumString(value['status'], RESPONSES_ITEM_STATUSES, `${path}.status`);
  }
  const decoded = mapKnownKeys(knownValue, WIRE_TO_CANONICAL_KEYS, path);
  const rawTools = type === 'tool_search_output' ? value['tools'] : undefined;
  return attachExtension({
    ...decoded,
    ...(Array.isArray(rawTools) ? { tools: rawTools.map((entry, index) => decodeTool(entry, secrets, `${path}.tools[${index}]`)) } : {}),
    ...(isAssistantItem(value) ? { assistantMessageId } : {}),
  }, extensionFor(value, STRUCTURED_ITEM_KEYS)) as unknown as InputItem;
}

function decodeItems(value: unknown, secrets: SensitiveValueRegistry, path: string): readonly InputItem[] {
  assertResponsesInputReplay(value, path);
  if (!Array.isArray(value)) throw new WireParseError(`${path}: expected an array`);
  const ids = createCanonicalIdGenerator();
  let assistantMessageId = ids.next('message');
  let inAssistantRun = false;
  return value.map((entry, index) => {
    const row = object(entry, `${path}[${index}]`);
    // Compact `{ role, content }` rows are messages too (see inputItemFromWire).
    const role = row['type'] === 'message' || row['type'] === undefined ? row['role'] : undefined;
    const assistant = role === 'assistant' || isAssistantItem(row);
    if (assistant && !inAssistantRun) assistantMessageId = ids.next('message');
    inAssistantRun = assistant;
    return routerIdentified(inputItemFromWire(entry, assistantMessageId, secrets, `${path}[${index}]`));
  });
}

// A client that switches model mid-conversation echoes the ids the router
// minted for the previous provider. They identify nothing to the next one,
// so they go no further than the router.
function routerIdentified(item: InputItem): InputItem {
  if (item.type === 'item_reference' || item.type === 'reasoning' || item.id === undefined || !isRouterItemId(item.id)) return item;
  return { ...item, idSource: 'router' } as InputItem;
}

function textFromWire(value: unknown, path: string): JsonValue {
  if (value === null) return null;
  const text = object(value, path);
  const decoded: Record<string, JsonValue> = {};
  if (Object.prototype.hasOwnProperty.call(text, 'verbosity')) decoded['verbosity'] = exactJson(text['verbosity'], `${path}.verbosity`);
  if (Object.prototype.hasOwnProperty.call(text, 'format')) {
    if (text['format'] === null) decoded['format'] = null;
    else {
      const format = object(text['format'], `${path}.format`);
      const known = new Set(['type', 'name', 'description', 'schema', 'strict', 'syntax', 'definition']);
      const residual = extensionFor(format, known);
      if (residual !== undefined) throw new WireParseError(`${path}.format: unsupported fields ${Object.keys(residual).join(', ')}`);
      decoded['format'] = {
        type: exactJson(format['type'], `${path}.format.type`),
        ...(Object.prototype.hasOwnProperty.call(format, 'name') ? { name: exactJson(format['name'], `${path}.format.name`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'description') ? { description: exactJson(format['description'], `${path}.format.description`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'schema') ? { schema: exactObject(format['schema'], `${path}.format.schema`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'strict') ? { strict: exactJson(format['strict'], `${path}.format.strict`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'syntax') ? { syntax: exactJson(format['syntax'], `${path}.format.syntax`) } : {}),
        ...(Object.prototype.hasOwnProperty.call(format, 'definition') ? { definition: exactJson(format['definition'], `${path}.format.definition`) } : {}),
      } as JsonObject;
    }
  }
  const extension = extensionFor(text, new Set(['verbosity', 'format']));
  return attachExtension(decoded, extension) as JsonObject;
}

function reasoningFromWire(value: unknown, path: string): JsonValue {
  if (value === null) return null;
  const reasoning = object(value, path);
  const decoded: Record<string, JsonValue> = {};
  for (const key of ['mode', 'effort', 'summary', 'context'] as const) {
    if (Object.prototype.hasOwnProperty.call(reasoning, key)) decoded[key] = exactJson(reasoning[key], `${path}.${key}`);
  }
  if (Object.prototype.hasOwnProperty.call(reasoning, 'budget_tokens')) decoded['budgetTokens'] = exactJson(reasoning['budget_tokens'], `${path}.budget_tokens`);
  return attachExtension(decoded, extensionFor(reasoning, new Set(['mode', 'effort', 'summary', 'context', 'budget_tokens']))) as JsonObject;
}

function toolChoiceTargetFromWire(value: unknown, path: string): JsonObject {
  const target = object(value, path);
  const decoded: Record<string, JsonValue> = {};
  for (const key of ['type', 'name'] as const) {
    if (Object.prototype.hasOwnProperty.call(target, key)) decoded[key] = exactJson(target[key], `${path}.${key}`);
  }
  if (Object.prototype.hasOwnProperty.call(target, 'server_label')) decoded['serverLabel'] = exactJson(target['server_label'], `${path}.server_label`);
  const residual = extensionFor(target, new Set(['type', 'name', 'server_label']));
  if (residual !== undefined) throw new WireParseError(`${path}: unsupported fields ${Object.keys(residual).join(', ')}`);
  return decoded;
}

function toolChoiceFromWire(value: unknown, path: string): JsonValue {
  if (value === null || typeof value === 'string') return exactJson(value, path);
  const choice = object(value, path);
  if (choice['type'] === 'allowed_tools') {
    const residual = extensionFor(choice, new Set(['type', 'mode', 'tools']));
    if (residual !== undefined) throw new WireParseError(`${path}: unsupported fields ${Object.keys(residual).join(', ')}`);
    return {
      type: 'allowed_tools',
      mode: exactJson(choice['mode'], `${path}.mode`),
      tools: Array.isArray(choice['tools'])
        ? choice['tools'].map((entry, index) => toolChoiceTargetFromWire(entry, `${path}.tools[${index}]`))
        : exactJson(choice['tools'], `${path}.tools`),
    } as JsonObject;
  }
  return toolChoiceTargetFromWire(choice, path);
}

const DIRECT_CONTROLS = new Map<string, keyof CanonicalResponseRequest>([
  ['background', 'background'], ['store', 'store'], ['previous_response_id', 'previousResponseId'],
  ['conversation', 'conversation'], ['prompt', 'prompt'], ['truncation', 'truncation'],
  ['context_management', 'contextManagement'], ['user', 'user'],
  ['parallel_tool_calls', 'parallelToolCalls'], ['max_tool_calls', 'maxToolCalls'], ['temperature', 'temperature'],
  ['top_p', 'topP'], ['max_output_tokens', 'maxOutputTokens'],
  ['include', 'include'], ['metadata', 'metadata'], ['service_tier', 'serviceTier'], ['modalities', 'modalities'],
  ['audio', 'audio'], ['seed', 'seed'],
]);

const PUBLIC_REQUEST_KEYS = new Set([
  'model', 'input', 'instructions', 'stream', 'stream_options', 'tools', ...DIRECT_CONTROLS.keys(),
  'text', 'reasoning', 'tool_choice',
  'top_logprobs', 'prompt_cache_key', 'prompt_cache_retention', 'prompt_cache_options',
  'moderation', 'safety_identifier',
]);

export function decodeCanonicalResponsesRequest(
  body: unknown,
  context: PublicIngressContext,
): { readonly value: CanonicalInvocationRequest; readonly warnings: readonly FidelityIssue[] } {
  assertWireRequestBounds(body);
  if (context.request.dialect !== 'openai.responses') throw new WireParseError('Responses public ingress requires openai.responses context');
  const value = object(body, '$');
  const model = string(value['model'], '$.model');
  if (model === '') throw new WireParseError('$.model: expected a non-empty string');
  const input = typeof value['input'] === 'string'
    ? value['input']
    : value['input'] === undefined
      ? []
      : decodeItems(value['input'], context.sensitiveValues, '$.input');
  const request: Record<string, unknown> = { model, input, fidelity: context.request.fidelityPolicy };
  if (value['instructions'] === null || typeof value['instructions'] === 'string') request['instructions'] = value['instructions'];
  else if (Array.isArray(value['instructions'])) request['instructions'] = decodeItems(value['instructions'], context.sensitiveValues, '$.instructions');
  if (value['stream'] === null || typeof value['stream'] === 'boolean') request['stream'] = value['stream'];
  if (value['stream_options'] === null) request['streamOptions'] = null;
  else if (value['stream_options'] !== undefined) {
    const options = object(value['stream_options'], '$.stream_options');
    const residual = extensionFor(options, new Set(['include_obfuscation', 'include_usage']));
    if (residual !== undefined) throw new WireParseError(`$.stream_options: unsupported fields ${Object.keys(residual).join(', ')}`);
    request['streamOptions'] = {
      ...(Object.prototype.hasOwnProperty.call(options, 'include_obfuscation') ? { includeObfuscation: exactJson(options['include_obfuscation'], '$.stream_options.include_obfuscation') } : {}),
      ...(Object.prototype.hasOwnProperty.call(options, 'include_usage') ? { includeUsage: exactJson(options['include_usage'], '$.stream_options.include_usage') } : {}),
    };
  }
  if (value['tools'] === null) request['tools'] = null;
  else if (Array.isArray(value['tools'])) request['tools'] = value['tools'].map((entry, index) => decodeTool(entry, context.sensitiveValues, `$.tools[${index}]`));
  for (const [wireKey, canonicalKey] of DIRECT_CONTROLS) {
    if (Object.prototype.hasOwnProperty.call(value, wireKey)) request[canonicalKey] = exactJson(value[wireKey], `$.${wireKey}`);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'text')) request['text'] = textFromWire(value['text'], '$.text');
  if (Object.prototype.hasOwnProperty.call(value, 'reasoning')) request['reasoning'] = reasoningFromWire(value['reasoning'], '$.reasoning');
  if (Object.prototype.hasOwnProperty.call(value, 'tool_choice')) request['toolChoice'] = toolChoiceFromWire(value['tool_choice'], '$.tool_choice');
  // A null top_logprobs is OpenAI's unset default: it asks for no logprobs.
  const topLogprobs = value['top_logprobs'] ?? undefined;
  const include = request['include'];
  if (topLogprobs !== undefined && (typeof topLogprobs !== 'number' || !Number.isFinite(topLogprobs))) {
    throw new WireParseError('$.top_logprobs: expected a finite number or null');
  }
  if (topLogprobs !== undefined || (Array.isArray(include) && include.includes('message.output_text.logprobs'))) {
    request['logprobs'] = { enabled: true, ...(topLogprobs === undefined ? {} : { topLogprobs }) };
  }
  const promptCache: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(value, 'prompt_cache_key')) promptCache['key'] = value['prompt_cache_key'];
  if (Object.prototype.hasOwnProperty.call(value, 'prompt_cache_retention')) promptCache['retention'] = value['prompt_cache_retention'];
  if (value['prompt_cache_options'] !== undefined && value['prompt_cache_options'] !== null) {
    const options = object(value['prompt_cache_options'], '$.prompt_cache_options');
    if (Object.prototype.hasOwnProperty.call(options, 'mode')) promptCache['mode'] = options['mode'];
    if (Object.prototype.hasOwnProperty.call(options, 'ttl')) promptCache['ttl'] = options['ttl'];
    const residual = extensionFor(options, new Set(['mode', 'ttl']));
    if (residual !== undefined) promptCache['extensions'] = { 'openai.responses': residual };
  } else if (value['prompt_cache_options'] === null) {
    throw new WireParseError('$.prompt_cache_options: expected an object when present');
  }
  if (Object.keys(promptCache).length > 0) request['promptCache'] = promptCache;
  const openai: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(value, 'moderation')) openai['moderation'] = exactJson(value['moderation'], '$.moderation');
  if (Object.prototype.hasOwnProperty.call(value, 'safety_identifier')) openai['safetyIdentifier'] = value['safety_identifier'];
  if (Object.keys(openai).length > 0) request['providerOptions'] = { openai };
  const extension = extensionFor(value, PUBLIC_REQUEST_KEYS);
  if (extension !== undefined) request['extensions'] = { 'openai.responses': extension };
  const invocation: CanonicalInvocationRequest = {
    request: request as unknown as CanonicalResponseRequest,
    ingress: context.request,
  };
  assertCanonicalInvocationRequest(invocation);
  return { value: invocation, warnings: [] };
}

function annotationToWire(annotation: Annotation): unknown {
  if (annotation.type === 'provider_citation') {
    if (annotation.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.annotation', feature: annotation.dialect, fidelity: 'unsupported' }]);
    return annotation.citation;
  }
  if (annotation.type === 'url_citation') return { type: annotation.type, url: annotation.url, title: annotation.title, start_index: annotation.startIndex, end_index: annotation.endIndex };
  if (annotation.type === 'file_citation') return { type: annotation.type, file_id: annotation.fileId, filename: annotation.filename, index: annotation.index };
  if (annotation.type === 'container_file_citation') return { type: annotation.type, container_id: annotation.containerId, file_id: annotation.fileId, filename: annotation.filename, start_index: annotation.startIndex, end_index: annotation.endIndex };
  return { type: annotation.type, file_id: annotation.fileId, index: annotation.index };
}

function outputPartToWire(part: OutputContentPart, path: string): unknown {
  if (part.type === 'output_text') {
    if (part.providerState !== undefined) throw new FidelityError([{ path: `${path}.providerState`, feature: part.providerState[0].type, fidelity: 'unsupported' }]);
    return mergeExtension({
      type: part.type,
      text: part.text,
      annotations: part.annotations.map(annotationToWire),
      ...(part.logprobs !== undefined ? { logprobs: logprobsToWire(part.logprobs, `${path}.logprobs`) } : {}),
    }, part, path);
  }
  if (part.type === 'refusal') return mergeExtension({ type: part.type, refusal: part.refusal }, part, path);
  if (part.type === 'reasoning_text') {
    if (part.providerState !== undefined) throw new FidelityError([{ path: `${path}.providerState`, feature: part.providerState[0].type, fidelity: 'unsupported' }]);
    return mergeExtension({ type: part.type, text: part.text }, part, path);
  }
  if (part.type === 'output_media') throw new FidelityError([{ path, feature: 'output_media', fidelity: 'unsupported' }]);
  const state = part.providerState?.[0];
  if (state !== undefined && state.type !== 'openai.audio') throw new FidelityError([{ path: `${path}.providerState`, feature: state.type, fidelity: 'unsupported' }]);
  if (state?.type === 'openai.audio' && part.id != null && state.audioId !== part.id) {
    throw new FidelityError([{ path: `${path}.providerState`, feature: 'audio ID mismatch', fidelity: 'unsupported' }]);
  }
  return mergeExtension({
    type: part.type,
    ...(part.id !== undefined ? { id: part.id } : state?.type === 'openai.audio' ? { id: state.audioId } : {}),
    ...(part.data !== undefined ? { data: part.data } : {}),
    ...(part.transcript !== undefined ? { transcript: part.transcript } : {}),
    ...(part.expiresAt !== undefined ? { expires_at: part.expiresAt } : {}),
    ...(part.format !== undefined ? { format: part.format } : {}),
  }, part, path);
}

function toolToWire(tool: ToolDefinition, path: string): unknown {
  if (tool.type === 'mcp' && (tool.authorization !== undefined || tool.headers !== undefined)) {
    throw new FidelityError([{ path, feature: 'sensitive MCP credentials in public response', fidelity: 'unsupported' }]);
  }
  if (tool.type === 'function') return mergeExtension({
    type: tool.type,
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(Object.prototype.hasOwnProperty.call(tool, 'parameters') ? { parameters: tool.parameters } : {}),
    ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    ...(tool.outputSchema !== undefined ? { output_schema: tool.outputSchema } : {}),
    ...(tool.allowedCallers !== undefined ? { allowed_callers: tool.allowedCallers } : {}),
    ...(tool.deferLoading !== undefined ? { defer_loading: tool.deferLoading } : {}),
  }, tool, path);
  if (tool.type === 'namespace' || tool.type === 'tool_search' || tool.type === 'deferred') {
    const nested = tool.config['tools'];
    if (nested !== undefined && !Array.isArray(nested)) {
      throw new FidelityError([{ path: `${path}.config.tools`, feature: 'non-array configured tools', fidelity: 'unsupported' }]);
    }
    const { tools: _tools, ...config } = tool.config;
    const wireConfig = mapKnownKeysToWire(config, CANONICAL_TO_WIRE_KEYS);
    if ('type' in wireConfig) {
      throw new FidelityError([{ path: `${path}.config.type`, feature: 'canonical field override', fidelity: 'unsupported' }]);
    }
    return mergeExtension({
      type: tool.type,
      ...wireConfig,
      ...(Array.isArray(nested)
        ? { tools: nested.map((entry, index) => toolToWire(entry as unknown as ToolDefinition, `${path}.config.tools[${index}]`)) }
        : {}),
    }, tool, path);
  }
  const { extensions: _extensions, ...rest } = tool;
  if (tool.type === 'code_interpreter' && typeof tool.container === 'object') {
    return mergeExtension({ ...mapKnownKeysToWire(rest, CANONICAL_TO_WIRE_KEYS), container: mapKnownKeysToWire(tool.container, CANONICAL_TO_WIRE_KEYS) }, tool, path);
  }
  return mergeExtension(mapKnownKeysToWire(rest, CANONICAL_TO_WIRE_KEYS), tool, path);
}

/** Request facts the Responses egress needs beyond the canonical result. */
export interface ResponsesEgressOptions {
  /** The request's include named reasoning.encrypted_content. */
  readonly encryptedReasoningRequested?: boolean;
  readonly providerDialectId?: string;
}

function outputItemToWire(item: OutputItem, path: string, options: ResponsesEgressOptions = {}): unknown {
  if (item.type === 'opaque') {
    if (item.dialect !== 'openai.responses') throw new FidelityError([{ path, feature: item.dialect, fidelity: 'unsupported' }]);
    const wire = item.data as Record<string, unknown>;
    return { ...wire, type: item.nativeType, id: item.id };
  }
  const status = 'status' in item && item.status !== undefined ? { status: item.status } : {};
  if (item.type === 'message') return mergeExtension({
    type: item.type,
    id: item.id,
    role: item.role,
    ...status,
    content: typeof item.content === 'string' ? item.content : item.content.map((part, index) => outputPartToWire(part, `${path}.content[${index}]`)),
    ...(item.phase !== undefined ? { phase: item.phase } : {}),
    ...(item.name !== undefined ? { name: item.name } : {}),
  }, item, path);
  if (item.type === 'reasoning') {
    const state = item.providerState?.[0];
    if (item.providerState !== undefined && item.providerState.length !== 1) throw new FidelityError([{ path: `${path}.providerState`, feature: 'provider replay state cardinality', fidelity: 'unsupported' }]);
    if (state?.type === 'xai.reasoning' && item.encryptedContent != null) throw new FidelityError([{ path: `${path}.encryptedContent`, feature: 'xAI reasoning with unenveloped encrypted content', fidelity: 'unsupported' }]);
    if (state?.type === 'openai.reasoning' && state.itemId !== item.id) throw new FidelityError([{ path: `${path}.providerState`, feature: 'reasoning item ID mismatch', fidelity: 'unsupported' }]);
    if (state?.type === 'openai.reasoning' && state.encryptedContent !== undefined && item.encryptedContent != null && state.encryptedContent !== item.encryptedContent) {
      throw new FidelityError([{ path: `${path}.providerState`, feature: 'reasoning encrypted content mismatch', fidelity: 'unsupported' }]);
    }
    const opaque = item.encryptedContent ?? (state?.type === 'openai.reasoning' ? state.encryptedContent : undefined);
    const stateless = options.encryptedReasoningRequested === true && state === undefined && item.encryptedContent == null && isRouterReasoningId(item.id);
    const unsigned = stateless && options.providerDialectId === 'anthropic.messages' && item.summary.length === 0
      && item.content.length === 1 && item.content[0]!.text !== '' && item.content[0]!.providerState === undefined;
    const encryptedContent = typeof opaque === 'string' ? publicOpaqueEncryptedContent(opaque)
      : opaque ?? (state !== undefined && state.type !== 'openai.reasoning' ? envelopedEncryptedContent(state)
        : unsigned ? unsignedThinkingEnvelope(item.id, item.content[0]!.text)
        : stateless ? NO_REPLAY_STATE_MARKER : undefined);
    const summary = item.summary.length > 0
      ? item.summary
      : state?.type === 'anthropic.thinking' || state?.type === 'minimax.thinking'
        ? item.content.map((part) => ({ type: 'summary_text' as const, text: part.text }))
        : item.summary;
    return mergeExtension({
      type: item.type,
      id: item.id,
      ...status,
      content: item.content.map((part, index) => outputPartToWire(part, `${path}.content[${index}]`)),
      summary: summary.map((part) => ({ type: 'summary_text', text: part.text })),
      ...(encryptedContent !== undefined && encryptedContent !== null ? { encrypted_content: encryptedContent } : {}),
    }, item, path);
  }
  if (item.type === 'function_call') {
    const state = item.providerState?.[0];
    if (item.providerState !== undefined && (item.providerState.length !== 1 || state?.type !== 'google.thought_signature' || state.signature.length === 0)) {
      throw new FidelityError([{ path: `${path}.providerState`, feature: state?.type ?? 'provider replay state cardinality', fidelity: 'unsupported' }]);
    }
    return mergeExtension({
      type: item.type,
      id: item.id,
      ...status,
      call_id: item.callId,
      name: item.name,
      arguments: item.arguments,
      ...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
      ...(item.caller !== undefined ? { caller: item.caller } : {}),
      ...(state === undefined ? {} : { extra_content: { google: { thought_signature: state.signature } } }),
    }, item, path);
  }
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') return mergeExtension({
    type: item.type,
    id: item.id,
    ...status,
    call_id: item.callId,
    output: typeof item.output === 'string' ? item.output : item.output.map((part, index) => inputPartToWire(part, `${path}.output[${index}]`)),
    ...('isError' in item && item.isError !== undefined ? { is_error: item.isError } : {}),
    ...('name' in item && item.name !== undefined ? { name: item.name } : {}),
    ...('namespace' in item && item.namespace !== undefined ? { namespace: item.namespace } : {}),
    ...(item.caller !== undefined ? { caller: item.caller } : {}),
  }, item, path);
  if (item.type === 'custom_tool_call') return mergeExtension({
    type: item.type,
    id: item.id,
    ...status,
    call_id: item.callId,
    name: item.name,
    input: item.input,
    ...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
    ...(item.caller !== undefined ? { caller: item.caller } : {}),
  }, item, path);
  if (item.type === 'additional_tools') return mergeExtension({
    type: item.type,
    id: item.id,
    role: item.role,
    ...status,
    tools: item.tools.map((entry, index) => toolToWire(entry, `${path}.tools[${index}]`)),
  }, item, path);
  if (item.type === 'compaction') return mergeExtension({ type: item.type, id: item.id, ...status, encrypted_content: item.encryptedContent }, item, path);
  if (item.type === 'context_compaction') return mergeExtension({ type: item.type, id: item.id, ...status, ...(item.encryptedContent !== undefined ? { encrypted_content: item.encryptedContent } : {}) }, item, path);
  const internal = item as unknown as Record<string, unknown>;
  const {
    assistantMessageId: _assistantMessageId,
    idSource: _idSource,
    extensions: _extensions,
    providerState: replayState,
    ...rest
  } = internal;
  if (replayState !== undefined) throw new FidelityError([{ path: `${path}.providerState`, feature: 'provider replay state', fidelity: 'unsupported' }]);
  if (item.type === 'tool_search_output') {
    const { tools: _tools, ...fields } = rest;
    return mergeExtension({
      ...mapKnownKeysToWire(fields, CANONICAL_TO_WIRE_KEYS),
      tools: item.tools.map((entry, index) => toolToWire(entry, `${path}.tools[${index}]`)),
    }, item, path);
  }
  return mergeExtension(mapKnownKeysToWire(rest, CANONICAL_TO_WIRE_KEYS), item, path);
}

function inputPartToWire(part: InputContentPart, path: string): unknown {
  if (part.type === 'input_text' || part.type === 'input_image') {
    const extension = part.extensions?.['openai.responses'];
    if (extension !== undefined && Object.prototype.hasOwnProperty.call(extension, 'prompt_cache_breakpoint')) {
      throw new FidelityError([{ path: `${path}.extensions.openai.responses.prompt_cache_breakpoint`, feature: 'untyped Responses prompt-cache breakpoint', fidelity: 'unsupported' }]);
    }
    const breakpoint = part.promptCacheBreakpoint;
    if (breakpoint?.ttl !== undefined) {
      throw new FidelityError([{ path: `${path}.promptCacheBreakpoint.ttl`, feature: 'per-part prompt-cache TTL', fidelity: 'unsupported' }]);
    }
    if (part.type === 'input_text') return mergeExtension({
      type: part.type,
      text: part.text,
      ...(breakpoint === undefined ? {} : { prompt_cache_breakpoint: { mode: 'explicit' } }),
    }, part, path);
  }
  if (part.type === 'input_video') throw new FidelityError([{ path, feature: part.type, fidelity: 'unsupported' }]);
  if (part.type === 'input_audio') {
    if (part.source.type !== 'base64') throw new FidelityError([{ path, feature: 'non-base64 input audio', fidelity: 'unsupported' }]);
    return mergeExtension({ type: part.type, input_audio: { data: part.source.data, format: openAiAudioFormat(part) } }, part, path);
  }
  const family = part.type === 'input_image' ? 'image' : 'file';
  const source = part.source.type === 'file_id'
    ? { file_id: part.source.fileId, ...(part.source.mediaType !== undefined ? { media_type: part.source.mediaType } : {}) }
    : part.source.type === 'url'
      ? { [family === 'image' ? 'image_url' : 'file_url']: part.source.url, ...(part.source.mediaType !== undefined ? { media_type: part.source.mediaType } : {}) }
      : family === 'image'
        ? { image_url: `data:${part.source.mediaType};base64,${part.source.data}` }
        : { file_data: part.source.data, media_type: part.source.mediaType };
  return mergeExtension({
    type: part.type,
    ...source,
    ...('detail' in part && part.detail !== undefined ? { detail: part.detail } : {}),
    ...(part.type === 'input_file' && part.filename !== undefined ? { filename: part.filename } : {}),
    ...(part.type === 'input_image' && part.promptCacheBreakpoint !== undefined ? { prompt_cache_breakpoint: { mode: 'explicit' } } : {}),
  }, part, path);
}

function reasoningToWire(value: NonNullable<CanonicalResponseRequest['reasoning']>, path: string): unknown {
  return mergeExtension({
    ...(value.mode !== undefined ? { mode: value.mode } : {}),
    ...(value.effort !== undefined ? { effort: value.effort } : {}),
    ...(value.summary !== undefined ? { summary: value.summary } : {}),
    ...(value.context !== undefined ? { context: value.context } : {}),
    ...(value.budgetTokens !== undefined ? { budget_tokens: value.budgetTokens } : {}),
  }, value, path);
}

function controlToWire(key: keyof CanonicalResponseRequest, value: unknown, path: string): unknown {
  if (key === 'text') return value === null ? null : textToWire(value as NonNullable<CanonicalResponseRequest['text']>, path);
  if (key === 'reasoning') return value === null ? null : reasoningToWire(value as NonNullable<CanonicalResponseRequest['reasoning']>, path);
  if (key === 'toolChoice') return value === null ? null : toolChoiceToWire(value as NonNullable<CanonicalResponseRequest['toolChoice']>);
  if (key === 'tools') return value === null ? null : (value as readonly ToolDefinition[]).map((tool, index) => toolToWire(tool, `${path}[${index}]`));
  if (key === 'promptCache') {
    if (value === null) return null;
    const cache = value as NonNullable<CanonicalResponseRequest['promptCache']>;
    return mergeExtension({
      ...(cache.key !== undefined ? { key: cache.key } : {}),
      ...(cache.retention !== undefined ? { retention: cache.retention } : {}),
      ...(cache.mode !== undefined ? { mode: cache.mode } : {}),
      ...(cache.ttl !== undefined ? { ttl: cache.ttl } : {}),
    }, cache, path);
  }
  return value;
}

function unsupportedUsageDetail(
  details: NonNullable<Usage['inputTokensDetails']> | NonNullable<Usage['outputTokensDetails']>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  const record = details as Readonly<Record<string, unknown>>;
  const key = Object.keys(details).find((candidate) => candidate !== 'extensions'
    && record[candidate] !== undefined
    && record[candidate] !== 0
    && !allowed.has(candidate));
  if (key !== undefined || details.extensions !== undefined) {
    throw new FidelityError([{
      path: `${path}.${key ?? 'extensions'}`,
      feature: 'usage detail without a Responses wire carrier',
      fidelity: 'unsupported',
    }]);
  }
}

function inputUsageDetailsToWire(details: NonNullable<Usage['inputTokensDetails']>, path: string): Record<string, unknown> {
  unsupportedUsageDetail(details, new Set(['cachedTokens', 'cacheWriteTokens']), path);
  return {
    cached_tokens: details.cachedTokens ?? 0,
    cache_write_tokens: details.cacheWriteTokens ?? 0,
  };
}

function outputUsageDetailsToWire(
  details: NonNullable<Usage['outputTokensDetails']>,
  outputTokens: number,
  path: string,
): Record<string, unknown> {
  unsupportedUsageDetail(details, new Set(['reasoningTokens', 'answerTokens']), path);
  const reasoningTokens = details.reasoningTokens ?? 0;
  if (details.answerTokens !== undefined && details.answerTokens !== outputTokens - reasoningTokens) {
    throw new FidelityError([{
      path: `${path}.answerTokens`,
      feature: 'answer token detail not recoverable from Responses output and reasoning totals',
      fidelity: 'unsupported',
      reason: `expected ${outputTokens - reasoningTokens} from outputTokens - reasoningTokens`,
    }]);
  }
  return { reasoning_tokens: reasoningTokens };
}

// Both details objects are always emitted, with 0 for a count the upstream did
// not report: OpenAI's SDKs type them as required on `ResponseUsage`.
function usageToWire(usage: Usage): Record<string, unknown> {
  return mergeExtension({
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    input_tokens_details: inputUsageDetailsToWire(usage.inputTokensDetails ?? {}, '$.usage.inputTokensDetails'),
    output_tokens_details: outputUsageDetailsToWire(usage.outputTokensDetails ?? {}, usage.outputTokens, '$.usage.outputTokensDetails'),
  }, usage, '$.usage');
}

function responseIssues(result: ModelInvocationResult): FidelityIssue[] {
  const coordinate = result.coordinates[0];
  if (result.responses.length !== 1 || result.coordinates.length !== 1 || coordinate?.responseIndex !== 0 || coordinate.inputIndex !== 0 || coordinate.candidateIndex !== 0) {
    return [{ path: '$.responses', feature: 'multiple response coordinates', fidelity: 'unsupported', reason: 'Responses public egress requires exactly one (0,0) response' }];
  }
  return [];
}

function incompleteDetails(response: CanonicalResponse): JsonObject | null | undefined {
  if (response.incompleteDetails !== undefined) return response.incompleteDetails;
  if (response.status !== 'incomplete') return undefined;
  const reason = response.termination?.nativeReason
    ?? (response.termination?.reason === 'length' ? 'max_output_tokens' : response.termination?.reason === 'content_filter' ? 'content_filter' : undefined);
  return reason === undefined ? undefined : { reason };
}

export function encodeCanonicalResponsesResponse(
  result: ModelInvocationResult,
  context: IngressRequestContext,
  options: ResponsesEgressOptions = {},
): ResponsesPublicWireResponse {
  if (context.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.ingress.dialect', feature: context.dialect, fidelity: 'unsupported' }]);
  assertModelInvocationResult(result);
  const issues = responseIssues(result);
  if (issues.length > 0) throw new FidelityError(issues);
  const response = result.responses[0] as CanonicalResponse;
  const details = incompleteDetails(response);
  const controls: Record<string, unknown> = {};
  const responseControlKeys = [
    ['tools', 'tools'], ['temperature', 'temperature'], ['topP', 'top_p'], ['maxOutputTokens', 'max_output_tokens'],
    ['toolChoice', 'tool_choice'], ['parallelToolCalls', 'parallel_tool_calls'], ['maxToolCalls', 'max_tool_calls'],
    ['text', 'text'], ['reasoning', 'reasoning'], ['metadata', 'metadata'], ['serviceTier', 'service_tier'],
    ['truncation', 'truncation'], ['conversation', 'conversation'], ['store', 'store'], ['background', 'background'],
    ['prompt', 'prompt'], ['user', 'user'], ['include', 'include'], ['modalities', 'modalities'], ['audio', 'audio'],
  ] as const satisfies readonly (readonly [keyof CanonicalResponseRequest, string])[];
  for (const [key, wireKey] of responseControlKeys) {
    const value = response[key];
    if (value !== undefined) controls[wireKey] = controlToWire(key, value, `$.responses[0].${key}`);
  }
  if (response.logprobs !== undefined && response.logprobs !== null && response.logprobs.topLogprobs !== undefined) {
    controls['top_logprobs'] = response.logprobs.topLogprobs;
  }
  const wire = {
    id: response.id,
    object: 'response',
    created_at: response.createdAt,
    ...(response.completedAt !== undefined ? { completed_at: response.completedAt } : {}),
    model: response.model,
    status: response.status,
    output: response.output.map((item, index) => outputItemToWire(item, `$.responses[0].output[${index}]`, options)),
    ...(response.usage !== undefined ? { usage: response.usage === null ? null : usageToWire(response.usage) } : {}),
    ...(response.error !== undefined ? { error: response.error === null ? null : mergeExtension({
      code: response.error.code,
      message: response.error.message,
      ...(response.error.param !== undefined ? { param: response.error.param } : {}),
    }, response.error, '$.responses[0].error') } : {}),
    ...(details !== undefined ? { incomplete_details: details } : {}),
    ...(response.instructions !== undefined ? { instructions: typeof response.instructions === 'string' || response.instructions === null ? response.instructions : response.instructions.map((item, index) => inputItemToWire(item, `$.instructions[${index}]`)) } : {}),
    ...(response.previousResponseId !== undefined ? { previous_response_id: response.previousResponseId } : {}),
    ...controls,
    ...publicFidelityMetadata(result.fidelity ?? result.invocation?.fidelity),
  };
  return mergeExtension(wire, response, '$.responses[0]');
}

export function inputItemToWire(item: InputItem, path: string): unknown {
  if (item.type === 'item_reference') return mergeExtension({ type: item.type, id: item.id }, item, path);
  if (item.type === 'compaction_trigger') {
    if (Object.hasOwn(item.payload, 'type')) throw new FidelityError([{ path: `${path}.payload.type`, feature: 'compaction payload cannot replace its item type', fidelity: 'unsupported' }]);
    if (Object.hasOwn(item.payload, 'id')) throw new FidelityError([{ path: `${path}.payload.id`, feature: 'compaction payload cannot replace its item id', fidelity: 'unsupported' }]);
    return mergeExtension({
      type: item.type,
      ...(item.id !== undefined ? { id: item.id } : {}),
      ...item.payload,
    }, item, path);
  }
  if (item.type === 'message') {
    const content = typeof item.content === 'string'
      ? item.content
      : item.role === 'assistant'
        ? item.content.map((part, index) => outputPartToWire(part, `${path}.content[${index}]`))
        : item.content.map((part, index) => inputPartToWire(part, `${path}.content[${index}]`));
    return mergeExtension({
      type: item.type,
      ...(item.id !== undefined ? { id: item.id } : {}),
      role: item.role,
      content,
      ...(item.name !== undefined ? { name: item.name } : {}),
      ...('status' in item && item.status !== undefined ? { status: item.status } : {}),
      ...(item.role === 'assistant' && item.phase !== undefined ? { phase: item.phase } : {}),
    }, item, path);
  }
  if (item.id === undefined) {
    const synthetic = { ...item, id: '' } as OutputItem;
    const wire = outputItemToWire(synthetic, path) as Record<string, unknown>;
    delete wire['id'];
    return wire;
  }
  return outputItemToWire(item as OutputItem, path);
}

export function encodeCanonicalResponsesEvent(
  wrapped: ModelStreamEvent,
  context: IngressRequestContext,
  options: ResponsesEgressOptions = {},
): readonly ResponsesPublicWireEvent[] {
  if (context.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.ingress.dialect', feature: context.dialect, fidelity: 'unsupported' }]);
  assertModelStreamEvent(wrapped);
  if (!isCandidateModelStreamEvent(wrapped)) throw new FidelityError([{ path: '$.stream', feature: 'invocation-level terminal', fidelity: 'unsupported' }]);
  if (wrapped.responseIndex !== 0 || wrapped.inputIndex !== 0 || wrapped.candidateIndex !== 0) {
    throw new FidelityError([{ path: '$.stream', feature: 'multiple response coordinates', fidelity: 'unsupported' }]);
  }
  const event = wrapped.event;
  if (event.obfuscation !== undefined) {
    throw new FidelityError([{
      path: '$.event.obfuscation',
      feature: 'obfuscation on a Responses event variant without that wire field',
      fidelity: 'unsupported',
    }]);
  }
  const base = {
    type: event.type,
    sequence_number: event.sequenceNumber,
    ...publicFidelityMetadata(streamFidelityReport(wrapped.invocation?.fidelity ?? wrapped.fidelity)),
  };
  if (event.type === 'response.created' || event.type === 'response.queued' || event.type === 'response.in_progress' || event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
    if (event.response.id !== event.responseId) throw new FidelityError([{ path: '$.event.response.id', feature: 'response ID mismatch', fidelity: 'unsupported' }]);
    return [{ ...base, response: encodeCanonicalResponsesResponse({ responses: [event.response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }, context, options) }];
  }
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') return [{ ...base, output_index: event.outputIndex, item: outputItemToWire(event.item, '$.event.item', options) }];
  if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') return [{ ...base, item_id: event.itemId, output_index: event.outputIndex, content_index: event.contentIndex, part: outputPartToWire(event.part, '$.event.part') }];
  if (event.type === 'response.output_text.delta' || event.type === 'response.output_text.done') return [{
    ...base,
    item_id: event.itemId,
    output_index: event.outputIndex,
    content_index: event.contentIndex,
    ...(event.delta !== undefined ? { delta: event.delta } : {}),
    ...(event.text !== undefined ? { text: event.text } : {}),
    logprobs: event.logprobs === undefined ? [] : logprobsToWire(event.logprobs, '$.event.logprobs'),
  }];
  if (event.type === 'response.refusal.delta' || event.type === 'response.refusal.done') return [{ ...base, item_id: event.itemId, output_index: event.outputIndex, content_index: event.contentIndex, ...(event.delta !== undefined ? { delta: event.delta } : {}), ...(event.refusal !== undefined ? { refusal: event.refusal } : {}) }];
  if (event.type === 'response.reasoning_text.delta' || event.type === 'response.reasoning_text.done' || event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_summary_text.done') return [{
    ...base,
    item_id: event.itemId,
    output_index: event.outputIndex,
    ...(event.type.includes('summary') ? { summary_index: event.summaryIndex ?? event.contentIndex } : { content_index: event.contentIndex }),
    ...(event.delta !== undefined ? { delta: event.delta } : {}),
    ...(event.text !== undefined ? { text: event.text } : {}),
  }];
  if (event.type === 'response.reasoning_summary_part.added' || event.type === 'response.reasoning_summary_part.done') return [{ ...base, item_id: event.itemId, output_index: event.outputIndex, summary_index: event.summaryIndex, part: { type: 'summary_text', text: event.part.text } }];
  if (event.type === 'response.audio.delta' || event.type === 'response.audio.done') return [{
    ...base,
    response_id: event.responseId,
    ...(event.type === 'response.audio.delta' && event.delta !== undefined ? { delta: event.delta } : {}),
  }];
  if (event.type === 'response.audio.transcript.delta' || event.type === 'response.audio.transcript.done') return [{
    ...base,
    response_id: event.responseId,
    ...(event.type === 'response.audio.transcript.delta' && event.delta !== undefined ? { delta: event.delta } : {}),
  }];
  if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done' || event.type === 'response.custom_tool_call_input.delta' || event.type === 'response.custom_tool_call_input.done' || event.type === 'response.mcp_call_arguments.delta' || event.type === 'response.mcp_call_arguments.done' || event.type === 'response.code_interpreter_call_code.delta' || event.type === 'response.code_interpreter_call_code.done') return [{
    ...base,
    item_id: event.itemId,
    output_index: event.outputIndex,
    ...(event.delta !== undefined ? { delta: event.delta } : {}),
    ...(event.type === 'response.function_call_arguments.done' ? { name: event.name } : {}),
    ...(event.value !== undefined ? { [event.type.includes('function_call') || event.type.includes('mcp_call') ? 'arguments' : event.type.includes('custom_tool') ? 'input' : 'code']: event.value } : {}),
  }];
  if (event.type === 'response.output_text.annotation.added') return [{ ...base, item_id: event.itemId, output_index: event.outputIndex, content_index: event.contentIndex, annotation_index: event.annotationIndex, annotation: annotationToWire(event.annotation) }];
  if (event.type === 'response.hosted_tool.progress') {
    if (!event.nativeEventType.startsWith(`response.${event.family}.`)) throw new FidelityError([{ path: '$.event.nativeEventType', feature: event.nativeEventType, fidelity: 'unsupported' }]);
    const payload = event.payload === undefined ? {} : event.payload as Record<string, unknown>;
    return [{ ...payload, ...base, type: event.nativeEventType, item_id: event.itemId, output_index: event.outputIndex }];
  }
  if (event.type === 'response.provider_replay_state.added') {
    if (event.state.type === 'anthropic.thinking' || event.state.type === 'minimax.thinking' || event.state.type === 'anthropic.redacted_thinking'
      || event.state.type === 'xai.reasoning' || event.state.type === 'bedrock.reasoning' || event.state.type === 'bedrock.redacted_reasoning') return [];
    throw new FidelityError([{
      path: '$.event.state',
      feature: event.state.type,
      fidelity: 'unsupported',
      reason: 'Stateless Responses public egress cannot attach a detached replay-state event to its owning item or part',
    }]);
  }
  if (event.type === 'error') return [mergeExtension({
    ...base,
    code: event.error.code,
    message: event.error.message,
    param: event.error.param ?? null,
  }, event.error, '$.event.error')];
  if (event.type === 'opaque') {
    if (event.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.event.dialect', feature: event.dialect, fidelity: 'unsupported' }]);
    const payload = event.data as Record<string, unknown>;
    return [{ ...payload, ...base, type: event.nativeType }];
  }
  throw new FidelityError([{ path: '$.event.type', feature: event.type, fidelity: 'unsupported', reason: 'Responses public egress has no mapping for this canonical event type' }]);
}

function issueFromError(error: unknown): FidelityIssue {
  if (error instanceof FidelityError && error.issues[0] !== undefined) return error.issues[0];
  const message = error instanceof Error ? error.message : 'invalid value';
  const path = /^([^:]+):/.exec(message)?.[1] ?? '$';
  return { path, feature: message, fidelity: 'unsupported' };
}

export function analyzeCanonicalResponsesResponse(
  result: ModelInvocationResult,
  context: IngressRequestContext,
): FidelityReport {
  try {
    encodeCanonicalResponsesResponse(result, context);
    const decision = result.fidelity ?? result.invocation?.fidelity;
    return decision === undefined
      ? fidelityReport([])
      : fidelityReport([], decision.policy, decision.degradations);
  } catch (error) {
    if (error instanceof FidelityError) return fidelityReport(error.issues);
    return fidelityReport([issueFromError(error)]);
  }
}

export const canonicalResponsesPublicIngressCodec: PublicIngressCodec<unknown> = {
  dialect: 'openai.responses',
  endpoints: ['/v1/responses'],
  decode: decodeCanonicalResponsesRequest,
  analyze(body, context) {
    let sequence = 0;
    const secrets = createInvocationSecretRegistry(() => `public-analysis-${sequence++}`);
    try {
      decodeCanonicalResponsesRequest(body, { request: context, sensitiveValues: secrets });
      return fidelityReport([]);
    } catch (error) {
      if (error instanceof FidelityError) return fidelityReport(error.issues);
      return fidelityReport([issueFromError(error)]);
    } finally {
      secrets.dispose();
    }
  },
};

export const canonicalResponsesPublicEgressCodec: PublicEgressCodec<ResponsesPublicWireResponse, ResponsesPublicWireEvent> = {
  dialect: 'openai.responses',
  encodeResponse: encodeCanonicalResponsesResponse,
  encodeEvent: encodeCanonicalResponsesEvent,
  analyzeResponse: analyzeCanonicalResponsesResponse,
};

import {
  applyProviderDegradations,
  CanonicalStreamAccumulator,
  CanonicalValidationError,
  FidelityError,
  analyzeFunctionInputSchemas,
  createCanonicalIdGenerator,
  evaluateProviderConstraints,
  fidelityReport,
  mergeFidelityReports,
  analyzeReasoningEffort,
  normalizeProviderUsage,
  ProviderUsageAccumulator,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type FidelityPolicy,
  type FunctionCallItem,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputContentPart,
  type OutputItem,
  type ProviderIngressContext,
  type ProviderEgressContext,
  type ProviderProfile,
  type ProviderRequestAnalysis,
  type ProviderRequestFeature,
  type ResponseCoordinate,
  type Termination,
  type TokenLogprob,
  type ToolDefinition,
  type Usage,
} from '@tokedex/core/ir';
import { REASONING_EFFORTS } from '@tokedex/core';
import { extractToolCallSignature, toolCallSignatureField } from '../shared/tool-call-signature.js';
import { base64FromUtf8, finite as number, object, string, utf8FromBase64 } from '../shared/wire.js';
import { responseStatus } from '../shared/termination.js';
import { chatSearchUsage, ChatWebSearch, isHostedName } from './web-search.js';
import { foreignAnthropicBetaDegradation, foreignAnthropicBetaFeature, foreignAnthropicBetaIssue, hasForeignAnthropicBetas, hasOtherAnthropicOptions } from '../shared/foreign-anthropic-beta.js';
import { foreignCacheBreakpointDegradation, foreignCacheBreakpointFeature, foreignCacheBreakpointIssue, hasForeignCacheBreakpoints, withoutBreakpointParts } from '../shared/foreign-cache-breakpoint.js';
import { unsupportedPdfDetailIssues } from '../shared/file-detail.js';
import { isImageFile, omittedFileNameIssues, type InputFilePart } from '../shared/file-name.js';
import { openAiAudioFormat } from '../shared/audio-format.js';
import { declaredMedium, refuseMismatchedMedium, refuseNonImageInImage } from '../shared/image-carrier.js';
import type { MediaInputModality } from '../compiled-request-guard.js';
import { originalImageDetailIssues } from '../shared/original-image-detail.js';
import { inputParts, type LocatedInputPart } from '../shared/input-parts.js';
import { foreignFileReferenceIssues } from '../shared/file-reference.js';
import { openAiChatPassthroughBags } from '../shared/passthrough.js';
import { inlinedTextFile, textFileContent, textFileMime } from '../shared/text-file.js';
import { documentCitationFeatures, documentCitationIssues, documentCitationsDegradation, documentContextIssues, isAnthropicCitation, replayedCitationIssues, withDocumentContext } from '../shared/anthropic-document.js';
import { textFollowsAttachment, wholeToolResultPaths } from '../shared/tool-result-order.js';
import { toolAttachmentLabel, toolAttachmentNoun, toolContentEnd, toolMessageText, type ToolAttachmentNoun } from './tool-attachments.js';

export type OpenAiChatCanonicalBody = Readonly<Record<string, unknown>>;

// A provider's file URL (Moonshot's `ms://`) goes where an image URL goes, as
// any URL does; the request analysis refuses one this host does not read.
function sourceUrl(part: Extract<InputContentPart, { type: 'input_image' | 'input_file' }>, path: string): string {
  switch (part.source.type) {
    case 'url': return part.source.url;
    case 'base64': return `data:${part.source.mediaType};base64,${part.source.data}`;
    case 'file_id': throw new FidelityError([{ path, feature: 'file_id image', fidelity: 'unsupported', reason: 'Chat Completions takes an uploaded file ID only as a document file part' }]);
  }
}

// A host's own audio or video part, for a deployment reviewed to read it.
// Each takes inline bytes only: no remote media URL is claimed for any host.
// A file part declaring audio or video is that medium, as admission reads it,
// and goes in the same part; its name has no carrier there, and the request
// analysis discloses the drop.
type MediaCarrier = Extract<InputContentPart, { type: 'input_audio' | 'input_video' }> | InputFilePart;

function mediaPart(part: MediaCarrier, medium: MediaInputModality, path: string, conventions: OpenAiChatHostConventions): unknown {
  const shape = medium === 'audio' ? conventions.audioInput : conventions.videoInput;
  if (shape === undefined) throw new FidelityError([{ path, feature: part.type === 'input_file' ? `${medium} file` : part.type, fidelity: 'unsupported', reason: `this deployment is not reviewed to read ${medium} through Chat Completions` }]);
  refuseMismatchedMedium(part.source, medium, path, part.type === 'input_audio' ? part.format : undefined);
  if (part.source.type !== 'base64') throw new FidelityError([{ path, feature: `non-inline ${medium}`, fidelity: 'unsupported', reason: 'this host is sent audio and video as inline data only' }]);
  const dataUrl = `data:${part.source.mediaType};base64,${part.source.data}`;
  switch (shape) {
    case 'input-audio': return { type: 'input_audio', input_audio: { data: part.source.data, format: openAiAudioFormat(part.type === 'input_audio' ? part : { type: 'input_audio', source: part.source }) } };
    case 'input-audio-data-url': return { type: 'input_audio', input_audio: { data: dataUrl } };
    case 'audio-url': return { type: 'audio_url', audio_url: { url: dataUrl } };
    case 'video-url': return { type: 'video_url', video_url: { url: dataUrl } };
  }
}

/** The medium a file part is sent as on a Chat host: audio or video by the type its source declares. */
function fileMedium(part: InputContentPart): MediaInputModality | undefined {
  return part.type === 'input_file' ? declaredMedium(part.source) : undefined;
}

// Chat has no text-file part, so a UTF-8 text file is sent as its text; the
// request analysis reports that and the other reshaping below.
function inputPart(part: InputContentPart, path: string, conventions: OpenAiChatHostConventions): unknown {
  // A breakpoint is dropped here; the request analysis reports it.
  if (part.type === 'input_text') return { type: 'text', text: part.text };
  const mediaType = part.type === 'input_file' ? part.source.mediaType?.trim().toLowerCase() : undefined;
  if (part.type === 'input_image' || (part.type === 'input_file' && mediaType?.startsWith('image/'))) {
    refuseNonImageInImage(part.source, path);
    return {
      type: 'image_url',
      image_url: {
        url: sourceUrl(part, path),
        ...(part.detail !== undefined && part.detail !== null ? { detail: part.detail } : {}),
      },
    };
  }
  if (part.type === 'input_file') {
    const medium = fileMedium(part);
    if (medium !== undefined) return mediaPart(part, medium, path, conventions);
    // OpenAI's Chat takes a file it holds by ID, beside no name; the request
    // analysis reports a dropped one.
    if (part.source.type === 'file_id' && conventions.fileReferences === 'openai') return { type: 'file', file: { file_id: part.source.fileId } };
    // Otherwise Chat takes inline PDFs only; URLs belong to Responses.
    // OpenAI refuses inline bytes without a name, as Responses does.
    if (part.source.type === 'base64' && mediaType === 'application/pdf') {
      // A closed schema's file chunk (Mistral's) names a file in the host's own store; it takes no inline bytes.
      if (conventions.requestFields !== undefined) throw closedSchemaRefusal(conventions.requestFields, path, 'inline PDF');
      return { type: 'file', file: { filename: part.filename || 'file', file_data: sourceUrl(part, path) } };
    }
    if (chatInlinedTextFile(part)) return { type: 'text', text: inlinedTextFile(part.filename, textFileContent(part.source.data, path)) };
    throw new FidelityError([{ path, feature: part.type, fidelity: 'unsupported', reason: 'Chat file input supports inline PDF data, UTF-8 text files, and audio or video on a host reviewed to read it' }]);
  }
  return mediaPart(part, part.type === 'input_audio' ? 'audio' : 'video', path, conventions);
}

/** Whether this encoder sends a part as the text itself: a UTF-8 text file, which any model reads. */
export function chatInlinedTextFile(part: InputContentPart): part is InputFilePart & { readonly source: { readonly type: 'base64' } } {
  return part.type === 'input_file' && part.source.type === 'base64' && textFileMime(part.source.mediaType);
}

const STRING_CONTENT_REASON = 'this host takes message content as a string only';

function stringContentRefusal(path: string): FidelityError {
  return new FidelityError([{ path, feature: 'non-text message content', fidelity: 'unsupported', reason: STRING_CONTENT_REASON }]);
}

/** A message's encoded content as one string on a host that takes no content list. */
function hostContent(encoded: unknown, path: string, conventions: OpenAiChatHostConventions): unknown {
  if (conventions.stringMessageContent !== true || !Array.isArray(encoded)) return encoded;
  if (encoded.some((part: { readonly type?: unknown }) => part.type !== 'text')) throw stringContentRefusal(path);
  return encoded.map((part: { readonly text: string }) => part.text).join('');
}

function inputContent(content: string | readonly InputContentPart[], path: string, conventions: OpenAiChatHostConventions): unknown {
  if (typeof content === 'string') return content;
  return withDocumentContext(content, (part, index) => inputPart(part, `${path}[${index}]`, conventions), (text) => ({ type: 'text', text }));
}

function isImagePart(part: InputContentPart): boolean {
  return part.type === 'input_image' || (part.type === 'input_file' && isImageFile(part));
}

interface ToolAttachments {
  readonly callId: string;
  readonly noun: ToolAttachmentNoun;
  readonly parts: readonly LocatedInputPart[];
}

/**
 * A tool result as its tool message's text, and the attachments that follow
 * the tool run: the whole result, in order, when text follows an attachment.
 */
function toolResult(callId: string, output: string | readonly InputContentPart[], path: string, isError: boolean): { readonly content: string; readonly attachments?: ToolAttachments } {
  const parts: LocatedInputPart[] = typeof output === 'string' ? [] : output.map((part, index) => ({ part, path: `${path}[${index}]`, carrier: 'output' }));
  const text = parts.map(({ part }) => (part.type === 'input_text' ? part.text : '')).join('');
  const whole = textFollowsAttachment(output);
  const attached = whole ? parts : parts.filter(({ part }) => part.type !== 'input_text');
  const noun = whole ? 'content part' : toolAttachmentNoun(attached.every(({ part }) => isImagePart(part)));
  const content = typeof output === 'string' ? output : attached.length === 0 ? text : toolMessageText(whole ? '' : text, attached.length, noun);
  return {
    content: !isError ? content : content === '' ? 'Error' : `Error: ${content}`,
    ...(attached.length === 0 ? {} : { attachments: { callId, noun, parts: attached } }),
  };
}

// Each reshaping is disclosed once per request, at its first path with a
// count, so a long conversation cannot outgrow the fidelity report header.
function reshapingIssue(code: string, paths: readonly string[], feature: string, reason: (count: string) => string): FidelityIssue[] {
  if (paths.length === 0) return [];
  return [{ code, path: paths[0]!, feature, fidelity: 'lossless_transform', reason: reason(paths.length === 1 ? 'one' : String(paths.length)) }];
}

function chatReshapingIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  const located = inputParts(request);
  const failedResults = (items: unknown, root: string): string[] => Array.isArray(items)
    ? (items as readonly InputItem[]).flatMap((item, index) => item.type === 'function_call_output' && item.isError === true ? [`${root}[${index}].isError`] : [])
    : [];
  return [
    ...reshapingIssue('provider.openai.text_file_inlined', located.flatMap(({ part, path }) => chatInlinedTextFile(part) ? [path] : []), 'text file',
      (count) => `Chat Completions has no text-file part, so ${count} text file${count === 'one' ? ' is' : 's are'} sent as text inside a <file> tag.`),
    ...reshapingIssue('provider.openai.tool_attachments_relocated', located.flatMap(({ part, path, carrier }) => carrier === 'output' && part.type !== 'input_text' ? [path] : []), 'tool-result attachments',
      (count) => `Chat Completions tool messages take text only, so ${count} tool-result attachment${count === 'one' ? ' is' : 's are'} sent in a user message after the tool messages.`),
    ...reshapingIssue('provider.openai.tool_result_relocated', wholeToolResultPaths(request), 'tool-result text',
      (count) => `A tool message's text is read before the attachments that follow it, so ${count} tool result${count === 'one' ? '' : 's'} with text after an attachment ${count === 'one' ? 'is' : 'are'} sent whole, in order, in the user message after the tool messages.`),
    ...reshapingIssue('provider.openai.tool_error_flag_inlined', [...failedResults(request.instructions, '$.instructions'), ...failedResults(request.input, '$.input')], 'tool-result error flag',
      (count) => `Chat Completions tool messages have no error flag, so ${count} failed tool result${count === 'one' ? ' is' : 's are'} sent with "Error: " before the result.`),
  ];
}

function toolAttachmentContent(pending: readonly ToolAttachments[], conventions: OpenAiChatHostConventions): unknown[] {
  return pending.flatMap(({ callId, noun, parts }) => [
    { type: 'text', text: toolAttachmentLabel(callId, noun) },
    ...withDocumentContext(parts.map(({ part }) => part), (part, index) => inputPart(part, parts[index]!.path, conventions), (text) => ({ type: 'text', text })),
    ...(noun === 'content part' ? [{ type: 'text', text: toolContentEnd(callId) }] : []),
  ]);
}

/**
 * Conventions a trusted OpenAI-compatible host adapter opts into, from live
 * probes of such hosts. Without them the codec keeps its established
 * behaviour: `reasoning` wins over `reasoning_content`, and an empty assistant
 * text replays as null.
 */
export interface OpenAiChatHostConventions {
  /** Provider-run search for a deployment that admits the best-effort translation. */
  readonly webSearchTool?: 'deepseek_web_search' | 'web_search' | 'orchestrated';
  /** Take one copy of reasoning carried in both fields, and refuse a response whose two copies differ. */
  readonly exactReasoningAliases?: boolean;
  /** Replay an explicit empty assistant text as `""`, so a host continuing a reasoning or tool-call turn sees what it sent. */
  readonly preserveEmptyAssistantContent?: boolean;
  /** The host takes bare multipart text as a string with tools, and empty assistant text on a tool-only turn. */
  readonly toolMessageText?: true;
  /**
   * Send a custom tool as a function taking one string, `input`, and map its
   * calls back to custom tool calls. The approximation is reviewed: the
   * compiled admission decides who may use it, and reports it.
   */
  readonly customToolsAsStringFunctions?: boolean;
  /**
   * The host takes no prompt-cache hint in the request body, so best effort
   * drops one, reported, where the Group admits that; strict refuses it.
   */
  readonly omitPromptCacheHint?: boolean;
  /**
   * The request header this host's documentation names for keeping a
   * conversation on one cache. A hint that is only a key is then carried
   * there by the client, so it is neither dropped nor reported. The effect on
   * cache hits has not been measured.
   */
  readonly promptCacheKeyHeader?: string;
  /** The compatible Chat body carries the key alone, with its value scoped by the transport. */
  readonly promptCacheKeyBody?: true;
  /**
   * The host is OpenAI, whose Chat Completions takes the OpenAI request
   * options: a prompt-cache key and retention, a safety identifier and a
   * predicted output, all in the body. Moderation, a cache mode and a cache
   * TTL still have no Chat carrier.
   */
  readonly openAiRequestOptions?: boolean;
  /**
   * A per-call passthrough option or a default naming a field the encoder
   * writes replaces that field, as the legacy Chat translator let it. Only the
   * SDK's Chat lane sets this; every other caller has the collision refused.
   */
  readonly passthroughWins?: boolean;
  /**
   * Hand this host's reasoning back to a caller that asked for encrypted
   * reasoning as the router's plain envelope in encrypted_content, and replay
   * it from there. A client decodes responses with this set only when the
   * request asked for encrypted reasoning.
   */
  readonly plainReasoningEnvelope?: boolean;
  /**
   * The host takes back the reasoning_content a public Chat client echoed on an
   * assistant turn. Any other host is sent that turn without it.
   */
  readonly replayReasoningContentEcho?: boolean;
  /**
   * Where replayed reasoning goes: the assistant-message field it is written
   * to, `reasoning_content` unless set, or `thinking-chunk` for a thinking
   * chunk ahead of the text in the assistant content (Mistral), never a field.
   * `thinking-chunk` also keeps a thinking-only list beside `tool_calls`, and
   * sends a turn without reasoning as its text, or null.
   */
  readonly reasoningReplayField?: 'reasoning_content' | 'reasoning' | 'thinking-chunk';
  /**
   * The boolean request field, sent `true` on every request, that asks the
   * host for reasoning in a separate carrier rather than in the answer text:
   * Novita's `separate_reasoning`, MiniMax's `reasoning_split`.
   */
  readonly separateReasoningField?: 'separate_reasoning' | 'reasoning_split';
  /** The operation disables reasoning with enable_thinking: false. */
  readonly disableThinkingSwitch?: true;
  /** The reviewed request stays off without an effort field. */
  readonly reasoningOffByDefault?: true;
  /**
   * The host's accepted/rejected prediction token counts are not OpenAI
   * Predicted Outputs (the request sends no `prediction`, and their sum can
   * pass completion_tokens), so usage does not read them.
   */
  readonly predictionTokensNotPredictedOutputs?: true;
  /** The request field the caller's output token cap is written to; `max_completion_tokens` unless set. */
  readonly maxTokensField?: 'max_completion_tokens' | 'max_tokens';
  /**
   * The host refuses a named tool choice but honours `required`, so a named
   * choice is sent as `required` with the named tool the only one declared,
   * which forces the same call. It is disclosed once per request.
   */
  readonly namedToolChoiceAsRequired?: true;
  /**
   * The host does not honour a `required` tool choice while it thinks, and it
   * thinks unless reasoning effort is `none`. Such a choice is refused before
   * sending unless the request sets effort `none`; a named choice is sent.
   */
  readonly requiredToolChoiceRequiresReasoningOff?: true;
  /** The host refuses `stop`, so a request with stop sequences is refused before sending. */
  readonly stopRefused?: true;
  /** The host refuses a `none` tool choice, so such a choice is refused before sending. */
  readonly noneToolChoiceRefused?: true;
  /**
   * The host's `max_tokens` does not bound reasoning output, while its
   * `max_completion_tokens` does. A passthrough `max_tokens` is refused before
   * sending; the canonical output cap is the way to bound output.
   */
  readonly maxTokensDoesNotBoundReasoning?: true;
  /** The host takes an image's `detail: "original"`, as OpenAI documents; any other host is refused it. */
  readonly imageDetailOriginal?: boolean;
  /** How the host reads documents: `native` takes a PDF as a Chat file part, needing no image input. */
  readonly documentInput?: 'native';
  /**
   * The audio part this host reads, set only for a deployment reviewed to read
   * audio: OpenAI's `input_audio` with bare base64 and a format, `input_audio`
   * whose data is a data URL, or `audio_url` holding a data URL. Unset, Chat
   * refuses audio.
   */
  readonly audioInput?: OpenAiChatAudioInput;
  /** The video part this host reads (`video_url` holding a data URL), set only for a deployment reviewed to read video. */
  readonly videoInput?: OpenAiChatVideoInput;
  /**
   * The provider whose own file store this host reads, and how: `openai`
   * takes a file it holds by ID as a Chat file part, and `kimi` (Moonshot)
   * takes an `ms://` file URL where an image URL goes. A file reference owned
   * by any other provider is refused, as is every file ID on a host without
   * this.
   */
  readonly fileReferences?: string;
  /** The role instructions and developer input are sent as; `developer` unless set. */
  readonly instructionsRole?: 'system';
  /**
   * The host's chat template takes system messages only at the start. The
   * leading instructions go as one `system` message, and a later one as text
   * in the adjacent user turn, after any tool results; a named one is refused.
   * `merge-leading`: the host reads each leading instruction as its own system
   * turn, so two or more go as one `system` message; later ones stay in place.
   */
  readonly systemMessages?: 'leading-only' | 'merge-leading';
  /** The request field a seed is written to; `seed` unless set. */
  readonly seedField?: 'seed' | 'random_seed';
  /**
   * The host is sent no `stream_options`, so a stream cannot be asked to
   * leave usage out, and a body holding one is refused.
   */
  readonly omitStreamOptions?: true;
  /**
   * The host's message schema takes content as a string only (Sarvam's): a
   * message's text parts are joined into one string, and a message holding any
   * other part is refused before dispatch.
   */
  readonly stringMessageContent?: true;
  /**
   * Assistant content may be a list of `text` and `thinking` chunks, buffered
   * or streamed, read in order with thinking as reasoning. It also keeps an
   * explicit empty answer, and refuses a refusal or token logprobs beside a list.
   */
  readonly thinkingChunks?: true;
  /** Native finish reasons this host documents beyond OpenAI's, and the termination each ends a turn with. */
  readonly nativeFinishReasons?: Readonly<Record<string, 'length' | 'error'>>;
  /** A call's arguments may arrive as the object itself, read as its JSON. */
  readonly objectCallArguments?: true;
  /**
   * Each replayed tool call is sent under Kimi's own id, `functions.<name>:<n>`
   * with `n` counting calls from 0 in history order, and its results under the
   * same id; a result with no earlier call keeps its id. The model copies the id
   * form it sees in the history, and the host's tool parser drops a call in any
   * other form. Set only for a deployment whose operation binds it.
   */
  readonly kimiToolCallIds?: true;
  /** Send false when a function omits strict on an endpoint that otherwise enforces its schema. */
  readonly explicitFunctionStrictDefault?: true;
  /** Omit whitespace-only reasoning beside tool calls on a deployment whose tokenizer refuses that field. */
  readonly omitBlankToolReasoning?: true;
  /**
   * Llama 4's chat template keeps only a one-line call-format note under a
   * caller's own system prompt, so a request with tools restates the format
   * at the end of the leading system message.
   */
  readonly toolCallFormatInstruction?: true;
  /** The host reads a bracketed call inside Markdown as ordinary text. */
  readonly unfencedToolCalls?: true;
  /**
   * Llama 3.3 puts the tools in the first user turn and sometimes writes a
   * call in a form the host's parser drops, so a request with tools opens
   * that turn with the JSON call format.
   */
  readonly jsonToolCallFormatInstruction?: true;
  /**
   * The model's chat template takes one tool call in an assistant message, so
   * a replayed turn with several is sent as one assistant message a call, each
   * followed by that call's result.
   */
  readonly singleCallTurns?: true;
  /**
   * The host's complete request property list: its request and message
   * schemas refuse unknown fields, so anything the body or a message would
   * carry beyond them is refused before dispatch. `hostName` names the host
   * in that refusal. It also refuses an inline PDF, non-text system content,
   * message names, assistant refusals and names, and tool-call `providerState`.
   */
  readonly requestFields?: { readonly hostName: string; readonly fields: readonly string[] };
}

const OMITTED_STREAM_OPTIONS = 'this host is sent no stream_options';

function closedSchemaReason(schema: NonNullable<OpenAiChatHostConventions['requestFields']>): string {
  return `${schema.hostName}'s Chat Completions has no field for this and refuses unknown ones`;
}

function closedSchemaRefusal(schema: NonNullable<OpenAiChatHostConventions['requestFields']>, path: string, feature: string): FidelityError {
  return new FidelityError([{ path, feature, fidelity: 'unsupported', reason: closedSchemaReason(schema) }]);
}

export type OpenAiChatAudioInput = 'input-audio' | 'input-audio-data-url' | 'audio-url';
export type OpenAiChatVideoInput = 'video-url';

/** Marks a reasoning item decoded from a public Chat client's echoed reasoning_content. */
export const CHAT_REASONING_ECHO_EXTENSION = 'tokedex.chat-public';

export function isChatReasoningEcho(item: InputItem): boolean {
  return item.type === 'reasoning' && item.extensions?.[CHAT_REASONING_ECHO_EXTENSION]?.['reasoningContentEcho'] === true;
}

/**
 * The router's own reasoning replay state on a Chat host: the reasoning text,
 * base64-encoded. It is not encrypted or signed, and needs neither: the caller
 * controls its Chat history anyway, and the envelope carries only text the
 * caller was already shown.
 */
export const PLAIN_REASONING_ENVELOPE = 'tokedex.plain-reasoning.v1:';

export function plainReasoningEnvelope(text: string): string {
  return `${PLAIN_REASONING_ENVELOPE}${base64FromUtf8(text)}`;
}

/** The text a well-formed envelope carries; undefined for anything else. */
export function plainReasoningText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(PLAIN_REASONING_ENVELOPE)) return undefined;
  let text: string;
  try {
    text = utf8FromBase64(value.slice(PLAIN_REASONING_ENVELOPE.length));
  } catch {
    return undefined;
  }
  return plainReasoningEnvelope(text) === value ? text : undefined;
}

/** A request for encrypted reasoning, and nothing else, in `include`. */
export function encryptedReasoningRequested(request: CanonicalResponseRequest): boolean {
  return request.include?.length === 1 && request.include[0] === 'reasoning.encrypted_content';
}

/** Whether a reasoning item's summary says anything: Kimi Code replays an empty one. */
function hasSummaryText(item: Extract<InputItem, { readonly type: 'reasoning' }>): boolean {
  return item.summary.some((part) => part.text !== '');
}

/**
 * What a Chat target can replay from a Responses reasoning item: the text of
 * the router's envelope, when the caller asked for encrypted reasoning, or
 * the item's own visible text when it carries no encrypted state. A
 * reference-only item, or one carrying anyone else's state, is `undefined`;
 * an echo whose visible text differs from its envelope is a mismatch.
 */
export function chatReasoningReplay(
  item: InputItem,
  includeRequested: boolean,
): { readonly text: string } | 'mismatch' | undefined {
  if (item.type !== 'reasoning' || item.content.some((part) => part.providerState !== undefined)) return undefined;
  const state = item.providerState;
  if (state !== undefined && (
    state.length !== 1
    || state[0].type !== 'openai.reasoning'
    || state[0].itemId !== item.id
    || (state[0].encryptedContent ?? null) !== (item.encryptedContent ?? null)
  )) return undefined;
  const visible = item.content.map((part) => part.text).join('');
  // OpenCode echoes the envelope's text as its summary, Grok Build as summary and content.
  const summary = hasSummaryText(item) ? item.summary.map((part) => part.text).join('') : undefined;
  if (item.encryptedContent == null) return summary === undefined && item.content.length > 0 ? { text: visible } : undefined;
  const text = includeRequested ? plainReasoningText(item.encryptedContent) : undefined;
  if (text === undefined) return undefined;
  if (summary !== undefined && summary !== text) return undefined;
  return item.content.length > 0 && visible !== text ? 'mismatch' : { text };
}

// A custom tool's single string rides this function argument.
const CUSTOM_TOOL_INPUT = 'input';

/** The custom tool names a request declares, for the decoders. */
export function openAiChatCustomToolNames(request: CanonicalResponseRequest): ReadonlySet<string> {
  return new Set([
    ...(request.tools ?? []).flatMap((tool) => tool.type === 'custom' ? [tool.name] : []),
    ...requestItems(request).flatMap((item) => item.type === 'custom_tool_call' ? [item.name] : []),
  ]);
}

/** A declared custom tool's call: the string its single argument carries. */
function customToolInput(argumentsJson: string, name: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(argumentsJson === '' ? '{}' : argumentsJson); } catch { throw new TypeError(`custom tool ${name} call arguments are not JSON`); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError(`custom tool ${name} call arguments are not an object`);
  const value = (parsed as Record<string, unknown>)[CUSTOM_TOOL_INPUT];
  if (Object.keys(parsed).length !== 1 || typeof value !== 'string') throw new TypeError(`custom tool ${name} call arguments are not a single string`);
  return value;
}

function assistantContent(content: string | readonly OutputContentPart[], path: string, conventions: OpenAiChatHostConventions): { content: string | null; refusal?: string } {
  if (typeof content === 'string') return { content };
  let text: string | null = null;
  let refusal = '';
  content.forEach((part, index) => {
    if (part.providerState !== undefined) throw new FidelityError([{ path: `${path}[${index}].providerState`, feature: 'signed content part', fidelity: 'unsupported' }]);
    if (part.type === 'output_text') {
      // Anthropic citations are dropped here; the request analysis reports them.
      if (part.annotations.some((annotation) => !isAnthropicCitation(annotation)) || part.logprobs !== undefined) throw new FidelityError([{ path: `${path}[${index}]`, feature: 'annotations/logprobs in replay', fidelity: 'unsupported' }]);
      text = `${text ?? ''}${part.text}`;
    } else if (part.type === 'refusal') refusal += part.refusal;
    else throw new FidelityError([{ path: `${path}[${index}]`, feature: part.type, fidelity: 'unsupported' }]);
  });
  const replayed = conventions.preserveEmptyAssistantContent === true || text !== '' ? text : null;
  return { content: replayed, ...(refusal !== '' ? { refusal } : {}) };
}

function appendContentChunk(message: Record<string, unknown>, chunk: Record<string, unknown>): void {
  message['content'] = [...(Array.isArray(message['content']) ? message['content'] : []), chunk];
}

// Reasoning replayed as a thinking chunk sits in the content list; an
// assistant turn without one goes as its text, or null, as on any other host.
function thinkingChunkAssistantMessage(message: Record<string, unknown>): Record<string, unknown> {
  const content = message['content'];
  if (!Array.isArray(content) || content.some((chunk: { readonly type: string }) => chunk.type === 'thinking')) return message;
  return { ...message, content: content.length === 0 ? null : content.map((chunk: { readonly text: string }) => chunk.text).join('') };
}

function toolCall(item: FunctionCallItem): Record<string, unknown> {
  const signature = item.providerState?.find((state) => state.type === 'google.thought_signature');
  return {
    id: item.callId,
    type: 'function',
    function: { name: item.name, arguments: item.arguments },
    ...toolCallSignatureField(signature?.type === 'google.thought_signature' ? signature.signature : undefined),
  };
}

// One renamer per request numbers calls across the instructions, then the input.
function kimiToolCallIds(): (items: readonly InputItem[]) => readonly InputItem[] {
  const renamed = new Map<string, string>();
  let calls = 0;
  return (items) => items.map((item) => {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const callId = `functions.${item.name}:${calls}`;
      calls += 1;
      renamed.set(item.callId, callId);
      return { ...item, callId };
    }
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const callId = renamed.get(item.callId);
      return callId === undefined ? item : { ...item, callId };
    }
    return item;
  });
}

function encodeMessages(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions = {}): readonly unknown[] {
  const messages: Record<string, unknown>[] = [];
  const callIds = conventions.kimiToolCallIds === true ? kimiToolCallIds() : (items: readonly InputItem[]) => items;
  const hoist: InstructionHoist | undefined = conventions.systemMessages === 'leading-only' ? { started: false, leftover: [] } : undefined;
  const instructionsRole = hoist === undefined ? conventions.instructionsRole ?? 'developer' : 'system';
  if (typeof request.instructions === 'string' && request.instructions !== '') messages.push({ role: instructionsRole, content: request.instructions });
  else if (Array.isArray(request.instructions)) messages.push(...encodeItems(callIds(request.instructions as readonly InputItem[]), '$.instructions', conventions, encryptedReasoningRequested(request), hoist));
  if (typeof request.input === 'string') messages.push({ role: 'user', content: request.input });
  else if (Array.isArray(request.input)) messages.push(...encodeItems(callIds(request.input as readonly InputItem[]), '$.input', conventions, encryptedReasoningRequested(request), hoist));
  else throw new FidelityError([{ path: '$.input', feature: (request.input as { readonly type: string }).type, fidelity: 'unsupported', reason: 'Chat providers do not accept completion prompt structures' }]);
  if (conventions.omitBlankToolReasoning === true) {
    for (const message of messages) {
      const reasoning = message['reasoning_content'];
      if (Array.isArray(message['tool_calls']) && typeof reasoning === 'string' && /^[ \t\n\r]*$/u.test(reasoning)) delete message['reasoning_content'];
    }
  }
  const placed = hoist !== undefined ? withLeadingSystem(messages, hoist.leftover)
    : conventions.systemMessages === 'merge-leading' && leadingInstructions(messages) > 1 ? withLeadingSystem(messages, []) : messages;
  const takesCalls = (request.tools?.length ?? 0) > 0 && request.toolChoice !== 'none';
  const restated = takesCalls && conventions.toolCallFormatInstruction === true ? withToolCallFormat(placed, instructionsRole, conventions.unfencedToolCalls === true) : placed;
  const formatted = takesCalls && conventions.jsonToolCallFormatInstruction === true ? withJsonToolCallFormat(restated) : restated;
  const turns = conventions.singleCallTurns === true ? withSingleCallTurns(formatted) : formatted;
  if (conventions.toolMessageText !== true) return turns;
  return turns.map((message) => {
    const content = message['content'];
    if (message['role'] === 'assistant' && content === null && Array.isArray(message['tool_calls'])) return { ...message, content: '' };
    if ((request.tools?.length ?? 0) > 0 && Array.isArray(content) && content.length > 1) return { ...message, content: plainText(content) };
    return message;
  });
}

/** Each turn of several calls as one assistant message a call, followed by that call's results. */
function withSingleCallTurns(messages: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const turns: Record<string, unknown>[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const calls = (message['tool_calls'] ?? []) as readonly { readonly id: string }[];
    if (calls.length < 2) {
      turns.push(message);
      continue;
    }
    const results: Record<string, unknown>[] = [];
    while (messages[index + 1]?.['role'] === 'tool') results.push(messages[index += 1]!);
    calls.forEach((call, position) => turns.push(
      position === 0 ? { ...message, tool_calls: [call] } : { role: 'assistant', content: null, tool_calls: [call] },
      ...results.filter((result) => result['tool_call_id'] === call.id),
    ));
  }
  return turns;
}

const NON_LEADING_INSTRUCTION = 'non-leading system or developer instruction';

/** Instructions held for a host whose chat template takes system messages only at the start. */
interface InstructionHoist {
  started: boolean;
  /** Later instructions with no user turn to go in, sent in the leading system message. */
  readonly leftover: unknown[];
}

function isInstruction(item: InputItem): boolean {
  return item.type === 'message' && (item.role === 'system' || item.role === 'developer');
}

/** Whether an item opens the conversation; a state-free compaction marker does not. */
function opensConversation(item: InputItem): boolean {
  return !isInstruction(item) && !(item.type === 'context_compaction' && item.encryptedContent === undefined);
}

export function hasNonLeadingInstruction(request: CanonicalResponseRequest): boolean {
  if (!Array.isArray(request.input)) return false;
  let started = false;
  return (request.input as readonly InputItem[]).some((item) => {
    if (isInstruction(item)) return started;
    started ||= opensConversation(item);
    return false;
  });
}

function textParts(content: unknown): unknown[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : [...content as readonly unknown[]];
}

/** Message contents as one: strings joined by a blank line, otherwise their parts in order. */
function joinedContent(contents: readonly unknown[]): unknown {
  return contents.every((content) => typeof content === 'string') ? contents.join('\n\n') : contents.flatMap(textParts);
}

function withoutBlankText(content: unknown): unknown {
  if (typeof content === 'string') return content.trim() === '' ? undefined : content;
  const parts = (content as readonly { readonly type?: unknown; readonly text?: unknown }[])
    .filter((part) => !(part.type === 'text' && typeof part.text === 'string' && part.text.trim() === ''));
  return parts.length === 0 ? undefined : parts;
}

/** How many messages open the request as unnamed instructions. */
function leadingInstructions(messages: readonly Record<string, unknown>[]): number {
  const end = messages.findIndex((message) => (message['role'] !== 'system' && message['role'] !== 'developer') || message['name'] !== undefined);
  return end === -1 ? messages.length : end;
}

const TOOL_CALL_FORMAT_SENTENCE = 'To call a function, respond with only the function call(s) in the format [func_name1(...), …] and no other text. After you get the results, call more functions or answer the user.';

const UNFENCED_TOOL_CALL_INSTRUCTION = 'When using a function, emit the bare tool-call syntax. Markdown code fences, backticks, explanations, and an example tool call prevent execution. Output only the call, then wait for the tool result.';

function withToolCallFormat(messages: readonly Record<string, unknown>[], role: string, unfenced: boolean): Record<string, unknown>[] {
  const instruction = unfenced ? `${TOOL_CALL_FORMAT_SENTENCE}\n\n${UNFENCED_TOOL_CALL_INSTRUCTION}` : TOOL_CALL_FORMAT_SENTENCE;
  const [first, ...rest] = messages;
  if (first === undefined || (first['role'] !== 'system' && first['role'] !== 'developer')) return [{ role, content: instruction }, ...messages];
  const content = first['content'];
  return [{ ...first, content: typeof content === 'string' ? `${content}\n\n${instruction}` : [...content as unknown[], { type: 'text', text: instruction }] }, ...rest];
}

const JSON_TOOL_CALL_FORMAT_SENTENCE = 'To call a function, respond with only the function call in the format {"name": function name, "parameters": dictionary of argument name and its value} and no other text. After you get the results, call more functions or answer the user.';

function withJsonToolCallFormat(messages: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const first = messages.findIndex((message) => message['role'] === 'user');
  return messages.map((message, index) => {
    if (index !== first) return message;
    const content = message['content'];
    return { ...message, content: typeof content === 'string' ? `${JSON_TOOL_CALL_FORMAT_SENTENCE}\n\n${content}` : [{ type: 'text', text: JSON_TOOL_CALL_FORMAT_SENTENCE }, ...content as unknown[]] };
  });
}

/** Content whose parts are all bare text as one string, the parts joined by a blank line. */
function plainText(content: unknown): unknown {
  if (typeof content === 'string') return content;
  const parts = content as readonly Record<string, unknown>[];
  return parts.every((part) => part['type'] === 'text' && typeof part['text'] === 'string' && Object.keys(part).length === 2)
    ? parts.map((part) => part['text']).join('\n\n') : content;
}

/** The leading instructions, and any later one left without a user turn, as one system message. */
function withLeadingSystem(messages: readonly Record<string, unknown>[], leftover: readonly unknown[]): Record<string, unknown>[] {
  const leading = leadingInstructions(messages);
  const contents = [...messages.slice(0, leading).map((message) => message['content']), ...leftover];
  // Parasail's Llama 4 template reads only a system message's first part.
  return contents.length === 0 ? [...messages] : [{ role: 'system', content: plainText(joinedContent(contents)) }, ...messages.slice(leading)];
}

function encodeItems(items: readonly InputItem[], basePath: string, conventions: OpenAiChatHostConventions, includeRequested: boolean, hoist?: InstructionHoist): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  const closedAssistantGroups = new Set<string>();
  let activeAssistant: { id: string; message: Record<string, unknown> } | undefined;
  const thinkingChunkReplay = conventions.reasoningReplayField === 'thinking-chunk';
  const closedSchema = conventions.requestFields;
  const flushAssistant = (): void => {
    if (activeAssistant === undefined) return;
    messages.push(thinkingChunkReplay ? thinkingChunkAssistantMessage(activeAssistant.message) : activeAssistant.message);
    closedAssistantGroups.add(activeAssistant.id);
    activeAssistant = undefined;
  };
  // One user message after a run of tool messages carries every call's
  // attachments, and takes in a user message that follows the run.
  const pendingAttachments: ToolAttachments[] = [];
  const flushAttachments = (following: readonly unknown[] = []): void => {
    if (pendingAttachments.length === 0) return;
    // A tool result's attachments go as content parts, which this host can't take.
    if (conventions.stringMessageContent === true) throw stringContentRefusal(pendingAttachments[0]?.parts[0]?.path ?? basePath);
    messages.push({ role: 'user', content: [...toolAttachmentContent(pendingAttachments, conventions), ...following] });
    pendingAttachments.length = 0;
  };
  // A later instruction waits for the next user turn. An assistant turn
  // first ends the turn before it, after any tool results.
  let started = hoist?.started ?? false;
  const hoisted: unknown[] = [];
  const placeBeforeAssistant = (): void => {
    if (hoisted.length === 0) return;
    if (pendingAttachments.length > 0) return flushAttachments(textParts(joinedContent(hoisted.splice(0))));
    const last = activeAssistant === undefined ? messages.at(-1) : undefined;
    if (last?.['role'] === 'user') last['content'] = joinedContent([last['content'], ...hoisted.splice(0)]);
    else if (last?.['role'] === 'tool') messages.push({ role: 'user', content: joinedContent(hoisted.splice(0)) });
  };
  const messageContent = (item: Extract<InputItem, { readonly type: 'message'; readonly role: 'user' | 'system' | 'developer' }>, path: string): unknown => {
    // A user turn keeps its parts; an instruction is a string unless a
    // breakpoint made it an array.
    const content = item.role === 'user' ? item.content : withoutBreakpointParts(item.content);
    const encoded = hostContent(inputContent(content, `${path}.content`, conventions), `${path}.content`, conventions);
    if (closedSchema !== undefined) {
      if (item.name !== undefined) throw closedSchemaRefusal(closedSchema, `${path}.name`, 'message name');
      // A closed schema's system message (Mistral's) takes text chunks only.
      if (item.role !== 'user' && Array.isArray(encoded) && encoded.some((chunk) => (chunk as { readonly type?: unknown }).type !== 'text')) throw closedSchemaRefusal(closedSchema, `${path}.content`, 'non-text system content');
    }
    return encoded;
  };
  const assistant = (assistantMessageId: string, path: string): Record<string, unknown> => {
    if (activeAssistant?.id === assistantMessageId) return activeAssistant.message;
    flushAssistant();
    if (closedAssistantGroups.has(assistantMessageId)) throw new FidelityError([{ path: `${path}.assistantMessageId`, feature: 'split assistant message group', fidelity: 'unsupported' }]);
    const message: Record<string, unknown> = { role: 'assistant', content: null };
    activeAssistant = { id: assistantMessageId, message };
    return message;
  };
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) continue;
    const path = `${basePath}[${index}]`;
    const toolOutput = item.type === 'function_call_output' || (item.type === 'custom_tool_call_output' && conventions.customToolsAsStringFunctions === true);
    if (hoist !== undefined) {
      if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
        if (item.name !== undefined) throw new FidelityError([{ path: `${path}.name`, feature: 'named system message', fidelity: 'unsupported' }]);
        if (started) {
          const content = withoutBlankText(messageContent(item, path));
          if (content !== undefined) hoisted.push(content);
          continue;
        }
      }
      started ||= opensConversation(item);
      if (!isInstruction(item) && !(item.type === 'message' && item.role === 'user') && item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') placeBeforeAssistant();
    }
    if (!toolOutput && pendingAttachments.length > 0) {
      if (item.type === 'message' && item.role === 'user' && item.name === undefined) {
        const content = inputContent(item.content, `${path}.content`, conventions);
        flushAttachments(textParts(joinedContent([...hoisted.splice(0), content])));
        continue;
      }
      flushAttachments();
    }
    if (item.type === 'message') {
      if (item.role === 'assistant') {
        const target = assistant(item.assistantMessageId, path);
        const decoded = assistantContent(item.content, `${path}.content`, conventions);
        if (closedSchema !== undefined && decoded.refusal !== undefined) throw closedSchemaRefusal(closedSchema, `${path}.content`, 'assistant refusal');
        if (closedSchema !== undefined && item.name !== undefined) throw closedSchemaRefusal(closedSchema, `${path}.name`, 'assistant message name');
        if (thinkingChunkReplay) {
          if (decoded.content !== null) appendContentChunk(target, { type: 'text', text: decoded.content });
        } else if (decoded.content !== null) target['content'] = `${typeof target['content'] === 'string' ? target['content'] : ''}${decoded.content}`;
        if (decoded.refusal !== undefined) target['refusal'] = `${typeof target['refusal'] === 'string' ? target['refusal'] : ''}${decoded.refusal}`;
        if (item.name !== undefined) {
          if (target['name'] !== undefined && target['name'] !== item.name) throw new FidelityError([{ path: `${path}.name`, feature: 'conflicting assistant names in one group', fidelity: 'unsupported' }]);
          target['name'] = item.name;
        }
      } else {
        flushAssistant();
        const encoded = messageContent(item, path);
        const role = item.role === 'developer' ? conventions.instructionsRole ?? 'developer' : item.role;
        messages.push({ role, content: item.role === 'user' && hoisted.length > 0 ? joinedContent([...hoisted.splice(0), encoded]) : encoded, ...(item.name !== undefined ? { name: item.name } : {}) });
      }
      continue;
    }
    if (item.type === 'reasoning') {
      if (isChatReasoningEcho(item) && conventions.replayReasoningContentEcho !== true) continue;
      const replay = conventions.plainReasoningEnvelope === true ? chatReasoningReplay(item, includeRequested) : undefined;
      if (replay === 'mismatch') throw new FidelityError([{ path: `${path}.encryptedContent`, feature: 'reasoning encrypted content mismatch', fidelity: 'unsupported' }]);
      if (replay === undefined && (hasSummaryText(item) || item.encryptedContent != null)) throw new FidelityError([{ path, feature: 'reasoning summary/encrypted content', fidelity: 'unsupported' }]);
      if (replay === undefined && (item.providerState !== undefined || item.content.some((part) => part.providerState !== undefined))) throw new FidelityError([{ path: `${path}.providerState`, feature: 'signed reasoning state', fidelity: 'unsupported' }]);
      const reasoning = replay?.text ?? item.content.map((part) => part.text).join('');
      // An empty or blank thinking chunk replays nothing: Mirror echoes a lone space.
      if (thinkingChunkReplay) {
        if (!/^[ \t\n\r]*$/u.test(reasoning)) appendContentChunk(assistant(item.assistantMessageId, path), { type: 'thinking', thinking: [{ type: 'text', text: reasoning }] });
        continue;
      }
      const target = assistant(item.assistantMessageId, path);
      const field = conventions.reasoningReplayField ?? 'reasoning_content';
      target[field] = `${typeof target[field] === 'string' ? target[field] : ''}${reasoning}`;
      continue;
    }
    if (item.type === 'function_call') {
      // A closed schema's tool call (Mistral's) has no field for a Gemini thought signature.
      if (item.namespace !== undefined || item.caller !== undefined || item.providerState?.some((state) => closedSchema !== undefined || state.type !== 'google.thought_signature') === true) throw new FidelityError([{ path, feature: 'function call metadata/replay state', fidelity: 'unsupported' }]);
      const target = assistant(item.assistantMessageId, path);
      target['tool_calls'] = [...(Array.isArray(target['tool_calls']) ? target['tool_calls'] : []), toolCall(item)];
      continue;
    }
    if (item.type === 'custom_tool_call' && conventions.customToolsAsStringFunctions === true) {
      if (item.namespace !== undefined || item.caller !== undefined) throw new FidelityError([{ path, feature: 'custom tool call metadata', fidelity: 'unsupported' }]);
      const target = assistant(item.assistantMessageId, path);
      target['tool_calls'] = [
        ...(Array.isArray(target['tool_calls']) ? target['tool_calls'] : []),
        { id: item.callId, type: 'function', function: { name: item.name, arguments: JSON.stringify({ [CUSTOM_TOOL_INPUT]: item.input }) } },
      ];
      continue;
    }
    if (item.type === 'custom_tool_call_output' && conventions.customToolsAsStringFunctions === true) {
      flushAssistant();
      if (item.caller !== undefined) throw new FidelityError([{ path, feature: 'custom tool result metadata', fidelity: 'unsupported' }]);
      const result = toolResult(item.callId, item.output, `${path}.output`, false);
      messages.push({ role: 'tool', tool_call_id: item.callId, content: result.content });
      if (result.attachments !== undefined) pendingAttachments.push(result.attachments);
      continue;
    }
    if (item.type === 'function_call_output') {
      flushAssistant();
      if (item.namespace !== undefined || item.caller !== undefined) throw new FidelityError([{ path, feature: 'tool result metadata', fidelity: 'unsupported' }]);
      const result = toolResult(item.callId, item.output, `${path}.output`, item.isError === true);
      messages.push({ role: 'tool', tool_call_id: item.callId, content: result.content });
      if (result.attachments !== undefined) pendingAttachments.push(result.attachments);
      continue;
    }
    flushAssistant();
    throw new FidelityError([{ path, feature: item.type, fidelity: 'unsupported', reason: 'Chat has no exact item representation' }]);
  }
  placeBeforeAssistant();
  flushAssistant();
  flushAttachments();
  if (hoist !== undefined) {
    hoist.started = started;
    hoist.leftover.push(...hoisted);
  }
  return messages;
}

function encodeTool(tool: ToolDefinition, index: number, conventions: OpenAiChatHostConventions, policy: FidelityPolicy): unknown {
  if (tool.type === 'web_search' && policy === 'best_effort' && conventions.webSearchTool !== undefined && Object.keys(tool).length === 1) {
    return { type: conventions.webSearchTool === 'orchestrated' ? 'web_search' : conventions.webSearchTool };
  }
  if (tool.type === 'custom' && conventions.customToolsAsStringFunctions === true) {
    return {
      type: 'function',
      function: {
        name: tool.name,
        ...(conventions.explicitFunctionStrictDefault ? { strict: false } : {}),
        ...(tool.description != null ? { description: tool.description } : {}),
        parameters: {
          type: 'object',
          properties: {
            [CUSTOM_TOOL_INPUT]: {
              type: 'string',
              ...(tool.format != null ? { description: `Input constrained by the caller's custom format: ${JSON.stringify(tool.format)}` } : {}),
            },
          },
          required: [CUSTOM_TOOL_INPUT],
          additionalProperties: false,
        },
      },
    };
  }
  if (tool.type !== 'function') throw new FidelityError([{ path: `$.tools[${index}]`, feature: tool.type, fidelity: 'unsupported' }]);
  if (tool.outputSchema != null || tool.allowedCallers != null || tool.deferLoading != null) throw new FidelityError([{ path: `$.tools[${index}]`, feature: 'Responses-only function tool controls', fidelity: 'unsupported' }]);
  return {
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description !== undefined && tool.description !== null ? { description: tool.description } : {}),
      ...(Object.prototype.hasOwnProperty.call(tool, 'parameters') ? { parameters: tool.parameters } : {}),
      ...(tool.strict != null || conventions.explicitFunctionStrictDefault ? { strict: tool.strict ?? false } : {}),
    },
  };
}

function encodeToolChoice(choice: NonNullable<CanonicalResponseRequest['toolChoice']>, conventions: OpenAiChatHostConventions = {}): unknown {
  if (typeof choice === 'string') return choice;
  if (choice.type === 'custom' && conventions.customToolsAsStringFunctions === true && choice.name !== undefined) {
    return { type: 'function', function: { name: choice.name } };
  }
  if (choice.type !== 'function' || choice.name === undefined) throw new FidelityError([{ path: '$.toolChoice', feature: choice.type, fidelity: 'unsupported' }]);
  return { type: 'function', function: { name: choice.name } };
}

// The tool a named choice forces on a host that takes it as `required`. A
// choice naming no declared tool is sent as it came, for the host to refuse.
function namedChoiceAsRequired(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): string | undefined {
  const choice = request.toolChoice;
  if (conventions.namedToolChoiceAsRequired !== true || typeof choice !== 'object' || choice === null) return undefined;
  if (choice.type !== 'function' && !(choice.type === 'custom' && conventions.customToolsAsStringFunctions === true)) return undefined;
  return request.tools?.some((tool) => (tool.type === 'function' || tool.type === 'custom') && tool.name === choice.name) === true ? choice.name : undefined;
}

function encodeTextFormat(format: NonNullable<NonNullable<CanonicalResponseRequest['text']>['format']>): unknown {
  if (format.type === 'text' || format.type === 'json_object') return { type: format.type };
  if (format.type === 'json_schema') return { type: 'json_schema', json_schema: { name: format.name, ...(format.description !== undefined ? { description: format.description } : {}), schema: format.schema, ...(format.strict !== undefined ? { strict: format.strict } : {}) } };
  throw new FidelityError([{ path: '$.text.format', feature: format.type, fidelity: 'unsupported' }]);
}

const UNSUPPORTED_CONTROLS: readonly (keyof CanonicalResponseRequest)[] = [
  'background', 'conversation', 'contextManagement', 'previousResponseId', 'prompt', 'store', 'truncation',
  'maxToolCalls', 'include', 'metadata', 'serviceTier', 'promptCache', 'audio', 'modalities', 'bestOf', 'echo', 'suffix',
  'topK',
];

function requestItems(request: CanonicalResponseRequest): readonly InputItem[] {
  return [
    ...(Array.isArray(request.instructions) ? request.instructions : []),
    ...(Array.isArray(request.input) ? request.input : []),
  ];
}

// A text file is sent as text, so a host without multimodal input takes it.
function itemContentParts(item: InputItem): readonly (InputContentPart | OutputContentPart)[] {
  const parts = item.type === 'message' && Array.isArray(item.content) ? item.content as readonly (InputContentPart | OutputContentPart)[]
    : (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output) ? item.output : [];
  return parts.filter((part) => !chatInlinedTextFile(part as InputContentPart));
}

/** The key a host with a cache-key header is sent, whatever else the hint holds. */
export function promptCacheHeaderKey(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): string | undefined {
  const key = request.promptCache?.key;
  return conventions.promptCacheKeyHeader !== undefined && typeof key === 'string' ? key : undefined;
}

// Only the key has a carrier on these hosts, so a hint holding anything
// else, an option this router does not know included, is still treated as a
// whole.
function promptCacheKeyCarried(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): boolean {
  return (conventions.promptCacheKeyHeader !== undefined || conventions.promptCacheKeyBody === true)
    && typeof request.promptCache?.key === 'string'
    && Object.entries(request.promptCache ?? {}).every(([member, value]) => member === 'key' || value == null);
}

function promptCacheBodyCarried(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): boolean {
  return conventions.openAiRequestOptions === true
    && Object.entries(request.promptCache ?? {}).every(([member, value]) => member === 'key' || member === 'retention' || value == null);
}

function openAiRequestOptionIssues(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): FidelityIssue[] {
  const options = request.providerOptions?.openai;
  if (options === undefined) return [];
  if (conventions.openAiRequestOptions !== true) return [{ path: '$.providerOptions.openai', feature: 'OpenAI-specific options on Chat-compatible target', fidelity: 'unsupported' }];
  return Object.entries(options).flatMap(([member, value]) => member === 'prediction' || member === 'safetyIdentifier' || value == null ? []
    : [{ path: `$.providerOptions.openai.${member}`, feature: `OpenAI ${member} on Chat Completions`, fidelity: 'unsupported' as const }]);
}

function openAiRequestOptionsBody(request: CanonicalResponseRequest, conventions: OpenAiChatHostConventions): Record<string, unknown> {
  const cache = request.promptCache;
  if (conventions.openAiRequestOptions !== true) {
    return conventions.promptCacheKeyBody === true && cache?.key != null ? { prompt_cache_key: cache.key } : {};
  }
  const options = request.providerOptions?.openai;
  return {
    ...(cache?.key != null ? { prompt_cache_key: cache.key } : {}),
    ...(cache?.retention != null ? { prompt_cache_retention: cache.retention } : {}),
    ...(options?.safetyIdentifier != null ? { safety_identifier: options.safetyIdentifier } : {}),
    ...(options?.prediction != null ? { prediction: options.prediction } : {}),
  };
}

// The canonical fields and raw options a closed request schema has no
// property for.
function closedSchemaIssues(request: CanonicalResponseRequest, schema: NonNullable<OpenAiChatHostConventions['requestFields']>, host: string): FidelityIssue[] {
  const bag = openAiChatPassthroughBags(request, host)[0];
  const issue = (path: string, feature: string): FidelityIssue => ({ path, feature, fidelity: 'unsupported', reason: closedSchemaReason(schema) });
  return [
    ...(request.user != null ? [issue('$.user', 'end-user identifier')] : []),
    ...(request.logitBias != null ? [issue('$.logitBias', 'logit bias')] : []),
    ...Object.keys(bag?.values ?? {}).filter((key) => !schema.fields.includes(key))
      .map((key) => issue(`$.providerOptions.other.${bag!.namespace}.${key}`, `request field ${key}`)),
  ];
}

export function analyzeOpenAiChatRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = OPENAI_CHAT_PROFILE,
  policy: FidelityPolicy = 'strict',
  conventions: OpenAiChatHostConventions = {},
): ProviderRequestAnalysis {
  const issues: FidelityIssue[] = [];
  const encryptedReasoningDisclosed = encryptedReasoningRequested(request);
  if (encryptedReasoningDisclosed) issues.push({
    code: 'provider.openai_compatible.reasoning_not_encrypted',
    path: '$.include',
    feature: 'encrypted reasoning request',
    fidelity: 'native',
    reason: 'This route returns no encrypted reasoning item.',
  });
  for (const field of UNSUPPORTED_CONTROLS) if (
    request[field] != null
    && !(field === 'store' && request.store === false)
    && !(field === 'truncation' && request.truncation === 'disabled')
    && !(field === 'include' && encryptedReasoningDisclosed)
    && !(field === 'promptCache' && (promptCacheKeyCarried(request, conventions) || promptCacheBodyCarried(request, conventions)))
  ) issues.push({
    ...(field === 'metadata' ? { code: 'provider.degradation.openai.request_metadata_omitted' as const }
      : field === 'contextManagement' ? { code: 'provider.degradation.openai.context_management_noop' as const }
      : field === 'promptCache' && conventions.omitPromptCacheHint === true ? { code: 'provider.degradation.openai.prompt_cache_hint_omitted' as const }
      : {}),
    path: `$.${field}`, feature: field, fidelity: 'unsupported',
  });
  try { encodeMessages(request, conventions); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  if (conventions.imageDetailOriginal !== true) issues.push(...originalImageDetailIssues(request, 'This Chat Completions host'));
  issues.push(...unsupportedPdfDetailIssues(request, 'Chat Completions'));
  issues.push(...omittedFileNameIssues(request, 'provider.openai.file_name_omitted', 'Chat Completions takes a file name only beside inline document bytes, and sends an image, audio or video file in that medium\'s own part', (part) => isImageFile(part) || part.source.type === 'file_id' || fileMedium(part) !== undefined));
  issues.push(...foreignFileReferenceIssues(request, conventions.fileReferences, 'This Chat Completions host'));
  issues.push(
    ...chatReshapingIssues(request),
    ...documentContextIssues(request, 'provider.openai.document_context_inlined', 'Chat Completions'),
    ...documentCitationIssues(request, 'provider.degradation.openai.document_citations_omitted', 'Chat Completions'),
    ...replayedCitationIssues(request, 'provider.openai.replayed_citations_omitted', 'Chat Completions'),
  );
  if (namedChoiceAsRequired(request, conventions) !== undefined) issues.push({
    code: 'provider.openai_compatible.named_tool_choice_as_required',
    path: '$.toolChoice',
    feature: 'named tool choice',
    fidelity: 'lossless_transform',
    reason: 'This host refuses a named tool_choice, so the choice is sent as "required" with the named tool the only one declared.',
  });
  if (conventions.requiredToolChoiceRequiresReasoningOff === true
    && request.toolChoice === 'required'
    && request.reasoning?.effort !== 'none') issues.push({
    code: 'provider.constraint.openai_compatible.required_tool_choice_while_thinking',
    path: '$.toolChoice',
    relatedPaths: ['$.reasoning.effort'],
    feature: 'required tool choice while thinking',
    fidelity: 'unsupported',
    reason: 'This host does not honour a required tool_choice while it thinks; set reasoning effort "none" to force a tool call.',
  });
  if (conventions.stopRefused === true && request.stop != null) issues.push({
    code: 'provider.constraint.openai_compatible.stop_refused',
    path: '$.stop',
    feature: 'stop sequences',
    fidelity: 'unsupported',
    reason: 'This host refuses stop sequences.',
  });
  if (conventions.noneToolChoiceRefused === true && request.toolChoice === 'none') issues.push({
    code: 'provider.constraint.openai_compatible.none_tool_choice_refused',
    path: '$.toolChoice',
    feature: 'none tool choice',
    fidelity: 'unsupported',
    reason: 'This host refuses a "none" tool_choice; send the request without tools instead.',
  });
  const passthrough = openAiChatPassthroughBags(request, profile?.provider ?? 'openai')[0];
  if (conventions.maxTokensDoesNotBoundReasoning === true && passthrough !== undefined && Object.hasOwn(passthrough.values, 'max_tokens')) issues.push({
    code: 'provider.constraint.openai_compatible.max_tokens_does_not_bound_reasoning',
    path: `$.providerOptions.other.${passthrough.namespace}.max_tokens`,
    relatedPaths: ['$.maxOutputTokens'],
    feature: 'max_tokens passthrough',
    fidelity: 'unsupported',
    reason: 'This host does not bound reasoning output by max_tokens; set the canonical output cap, which is sent as max_completion_tokens.',
  });
  // The provider options bag is spread into the body as sent, so a refused field there is refused too.
  if (conventions.stopRefused === true && passthrough !== undefined && Object.hasOwn(passthrough.values, 'stop')) issues.push({
    code: 'provider.constraint.openai_compatible.stop_refused',
    path: `$.providerOptions.other.${passthrough.namespace}.stop`,
    feature: 'stop sequences',
    fidelity: 'unsupported',
    reason: 'This host refuses stop sequences.',
  });
  if (conventions.noneToolChoiceRefused === true && passthrough !== undefined && passthrough.values['tool_choice'] === 'none') issues.push({
    code: 'provider.constraint.openai_compatible.none_tool_choice_refused',
    path: `$.providerOptions.other.${passthrough.namespace}.tool_choice`,
    feature: 'none tool choice',
    fidelity: 'unsupported',
    reason: 'This host refuses a "none" tool_choice; send the request without tools instead.',
  });
  request.tools?.forEach((tool, index) => { try { encodeTool(tool, index, conventions, policy); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; } });
  if (conventions.webSearchTool === 'orchestrated' && request.tools?.some((tool) => tool.type === 'web_search')) {
    if (request.tools.some((tool) => (tool.type === 'function' || tool.type === 'custom') && isHostedName(tool.name))) {
      issues.push({ path: '$.tools', feature: 'client and hosted search tool names collide', fidelity: 'unsupported' });
    }
  }
  // A custom tool's calls come back as function calls, told apart by name.
  if (conventions.customToolsAsStringFunctions === true && openAiChatCustomToolNames(request).size > 0) {
    const seen = new Set<string>();
    request.tools?.forEach((tool, index) => {
      if (tool.type !== 'function' && tool.type !== 'custom') return;
      if (seen.has(tool.name)) issues.push({ path: `$.tools[${index}].name`, feature: 'tool name declared twice', fidelity: 'unsupported' });
      seen.add(tool.name);
    });
    const customNames = openAiChatCustomToolNames(request);
    const functionNames = new Set([
      ...(request.tools ?? []).flatMap((tool) => tool.type === 'function' ? [tool.name] : []),
      ...requestItems(request).flatMap((item) => item.type === 'function_call' ? [item.name] : []),
    ]);
    if (requestItems(request).some((item) => (item.type === 'custom_tool_call' && functionNames.has(item.name))
      || (item.type === 'function_call' && customNames.has(item.name)))) {
      issues.push({ path: '$.input', feature: 'custom and function tool names collide', fidelity: 'unsupported' });
    }
  }
  const items = requestItems(request);
  if (profile?.capabilities['reasoning'] === 'unsupported' && (request.reasoning != null || items.some((item) => item.type === 'reasoning'))) {
    issues.push({ path: '$.reasoning', feature: 'reasoning', fidelity: 'unsupported', reason: `${profile.id} does not support reasoning` });
  }
  if (profile?.capabilities['function_tools'] === 'unsupported' && (
    request.tools?.some((tool) => tool.type === 'function') === true
    || items.some((item) => item.type === 'function_call' || item.type === 'function_call_output')
  )) {
    issues.push({ path: '$.tools', feature: 'function tools', fidelity: 'unsupported', reason: `${profile.id} does not support function tools` });
  }
  if (profile?.capabilities['multimodal'] === 'unsupported' && items.some((item) => itemContentParts(item).some((part) => part.type !== 'input_text' && part.type !== 'output_text' && part.type !== 'refusal' && part.type !== 'reasoning_text'
    && !(conventions.documentInput === 'native' && part.type === 'input_file' && !isImageFile(part))))) {
    issues.push({ path: '$.input', feature: 'multimodal content', fidelity: 'unsupported', reason: `${profile.id} does not support multimodal content` });
  }
  if (profile?.capabilities['structured_output'] === 'unsupported' && request.text?.format != null && request.text.format.type !== 'text') {
    issues.push({ path: '$.text.format', feature: 'structured output', fidelity: 'unsupported', reason: `${profile.id} does not support structured output` });
  }
  if (request.text?.verbosity != null) issues.push({ path: '$.text.verbosity', feature: 'verbosity', fidelity: 'unsupported' });
  if (request.reasoning?.budgetTokens != null) issues.push({
    code: 'provider.fidelity.openai.manual_thinking_budget',
    path: '$.reasoning.budgetTokens',
    relatedPaths: ['$.reasoning.mode'],
    feature: 'manual thinking token budget',
    fidelity: 'unsupported',
    reason: 'OpenAI Chat has no exact carrier for an Anthropic manual token budget.',
  });
  if (request.reasoning?.mode != null) issues.push({
    code: request.reasoning.mode === 'adaptive' && request.reasoning.budgetTokens == null
      ? 'provider.degradation.openai.reasoning_control_omitted'
      : 'provider.fidelity.openai.manual_thinking_mode',
    path: '$.reasoning.mode',
    relatedPaths: ['$.reasoning.budgetTokens'],
    feature: 'manual thinking mode',
    fidelity: 'unsupported',
    reason: 'OpenAI Chat has no exact carrier for an Anthropic reasoning mode.',
  });
  if (request.reasoning?.summary != null || request.reasoning?.context != null) issues.push({ path: '$.reasoning', feature: 'non-effort reasoning controls', fidelity: 'unsupported' });
  if (request.reasoning?.display !== undefined) issues.push({
    code: request.reasoning.display === 'omitted'
      ? 'provider.degradation.openai.reasoning_display_noop'
      : 'provider.degradation.openai.reasoning_display_omitted',
    path: '$.reasoning.display',
    feature: 'Anthropic reasoning display policy',
    fidelity: 'unsupported',
  });
  if (request.reasoning?.includeThoughts !== undefined) issues.push({ path: '$.reasoning.includeThoughts', feature: 'Google thought-summary inclusion', fidelity: 'unsupported', reason: 'OpenAI Chat has no caller-controlled thought-summary request field.' });
  if (request.streamOptions?.includeObfuscation != null) issues.push({ path: '$.streamOptions.includeObfuscation', feature: 'stream obfuscation', fidelity: 'unsupported' });
  if (request.streamOptions?.includeUsage != null && request.stream !== true) issues.push({ path: '$.streamOptions.includeUsage', feature: 'usage stream option on non-stream request', fidelity: 'unsupported' });
  issues.push(...openAiRequestOptionIssues(request, conventions));
  if (conventions.requestFields !== undefined) issues.push(...closedSchemaIssues(request, conventions.requestFields, profile?.provider ?? 'openai'));
  // A host sent no stream_options cannot be told to leave usage out.
  if (conventions.omitStreamOptions === true && request.streamOptions?.includeUsage === false) issues.push({ path: '$.streamOptions.includeUsage', feature: 'usage left out of the stream', fidelity: 'unsupported', reason: 'usage on the stream without stream_options is unverified' });
  if (hasOtherAnthropicOptions(request)) issues.push({ path: '$.providerOptions.anthropic', feature: 'Anthropic options on Chat-compatible target', fidelity: 'unsupported' });
  if (hasForeignAnthropicBetas(request)) issues.push(foreignAnthropicBetaIssue('provider.degradation.openai.public_beta_omitted', 'OpenAI Chat Completions'));
  const cacheBreakpoints = hasForeignCacheBreakpoints(request);
  if (cacheBreakpoints) issues.push(foreignCacheBreakpointIssue('provider.degradation.openai.cache_control_omitted', 'OpenAI Chat Completions'));
  const hoistedInstruction = conventions.systemMessages === 'leading-only' && hasNonLeadingInstruction(request);
  if (hoistedInstruction) issues.push({
    code: 'provider.degradation.openai.non_leading_instruction_hoisted', path: '$.input', feature: NON_LEADING_INSTRUCTION, fidelity: 'unsupported',
    reason: 'This host\'s chat template takes system messages only at the start, so a later instruction is sent as text in the adjacent user turn.',
  });
  if (request.providerOptions?.google !== undefined) issues.push({ path: '$.providerOptions.google', feature: 'Google options on Chat-compatible target', fidelity: 'unsupported' });
  const targetNamespace = profile?.provider ?? 'openai';
  const unmatchedOptions = Object.keys(request.providerOptions?.other ?? {}).filter((key) => key !== targetNamespace && key !== 'openai');
  if (unmatchedOptions.length > 0) issues.push({ path: '$.providerOptions.other', feature: `unmatched provider options: ${unmatchedOptions.join(', ')}`, fidelity: 'unsupported' });
  const features = new Set<ProviderRequestFeature>();
  if (request.metadata != null) features.add('request.metadata');
  if (request.contextManagement != null) features.add('request.context_management');
  for (const feature of documentCitationFeatures(request)) features.add(feature);
  if (request.promptCache != null && conventions.omitPromptCacheHint === true && !promptCacheKeyCarried(request, conventions)) features.add('prompt_cache.transport_hint');
  for (const feature of foreignAnthropicBetaFeature(request)) features.add(feature);
  for (const feature of foreignCacheBreakpointFeature(cacheBreakpoints)) features.add(feature);
  if (hoistedInstruction) features.add('responses.non_leading_instruction');
  // A named budget is an instruction, not a hint, so it stays fail-closed.
  if (request.reasoning?.mode === 'adaptive' && request.reasoning.budgetTokens == null) {
    features.add('reasoning.cross_dialect_adaptive');
  }
  if (request.reasoning?.display !== undefined) {
    features.add(request.reasoning.display === 'omitted' ? 'reasoning.display_omitted' : 'reasoning.display');
  }
  const report = mergeFidelityReports(
    fidelityReport(issues),
    analyzeFunctionInputSchemas(profile, (request.tools ?? []).flatMap((tool, index) => tool.type === 'function'
      ? [{ tool, path: `$.tools[${index}].parameters` }]
      : [])),
    analyzeReasoningEffort(request, profile),
    evaluateProviderConstraints(profile, features),
  );
  const degraded = applyProviderDegradations(profile, features, report.issues, policy);
  return { ...degraded, features };
}

export function encodeOpenAiChatRequest(request: CanonicalResponseRequest, context: ProviderEgressContext, conventions: OpenAiChatHostConventions = {}): OpenAiChatCanonicalBody {
  const { maxTokensField = 'max_completion_tokens' } = conventions;
  const profile = context.profile;
  const report = analyzeOpenAiChatRequest(request, profile, context.fidelity.policy, conventions);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues);
  const providerExtensions = openAiChatPassthroughBags(request, profile?.provider ?? 'openai')[0]?.values ?? {};
  const forced = namedChoiceAsRequired(request, conventions);
  const result: Record<string, unknown> = {
    model: request.model,
    messages: encodeMessages(request, conventions),
    ...(request.temperature != null ? { temperature: request.temperature } : {}),
    ...(request.topP != null ? { top_p: request.topP } : {}),
    ...(request.maxOutputTokens != null ? { [maxTokensField]: request.maxOutputTokens } : {}),
    ...(request.stop != null ? { stop: request.stop } : {}),
    ...(request.stream === true ? { stream: true } : {}),
    ...(request.streamOptions?.includeUsage != null && conventions.omitStreamOptions !== true
      ? { stream_options: { include_usage: request.streamOptions.includeUsage } }
      : {}),
    ...(request.tools != null ? { tools: request.tools.flatMap((tool, index) => forced === undefined || ((tool.type === 'function' || tool.type === 'custom') && tool.name === forced) ? [encodeTool(tool, index, conventions, context.fidelity.policy)] : []) } : {}),
    ...(request.toolChoice != null ? { tool_choice: forced === undefined ? encodeToolChoice(request.toolChoice, conventions) : 'required' } : {}),
    ...(request.text?.format != null ? { response_format: encodeTextFormat(request.text.format) } : {}),
    ...(conventions.separateReasoningField === undefined ? {} : { [conventions.separateReasoningField]: true }),
    ...(request.reasoning?.effort === 'none' && conventions.disableThinkingSwitch ? { enable_thinking: false }
      : request.reasoning?.effort === 'none' && conventions.reasoningOffByDefault ? {}
      : request.reasoning?.effort != null ? { reasoning_effort: request.reasoning.effort } : {}),
    ...(request.seed != null ? { [conventions.seedField ?? 'seed']: request.seed } : {}),
    ...(request.logprobs != null ? { logprobs: request.logprobs.enabled, ...(request.logprobs.topLogprobs != null ? { top_logprobs: request.logprobs.topLogprobs } : {}) } : {}),
    ...(request.parallelToolCalls != null && request.tools != null ? { parallel_tool_calls: request.parallelToolCalls } : {}),
    ...(request.candidateCount != null ? { n: request.candidateCount } : {}),
    ...(request.frequencyPenalty != null ? { frequency_penalty: request.frequencyPenalty } : {}),
    ...(request.presencePenalty != null ? { presence_penalty: request.presencePenalty } : {}),
    ...(request.logitBias != null ? { logit_bias: request.logitBias } : {}),
    ...(request.user != null ? { user: request.user } : {}),
    ...openAiRequestOptionsBody(request, conventions),
  };
  for (const key of Object.keys(providerExtensions)) if (key in result && conventions.passthroughWins !== true) throw new FidelityError([{ path: `$.providerOptions.other.${profile?.provider ?? 'openai'}.${key}`, feature: 'canonical field override', fidelity: 'unsupported' }]);
  const body = { ...result, ...providerExtensions };
  // The request analysis refuses what it can name; this holds the rest of the body to the schema too.
  const schema = conventions.requestFields;
  if (schema !== undefined) {
    const stray = Object.keys(body).filter((key) => !schema.fields.includes(key));
    if (stray.length > 0) throw new FidelityError(stray.map((key) => ({ path: '$', feature: `request field ${key}`, fidelity: 'unsupported' as const, reason: closedSchemaReason(schema) })));
  }
  if (conventions.omitStreamOptions === true && 'stream_options' in body) throw new FidelityError([{ path: '$', feature: 'request field stream_options', fidelity: 'unsupported', reason: OMITTED_STREAM_OPTIONS }]);
  return body;
}

function termination(nativeReason: unknown, hasCalls: boolean, conventions: OpenAiChatHostConventions): Termination {
  const native = typeof nativeReason === 'string' ? nativeReason : null;
  // Mistral ends a turn at the model's own context limit with `model_length`, and a failed one with `error`.
  const documented = native !== null && conventions.nativeFinishReasons !== undefined && Object.hasOwn(conventions.nativeFinishReasons, native)
    ? conventions.nativeFinishReasons[native] : undefined;
  const reason = documented ?? (native === 'length' ? 'length'
    : native === 'content_filter' ? 'content_filter'
      : native === 'tool_calls' || hasCalls ? 'tool_calls'
        : native === 'stop' || native === null ? 'stop' : 'unknown');
  return { reason, ...(native !== null ? { nativeReason: native } : {}) };
}

// OpenAI-compatible hosts carry reasoning as `reasoning` or `reasoning_content`.
// Under exact aliases both present must agree: taking either one of two
// different values would silently drop or duplicate reasoning.
function reasoningText(carrier: Record<string, unknown>, path: string, conventions: OpenAiChatHostConventions): string | undefined {
  const reasoning = typeof carrier['reasoning'] === 'string' ? carrier['reasoning'] : undefined;
  const reasoningContent = typeof carrier['reasoning_content'] === 'string' ? carrier['reasoning_content'] : undefined;
  if (conventions.exactReasoningAliases === true && reasoning !== undefined && reasoningContent !== undefined && reasoning !== reasoningContent) {
    throw new TypeError(`${path}: reasoning and reasoning_content disagree`);
  }
  return reasoning ?? reasoningContent;
}

function usage(raw: unknown, profile: ProviderProfile, conventions: OpenAiChatHostConventions): Usage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const snapshot = rawUsage(raw as Record<string, unknown>, conventions);
  if (snapshot.inputTokens === undefined || snapshot.outputTokens === undefined) return undefined;
  return normalizeProviderUsage(snapshot, profile);
}

type RawUsage = ReturnType<typeof rawUsage>;

function completeUsageAccumulator(profile: ProviderProfile): { apply(snapshot: RawUsage): Usage | undefined } {
  const accumulator = new ProviderUsageAccumulator(profile);
  // Partial reports must not become zero-filled complete usage.
  let pending: Partial<RawUsage> | undefined = {};
  return {
    apply(snapshot) {
      const buffered = pending;
      for (const key of Object.keys(snapshot) as (keyof RawUsage)[]) {
        const incoming = snapshot[key];
        if (incoming === undefined) continue;
        if (!Number.isInteger(incoming) || incoming < 0) throw new CanonicalValidationError(`$.usage.${key}`, 'must be a finite non-negative integer');
        if (buffered !== undefined) buffered[key] = profile.usage.streaming === 'delta' ? (buffered[key] ?? 0) + incoming : incoming;
      }
      if (buffered === undefined) return accumulator.apply(snapshot);
      if (profile.usage.streaming !== 'delta' && snapshot.totalTokens === undefined
          && (snapshot.inputTokens !== undefined || snapshot.outputTokens !== undefined)) delete buffered.totalTokens;
      if (buffered.inputTokens === undefined || buffered.outputTokens === undefined) return undefined;
      const normalized = accumulator.apply(buffered);
      pending = undefined;
      return normalized;
    },
  };
}

function rawUsage(value: Record<string, unknown>, conventions: OpenAiChatHostConventions) {
  const inputDetails = typeof value['prompt_tokens_details'] === 'object' && value['prompt_tokens_details'] !== null ? value['prompt_tokens_details'] as Record<string, unknown> : undefined;
  const outputDetails = typeof value['completion_tokens_details'] === 'object' && value['completion_tokens_details'] !== null ? value['completion_tokens_details'] as Record<string, unknown> : undefined;
  return {
    inputTokens: number(value['prompt_tokens']),
    outputTokens: number(value['completion_tokens']),
    totalTokens: number(value['total_tokens']),
    cachedTokens: number(inputDetails?.['cached_tokens']),
    cacheWriteTokens: number(inputDetails?.['cache_write_tokens']),
    reasoningTokens: number(outputDetails?.['reasoning_tokens']),
    ...predictionCounts(outputDetails, conventions),
  };
}

function predictionCounts(outputDetails: Record<string, unknown> | undefined, conventions: OpenAiChatHostConventions) {
  if (conventions.predictionTokensNotPredictedOutputs === true || outputDetails === undefined) return {};
  return {
    acceptedPredictionTokens: number(outputDetails['accepted_prediction_tokens']),
    rejectedPredictionTokens: number(outputDetails['rejected_prediction_tokens']),
  };
}

function tokenLogprobs(raw: unknown): readonly TokenLogprob[] | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const content = (raw as Record<string, unknown>)['content'];
  if (!Array.isArray(content)) return undefined;
  return content.flatMap((entry): TokenLogprob[] => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    if (typeof row['token'] !== 'string' || number(row['logprob']) === undefined) return [];
    return [{ token: row['token'], logprob: number(row['logprob']) ?? 0, ...(Array.isArray(row['bytes']) ? { bytes: row['bytes'].filter((v): v is number => typeof v === 'number') } : {}) }];
  });
}

// Preserve upstream response extras in the Chat dialect extension.
function chatProviderExtras(rawResponse: Record<string, unknown>, choice: Record<string, unknown>): JsonObject | undefined {
  const rawUsage = typeof rawResponse['usage'] === 'object' && rawResponse['usage'] !== null ? rawResponse['usage'] as Record<string, unknown> : {};
  const extras: Record<string, unknown> = {
    ...(typeof rawResponse['provider'] === 'string' ? { provider: rawResponse['provider'] } : {}),
    ...(typeof choice['native_finish_reason'] === 'string' ? { native_finish_reason: choice['native_finish_reason'] } : {}),
    ...(typeof rawUsage['cost'] === 'number' ? { cost: rawUsage['cost'] } : {}),
    ...(rawUsage['cost_details'] !== undefined ? { cost_details: rawUsage['cost_details'] } : {}),
    ...(typeof rawUsage['is_byok'] === 'boolean' ? { is_byok: rawUsage['is_byok'] } : {}),
  };
  return Object.keys(extras).length > 0 ? (extras as JsonObject) : undefined;
}

function rawLogprobsObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

// An assistant turn whose role or text the decoder cannot read is malformed,
// never a turn to drop silently.
function assertAssistantDelta(message: Record<string, unknown>, path: string, conventions: OpenAiChatHostConventions): void {
  if (message['role'] !== undefined && message['role'] !== null && message['role'] !== 'assistant') throw new TypeError(`${path}.role: expected "assistant"`);
  if (conventions.thinkingChunks === true && Array.isArray(message['content'])) return;
  if (message['content'] !== undefined && message['content'] !== null && typeof message['content'] !== 'string') throw new TypeError(`${path}.content: expected a string or null`);
}

type ContentChunk =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly texts: readonly string[]; readonly open: boolean };

function onlyKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new TypeError(`${path}.${unknown}: not a field of this Mistral chunk`);
}

function textChunk(chunk: Record<string, unknown>, path: string): string {
  onlyKeys(chunk, ['type', 'text'], path);
  return string(chunk['text'], `${path}.text`);
}

// Assistant content chunks (Mistral's), in order. Anything but text, and
// thinking made of text, fails the turn rather than reading as an empty one.
function contentChunks(content: readonly unknown[], path: string): ContentChunk[] {
  return content.map((raw, index): ContentChunk => {
    const at = `${path}[${index}]`;
    const chunk = object(raw, at);
    if (chunk['type'] === 'text') return { type: 'text', text: textChunk(chunk, at) };
    if (chunk['type'] !== 'thinking') throw new TypeError(`${at}.type: unsupported Mistral content chunk ${JSON.stringify(chunk['type'])}`);
    onlyKeys(chunk, ['type', 'thinking', 'signature', 'closed'], at);
    if (chunk['closed'] !== undefined && typeof chunk['closed'] !== 'boolean') throw new TypeError(`${at}.closed: expected a boolean`);
    // The canonical reasoning item has no carrier Mistral's signature could be replayed from.
    if (chunk['signature'] !== undefined && chunk['signature'] !== null && chunk['signature'] !== '') throw new TypeError(`${at}.signature: a signed Mistral thinking chunk cannot be replayed, so it is refused`);
    const thinking = chunk['thinking'];
    if (!Array.isArray(thinking)) throw new TypeError(`${at}.thinking: expected a chunk list`);
    return {
      type: 'thinking',
      open: chunk['closed'] === false,
      texts: thinking.map((rawInner, innerIndex) => {
        const innerAt = `${at}.thinking[${innerIndex}]`;
        const inner = object(rawInner, innerAt);
        if (inner['type'] === 'reference' || inner['type'] === 'tool_reference') throw new TypeError(`${innerAt}.type: a ${inner['type']} chunk comes from a Mistral built-in tool this adapter does not offer`);
        if (inner['type'] !== 'text') throw new TypeError(`${innerAt}.type: unsupported Mistral thinking chunk ${JSON.stringify(inner['type'])}`);
        return textChunk(inner, innerAt);
      }),
    };
  });
}

// A token logprob stream has no single text part to sit on once content is a chunk list.
function refuseChunkLogprobs(rawLogprobs: unknown, path: string): void {
  if (rawLogprobsObject(rawLogprobs) !== undefined) throw new TypeError(`${path}: token logprobs beside Mistral content chunks cannot be placed`);
}

// A host may send a call's arguments as the object itself (Mistral); anything
// else but a string is malformed there.
function callArguments(value: unknown, conventions: OpenAiChatHostConventions, path: string): string | undefined {
  if (typeof value === 'string') return value;
  if (conventions.objectCallArguments !== true || value === undefined) return undefined;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return JSON.stringify(value);
  throw new TypeError(`${path}: expected a string or an object`);
}

type ChunkLane = { lane: 'text' | 'reasoning'; text: string; open: boolean };

// Each lane fragment of a content chunk list in order, dropping empty text.
// Buffered and streamed content both read through this, so consecutive
// fragments of one lane join and an empty thinking chunk splits nothing.
// A thinking chunk with no text stays as an empty fragment: it only says
// whether the reasoning before it is still open, as a closing chunk does.
function chunkLanes(chunks: readonly ContentChunk[]): ChunkLane[] {
  return chunks.flatMap((chunk): ChunkLane[] => {
    if (chunk.type === 'text') return chunk.text === '' ? [] : [{ lane: 'text', text: chunk.text, open: false }];
    const texts = chunk.texts.filter((text) => text !== '');
    return texts.length === 0 ? [{ lane: 'reasoning', text: '', open: chunk.open }] : texts.map((text) => ({ lane: 'reasoning', text, open: chunk.open }));
  });
}

function assertFunctionToolCall(call: Record<string, unknown>, path: string): void {
  if (call['type'] !== undefined && call['type'] !== null && call['type'] !== 'function') throw new TypeError(`${path}.type: expected "function"`);
}

function decodeChoice(
  raw: unknown,
  rawResponse: Record<string, unknown>,
  context: ProviderIngressContext,
  responseIndex: number,
  conventions: OpenAiChatHostConventions,
): { response: CanonicalResponse; coordinate: ResponseCoordinate } {
  const choice = object(raw, `$.choices[${responseIndex}]`);
  const candidateIndex = number(choice['index']) ?? responseIndex;
  if (!Number.isInteger(candidateIndex) || candidateIndex < 0) throw new TypeError(`$.choices[${responseIndex}].index: invalid candidate index`);
  const message = object(choice['message'], `$.choices[${responseIndex}].message`);
  assertAssistantDelta(message, `$.choices[${responseIndex}].message`, conventions);
  const output: OutputItem[] = [];
  const ids = createCanonicalIdGenerator();
  const assistantMessageId = ids.next('message');
  const search = conventions.webSearchTool === undefined ? undefined : new ChatWebSearch(conventions.webSearchTool);
  search?.observe(message);
  if (search !== undefined) output.push(...search.takeCalls(assistantMessageId));
  const reasoning = reasoningText(message, `$.choices[${responseIndex}].message`, conventions);
  if (reasoning !== undefined) output.push({
    type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [{ type: 'reasoning_text', text: reasoning }], summary: [],
    ...(conventions.plainReasoningEnvelope === true ? { encryptedContent: plainReasoningEnvelope(reasoning) } : {}),
  });
  const content: OutputContentPart[] = [];
  if (Array.isArray(message['content'])) {
    const path = `$.choices[${responseIndex}].message`;
    refuseChunkLogprobs(choice['logprobs'], `$.choices[${responseIndex}].logprobs`);
    if (message['refusal'] != null) throw new TypeError(`${path}.refusal: Mistral content chunks carry no refusal`);
    // Each run of one lane is one item with one part, in order, as the stream reads it.
    const runs: ChunkLane[] = [];
    for (const fragment of chunkLanes(contentChunks(message['content'], `${path}.content`))) {
      // The latest thinking chunk of a run says whether it is still open.
      const last = runs.at(-1);
      if (last?.lane === fragment.lane) Object.assign(last, { text: last.text + fragment.text, open: fragment.open });
      else if (fragment.text !== '') runs.push({ ...fragment });
    }
    for (const run of runs) {
      output.push(run.lane === 'text'
        ? { type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: run.text, annotations: [] }] }
        : {
          // A finished response holding a thinking chunk left open has unfinished reasoning.
          type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: run.open ? 'incomplete' : 'completed',
          content: [{ type: 'reasoning_text', text: run.text }], summary: [],
          ...(conventions.plainReasoningEnvelope === true ? { encryptedContent: plainReasoningEnvelope(run.text) } : {}),
        });
    }
  } else if (typeof message['content'] === 'string') {
    const logprobs = tokenLogprobs(choice['logprobs']);
    const rawLogprobs = rawLogprobsObject(choice['logprobs']);
    content.push({
      type: 'output_text', text: message['content'], annotations: search?.annotations(message['content']) ?? [],
      ...(logprobs !== undefined ? { logprobs } : {}),
      // The verbatim OpenAI logprobs object rides the dialect extension so a
      // Chat egress can pass it through unchanged.
      ...(rawLogprobs !== undefined ? { extensions: { 'openai.chat': { logprobs: rawLogprobs } } } : {}),
    });
  }
  if (typeof message['refusal'] === 'string') content.push({ type: 'refusal', refusal: message['refusal'] });
  if (content.length > 0) output.push({ type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content });
  const calls = message['tool_calls'];
  const callIds = new Set<string>();
  if (Array.isArray(calls)) calls.forEach((rawCall, callIndex) => {
    const call = object(rawCall, `$.choices[${responseIndex}].message.tool_calls[${callIndex}]`);
    assertFunctionToolCall(call, `$.choices[${responseIndex}].message.tool_calls[${callIndex}]`);
    const callId = string(call['id'], `$.choices[${responseIndex}].message.tool_calls[${callIndex}].id`);
    if (callIds.has(callId)) throw new TypeError(`$.choices[${responseIndex}].message.tool_calls[${callIndex}].id repeats a tool call id`);
    callIds.add(callId);
    const fn = object(call['function'], `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function`);
    const signature = extractToolCallSignature(call['extra_content']);
    const name = string(fn['name'], `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function.name`);
    if (conventions.customToolsAsStringFunctions === true && context.customToolNames?.has(name) === true) {
      output.push({
        type: 'custom_tool_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed',
        callId,
        callIdSource: 'provider',
        name,
        input: customToolInput(callArguments(fn['arguments'], conventions, `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function.arguments`) ?? '', name),
      });
      return;
    }
    output.push({
      type: 'function_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed',
      callId,
      callIdSource: 'provider',
      name: string(fn['name'], `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function.name`),
      arguments: callArguments(fn['arguments'], conventions, `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function.arguments`) ?? '',
      ...(signature !== undefined ? { providerState: [{ type: 'google.thought_signature', signature, encoding: 'base64' }] } : {}),
    });
  });
  const providerResponseId = string(rawResponse['id'], '$.id');
  const id = context.publicResponseIdFor({ inputIndex: 0, candidateIndex }, providerResponseId);
  const term = termination(choice['finish_reason'], output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call'), conventions);
  const decodedUsage = usage(rawResponse['usage'], context.profile, conventions);
  const searchUsage = chatSearchUsage(rawResponse['usage'], conventions);
  const providerExtras = chatProviderExtras(rawResponse, choice);
  const extensions = providerExtras === undefined ? searchUsage : { ...searchUsage, 'openai.chat': { provider_extras: providerExtras } };
  return {
    response: {
      ...(extensions !== undefined ? { extensions } : {}),
      id, providerResponseId, object: 'response', provider: context.profile.provider,
      model: typeof rawResponse['model'] === 'string' && rawResponse['model'] !== '' ? rawResponse['model'] : (context.requestModel ?? ''),
      createdAt: number(rawResponse['created']) ?? Math.floor(Date.now() / 1000),
      status: responseStatus(term), output, ...(decodedUsage !== undefined ? { usage: decodedUsage } : {}),
      termination: term,
    },
    coordinate: { responseIndex, inputIndex: 0, candidateIndex },
  };
}

export function decodeOpenAiChatResponse(raw: unknown, context: ProviderIngressContext, conventions: OpenAiChatHostConventions = {}): ModelInvocationResult {
  const response = object(raw, '$');
  const choices = response['choices'];
  if (!Array.isArray(choices) || choices.length === 0) throw new TypeError('$.choices: expected non-empty array');
  const decoded = choices.map((choice, index) => decodeChoice(choice, response, context, index, conventions));
  const seen = new Set<number>();
  for (const entry of decoded) {
    if (seen.has(entry.coordinate.candidateIndex)) throw new TypeError('$.choices: duplicate candidate index');
    seen.add(entry.coordinate.candidateIndex);
  }
  const responses = decoded.map((entry) => entry.response);
  const coordinates = decoded.map((entry) => entry.coordinate);
  if (responses.length > 1) {
    const aggregateUsage = usage(response['usage'], context.profile, conventions);
    const invocationCreatedAt = number(response['created']);
    return {
      invocation: {
        id: responses[0]!.id,
        providerInvocationId: string(response['id'], '$.id'),
        ...(typeof response['model'] === 'string' ? { model: response['model'] } : {}),
        ...(invocationCreatedAt !== undefined ? { createdAt: invocationCreatedAt } : {}),
        ...(aggregateUsage !== undefined ? { usage: aggregateUsage } : {}),
      },
      responses: responses.map(({ usage: _usage, ...candidate }) => candidate),
      coordinates,
    };
  }
  return { responses, coordinates };
}

interface ChoiceStreamState {
  readonly search?: ChatWebSearch;
  readonly responseIndex: number;
  readonly candidateIndex: number;
  readonly responseId: string;
  readonly providerResponseId: string;
  readonly accumulator: CanonicalStreamAccumulator;
  readonly assistantMessageId: string;
  sequence: number;
  nextOutputIndex: number;
  active?: { type: 'text' | 'refusal' | 'reasoning'; outputIndex: number; item: OutputItem; content: OutputContentPart };
  // Whether the active reasoning's latest thinking chunk was left open.
  reasoningOpen?: boolean;
  // A chunk list and a refusal are refused together, in one delta or in separate ones.
  chunkListSeen?: boolean;
  refusalSeen?: boolean;
  // `argumentShape` is how a call's object-or-string arguments have arrived so far.
  readonly tools: Map<number,
    | { outputIndex: number; item: Extract<OutputItem, { type: 'function_call' }>; argumentShape?: 'fragments' | 'object' }
    // A custom tool's arguments are buffered: its input is the one string
    // they carry, known only once they are complete.
    | { outputIndex: number; item: Extract<OutputItem, { type: 'custom_tool_call' }>; arguments: string; argumentShape?: 'fragments' | 'object' }>;
  // The tools key each wire index now feeds, once a new call id reused the index.
  readonly toolKeys: Map<number, number>;
  termination?: Termination;
  model: string;
  createdAt: number;
  // Some hosts (Moonshot) report usage only inside the choice when the
  // request did not ask for a top-level usage chunk. Kept raw: it is read
  // only when no top-level usage arrives.
  choiceUsage?: RawUsage[];
}

export interface OpenAiChatStreamDecoder {
  decode(raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

function keepChoiceUsage(state: ChoiceStreamState, raw: unknown, conventions: OpenAiChatHostConventions): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
  const snapshot = rawUsage(raw as Record<string, unknown>, conventions);
  if (Object.values(snapshot).every((count) => count === undefined)) return;
  (state.choiceUsage ??= []).push(snapshot);
}

function choiceUsage(state: ChoiceStreamState, profile: ProviderProfile): Usage | undefined {
  if (state.choiceUsage === undefined) return undefined;
  const accumulator = completeUsageAccumulator(profile);
  let usage: Usage | undefined;
  for (const snapshot of state.choiceUsage) usage = accumulator.apply(snapshot);
  return usage;
}

export function createOpenAiChatStreamDecoder(context: ProviderIngressContext, conventions: OpenAiChatHostConventions = {}): OpenAiChatStreamDecoder {
  const states = new Map<number, ChoiceStreamState>();
  let latestUsage: Usage | undefined;
  let searchUsage: CanonicalResponse['extensions'];
  // DigitalOcean sends one complete usage report per server-side tool round,
  // all under the same completion id. These are per-round totals.
  const usageAccumulator = completeUsageAccumulator(conventions.webSearchTool === 'orchestrated'
    ? { ...context.profile, usage: { ...context.profile.usage, streaming: 'delta' } }
    : context.profile);
  let providerResponseId: string | undefined;

  const wrap = (state: ChoiceStreamState, event: CanonicalStreamEvent): ModelStreamEvent => {
    state.accumulator.apply(event);
    return { responseIndex: state.responseIndex, inputIndex: 0, candidateIndex: state.candidateIndex, event };
  };
  const base = (state: ChoiceStreamState) => ({ sequenceNumber: state.sequence++, responseId: state.responseId });
  const snapshot = (state: ChoiceStreamState, status: CanonicalResponse['status']): CanonicalResponse => ({
    id: state.responseId, providerResponseId: state.providerResponseId, object: 'response', provider: context.profile.provider,
    model: state.model, createdAt: state.createdAt, status, output: [],
  });
  const ensure = (candidateIndex: number, rawResponse: Record<string, unknown>, out: ModelStreamEvent[]): ChoiceStreamState => {
    const existing = states.get(candidateIndex);
    if (existing !== undefined) return existing;
    const nativeId = string(rawResponse['id'], '$.id');
    if (providerResponseId !== undefined && providerResponseId !== nativeId) throw new TypeError('OpenAI stream response id changed');
    providerResponseId = nativeId;
    const responseIndex = states.size;
    const state: ChoiceStreamState = {
      ...(conventions.webSearchTool === undefined ? {} : { search: new ChatWebSearch(conventions.webSearchTool) }),
      responseIndex, candidateIndex, providerResponseId: nativeId,
      responseId: context.publicResponseIdFor({ inputIndex: 0, candidateIndex }, nativeId),
      accumulator: new CanonicalStreamAccumulator(), assistantMessageId: createCanonicalIdGenerator().next('message'), sequence: 0, nextOutputIndex: 0, tools: new Map(), toolKeys: new Map(),
      model: typeof rawResponse['model'] === 'string' && rawResponse['model'] !== '' ? rawResponse['model'] : (context.requestModel ?? ''),
      createdAt: number(rawResponse['created']) ?? Math.floor(Date.now() / 1000),
    };
    states.set(candidateIndex, state);
    out.push(wrap(state, { type: 'response.created', ...base(state), response: snapshot(state, 'in_progress') }));
    return state;
  };
  const closeActive = (state: ChoiceStreamState, out: ModelStreamEvent[]): void => {
    const active = state.active;
    if (active === undefined) return;
    if (state.search !== undefined && active.content.type === 'output_text' && active.item.type === 'message' && active.item.role === 'assistant') {
      const annotations = state.search.annotations(active.content.text);
      active.content = { ...active.content, annotations };
      active.item = { ...active.item, content: [active.content] };
      annotations.forEach((annotation, annotationIndex) => out.push(wrap(state, {
        type: 'response.output_text.annotation.added', ...base(state), itemId: active.item.id,
        outputIndex: active.outputIndex, contentIndex: 0, annotationIndex, annotation,
      })));
    }
    out.push(wrap(state, { type: active.type === 'text' ? 'response.output_text.done' : active.type === 'refusal' ? 'response.refusal.done' : 'response.reasoning_text.done', ...base(state), itemId: active.item.id, outputIndex: active.outputIndex, contentIndex: 0, ...(active.type === 'refusal' ? { refusal: (active.content as Extract<OutputContentPart, { type: 'refusal' }>).refusal } : { text: (active.content as Extract<OutputContentPart, { type: 'output_text' | 'reasoning_text' }>).text }) }));
    out.push(wrap(state, { type: 'response.content_part.done', ...base(state), itemId: active.item.id, outputIndex: active.outputIndex, contentIndex: 0, part: active.content }));
    // Reasoning whose latest thinking chunk was left open ends unfinished, as buffered.
    active.item = { ...active.item, status: active.type === 'reasoning' && state.reasoningOpen === true ? 'incomplete' : 'completed' } as OutputItem;
    delete state.reasoningOpen;
    if (active.item.type === 'reasoning' && conventions.plainReasoningEnvelope === true) {
      active.item = { ...active.item, encryptedContent: plainReasoningEnvelope(active.item.content.map((part) => part.text).join('')) };
    }
    out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex: active.outputIndex, item: active.item }));
    delete state.active;
  };
  const emitSearches = (state: ChoiceStreamState, out: ModelStreamEvent[], final: boolean): void => {
    for (const item of state.search?.takeCalls(state.assistantMessageId, final) ?? []) {
      const outputIndex = state.nextOutputIndex++;
      out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex, item: { ...item, status: 'in_progress' } }));
      out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex, item }));
    }
  };
  const finishSearchRound = (state: ChoiceStreamState, out: ModelStreamEvent[]): void => {
    for (const { item, outputIndex } of state.search?.finishRound() ?? []) {
      out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex, item }));
    }
  };
  // An object is a call's whole arguments, so it can neither follow nor precede string fragments.
  const streamedArguments = (tool: { argumentShape?: 'fragments' | 'object' }, value: unknown): string | undefined => {
    const args = callArguments(value, conventions, '$.choices[].delta.tool_calls[].function.arguments');
    if (args === undefined || (typeof value === 'string' && value === '')) return args;
    const shape = typeof value === 'string' ? 'fragments' : 'object';
    if (tool.argumentShape === 'object' || (shape === 'object' && tool.argumentShape === 'fragments')) throw new TypeError('$.choices[].delta.tool_calls[].function.arguments: object arguments must carry the whole call in one delta');
    tool.argumentShape = shape;
    return args;
  };
  const textDelta = (state: ChoiceStreamState, type: 'text' | 'refusal' | 'reasoning', delta: string, out: ModelStreamEvent[], rawLogprobs?: JsonObject): void => {
    if (state.active?.type !== type) {
      closeActive(state, out);
      const id = createCanonicalIdGenerator().next(type === 'reasoning' ? 'reasoning' : 'message');
      const content: OutputContentPart = type === 'text' ? { type: 'output_text', text: '', annotations: [] } : type === 'refusal' ? { type: 'refusal', refusal: '' } : { type: 'reasoning_text', text: '' };
      const item: OutputItem = type === 'reasoning'
        ? { type: 'reasoning', id, idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'in_progress', content: [content as Extract<OutputContentPart, { type: 'reasoning_text' }>], summary: [] }
        : { type: 'message', id, idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'in_progress', role: 'assistant', content: [content] };
      const outputIndex = state.nextOutputIndex++;
      state.active = { type, outputIndex, item, content };
      out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex, item }));
      out.push(wrap(state, { type: 'response.content_part.added', ...base(state), itemId: id, outputIndex, contentIndex: 0, part: content }));
    }
    const active = state.active;
    if (active === undefined) return;
    active.content = active.content.type === 'output_text' ? { ...active.content, text: active.content.text + delta } : active.content.type === 'refusal' ? { ...active.content, refusal: active.content.refusal + delta } : active.content.type === 'reasoning_text' ? { ...active.content, text: active.content.text + delta } : active.content;
    if (active.item.type === 'reasoning') active.item = { ...active.item, content: [active.content as Extract<OutputContentPart, { type: 'reasoning_text' }>] };
    else if (active.item.type === 'message' && active.item.role === 'assistant') active.item = { ...active.item, content: [active.content] };
    const eventType = type === 'text' ? 'response.output_text.delta' : type === 'refusal' ? 'response.refusal.delta' : 'response.reasoning_text.delta';
    out.push(wrap(state, {
      type: eventType, ...base(state), itemId: active.item.id, outputIndex: active.outputIndex, contentIndex: 0, delta,
      ...(rawLogprobs !== undefined ? { extensions: { 'openai.chat': { logprobs: rawLogprobs } } } : {}),
    }));
  };

  return {
    decode(raw) {
      const wire = object(raw, '$');
      const out: ModelStreamEvent[] = [];
      if (wire['usage'] !== undefined && wire['usage'] !== null) {
        latestUsage = usageAccumulator.apply(rawUsage(object(wire['usage'], '$.usage'), conventions));
        searchUsage = chatSearchUsage(wire['usage'], conventions) ?? searchUsage;
      }
      const choices = wire['choices'];
      if (!Array.isArray(choices)) return out;
      for (const rawChoice of choices) {
        const choice = object(rawChoice, '$.choices[]');
        const candidateIndex = number(choice['index']) ?? 0;
        const state = ensure(candidateIndex, wire, out);
        keepChoiceUsage(state, choice['usage'], conventions);
        const delta = typeof choice['delta'] === 'object' && choice['delta'] !== null ? choice['delta'] as Record<string, unknown> : {};
        assertAssistantDelta(delta, '$.choices[].delta', conventions);
        for (const item of state.search?.resume(delta, state.assistantMessageId, state.nextOutputIndex) ?? []) {
          out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex: state.nextOutputIndex++, item }));
        }
        state.search?.observe(delta);
        // A confirmed server round precedes its resumed answer. A summary
        // received after the text stays after it, even if it cites the text.
        if (state.search && state.active?.type !== 'text') emitSearches(state, out, false);
        const reasoning = reasoningText(delta, '$.choices[].delta', conventions);
        if (reasoning !== undefined && reasoning !== '') textDelta(state, 'reasoning', reasoning, out);
        if (Array.isArray(delta['content'])) {
          refuseChunkLogprobs(choice['logprobs'], '$.choices[].logprobs');
          state.chunkListSeen = true;
        }
        if (delta['refusal'] != null) state.refusalSeen = true;
        if (state.chunkListSeen === true && state.refusalSeen === true) throw new TypeError('$.choices[].delta.refusal: Mistral content chunks carry no refusal');
        if (Array.isArray(delta['content'])) {
          // Mistral streams thinking as chunk lists, often marked closed mid-thought or
          // with no closed key, and may send the answer in the same list or as strings.
          // Only closed: false keeps the reasoning open; text after it ends the item incomplete,
          // and a later thinking chunk without closed: false completes it.
          for (const fragment of chunkLanes(contentChunks(delta['content'], '$.choices[].delta.content'))) {
            if (fragment.text !== '') textDelta(state, fragment.lane, fragment.text, out);
            if (fragment.lane === 'reasoning' && state.active?.type === 'reasoning') state.reasoningOpen = fragment.open;
          }
        } else if (typeof delta['content'] === 'string' && delta['content'] !== '') textDelta(state, 'text', delta['content'], out, rawLogprobsObject(choice['logprobs']));
        if (typeof delta['refusal'] === 'string' && delta['refusal'] !== '') textDelta(state, 'refusal', delta['refusal'], out);
        const calls = state.search?.clientCalls(delta['tool_calls']) ?? delta['tool_calls'];
        // Some hosts send an empty call list beside each text delta.
        if (Array.isArray(calls) && calls.length > 0) {
          // A provider can send citations for this same turn after the
          // client function. Keep the text open until they can be attached.
          if (!state.search || state.active?.type !== 'text') closeActive(state, out);
          for (const rawCall of calls) {
            const call = object(rawCall, '$.choices[].delta.tool_calls[]');
            assertFunctionToolCall(call, '$.choices[].delta.tool_calls[]');
            const toolIndex = number(call['index']);
            if (toolIndex === undefined) throw new TypeError('tool call delta requires index');
            // A continuation delta may send an empty or null id or name; neither replaces the value already accumulated.
            const callId = typeof call['id'] === 'string' && call['id'] !== '' ? call['id'] : undefined;
            const fn = typeof call['function'] === 'object' && call['function'] !== null ? call['function'] as Record<string, unknown> : {};
            let toolKey = state.toolKeys.get(toolIndex) ?? toolIndex;
            let tool = state.tools.get(toolKey);
            // Some hosts send each whole call at index 0: a named delta with a new id starts a new call.
            if (tool !== undefined && callId !== undefined && typeof fn['name'] === 'string' && fn['name'] !== '' && tool.item.callIdSource === 'provider' && tool.item.callId !== callId) {
              toolKey = Math.max(...state.tools.keys()) + 1;
              state.toolKeys.set(toolIndex, toolKey);
              tool = undefined;
            }
            // vLLM can number a call's last fragment one too high: with neither id nor name it continues the latest call.
            const latest = [...state.tools.keys()].at(-1);
            if (tool === undefined && latest !== undefined && callId === undefined && (fn['name'] == null || fn['name'] === '')) {
              toolKey = latest;
              state.toolKeys.set(toolIndex, toolKey);
              tool = state.tools.get(toolKey);
            }
            const custom = conventions.customToolsAsStringFunctions === true
              && typeof fn['name'] === 'string' && context.customToolNames?.has(fn['name']) === true;
            if (tool === undefined && custom) {
              const item: Extract<OutputItem, { type: 'custom_tool_call' }> = {
                type: 'custom_tool_call', id: createCanonicalIdGenerator().next('call'), idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'in_progress',
                callId: callId ?? createCanonicalIdGenerator().next('call'),
                callIdSource: callId !== undefined ? 'provider' : 'router', name: fn['name'] as string, input: '',
              };
              tool = { outputIndex: state.nextOutputIndex++, item, arguments: '' };
              state.tools.set(toolKey, tool);
              out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex: tool.outputIndex, item }));
            }
            if (tool !== undefined && 'arguments' in tool && tool.item.type === 'custom_tool_call') {
              if (typeof fn['name'] === 'string' && fn['name'] !== '' && fn['name'] !== tool.item.name) throw new TypeError('custom tool call delta renames the call');
              if (callId !== undefined) tool.item = { ...tool.item, callId, callIdSource: 'provider' };
              tool.arguments += streamedArguments(tool, fn['arguments']) ?? '';
              continue;
            }
            if (tool !== undefined && custom) throw new TypeError('a tool call delta names a custom tool after the call began');
            if (tool === undefined) {
              const signature = extractToolCallSignature(call['extra_content']);
              const item: Extract<OutputItem, { type: 'function_call' }> = {
                type: 'function_call', id: createCanonicalIdGenerator().next('call'), idSource: 'router', assistantMessageId: state.assistantMessageId, status: 'in_progress',
                callId: callId ?? createCanonicalIdGenerator().next('call'),
                callIdSource: callId !== undefined ? 'provider' : 'router', name: typeof fn['name'] === 'string' ? fn['name'] : '', arguments: '',
                ...(signature !== undefined ? { providerState: [{ type: 'google.thought_signature', signature, encoding: 'base64' }] } : {}),
              };
              tool = { outputIndex: state.nextOutputIndex++, item };
              state.tools.set(toolKey, tool);
              out.push(wrap(state, { type: 'response.output_item.added', ...base(state), outputIndex: tool.outputIndex, item }));
            }
            if (tool.item.type !== 'function_call') throw new TypeError('tool call delta lost its function call');
            const args = streamedArguments(tool, fn['arguments']);
            tool.item = { ...tool.item, ...(callId !== undefined ? { callId, callIdSource: 'provider' } : {}), ...(typeof fn['name'] === 'string' && fn['name'] !== '' ? { name: fn['name'] } : {}), ...(args !== undefined ? { arguments: tool.item.arguments + args } : {}) };
            if (args !== undefined && args !== '') out.push(wrap(state, { type: 'response.function_call_arguments.delta', ...base(state), itemId: tool.item.id, outputIndex: tool.outputIndex, delta: args }));
          }
        }
        const finish = choice['finish_reason'];
        if (finish != null) {
          if (state.search?.endRound(finish, state.tools.size > 0)) {
            closeActive(state, out);
            finishSearchRound(state, out);
          }
          else state.termination = termination(finish, state.tools.size > 0, conventions);
        }
      }
      return out;
    },
    finish() {
      const out: ModelStreamEvent[] = [];
      const orderedStates = [...states.values()].sort((a, b) => a.responseIndex - b.responseIndex);
      if (orderedStates.length === 0) throw new TypeError('OpenAI Chat stream ended without any candidates');
      if (orderedStates.some((state) => state.termination === undefined)) throw new TypeError('OpenAI Chat stream ended before every candidate had a finish reason');
      for (const state of orderedStates) {
        closeActive(state, out);
        finishSearchRound(state, out);
        emitSearches(state, out, true);
        for (const tool of [...state.tools.values()].sort((a, b) => a.outputIndex - b.outputIndex)) {
          if ('arguments' in tool && tool.item.type === 'custom_tool_call') {
            const input = customToolInput(tool.arguments, tool.item.name);
            if (input !== '') out.push(wrap(state, { type: 'response.custom_tool_call_input.delta', ...base(state), itemId: tool.item.id, outputIndex: tool.outputIndex, delta: input }));
            out.push(wrap(state, { type: 'response.custom_tool_call_input.done', ...base(state), itemId: tool.item.id, outputIndex: tool.outputIndex, value: input }));
            out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex: tool.outputIndex, item: { ...tool.item, input, status: 'completed' as const } }));
            continue;
          }
          if (tool.item.type !== 'function_call') continue;
          out.push(wrap(state, { type: 'response.function_call_arguments.done', ...base(state), itemId: tool.item.id, outputIndex: tool.outputIndex, name: tool.item.name, value: tool.item.arguments }));
          const doneItem = { ...tool.item, status: 'completed' as const };
          out.push(wrap(state, { type: 'response.output_item.done', ...base(state), outputIndex: tool.outputIndex, item: doneItem }));
        }
        const accumulated = state.accumulator.current();
        const output = accumulated?.output ?? [];
        const finalTermination = state.termination ?? termination(undefined, state.tools.size > 0, conventions);
        const status = responseStatus(finalTermination);
        // A top-level usage chunk wins; choice usage is used only without one, never added to it.
        const responseUsage = orderedStates.length === 1 ? latestUsage ?? choiceUsage(state, context.profile) : undefined;
        const response: CanonicalResponse = {
          id: state.responseId, providerResponseId: state.providerResponseId, object: 'response', provider: context.profile.provider,
          model: state.model, createdAt: state.createdAt, completedAt: Math.floor(Date.now() / 1000), status, output,
          ...(searchUsage !== undefined ? { extensions: searchUsage } : {}),
          ...(responseUsage !== undefined ? { usage: responseUsage } : {}), termination: finalTermination,
        };
        const type = status === 'failed' ? 'response.failed' : status === 'incomplete' ? 'response.incomplete' : 'response.completed';
        const wrapped = wrap(state, { type, ...base(state), response });
        out.push(state.responseIndex === 0 && orderedStates.length > 1 ? {
          ...wrapped,
          invocation: {
            id: orderedStates[0]!.responseId,
            ...(providerResponseId !== undefined ? { providerInvocationId: providerResponseId } : {}),
            model: state.model,
            createdAt: state.createdAt,
            ...(latestUsage !== undefined ? { usage: latestUsage } : {}),
          },
        } : wrapped);
      }
      return out;
    },
  };
}

export const OPENAI_CHAT_PROFILE: ProviderProfile = {
  id: 'openai-chat-default', provider: 'openai-compatible', dialect: 'openai.chat_completions',
  capabilities: { text: 'native', multimodal: 'native', reasoning: 'lossless_transform', function_tools: 'native', structured_output: 'native', streaming: 'native' },
  usage: { inputTokens: 'cache_inclusive', outputTokens: 'infer_from_total', streaming: 'cumulative' },
  reasoningEffort: { named: [...REASONING_EFFORTS] },
  functionInputSchema: { presence: 'optional', nullability: 'non_null', topLevel: 'general_json_schema' },
  degradations: [
    foreignAnthropicBetaDegradation('provider.degradation.openai.public_beta_omitted', 'OpenAI Chat Completions'),
    foreignCacheBreakpointDegradation('provider.degradation.openai.cache_control_omitted', 'OpenAI Chat Completions'),
    {
      code: 'provider.degradation.openai.request_metadata_omitted',
      when: { all: ['request.metadata'] },
      path: '$.metadata',
      feature: 'request metadata',
      action: 'omit',
      semantic: 'advisory',
      source: 'request.metadata',
      target: 'provider_default',
      reason: 'OpenAI Chat Completions has no request-metadata carrier, so the label is dropped rather than forwarded.',
    },
    {
      code: 'provider.degradation.openai.prompt_cache_hint_omitted',
      when: { all: ['prompt_cache.transport_hint'] },
      path: '$.promptCache',
      feature: 'prompt cache transport hint',
      action: 'omit',
      semantic: 'advisory',
      source: 'prompt_cache.transport_hint',
      target: 'provider_default',
      reason: 'This host takes no prompt-cache hint in the Chat Completions body, so the hint is dropped and the host caches by its own default.',
    },
    {
      code: 'provider.degradation.openai.context_management_noop',
      when: { all: ['request.context_management'] },
      path: '$.contextManagement',
      feature: 'context management edits',
      action: 'omit',
      semantic: 'operational',
      source: 'request.context_management',
      target: 'provider_default',
      reason: 'Cross-dialect history carries no Anthropic thinking blocks, so a clear-thinking edit has nothing to clear.',
    },
    {
      code: 'provider.degradation.openai.reasoning_control_omitted',
      when: { all: ['reasoning.cross_dialect_adaptive'] },
      path: '$.reasoning.mode',
      feature: 'adaptive reasoning mode',
      action: 'provider_default',
      semantic: 'advisory',
      source: 'reasoning.cross_dialect_adaptive',
      target: 'provider_default',
      reason: 'OpenAI Chat has no carrier for an Anthropic reasoning mode, so the request buys the endpoint default.',
    },
    {
      code: 'provider.degradation.openai.reasoning_display_noop',
      when: { all: ['reasoning.display_omitted'] },
      path: '$.reasoning.display',
      feature: 'omitted reasoning display policy',
      action: 'approximate',
      semantic: 'advisory',
      source: 'reasoning.display_omitted',
      target: 'openai.thoughts_excluded',
      reason: 'OpenAI Chat returns no reasoning content on this route, so withholding it is already what the caller asked for.',
    },
    {
      code: 'provider.degradation.openai.reasoning_display_omitted',
      when: { all: ['reasoning.display'] },
      path: '$.reasoning.display',
      feature: 'reasoning display policy',
      action: 'omit',
      semantic: 'advisory',
      source: 'reasoning.display',
      target: 'provider_default',
      reason: 'OpenAI Chat has no reasoning display carrier, so a presentation policy it cannot already satisfy is dropped rather than forwarded.',
    },
    documentCitationsDegradation('provider.degradation.openai.document_citations_omitted', 'Chat Completions'),
    {
      code: 'provider.degradation.openai.non_leading_instruction_hoisted',
      when: { all: ['responses.non_leading_instruction'] },
      path: '$.input',
      feature: NON_LEADING_INSTRUCTION,
      action: 'approximate',
      semantic: 'operational',
      source: 'responses.non_leading_instruction',
      target: 'openai.user_turn',
      reason: 'A host whose chat template takes system messages only at the start gets a later instruction as text in the adjacent user turn.',
    },
  ],
};

import {
  type CanonicalResponseRequest,
  type InputContentPart,
  type InputItem,
  type OutputContentPart,
} from '@tokedex/core/ir';
import { readableDocument } from '@tokedex/core/provider-utils';
import {
  audioFormatMime,
  dataUrlMime,
  declaredDocumentMime,
  documentInputMime,
  fileImageMime,
  imageInputMime,
  mediaInputCarrier,
  mediaInputMime,
  responsesPartHasFile,
  responsesPartHasImage,
  responsesPartHasMedia,
  responsesPromptHasFile,
  responsesPromptHasImage,
  responsesPromptHasMedia,
  type MediaInputModality,
} from '../compiled-request-guard.js';
import { chatInlinedTextFile } from '../openai-chat/provider/content-parts.js';
import { geminiPassthroughBags, geminiSystemItem, openAiChatPassthroughBags, passthroughBag, type PassthroughBag } from './passthrough.js';

// Provider file references are classified here too, so admission reads them
// through the entry it already imports.
export { carriesFileReference, ownsProviderFileUrlScheme, providerFileUrlOwner, requestedFileReferences, type RequestedFileReference } from './file-reference.js';

/** The input kinds whose acceptance the catalogue reviews per model, beside text. */
export type InputModality = 'image' | 'file' | 'audio' | 'video';

export const INPUT_MODALITIES: readonly InputModality[] = Object.freeze(['image', 'file', 'audio', 'video']);

/** One provider's wire and the input kinds the catalogue admits for each model it serves there. */
export interface ReviewedWireInputModalities {
  readonly providerId: string;
  readonly providerDialectId: string;
  readonly operationId: string;
  readonly providerApiId: string;
  readonly models: ReadonlyMap<string, readonly InputModality[]>;
}

type Part = InputContentPart | OutputContentPart;

interface LocatedPart {
  readonly part: Part;
  readonly path: string;
}

// The Chat Completions encoder sends a UTF-8 text file as the text itself, so
// a model on that wire needs no file authority to read one.
const TEXT_FILE_INLINING_DIALECTS: ReadonlySet<string> = new Set(['openai.chat-completions']);

/** Whether this provider dialect's encoder sends a UTF-8 text file as text. */
export function textFilesInlinedFor(providerDialectId: string): boolean {
  return TEXT_FILE_INLINING_DIALECTS.has(providerDialectId);
}

/** Whether the encoder sends a canonical item, rather than a raw field in its place. */
export type SentItem = (item: InputItem) => boolean;

const EVERY_ITEM: SentItem = () => true;

function itemParts(item: InputItem, path: string): LocatedPart[] {
  const [field, parts] = item.type === 'message' ? ['content', item.content]
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? ['output', item.output] : [undefined, undefined];
  return field !== undefined && Array.isArray(parts) ? (parts as readonly Part[]).map((part, index) => ({ part, path: `${path}.${field}[${index}]` })) : [];
}

/** Message content and array tool outputs of the items sent, input before instructions; string outputs are opaque JSON. */
function requestParts(request: CanonicalResponseRequest, sent: SentItem = EVERY_ITEM): LocatedPart[] {
  const scan = (items: unknown, root: string) => Array.isArray(items) ? (items as readonly InputItem[]).flatMap((item, index) => sent(item) ? itemParts(item, `${root}[${index}]`) : []) : [];
  return [...scan(request.input, '$.input'), ...scan(request.instructions, '$.instructions')];
}

function computerCallOutputPath(request: CanonicalResponseRequest, sent: SentItem): string | undefined {
  const screenshot = (item: InputItem) => item.type === 'computer_call_output' && sent(item);
  const index = Array.isArray(request.input) ? request.input.findIndex(screenshot) : -1;
  if (index >= 0) return `$.input[${index}]`;
  const instruction = Array.isArray(request.instructions) ? request.instructions.findIndex(screenshot) : -1;
  return instruction >= 0 ? `$.instructions[${instruction}]` : undefined;
}

// Read as a plain test, so a part it rules out keeps its type.
const readable = (part: Part): boolean => readableDocument(part);

// A file of unknown binary type needs image authority, unless it is a document
// the router reads as one: a PDF-named binary at a URL is fetched as a PDF.
function partNeedsImage(part: Part): boolean {
  return part.type === 'input_image'
    || ((part.type === 'input_file' || (part.type === 'output_media' && part.modality === 'file')) && !readable(part)
      && (part.source.type === 'url' ? fileImageMime(part.source.mediaType) : imageInputMime(part.source.mediaType)))
    || ((part.type === 'input_audio' || part.type === 'input_video' || part.type === 'output_media')
      && (part.source.mediaType ?? (part.type === 'input_audio' ? part.format : undefined))?.trim().toLowerCase().startsWith('image/') === true)
    || (part.type === 'output_media' && part.modality === 'image');
}

/**
 * A document, or a file of unknown type, which needs image authority as well,
 * except a URL that declares no type: that is a document, read as one once it
 * is fetched. Any other binary carrier declaring a document MIME is a file too.
 * A UTF-8 text file is not one on a wire whose encoder sends it as text.
 */
function partNeedsFile(part: Part, textInlined: boolean): boolean {
  return part.type === 'input_file' || (part.type === 'output_media' && part.modality === 'file')
    ? documentInputMime(part.source.mediaType) && !(textInlined && chatInlinedTextFile(part as InputContentPart))
    : (part.type === 'input_image' || part.type === 'input_audio' || part.type === 'input_video' || part.type === 'output_media')
      && (declaredDocumentMime(part.source.mediaType ?? (part.source.type === 'url' ? dataUrlMime(part.source.url) : undefined))
        || (part.type === 'input_audio' && declaredDocumentMime(part.format)));
}

/**
 * Audio or video in any binary carrier: one declaring that MIME, or an audio
 * or video part declaring no other input kind. A Gemini file part carries
 * either as a file with its MIME. An audio format declares audio whatever the
 * source says, since an OpenAI wire sends the clip by its format.
 */
function partNeedsMedia(part: Part, modality: MediaInputModality): boolean {
  if (!('source' in part)) return false;
  const native = part.type === 'input_audio' ? 'audio' : part.type === 'input_video' ? 'video'
    : part.type === 'output_media' && (part.modality === 'audio' || part.modality === 'video') ? part.modality : undefined;
  return mediaInputCarrier(native, [
    part.source.mediaType, part.source.type === 'url' ? dataUrlMime(part.source.url) : undefined, part.type === 'input_audio' ? audioFormatMime(part.format) : undefined,
  ], modality);
}

/**
 * Where a request first carries input of this kind, or undefined when it
 * carries none. `sent` leaves out the items a raw field replaces on the wire.
 */
export function requestedInputPath(request: CanonicalResponseRequest, kind: InputModality, providerDialectId?: string, sent: SentItem = EVERY_ITEM): string | undefined {
  if (kind === 'image') {
    if (responsesPromptHasImage(request.prompt)) return '$.prompt.variables';
    const computer = computerCallOutputPath(request, sent);
    if (computer !== undefined) return computer;
    return requestParts(request, sent).find(({ part }) => partNeedsImage(part))?.path;
  }
  if (kind === 'file') {
    if (responsesPromptHasFile(request.prompt)) return '$.prompt.variables';
    const textInlined = providerDialectId !== undefined && textFilesInlinedFor(providerDialectId);
    return requestParts(request, sent).find(({ part }) => partNeedsFile(part, textInlined))?.path;
  }
  if (responsesPromptHasMedia(request.prompt, kind)) return '$.prompt.variables';
  return requestParts(request, sent).find(({ part }) => partNeedsMedia(part, kind))?.path;
}

export function requestsImageInput(request: CanonicalResponseRequest): boolean {
  return requestedInputPath(request, 'image') !== undefined;
}

export function requestsFileInput(request: CanonicalResponseRequest, providerDialectId?: string): boolean {
  return requestedInputPath(request, 'file', providerDialectId) !== undefined;
}

export function requestsMediaInput(request: CanonicalResponseRequest, modality: MediaInputModality): boolean {
  return requestedInputPath(request, modality) !== undefined;
}

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u;

/** The first declared type of a document that needs file authority, when it is a plain MIME token rather than caller prose. */
export function requestedDocumentType(request: CanonicalResponseRequest, providerDialectId: string): string | undefined {
  const textInlined = textFilesInlinedFor(providerDialectId);
  for (const { part } of requestParts(request)) {
    if (part.type !== 'input_file' && !(part.type === 'output_media' && part.modality === 'file')) continue;
    if (textInlined && chatInlinedTextFile(part as InputContentPart)) continue;
    const mime = part.source.mediaType?.split(';', 1)[0]!.trim().toLowerCase();
    if (mime !== undefined && documentInputMime(mime) && MEDIA_TYPE.test(mime)) return mime;
  }
  return undefined;
}

// ── Raw native carriers ───────────────────────────────────────────────
//
// Fields a caller hands an encoder in a provider's own spelling, which it
// merges onto the wire body. Each predicate reads the native part shape.

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const KIND_MIME: Readonly<Record<InputModality, (mime: unknown) => boolean>> = {
  image: imageInputMime,
  file: documentInputMime,
  audio: (mime) => mediaInputMime(mime, 'audio'),
  video: (mime) => mediaInputMime(mime, 'video'),
};

/** Whether a Gemini Content carries this kind of input in an inline or file part. */
export function geminiContentHas(value: unknown, kind: InputModality): boolean {
  const possibleMime = KIND_MIME[kind];
  return record(value) && Array.isArray(value['parts']) && value['parts'].some((part: unknown) => {
    if (!record(part)) return false;
    // Raw Google objects are spread unchanged, not alias-normalized. Inspect
    // every present spelling so a text alias cannot hide binary content.
    return ['inlineData', 'inline_data', 'fileData', 'file_data'].some((key) => {
      const source = part[key];
      if (!record(source)) return false;
      // A part that names no type is judged as one of unknown type.
      const mimes = ['mimeType', 'mime_type'].filter((mime) => Object.hasOwn(source, mime));
      return (mimes.length === 0 ? possibleMime(undefined) : mimes.some((mime) => possibleMime(source[mime])))
        && (key.startsWith('inline') ? typeof source['data'] === 'string'
          : ['fileUri', 'file_uri'].some((payload) => typeof source[payload] === 'string'));
    });
  });
}

// toWire snake-cases own enumerable keys; collisions use the last entry.
// These are exactly the spellings that encode to media_type.
function anthropicMediaType(source: Record<string, unknown>): unknown {
  let mediaType: unknown;
  for (const [key, entry] of Object.entries(source)) {
    if (key === 'media_type' || key === 'mediaType') mediaType = entry;
  }
  return mediaType;
}

function anthropicBlockHasImage(block: Record<string, unknown>): boolean {
  if ((block['type'] !== 'image' && block['type'] !== 'document') || !record(block['source'])) return false;
  const source = block['source'];
  if (block['type'] === 'image') {
    if (source['type'] === 'url') return typeof source['url'] === 'string';
    if (source['type'] === 'file') return true;
  }
  // Documents are canonical files, not categorical images. URL and file-ID
  // encodings can lose MIME, so absent declarations remain conservative.
  return imageInputMime(anthropicMediaType(source)) && (source['type'] === 'base64' && typeof source['data'] === 'string'
    || source['type'] === 'file'
    || source['type'] === 'url' && typeof source['url'] === 'string');
}

/**
 * Whether a Messages block array carries this kind of input. Every document
 * source carries a file, whatever its encoding; only its MIME can make it an
 * image. Messages has no audio or video block, so only a declared MIME can
 * make a raw block one.
 */
export function anthropicBlocksHave(value: unknown, kind: InputModality): boolean {
  return Array.isArray(value) && value.some((block: unknown) => {
    if (!record(block) || !record(block['source'])) return false;
    if (kind === 'image') return anthropicBlockHasImage(block);
    if (kind === 'file') return block['type'] === 'document' && documentInputMime(anthropicMediaType(block['source']));
    return (block['type'] === 'image' || block['type'] === 'document') && mediaInputMime(anthropicMediaType(block['source']), kind);
  });
}

const RESPONSES_PART_HAS: Readonly<Record<InputModality, (part: unknown) => boolean>> = {
  image: responsesPartHasImage,
  file: responsesPartHasFile,
  audio: (part) => responsesPartHasMedia(part, 'audio'),
  video: (part) => responsesPartHasMedia(part, 'video'),
};

/** Whether Responses input items carry this kind of input; a computer result is a screenshot. */
export function responsesItemsHave(value: unknown, kind: InputModality): boolean {
  return Array.isArray(value) && value.some((item: unknown) => {
    if (!record(item)) return false;
    // Computer results are screenshots, independent of their source/MIME.
    if (item['type'] === 'computer_call_output') return kind === 'image';
    const parts = item['type'] === 'function_call_output' || item['type'] === 'custom_tool_call_output'
      ? item['output']
      : (item['type'] === undefined || item['type'] === 'message')
        && ['system', 'developer', 'user', 'assistant'].includes(String(item['role'])) ? item['content'] : undefined;
    return Array.isArray(parts) && parts.some(RESPONSES_PART_HAS[kind]);
  });
}

/** Whether a Responses prompt's variables carry this kind of input. */
export function responsesPromptHas(value: unknown, kind: InputModality): boolean {
  if (!record(value)) return false;
  const variables = { variables: value['variables'] };
  return kind === 'image' ? responsesPromptHasImage(variables)
    : kind === 'file' ? responsesPromptHasFile(variables)
      : responsesPromptHasMedia(variables, kind);
}

/** The type a `data:` URL declares, even a malformed one, so a broken carrier cannot hide its kind. */
function declaredDataUrlMime(value: unknown): string | undefined {
  return typeof value === 'string' ? /^data:([^;,]*)/iu.exec(value.trim())?.[1] : undefined;
}

// Raw messages are sent unchanged, so a bare string reaches the host as well.
function imageUrlMime(part: Record<string, unknown>): string | undefined {
  return declaredDataUrlMime(record(part['image_url']) ? part['image_url']['url'] : part['image_url']);
}

/**
 * A Chat Completions content part's kind. An image part is an image, and also
 * whatever other kind its data URL declares, as a canonical image part is; an
 * audio part is audio; a file is the type its data URL declares.
 */
function chatPartHas(part: unknown, kind: InputModality): boolean {
  if (!record(part)) return false;
  if (part['type'] === 'image_url') {
    const mime = imageUrlMime(part);
    return kind === 'image' || (kind === 'file' ? declaredDocumentMime(mime) : mediaInputMime(mime, kind));
  }
  if (part['type'] === 'input_audio') return kind === 'audio';
  if (part['type'] !== 'file') return false;
  const mime = record(part['file']) ? dataUrlMime(part['file']['file_data']) : undefined;
  return kind === 'file' ? documentInputMime(mime) : mime !== undefined && KIND_MIME[kind](mime);
}

/** Whether Chat Completions messages carry this kind of input in a content part. */
function chatMessagesHave(value: unknown, kind: InputModality): boolean {
  return Array.isArray(value) && value.some((message: unknown) => (
    record(message) && Array.isArray(message['content']) && message['content'].some((part: unknown) => chatPartHas(part, kind))
  ));
}

/** Where a Chat conversation first declares a document in an `image_url` part, as `[message].content[part].image_url`. */
function chatDocumentInImageUrl(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const [index, message] of value.entries()) {
    const content: unknown = record(message) ? message['content'] : undefined;
    const part = Array.isArray(content) ? content.findIndex((entry: unknown) => record(entry) && entry['type'] === 'image_url' && declaredDocumentMime(imageUrlMime(entry))) : -1;
    if (part >= 0) return `[${index}].content[${part}].image_url`;
  }
  return undefined;
}

/** A field an encoder merges onto its wire body from a raw provider bag, and what it may carry. */
export interface RawInputCarrier {
  readonly key: string;
  readonly has: (value: unknown, kind: InputModality) => boolean;
  /** The canonical items the encoder writes into this field, which a raw value replaces where passthrough wins. */
  readonly holds?: SentItem;
  /** Where, under this field, a part its wire reads only as an image first declares a document. */
  readonly documentInImage?: (value: unknown) => string | undefined;
}

/** How a provider dialect's encoder merges raw provider bags onto its wire body. */
export interface RawEncoding {
  /** The bags the encoder spreads over its body, each over those before it. */
  readonly bags: (request: CanonicalResponseRequest) => readonly PassthroughBag[];
  readonly carriers: readonly RawInputCarrier[];
  /**
   * Whether a raw field replaces one the encoder writes, as on the SDK's Chat
   * lane. Every other encoding refuses that collision, so whatever the
   * request carries is sent or nothing is.
   */
  readonly passthroughWins: boolean;
  /** The body field naming the model, where a raw value may replace it. */
  readonly modelKey?: string;
}

const NO_RAW_ENCODING: RawEncoding = { bags: () => [], carriers: [], passthroughWins: false };

/**
 * How a provider dialect's encoder merges raw fields that can carry input.
 * `conversation` marks a Chat-lane encoding, whose passthrough wins and may
 * replace the whole conversation; `other` is the host namespace a Chat
 * Completions encoder reads before OpenAI's.
 */
export function rawEncoding(providerDialectId: string, options: { readonly conversation?: boolean; readonly other?: string } = {}): RawEncoding {
  const conversation = options.conversation === true;
  switch (providerDialectId) {
    case 'google.generate-content':
      return {
        bags: (request) => geminiPassthroughBags(request, options.other ?? 'google'),
        passthroughWins: conversation,
        carriers: [
          { key: 'systemInstruction', has: geminiContentHas, holds: geminiSystemItem },
          // A second spelling the encoder never writes, so it replaces nothing.
          { key: 'system_instruction', has: geminiContentHas },
          // The encoder always writes `contents`, so only a passthrough that wins can send a raw one.
          ...(conversation ? [{ key: 'contents', has: (value: unknown, kind: InputModality) => Array.isArray(value) && value.some((content) => geminiContentHas(content, kind)), holds: (item: InputItem) => !geminiSystemItem(item) }] : []),
        ],
      };
    case 'anthropic.messages': {
      const other = options.other ?? 'anthropic';
      return {
        bags: (request) => [
          ...passthroughBag('providerOptions.other', other, request.providerOptions?.other?.[other]),
          ...passthroughBag('extensions', 'anthropic.messages', request.extensions?.['anthropic.messages']),
        ],
        passthroughWins: false,
        carriers: [{ key: 'system', has: anthropicBlocksHave }],
      };
    }
    case 'openai.responses':
      return {
        bags: (request) => passthroughBag('extensions', 'openai.responses', request.extensions?.['openai.responses']),
        passthroughWins: false,
        carriers: [{ key: 'instructions', has: responsesItemsHave }, { key: 'prompt', has: responsesPromptHas }],
      };
    case 'openai.chat-completions':
      // Every canonical item is sent as a message, so a raw `messages` replaces them all.
      return conversation
        ? { bags: (request) => openAiChatPassthroughBags(request, options.other ?? 'openai'), passthroughWins: true, carriers: [{ key: 'messages', has: chatMessagesHave, holds: EVERY_ITEM, documentInImage: chatDocumentInImageUrl }], modelKey: 'model' }
        : NO_RAW_ENCODING;
    default:
      return NO_RAW_ENCODING;
  }
}

/**
 * The bag whose value for this field the encoder sends: the last that holds
 * it. The encoders copy only enumerable own fields, so nothing else counts.
 */
function sentBag(bags: readonly PassthroughBag[], key: string): PassthroughBag | undefined {
  return bags.findLast((bag) => Object.prototype.propertyIsEnumerable.call(bag.values, key));
}

/** The model the encoder sends, which a winning passthrough may replace. */
export function wireModel(request: CanonicalResponseRequest, encoding: RawEncoding): string {
  if (!encoding.passthroughWins || encoding.modelKey === undefined) return request.model;
  const model = sentBag(encoding.bags(request), encoding.modelKey)?.values[encoding.modelKey];
  return typeof model === 'string' ? model : request.model;
}

/** The canonical items the encoder sends: all of them, less those a winning raw field replaces. */
export function sentItems(request: CanonicalResponseRequest, encoding: RawEncoding): SentItem {
  if (!encoding.passthroughWins) return EVERY_ITEM;
  const bags = encoding.bags(request);
  const replaced = encoding.carriers.flatMap((carrier) => carrier.holds !== undefined && sentBag(bags, carrier.key) !== undefined ? [carrier.holds] : []);
  return replaced.length === 0 ? EVERY_ITEM : (item) => !replaced.some((holds) => holds(item));
}

/**
 * The request as its encoder sends it: without the items, or the plain-text
 * turns the encoders write as a user and a developer message, that a winning
 * raw field replaces. A client fetches, analyses and encodes this; admission
 * reads the whole request, so the paths it reports stay the caller's.
 */
export function sentRequest(request: CanonicalResponseRequest, encoding: RawEncoding): CanonicalResponseRequest {
  const sent = sentItems(request, encoding);
  if (sent === EVERY_ITEM) return request;
  const input = typeof request.input === 'string' ? (sent({ type: 'message', role: 'user', content: request.input }) ? request.input : [])
    : Array.isArray(request.input) ? (request.input as readonly InputItem[]).filter(sent) : request.input;
  const { instructions, ...rest } = request;
  const kept = typeof instructions === 'string' ? (sent({ type: 'message', role: 'developer', content: instructions }) ? instructions : undefined)
    : Array.isArray(instructions) ? (instructions as readonly InputItem[]).filter(sent) : instructions;
  return { ...rest, input, ...(kept !== undefined ? { instructions: kept } : {}) };
}

const fieldPath = (bag: PassthroughBag, key: string) => `$.${bag.location}[${JSON.stringify(bag.namespace)}][${JSON.stringify(key)}]`;

/** Where a raw value the encoder sends first holds input of this kind. */
export function rawInputPath(request: CanonicalResponseRequest, encoding: RawEncoding, kind: InputModality): string | undefined {
  const bags = encoding.bags(request);
  for (const carrier of encoding.carriers) {
    const bag = sentBag(bags, carrier.key);
    if (bag !== undefined && carrier.has(bag.values[carrier.key], kind)) return fieldPath(bag, carrier.key);
  }
  return undefined;
}

/** Where a raw value the encoder sends first declares a document in a part its wire reads only as an image. */
export function rawDocumentInImagePath(request: CanonicalResponseRequest, encoding: RawEncoding): string | undefined {
  const bags = encoding.bags(request);
  for (const { key, documentInImage } of encoding.carriers) {
    const bag = documentInImage === undefined ? undefined : sentBag(bags, key);
    const part = bag === undefined ? undefined : documentInImage?.(bag.values[key]);
    if (bag !== undefined && part !== undefined) return `${fieldPath(bag, key)}${part}`;
  }
  return undefined;
}

/** A Messages block array, including the blocks nested in its tool results. */
export function anthropicContentHas(content: unknown, kind: InputModality): boolean {
  return Array.isArray(content) && (anthropicBlocksHave(content, kind)
    || content.some((block: unknown) => record(block) && block['type'] === 'tool_result' && anthropicBlocksHave(block['content'], kind)));
}

// The engine's shared entry reads this through the same internal export.
export { withInlineDataUrls } from './inline-data-urls.js';
export { asksImageDetail } from './image-detail.js';

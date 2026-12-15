import {
  FidelityError,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type JsonValue,
} from '@tokedex/core/ir';
import { audioFormatMediaType } from './shared/audio-format.js';
import { parseBase64DataUrl } from './shared/data-url.js';

export interface RawCarrierRule {
  readonly location: 'provider-options-other' | 'extensions';
  readonly namespace: string;
  readonly key: string;
  readonly rejects: (value: JsonValue) => boolean;
}

export type CompiledRequestGuard = (request: CanonicalResponseRequest) => void;

const STRING_FUNCTION_GUARDS = new WeakSet<CompiledRequestGuard>();

/** Installed encoder semantics, independent of selected behavior or loss permissions. */
export function compiledCustomToolsAsStringFunctions(guard: CompiledRequestGuard): boolean {
  return STRING_FUNCTION_GUARDS.has(guard);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Stored-state selectors include opaque wire extensions, not only canonical controls. */
export function hasStoredResponsesControls(request: CanonicalResponseRequest): boolean {
  const extension = request.extensions?.['openai.responses'];
  return request.previousResponseId !== undefined || request.conversation !== undefined || request.store === true || request.background === true
    || (record(extension) && (extension['previous_response_id'] !== undefined || extension['conversation'] !== undefined
      || extension['store'] === true || extension['background'] === true));
}

function inputMime(mime: unknown): string {
  return typeof mime === 'string' ? mime.trim().toLowerCase() : '';
}

/** A file MIME that needs image authority: an image, or bytes of unknown type. */
export function imageInputMime(mime: unknown): boolean {
  const normalized = inputMime(mime);
  return normalized === '' || normalized === 'application/octet-stream' || normalized.startsWith('image/');
}

/**
 * The MIME of a canonical document URL that needs image authority: an image,
 * or binary bytes of unknown type. A URL that declares no type at all is a
 * document, settled when it is fetched or read. Inline files, file IDs and raw
 * native carriers keep the stricter `imageInputMime`.
 */
export function fileImageMime(mime: unknown): boolean {
  return inputMime(mime) !== '' && imageInputMime(mime);
}

/** A file MIME that needs file authority: a document, or bytes of unknown type. */
export function documentInputMime(mime: unknown): boolean {
  return !/^(?:image|audio|video)\//u.test(inputMime(mime));
}

/**
 * A MIME that makes a non-file carrier (image, audio, video, media) a
 * document. An absent or unknown type, or an audio format such as "wav",
 * stays with the carrier.
 */
export function declaredDocumentMime(mime: unknown): boolean {
  const normalized = inputMime(mime);
  return normalized.includes('/') && normalized !== 'application/octet-stream' && documentInputMime(normalized);
}

export type MediaInputModality = 'audio' | 'video';

/** A MIME that makes any binary carrier audio or video input. */
export function mediaInputMime(mime: unknown, modality: MediaInputModality): boolean {
  return inputMime(mime).startsWith(`${modality}/`);
}

/** The MIME an audio part's format names: `wav` and `mp3` are audio, and a format may already be a MIME. */
export function audioFormatMime(format: unknown): unknown {
  return typeof format === 'string' ? audioFormatMediaType(format) ?? format : format;
}

/** A MIME that gives an audio or video carrier some other input kind. */
function otherInputMime(mime: unknown): boolean {
  return /^(?:image|audio|video)\//u.test(inputMime(mime)) || declaredDocumentMime(mime);
}

/**
 * Whether a binary carrier is audio or video input: it declares that MIME, or
 * it is that modality's own carrier and declares no other input kind.
 */
export function mediaInputCarrier(nativeModality: MediaInputModality | undefined, mimes: readonly unknown[], modality: MediaInputModality): boolean {
  return mimes.some((mime) => mediaInputMime(mime, modality)) || (nativeModality === modality && !mimes.some(otherInputMime));
}

/** The media type a `data:` URL declares, whatever its parameters or encoding. */
export function dataUrlMime(value: unknown): string | undefined {
  return typeof value === 'string' ? /^data:([^;,]*)[;,]/iu.exec(value.trim())?.[1] : undefined;
}

/** A native Responses binary part's MIME, in binarySource's ID -> URL -> data precedence; filenames are not MIME. */
function responsesBinaryMime(part: Record<string, unknown>, urlKey: 'image_url' | 'file_url'): string | undefined {
  const declared = typeof part['media_type'] === 'string' ? part['media_type'] : '';
  if (typeof part['file_id'] === 'string') return declared;
  const inline = typeof part[urlKey] === 'string' ? part[urlKey] : part['file_data'];
  if (typeof inline !== 'string') return undefined;
  return parseBase64DataUrl(inline)?.mediaType ?? declared;
}

/** Responses direct controls retain native part shapes, including prompt variables. */
export function responsesPartHasImage(part: unknown): boolean {
  if (!record(part)) return false;
  if (part['type'] === 'input_image') return typeof part['image_url'] === 'string' || typeof part['file_id'] === 'string' || typeof part['file_data'] === 'string';
  if (part['type'] === 'input_audio') {
    const audio = part['input_audio'];
    return record(audio) && typeof audio['data'] === 'string' && typeof audio['format'] === 'string'
      && audio['format'].toLowerCase().startsWith('image/');
  }
  if (part['type'] !== 'input_file') return false;
  const mime = responsesBinaryMime(part, 'file_url');
  return mime !== undefined && imageInputMime(mime);
}

/** A document in any carrier: a file of document or unknown type, or an image or audio part declaring a document MIME. */
export function responsesPartHasFile(part: unknown): boolean {
  if (!record(part)) return false;
  if (part['type'] === 'input_audio') {
    const audio = part['input_audio'];
    return record(audio) && typeof audio['data'] === 'string' && declaredDocumentMime(audio['format']);
  }
  // As in the engine, a URL of no declared type still declares one if it is a data URL.
  if (part['type'] === 'input_image') return declaredDocumentMime(responsesBinaryMime(part, 'image_url') || dataUrlMime(part['image_url']));
  if (part['type'] !== 'input_file') return false;
  const mime = responsesBinaryMime(part, 'file_url');
  return mime !== undefined && documentInputMime(mime);
}

/** Audio or video in any carrier: an audio part of no other declared type, or an image or file declaring that MIME. */
export function responsesPartHasMedia(part: unknown, modality: MediaInputModality): boolean {
  if (!record(part)) return false;
  if (part['type'] === 'input_audio') {
    const audio = part['input_audio'];
    return record(audio) && typeof audio['data'] === 'string' && typeof audio['format'] === 'string'
      && mediaInputCarrier('audio', [audioFormatMime(audio['format'])], modality);
  }
  if (part['type'] === 'input_image') return mediaInputMime(responsesBinaryMime(part, 'image_url') || dataUrlMime(part['image_url']), modality);
  if (part['type'] !== 'input_file') return false;
  // xAI's native inline file names its type in `mime_type`, beside bare base64.
  return [responsesBinaryMime(part, 'file_url'), part['mime_type']].some((mime) => mediaInputMime(mime, modality));
}

function responsesPromptVariables(value: unknown): readonly unknown[] {
  if (!record(value)) return [];
  const extensions = value['extensions'];
  const extension = record(extensions) ? extensions['openai.responses'] : undefined;
  // promptToWire only merges extension variables when no canonical field exists.
  const variables = value['variables'] !== undefined ? value['variables']
    : record(extension) ? extension['variables'] : undefined;
  return record(variables) ? Object.values(variables) : [];
}

export function responsesPromptHasImage(value: unknown): boolean {
  return responsesPromptVariables(value).some(responsesPartHasImage);
}

export function responsesPromptHasFile(value: unknown): boolean {
  return responsesPromptVariables(value).some(responsesPartHasFile);
}

export function responsesPromptHasMedia(value: unknown, modality: MediaInputModality): boolean {
  return responsesPromptVariables(value).some((part) => responsesPartHasMedia(part, modality));
}

/** Compiled clients own their options and never acquire request defaults. */
export function compiledClientOptions<T extends object>(options: T, allowed: readonly (keyof T)[], guard: CompiledRequestGuard): T {
  if (typeof guard !== 'function') throw new TypeError('compiled client requires a request guard');
  if (Object.hasOwn(options, 'defaultArgs')) throw new TypeError('compiled clients do not accept defaultArgs');
  const snapshot = {} as T;
  for (const key of allowed) {
    if (Object.hasOwn(options, key)) snapshot[key] = options[key];
  }
  return Object.freeze(snapshot);
}

/** Predicates are reviewed, pure executable code, never catalogue expressions. */
export function createCompiledRequestGuard(rules: readonly RawCarrierRule[], execution: { readonly customToolsAsStringFunctions: boolean } = { customToolsAsStringFunctions: false }): CompiledRequestGuard {
  const ownedRules = Object.freeze(rules.map((rule) => Object.freeze({
    location: rule.location,
    namespace: rule.namespace,
    key: rule.key,
    rejects: rule.rejects,
  })));

  const guard: CompiledRequestGuard = (request) => {
    const paths = new Set<string>();
    for (const rule of ownedRules) {
      const bag = rule.location === 'provider-options-other'
        ? request.providerOptions?.other
        : request.extensions;
      if (bag === undefined || !Object.hasOwn(bag, rule.namespace)) continue;
      const namespace = bag[rule.namespace];
      if (namespace === undefined || !Object.hasOwn(namespace, rule.key)) continue;
      const value = namespace[rule.key];
      if (value !== undefined && rule.rejects(value)) {
        const root = rule.location === 'provider-options-other' ? '$.providerOptions.other' : '$.extensions';
        paths.add(`${root}[${JSON.stringify(rule.namespace)}][${JSON.stringify(rule.key)}]`);
      }
    }
    if (paths.size > 0) {
      const issues: FidelityIssue[] = [...paths].sort().map((path) => ({
        path,
        feature: 'unsupported compiled raw request carrier',
        fidelity: 'unsupported',
      }));
      throw new FidelityError(issues, 'request');
    }
  };
  if (execution.customToolsAsStringFunctions) STRING_FUNCTION_GUARDS.add(guard);
  return guard;
}

export { withStringFunctionTools } from './shared/string-function.js';

import { WireParseError } from '../../shared/errors.js';
import { object, string, finite, exactJson, enumString, exactObject } from './wire-values.js';
import {
  type JsonObject,
  type BinarySource,
  type PromptCacheBreakpoint,
  type InputContentPart,
  type Annotation,
  type OutputContentPart,
  FidelityError,
} from '@tokedex/core/ir';
import { mergeExtension } from '../wire-common.js';
import { parseBase64DataUrl } from '../../shared/data-url.js';
import { audioFormatMediaType, AUDIO_FORMATS, openAiAudioFormat } from '../../shared/audio-format.js';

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
      ...(row['text_offset'] === null || typeof row['text_offset'] === 'number' ? { textOffset: row['text_offset'] } : {}),
    }, extensionFor(row, new Set(['token', 'logprob', 'bytes', 'top_logprobs', 'text_offset'])));
  });
}

export function logprobsToWire(value: readonly {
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

export function extensionFor(value: Record<string, unknown>, known: ReadonlySet<string>): JsonObject | undefined {
  const residual = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !known.has(key))
      .map(([key, entry]) => [key, exactJson(entry, `$.${key}`)]),
  );
  return Object.keys(residual).length === 0 ? undefined : residual;
}

export function attachExtension<T extends object>(value: T, extension: JsonObject | undefined): T {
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

export function inputPart(raw: unknown, path: string): InputContentPart {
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
    const unknown = Object.keys(audio).find((key) => key !== 'data' && key !== 'format' && audio[key] !== null);
    if (unknown !== undefined) throw new WireParseError(`${path}.input_audio.${unknown}: unsupported field`);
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

export function outputPartFromWire(raw: unknown, path: string): OutputContentPart {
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

export function annotationToWire(annotation: Annotation): unknown {
  if (annotation.type === 'provider_citation') {
    if (annotation.dialect !== 'openai.responses') throw new FidelityError([{ path: '$.annotation', feature: annotation.dialect, fidelity: 'unsupported' }]);
    return annotation.citation;
  }
  if (annotation.type === 'url_citation') return { type: annotation.type, url: annotation.url, title: annotation.title, start_index: annotation.startIndex, end_index: annotation.endIndex };
  if (annotation.type === 'file_citation') return { type: annotation.type, file_id: annotation.fileId, filename: annotation.filename, index: annotation.index };
  if (annotation.type === 'container_file_citation') return { type: annotation.type, container_id: annotation.containerId, file_id: annotation.fileId, filename: annotation.filename, start_index: annotation.startIndex, end_index: annotation.endIndex };
  return { type: annotation.type, file_id: annotation.fileId, index: annotation.index };
}

export function outputPartToWire(part: OutputContentPart, path: string): unknown {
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

export function inputPartToWire(part: InputContentPart, path: string): unknown {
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

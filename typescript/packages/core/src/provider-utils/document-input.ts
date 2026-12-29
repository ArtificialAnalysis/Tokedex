// Documents for an upstream whose wire carries a PDF only inline: a document
// URL is fetched and sent as the PDF it names. This runs before the provider
// is called, so a broken document is never blamed on the provider.

import { DocumentInputError, type DocumentInputReason } from '../errors.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type { InputContentPart, OutputContentPart } from '../ir/content.js';
import type { InputItem } from '../ir/items.js';

type DocumentPart = Extract<InputContentPart, { type: 'input_file' }> | Extract<OutputContentPart, { type: 'output_media' }>;

interface LocatedDocument {
  readonly part: DocumentPart;
  readonly path: string;
}

function documentMime(value: string | null | undefined): string {
  return (value ?? '').split(';', 1)[0]!.trim().toLowerCase();
}

function pdfName(value: string | null | undefined): boolean {
  return typeof value === 'string' && /\.pdf$/iu.test(value.trim());
}

function urlPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

/**
 * A document the router reads: a PDF, inline or at an http(s) URL, or a URL
 * of no declared type or of unknown binary type named .pdf, whose type is
 * settled when it is fetched. Text files are left to the encoder, and images
 * to image input.
 */
export function readableDocument(part: InputContentPart | OutputContentPart): part is DocumentPart {
  if (part.type !== 'input_file' && !(part.type === 'output_media' && part.modality === 'file')) return false;
  const { source } = part;
  if (source.type === 'file_id') return false;
  if (source.type === 'url' && !/^https?:\/\//iu.test(source.url)) return false;
  const mime = documentMime(source.mediaType);
  if (mime === 'application/pdf') return true;
  if (mime === '') return source.type === 'url';
  if (mime !== 'application/octet-stream' || source.type !== 'url') return false;
  return pdfName(part.type === 'input_file' ? part.filename : undefined) || pdfName(urlPath(source.url));
}

type PartList = readonly (InputContentPart | OutputContentPart)[];

function itemParts(item: InputItem): readonly ['content' | 'output', PartList] | undefined {
  if (item.type === 'message') return Array.isArray(item.content) ? ['content', item.content as PartList] : undefined;
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
    return Array.isArray(item.output) ? ['output', item.output] : undefined;
  }
  return undefined;
}

const ROOTS = [['instructions', '$.instructions'], ['input', '$.input']] as const;

/** Every part `select` takes in the request's instructions, messages and tool outputs. */
function locatedParts<Part extends InputContentPart | OutputContentPart>(
  request: CanonicalResponseRequest,
  select: (part: InputContentPart | OutputContentPart) => part is Part,
): readonly { readonly part: Part; readonly path: string }[] {
  return ROOTS.flatMap(([field, root]) => {
    const items = request[field];
    return Array.isArray(items) ? (items as readonly InputItem[]).flatMap((item, index) => {
      const located = itemParts(item);
      if (located === undefined) return [];
      const [carrier, parts] = located;
      return parts.flatMap((part, partIndex) => select(part) ? [{ part, path: `${root}[${index}].${carrier}[${partIndex}]` }] : []);
    }) : [];
  });
}

/** Every readable document in the request's instructions, messages and tool outputs. */
function readableDocuments(request: CanonicalResponseRequest): readonly LocatedDocument[] {
  return locatedParts(request, readableDocument);
}

/** The request with each part `select` takes replaced; the same object when nothing changes. */
function replaceParts<Part extends InputContentPart | OutputContentPart>(
  request: CanonicalResponseRequest,
  select: (part: InputContentPart | OutputContentPart) => part is Part,
  replacement: (located: { readonly part: Part; readonly path: string }) => InputContentPart | OutputContentPart | undefined,
): CanonicalResponseRequest {
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [field, root] of ROOTS) {
    const items = request[field];
    if (!Array.isArray(items)) continue;
    next[field] = (items as readonly InputItem[]).map((item, index) => {
      const located = itemParts(item);
      if (located === undefined) return item;
      const [carrier, parts] = located;
      let itemChanged = false;
      const replaced = parts.map((part, partIndex) => {
        if (!select(part)) return part;
        const value = replacement({ part, path: `${root}[${index}].${carrier}[${partIndex}]` });
        if (value === undefined) return part;
        itemChanged = true;
        return value;
      });
      if (!itemChanged) return item;
      changed = true;
      return { ...item, [carrier]: replaced };
    });
  }
  return changed ? { ...request, ...next } : request;
}

/** The request with each located document replaced; the same object when nothing changes. */
function replaceDocuments(
  request: CanonicalResponseRequest,
  replacement: (located: LocatedDocument) => InputContentPart | OutputContentPart | undefined,
): CanonicalResponseRequest {
  return replaceParts(request, readableDocument, replacement);
}

/**
 * The request as an upstream whose wire carries PDFs only inline will be sent
 * it once each document URL is fetched: an inline PDF in its place.
 */
export function withFetchedDocumentPlaceholders(request: CanonicalResponseRequest): CanonicalResponseRequest {
  return replaceDocuments(request, ({ part }) => part.source.type !== 'url' || part.type !== 'input_file' ? undefined
    : { ...part, source: { type: 'base64', mediaType: 'application/pdf', data: '' } });
}

/** Settings for fetching the documents a request names by URL. */
export interface PrepareDocumentPartsOptions {
  /**
   * Fetches a document URL. It owns the fetch policy: which URLs, redirects
   * and timeouts it allows.
   */
  readonly fetchDocument: typeof fetch;
  /** Cancels the fetches when aborted. */
  readonly signal?: AbortSignal;
  /** The largest document fetched from a URL, in bytes. */
  readonly maxDocumentBytes?: number;
  /**
   * The most documents one request may have fetched, counting every place a
   * document appears: a repeated document is fetched once but sent once for
   * each place.
   */
  readonly maxDocuments?: number;
  /** The most fetched bytes one request may have sent inline, once for each place they are sent. */
  readonly maxTotalDocumentBytes?: number;
}

/** Default for the most documents one request may have fetched. */
export const DEFAULT_MAX_DOCUMENTS = 16;
/** Default for the most fetched bytes one request may have sent inline, in all. */
export const DEFAULT_MAX_TOTAL_DOCUMENT_BYTES = 12_000_000;
/** One fetched document may be as large as all of a request's documents together. */
export const DEFAULT_MAX_DOCUMENT_BYTES = DEFAULT_MAX_TOTAL_DOCUMENT_BYTES;
const DOCUMENT_READ_CONCURRENCY = 4;
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d];

function documentError(reason: DocumentInputReason, path: string, message: string, extra: { readonly statusCode?: number; readonly cause?: unknown; readonly attachment?: 'image' } = {}): DocumentInputError {
  return new DocumentInputError({ kind: 'DocumentInput', subkind: 'InvalidDocument', reason, path, message, ...extra });
}

/** The request's documents together are over one of its bounds; `path` is where that was found. */
function requestLimitError(unit: 'documents' | 'bytes', maximum: number, path: string): DocumentInputError {
  return new DocumentInputError({
    kind: 'DocumentInput', subkind: 'InvalidDocument', reason: 'too-large', path, requestLimit: { unit, maximum },
    message: unit === 'documents' ? `request has more than ${maximum} documents to read` : `request's documents total more than ${maximum} bytes, reached at ${path}`,
  });
}

/** A failure reading one document: typed, at that document's path, or an abort. */
function fetchFailure(error: unknown, path: string, signal: AbortSignal | undefined, attachment?: 'image'): unknown {
  if (signal?.aborted === true) return error;
  const kind = attachment === undefined ? {} : { attachment };
  if (error instanceof DocumentInputError) return error.data.path === undefined || (attachment !== undefined && error.data.attachment === undefined) ? new DocumentInputError({ ...error.data, path: error.data.path ?? path, ...kind }) : error;
  return documentError('unreachable', path, `${attachment ?? 'document'} at ${path} could not be fetched`, { cause: error, ...kind });
}

/** The request's document bytes, charged as each concurrent read receives them. */
class DocumentByteBudget {
  #remaining: number;

  constructor(readonly maximum: number) {
    this.#remaining = maximum;
  }

  /** The refusal for `bytes` more, when they would not fit; nothing is charged. */
  refusal(bytes: number, path: string): DocumentInputError | undefined {
    return bytes > this.#remaining ? requestLimitError('bytes', this.maximum, path) : undefined;
  }

  charge(bytes: number, path: string): void {
    const refusal = this.refusal(bytes, path);
    if (refusal !== undefined) throw refusal;
    this.#remaining -= bytes;
  }
}

function isPdf(bytes: Uint8Array): boolean {
  return PDF_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0) => signature.every((byte, index) => bytes[offset + index] === byte);
const ascii = (text: string) => [...text].map((character) => character.charCodeAt(0));

/** The image type fetched bytes are, by their signature: the formats every image-reading wire takes. */
function imageMime(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, ascii('GIF8'))) return 'image/gif';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) return 'image/webp';
  return undefined;
}

// A multiple of three, so each chunk encodes without padding and the
// encodings join into one.
const BASE64_CHUNK = 0x7ffe;

function base64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { readonly toBase64?: () => string }).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  const encoded: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
    encoded.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK))));
  }
  return encoded.join('');
}

/** What one fetch may still add to the request's documents. */
interface ReadCharge {
  refusal(bytes: number): DocumentInputError | undefined;
  charge(bytes: number): void;
}

async function boundedBytes(response: Response, maximum: number, path: string, signal: AbortSignal, read: ReadCharge): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? '');
  const declaredRefusal = !Number.isFinite(declared) ? undefined
    : declared > maximum ? documentError('too-large', path, `document at ${path} declares ${declared} bytes, over the ${maximum}-byte limit`)
    : read.refusal(declared);
  if (declaredRefusal !== undefined) {
    await response.body?.cancel().catch(() => undefined);
    throw declaredRefusal;
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    // A body need not end when its fetch is aborted; this read does.
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      signal.throwIfAborted();
    }
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch (error) {
      throw fetchFailure(error, path, signal);
    }
    const { done, value } = next;
    if (done) break;
    length += value.byteLength;
    const refusal = length > maximum
      ? documentError('too-large', path, `document at ${path} is over the ${maximum}-byte limit`)
      : read.refusal(value.byteLength);
    if (refusal !== undefined) {
      await reader.cancel().catch(() => undefined);
      throw refusal;
    }
    read.charge(value.byteLength);
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

interface FetchedDocument {
  readonly mediaType: string;
  /** For an image fetch: whether the bytes are an image of a type every image-reading wire takes. */
  readonly image?: boolean;
  readonly data: string;
}

/** What every read for one request shares. */
interface DocumentRead {
  readonly maxDocumentBytes: number;
  readonly budget: DocumentByteBudget;
  /** The caller's signal, also aborted by the first failed read. */
  readonly signal: AbortSignal;
}

/** Fetches a document once, charging its bytes `copies` times: once for each place the request sends them. */
async function fetchDocumentBytes(fetchDocument: typeof fetch, url: string, path: string, copies: number, read: DocumentRead, attachment?: 'image'): Promise<FetchedDocument> {
  let response: Response;
  try {
    response = await fetchDocument(url, { method: 'GET', headers: { accept: attachment === 'image' ? 'image/*' : 'application/pdf, */*;q=0.1' }, signal: read.signal });
  } catch (error) {
    throw fetchFailure(error, path, read.signal, attachment);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw documentError('unreachable', path, `${attachment ?? 'document'} at ${path} answered HTTP ${response.status}`, { statusCode: response.status, ...(attachment === undefined ? {} : { attachment }) });
  }
  let bytes: Uint8Array;
  try {
    bytes = await boundedBytes(response, read.maxDocumentBytes, path, read.signal, {
      refusal: (length) => read.budget.refusal(length * copies, path),
      charge: (length) => read.budget.charge(length * copies, path),
    });
  } catch (error) {
    throw attachment === undefined ? error : fetchFailure(error, path, read.signal, attachment);
  }
  const declared = documentMime(response.headers.get('content-type'));
  // An image is what its bytes are, whatever its server declared.
  if (attachment === 'image') return { mediaType: imageMime(bytes) ?? (isPdf(bytes) ? 'application/pdf' : declared), image: imageMime(bytes) !== undefined, data: base64(bytes) };
  if (!isPdf(bytes)) throw documentError('unsupported-type', path, `document at ${path} is not a PDF`);
  return { mediaType: 'application/pdf', data: base64(bytes) };
}

/**
 * Runs `run` over `items`, at most `limit` at once. The first failure starts
 * no further item and aborts those under way through the signal each run is
 * given, which also follows the caller's.
 */
async function limited<T, R>(items: readonly T[], limit: number, signal: AbortSignal | undefined, run: (item: T, signal: AbortSignal) => Promise<R>): Promise<R[]> {
  const controller = new AbortController();
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index]!, combined);
      } catch (error) {
        if (!failed) {
          failed = true;
          controller.abort(error);
        }
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Document URLs grouped by what is fetched for them, in request order, so each
 * distinct document is fetched once however often it appears.
 */
function distinctDocuments(documents: readonly LocatedDocument[]): readonly (readonly LocatedDocument[])[] {
  const byUrl = new Map<string, LocatedDocument[]>();
  for (const located of documents) {
    const { source } = located.part;
    if (source.type !== 'url') continue;
    const key = `${documentMime(source.mediaType)}\n${source.url}`;
    const group = byUrl.get(key);
    if (group === undefined) byUrl.set(key, [located]);
    else group.push(located);
  }
  return [...byUrl.values()];
}

type PreparedPart = InputContentPart | OutputContentPart;

async function fetchedDocuments(group: readonly LocatedDocument[], fetchDocument: typeof fetch, read: DocumentRead): Promise<readonly PreparedPart[]> {
  const { part, path } = group[0]!;
  if (part.source.type !== 'url') throw documentError('unsupported-type', path, `document at ${path} has no URL to fetch`);
  const fetched = await fetchDocumentBytes(fetchDocument, part.source.url, path, group.length, read);
  if (fetched.mediaType !== 'application/pdf') {
    throw documentError('unsupported-type', path, `document at ${path} is ${fetched.mediaType === '' ? 'of no declared type' : fetched.mediaType}, not a PDF`);
  }
  const source = { type: 'base64', mediaType: 'application/pdf', data: fetched.data } as const;
  return group.map((located) => located.part.type === 'input_file' ? { ...located.part, source } : located.part);
}

/**
 * The request ready for an upstream whose wire carries PDFs only inline: each
 * document URL is fetched and sent inline. A request with no document URL is
 * returned as is. Each distinct document is fetched once, the request is held
 * to `maxDocuments` and `maxTotalDocumentBytes`, and the first failure stops
 * every other fetch.
 */
export async function prepareDocumentParts(request: CanonicalResponseRequest, options: PrepareDocumentPartsOptions): Promise<CanonicalResponseRequest> {
  const urls = readableDocuments(request).filter(({ part }) => part.source.type === 'url' && part.type === 'input_file');
  if (urls.length === 0) return request;
  const maxDocuments = options.maxDocuments ?? DEFAULT_MAX_DOCUMENTS;
  if (urls.length > maxDocuments) throw requestLimitError('documents', maxDocuments, urls[maxDocuments]!.path);
  const budget = new DocumentByteBudget(options.maxTotalDocumentBytes ?? DEFAULT_MAX_TOTAL_DOCUMENT_BYTES);
  const maxDocumentBytes = options.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const groups = distinctDocuments(urls);
  const prepared = await limited(groups, DOCUMENT_READ_CONCURRENCY, options.signal, (group, signal) => fetchedDocuments(group, options.fetchDocument, { maxDocumentBytes, budget, signal }));
  const replacements = new Map<string, PreparedPart>();
  groups.forEach((group, index) => group.forEach((located, copy) => replacements.set(located.path, prepared[index]![copy]!)));
  return replaceDocuments(request, ({ path }) => replacements.get(path));
}

type ImagePart = Extract<InputContentPart, { type: 'input_image' | 'input_file' }> & { readonly source: { readonly type: 'url' } };

/** An image the request names by URL: an image part, or a file typed as an image, which every image-reading wire sends as one. */
function imageByUrl(part: InputContentPart | OutputContentPart): part is ImagePart {
  if (!('source' in part) || part.source.type !== 'url') return false;
  return part.type === 'input_image' || (part.type === 'input_file' && documentMime(part.source.mediaType).startsWith('image/'));
}

/** Settings for fetching the images a request names by URL. */
export interface PrepareImageUrlPartsOptions {
  /** Fetches an image URL, owning the fetch policy as `fetchDocument` does; without one, no image URL is read. */
  readonly fetchImage: typeof fetch | undefined;
  /** A URL the upstream reads itself, such as its own file reference, which is sent as it is. */
  readonly sentAsIs?: (url: string) => boolean;
  /** Cancels the fetches when aborted. */
  readonly signal?: AbortSignal;
  /** The largest image fetched from a URL, in bytes. */
  readonly maxImageBytes?: number;
  /** The most image URLs one request may have, counting every place an image appears; a repeated image is fetched once. */
  readonly maxImages?: number;
  /** The most fetched bytes one request may have sent inline, in all. */
  readonly maxTotalImageBytes?: number;
}

async function fetchedImages(group: readonly { readonly part: ImagePart; readonly path: string }[], fetchImage: typeof fetch, read: DocumentRead): Promise<readonly PreparedPart[]> {
  const { part, path } = group[0]!;
  const fetched = await fetchDocumentBytes(fetchImage, part.source.url, path, group.length, read, 'image');
  if (fetched.image !== true) {
    throw documentError('unsupported-type', path, `image at ${path} is ${fetched.mediaType === '' ? 'of no declared type' : fetched.mediaType}, not a PNG, JPEG, GIF or WebP image`, { attachment: 'image' });
  }
  const source = { type: 'base64', mediaType: fetched.mediaType, data: fetched.data } as const;
  return group.map((located) => ({ ...located.part, source }));
}

/**
 * The request ready for an upstream that reads image bytes only inline: each
 * image URL is fetched, within the same bounds as documents, and sent as the
 * image it serves. A URL the upstream reads itself is kept, and any other URL
 * it cannot be sent refuses the request before the provider is called. A
 * request with no image URL is returned as is.
 */
export async function prepareImageUrlParts(request: CanonicalResponseRequest, options: PrepareImageUrlPartsOptions): Promise<CanonicalResponseRequest> {
  const urls = locatedParts(request, imageByUrl).filter(({ part }) => options.sentAsIs?.(part.source.url) !== true);
  if (urls.length === 0) return request;
  const fetchImage = options.fetchImage;
  for (const { part, path } of urls) {
    if (fetchImage === undefined || !/^https?:\/\//iu.test(part.source.url)) {
      throw documentError('url-refused', path, `image at ${path} has a URL this model cannot be sent and the router does not fetch`, { attachment: 'image' });
    }
  }
  const maxImages = options.maxImages ?? DEFAULT_MAX_DOCUMENTS;
  if (urls.length > maxImages) throw requestLimitError('documents', maxImages, urls[maxImages]!.path);
  const budget = new DocumentByteBudget(options.maxTotalImageBytes ?? DEFAULT_MAX_TOTAL_DOCUMENT_BYTES);
  const maxDocumentBytes = options.maxImageBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const byUrl = new Map<string, { readonly part: ImagePart; readonly path: string }[]>();
  for (const located of urls) {
    const group = byUrl.get(located.part.source.url);
    if (group === undefined) byUrl.set(located.part.source.url, [located]);
    else group.push(located);
  }
  const groups = [...byUrl.values()];
  const prepared = await limited(groups, DOCUMENT_READ_CONCURRENCY, options.signal, (group, signal) => fetchedImages(group, fetchImage!, { maxDocumentBytes, budget, signal }));
  const replacements = new Map<string, PreparedPart>();
  groups.forEach((group, index) => group.forEach((located, copy) => replacements.set(located.path, prepared[index]![copy]!)));
  return replaceParts(request, imageByUrl, ({ path }) => replacements.get(path));
}

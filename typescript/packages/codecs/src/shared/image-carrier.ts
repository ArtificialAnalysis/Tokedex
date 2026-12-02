import { FidelityError, type BinarySource, type FidelityIssue } from '@tokedex/core/ir';
import { audioFormatMime, dataUrlMime, declaredDocumentMime, mediaInputMime, type MediaInputModality } from '../compiled-request-guard.js';
import { parseBase64DataUrl } from './data-url.js';

// OpenAI's image_url and input_image and Anthropic's image block carry only an
// image, whatever the model reads elsewhere: a PDF sent in one is refused
// upstream as an invalid image. Gemini's binary parts take any type and keep
// a PDF; their encoder does not call this.

// "%PDF-" as base64 begins.
const PDF_BASE64_PREFIX = 'JVBERi0';

/**
 * Whether a source an image-only carrier would send is a document: declared
 * as one, by any source (a URL or file ID's declared type is dropped on the
 * wire, so the carrier would take it for an image), or inline PDF bytes
 * whatever they declare.
 */
function documentInImageSource(source: BinarySource): boolean {
  if (declaredDocumentMime(source.mediaType)) return true;
  const inline = source.type === 'base64' ? source : source.type === 'url' ? parseBase64DataUrl(source.url) : undefined;
  return inline !== undefined && (declaredDocumentMime(inline.mediaType) || inline.data.trimStart().startsWith(PDF_BASE64_PREFIX));
}

/** The request-phase issue for a document in an image-only carrier. */
function documentInImageIssue(path: string): FidelityIssue {
  return {
    code: 'provider.document_input.in_image_url',
    path,
    feature: 'document in an image part (send it in a file part)',
    fidelity: 'unsupported',
    reason: 'an image part carries only an image, whatever the model accepts; send a document in a file part',
  };
}

// Audio and video carriers likewise carry only their own medium. A source
// declaring no type, or binary of unknown type, stays with its carrier, as
// admission reads it.

/** The MIMEs a source declares: its own type and, for a data URL, the URL's. */
function declaredMimes(source: BinarySource): readonly unknown[] {
  return [source.mediaType, source.type === 'url' ? dataUrlMime(source.url) : undefined];
}

/**
 * The medium a source declares, audio or video, by its own type or its data
 * URL's; undefined for anything else. A file part holding one is that medium
 * to admission, so an encoder sends it in that medium's part.
 */
export function declaredMedium(source: BinarySource): MediaInputModality | undefined {
  const mimes = declaredMimes(source);
  return (['audio', 'video'] as const).find((medium) => mimes.some((mime) => mediaInputMime(mime, medium)));
}

type InputKind = 'image' | MediaInputModality | 'document';

function declaredKind(mime: unknown): InputKind | undefined {
  if (mediaInputMime(mime, 'audio')) return 'audio';
  if (mediaInputMime(mime, 'video')) return 'video';
  if (typeof mime === 'string' && mime.trim().toLowerCase().startsWith('image/')) return 'image';
  return declaredDocumentMime(mime) ? 'document' : undefined;
}

const partName = (kind: InputKind) => kind === 'image' || kind === 'audio' ? `an ${kind} part` : kind === 'video' ? 'a video part' : 'a file part';

/** The request-phase issue for input of one kind in a carrier of another. */
function carrierMismatchIssue(path: string, held: InputKind, carrier: InputKind): FidelityIssue {
  return {
    code: 'provider.media_input.carrier_mismatch',
    path,
    feature: `${held === 'document' ? 'a document' : held} in ${partName(carrier)} (send it in ${partName(held)})`,
    fidelity: 'unsupported',
    reason: `${partName(carrier)} carries only ${carrier === 'image' ? 'an image' : carrier}, whatever the model accepts; send ${held === 'document' ? 'a document' : held} in ${partName(held)}`,
  };
}

/**
 * Refuses, at encoding and so before dispatch, what an image-only carrier
 * would send that is not an image: a document, or declared audio or video.
 */
export function refuseNonImageInImage(source: BinarySource, path: string): void {
  if (documentInImageSource(source)) throw new FidelityError([documentInImageIssue(path)]);
  const medium = declaredMedium(source);
  if (medium !== undefined) throw new FidelityError([carrierMismatchIssue(path, medium, 'image')]);
}

/**
 * Refuses an audio or video carrier whose source, or audio format, declares
 * another input kind: an image, the other medium, or a document.
 */
export function refuseMismatchedMedium(source: BinarySource, medium: MediaInputModality, path: string, format?: string): void {
  const held = [...declaredMimes(source), format === undefined ? undefined : audioFormatMime(format)].map(declaredKind).find((kind) => kind !== undefined && kind !== medium);
  if (held !== undefined) throw new FidelityError([carrierMismatchIssue(path, held, medium)]);
}

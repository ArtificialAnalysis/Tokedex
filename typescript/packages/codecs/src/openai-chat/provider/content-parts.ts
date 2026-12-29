import { type InputContentPart, FidelityError, type CanonicalResponseRequest, type InputItem, type OutputContentPart } from '@tokedex/core/ir';
import { type InputFilePart, isImageFile } from '../../shared/file-name.js';
import type { MediaInputModality } from '../../compiled-request-guard.js';
import { type OpenAiChatHostConventions, closedSchemaRefusal } from './host-conventions.js';
import { refuseMismatchedMedium, declaredMedium, refuseNonImageInImage } from '../../shared/image-carrier.js';
import { openAiAudioFormat } from '../../shared/audio-format.js';
import { inlinedTextFile, textFileContent, textFileMime } from '../../shared/text-file.js';
import { withDocumentContext } from '../../shared/anthropic-document.js';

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
export function fileMedium(part: InputContentPart): MediaInputModality | undefined {
  return part.type === 'input_file' ? declaredMedium(part.source) : undefined;
}

// Chat has no text-file part, so a UTF-8 text file is sent as its text; the
// request analysis reports that and the other reshaping below.
export function inputPart(part: InputContentPart, path: string, conventions: OpenAiChatHostConventions): unknown {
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

export function stringContentRefusal(path: string): FidelityError {
  return new FidelityError([{ path, feature: 'non-text message content', fidelity: 'unsupported', reason: STRING_CONTENT_REASON }]);
}

/** A message's encoded content as one string on a host that takes no content list. */
export function hostContent(encoded: unknown, path: string, conventions: OpenAiChatHostConventions): unknown {
  if (conventions.stringMessageContent !== true || !Array.isArray(encoded)) return encoded;
  if (encoded.some((part: { readonly type?: unknown }) => part.type !== 'text')) throw stringContentRefusal(path);
  return encoded.map((part: { readonly text: string }) => part.text).join('');
}

export function inputContent(content: string | readonly InputContentPart[], path: string, conventions: OpenAiChatHostConventions): unknown {
  if (typeof content === 'string') return content;
  return withDocumentContext(content, (part, index) => inputPart(part, `${path}[${index}]`, conventions), (text) => ({ type: 'text', text }));
}

export function isImagePart(part: InputContentPart): boolean {
  return part.type === 'input_image' || (part.type === 'input_file' && isImageFile(part));
}

export function requestItems(request: CanonicalResponseRequest): readonly InputItem[] {
  return [
    ...(Array.isArray(request.instructions) ? request.instructions : []),
    ...(Array.isArray(request.input) ? request.input : []),
  ];
}

// A text file is sent as text, so a host without multimodal input takes it.
export function itemContentParts(item: InputItem): readonly (InputContentPart | OutputContentPart)[] {
  const parts = item.type === 'message' && Array.isArray(item.content) ? item.content as readonly (InputContentPart | OutputContentPart)[]
    : (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output) ? item.output : [];
  return parts.filter((part) => !chatInlinedTextFile(part as InputContentPart));
}

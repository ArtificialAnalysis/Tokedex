import type { InputContentPart } from '@tokedex/core/ir';

// OpenAI names an input audio clip's encoding by format; the canonical source,
// like every other provider, carries a MIME type.
const AUDIO_FORMAT_MEDIA_TYPES: Readonly<Record<string, string>> = { wav: 'audio/wav', mp3: 'audio/mpeg' };

export const AUDIO_FORMATS = Object.keys(AUDIO_FORMAT_MEDIA_TYPES);

/** The MIME type a clip's format names: OpenAI's own formats, or a format that is already a MIME type. */
export function audioFormatMediaType(format: string): string | undefined {
  if (Object.hasOwn(AUDIO_FORMAT_MEDIA_TYPES, format)) return AUDIO_FORMAT_MEDIA_TYPES[format];
  return format.includes('/') ? format : undefined;
}

function mediaTypeAudioFormat(mediaType: string): string | undefined {
  const normalized = mediaType.trim().toLowerCase();
  return AUDIO_FORMATS.find((format) => AUDIO_FORMAT_MEDIA_TYPES[format] === normalized);
}

/**
 * The format an OpenAI wire names a canonical clip by: OpenAI's own for a MIME
 * type it has one for, otherwise the MIME type as given, for the upstream to
 * accept or refuse (and the raw-carrier guard to read).
 */
export function openAiAudioFormat(part: Extract<InputContentPart, { type: 'input_audio' }>): string {
  const mediaType = part.source.mediaType ?? '';
  return part.format ?? mediaTypeAudioFormat(mediaType) ?? mediaType;
}

/** Whether a canonical clip survives an OpenAI wire's format and back unchanged. */
export function audioFormatRoundTrips(format: string | undefined, mediaType: string): boolean {
  return audioFormatMediaType(format ?? mediaTypeAudioFormat(mediaType) ?? mediaType) === mediaType;
}

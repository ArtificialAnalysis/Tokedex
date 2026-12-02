import { FidelityError } from '@tokedex/core/ir';
import { utf8FromBase64 } from './wire.js';

// A file that is UTF-8 text can reach a target with no text-file carrier as
// the text itself. Its type says it is text (any `text/*`, or a JSON, XML,
// YAML or similar structured-text type), with no charset other than UTF-8.

const TEXT_ESSENCE = /^(?:text\/[^/\s]+|application\/(?:[\w.-]+\+)?(?:json|xml|yaml)|application\/(?:x-)?(?:yaml|ndjson|jsonl|javascript|ecmascript|typescript|sql|toml|csv|sh))$/u;

export function textFileMime(mediaType: string | null | undefined): boolean {
  const [essence = '', ...parameters] = (mediaType ?? '').split(';').map((piece) => piece.trim().toLowerCase());
  return TEXT_ESSENCE.test(essence)
    && parameters.every((parameter) => !parameter.startsWith('charset=') || /^charset="?(?:utf-8|us-ascii)"?$/u.test(parameter));
}

/** The file's text, or a refusal at `path` when its bytes are not base64 UTF-8. */
export function textFileContent(data: string, path: string): string {
  try {
    return utf8FromBase64(data);
  } catch {
    throw new FidelityError([{ path, feature: 'text file', fidelity: 'unsupported', reason: 'file data is not base64 UTF-8 text' }]);
  }
}

function attribute(value: string): string {
  return value.replace(/[&"<>]/gu, (character) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[character] ?? character);
}

/** A file's text as a model reads it inline: wrapped in its name, or `file` when it has none. */
export function inlinedTextFile(filename: string | null | undefined, text: string): string {
  return `<file name="${attribute(filename || 'file')}">\n${text}\n</file>`;
}

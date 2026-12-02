// A base64 `data:` URL may carry media-type parameters before `;base64`
// (`data:text/plain;charset=utf-8;base64,…`). The type is the part before the
// first parameter; a charset other than UTF-8 stays on it, so a reader that
// needs UTF-8 text can refuse the file, and every other parameter is dropped.

export interface Base64DataUrl {
  readonly mediaType: string;
  readonly data: string;
}

const UTF8_CHARSETS = new Set(['utf-8', 'us-ascii']);

/** The type and base64 data a `data:` URL carries; undefined for anything else, a percent-encoded data URL included. */
export function parseBase64DataUrl(value: string): Base64DataUrl | undefined {
  if (!/^data:/iu.test(value)) return undefined;
  const comma = value.indexOf(',');
  if (comma < 0) return undefined;
  const [essence = '', ...parameters] = value.slice('data:'.length, comma).split(';').map((piece) => piece.trim());
  if (essence === '' || parameters.at(-1)?.toLowerCase() !== 'base64') return undefined;
  const charset = parameters.slice(0, -1).find((parameter) => /^charset=/iu.test(parameter));
  const charsetValue = charset?.slice('charset='.length).replace(/^"(.*)"$/u, '$1');
  const mediaType = charsetValue === undefined || UTF8_CHARSETS.has(charsetValue.toLowerCase()) ? essence : `${essence};charset=${charsetValue}`;
  return { mediaType, data: value.slice(comma + 1) };
}

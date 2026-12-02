// Base64 codecs for the stored (JSON/D1) form of an envelope.
//
// `btoa`/`atob` rather than `Buffer`: both exist in Workers and in Node 20+, and
// this package must not touch a Node built-in. Conversion is chunked so a large
// ciphertext cannot blow the argument limit of `String.fromCharCode`.

const CHUNK = 0x8000;

export class Base64DecodeError extends Error {
  constructor(field: string) {
    super(`${field} is not valid base64.`);
    this.name = 'Base64DecodeError';
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }
  return btoa(binary);
}

export function base64ToBytes(text: string, field = 'value'): Uint8Array {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new Base64DecodeError(field);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

// How a Router reads an attachment URL unless the application gives it another
// transport. Whoever wrote the request chose the URL, so the connection opens
// only when every address its name resolves to is public, on a connection of
// its own: no proxy setting, shared pool or provider `fetch` wrapper touches it.
// Node only: the Router loads this module on the first attachment URL it reads.

import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { pipeline, Readable, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib';
import { classifyAddress, guardedLookup } from '@tokedex/core/internal/guarded-lookup';

const publicAddressLookup = guardedLookup((_hostname, addresses) => {
  const refused = addresses.find(({ address }) => classifyAddress(address) !== 'public');
  return refused === undefined ? undefined : Object.assign(new Error(`document host resolved to ${refused.address}, which is not a public address`), { code: 'EDOCUMENTDESTINATION' });
});

// Statuses a Response may not carry a body under.
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

const DECODERS: ReadonlyMap<string, () => Transform> = new Map<string, () => Transform>([
  ['gzip', () => createGunzip()],
  ['x-gzip', () => createGunzip()],
  ['deflate', () => createInflate()],
  ['br', () => createBrotliDecompress()],
  ['zstd', () => createZstdDecompress()],
]);
// The layers fetch itself accepts: each one multiplies what the body can expand to.
const MAX_CONTENT_ENCODINGS = 5;

/**
 * The body without its content encodings, in the order they must come off, and
 * headers that now describe the decoded bytes. The caller's byte limit counts
 * what this returns, so a small body can't expand past it.
 */
function decodedBody(message: IncomingMessage, headers: Headers): Readable {
  const codings = (headers.get('content-encoding') ?? '').split(',').map((coding) => coding.trim().toLowerCase()).filter((coding) => coding !== '' && coding !== 'identity');
  if (codings.length === 0) return message;
  if (codings.length > MAX_CONTENT_ENCODINGS) throw new Error('document answered in too many content encodings');
  const decoders = codings.reverse().map((coding) => DECODERS.get(coding));
  if (decoders.includes(undefined)) throw new Error('document answered in a content encoding that cannot be read');
  headers.delete('content-encoding');
  headers.delete('content-length');
  // A failure in any stage destroys them all, and reaches the reader through the last.
  return pipeline([message, ...decoders.map((decoder) => decoder!())], () => undefined) as unknown as Readable;
}

function webResponse(message: IncomingMessage): Response {
  const headers = new Headers();
  for (let index = 0; index < message.rawHeaders.length; index += 2) headers.append(message.rawHeaders[index]!, message.rawHeaders[index + 1]!);
  const status = message.statusCode!;
  if (NULL_BODY_STATUSES.has(status)) {
    message.resume();
    return new Response(null, { status, headers });
  }
  // Only a success is read: a redirect or an error is judged by its status, whatever its body is in.
  const body = status >= 200 && status < 300 ? decodedBody(message, headers) : message;
  return new Response(Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>, { status, headers });
}

/**
 * Sends one hop of an attachment URL, connecting only to public addresses. It
 * follows no redirect and asks for no content encoding, but decodes one a host
 * answers in anyway, such as an object stored compressed.
 */
export function sendToPublicAddress(url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: init.method ?? 'GET',
      headers: { 'user-agent': 'tokedex', ...Object.fromEntries(new Headers(init.headers).entries()) },
      agent: false,
      lookup: publicAddressLookup,
      ...(init.signal === undefined || init.signal === null ? {} : { signal: init.signal }),
    }, (message) => {
      try {
        resolve(webResponse(message));
      } catch (error) {
        message.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    request.end();
  });
}

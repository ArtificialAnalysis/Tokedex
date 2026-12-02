import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { DocumentInputError, documentInputPublicMessage } from '../errors.js';
import type { CanonicalResponseRequest, InputContentPart } from '../ir/types.js';
import { prepareImageUrlParts } from './document-input.js';

// An upstream that reads image bytes only inline is sent each image URL's
// bytes, fetched within the document bounds, or the request is refused before
// the provider is called.

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const PDF = new TextEncoder().encode('%PDF-1.4\n');

const request = (...content: InputContentPart[]): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content }] });
const imageUrl = (url: string): InputContentPart => ({ type: 'input_image', source: { type: 'url', url } });

function server(bodies: Readonly<Record<string, { readonly bytes: Uint8Array<ArrayBuffer>; readonly status?: number; readonly type?: string }>>) {
  const fetched: string[] = [];
  const fetchImage = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    const body = bodies[url];
    if (body === undefined) return new Response('missing', { status: 404 });
    return new Response(body.bytes, { status: body.status ?? 200, headers: { 'content-type': body.type ?? 'application/octet-stream' } });
  }) as typeof fetch;
  return { fetchImage, fetched };
}

const refusal = (reason: string, path = '$.input[0].content[0]') => (error: unknown) => error instanceof DocumentInputError
  && error.data.reason === reason && error.data.path === path && error.data.attachment === 'image' && documentInputPublicMessage(error.data).startsWith(`the image at ${path}`);

describe('prepareImageUrlParts', () => {


  it('refuses an image that cannot be fetched or is not an image', async () => {
    const { fetchImage } = server({ 'https://images.test/report': { bytes: PDF, type: 'image/png' } });
    await assert.rejects(prepareImageUrlParts(request(imageUrl('https://images.test/missing.png')), { fetchImage }), refusal('unreachable'));
    await assert.rejects(prepareImageUrlParts(request(imageUrl('https://images.test/report')), { fetchImage }), refusal('unsupported-type'));
  });

  it('refuses a URL it cannot send or fetch, and every image URL without a fetch', async () => {
    const { fetchImage, fetched } = server({});
    for (const url of ['ftp://images.test/cat.png', 'gs://bucket/cat.png', 'file:///tmp/cat.png', 'ms://file-abc']) {
      await assert.rejects(prepareImageUrlParts(request(imageUrl(url)), { fetchImage }), refusal('url-refused'));
    }
    await assert.rejects(prepareImageUrlParts(request(imageUrl('https://images.test/cat.png')), { fetchImage: undefined }), refusal('url-refused'));
    assert.deepEqual(fetched, []);
  });

  it('holds the request to its image count and byte bounds', async () => {
    const { fetchImage } = server({ 'https://images.test/a': { bytes: PNG }, 'https://images.test/b': { bytes: PNG } });
    await assert.rejects(prepareImageUrlParts(request(imageUrl('https://images.test/a'), imageUrl('https://images.test/b')), { fetchImage, maxImages: 1 }), (error: unknown) => error instanceof DocumentInputError && error.data.reason === 'too-large');
    await assert.rejects(prepareImageUrlParts(request(imageUrl('https://images.test/a')), { fetchImage, maxImageBytes: PNG.byteLength - 1 }), refusal('too-large'));
  });
});

import assert from 'node:assert/strict';
import { test } from 'vitest';
import { DocumentInputError } from '@tokedex/core';
import { prepareDocumentParts, publicDocumentFetch } from '@tokedex/core/provider-utils';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';

function refusedAs(reason: string) {
  return (error: unknown) => {
    assert.ok(error instanceof DocumentInputError, String(error));
    assert.deepEqual([error.data.subkind, error.data.reason], ['InvalidDocument', reason]);
    return true;
  };
}

test('only https URLs naming a public host are fetched', async () => {
  const sent: string[] = [];
  const fetchDocument = publicDocumentFetch({ transport: async (url) => { sent.push(url); return new Response('%PDF'); } });
  for (const url of [
    'http://example.com/a.pdf', 'https://user:pass@example.com/a.pdf', 'https://127.0.0.1/a.pdf', 'https://2130706433/a.pdf',
    'https://10.0.0.8/a.pdf', 'https://169.254.169.254/latest', 'https://100.64.0.1/a.pdf', 'https://[::1]/a.pdf', 'https://[2606:4700::1]/a.pdf',
    'https://localhost/a.pdf', 'https://api.localhost/a.pdf', 'https://metadata.google.internal/a', 'https://intranet/a.pdf', 'https://printer.local/a.pdf', 'not a url',
  ]) await assert.rejects(fetchDocument(url), refusedAs('url-refused'), url);
  assert.deepEqual(sent, []);
  assert.equal(await (await fetchDocument('https://8.8.8.8/a.pdf')).text(), '%PDF');
  assert.equal(await (await fetchDocument('https://example.com/a.pdf')).text(), '%PDF');
});

test('a root dot does not make a refused name public', async () => {
  const sent: string[] = [];
  const fetchDocument = publicDocumentFetch({ transport: async (url) => { sent.push(url); return new Response('%PDF'); } });
  for (const url of [
    'https://localhost./a.pdf', 'https://localhost../a.pdf', 'https://api.localhost./a.pdf', 'https://metadata./a', 'https://metadata.google.internal./a',
    'https://instance-data.ec2.internal./a', 'https://service.internal./a.pdf', 'https://printer.local./a.pdf', 'https://intranet./a.pdf', 'https://./a.pdf',
    'https://127.0.0.1./a.pdf', 'https://169.254.169.254./latest',
  ]) await assert.rejects(fetchDocument(url), refusedAs('url-refused'), url);
  assert.deepEqual(sent, []);
  assert.equal(await (await fetchDocument('https://example.com./a.pdf')).text(), '%PDF');
});

test('redirects are followed by hand, each hop checked, up to a limit', async () => {
  const hops: { readonly url: string; readonly redirect: RequestRedirect | undefined }[] = [];
  const redirecting = (target: (hop: number) => string) => publicDocumentFetch({ maxRedirects: 2, transport: async (url, init) => {
    hops.push({ url, redirect: init.redirect });
    const location = target(hops.length);
    return location === '' ? new Response('%PDF-final') : new Response(null, { status: 302, headers: { location } });
  } });
  assert.equal(await (await redirecting((hop) => hop === 1 ? '/moved.pdf' : '')('https://example.com/a.pdf')).text(), '%PDF-final');
  assert.deepEqual(hops, [{ url: 'https://example.com/a.pdf', redirect: 'manual' }, { url: 'https://example.com/moved.pdf', redirect: 'manual' }]);
  hops.length = 0;
  await assert.rejects(redirecting(() => 'https://127.0.0.1/secret')('https://example.com/a.pdf'), refusedAs('url-refused'));
  hops.length = 0;
  await assert.rejects(redirecting((hop) => `https://example.com/${hop}`)('https://example.com/a.pdf'), refusedAs('unreachable'));
  assert.equal(hops.length, 3);
});

test('a document over the size limit or the deadline is refused at its path', async () => {
  const request: CanonicalResponseRequest = { model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'url', url: 'https://example.com/a.pdf' } }] }] };
  const prepare = (fetchDocument: typeof fetch) => prepareDocumentParts(request, { fetchDocument });
  const atPath = (reason: string) => (error: unknown) => refusedAs(reason)(error) && (error as DocumentInputError).data.path === '$.input[0].content[0]';
  await assert.rejects(prepare(publicDocumentFetch({ maxBytes: 8, transport: async () => new Response('%PDF', { headers: { 'content-length': '64' } }) })), atPath('too-large'));
  const streamed = new ReadableStream<Uint8Array>({ start(controller) { for (let chunk = 0; chunk < 4; chunk++) controller.enqueue(new TextEncoder().encode('%PDF-12345')); controller.close(); } });
  await assert.rejects(prepare(publicDocumentFetch({ maxBytes: 16, transport: async () => new Response(streamed) })), atPath('too-large'));
  const slow = publicDocumentFetch({ timeoutMs: 5, transport: (_url, init) => new Promise((_resolve, reject) => {
    const open = setTimeout(() => undefined, 10_000);
    init.signal?.addEventListener('abort', () => { clearTimeout(open); reject(init.signal!.reason); });
  }) });
  await assert.rejects(prepare(slow), atPath('unreachable'));
});

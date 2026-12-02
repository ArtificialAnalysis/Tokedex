import assert from 'node:assert/strict';
import { test } from 'vitest';
import { clientSafeErrorMessage, DocumentInputError, extractRouterErrorData, materializeRouterError } from '@tokedex/core';
import { prepareDocumentParts, withFetchedDocumentPlaceholders } from '@tokedex/core/provider-utils';
import type { CanonicalResponseRequest, InputContentPart } from '@tokedex/core/ir';

const PDF = btoa('%PDF-1.7 synthetic');

function pdf(filename?: string): Extract<InputContentPart, { type: 'input_file' }> {
  return { type: 'input_file', source: { type: 'base64', mediaType: 'application/pdf', data: PDF }, ...(filename === undefined ? {} : { filename }) };
}

function request(input: CanonicalResponseRequest['input'], extra: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest {
  return { model: 'synthetic-model', input, ...extra } as CanonicalResponseRequest;
}


test('preparation fetches a document URL inline as a PDF and refuses what is not one', async () => {
  const url = request([{ type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'paper.pdf', source: { type: 'url', url: 'https://example.com/paper' } }] }]);
  const inline = request([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x' }, pdf()] }]);
  assert.equal(await prepareDocumentParts(inline, { fetchDocument: async () => assert.fail('nothing to fetch') }), inline);
  const prepared = await prepareDocumentParts(url, { fetchDocument: async () => new Response('%PDF-1.5 body', { headers: { 'content-type': 'text/html' } }) });
  assert.deepEqual((prepared.input as readonly { content: readonly InputContentPart[] }[])[0]!.content[0], {
    type: 'input_file', filename: 'paper.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: btoa('%PDF-1.5 body') },
  });
  const refusals: readonly (readonly [() => Promise<Response>, string, number | undefined])[] = [
    [async () => new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }), 'unsupported-type', undefined],
    [async () => new Response('<html></html>', { headers: { 'content-type': 'application/pdf' } }), 'unsupported-type', undefined],
    [async () => new Response('', { headers: { 'content-type': 'application/pdf' } }), 'unsupported-type', undefined],
    [async () => new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }), 'unsupported-type', undefined],
    [async () => new Response('missing', { status: 404 }), 'unreachable', 404],
    [async () => { throw new TypeError('fetch failed'); }, 'unreachable', undefined],
    [async () => new Response('%PDF-1.5 too long'), 'too-large', undefined],
    [async () => new Response('%PDF', { headers: { 'content-length': '999' } }), 'too-large', undefined],
  ];
  for (const [fetchDocument, reason, statusCode] of refusals) {
    await assert.rejects(prepareDocumentParts(url, { fetchDocument, maxDocumentBytes: 16 }), (error: unknown) => {
      assert.ok(error instanceof DocumentInputError);
      assert.deepEqual([error.data.subkind, error.data.reason, error.data.path, error.data.statusCode], ['InvalidDocument', reason, '$.input[0].content[0]', statusCode]);
      return true;
    });
  }
});

function urlFile(url: string, filename?: string): InputContentPart {
  return { type: 'input_file', source: { type: 'url', url }, ...(filename === undefined ? {} : { filename }) };
}


function requestLimitRefusal(unit: 'documents' | 'bytes', maximum: number, path?: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof DocumentInputError);
    assert.deepEqual([error.data.subkind, error.data.reason, error.data.requestLimit], ['InvalidDocument', 'too-large', { unit, maximum }]);
    if (path !== undefined) assert.equal(error.data.path, path);
    assert.equal(clientSafeErrorMessage(error), unit === 'documents'
      ? `this request has more than ${maximum} documents to read; at most ${maximum} are read for one request`
      : `the documents in this request total more than ${maximum} bytes; at most ${maximum} bytes are read for one request`);
    return true;
  };
}

test('a request may have at most maxDocuments documents read, counting every place, and is refused before any read', async () => {
  let fetches = 0;
  const fetchDocument: typeof fetch = async () => { fetches += 1; return new Response('%PDF-1.7 x'); };
  const distinct = Array.from({ length: 17 }, (_, index) => urlFile(`https://example.com/${index}.pdf`));
  await assert.rejects(prepareDocumentParts(request([{ type: 'message', role: 'user', content: distinct }]), { fetchDocument }),
    requestLimitRefusal('documents', 16, '$.input[0].content[16]'));
  const repeated = Array.from({ length: 17 }, () => urlFile('https://example.com/same.pdf'));
  await assert.rejects(prepareDocumentParts(request([{ type: 'message', role: 'user', content: repeated }]), { fetchDocument }), requestLimitRefusal('documents', 16));
  assert.equal(fetches, 0);
  // Inline documents are sent as they are, so only fetched ones count.
  const inline = Array.from({ length: 20 }, () => pdf());
  await prepareDocumentParts(request([{ type: 'message', role: 'user', content: [...inline, ...distinct.slice(0, 16)] }]), { fetchDocument });
  assert.equal(fetches, 16);
});


test('fetched bytes are charged against the request as they stream in, once for each place they are sent', async () => {
  const body = '%PDF-1.7 x';
  const three = request([{ type: 'message', role: 'user', content: Array.from({ length: 3 }, () => urlFile('https://example.com/a.pdf')) }]);
  let fetches = 0;
  const fetchDocument: typeof fetch = async () => { fetches += 1; return new Response(body); };
  await assert.rejects(prepareDocumentParts(three, { fetchDocument, maxTotalDocumentBytes: body.length * 3 - 1 }), requestLimitRefusal('bytes', body.length * 3 - 1, '$.input[0].content[0]'));
  await prepareDocumentParts(three, { fetchDocument, maxTotalDocumentBytes: body.length * 3 });
  assert.equal(fetches, 2);
  // An endless body is cut off once the request's budget is spent, across concurrent reads.
  let cancelled = 0;
  let pulled = 0;
  const endless: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    pull: (controller) => { pulled += 1; controller.enqueue(new TextEncoder().encode('%PDF-1.')); },
    cancel: () => { cancelled += 1; },
  }));
  const two = request([{ type: 'message', role: 'user', content: [urlFile('https://example.com/a.pdf'), urlFile('https://example.com/b.pdf')] }]);
  await assert.rejects(prepareDocumentParts(two, { fetchDocument: endless, maxTotalDocumentBytes: 64 }), requestLimitRefusal('bytes', 64));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(pulled < 20, `${pulled} chunks read`);
  assert.equal(cancelled, 2, 'both reads stop');
  // A declared length over what remains is refused unread.
  let read = false;
  const declared: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({ pull: () => { read = true; } }, { highWaterMark: 0 }), { headers: { 'content-length': '65' } });
  await assert.rejects(prepareDocumentParts(two, { fetchDocument: declared, maxTotalDocumentBytes: 64 }), requestLimitRefusal('bytes', 64));
  assert.equal(read, false);
});

test('every document URL is fetched, in instructions, messages and both tool outputs, and an opaque tool output is left alone', async () => {
  const fetched: string[] = [];
  const fetchDocument: typeof fetch = async (input) => { fetched.push(String(input)); return new Response('%PDF-1.7 x'); };
  const documented = request([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'read' }, urlFile('https://example.com/a.pdf', 'a.pdf')] },
    { type: 'function_call_output', callId: 'call_1', output: [urlFile('https://example.com/b.pdf')] },
    { type: 'custom_tool_call_output', callId: 'call_2', output: [urlFile('https://example.com/c.pdf')] },
    { type: 'function_call_output', callId: 'call_3', output: 'opaque string' },
  ], { instructions: [{ type: 'message', role: 'developer', content: [urlFile('https://example.com/d.pdf')] }] });
  const parts = (value: CanonicalResponseRequest) => [value.instructions, value.input].flatMap((items) => Array.isArray(items) ? items : []).flatMap((item) =>
    item.type === 'message' && Array.isArray(item.content) ? item.content
      : (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output) ? item.output : []);
  const inline = (data: string) => ({ type: 'base64', mediaType: 'application/pdf', data });
  assert.deepEqual(parts(withFetchedDocumentPlaceholders(documented)).filter((part) => part.type === 'input_file').map((part) => part.source), Array(4).fill(inline('')));
  const prepared = await prepareDocumentParts(documented, { fetchDocument });
  assert.deepEqual(fetched.sort(), ['a', 'b', 'c', 'd'].map((name) => `https://example.com/${name}.pdf`));
  assert.deepEqual(parts(prepared).filter((part) => part.type === 'input_file').map((part) => part.source), Array(4).fill(inline(btoa('%PDF-1.7 x'))));
  assert.equal((prepared.input as readonly unknown[])[3], (documented.input as readonly unknown[])[3]);
  const plain = request([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }]);
  assert.equal(withFetchedDocumentPlaceholders(plain), plain);
});

test('documents are fetched four at a time, and the first failure starts no further read and aborts those under way', async () => {
  let running = 0;
  let peak = 0;
  const steady: typeof fetch = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    return new Response('%PDF-1.7 x');
  };
  await prepareDocumentParts(request([{ type: 'message', role: 'user', content: Array.from({ length: 9 }, (_, index) => urlFile(`https://example.com/${index}.pdf`)) }]), { fetchDocument: steady });
  assert.equal(peak, 4);
  const held: AbortSignal[] = [];
  let fail!: (response: Response) => void;
  const holding: typeof fetch = (_input, init) => {
    const signal = init!.signal!;
    held.push(signal);
    return new Promise<Response>((resolve, reject) => {
      if (held.length === 1) fail = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const pending = prepareDocumentParts(request([{ type: 'message', role: 'user', content: Array.from({ length: 8 }, (_, index) => urlFile(`https://example.com/${index}.pdf`)) }]), { fetchDocument: holding });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(held.length, 4);
  fail(new Response('gone', { status: 404 }));
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof DocumentInputError);
    assert.deepEqual([error.data.reason, error.data.path, error.data.statusCode], ['unreachable', '$.input[0].content[0]', 404]);
    return true;
  });
  assert.equal(held.length, 4, 'no read starts after the failure');
  assert.ok(held.every((signal) => signal.aborted));
  // The fetches under way stay out of the error.
  const fetchSignals: AbortSignal[] = [];
  const fetchDocument: typeof fetch = async (input, init) => {
    const signal = init!.signal!;
    fetchSignals.push(signal);
    if (String(input).endsWith('missing.pdf')) return new Response('gone', { status: 404 });
    return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  await assert.rejects(prepareDocumentParts(request([{ type: 'message', role: 'user', content: [urlFile('https://example.com/slow.pdf'), urlFile('https://example.com/missing.pdf')] }]), { fetchDocument }), (error: unknown) => {
    assert.ok(error instanceof DocumentInputError);
    assert.deepEqual([error.data.reason, error.data.path, error.data.statusCode], ['unreachable', '$.input[0].content[1]', 404]);
    return true;
  });
  assert.deepEqual(fetchSignals.map((signal) => signal.aborted), [true, true]);
});


test('a caller abort during a document fetch stays an abort', async () => {
  const controller = new AbortController();
  const url = request([{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'url', url: 'https://example.com/a.pdf' } }] }]);
  const aborted = new DOMException('aborted', 'AbortError');
  await assert.rejects(prepareDocumentParts(url, { signal: controller.signal, fetchDocument: async () => { controller.abort(aborted); throw aborted; } }), (error: unknown) => error === aborted);
});


test('a document input error crosses bundles as typed data and publishes only its own words', () => {
  const error = new DocumentInputError({
    kind: 'DocumentInput', subkind: 'InvalidDocument', reason: 'unreachable', statusCode: 404,
    message: 'https://private.example/secret.pdf answered HTTP 404', path: '$.input[0].content[0]',
  });
  const data = extractRouterErrorData(error);
  assert.deepEqual(data, error.data);
  assert.ok(materializeRouterError(data!) instanceof DocumentInputError);
  assert.equal(clientSafeErrorMessage(error), 'the document at $.input[0].content[0] could not be fetched from its URL (HTTP 404)');
  const forged = new DocumentInputError({ ...error.data, path: '$.input[0]; drop table', statusCode: 9999 });
  assert.equal(clientSafeErrorMessage(forged), 'a document in this request could not be fetched from its URL');
  assert.equal(extractRouterErrorData(Object.assign(new DocumentInputError(error.data), { data: { ...error.data, reason: 'secret' } })), undefined);
  const overBudget = new DocumentInputError({
    kind: 'DocumentInput', subkind: 'InvalidDocument', reason: 'too-large', path: '$.input[0].content[3]', requestLimit: { unit: 'bytes', maximum: 12_000_000 }, message: 'over budget',
  });
  assert.deepEqual(extractRouterErrorData(overBudget), overBudget.data);
  assert.equal(clientSafeErrorMessage(materializeRouterError(extractRouterErrorData(overBudget)!)), 'the documents in this request total more than 12000000 bytes; at most 12000000 bytes are read for one request');
  for (const requestLimit of [{ unit: 'pages', maximum: 3 }, { unit: 'bytes', maximum: -1 }, { unit: 'documents', maximum: 1.5 }, 'bytes']) {
    assert.equal(extractRouterErrorData(Object.assign(new DocumentInputError(overBudget.data), { data: { ...overBudget.data, requestLimit } })), undefined, JSON.stringify(requestLimit));
  }
});

import assert from 'node:assert/strict';
import dns, { type LookupAddress } from 'node:dns';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { createServer as createTcpServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, it, vi } from 'vitest';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { DocumentInputError } from '@tokedex/core';
import { prepareDocumentParts, publicDocumentFetch } from '@tokedex/core/provider-utils';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { sendToPublicAddress } from './document-transport.js';

type LookupCallback = (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void;

/** Every name resolves to these addresses, and the lookups are recorded. */
function resolvingTo(...addresses: readonly string[]): string[] {
  const asked: string[] = [];
  vi.spyOn(dns, 'lookup').mockImplementation(((hostname: string, _options: unknown, callback: LookupCallback) => {
    asked.push(hostname);
    callback(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  }) as unknown as typeof dns.lookup);
  return asked;
}

async function listening<Listener extends Server | http.Server>(server: Listener): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const closed = (server: Server | http.Server) => new Promise<void>((resolve) => {
  if ('closeAllConnections' in server) server.closeAllConnections();
  server.close(() => resolve());
});

const documentRequest = (url: string): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'url', url } }] }] });

afterEach(() => vi.restoreAllMocks());

describe('the connection an attachment URL opens', () => {
  it('never reaches a name that resolves to a non-public address, whichever address it is', async () => {
    let connections = 0;
    const listener = createTcpServer((socket) => { connections += 1; socket.destroy(); });
    const port = await listening(listener);
    try {
      for (const answer of [['127.0.0.1'], ['10.0.0.8'], ['169.254.169.254'], ['::1'], ['::ffff:127.0.0.1'], ['8.8.8.8', '127.0.0.1']]) {
        vi.restoreAllMocks();
        const asked = resolvingTo(...answer);
        await assert.rejects(sendToPublicAddress(`https://docs.example.test:${port}/a.pdf`, { method: 'GET' }), (error: NodeJS.ErrnoException) => {
          assert.equal(error.code, 'EDOCUMENTDESTINATION', answer.join(','));
          return true;
        });
        assert.deepEqual(asked, ['docs.example.test']);
      }
      assert.equal(connections, 0);
    } finally {
      await closed(listener);
    }
  });

  it('reports a refused name as an unreachable document, with the refusal as its cause', async () => {
    resolvingTo('127.0.0.1');
    await assert.rejects(prepareDocumentParts(documentRequest('https://docs.example.test/a.pdf'), { fetchDocument: publicDocumentFetch({ transport: sendToPublicAddress }) }), (error: unknown) => {
      assert.ok(error instanceof DocumentInputError);
      assert.equal(error.data.reason, 'unreachable');
      assert.equal((error.data.cause as NodeJS.ErrnoException).code, 'EDOCUMENTDESTINATION');
      return true;
    });
  });

  it('checks a redirect target again, when it opens that connection', async () => {
    let requests = 0;
    const server = http.createServer((_request, response) => {
      requests += 1;
      response.writeHead(302, { location: 'https://rebound.example.test/secret.pdf' }).end();
    });
    const port = await listening(server);
    vi.spyOn(https, 'request').mockImplementation(((url: string, options: https.RequestOptions, callback: (message: http.IncomingMessage) => void) => {
      if (new URL(url).hostname === 'rebound.example.test') return https.get(url, options, callback);
      return http.request(`http://127.0.0.1:${port}/first`, { ...options, lookup: undefined }, callback);
    }) as unknown as typeof https.request);
    // Only the redirect target is looked up: the first hop is served from the listener above.
    const asked = resolvingTo('10.0.0.8');
    try {
      const fetchDocument = publicDocumentFetch({ transport: sendToPublicAddress });
      await assert.rejects(fetchDocument('https://docs.example.test/a.pdf'), (error: NodeJS.ErrnoException) => {
        assert.equal(error.code, 'EDOCUMENTDESTINATION');
        return true;
      });
      assert.equal(requests, 1);
      assert.deepEqual(asked, ['rebound.example.test']);
    } finally {
      await closed(server);
    }
  });
});

describe('the Response an attachment URL answers with', () => {
  /** A plain-http listener standing in for the document host; TLS and the address check are covered above. */
  async function serving(handler: http.RequestListener) {
    vi.spyOn(https, 'request').mockImplementation(http.request);
    const server = http.createServer(handler);
    const port = await listening(server);
    return { server, url: `http://127.0.0.1:${port}/a.pdf` };
  }

  it('carries the status, repeated headers and bytes, and sends only what it was asked to', async () => {
    let received: http.IncomingHttpHeaders | undefined;
    const { server, url } = await serving((request, response) => {
      received = request.headers;
      response.writeHead(200, [['content-type', 'application/pdf'], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']]);
      response.end('%PDF-bytes');
    });
    try {
      const response = await sendToPublicAddress(url, { method: 'GET', headers: { accept: 'application/pdf' } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      assert.deepEqual(response.headers.getSetCookie(), ['a=1', 'b=2']);
      assert.equal(await response.text(), '%PDF-bytes');
      assert.equal(received?.accept, 'application/pdf');
      assert.equal(received?.['user-agent'], 'tokedex');
      assert.equal(received?.authorization, undefined);
      assert.equal(received?.cookie, undefined);
      assert.equal(received?.['accept-encoding'], undefined);
    } finally {
      await closed(server);
    }
  });

  it('hands a redirect back unfollowed', async () => {
    let requests = 0;
    const { server, url } = await serving((_request, response) => {
      requests += 1;
      response.writeHead(302, { location: '/moved.pdf' }).end();
    });
    try {
      const response = await sendToPublicAddress(url, { method: 'GET' });
      assert.deepEqual([response.status, response.headers.get('location')], [302, '/moved.pdf']);
      await response.body?.cancel();
      assert.equal(requests, 1);
    } finally {
      await closed(server);
    }
  });


  it('rejects rather than hangs when its signal aborts before an answer or partway through the body', async () => {
    const { server, url } = await serving((request, response) => {
      if (request.url === '/silent') return;
      response.writeHead(200, { 'content-type': 'application/pdf' });
      response.write('%PDF-partial');
    });
    try {
      const beforeAnswer = new AbortController();
      const unanswered = sendToPublicAddress(new URL('/silent', url).href, { method: 'GET', signal: beforeAnswer.signal });
      beforeAnswer.abort();
      await assert.rejects(unanswered, { name: 'AbortError' });

      const partway = new AbortController();
      const response = await sendToPublicAddress(url, { method: 'GET', signal: partway.signal });
      const reader = response.body!.getReader();
      assert.ok(!(await reader.read()).done);
      partway.abort();
      await assert.rejects(reader.read());
    } finally {
      await closed(server);
    }
  });

  it('closes the connection when its body is cancelled', async () => {
    let close: (() => void) | undefined;
    const socketClosed = new Promise<void>((resolve) => { close = resolve; });
    const { server, url } = await serving((request, response) => {
      request.socket.on('close', close!);
      response.writeHead(200, { 'content-type': 'application/pdf' });
      response.write('%PDF-partial');
    });
    try {
      const response = await sendToPublicAddress(url, { method: 'GET' });
      await response.body!.cancel();
      await socketClosed;
    } finally {
      await closed(server);
    }
  });

  it('decodes a body a host answers in a content encoding, and drops the headers that described it', async () => {
    const original = Buffer.from('%PDF-bytes');
    const answers: readonly (readonly [string, Buffer])[] = [
      ['gzip', gzipSync(original)],
      ['x-gzip', gzipSync(original)],
      ['GZIP', gzipSync(original)],
      ['deflate', deflateSync(original)],
      ['br', brotliCompressSync(original)],
      ['zstd', zstdCompressSync(original)],
      // Listed in the order they were applied, so the last comes off first.
      ['gzip, br', brotliCompressSync(gzipSync(original))],
      ['identity, gzip', gzipSync(original)],
    ];
    for (const [encoding, bytes] of answers) {
      vi.restoreAllMocks();
      const { server, url } = await serving((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/pdf', 'content-encoding': encoding, 'content-length': bytes.length });
        response.end(bytes);
      });
      try {
        const response = await sendToPublicAddress(url, { method: 'GET' });
        assert.equal(await response.text(), '%PDF-bytes', encoding);
        assert.deepEqual([response.headers.get('content-encoding'), response.headers.get('content-length'), response.headers.get('content-type')], [null, null, 'application/pdf'], encoding);
      } finally {
        await closed(server);
      }
    }
  });

  it('reads a stored-compressed PDF as the PDF it is', async () => {
    const { server, url } = await serving((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/pdf', 'content-encoding': 'gzip' });
      response.end(gzipSync('%PDF-1.4'));
    });
    try {
      const fetchDocument = publicDocumentFetch({ transport: async (_url, init) => await sendToPublicAddress(url, init) });
      const prepared = await prepareDocumentParts(documentRequest('https://docs.example.test/a.pdf'), { fetchDocument });
      assert.deepEqual((prepared.input as unknown as { content: unknown[] }[])[0]!.content[0], {
        type: 'input_file', source: { type: 'base64', mediaType: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64') },
      });
    } finally {
      await closed(server);
    }
  });

  it('leaves a body with no encoding, or only identity, and its length alone', async () => {
    const { server, url } = await serving((_request, response) => {
      response.writeHead(200, { 'content-encoding': 'identity', 'content-length': 10 });
      response.end('%PDF-bytes');
    });
    try {
      const response = await sendToPublicAddress(url, { method: 'GET' });
      assert.equal(response.headers.get('content-length'), '10');
      assert.equal(await response.text(), '%PDF-bytes');
    } finally {
      await closed(server);
    }
  });

  it('refuses a content encoding it cannot read, or too many, and closes the connection', async () => {
    for (const encoding of ['compress', 'constructor', 'gzip, compress', Array.from({ length: 6 }, () => 'gzip').join(', ')]) {
      vi.restoreAllMocks();
      let close: (() => void) | undefined;
      const socketClosed = new Promise<void>((resolve) => { close = resolve; });
      const { server, url } = await serving((request, response) => {
        request.socket.on('close', close!);
        response.writeHead(200, { 'content-encoding': encoding });
        response.write('%PDF-partial');
      });
      try {
        await assert.rejects(sendToPublicAddress(url, { method: 'GET' }), /content encoding/u, encoding);
        await socketClosed;
      } finally {
        await closed(server);
      }
    }
  });

  it('judges a redirect or an error by its status, whatever encoding its body claims', async () => {
    for (const [status, headers] of [[302, { location: '/moved.pdf', 'content-encoding': 'compress' }], [404, { 'content-encoding': 'compress' }]] as const) {
      vi.restoreAllMocks();
      const { server, url } = await serving((_request, response) => {
        response.writeHead(status, headers).end('not read');
      });
      try {
        const response = await sendToPublicAddress(url, { method: 'GET' });
        assert.equal(response.status, status);
        await response.body?.cancel();
      } finally {
        await closed(server);
      }
    }
  });


  it('errors an encoded body when its signal aborts partway, and closes the connection when one is cancelled', async () => {
    const opened: Promise<void>[] = [];
    const { server, url } = await serving((request, response) => {
      opened.push(new Promise((resolve) => { request.socket.on('close', resolve); }));
      response.writeHead(200, { 'content-encoding': 'gzip' });
      response.write(gzipSync('%PDF-partial').subarray(0, 12));
    });
    try {
      const partway = new AbortController();
      const aborted = await sendToPublicAddress(url, { method: 'GET', signal: partway.signal });
      const reading = aborted.arrayBuffer();
      partway.abort();
      await assert.rejects(reading);
      await opened[0];

      const cancelled = await sendToPublicAddress(url, { method: 'GET' });
      await cancelled.body!.cancel();
      await opened[1];
    } finally {
      await closed(server);
    }
  });

  it('holds what a small encoded body expands to under the limit', async () => {
    const expanded = gzipSync(Buffer.alloc(1024 * 1024, 'x'));
    assert.ok(expanded.length < 16 * 1024);
    const { server, url } = await serving((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/pdf', 'content-encoding': 'gzip', 'content-length': expanded.length });
      response.end(expanded);
    });
    try {
      const fetchDocument = publicDocumentFetch({ maxBytes: 16 * 1024, transport: async (_url, init) => await sendToPublicAddress(url, init) });
      await assert.rejects(prepareDocumentParts(documentRequest('https://docs.example.test/a.pdf'), { fetchDocument }), (error: unknown) => {
        assert.ok(error instanceof DocumentInputError);
        assert.equal(error.data.reason, 'too-large');
        return true;
      });
    } finally {
      await closed(server);
    }
  });

});

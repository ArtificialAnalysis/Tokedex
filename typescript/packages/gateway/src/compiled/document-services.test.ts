import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type LookupFunction, type Server } from 'node:net';
import { test } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { DocumentInputError } from '@tokedex/core';
import { DEFAULT_MAX_DOCUMENT_BYTES, prepareDocumentParts, publicDocumentFetch } from '@tokedex/core/provider-utils';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { createCompiledDocumentServices, createDocumentDispatcher } from './document-services.js';

async function listening<Listener extends Server | ReturnType<typeof createHttpServer>>(server: Listener): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const documentRequest = (url: string): CanonicalResponseRequest => ({ model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'url', url } }] }] });

/** The causes under a document error, outermost first. */
function causes(error: DocumentInputError): unknown[] {
  const chain: unknown[] = [];
  for (let next = error.data.cause; next !== undefined && next !== null && chain.length < 8; next = (next as { cause?: unknown }).cause) chain.push(next);
  return chain;
}

test('the document fetch never connects to a private or loopback address', async () => {
  // A listener where the name resolves, so a connection the guard let through would be counted.
  let connections = 0;
  const listener = createTcpServer((socket) => { connections += 1; socket.destroy(); });
  const port = await listening(listener);
  const resolved: string[] = [];
  const services = createCompiledDocumentServices({ resolve: (hostname, _options, callback) => {
    resolved.push(hostname);
    callback(null, [{ address: '127.0.0.1', family: 4 }]);
  } });
  try {
    for (const [url, reason] of [
      [`https://docs.example.com:${port}/a.pdf`, 'unreachable'],
      [`https://127.0.0.1:${port}/a.pdf`, 'url-refused'],
      [`http://docs.example.com:${port}/a.pdf`, 'url-refused'],
    ] as const) {
      await assert.rejects(prepareDocumentParts(documentRequest(url), { fetchDocument: services.documentFetch }), (error: unknown) => {
        assert.ok(error instanceof DocumentInputError);
        assert.deepEqual([error.data.subkind, error.data.reason], ['InvalidDocument', reason], url);
        if (reason === 'unreachable') {
          assert.ok(causes(error).some((cause) => (cause as NodeJS.ErrnoException).code === 'EOPERATORORIGIN'), 'the guarded lookup refused the address');
        }
        return true;
      });
    }
    assert.deepEqual(resolved, ['docs.example.com']);
    assert.equal(connections, 0);
  } finally {
    await services.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

test('a document streamed past the cap with no declared length is too large, not unreachable', async () => {
  // Chunked, so only a count of the bytes that arrive can stop it, and a pool cap would cut the socket first.
  const chunk = Buffer.alloc(1024 * 1024, 0x20);
  const server = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/pdf' });
    let sent = 0;
    const pump = (): void => {
      while (sent <= DEFAULT_MAX_DOCUMENT_BYTES && !response.destroyed) {
        sent += chunk.byteLength;
        if (!response.write(chunk)) return void response.once('drain', pump);
      }
      response.end();
    };
    pump();
  });
  const port = await listening(server);
  const loopback = ((_hostname: string, options: { readonly all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options.all === true) callback(null, [{ address: '127.0.0.1', family: 4 }]);
    else callback(null, '127.0.0.1', 4);
  }) as unknown as LookupFunction;
  const dispatcher = createDocumentDispatcher(loopback);
  // The URL is checked as the https one sent; the test server answers it in plain http.
  const fetchDocument = publicDocumentFetch({
    transport: async (url, init) => await undiciFetch(url.replace(/^https:/u, 'http:'), { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher }) as unknown as Response,
  });
  try {
    const response = await fetchDocument(`https://docs.example.com:${port}/scan.pdf`);
    assert.equal(response.headers.get('content-length'), null, 'sanity: the body is chunked');
    await assert.rejects(response.arrayBuffer(), (error: unknown) => {
      assert.ok(error instanceof DocumentInputError, String(error));
      assert.equal(error.data.reason, 'too-large');
      return true;
    });
  } finally {
    await dispatcher.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

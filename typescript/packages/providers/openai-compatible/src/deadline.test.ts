import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it } from 'vitest';

import { extractRouterErrorData, type ChatRequest } from '@tokedex/core';
import { openAiCompatible } from './index.js';

it('distinguishes real fetch deadlines from caller aborts before headers and during SSE', async () => {
  const closed: Promise<unknown>[] = [];
  let dispatches = 0;
  const server = createServer((request, response) => void (async () => {
    for await (const _chunk of request) { /* consume the request */ }
    dispatches++;
    closed.push(once(response, 'close'));
    if (request.url?.startsWith('/warm/') === true) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: 'warm', model: 'fixture-model', choices: [{ index: 0, message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }] }));
      return;
    }
    if (request.url?.startsWith('/before/') === true) return;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.flushHeaders();
    if (request.url?.startsWith('/text/') === true) {
      response.write(`data: ${JSON.stringify({ id: 'native', model: 'fixture-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] })}\n\n`);
    }
  })());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const provider = (phase: string) => openAiCompatible({ baseUrl: `http://127.0.0.1:${address.port}/${phase}`, apiKey: 'synthetic-key' });
  const request: ChatRequest = { model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }] };
  try {
    await provider('warm').chat(request, { signal: new AbortController().signal });
    for (const cancellation of ['deadline', 'caller'] as const) {
      for (const [phase, streaming] of [['before', false], ['before', true], ['headers', true], ['text', true]] as const) {
        const controller = new AbortController();
        const signal = cancellation === 'deadline' ? AbortSignal.timeout(500) : controller.signal;
        const timer = cancellation === 'caller' ? setTimeout(() => controller.abort(), 500) : undefined;
        const before = dispatches;
        let text = '';
        try {
          await assert.rejects(async () => {
            const client = provider(phase);
            if (streaming) {
              for await (const delta of client.stream!(request, { signal })) text += delta.text ?? '';
            } else await client.chat(request, { signal });
          }, (error: unknown) => {
            const data = extractRouterErrorData(error);
            assert.equal(data?.kind, 'Network');
            assert.equal(data?.subkind, cancellation === 'deadline' ? 'Timeout' : 'Abort', `${cancellation}/${phase}/${streaming}`);
            return true;
          });
          assert.equal(dispatches - before, 1, 'a failed stream must not restart');
          assert.equal(text, phase === 'text' ? 'partial' : '');
          assert.equal(signal.aborted, true);
          if (cancellation === 'deadline') assert.equal((signal.reason as Error).name, 'TimeoutError');
          await closed.at(-1);
        } finally { clearTimeout(timer); }
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
  }
});

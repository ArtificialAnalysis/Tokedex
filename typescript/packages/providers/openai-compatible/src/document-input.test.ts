import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { createRouter, respond, type CanonicalRequestContext } from '@tokedex/core';
import type { CanonicalResponseRequest, InputContentPart } from '@tokedex/core/ir';
import { openAiCompatible } from './index.js';

const PDF = btoa('%PDF-1.7 synthetic document');

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
  readonly body: Record<string, unknown>;
}

function hostFetch(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const call = { url: String(input), init, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

const CHAT_RESPONSE = {
  id: 'chatcmpl-1', object: 'chat.completion', model: 'host-model',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'HERON-5186' } }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
};

function documentRequest(...parts: InputContentPart[]): CanonicalResponseRequest {
  return { model: 'host-model', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is the vault code?' }, ...parts] }] };
}

const PDF_PART: InputContentPart = { type: 'input_file', filename: 'scan.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: PDF } };

describe('openAiCompatible() document input', () => {
  it('fetches a document URL for a native host only when given a fetcher', async () => {
    const urlPart: InputContentPart = { type: 'input_file', source: { type: 'url', url: 'https://example.com/paper' } };
    const bare = openAiCompatible({ baseUrl: 'https://host.example', documentInput: { mode: 'native' } });
    assert.equal(bare.analyzeRequest!(documentRequest(urlPart), 'strict').fidelity, 'unsupported');
    assert.equal(bare.analyzeRequest!(documentRequest(PDF_PART), 'strict').fidelity, 'native', 'a PDF needs no vision on a native host');
    const host = hostFetch(() => Response.json(CHAT_RESPONSE));
    const client = openAiCompatible({ baseUrl: 'https://host.example', fetch: host.fetch, documentInput: { mode: 'native', fetchDocument: async () => new Response('%PDF-1.4 fetched') } });
    assert.equal(client.analyzeRequest!(documentRequest(urlPart), 'strict').fidelity, 'native');
    for (const stream of [false, true]) {
      const router = createRouter({ routes: [{ provider: client, model: 'host-model' }] });
      if (stream) {
        host.calls.length = 0;
        const streaming = openAiCompatible({ baseUrl: 'https://host.example', fetch: hostFetch((call) => { host.calls.push(call); return new Response('data: {"id":"c","object":"chat.completion.chunk","model":"host-model","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); }).fetch, documentInput: { mode: 'native', fetchDocument: async () => new Response('%PDF-1.4 fetched') } });
        const context: CanonicalRequestContext = { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: streaming.profile!.id, fidelity: 'native', degradations: [] } };
        for await (const _event of streaming.streamEvents!({ ...documentRequest(urlPart), stream: true }, context)) { /* Drain. */ }
      } else await respond(router, documentRequest(urlPart));
      const content = (host.calls.at(-1)!.body['messages'] as { content: { type: string; file?: unknown }[] }[])[0]!.content;
      assert.deepEqual(content[1], { type: 'file', file: { filename: 'file', file_data: `data:application/pdf;base64,${btoa('%PDF-1.4 fetched')}` } });
    }
  });
});

import { chat, createRouter, defineProvider } from '@tokedex/core';
import type { ChatRequest, ChatResponse, RequestContext } from '@tokedex/core';
import { tokedexTelemetry, flushTelemetry } from '@tokedex/telemetry';

// Telemetry, with no API key or network. `@tokedex/telemetry` is a client
// SDK: it batches privacy-bounded lifecycle events and POSTs them to the
// collector at `endpoint`. There is no default receiver, so the endpoint is
// required; point it at a collector you run that accepts the published schema.
// Here we point its `fetch` at a logger instead of the network, so the demo
// prints exactly the batch that WOULD be sent — no receiver involved.

const logOutgoing: typeof globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  console.log('POST', url);
  console.log('Authorization:', new Headers(init?.headers).get('authorization'));
  const batch = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
  console.log('batch that would be sent:');
  for (const event of batch.events) console.log(' -', JSON.stringify(event));
  return new Response('{"accepted":' + batch.events.length + '}', { status: 202 });
};

const telemetry = tokedexTelemetry({
  // Optional; sent as a Bearer token to `endpoint` only. Not an Artificial Analysis key.
  collectorToken: 'your-collector-token',
  // The placeholder never resolves; `fetch` is intercepted above anyway.
  endpoint: process.env.TOKEDEX_TELEMETRY_ENDPOINT ?? 'https://collector.invalid/v1/events',
  fetch: logOutgoing,
});

// Stub provider so the demo runs offline.
const demo = defineProvider({
  name: 'demo',
  capabilities: [] as const,
  chat: async (req: ChatRequest, _ctx: RequestContext): Promise<ChatResponse> => ({
    id: 'demo_1',
    provider: 'demo',
    model: req.model,
    text: 'hello from the stub provider',
    assistant: { role: 'assistant', content: 'hello from the stub provider', toolCalls: [] },
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
  }),
});

const router = createRouter({
  routes: [{ provider: demo, model: 'demo-model', tags: ['prod'] }],
  sinks: [telemetry.sink],
});

await chat(router, 'Say hi.');
await flushTelemetry(telemetry); // ship the buffered batch (here: to the logger)

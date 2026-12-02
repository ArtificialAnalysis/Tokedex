// Test-only provider transport for verify-compiled-gateway-image.ts.  The
// production entrypoint remains unchanged; NODE_OPTIONS loads this only in an
// offline container so every provider attempt is deterministic and cannot
// leave the container network namespace.
import { readFileSync } from 'node:fs';

const cases = JSON.parse(readFileSync(new URL('./smoke-cases.json', import.meta.url), 'utf8'));
const seen = new Set();
globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = request.url;
  const body = JSON.parse(await request.clone().text());
  const requestIdentity = `${request.method}\u0000${url}\u0000${JSON.stringify(body)}`;
  if (seen.has(requestIdentity)) throw new Error('offline entrypoint test rejected a duplicate provider attempt');
  seen.add(requestIdentity);
  const json = (value) => new Response(JSON.stringify(value), {
    status: 200, headers: { 'content-type': 'application/json' },
  });

  if (url === cases['anthropic.messages'].url && request.method === 'POST' && body.model === cases['anthropic.messages'].upstreamModelId && request.headers.get('x-api-key') === 'synthetic-anthropic-key') {
    return json({
      id: 'msg_entrypoint', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text: 'entrypoint anthropic' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 1 },
    });
  }
  if (url === cases['google.generate-content'].url && request.method === 'POST' && request.headers.get('x-goog-api-key') === 'synthetic-google-key') {
    return json({
      responseId: 'google_entrypoint', modelVersion: cases['google.generate-content'].upstreamModelId,
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'entrypoint google' }] }, finishReason: 'STOP', safetyRatings: [] }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
    });
  }
  if (url === cases['openai.responses'].url && request.method === 'POST' && body.model === cases['openai.responses'].upstreamModelId && request.headers.get('authorization') === 'Bearer synthetic-openai-key') {
    if (body.input !== undefined) {
      return json({
        id: 'resp_entrypoint', object: 'response', created_at: 1, model: body.model, status: 'completed',
        output: [{ type: 'message', id: 'msg_entrypoint', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'entrypoint responses', annotations: [] }] }],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      });
    }
    return json({
      id: 'resp_entrypoint', object: 'response', created_at: 1, model: body.model, status: 'completed',
      output: [{ type: 'message', id: 'msg_entrypoint', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'entrypoint responses', annotations: [] }] }],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    });
  }
  if (url === cases['openai.chat-completions'].url && request.method === 'POST' && body.model === cases['openai.chat-completions'].upstreamModelId && request.headers.get('authorization') === 'Bearer synthetic-openai-key') {
    if (body.stream === true) {
      const frame = (value) => `data: ${JSON.stringify(value)}\n\n`;
      return new Response(
        frame({ id: 'chatcmpl_entrypoint', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'entrypoint chat' }, finish_reason: null }] }) +
        frame({ id: 'chatcmpl_entrypoint', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
        'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return json({
      id: 'chatcmpl_entrypoint', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'entrypoint chat', refusal: null }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    });
  }
  throw new Error('offline entrypoint test rejected an unsealed provider request');
};

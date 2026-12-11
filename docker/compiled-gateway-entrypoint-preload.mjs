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
  // The Chat smoke may reach OpenAI through Responses too, so either case can arrive here.
  const responses = ['openai.responses', 'openai.chat-completions'].map((protocol) => cases[protocol])
    .find((selected) => selected.providerDialectId === 'openai.responses' && url === selected.url && body.model === selected.upstreamModelId);
  if (responses !== undefined && request.method === 'POST' && request.headers.get('authorization') === 'Bearer synthetic-openai-key') {
    const message = (status, text) => ({ type: 'message', id: 'msg_entrypoint', role: 'assistant', status, content: text === undefined ? [] : [{ type: 'output_text', text, annotations: [] }] });
    const response = (status, output, usage) => ({ id: 'resp_entrypoint', object: 'response', created_at: 1, model: body.model, status, output, usage });
    if (body.stream === true) {
      const part = { type: 'output_text', text: 'entrypoint responses', annotations: [] };
      const at = { output_index: 0, item_id: 'msg_entrypoint', content_index: 0 };
      const events = [
        { type: 'response.created', response: response('in_progress', [], null) },
        { type: 'response.output_item.added', output_index: 0, item: message('in_progress') },
        { ...at, type: 'response.content_part.added', part: { ...part, text: '' } },
        { ...at, type: 'response.output_text.delta', delta: part.text, logprobs: [] },
        { ...at, type: 'response.output_text.done', text: part.text, logprobs: [] },
        { ...at, type: 'response.content_part.done', part },
        { type: 'response.output_item.done', output_index: 0, item: message('completed', part.text) },
        { type: 'response.completed', response: response('completed', [message('completed', part.text)], { input_tokens: 2, output_tokens: 1, total_tokens: 3 }) },
      ];
      return new Response(
        events.map((event, index) => `event: ${event.type}\ndata: ${JSON.stringify({ response_id: 'resp_entrypoint', ...event, sequence_number: index })}\n\n`).join(''),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return json(response('completed', [message('completed', 'entrypoint responses')], { input_tokens: 2, output_tokens: 1, total_tokens: 3 }));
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

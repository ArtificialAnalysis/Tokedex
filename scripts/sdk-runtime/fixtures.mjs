import { crc32 } from 'node:zlib';

const frame = (data, event) => `${event === undefined ? '' : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`;

/** One AWS event-stream message with string headers, as the Smithy spec lays it out. */
function awsEventFrame(headers, payload) {
  const parts = [];
  for (const [name, value] of Object.entries(headers)) {
    const n = Buffer.from(name), v = Buffer.from(value);
    parts.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const total = 12 + parts.length + payload.length + 4;
  const out = Buffer.alloc(total);
  out.writeUInt32BE(total, 0);
  out.writeUInt32BE(parts.length, 4);
  out.writeUInt32BE(crc32(out.subarray(0, 8)), 8);
  Buffer.from(parts).copy(out, 12);
  payload.copy(out, 12 + parts.length);
  out.writeUInt32BE(crc32(out.subarray(0, total - 4)), total - 4);
  return out;
}

/** Messages events framed as Bedrock's InvokeModelWithResponseStream answers them: each a base64 chunk in an event-stream message. */
export function awsEventStream(events) {
  return Buffer.concat(events.map((event) => awsEventFrame({ ':event-type': 'chunk', ':content-type': 'application/json', ':message-type': 'event' },
    Buffer.from(JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') })))));
}

/** Converse events, `[type, payload]` pairs, framed as Bedrock's ConverseStream answers them. */
export function converseEventStream(events) {
  return Buffer.concat(events.map(([type, payload]) => awsEventFrame({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, Buffer.from(JSON.stringify(payload)))));
}

export function nativeFixture(cell, streamed, text = 'ready λ') {
  const model = cell.upstreamModelId;
  switch (cell.dialect) {
    case 'openai.chat-completions': {
      const base = { id: 'upstream-fixture', created: 1, model };
      return streamed ? { text: [
        frame({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] }),
        frame({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        frame({ ...base, object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
        'data: [DONE]\n\n',
      ].join('') } : { json: { ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } };
    }
    case 'openai.responses': {
      const message = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
      const response = { object: 'response', id: 'resp_fixture', created_at: 1, model, status: 'completed', output: [message], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } };
      const event = (data) => frame({ response_id: response.id, ...data }, data.type);
      return streamed ? { text: [
        event({ type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [], usage: null } }),
        event({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...message, status: 'in_progress', content: [] } }),
        event({ type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: message.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }),
        event({ type: 'response.output_text.delta', sequence_number: 3, output_index: 0, item_id: message.id, content_index: 0, delta: text, logprobs: [] }),
        event({ type: 'response.output_text.done', sequence_number: 4, output_index: 0, item_id: message.id, content_index: 0, text, logprobs: [] }),
        event({ type: 'response.content_part.done', sequence_number: 5, output_index: 0, item_id: message.id, content_index: 0, part: message.content[0] }),
        event({ type: 'response.output_item.done', sequence_number: 6, output_index: 0, item: message }),
        event({ type: 'response.completed', sequence_number: 7, response }),
      ].join('') } : { json: response };
    }
    case 'anthropic.messages': {
      const response = { id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } };
      if (streamed && cell.nativeTransport?.messagesEnvelope?.streamFraming === 'aws-event-stream') return { headers: { 'content-type': 'application/vnd.amazon.eventstream' }, base64: awsEventStream([
        { type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]).toString('base64') };
      return streamed ? { text: [
        frame({ type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }, 'message_start'),
        frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
        frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, 'content_block_delta'),
        frame({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
        frame({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }, 'message_delta'),
        frame({ type: 'message_stop' }, 'message_stop'),
      ].join('') } : { json: response };
    }
    case 'google.generate-content': {
      const response = { responseId: 'google_fixture', modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } };
      return streamed ? { text: frame(response) } : { json: response };
    }
    case 'cohere.chat': {
      const usage = { tokens: { input_tokens: 3, output_tokens: 2 } };
      return streamed ? { text: [
        { type: 'message-start', id: 'cohere_fixture', delta: { message: { role: 'assistant' } } },
        { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } },
        { type: 'content-delta', index: 0, delta: { message: { content: { text } } } },
        { type: 'content-end', index: 0 },
        { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage } },
      ].map((event) => frame(event, event.type)).join('') } : { json: { id: 'cohere_fixture', finish_reason: 'COMPLETE', message: { role: 'assistant', content: [{ type: 'text', text }] }, usage } };
    }
    case 'bedrock.converse': {
      const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
      const metrics = { latencyMs: 1 };
      return streamed ? { headers: { 'content-type': 'application/vnd.amazon.eventstream' }, base64: converseEventStream([
        ['messageStart', { role: 'assistant' }],
        ['contentBlockDelta', { contentBlockIndex: 0, delta: { text } }],
        ['contentBlockStop', { contentBlockIndex: 0 }],
        ['messageStop', { stopReason: 'end_turn' }],
        ['metadata', { usage, metrics }],
      ]).toString('base64') } : { json: { output: { message: { role: 'assistant', content: [{ text }] } }, stopReason: 'end_turn', usage, metrics } };
    }
    default: throw new Error(`unhandled reviewed provider dialect ${cell.dialect}`);
  }
}

export function responseText(result) {
  return result.output?.flatMap((item) => item.type === 'message' && Array.isArray(item.content)
    ? item.content.filter((part) => part.type === 'output_text').map((part) => part.text) : []).join('') ?? result.text ?? '';
}

export function streamText(events) {
  return events.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta).join('');
}

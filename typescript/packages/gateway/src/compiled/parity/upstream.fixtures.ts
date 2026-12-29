// Recorded provider answers and native client requests the parity cases are
// built from: one text or tool answer per provider protocol, buffered or SSE.

/** The SDK resource and gateway route family of each generation client dialect. */
export const nativeResources: Record<string, string> = {
  'openai.responses': 'responses', 'anthropic.messages': 'messages', 'openai.chat-completions': 'chat.completions',
};

/** One SSE record, named for Responses and Messages events. */
export const frame = (data: unknown, event?: string): string => `${event === undefined ? '' : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`;

/** A JSON or SSE answer of `cell.dialect` saying `text`, with token usage. */
export function nativeFixture(cell: { readonly dialect: string; readonly upstreamModelId: string; readonly streamsTextWithoutLogprobs?: true; readonly streamsMessageStartWithoutStopFields?: true }, streamed: boolean, text = 'ready λ'): any {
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
      const event = (data: { type: string } & Record<string, unknown>) => frame({ response_id: response.id, ...data }, data.type);
      // A host that streams text without logprobs omits the field OpenAI always sends.
      const logprobs = cell.streamsTextWithoutLogprobs === true ? {} : { logprobs: [] };
      return streamed ? { text: [
        event({ type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [], usage: null } }),
        event({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...message, status: 'in_progress', content: [] } }),
        event({ type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: message.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }),
        event({ type: 'response.output_text.delta', sequence_number: 3, output_index: 0, item_id: message.id, content_index: 0, delta: text, ...logprobs }),
        event({ type: 'response.output_text.done', sequence_number: 4, output_index: 0, item_id: message.id, content_index: 0, text, ...logprobs }),
        event({ type: 'response.content_part.done', sequence_number: 5, output_index: 0, item_id: message.id, content_index: 0, part: message.content[0] }),
        event({ type: 'response.output_item.done', sequence_number: 6, output_index: 0, item: message }),
        event({ type: 'response.completed', sequence_number: 7, response }),
      ].join('') } : { json: response };
    }
    case 'anthropic.messages': {
      const response = { id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } };
      const { stop_reason: _reason, stop_sequence: _sequence, ...withoutStop } = response;
      const start = cell.streamsMessageStartWithoutStopFields === true ? withoutStop : { ...response, stop_reason: null };
      return streamed ? { text: [
        frame({ type: 'message_start', message: { ...start, content: [], usage: { input_tokens: 3, output_tokens: 0 } } }, 'message_start'),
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
      ].map((event) => frame(event, event.type)).join('') }
        : { json: { id: 'cohere_fixture', finish_reason: 'COMPLETE', message: { role: 'assistant', content: [{ type: 'text', text }] }, usage } };
    }
    // Converse streams binary frames, so only its buffered answer is here.
    case 'bedrock.converse': return { json: { output: { message: { role: 'assistant', content: [{ text }] } }, stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, metrics: { latencyMs: 1 } } };
    default: throw new Error(`unhandled reviewed provider dialect ${cell.dialect}`);
  }
}

const namedFrame = (event: any, named = false): string => `${named ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`;

/** Native tool responses use the same call identity and arguments on every upstream dialect. */
export function nativeToolFixture(cell: { readonly dialect: string; readonly upstreamModelId: string }, streaming: boolean, args = '{"key":"value"}'): any {
  const fixture = nativeFixture(cell, false);
  const body = fixture.json;
  if (cell.dialect === 'openai.responses') {
    const item = { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'lookup', arguments: args, status: 'completed' };
    body.output = [item];
    if (!streaming) return fixture;
    return { text: [
      { type: 'response.created', sequence_number: 0, response: { ...body, status: 'in_progress', output: [], usage: null } },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: item.id, delta: args },
      { type: 'response.function_call_arguments.done', sequence_number: 3, output_index: 0, item_id: item.id, name: 'lookup', arguments: args },
      { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item },
      { type: 'response.completed', sequence_number: 5, response: body },
    ].map((event) => namedFrame(event, true)).join('') };
  }
  if (cell.dialect === 'openai.chat-completions') {
    const call = { id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: args } };
    body.choices = [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }];
    if (!streaming) return fixture;
    const base = { id: body.id, object: 'chat.completion.chunk', created: body.created, model: body.model };
    return { text: namedFrame({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...call }] }, finish_reason: null }] })
      + namedFrame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
      + namedFrame({ ...base, choices: [], usage: body.usage }) + 'data: [DONE]\n\n' };
  }
  if (cell.dialect === 'anthropic.messages') {
    const block = { type: 'tool_use', id: 'call_fixture', name: 'lookup', input: JSON.parse(args) };
    body.content = [block]; body.stop_reason = 'tool_use';
    if (!streaming) return fixture;
    return { text: [
      { type: 'message_start', message: { ...body, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { ...block, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: args } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ].map((event) => namedFrame(event, true)).join('') };
  }
  body.candidates[0].content.parts = [{ functionCall: { id: 'call_fixture', name: 'lookup', args: JSON.parse(args) }, thoughtSignature: 'U0lHTkVE' }];
  return streaming ? { text: namedFrame(body) } : fixture;
}

/** The minimal native request of `cell`'s client dialect, optionally declaring the `lookup` tool. */
export function nativeRequest(cell: { readonly clientDialect: string; readonly model: string }, streaming: boolean, tools = false): any {
  const input: any = cell.clientDialect === 'openai.responses'
    ? { model: cell.model, input: 'Reply ready.', store: false, max_output_tokens: 64 }
    : { model: cell.model, messages: [{ role: 'user', content: 'Reply ready.' }],
      ...(cell.clientDialect === 'anthropic.messages' ? { max_tokens: 64 } : { max_completion_tokens: 64,
        ...(streaming ? { stream_options: { include_usage: true } } : {}) }) };
  if (tools) {
    const schema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
    input.tools = cell.clientDialect === 'openai.responses' ? [{ type: 'function', name: 'lookup', parameters: schema }]
      : cell.clientDialect === 'anthropic.messages' ? [{ name: 'lookup', input_schema: schema }]
        : [{ type: 'function', function: { name: 'lookup', parameters: schema } }];
  }
  return input;
}

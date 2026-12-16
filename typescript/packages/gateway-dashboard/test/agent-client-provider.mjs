// A loopback stand-in for the gateway that speaks the three client APIs the
// dashboard's agent setups call: OpenAI Chat Completions, OpenAI Responses and
// Anthropic Messages, streamed or not. It records every request and answers
// a request that offers the agent's shell tool with a call to it, a request
// that carries that call's output with the final answer, and any other request
// (a session title, a summary) with plain text.
import { createServer } from 'node:http';
import { declaredResponsesTools } from '../../../integration/endpoint/clients/codex-code-mode.ts';

export const FINAL_ANSWER = 'gateway-ok';

const API_PATHS = { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages' };

/** The client API a request path belongs to, or undefined. */
export function pathApi(pathname) {
  return Object.keys(API_PATHS).find((api) => API_PATHS[api] === pathname);
}

function toolName(tool) {
  return tool?.name ?? tool?.function?.name;
}

/** The names of the tools a request offers. */
export function offeredTools(body) {
  return (Array.isArray(body.tools) ? body.tools : []).map(toolName).filter((name) => typeof name === 'string');
}

/** The tool results a request carries back, per API, serialized. */
export function toolResults(api, body) {
  if (api === 'chat') return (body.messages ?? []).filter((message) => message.role === 'tool').map((message) => JSON.stringify(message.content));
  if (api === 'responses') {
    return (Array.isArray(body.input) ? body.input : []).filter((item) => item.type === 'function_call_output' || item.type === 'custom_tool_call_output').map((item) => JSON.stringify(item.output));
  }
  return (body.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block) => block.type === 'tool_result').map((block) => JSON.stringify(block.content));
}

/** The thinking effort a request asks for, per API. */
export function requestedEffort(api, body) {
  if (api === 'chat') return body.reasoning_effort;
  if (api === 'responses') return body.reasoning?.effort;
  return body.output_config?.effort;
}

/** The output cap a request asks for, in its API's own field, if any. */
export function requestedOutputCap(api, body) {
  if (api === 'chat') return body.max_completion_tokens ?? body.max_tokens;
  if (api === 'responses') return body.max_output_tokens;
  return body.max_tokens;
}

const usage = {
  chat: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } },
  responses: { input_tokens: 20, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 30 },
  messages: { input_tokens: 20, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
};

/** A reply of text or one tool call, in the API's own non-streamed shape and as its stream events. */
export function agentProviderReply(api, model, { text, call, chatUsageDetails }) {
  if (api === 'chat') {
    const chatUsage = { ...usage.chat, ...chatUsageDetails };
    const message = call === undefined
      ? { role: 'assistant', content: text }
      : { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] };
    const finish = call === undefined ? 'stop' : 'tool_calls';
    const base = { id: 'chatcmpl_fixture', created: 1, model };
    const delta = call === undefined
      ? { role: 'assistant', content: text }
      : { role: 'assistant', content: null, tool_calls: [{ index: 0, ...message.tool_calls[0] }] };
    return {
      body: { ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage: chatUsage },
      events: [
        { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] },
        { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        { ...base, object: 'chat.completion.chunk', choices: [], usage: chatUsage },
      ].map((data) => ({ data })),
      done: true,
    };
  }
  if (api === 'responses') {
    const item = call === undefined
      ? { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
      : { id: 'fc_fixture', type: 'function_call', call_id: 'call_fixture', name: call.name, arguments: JSON.stringify(call.arguments), status: 'completed' };
    const response = { id: 'resp_fixture', object: 'response', created_at: 1, model, status: 'completed', output: [item], usage: usage.responses };
    const added = call === undefined ? { ...item, status: 'in_progress', content: [] } : { ...item, status: 'in_progress', arguments: '' };
    const fields = { output_index: 0, item_id: item.id };
    const body = call === undefined
      ? [
          { type: 'response.content_part.added', ...fields, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
          { type: 'response.output_text.delta', ...fields, content_index: 0, delta: text, logprobs: [] },
          { type: 'response.output_text.done', ...fields, content_index: 0, text, logprobs: [] },
          { type: 'response.content_part.done', ...fields, content_index: 0, part: item.content[0] },
        ]
      : [
          { type: 'response.function_call_arguments.delta', ...fields, delta: item.arguments },
          { type: 'response.function_call_arguments.done', ...fields, arguments: item.arguments },
        ];
    const events = [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.in_progress', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: added },
      ...body,
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ];
    return { body: response, events: events.map((data, index) => ({ event: data.type, data: { ...data, sequence_number: index } })) };
  }
  const content = call === undefined ? { type: 'text', text } : { type: 'tool_use', id: 'toolu_fixture', name: call.name, input: call.arguments };
  const stop = call === undefined ? 'end_turn' : 'tool_use';
  const message = { id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [content], stop_reason: stop, stop_sequence: null, usage: usage.messages };
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage.messages, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: call === undefined ? { type: 'text', text: '' } : { ...content, input: {} } },
    { type: 'content_block_delta', index: 0, delta: call === undefined ? { type: 'text_delta', text } : { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.messages.output_tokens } },
    { type: 'message_stop' },
  ];
  return { body: message, events: events.map((data) => ({ event: data.type, data })) };
}

/**
 * Start the provider. `shellCall(command)` is the call to the agent's shell
 * tool; `finishCall`, when the agent ends a task with a tool of its own rather
 * than text, is that call. `onBudgetExhausted` runs once a client sends more
 * than `budget` model requests, which only a client stuck in a loop does.
 */
export async function startAgentProvider({ model, command, marker, shellCall, finishCall, answerFromResults, recordedReply, chatUsageDetails, budget = 30, onBudgetExhausted }) {
  const requests = [];
  const errors = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      const url = new URL(request.url, 'http://fixture.invalid');
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model', created: 1, owned_by: 'tokedex' }] }));
        return;
      }
      const body = JSON.parse(text || '{}');
      if (url.pathname.endsWith('/v1/messages/count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":20}');
        return;
      }
      const path = url.pathname.replace(/^\/_upstream\/[^/]+/u, '');
      const native = request.headers['x-replay-dialect'];
      const api = ({'openai.chat-completions': 'chat', 'openai.responses': 'responses', 'anthropic.messages': 'messages', 'google.generate-content': 'google'})[native] ?? pathApi(path) ?? (answerFromResults && path.endsWith('/chat/completions') ? 'chat' : undefined);
      requests.push({ api, pathname: url.pathname, headers: request.headers, body });
      if (api === undefined) throw new Error(`unexpected request ${request.method} ${url.pathname}`);
      if (requests.length > budget) {
        onBudgetExhausted?.();
        throw new Error(`more than ${budget} model requests`);
      }
      const tools = api === 'google' ? (body.tools ?? []).flatMap(tool => (tool.functionDeclarations ?? tool.function_declarations ?? []).map(decl => decl.name)) : api === 'responses' ? declaredResponsesTools(body) : offeredTools(body);
      const results = api === 'google' ? (body.contents ?? []).flatMap(item => (item.parts ?? []).flatMap(part => part.functionResponse ? [JSON.stringify(part.functionResponse.response)] : [])) : toolResults(api, body);
      const final = answerFromResults
        ? await answerFromResults(results)
        : results.some((result) => result.includes(marker)) ? FINAL_ANSWER : undefined;
      const finish = typeof finishCall === 'function' ? finishCall(final) : finishCall;
      const shell = shellCall(command, tools);
      const call = final !== undefined
        ? (finish !== undefined && tools.includes(finish.name) ? finish : undefined)
        : (tools.includes(shell.name) ? shell : undefined);
      if (recordedReply) {
        const served = await recordedReply(api, body, call, final ?? 'Fixture title', request.headers);
        if (body.stream || path.includes(':streamGenerateContent') || path.endsWith('/invoke-with-response-stream')) response.writeHead(200, { 'content-type': 'text/event-stream' }).end(served.stream);
        else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(served.body));
        return;
      }
      const answer = agentProviderReply(api, body.model ?? model, { text: final ?? 'Fixture title', call, chatUsageDetails });
      if (body.stream === true) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(answer.events.map(({ event, data }) => `${event === undefined ? '' : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`).join('')
          + (answer.done ? 'data: [DONE]\n\n' : ''));
      } else {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
      }
    } catch (error) {
      errors.push(error.message);
      response.writeHead(422, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { type: 'invalid_request_error', message: error.message } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    errors,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

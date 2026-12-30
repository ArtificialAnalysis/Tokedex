import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';
import { eventually, upstream } from '../../engine/src/serving/stream-lifecycle.fixtures.js';
import { emptyAuthority } from './empty-authority.fixtures.js';
import { Router, type RouterServerModel } from './index.js';

const fixture = JSON.parse(await readFile(new URL('../../../../conformance/sdk-runtime/custom-endpoints.v1.json', import.meta.url), 'utf8'));
const authority = emptyAuthority();
type NativeProtocol = RouterServerModel['protocol'];

function subject(protocol: NativeProtocol, usage?: Record<string, unknown>) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const router = new Router({ authority, customModels: [{
    model: 'fixture-native', baseUrl: 'https://fixture.invalid/prefix', upstreamModel: 'fixture-upstream',
    ...(protocol === 'anthropic.messages' ? { protocol, messages: { apiVersion: '2023-06-01', maxOutputTokens: 127 } } : { protocol }),
  }], fetch: async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push({ url: String(url), body });
    const reply = fixture.responses[protocol][body['stream'] ? 'streamed' : 'buffered'];
    return new Response(reply.text ?? JSON.stringify(usage === undefined ? reply.json : { ...reply.json, usage }), { headers: { 'content-type': reply.text ? 'text/event-stream' : 'application/json' } });
  } });
  return { router, sent };
}

test('native resources preserve gateway wire field names and model identity', async () => {
  const chat = subject('openai.chat-completions');
  const completion = await chat.router.chat.completions.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], max_completion_tokens: 64 });
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.model, 'fixture-native');
  assert.equal(completion.choices[0]?.message.content, 'fixture reply');
  assert.equal(chat.sent[0]?.body['max_completion_tokens'], 64);
  assert.ok(!('maxOutputTokens' in chat.sent[0].body));

  const responses = subject('openai.responses');
  const response = await responses.router.responses.create({ model: 'fixture-native', input: 'hello', max_output_tokens: 64, store: false });
  assert.equal(response.object, 'response');
  assert.equal(response.model, 'fixture-native');
  assert.equal(response.usage?.input_tokens, 3);
  assert.equal(responses.sent[0]?.body['max_output_tokens'], 64);
  assert.ok(!('createdAt' in response));
  for (const message of [{ role: 'user' as const }, { role: 'user' as const, content: null }, { role: 'user' as const, content: [] }]) {
    const empty = await responses.router.responses.create({ model: 'fixture-native', input: [message], store: false });
    assert.deepEqual(responses.sent.at(-1)?.body['input'], [{ type: 'message', role: 'user', content: [] }]);
    assert.ok(empty.output.every((item) => item.type !== 'message' || Array.isArray(item.content)));
  }

  const messages = subject('anthropic.messages');
  const message = await messages.router.messages.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 });
  assert.equal(message.type, 'message');
  assert.equal(message.model, 'fixture-native');
  const block = message.content[0];
  assert.equal(block?.type === 'text' ? block.text : undefined, 'fixture reply');
  assert.equal(message.usage.input_tokens, 3);
  assert.equal(messages.sent[0]?.body['max_tokens'], 64);
});

test('native create stream overload and explicit stream yield protocol events', async () => {
  const chat = subject('openai.chat-completions');
  const chunks = [];
  for await (const chunk of await chat.router.chat.completions.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], stream: true })) chunks.push(chunk);
  assert.equal(chunks.map((chunk) => chunk.choices[0]?.delta.content ?? '').join(''), 'fixture reply');
  assert.ok(chunks.every((chunk) => chunk.object === 'chat.completion.chunk'));

  const responses = subject('openai.responses');
  const events = [];
  for await (const event of responses.router.responses.stream({ model: 'fixture-native', input: 'hello', store: false })) events.push(event);
  const delta = events.find((event) => event.type === 'response.output_text.delta');
  assert.equal(delta?.type === 'response.output_text.delta' ? delta.delta : undefined, 'fixture reply');
  assert.ok(events.some((event) => event.type === 'response.completed'));
  assert.ok(events.every((event) => 'sequence_number' in event));

  const messages = subject('anthropic.messages');
  const blocks = [];
  for await (const event of await messages.router.messages.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], max_tokens: 64, stream: true })) blocks.push(event);
  assert.equal(blocks[0]?.type, 'message_start');
  assert.equal(blocks.at(-1)?.type, 'message_stop');
  assert.equal(blocks.filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta').map((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta' ? event.delta.text : '').join(''), 'fixture reply');
});

test('Chat streams let callers append to the first arguments string of each parallel call', async () => {
  const chunk = (delta: object, finish_reason: string | null = null) => ({
    id: 'completion', object: 'chat.completion.chunk', created: 1, model: 'fixture-native',
    choices: [{ index: 0, delta, finish_reason }],
  });
  const frames = [
    chunk({ role: 'assistant', tool_calls: [
      { index: 0, id: 'first', type: 'function', function: { name: 'weather', arguments: '' } },
      { index: 1, id: 'second', type: 'function', function: { name: 'weather', arguments: '{"city":' } },
    ] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: '"London"}' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }),
    chunk({}, 'tool_calls'),
  ];
  const router = new Router({
    authority, customModels: [{ model: 'fixture-native', baseUrl: 'https://fixture.invalid', protocol: 'openai.chat-completions' }],
    fetch: async () => new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }),
  });
  const calls = [];
  for await (const chunk of router.chat.completions.stream({
    model: 'fixture-native', messages: [{ role: 'user', content: 'Weather in Paris and London?' }],
    tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
  })) calls.push(...chunk.choices[0]?.delta.tool_calls ?? []);

  assert.deepEqual(calls[0], { index: 0, id: 'first', type: 'function', function: { name: 'weather', arguments: '' } });
  const assembled: string[] = [];
  for (const call of calls) {
    const fragment = call.function?.arguments;
    assert.ok(fragment !== undefined);
    if (call.id !== undefined) assembled[call.index] = fragment;
    else assembled[call.index] += fragment;
  }
  assert.deepEqual(assembled.map((args) => JSON.parse(args)), [{ city: 'Paris' }, { city: 'London' }]);
});

test('native resources consume general task metadata and refuse other task declarations', async () => {
  const chat = subject('openai.chat-completions');
  const responses = subject('openai.responses');
  const messages = subject('anthropic.messages');
  const invoke = (task_type: 'general') => [
    () => chat.router.chat.completions.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], task_type }),
    () => responses.router.responses.create({ model: 'fixture-native', input: 'hello', store: false, task_type }),
    () => messages.router.messages.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], max_tokens: 64, task_type, tool_choice: { type: 'none', disable_parallel_tool_use: false } }),
    () => messages.router.messages.countTokens({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], task_type }),
  ];
  for (const call of invoke('general')) await call();
  const subjects = [chat, responses, messages];
  for (const subject of subjects) assert.ok(subject.sent.every(({ body }) => !('task_type' in body)));
  const dispatches = subjects.map(({ sent }) => sent.length);
  for (const value of ['specialized', null, 42]) {
    for (const call of invoke(value as 'general')) await assert.rejects(call, /compiled router task_type/);
  }
  assert.deepEqual(subjects.map(({ sent }) => sent.length), dispatches, 'invalid metadata never dispatches');
  for await (const _event of responses.router.responses.stream({ model: 'fixture-native', input: 'hello', store: false, task_type: 'general' })) { /* Drain the native stream. */ }
  assert.ok(!('task_type' in responses.sent[1]!.body));
});


test('native Responses continuation and Messages headers use gateway admission', async () => {
  const responses = subject('openai.responses');
  const first = await responses.router.responses.create({ model: 'fixture-native', input: 'hello' });
  await responses.router.responses.create({ model: 'fixture-native', input: 'next', previous_response_id: first.id });
  const history = responses.sent[1]?.body['input'] as { role: string }[];
  assert.deepEqual(history.map((item) => item.role), ['user', 'assistant', 'user']);
  const messages = subject('anthropic.messages');
  await assert.rejects(messages.router.messages.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 }, { headers: { 'anthropic-version': 'not-installed' } }), /version/);
  assert.equal(messages.sent.length, 0);
});



for (const protocol of ['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const) {
  test(`native ${protocol} stream releases transport when iteration ends early`, async () => {
    let cancelled = false;
    const router = new Router({ authority, customModels: [{ model: 'fixture-native', baseUrl: 'https://fixture.invalid', ...(protocol === 'anthropic.messages' ? { protocol, messages: { apiVersion: '2023-06-01', maxOutputTokens: 127 } } : { protocol }) }], fetch: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(fixture.responses[protocol].streamed.text)); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream' } }) });
    const stream = protocol === 'openai.responses' ? router.responses.stream({ model: 'fixture-native', input: 'hello', store: false })
      : protocol === 'anthropic.messages' ? router.messages.stream({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 })
      : router.chat.completions.stream({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }] });
    for await (const _event of stream) break;
    assert.equal(cancelled, true);
  });
}


async function nativeStream(
  router: Router,
  protocol: NativeProtocol,
  delivery: 'stream' | 'create',
  signal?: AbortSignal,
): Promise<AsyncIterable<unknown>> {
  const options = signal === undefined ? {} : { signal };
  switch (protocol) {
    case 'openai.chat-completions': {
      const input = { model: 'fixture-native', messages: [{ role: 'user' as const, content: 'hello' }] };
      return delivery === 'stream' ? router.chat.completions.stream(input, options) : router.chat.completions.create({ ...input, stream: true }, options);
    }
    case 'openai.responses': {
      const input = { model: 'fixture-native', input: 'hello', store: false };
      return delivery === 'stream' ? router.responses.stream(input, options) : router.responses.create({ ...input, stream: true }, options);
    }
    case 'anthropic.messages': {
      const input = { model: 'fixture-native', messages: [{ role: 'user' as const, content: 'hello' }], max_tokens: 64 };
      return delivery === 'stream' ? router.messages.stream(input, options) : router.messages.create({ ...input, stream: true }, options);
    }
  }
}

for (const protocol of ['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const) {
  for (const delivery of ['stream', 'create'] as const) {
    for (const cancellation of ['return-owned', 'return-with-caller-signal', 'caller-abort'] as const) {
      test(`native ${protocol} ${delivery} releases a pending first read on ${cancellation}`, async () => {
        let body: ReadableStreamDefaultController<Uint8Array> | undefined;
        const server = upstream(() => new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }));
        const customModel: RouterServerModel = {
          model: 'fixture-native', baseUrl: 'https://fixture.invalid',
          ...(protocol === 'anthropic.messages' ? { protocol, messages: { apiVersion: '2023-06-01', maxOutputTokens: 127 } } : { protocol }),
        };
        const router = new Router({ authority, customModels: [customModel], fetch: server.fetch });
        const caller = new AbortController();
        const stream = await nativeStream(router, protocol, delivery, cancellation === 'return-owned' ? undefined : caller.signal);
        // Observe the actual public iterator: another mapping generator would queue return itself.
        const iterator = stream[Symbol.asyncIterator]();
        let readSettled = false;
        const pending = iterator.next().catch(() => undefined).finally(() => { readSettled = true; });
        let returned: Promise<unknown> | undefined;
        let returnSettled = false;
        try {
          await eventually(() => server.sent.length === 1, 'the native stream dispatched its request');
          assert.equal(readSettled, false, 'the first public read remains pending without an upstream frame');
          assert.equal(server.cancelled(), 0);
          if (cancellation === 'caller-abort') {
            caller.abort();
            await eventually(() => readSettled && server.cancelled() === 1, 'caller abort releases the pending read without iterator return');
          }
          assert.ok(iterator.return !== undefined);
          returned = iterator.return().then(() => { returnSettled = true; });
          await eventually(() => returnSettled && readSettled && server.cancelled() === 1, 'public return settles and tears down the pending request');
          assert.equal(caller.signal.aborted, cancellation === 'caller-abort', 'iterator return owns its cancellation signal');
          assert.equal(server.sent.length, 1, 'cancellation does not retry');
        } finally {
          // Unblock a failed proof with a complete answer, without masking it with caller abort.
          try {
            body?.enqueue(new TextEncoder().encode(fixture.responses[protocol].streamed.text));
            body?.close();
          } catch { /* Successful cancellation has already closed the body. */ }
          await pending;
          await returned;
        }
      });
    }
  }
}

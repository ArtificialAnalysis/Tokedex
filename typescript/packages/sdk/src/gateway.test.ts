import assert from 'node:assert/strict';
import { it } from 'vitest';
import * as z from 'zod';
import { GatewayHttpError, Router, streamTools, tool, NetworkError, StructuredOutputError, type ResponseObject } from './index.js';

it('rejects incomplete gateway connections and mixed embedded configuration from JavaScript', () => {
  for (const options of [
    { baseUrl: 'https://gateway.invalid' }, { apiKey: 'fixture-key' }, { headers: {} },
    { onResponseHeaders: () => {} }, { baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key', customModels: [] },
  ]) {
    assert.throws(() => Reflect.construct(Router, [options]), TypeError);
  }
});

it('forwards the strictest explicit fidelity policy on native gateway calls', async () => {
  const header = 'X-Tokedex-Fidelity-Policy';
  const sent: (string | null)[] = [];
  const router = new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key', fetch: async (input, init) => {
    sent.push(new Request(input, init).headers.get(header));
    return Response.json({ error: { message: 'fixture refusal' } }, { status: 422 });
  } });
  const model = 'fixture';
  const input = { model, input: 'check' };
  const prompt = { model, messages: [{ role: 'user' as const, content: 'check' }] };
  const turn = { ...prompt, max_tokens: 8 };
  async function drain(stream: AsyncIterable<unknown>) {
    for await (const _ of stream) { /* drain */ }
  }

  // Omission delegates the default to the gateway. Neither per-call control can relax strict.
  for (const [options, expected] of [
    [{}, null],
    [{ fidelity: 'strict' }, 'strict'],
    [{ fidelity: 'best_effort' }, 'best_effort'],
    [{ headers: { [header]: 'strict' } }, 'strict'],
    [{ headers: { [header]: 'best_effort' } }, 'best_effort'],
    [{ fidelity: 'strict', headers: { [header]: 'best_effort' } }, 'strict'],
    [{ fidelity: 'best_effort', headers: { [header]: 'strict' } }, 'strict'],
  ] as const) {
    await assert.rejects(router.responses.create(input, options), GatewayHttpError);
    await assert.rejects(drain(router.responses.stream(input, options)), GatewayHttpError);
    await assert.rejects(router.chat.completions.create(prompt, options), GatewayHttpError);
    await assert.rejects(drain(router.chat.completions.stream(prompt, options)), GatewayHttpError);
    await assert.rejects(router.messages.create(turn, options), GatewayHttpError);
    await assert.rejects(drain(router.messages.stream(turn, options)), GatewayHttpError);
    assert.deepEqual(sent.splice(0), Array(6).fill(expected), JSON.stringify(options));
  }
});

it('requests model details for the selected client API on a gateway', async () => {
  const model = 'invented-maker/fixture-model';
  const dialect = 'openai.responses';
  const row = { id: model, object: 'model', client_dialect_id: dialect };
  const router = new Router({ baseUrl: 'https://gateway.invalid/prefix', apiKey: 'gateway-key', fetch: async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.method, 'GET');
    assert.equal(request.url, `https://gateway.invalid/prefix/v1/models/invented-maker%2Ffixture-model?client_dialect_id=${dialect}`);
    return Response.json(row);
  } });
  assert.deepEqual(await router.models.retrieve(model, { clientDialectId: dialect }), row);
});

it('uses gateway discovery, Gemini URL-model routes and their single native credential carrier', async () => {
  const model = 'invented-maker/fixture-google';
  const row = { id: model, object: 'model', client_dialect_id: 'google.generate-content', native_batch: [] };
  const body = { contents: [{ parts: [{ text: 'hello' }] }] };
  const response = { candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: 'hello' }] } }] };
  const seen: string[] = [];
  const router = new Router({ baseUrl: 'https://gateway.invalid/prefix/', apiKey: 'gateway-key', fetch: async (input, init) => {
    const request = new Request(input, init);
    const path = request.url.slice('https://gateway.invalid/prefix'.length);
    seen.push(path);
    if (path === '/v1/models') {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.get('authorization'), 'Bearer gateway-key');
      return Response.json({ object: 'list', models: [], data: [row] });
    }
    assert.equal(request.headers.get('x-goog-api-key'), 'gateway-key');
    assert.equal(request.headers.get('authorization'), null);
    assert.equal(request.headers.get('cookie'), null);
    assert.deepEqual(await request.json(), body);
    return path.includes(':streamGenerateContent')
      ? new Response('data: ' + JSON.stringify(response) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(response);
  } });
  assert.deepEqual(await router.models.list(), [row]);
  assert.deepEqual(await router.generateContent.create({ model, ...body }, { headers: { authorization: 'other-key', cookie: 'other' } }), response);
  const events = [];
  for await (const frame of router.generateContent.stream({ model, ...body })) events.push(frame);
  assert.deepEqual(events, [response]);
  assert.deepEqual(seen, ['/v1/models', '/v1/models/invented-maker%2Ffixture-google:generateContent', '/v1/models/invented-maker%2Ffixture-google:streamGenerateContent?alt=sse']);
});


it('preserves a native Gemini HTTP error including its numeric code and details', async () => {
  const body = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Key is confined',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'PROVIDER_CONFINED' }] } };
  const router = new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key',
    fetch: async () => Response.json(body, { status: 403 }) });
  await assert.rejects(router.generateContent.create({model: 'fixture', contents: []}), (error: unknown) => {
    assert.ok(error instanceof GatewayHttpError);
    assert.equal(error.status, 403);
    assert.equal(error.code, 403);
    assert.equal(error.message, 'Key is confined');
    assert.deepEqual(error.body, body);
    return true;
  });
});

it('rejects a remote in-band error and EOF before a dialect terminal', async () => {
  const detail = { code: 'unsupported', type: 'invalid_request_error', param: 'messages[0]', message: 'Invalid message' };
  for (const data of ['{"choices":[]}', JSON.stringify({error: detail})]) {
    const router = new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key', fetch: async () =>
      new Response('data: ' + data + '\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
    await assert.rejects(async () => {
      for await (const _ of router.chat.completions.stream({ model: 'fixture', messages: [] })) { /* drain */ }
    }, data.includes('error')
      ? (error: unknown) => error instanceof GatewayHttpError && error.status === 200 && error.code === 'unsupported'
          && error.message === detail.message && error.error?.param === detail.param
      : /ended before its terminal/u);
  }
});




it('preserves the Messages SSE event name for streamed tool workflows', async () => {
  const router = new Router({
    baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key',
    fetch: async () => new Response(frames, {headers: {'content-type': 'text/event-stream'}}),
  });
  const payloads = [
    {type: 'message_start', message: {id: 'm', model: 'fixture', type: 'message', role: 'assistant', content: [],
      stop_reason: null, stop_sequence: null, usage: {input_tokens: 1, output_tokens: 0}}},
    {type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}},
    {type: 'content_block_delta', index: 0, delta: {type: 'text_delta', text: 'done'}},
    {type: 'content_block_stop', index: 0},
    {type: 'message_delta', delta: {stop_reason: 'end_turn', stop_sequence: null}, usage: {output_tokens: 1}},
    {type: 'message_stop'},
  ];
  let frames = payloads.map(part => `event: ${part.type}\ndata: ${JSON.stringify(part)}\n\n`).join('');
  const options = {model: 'fixture', clientDialectId: 'anthropic.messages' as const, tools: [], maxOutputTokens: 10};
  async function run() {
    let text: string | undefined;
    for await (const event of streamTools(router, 'go', options)) {
      if (event.type === 'run.completed') text = event.result.finalResponse.text;
    }
    return text;
  }
  assert.equal(await run(), 'done');

  frames = frames.replace('event: message_start', 'event: ping');
  await assert.rejects(run, /event name does not match/u);
});

// A gateway can't tell the helper's `strict` from one the caller wrote, so it treats both as the caller's.
it("sends a gateway the strict mark of a tool helper as the caller's own", async () => {
  let sent: Request | undefined;
  const router = new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key', fetch: async (input, init) => {
    sent = new Request(input, init);
    return Response.json({ error: { message: 'fixture refusal' } }, { status: 422 });
  } });
  const lookup = tool({ name: 'lookup', description: 'Look up a key.', parameters: z.object({ key: z.string() }), execute: () => 'found' });
  await assert.rejects(async () => {
    for await (const _ of streamTools(router, 'go', { model: 'fixture', clientDialectId: 'openai.responses', tools: [lookup] }, { fidelity: 'strict' })) { /* drain */ }
  }, GatewayHttpError);
  const body = await sent!.json() as { readonly tools: readonly { readonly strict?: boolean }[] };
  assert.deepEqual(body.tools.map((entry) => entry.strict), [true]);
  assert.deepEqual([...sent!.headers.keys()].filter((name) => name.startsWith('x-tokedex-')), ['x-tokedex-fidelity-policy']);
});

it('requires each observed Gemini candidate to finish and a genuine reason for prompt blocks', async () => {
  const candidates = [{index: 0, finishReason: 'STOP'}, {index: 1, content: {parts: [{text: 'still open'}]}}];
  async function read(frames: readonly unknown[]) {
    const router = new Router({baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key', fetch: async () =>
      new Response(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {headers: {'content-type': 'text/event-stream'}})});
    const events = [];
    for await (const frame of router.generateContent.stream({model: 'fixture', contents: [], generationConfig: {candidateCount: 2}})) events.push(frame);
    return events;
  }
  await assert.rejects(read([{candidates}]), /ended before its terminal/u);
  await assert.rejects(read([{promptFeedback: {}}]), /ended before its terminal/u);
  const completed = [{candidates}, {candidates: [{index: 1, finishReason: 'STOP'}]}];
  assert.deepEqual(await read(completed), completed);
  const blocked = [{promptFeedback: {blockReason: 'SAFETY'}}];
  assert.deepEqual(await read(blocked), blocked);
});


it('parses the native Responses request once and keeps its original fields', async () => {
  const textFormat = z.object({ answer: z.string() });
  const message = (parts: readonly string[], phase?: 'commentary' | 'final_answer') => ({
    id: 'msg', type: 'message' as const, role: 'assistant' as const, status: 'completed' as const,
    ...(phase === undefined ? {} : { phase }),
    content: parts.map(text => ({type: 'output_text' as const, text, annotations: []})),
  });
  const response: ResponseObject = {
    id: 'response-id', object: 'response', model: 'fixture', status: 'completed', created_at: 2,
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    output: [message(['Let me check.'], 'commentary'), message(['{"answer":', '"yes"}'], 'final_answer')],
  };
  let calls = 0;
  const router = new Router({baseUrl: 'https://gateway.invalid', apiKey: 'key', fetch: async (input, init) => {
    calls++;
    const request = new Request(input, init);
    assert.equal(new URL(request.url).pathname, '/v1/responses');
    assert.equal(request.headers.get('x-tokedex-project'), 'fixture-project');
    assert.equal(request.headers.get('x-opencode-session'), 'ses_fixture');
    assert.equal(request.headers.get('x-grok-session-id'), 'grok_fixture');
    assert.equal(request.headers.get('x-vibe-session-id'), 'vibe_fixture');
    assert.equal(request.headers.get('x-mirror-session-id'), 'mirror_fixture');
    const body = await request.json();
    assert.deepEqual(body, {
      model: 'fixture', input: 'What is the answer?', store: false, text: {verbosity: 'low', format: {
        type: 'json_schema', name: 'response', strict: true,
        schema: {type: 'object', properties: {answer: {type: 'string'}}, required: ['answer'], additionalProperties: false},
      }},
    });
    return Response.json(response);
  }});
  const parsed = await router.responses.parse({model: 'fixture', input: 'What is the answer?', textFormat, store: false, text: { verbosity: 'low' }}, { headers: {'x-tokedex-project': 'fixture-project', 'X-OpenCode-Session': 'ses_fixture', 'X-Grok-Session-Id': 'grok_fixture', 'X-Vibe-Session-Id': 'vibe_fixture', 'X-Mirror-Session-Id': 'mirror_fixture'} });
  assert.equal(calls, 1);
  assert.deepEqual(parsed.outputParsed, {answer: 'yes'});
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), response);
});

it('rejects a conflicting native format, streaming and incompatible typed schemas before dispatch', async () => {
  const router = new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'key', fetch: () => assert.fail('invalid request was dispatched') });
  const input = { model: 'fixture', textFormat: z.object({ answer: z.string() }) };
  for (const options of [{ stream: true }, { text: { format: { type: 'json_object' } } }]) {
    await assert.rejects(Reflect.apply(router.responses.parse, router.responses, [{...input, ...options}]), /responses.parse/u);
  }
  await assert.rejects(router.responses.parse({ ...input, textFormat: z.record(z.string(), z.string()) }), /strict/u);
});

it('sends a required nullable field to Responses and parses an explicit null', async () => {
  const textFormat = z.object({ comment: z.enum(['useful', 'unclear']).nullable() });
  const router = new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'key', fetch: async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).pathname, '/v1/responses');
    const body = await request.json();
    assert.deepEqual(body.text.format.schema, {
      type: 'object',
      properties: { comment: { anyOf: [{ type: 'string', enum: ['useful', 'unclear'] }, { type: 'null' }] } },
      required: ['comment'],
      additionalProperties: false,
    });
    return Response.json({
      id: 'response-id', object: 'response', model: 'fixture', status: 'completed', created_at: 2,
      output: [{ id: 'msg', type: 'message', role: 'assistant', status: 'completed', content: [
        { type: 'output_text', text: '{"comment":null}', annotations: [] },
      ] }],
    });
  } });

  const parsed = await router.responses.parse({ model: 'fixture', input: 'Return an empty comment.', textFormat });
  assert.deepEqual(parsed.outputParsed, { comment: null });
});

it('retains refusal and incomplete Responses without decoding them, and rejects invalid completed JSON', async () => {
  const input = {model: 'fixture', textFormat: z.object({answer: z.string()})};
  const parts = (type: 'output_text' | 'refusal', value: string) => [{type: 'message', role: 'assistant', id: 'm', status: 'completed', content: [type === 'refusal' ? {type, refusal: value} : {type, text: value, annotations: []}]}];
  const reply = {object: 'response', id: 'r', model: 'fixture', status: 'completed', created_at: 1};
  for (const output of [[], parts('refusal', 'declined')]) {
    const body = {...reply, output};
    const router = new Router({baseUrl: 'https://gateway.invalid', apiKey: 'key', fetch: async () => Response.json(body)});
    const parsed = await router.responses.parse(input);
    assert.equal(parsed.outputParsed, null);
    assert.deepEqual(parsed, body);
  }
  for (const [status, content] of [['incomplete', '{'], ['completed', '{'], ['completed', '{"answer":42}']] as const) {
    const body = {...reply, status, output: parts('output_text', content)};
    const router = new Router({baseUrl: 'https://gateway.invalid', apiKey: 'key', fetch: async () => Response.json(body)});
    if (status === 'incomplete') {
      const parsed = await router.responses.parse(input);
      assert.equal(parsed.outputParsed, null);
      assert.deepEqual(parsed, body);
    } else await assert.rejects(router.responses.parse(input), StructuredOutputError);
  }
});

it('honors cancellation before dispatch and through local Responses validation', async () => {
  let calls = 0;
  const router = new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'key', fetch: async () => {
    calls++;
    return Response.json({ id: 'r', object: 'response', model: 'fixture', status: 'completed', created_at: 1,
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{type: 'output_text', text: '{"answer":"ok"}'}] }] });
  } });
  const input = { model: 'fixture', input: 'hi', textFormat: z.object({ answer: z.string() }) };
  const cancelled = (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Abort';
  await assert.rejects(router.responses.parse(input, { signal: AbortSignal.abort() }), cancelled);
  assert.equal(calls, 0);
  for (const timing of ['immediate', 'timer'] as const) {
    const controller = new AbortController();
    const textFormat = input.textFormat.refine(() => {
      if (timing === 'immediate') controller.abort();
      else setTimeout(() => controller.abort(new DOMException('Deadline elapsed', 'TimeoutError')), 0);
      return true;
    });
    await assert.rejects(router.responses.parse({ ...input, textFormat }, { signal: controller.signal }), timing === 'immediate'
      ? cancelled : (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Timeout');
  }
  assert.equal(calls, 2);
});

it('distinguishes absent, empty and invalid count reports while forwarding the original headers', async () => {
  const report = { policy: 'best_effort', fidelity: 'native', providerProfileId: 'fixture', degradations: [] };
  const key = 'x-tokedex-fidelity-v1';
  const observed: (string | undefined)[] = [];
  const count = (header?: string) => new Router({
    baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key',
    onResponseHeaders: (headers) => { observed.push(headers[key]); },
    fetch: async () => Response.json({ input_tokens: 17 }, {
      headers: { 'x-tokedex-token-count': 'estimated', ...(header === undefined ? {} : { [key]: header }) },
    }),
  }).messages.countTokens({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }] });
  const expected = { input_tokens: 17, estimated: true };
  assert.deepEqual(await count(), expected);
  assert.deepEqual(await count(JSON.stringify(report)), { ...expected, fidelity: report });
  for (const invalid of ['{', '{}']) await assert.rejects(count(invalid), GatewayHttpError);
  assert.deepEqual(observed, [undefined, JSON.stringify(report), '{', '{}']);
});

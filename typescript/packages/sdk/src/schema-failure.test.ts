import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import * as z from 'zod';

import { FidelityError, Router, runTools, streamTools, tool } from './index.js';

// A Messages provider ends a turn with schema_enforcement_failed. Every upstream is a fetch stub.

type Wire = { readonly type: string } & Record<string, unknown>;
type ResponsesRequest = Parameters<Router['responses']['stream']>[0];

const PARAMETERS = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
const MODELS = [
  { model: 'fixture/messages', provider: 'anthropic', upstreamModel: 'fixture-upstream', protocol: 'anthropic.messages', messages: { apiVersion: '2023-06-01', maxOutputTokens: 64 } },
  { model: 'fixture/responses', provider: 'openai', upstreamModel: 'fixture-upstream', protocol: 'openai.responses' },
] as const;

const encode = (events: readonly Wire[]) => new TextEncoder().encode(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
const turns = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** Sends `head`, then `tail` once `gate` resolves, noting when it did. */
function gated(head: readonly Wire[], tail: readonly Wire[], gate: Promise<unknown>, log: string[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encode(head));
      await gate;
      log.push('ending sent');
      controller.enqueue(encode(tail));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

const MESSAGE = { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-upstream', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } };
const CALL = { type: 'tool_use', id: 'call_done', name: 'lookup', input: {} };
const HEAD: readonly Wire[] = [
  { type: 'message_start', message: MESSAGE },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Looking.' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: CALL },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"key":"one"}' } },
  { type: 'content_block_stop', index: 1 },
];
const INTERRUPTED: readonly Wire[] = [
  { type: 'content_block_start', index: 2, content_block: { ...CALL, id: 'call_cut' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{' } },
];
const ending = (stop: string): readonly Wire[] => [
  { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, stop_details: null }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
];
const failedReply = (stream: boolean): Response => stream
  ? new Response(encode([...HEAD, ...INTERRUPTED, ...ending('schema_enforcement_failed')]), { headers: { 'content-type': 'text/event-stream' } })
  : Response.json({ ...MESSAGE, content: [{ ...CALL, input: { key: 'one' } }], stop_reason: 'schema_enforcement_failed', stop_details: null, usage: { input_tokens: 3, output_tokens: 2 } });

function harness(reply: (body: Record<string, unknown>) => Response) {
  let calls = 0;
  const completions: unknown[] = [];
  const router = new Router({
    credentials: { ANTHROPIC_API_KEY: 'fixture-key', OPENAI_API_KEY: 'fixture-key' }, customModels: [...MODELS],
    observer: (event) => { if (event.stage === 'completion') completions.push(event); },
    fetch: async (input, init) => { calls += 1; return reply(await new Request(input, init).json() as Record<string, unknown>); },
  });
  return { router, calls: () => calls, completions };
}

const ask = (model: string) => ({ model, input: 'Look up both keys.', store: false, tools: [{ type: 'function', name: 'lookup', strict: true, parameters: PARAMETERS }] }) as unknown as ResponsesRequest;
const refused = (error: unknown): boolean => {
  assert.ok(error instanceof FidelityError);
  assert.deepEqual(error.issues.map((issue) => [issue.path, issue.feature]), [['$.termination', 'Anthropic schema_enforcement_failed']]);
  return true;
};

describe('a turn whose output never matched the schema', () => {
  it('ends another API with one refusal, after one observed call, and never shows a finished call', async () => {
    const buffered = harness(() => failedReply(false));
    await assert.rejects(buffered.router.responses.create(ask(MODELS[0].model) as never), refused);
    const streamed = harness(() => failedReply(true));
    const seen: string[] = [];
    await assert.rejects(async () => { for await (const event of streamed.router.responses.stream(ask(MODELS[0].model))) seen.push(event.type); }, refused);
    assert.ok(seen.includes('response.output_text.delta'), 'text before the call streams');
    assert.ok(!seen.includes('response.function_call_arguments.done') && !seen.includes('response.incomplete'));
    for (const { calls, completions } of [buffered, streamed]) {
      assert.equal(calls(), 1);
      assert.equal(completions.length, 1);
      assert.ok(JSON.stringify(completions).includes('"outputTokens":2'));
    }
  });

  it('returns incomplete tool results without parsing valid-looking text under either policy', async () => {
    for (const fidelity of ['strict', 'best_effort'] as const) {
      for (const clientDialectId of ['anthropic.messages', 'openai.responses', 'openai.chat-completions'] as const) {
        for (const stream of [false, true]) {
          const text = '{"key":"one"}';
          const failed = 'schema_enforcement_failed';
          const { router, calls } = harness(() => stream
            ? new Response(encode([...HEAD.slice(0, 2), { ...HEAD[2]!, delta: { type: 'text_delta', text } }, HEAD[3]!, ...ending(failed)]), { headers: { 'content-type': 'text/event-stream' } })
            : Response.json({ ...MESSAGE, content: [{ type: 'text', text }], stop_reason: failed }));
          const options = { model: MODELS[0].model, clientDialectId, tools: [], outputSchema: z.object({ key: z.string() }) };
          const streamed = async () => {
            for await (const event of streamTools(router, 'Look up a key.', options, { fidelity })) {
              if (event.type === 'run.completed') return event.result;
            }
            throw new Error('missing tool result');
          };
          const result = stream ? await streamed() : await runTools(router, 'Look up a key.', options, { fidelity });
          assert.equal(result?.terminationReason, 'incomplete');
          assert.equal(result.finalResponse.finishReason, 'length');
          assert.equal(result.finalResponse.fidelity?.degradations.at(-1)?.source, failed);
          assert.ok(!('output' in result));
          assert.ok(!result.messages.some((message) => message.role === 'assistant'));
          assert.equal(calls(), 1);
        }
      }
    }
  });

  it('ends a tool run on every API without running a call', async () => {
    for (const fidelity of ['strict', 'best_effort'] as const) for (const clientDialectId of ['anthropic.messages', 'openai.responses', 'openai.chat-completions'] as const) for (const stream of [false, true]) {
      let ran = 0;
      const { router, calls } = harness((body) => failedReply(body['stream'] === true));
      const options = { model: MODELS[0].model, clientDialectId, tools: [tool({ name: 'lookup', description: 'Look up a key.', parameters: z.object({ key: z.string() }), execute: () => { ran += 1; return 'found'; } })] };
      await assert.rejects(async () => {
        if (!stream) { await runTools(router, 'Look up both keys.', options, { fidelity }); return; }
        for await (const _event of streamTools(router, 'Look up both keys.', options, { fidelity })) { /* drain */ }
      }, refused, `${clientDialectId} ${stream}`);
      assert.deepEqual([ran, calls()], [0, 1]);
    }
  });
});

describe('when a completed call reaches a Responses stream', () => {
  const doneOrder = async (model: string, upstream: (gate: Promise<unknown>, log: string[]) => Response, opensOn: string): Promise<{ readonly log: string[]; readonly types: string[] }> => {
    const log: string[] = [];
    const types: string[] = [];
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const { router } = harness(() => upstream(gate, log));
    for await (const event of router.responses.stream(ask(model))) {
      types.push(event.type);
      if (event.type === 'response.function_call_arguments.done') log.push('call done');
      if (event.type === opensOn) void turns().then(open);
    }
    return { log, types };
  };

  it('waits for the ending while a Messages provider serves, then arrives unchanged and in order', async () => {
    const { log, types } = await doneOrder(MODELS[0].model, (gate, log) => gated(HEAD, ending('tool_use'), gate, log), 'response.output_text.delta');
    assert.deepEqual(log, ['ending sent', 'call done']);
    assert.deepEqual(types.slice(types.indexOf('response.function_call_arguments.done')), ['response.function_call_arguments.done', 'response.output_item.done', 'response.completed']);
  });

  it('is immediate for the same request on any other provider API', async () => {
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"key":"one"}', status: 'completed' };
    const response = { id: 'resp_fixture', object: 'response', created_at: 1, model: 'fixture-upstream', status: 'completed', output: [item], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } };
    const head: readonly Wire[] = [
      { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [], usage: null } },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: 'fc_1', delta: item.arguments },
      { type: 'response.function_call_arguments.done', sequence_number: 3, output_index: 0, item_id: 'fc_1', name: 'lookup', arguments: item.arguments },
      { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item },
    ];
    // The ending is sent only once the call has arrived, so holding it back would never finish.
    const { log } = await doneOrder(MODELS[1].model, (gate, log) => gated(head, [{ type: 'response.completed', sequence_number: 5, response }], gate, log), 'response.function_call_arguments.done');
    assert.deepEqual(log, ['call done', 'ending sent']);
  });
});

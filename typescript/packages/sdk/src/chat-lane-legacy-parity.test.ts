import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'vitest';
import * as z from 'zod';
import { anthropic } from '@tokedex/anthropic';
import { ADDRESSED_ELSEWHERE, decodeChatSdkRequest, encodeReplayableChatSdkResponse, encodeReplayableChatSdkStream } from '@tokedex/codecs/openai-chat';
import {
  chat,
  createRouter,
  respond,
  RouterError,
  run,
  stream,
  streamResponse,
  tool,
  type TokedexRouter,
  type ChatDelta,
  type ChatRequest,
  type ChatResponse,
  type FidelityPolicy,
  type ResponseFidelityAdmission,
} from '@tokedex/core';
import { FidelityError } from '@tokedex/core/ir';
import { google } from '@tokedex/google';
import { ollama } from '@tokedex/local-llm';
import { openai } from '@tokedex/openai';
import { openAiCompatible } from '@tokedex/openai-compatible';

// The Chat lane serves what the provider-specific translators it replaced
// served: a request is scoped to each route before admission, core admits at
// best_effort, and a tool loop takes back its own previous turn.

interface Recorded { readonly url: string; readonly body: Record<string, unknown> }

function scripted(responses: readonly (() => Response)[]): { readonly fetch: typeof fetch; readonly calls: Recorded[] } {
  const calls: Recorded[] = [];
  return {
    calls,
    fetch: async (input, init) => {
      calls.push({ url: String(input instanceof Request ? input.url : input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      const next = responses[calls.length - 1];
      assert.ok(next, `unexpected call ${calls.length}`);
      return next();
    },
  };
}

const completion = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => () => Response.json({
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'gpt-test',
  choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: message['tool_calls'] === undefined ? 'stop' : 'tool_calls', ...extra }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const gemini = (parts: readonly unknown[]) => () => Response.json({
  modelVersion: 'gemini-2.5-flash-lite',
  candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
});
const unauthorized = (body: unknown) => () => new Response(JSON.stringify(body), { status: 401, headers: { 'content-type': 'application/json' } });
const lookup = tool({ name: 'lookup', description: 'Look it up.', parameters: z.object({ q: z.string() }), execute: async () => 'found' });

interface LaneOptions { readonly fidelity?: FidelityPolicy; readonly admitFidelity?: ResponseFidelityAdmission }
interface SdkLane {
  readonly name: string;
  create(router: TokedexRouter, input: Omit<ChatRequest, 'model'>, options?: LaneOptions): Promise<ChatResponse>;
  stream(router: TokedexRouter, input: Omit<ChatRequest, 'model'>, options?: LaneOptions): AsyncIterable<ChatDelta>;
}

// Core's Chat lane, and the SDK Chat projection over canonical execution that
// the compiled Router serves, on a request that names the first route's model.
const SDK_LANES: readonly SdkLane[] = [
  { name: 'chat', create: chat, stream },
  {
    name: 'canonical',
    create: async (router, input, options) => encodeReplayableChatSdkResponse(await respond(router, decodeChatSdkRequest({ ...input, model: router.routes[0]!.model }), options)),
    stream: (router, input, options) => encodeReplayableChatSdkStream(streamResponse(router, decodeChatSdkRequest({ ...input, model: router.routes[0]!.model, stream: true }), options)),
  },
];

describe('core Chat lane: a request scoped to each route', () => {
  const request: Omit<ChatRequest, 'model'> = {
    messages: [{ role: 'user', content: 'Hi' }],
    providerOptions: { openai: { user: 'u1' }, google: { safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }] } },
  };

  it('serves [openai, google] with both namespaces from openai, and reports the google options it dropped', async () => {
    const openaiCalls = scripted([completion({ content: 'from openai' })]);
    const router = createRouter({ routes: [
      { provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: openaiCalls.fetch }), model: 'gpt-test' },
      { provider: google({ apiKey: 'k', fetch: scripted([]).fetch }), model: 'gemini-2.5-flash-lite' },
    ] });
    const response = await chat(router, request);
    assert.equal(response.text, 'from openai');
    assert.equal(openaiCalls.calls[0]?.body['user'], 'u1');
    assert.equal(openaiCalls.calls[0]?.body['safetySettings'], undefined);
    assert.equal(response.fidelity?.policy, 'best_effort');
    assert.ok(response.fidelity?.issues?.some((issue) => issue.code === ADDRESSED_ELSEWHERE && issue.path === '$.providerOptions.google'));
  });

  it('fails over from openai to google with the google options, and none of openai\'s', async () => {
    const googleCalls = scripted([gemini([{ text: 'from gemini' }])]);
    const router = createRouter({ routes: [
      { provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: scripted([unauthorized({ error: { message: 'bad key', type: 'invalid_request_error', code: 'invalid_api_key' } })]).fetch }), model: 'gpt-test' },
      { provider: google({ apiKey: 'k', fetch: googleCalls.fetch }), model: 'gemini-2.5-flash-lite' },
    ] });
    const response = await chat(router, request);
    assert.equal(response.text, 'from gemini');
    assert.deepEqual(googleCalls.calls[0]?.body['safetySettings'], [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }]);
    assert.equal(googleCalls.calls[0]?.body['user'], undefined);
  });

  it('fails over from anthropic to openai with a cache breakpoint, dropped as Anthropic\'s', async () => {
    const openaiCalls = scripted([completion({ content: 'from openai' })]);
    const router = createRouter({ routes: [
      { provider: anthropic({ apiKey: 'k', baseUrl: 'https://anthropic.test', maxOutputTokens: 1024, fetch: scripted([unauthorized({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } })]).fetch }), model: 'claude-test' },
      { provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: openaiCalls.fetch }), model: 'gpt-test' },
    ] });
    const response = await chat(router, {
      messages: [
        { role: 'system', content: 'Be brief.', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } },
        { role: 'user', content: 'Hi' },
      ],
    });
    assert.equal(response.text, 'from openai');
    assert.doesNotMatch(JSON.stringify(openaiCalls.calls[0]?.body), /cache_control|promptCacheBreakpoint/u);
    assert.ok(response.fidelity?.issues?.some((issue) => issue.path === '$.promptCacheBreakpoint'));
  });
});

describe('core Chat lane: a tool loop takes back its own previous turn', () => {
  for (const fidelity of [undefined, 'strict'] as const) {
    it(`replays gemini-2.5-flash-lite's unsigned call as it arrived (${fidelity ?? 'default'})`, async () => {
      const calls = scripted([gemini([{ functionCall: { name: 'lookup', args: { q: 'x' } } }]), gemini([{ text: 'done' }])]);
      const router = createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch: calls.fetch }), model: 'gemini-2.5-flash-lite' }] });
      const result = await run(router, 'Look x up.', { tools: [lookup] }, fidelity === undefined ? {} : { fidelity });
      assert.equal(result.terminationReason, 'completed');
      const replayed = (calls.calls[1]?.body['contents'] as { role: string; parts: Record<string, unknown>[] }[]).find((content) => content.role === 'model');
      assert.deepEqual(replayed?.parts, [{ functionCall: { name: 'lookup', args: { q: 'x' } } }]);
    });

    it(`takes back a turn that carried token logprobs (${fidelity ?? 'default'})`, async () => {
      const logprobs = { content: [{ token: 'ok', logprob: -0.1, bytes: [111, 107], top_logprobs: [] }] };
      const calls = scripted([
        completion({ content: 'ok', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] }, { logprobs }),
        completion({ content: 'done' }),
      ]);
      const router = createRouter({ routes: [{ provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', api: 'chat_completions', fetch: calls.fetch }), model: 'gpt-test' }] });
      const result = await run(router, 'Look x up.', { tools: [lookup], logprobs: true }, fidelity === undefined ? {} : { fidelity });
      assert.equal(result.terminationReason, 'completed');
      assert.doesNotMatch(JSON.stringify(calls.calls[1]?.body['messages']), /logprob/u);
    });

    it(`runs an Ollama thinking model over two steps on a host that declares no reasoning (${fidelity ?? 'default'})`, async () => {
      const calls = scripted([
        completion({ content: '', reasoning_content: 'I should look it up.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] }),
        completion({ content: 'done' }),
      ]);
      const router = createRouter({ routes: [{ provider: ollama({ capabilities: ['toolCalling'], fetch: calls.fetch }), model: 'qwen3' }] });
      const result = await run(router, 'Look x up.', { tools: [lookup] }, fidelity === undefined ? {} : { fidelity });
      assert.equal(result.terminationReason, 'completed');
      assert.doesNotMatch(JSON.stringify(calls.calls[1]?.body['messages']), /I should look it up/u);
    });
  }
});

describe('core Chat lane: a host that declares no capabilities', () => {
  it('sends Ollama tools as the legacy translator did', async () => {
    const calls = scripted([completion({ content: 'ok' })]);
    const router = createRouter({ routes: [{ provider: ollama({ fetch: calls.fetch }), model: 'llama3' }] });
    await chat(router, { messages: [{ role: 'user', content: 'Hi' }], tools: [lookup] });
    assert.equal((calls.calls[0]?.body['tools'] as unknown[]).length, 1);
  });
});

describe('core Chat lane: fidelity', () => {
  const history: Omit<ChatRequest, 'model'> = {
    messages: [
      { role: 'user', content: 'Look x up.' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
      { role: 'tool', toolCallId: 'call_1', content: 'found' },
    ],
  };

  it('honours best_effort: unsigned history is sent behind the placeholder and reported', async () => {
    const calls = scripted([gemini([{ text: 'done' }])]);
    const router = createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch: calls.fetch }), model: 'gemini-2.5-flash' }] });
    const response = await chat(router, history, { fidelity: 'best_effort' });
    assert.equal(response.text, 'done');
    assert.equal(response.fidelity?.policy, 'best_effort');
    assert.ok(response.fidelity?.degradations.some((loss) => loss.code === 'provider.degradation.google.thought_signature_substituted'));
    assert.match(JSON.stringify(calls.calls[0]?.body), /thoughtSignature/u);
  });
});

describe('core Chat lane: legacy request shapes', () => {
  it('reshapes a Gemini request the way its translator did', async () => {
    const calls = scripted([gemini([{ text: 'ok' }]), gemini([{ text: 'ok' }]), gemini([{ text: 'ok' }]), gemini([{ text: 'ok' }])]);
    const router = createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch: calls.fetch }), model: 'gemini-2.5-flash' }] });
    const reshaped = {
      messages: [{ role: 'system' as const, content: 'One.' }, { role: 'user' as const, content: 'Hi' }, { role: 'system' as const, content: 'Two.' }],
      tools: [lookup], parallelToolCalls: false,
      reasoning: { mode: 'manual' as const, effort: 'high' as const, budgetTokens: 512 },
    };
    // Under strict the request is reshaped exactly as the translator did.
    await chat(router, reshaped, { fidelity: 'strict' });
    const body = calls.calls[0]!.body as { systemInstruction?: { parts: { text: string }[] }; generationConfig?: { thinkingConfig?: Record<string, unknown> } };
    assert.deepEqual(body.systemInstruction?.parts.map((part) => part.text), ['One.', 'Two.']);
    assert.equal(body.generationConfig?.thinkingConfig?.['thinkingBudget'], 512);
    // At best_effort, parallelToolCalls: false is kept as an instruction to
    // call one function at a time, which keeps more of what was asked.
    const serial = await chat(router, reshaped);
    const serialBody = calls.calls[1]!.body as { systemInstruction?: { parts: { text: string }[] } };
    assert.equal(serialBody.systemInstruction?.parts.length, 3);
    assert.ok(serial.fidelity?.degradations.some((loss) => loss.code === 'provider.degradation.google.parallel_tool_calls_serialized'));

    const none = createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch: calls.fetch }), model: 'gemini-3-flash' }] });
    await chat(none, { messages: [{ role: 'user', content: 'Hi' }], reasoning: { effort: 'none' } });
    assert.equal((calls.calls[2]!.body as { generationConfig?: unknown }).generationConfig, undefined, 'no thinking config where thinking cannot switch off');

    await chat(router, { messages: [{ role: 'user', content: 'Hi' }], temperature: 0.2, providerOptions: { google: { generationConfig: { temperature: 0.9 } } } });
    assert.deepEqual((calls.calls[3]!.body as { generationConfig?: unknown }).generationConfig, { temperature: 0.9 }, 'the caller\'s field replaces the generated one');
  });

  it('drops another dialect\'s reasoning controls on OpenAI', async () => {
    const calls = scripted([completion({ content: 'ok' })]);
    const router = createRouter({ routes: [{ provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: calls.fetch }), model: 'gpt-test' }] });
    const response = await chat(router, { messages: [{ role: 'user', content: 'Hi' }], reasoning: { effort: 'low', budgetTokens: 2048, mode: 'manual', display: 'summarized' } });
    assert.equal(calls.calls[0]?.body['reasoning_effort'], 'low');
    assert.deepEqual(response.fidelity?.issues?.filter((issue) => issue.code === ADDRESSED_ELSEWHERE).map((issue) => issue.path).sort(),
      ['$.reasoning.budgetTokens', '$.reasoning.display', '$.reasoning.mode']);
  });
});

describe('core Chat lane: more legacy shapes', () => {
  it('fails over from openai to google under strict with a prompt-cache key, dropped as OpenAI\'s', async () => {
    const googleCalls = scripted([gemini([{ text: 'from gemini' }])]);
    const router = createRouter({ routes: [
      { provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: scripted([unauthorized({ error: { message: 'bad key', type: 'invalid_request_error', code: 'invalid_api_key' } })]).fetch }), model: 'gpt-test' },
      { provider: google({ apiKey: 'k', fetch: googleCalls.fetch }), model: 'gemini-2.5-flash-lite' },
    ] });
    const response = await chat(router, { messages: [{ role: 'user', content: 'Hi' }], providerOptions: { openai: { prompt_cache_key: 'conv-1' } } }, { fidelity: 'strict' });
    assert.equal(response.text, 'from gemini');
    assert.ok(response.fidelity?.issues?.some((issue) => issue.code === ADDRESSED_ELSEWHERE && issue.path === '$.promptCache'));
  });

  it('lets openai() defaults replace generated fields on the Chat lane, as the translator did', async () => {
    const calls = scripted([completion({ content: 'ok' }), () => new Response('not a stream')]);
    const provider = openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: calls.fetch, defaultArgs: { temperature: 0, stream_options: { include_usage: false } } });
    await provider.chat({ model: 'gpt-test', messages: [{ role: 'user', content: 'Hi' }], temperature: 0.7 }, { signal: new AbortController().signal });
    assert.equal(calls.calls[0]?.body['temperature'], 0);
    assert.ok(provider.stream);
    await assert.rejects(async () => { for await (const _ of provider.stream!({ model: 'gpt-test', messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal })) { /* drain */ } });
    assert.deepEqual(calls.calls[1]?.body['stream_options'], { include_usage: false });
  });

  it('keeps openai() stream() streaming when a passthrough or default sets stream to false, as the translator did', async () => {
    const calls = scripted([() => new Response('not a stream'), () => new Response('not a stream')]);
    const provider = openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: calls.fetch, defaultArgs: { stream: false } });
    assert.ok(provider.stream);
    for (const request of [{ model: 'gpt-test', messages: [{ role: 'user' as const, content: 'Hi' }] }, { model: 'gpt-test', messages: [{ role: 'user' as const, content: 'Hi' }], extra: { openai: { stream: false } } }]) {
      await assert.rejects(async () => { for await (const _ of provider.stream!(request, { signal: new AbortController().signal })) { /* drain */ } });
    }
    assert.deepEqual(calls.calls.map((call) => call.body['stream']), [true, true]);
  });

  it('reports a raw stream option that the called method overrides, and refuses it under strict', async () => {
    const calls = scripted([completion({ content: 'ok' })]);
    const router = createRouter({ routes: [{ provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: calls.fetch, defaultArgs: { stream: true } }), model: 'gpt-test' }] });
    const request = { messages: [{ role: 'user' as const, content: 'Hi' }], providerOptions: { openai: { stream: true } } };
    const response = await chat(router, request);
    assert.equal(calls.calls[0]?.body['stream'], false);
    assert.deepEqual(response.fidelity?.issues?.filter((issue) => issue.feature === 'raw stream field').map((issue) => issue.path), ['$.providerOptions.other.openai.stream']);
    await assert.rejects(chat(router, request, { fidelity: 'strict' }), /raw stream field/u);
    assert.equal(calls.calls.length, 1);
  });

  it('keeps a per-call OpenAI option over an openai() default for the same field, as the translator did', async () => {
    const calls = scripted([completion({ content: 'ok' }), completion({ content: 'ok' })]);
    const scopedKey = (key: string) => {
      const hash = createHash('sha256');
      for (const part of ['prompt-cache-affinity.v1', 'openai', 'gpt-test', 'fixture-caller', key]) {
        const bytes = Buffer.alloc(4 + 2 * part.length);
        bytes.writeUInt32BE(part.length);
        for (let index = 0; index < part.length; index++) bytes.writeUInt16BE(part.charCodeAt(index), 4 + 2 * index);
        hash.update(bytes);
      }
      return hash.digest('hex');
    };
    const defaultArgs = { prompt_cache_key: 'app', prompt_cache_retention: 'in_memory', safety_identifier: 'app-default', prediction: { type: 'content', content: 'app' } };
    const provider = openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: calls.fetch, defaultArgs });
    const perCall = { prompt_cache_key: 'conv-42', prompt_cache_retention: '24h', safety_identifier: 'user-hash-9', prediction: { type: 'content', content: 'call' } };
    await provider.chat({ model: 'gpt-test', messages: [{ role: 'user', content: 'Hi' }], providerOptions: { openai: perCall } }, { signal: new AbortController().signal, promptCacheScope: 'fixture-caller' });
    for (const [field, value] of Object.entries(perCall)) assert.deepEqual(calls.calls[0]?.body[field], field === 'prompt_cache_key' ? scopedKey(String(value)) : value, field);
    await provider.chat({ model: 'gpt-test', messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal, promptCacheScope: 'fixture-caller' });
    for (const [field, value] of Object.entries(defaultArgs)) assert.deepEqual(calls.calls[1]?.body[field], field === 'prompt_cache_key' ? scopedKey(String(value)) : value, field);
  });

  it('takes back a Gemini turn stored with its thought signature as reasoningSignature', async () => {
    const calls = scripted([gemini([{ text: 'thinking', thought: true, thoughtSignature: 'U0lH' }, { text: 'answer' }]), gemini([{ text: 'again' }])]);
    const router = createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch: calls.fetch }), model: 'gemini-2.5-flash' }] });
    const first = await chat(router, 'Hi');
    assert.ok(first.assistant);
    const stored = { ...first.assistant, reasoning: 'thinking', reasoningSignature: 'U0lH' };
    const second = await chat(router, { messages: [{ role: 'user', content: 'Hi' }, stored, { role: 'user', content: 'Again' }] }, { fidelity: 'strict' });
    assert.equal(second.text, 'again');
  });

  it('drops a Gemini tool choice that has no tools, as the translator did', async () => {
    const calls = scripted([gemini([{ text: 'ok' }])]);
    const router = createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch: calls.fetch }), model: 'gemini-2.5-flash' }] });
    const response = await chat(router, { messages: [{ role: 'user', content: 'Hi' }], toolChoice: 'required' }, { fidelity: 'strict' });
    assert.equal(calls.calls[0]?.body['toolConfig'], undefined);
    assert.ok(response.fidelity?.issues?.some((issue) => issue.path === '$.toolChoice'));
  });

  for (const target of ['google', 'openai'] as const) {
    it(`sends a replayed answer's text without another API's annotations to ${target}`, async () => {
      const calls = scripted([target === 'google' ? gemini([{ text: 'ok' }]) : completion({ content: 'ok' })]);
      const provider = target === 'google' ? google({ apiKey: 'k', fetch: calls.fetch }) : openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: calls.fetch });
      const router = createRouter({ routes: [{ provider, model: target === 'google' ? 'gemini-2.5-flash' : 'gpt-test' }] });
      const replayed = {
        role: 'assistant' as const, content: 'Paris.', toolCalls: [],
        replay: { schemaVersion: 1 as const, assistantMessageId: 'am_1', items: [{ type: 'message' as const, id: 'msg_1', assistantMessageId: 'am_1', status: 'completed' as const, role: 'assistant' as const,
          content: [{ type: 'output_text' as const, text: 'Paris.', annotations: [{ type: 'url_citation' as const, url: 'https://example.test', title: 'Example', startIndex: 0, endIndex: 6 }] }] }] },
      };
      await chat(router, { messages: [{ role: 'user', content: 'Capital of France?' }, replayed, { role: 'user', content: 'Thanks' }] }, { fidelity: 'strict' });
      assert.match(JSON.stringify(calls.calls[0]?.body), /Paris\./u);
      assert.doesNotMatch(JSON.stringify(calls.calls[0]?.body), /example\.test/u);
    });
  }

  it('does not send an Ollama thinking model its replayed reasoning when no capabilities are declared', async () => {
    const calls = scripted([
      completion({ content: '', reasoning_content: 'I should look it up.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] }),
      completion({ content: 'done' }),
    ]);
    const router = createRouter({ routes: [{ provider: ollama({ fetch: calls.fetch }), model: 'qwen3' }] });
    const result = await run(router, 'Look x up.', { tools: [lookup] });
    assert.equal(result.terminationReason, 'completed');
    assert.doesNotMatch(JSON.stringify(calls.calls[1]?.body['messages']), /I should look it up|reasoning_content/u);
  });

  it('replays a call another Gemini model returned unsigned only behind the placeholder, or not at all under strict', async () => {
    const lite = scripted([gemini([{ functionCall: { name: 'lookup', args: { q: 'x' } } }])]);
    const first = await chat(createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch: lite.fetch }), model: 'gemini-2.5-flash-lite' }] }), { messages: [{ role: 'user', content: 'Look x up.' }], tools: [lookup] });
    assert.ok(first.assistant);
    const history = { messages: [{ role: 'user' as const, content: 'Look x up.' }, first.assistant, { role: 'tool' as const, toolCallId: first.toolCalls[0]!.id, content: 'found' }], tools: [lookup] };
    const other = scripted([gemini([{ text: 'done' }])]);
    const router = createRouter({ routes: [{ provider: google({ apiKey: 'k', fetch: other.fetch }), model: 'gemini-3-flash' }] });
    await assert.rejects(chat(router, history, { fidelity: 'strict' }), (error: unknown) => error instanceof RouterError);
    await chat(router, history);
    assert.match(JSON.stringify(other.calls[0]?.body), /thoughtSignature/u);
  });

  it('treats an admitFidelity veto as the answer on both SDK lanes, trying no other route', async () => {
    for (const lane of SDK_LANES) {
      const second = scripted([]);
      const router = createRouter({
        routes: [
          { provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: scripted([]).fetch }), model: 'gpt-test' },
          { provider: google({ apiKey: 'k', fetch: second.fetch }), model: 'gemini-2.5-flash' },
        ],
      });
      const veto = new Error('no thanks');
      await assert.rejects(lane.create(router, { messages: [{ role: 'user', content: 'Hi' }] }, { admitFidelity: () => { throw veto; } }), (error: unknown) => error === veto, lane.name);
      assert.equal(second.calls.length, 0, lane.name);
    }
  });

  it('passes an abort-shaped admitFidelity veto through as the caller\'s own error, buffered and streamed', async () => {
    for (const lane of SDK_LANES) {
      const second = scripted([]);
      const router = createRouter({
        routes: [
          { provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', fetch: scripted([]).fetch }), model: 'gpt-test' },
          { provider: google({ apiKey: 'k', fetch: second.fetch }), model: 'gemini-2.5-flash' },
        ],
      });
      const veto = new DOMException('caller cancelled', 'AbortError');
      const admitFidelity = () => { throw veto; };
      const request = { messages: [{ role: 'user' as const, content: 'Hi' }] };
      await assert.rejects(lane.create(router, request, { admitFidelity }), (error: unknown) => error === veto, lane.name);
      await assert.rejects(async () => { for await (const _delta of lane.stream(router, request, { admitFidelity })) { /* drain */ } }, (error: unknown) => error === veto, lane.name);
      assert.equal(second.calls.length, 0, lane.name);
    }
  });
});

describe('SDK Chat: what the Chat lane still refuses before dispatch', () => {
  const geminiSse = (chunks: readonly unknown[]) => () => new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  const unsupported = (error: unknown) => error instanceof RouterError && error.data.kind === 'Configuration' && error.data.subkind === 'UnsupportedRequest';
  async function drained(stream: AsyncIterable<{ readonly text?: string }>): Promise<string> {
    let text = '';
    for await (const delta of stream) text += delta.text ?? '';
    return text;
  }

  it('refuses another provider\'s signed reasoning on a Chat host that declares no reasoning replay, at any policy', async () => {
    const source = createRouter({ routes: [{ provider: anthropic({ apiKey: 'k', baseUrl: 'https://anthropic.test', maxOutputTokens: 1024, fetch: async () => Response.json({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'thinking', thinking: 'SIGNED-THOUGHT', signature: 'opaque-signature' }, { type: 'text', text: 'First answer.' }],
    }) }), model: 'claude-test' }] });
    const first = await SDK_LANES[1]!.create(source, { messages: [{ role: 'user', content: 'Hello' }] });
    assert.ok(first.assistant);
    const request = { messages: [{ role: 'user' as const, content: 'Hello' }, first.assistant, { role: 'user' as const, content: 'Continue.' }] };
    for (const capabilities of [['toolCalling'] as const, undefined]) {
      for (const lane of SDK_LANES) {
        for (const fidelity of ['strict', 'best_effort'] as const) {
          const target = scripted([]);
          const router = createRouter({
            routes: [{ provider: openAiCompatible({ name: 'generic', apiKey: 'k', baseUrl: 'https://generic.test', fetch: target.fetch, ...(capabilities === undefined ? {} : { capabilities: [...capabilities] }) }), model: 'target-model' }],
          });
          const label = `capabilities=${String(capabilities)} lane=${lane.name} fidelity=${fidelity}`;
          // The Chat lane refuses as a Configuration error, the canonical lane as the FidelityError itself.
          const refused = (error: unknown) => error instanceof RouterError ? error.data.kind === 'Configuration' : error instanceof FidelityError;
          await assert.rejects(lane.create(router, request, { fidelity }), refused, label);
          await assert.rejects(drained(lane.stream(router, request, { fidelity })), refused, label);
          assert.equal(target.calls.length, 0, label);
        }
      }
    }
  });

  it('refuses several candidates from the call or a client\'s defaults on the Chat lane, before anything is published', async () => {
    const hi = [{ role: 'user' as const, content: 'Hi' }];
    const cases = [
      { label: 'openai chat_completions defaults', provider: (fetch: typeof globalThis.fetch) => openai({ apiKey: 'k', baseUrl: 'https://openai.test', api: 'chat_completions', defaultArgs: { n: 2 }, fetch }), model: 'gpt-test', request: { messages: hi } },
      { label: 'openai responses defaults', provider: (fetch: typeof globalThis.fetch) => openai({ apiKey: 'k', baseUrl: 'https://openai.test', defaultArgs: { n: 2 }, fetch }), model: 'gpt-test', request: { messages: hi } },
      { label: 'openai per call', provider: (fetch: typeof globalThis.fetch) => openai({ apiKey: 'k', baseUrl: 'https://openai.test', api: 'chat_completions', fetch }), model: 'gpt-test', request: { messages: hi, providerOptions: { openai: { n: 2 } } } },
      { label: 'google defaults', provider: (fetch: typeof globalThis.fetch) => google({ apiKey: 'k', defaultArgs: { generationConfig: { candidateCount: 2 } }, fetch }), model: 'gemini-2.5-flash', request: { messages: hi } },
      { label: 'google per call', provider: (fetch: typeof globalThis.fetch) => google({ apiKey: 'k', fetch }), model: 'gemini-2.5-flash', request: { messages: hi, providerOptions: { google: { generationConfig: { candidateCount: 2 } } } } },
      { label: 'openAiCompatible defaults', provider: (fetch: typeof globalThis.fetch) => openAiCompatible({ name: 'generic', apiKey: 'k', baseUrl: 'https://generic.test', defaultArgs: { n: 2 }, fetch }), model: 'target-model', request: { messages: hi } },
    ];
    const several = (error: unknown) => unsupported(error) && /several response candidates/u.test((error as Error).message);
    for (const { label, provider, model, request } of cases) {
      const calls = scripted([]);
      const router = createRouter({ routes: [{ provider: provider(calls.fetch), model }] });
      await assert.rejects(chat(router, request), several, label);
      let published = '';
      await assert.rejects(async () => { for await (const delta of stream(router, request)) published += delta.text ?? ''; }, several, label);
      assert.equal(published, '', label);
      assert.equal(calls.calls.length, 0, label);
    }
  });

  it('serves one candidate when the call replaces a client\'s several-candidate default', async () => {
    const openaiCalls = scripted([completion({ content: 'ok' })]);
    const openaiRouter = createRouter({ routes: [{ provider: openai({ apiKey: 'k', baseUrl: 'https://openai.test', api: 'chat_completions', defaultArgs: { n: 2 }, fetch: openaiCalls.fetch }), model: 'gpt-test' }] });
    await chat(openaiRouter, { messages: [{ role: 'user', content: 'Hi' }], providerOptions: { openai: { n: 1 } } });
    assert.equal(openaiCalls.calls[0]?.body['n'], 1);
    const googleCalls = scripted([geminiSse([{ modelVersion: 'gemini-2.5-flash', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }])]);
    const googleRouter = createRouter({ routes: [{ provider: google({ apiKey: 'k', defaultArgs: { generationConfig: { candidateCount: 2 } }, fetch: googleCalls.fetch }), model: 'gemini-2.5-flash' }] });
    assert.equal(await drained(stream(googleRouter, { messages: [{ role: 'user', content: 'Hi' }], providerOptions: { google: { generationConfig: { candidateCount: 1 } } } })), 'ok');
    assert.deepEqual((googleCalls.calls[0]?.body['generationConfig'] as Record<string, unknown> | undefined)?.['candidateCount'], 1);
  });
});

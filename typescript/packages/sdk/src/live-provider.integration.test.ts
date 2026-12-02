import { anthropic } from '@tokedex/anthropic';
import { createRouter, respond, streamResponse, type TokedexRouter } from '@tokedex/core';
import {
  isCandidateModelStreamEvent,
  outputText,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
} from '@tokedex/core/ir';
import { google } from '@tokedex/google';
import { openai } from '@tokedex/openai';
import assert from 'node:assert/strict';
import { describe, it, test } from 'vitest';

function environment(name: string): string | undefined {
  return globalThis.process?.env[name];
}

const LIVE = environment('TOKEDEX_LIVE_PROVIDER_TESTS') === '1';
const live = LIVE ? describe : describe.skip;

function assertCompletedBufferedResponse(response: { readonly status: unknown }, operation: string): void {
  assert.equal(response.status, 'completed', `${operation} response must complete`);
}

async function createResponse(router: TokedexRouter, request: CanonicalResponseRequest): Promise<CanonicalResponse> {
  const { responses } = await respond(router, request);
  assert.equal(responses.length, 1);
  return responses[0]!;
}

async function* streamResponseEvents(router: TokedexRouter, request: CanonicalResponseRequest): AsyncGenerator<CanonicalStreamEvent, void, void> {
  for await (const wrapped of streamResponse(router, { ...request, stream: true })) {
    assert.ok(isCandidateModelStreamEvent(wrapped));
    yield wrapped.event;
  }
}

test('live provider conformance rejects incomplete buffered responses before content checks', () => {
  assert.throws(
    () => assertCompletedBufferedResponse({ status: 'incomplete' }, 'basic'),
    /basic response must complete/u,
  );
});

/**
 * Opt-in, network-only provider smoke/conformance coverage. These tests never
 * import the gateway or any database package and make only provider API calls.
 */
live('live canonical provider integration (no database writes)', () => {
  const cases = [
    {
      name: 'OpenAI Responses',
      key: environment('OPENAI_API_KEY'),
      model: environment('TOKEDEX_OPENAI_TEST_MODEL') ?? 'gpt-5-mini',
      provider: () => openai(),
      reasoning: { effort: 'low' },
      reasoningMaxOutputTokens: 2_048,
      basicReasoning: { effort: 'low' },
      basicMaxOutputTokens: 512,
      toolReasoning: { effort: 'low' },
      toolMaxOutputTokens: 1_024,
      finalMaxOutputTokens: 1_024,
    },
    {
      name: 'Anthropic Messages',
      key: environment('ANTHROPIC_API_KEY'),
      model: environment('TOKEDEX_ANTHROPIC_TEST_MODEL') ?? 'claude-sonnet-4-5',
      provider: () => anthropic(),
      reasoning: { budgetTokens: 1_024 },
      reasoningMaxOutputTokens: 2_048,
      basicReasoning: undefined,
      basicMaxOutputTokens: 512,
      toolReasoning: undefined,
      toolMaxOutputTokens: 1_024,
      finalMaxOutputTokens: 1_024,
    },
    {
      name: 'Gemini generateContent',
      key: environment('GEMINI_API_KEY') ?? environment('GOOGLE_AI_API_KEY') ?? environment('GOOGLE_API_KEY'),
      model: environment('TOKEDEX_GOOGLE_TEST_MODEL') ?? 'gemini-2.5-flash',
      provider: () => google(),
      reasoning: { budgetTokens: 256 },
      reasoningMaxOutputTokens: 1_024,
      basicReasoning: undefined,
      basicMaxOutputTokens: 512,
      toolReasoning: undefined,
      toolMaxOutputTokens: 1_024,
      finalMaxOutputTokens: 1_024,
    },
  ] as const satisfies readonly {
    readonly name: string;
    readonly key: string | undefined;
    readonly model: string;
    readonly provider: () => ReturnType<typeof openai>;
    readonly reasoning: NonNullable<CanonicalResponseRequest['reasoning']>;
    readonly reasoningMaxOutputTokens: number;
    readonly basicReasoning: NonNullable<CanonicalResponseRequest['reasoning']> | undefined;
    readonly basicMaxOutputTokens: number;
    readonly toolReasoning: NonNullable<CanonicalResponseRequest['reasoning']> | undefined;
    readonly toolMaxOutputTokens: number;
    readonly finalMaxOutputTokens: number;
  }[];

  for (const providerCase of cases) {
    it.skipIf(providerCase.key === undefined ? 'provider API key is not set' : false)(providerCase.name, async () => {
      const router = createRouter({ routes: [{ provider: providerCase.provider(), model: providerCase.model }] });
      const response = await createResponse(router, {
        model: providerCase.model,
        input: 'Reply with exactly: canonical-ok',
        ...(providerCase.basicReasoning === undefined ? {} : { reasoning: providerCase.basicReasoning }),
        maxOutputTokens: providerCase.basicMaxOutputTokens,
      });
      assert.equal(response.object, 'response');
      assertCompletedBufferedResponse(response, 'basic');
      assert.ok(response.output.length > 0);
      assert.match(outputText(response).toLowerCase(), /canonical-ok/);

      const events = [];
      for await (const event of streamResponseEvents(router, {
        model: providerCase.model,
        input: 'Reply with exactly: stream-ok',
        ...(providerCase.basicReasoning === undefined ? {} : { reasoning: providerCase.basicReasoning }),
        maxOutputTokens: providerCase.basicMaxOutputTokens,
      })) events.push(event);
      const streamedText = events
        .map((event) => event.type === 'response.output_text.delta' ? event.delta ?? '' : '')
        .join('');
      assert.match(streamedText.toLowerCase(), /stream-ok/);
      assert.ok(events.some((event) => event.type === 'response.completed'));
      assert.equal(events.some((event) => event.type === 'response.incomplete'), false);

      const reasoned = await createResponse(router, {
        model: providerCase.model,
        input: 'Reason briefly, then answer: what is 2 + 2?',
        reasoning: providerCase.reasoning,
        maxOutputTokens: providerCase.reasoningMaxOutputTokens,
      });
      assertCompletedBufferedResponse(reasoned, 'reasoned');
      assert.ok(reasoned.output.some((item) => item.type === 'reasoning'));
      assert.match(outputText(reasoned).toLowerCase(), /4/);

      const tools = [{
        type: 'function' as const,
        name: 'lookup',
        description: 'Return a test value for the requested key.',
        parameters: {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key'],
          additionalProperties: false,
        },
        strict: true,
      }];
      const toolRequest = { type: 'message' as const, role: 'user' as const, content: 'Call lookup with key "canonical-tool". Do not answer directly.' };
      const toolTurn = await createResponse(router, {
        model: providerCase.model,
        input: [toolRequest],
        tools,
        toolChoice: { type: 'function', name: 'lookup' },
        ...(providerCase.toolReasoning === undefined ? {} : { reasoning: providerCase.toolReasoning }),
        maxOutputTokens: providerCase.toolMaxOutputTokens,
      });
      assertCompletedBufferedResponse(toolTurn, 'tool');
      const call = toolTurn.output.find((item) => item.type === 'function_call');
      assert.ok(call !== undefined);
      assert.equal(call.name, 'lookup');
      assert.doesNotThrow(() => JSON.parse(call.arguments));

      const toolEvents = [];
      for await (const event of streamResponseEvents(router, {
        model: providerCase.model,
        input: [toolRequest],
        tools,
        toolChoice: { type: 'function', name: 'lookup' },
        ...(providerCase.toolReasoning === undefined ? {} : { reasoning: providerCase.toolReasoning }),
        maxOutputTokens: providerCase.toolMaxOutputTokens,
      })) toolEvents.push(event);
      const streamedArguments = toolEvents.find((event) => event.type === 'response.function_call_arguments.done');
      assert.ok(streamedArguments?.type === 'response.function_call_arguments.done');
      assert.doesNotThrow(() => JSON.parse(streamedArguments.value ?? ''));
      assert.ok(toolEvents.some((event) => event.type === 'response.completed'));
      assert.equal(toolEvents.some((event) => event.type === 'response.incomplete'), false);

      const finalTurn = await createResponse(router, {
        model: providerCase.model,
        input: [
          toolRequest,
          ...toolTurn.output,
          { type: 'function_call_output', callId: call.callId, output: 'canonical-tool-ok' },
          { type: 'message', role: 'user', content: 'Now answer with exactly: canonical-tool-ok' },
        ],
        tools,
        toolChoice: 'none',
        ...(providerCase.toolReasoning === undefined ? {} : { reasoning: providerCase.toolReasoning }),
        maxOutputTokens: providerCase.finalMaxOutputTokens,
      });
      assertCompletedBufferedResponse(finalTurn, 'final');
      assert.match(outputText(finalTurn).toLowerCase(), /canonical-tool-ok/);
    });
  }
});

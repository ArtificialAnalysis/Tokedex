// The shared cases for retrying a provider in place on a follow-up turn,
// exported to `conformance/vectors/provider-routing/` and run by every engine.
//
// - FOLLOW_UP_TURN_CASES: which requests are follow-up turns, on the canonical
//   request and through each client dialect's public request decoder.
// - FOLLOW_UP_RETRY_CASES: after one failed native call, whether the engine
//   retries the same deployment and how long it waits first, or moves on.
//
// Expected values are written by hand from spec/failover.md, never computed
// from an implementation. Models, ids and tools are invented.

import type { CanonicalResponseRequest } from '@tokedex/core/ir';

/** The canonical request fields the follow-up predicate reads. */
export type FollowUpTurnRequest = Pick<CanonicalResponseRequest, 'input'>
  & Partial<Pick<CanonicalResponseRequest, 'previousResponseId' | 'conversation' | 'instructions'>>;

export interface CanonicalFollowUpTurnCase {
  readonly name: string;
  readonly request: FollowUpTurnRequest;
  /** The call resumes engine-held state: a serving receipt, a continuation lease or restored tool custody. */
  readonly continuation?: true;
  /** Whether the request is a follow-up turn. */
  readonly expected: boolean;
}

export interface DialectFollowUpTurnCase {
  readonly name: string;
  /** The model the call addresses; for Gemini it is the URL path's, not a body field. */
  readonly model: string;
  /** The public request body, decoded by the dialect's own public request decoder. */
  readonly body: Readonly<Record<string, unknown>>;
  readonly expected: boolean;
}

export interface FollowUpTurnCases {
  readonly canonical: readonly CanonicalFollowUpTurnCase[];
  readonly dialects: readonly {
    readonly clientDialectId: 'openai.chat-completions' | 'openai.responses' | 'anthropic.messages' | 'google.generate-content';
    readonly cases: readonly DialectFollowUpTurnCase[];
  }[];
}

const MODEL = 'fixture/follow-up-model';
const user = (text = 'What is the answer?') => ({ type: 'message', role: 'user', content: text }) as const;
const assistant = (text = 'Let me check.') => ({
  type: 'message', role: 'assistant', assistantMessageId: 'msg_fixture', content: [{ type: 'output_text', text, annotations: [] }],
}) as const;
const call = { type: 'function_call', assistantMessageId: 'msg_fixture', callId: 'call_fixture', callIdSource: 'provider', name: 'lookup', arguments: '{}' } as const;
const callOutput = { type: 'function_call_output', callId: 'call_fixture', output: '42' } as const;

const canonical = (name: string, request: FollowUpTurnRequest, expected: boolean, continuation?: true): CanonicalFollowUpTurnCase =>
  continuation === undefined ? { name, request, expected } : { name, request, continuation, expected };

const turn = (name: string, body: Readonly<Record<string, unknown>>, expected: boolean): DialectFollowUpTurnCase =>
  ({ name, model: MODEL, body, expected });

export const FOLLOW_UP_TURN_CASES: FollowUpTurnCases = Object.freeze({
  canonical: Object.freeze([
    // First turns.
    canonical('a string input is a first turn', { input: 'What is the answer?' }, false),
    canonical('one user message is a first turn', { input: [user()] }, false),
    canonical('system and developer messages before a user message are a first turn', {
      input: [{ type: 'message', role: 'system', content: 'Be brief.' }, { type: 'message', role: 'developer', content: 'Answer in one line.' }, user()],
    }, false),
    canonical('instructions are not history', { input: [user()], instructions: 'Be brief.' }, false),
    canonical('tools a user adds are a first turn', { input: [user(), { type: 'additional_tools', role: 'user', tools: [] }] }, false),
    canonical('a compaction trigger is a first turn', { input: [user(), { type: 'compaction_trigger', payload: {} }] }, false),
    canonical('token ids are a first turn', { input: { type: 'token_ids', tokenIds: [1, 2, 3] } }, false),
    canonical('a batch of prompts is a first turn', { input: { type: 'prompt_batch', prompts: ['one', 'two'] } }, false),

    // Follow-ups: history in the input.
    canonical('an earlier assistant message is a follow-up', { input: [user(), assistant(), user('And then?')] }, true),
    // A prefill, or few-shot assistant turns a caller wrote, count too: only the retry policy changes.
    canonical('a trailing assistant message is a follow-up', { input: [user(), assistant('The answer is')] }, true),
    canonical('a function call and its output are a follow-up', { input: [user(), call, callOutput] }, true),
    canonical('a function call output alone is a follow-up', { input: [callOutput] }, true),
    canonical('a reasoning item is a follow-up', {
      input: [user(), { type: 'reasoning', assistantMessageId: 'msg_fixture', content: [], summary: [{ type: 'summary_text', text: 'Looked it up.' }] }, user('And then?')],
    }, true),
    canonical('a custom tool call output is a follow-up', { input: [{ type: 'custom_tool_call_output', callId: 'call_fixture', output: 'done' }] }, true),
    canonical('a hosted tool call is a follow-up', {
      input: [user(), { type: 'web_search_call', assistantMessageId: 'msg_fixture', action: { type: 'search', query: 'answer' } }, user('And then?')],
    }, true),
    canonical('tools the assistant added are a follow-up', {
      input: [user(), { type: 'additional_tools', role: 'assistant', assistantMessageId: 'msg_fixture', tools: [] }],
    }, true),
    canonical('a compaction item is a follow-up', { input: [{ type: 'compaction', assistantMessageId: 'msg_fixture', encryptedContent: 'fixture-compaction' }, user()] }, true),
    canonical('a context compaction marker is a follow-up', { input: [{ type: 'context_compaction', assistantMessageId: 'msg_fixture' }, user()] }, true),
    canonical('an item reference is a follow-up', { input: [{ type: 'item_reference', id: 'msg_fixture' }, user()] }, true),
    // A native block with no canonical form is kept for replay of a conversation.
    canonical('an opaque native block is a follow-up', {
      input: [user(), { type: 'opaque', dialect: 'anthropic.messages', nativeType: 'fixture_block', data: { type: 'fixture_block' } }],
    }, true),

    // Follow-ups: state held elsewhere.
    canonical('a previous response id is a follow-up', { input: 'And then?', previousResponseId: 'resp_fixture' }, true),
    canonical('a conversation is a follow-up', { input: 'And then?', conversation: 'conv_fixture' }, true),
    canonical('a request that resumes a stored continuation is a follow-up', { input: [user()] }, true, true),
  ]),
  dialects: Object.freeze<FollowUpTurnCases['dialects']>([
    {
      clientDialectId: 'openai.chat-completions',
      cases: [
        turn('a user message is a first turn', { model: MODEL, messages: [{ role: 'user', content: 'What is the answer?' }] }, false),
        turn('system and developer messages are a first turn', {
          model: MODEL,
          messages: [{ role: 'system', content: 'Be brief.' }, { role: 'developer', content: 'Answer in one line.' }, { role: 'user', content: 'What is the answer?' }],
        }, false),
        turn('an earlier assistant turn is a follow-up', {
          model: MODEL,
          messages: [{ role: 'user', content: 'What is the answer?' }, { role: 'assistant', content: 'Let me check.' }, { role: 'user', content: 'And then?' }],
        }, true),
        turn('tool calls and their results are a follow-up', {
          model: MODEL,
          messages: [
            { role: 'user', content: 'What is the answer?' },
            { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'call_fixture', content: '42' },
          ],
          tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
        }, true),
        turn('a trailing assistant message is a follow-up', {
          model: MODEL,
          messages: [{ role: 'user', content: 'What is the answer?' }, { role: 'assistant', content: 'The answer is' }],
        }, true),
      ],
    },
    {
      clientDialectId: 'openai.responses',
      cases: [
        turn('a string input is a first turn', { model: MODEL, input: 'What is the answer?' }, false),
        turn('one user message in an array is a first turn', { model: MODEL, input: [{ type: 'message', role: 'user', content: 'What is the answer?' }] }, false),
        turn('a previous response id is a follow-up', { model: MODEL, input: 'And then?', previous_response_id: 'resp_fixture' }, true),
        turn('an assistant message is a follow-up', {
          model: MODEL,
          input: [
            { type: 'message', role: 'user', content: 'What is the answer?' },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Let me check.', annotations: [] }] },
            { type: 'message', role: 'user', content: 'And then?' },
          ],
        }, true),
        turn('a function call and its output are a follow-up', {
          model: MODEL,
          input: [
            { type: 'message', role: 'user', content: 'What is the answer?' },
            { type: 'function_call', call_id: 'call_fixture', name: 'lookup', arguments: '{}' },
            { type: 'function_call_output', call_id: 'call_fixture', output: '42' },
          ],
          tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
        }, true),
        turn('a reasoning item is a follow-up', {
          model: MODEL,
          input: [
            { type: 'message', role: 'user', content: 'What is the answer?' },
            { type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: 'Looked it up.' }] },
            { type: 'message', role: 'user', content: 'And then?' },
          ],
        }, true),
        turn('an item reference is a follow-up', {
          model: MODEL,
          input: [{ type: 'item_reference', id: 'msg_fixture' }, { type: 'message', role: 'user', content: 'And then?' }],
        }, true),
      ],
    },
    {
      clientDialectId: 'anthropic.messages',
      cases: [
        turn('a user message is a first turn', { model: MODEL, max_tokens: 256, messages: [{ role: 'user', content: 'What is the answer?' }] }, false),
        turn('a system prompt is a first turn', { model: MODEL, max_tokens: 256, system: 'Be brief.', messages: [{ role: 'user', content: 'What is the answer?' }] }, false),
        turn('an earlier assistant turn is a follow-up', {
          model: MODEL,
          max_tokens: 256,
          messages: [{ role: 'user', content: 'What is the answer?' }, { role: 'assistant', content: 'Let me check.' }, { role: 'user', content: 'And then?' }],
        }, true),
        turn('tool use and its result are a follow-up', {
          model: MODEL,
          max_tokens: 256,
          messages: [
            { role: 'user', content: 'What is the answer?' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture', content: '42' }] },
          ],
          tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
        }, true),
        turn('an assistant prefill is a follow-up', {
          model: MODEL,
          max_tokens: 256,
          messages: [{ role: 'user', content: 'What is the answer?' }, { role: 'assistant', content: 'The answer is' }],
        }, true),
        // A user turn written by the caller, but one that answers a tool call an earlier turn made.
        turn('a user turn holding only a tool result is a follow-up', {
          model: MODEL,
          max_tokens: 256,
          messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture', content: '42' }] }],
          tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
        }, true),
      ],
    },
    {
      clientDialectId: 'google.generate-content',
      cases: [
        turn('a user turn is a first turn', { contents: [{ role: 'user', parts: [{ text: 'What is the answer?' }] }] }, false),
        turn('a system instruction is a first turn', {
          systemInstruction: { parts: [{ text: 'Be brief.' }] },
          contents: [{ role: 'user', parts: [{ text: 'What is the answer?' }] }],
        }, false),
        turn('an earlier model turn is a follow-up', {
          contents: [
            { role: 'user', parts: [{ text: 'What is the answer?' }] },
            { role: 'model', parts: [{ text: 'Let me check.' }] },
            { role: 'user', parts: [{ text: 'And then?' }] },
          ],
        }, true),
        turn('a function call and its response are a follow-up', {
          contents: [
            { role: 'user', parts: [{ text: 'What is the answer?' }] },
            { role: 'model', parts: [{ functionCall: { name: 'lookup', args: {} } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { result: '42' } } }] },
          ],
          tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object', properties: {} } }] }],
        }, true),
        // With no function call before it, the response names its call by id.
        turn('a function response alone is a follow-up', {
          contents: [{ role: 'user', parts: [{ functionResponse: { id: 'call_fixture', name: 'lookup', response: { result: '42' } } }] }],
          tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object', properties: {} } }] }],
        }, true),
      ],
    },
  ]),
});

/** A routing strategy's `followUpRetry`. */
export interface FollowUpRetryPolicy {
  readonly attemptsPerDeployment: number;
  readonly backoffMs: readonly number[];
  readonly maxRetryAfterMs: number;
}

/** The failure classes an engine assigns to a failed native call, as `withinGroupRetryableFailureClasses` names them. */
export type FollowUpFailureClass = 'provider-unavailable' | 'rate-limited' | 'timeout' | 'transport-error';

/** One failed native call, as the retry decision reads it. */
export interface FollowUpRetryFailure {
  /** The engine's failure class, or null for any failure outside the four (a 400, a context-length refusal, an invalid response, an abort). */
  readonly class: FollowUpFailureClass | null;
  readonly statusCode?: number;
  /** The provider error's subkind, where it matters to the decision. */
  readonly subkind?: 'Authentication' | 'PermissionDenied' | 'BadRequest' | 'ContextWindowExceeded';
  /** The provider client marked the failure as a fault of the credential it signed with. */
  readonly credentialFault?: true;
  /** The provider refused state another host signed. */
  readonly signedStateRejected?: true;
  /** The provider's Retry-After, in milliseconds. */
  readonly retryAfterMs?: number;
}

export interface FollowUpRetryCase {
  readonly name: string;
  /** Token counting and Batch submission are never retried in place. */
  readonly operation: 'create' | 'stream' | 'count-tokens' | 'batch-create';
  readonly followUp: boolean;
  /** The serving Group's strategy's `followUpRetry`, or null when it declares none. */
  readonly policy: FollowUpRetryPolicy | null;
  /** Native calls this visit has made on the deployment, the failed one included. */
  readonly triesOnDeployment: number;
  /** Native calls the request has made in all, the failed one included. */
  readonly nativeCalls: number;
  /** A stream had already sent public output when it failed. */
  readonly committed: boolean;
  /** Milliseconds left before the request deadline, or null when it has none. */
  readonly remainingMs: number | null;
  readonly failure: FollowUpRetryFailure;
  /** Retry the same deployment after `waitMs`, or move on: today's failover rules decide what follows. */
  readonly expected: { readonly action: 'retry'; readonly waitMs: number } | { readonly action: 'move-on' };
}

const POLICY: FollowUpRetryPolicy = Object.freeze({ attemptsPerDeployment: 3, backoffMs: Object.freeze([500, 1000]), maxRetryAfterMs: 10_000 });
const UNAVAILABLE: FollowUpRetryFailure = Object.freeze({ class: 'provider-unavailable', statusCode: 503 });

type CaseInput = Partial<Omit<FollowUpRetryCase, 'name' | 'expected'>>;
const retryCase = (name: string, input: CaseInput, expected: FollowUpRetryCase['expected']): FollowUpRetryCase => ({
  name,
  operation: input.operation ?? 'create',
  followUp: input.followUp ?? true,
  policy: input.policy === undefined ? POLICY : input.policy,
  triesOnDeployment: input.triesOnDeployment ?? 1,
  nativeCalls: input.nativeCalls ?? input.triesOnDeployment ?? 1,
  committed: input.committed ?? false,
  remainingMs: input.remainingMs === undefined ? null : input.remainingMs,
  failure: input.failure ?? UNAVAILABLE,
  expected,
});
const wait = (waitMs: number) => ({ action: 'retry' as const, waitMs });
const moveOn = { action: 'move-on' as const };

export const FOLLOW_UP_RETRY_CASES: readonly FollowUpRetryCase[] = Object.freeze([
  // Tries and backoff.
  retryCase('a follow-up that fails once waits the first backoff', {}, wait(500)),
  retryCase('the second failure on a deployment waits the second backoff', { triesOnDeployment: 2 }, wait(1000)),
  retryCase('the last try on a deployment moves on', { triesOnDeployment: 3 }, moveOn),
  retryCase('a policy of four tries waits each backoff in turn', {
    policy: { attemptsPerDeployment: 4, backoffMs: [100, 200, 400], maxRetryAfterMs: 10_000 }, triesOnDeployment: 3,
  }, wait(400)),

  // Which calls retry.
  retryCase('a first turn moves on after one try', { followUp: false }, moveOn),
  retryCase('a strategy without a follow-up retry moves on', { policy: null }, moveOn),
  retryCase('a stream that has not committed retries in place', { operation: 'stream' }, wait(500)),
  retryCase('a committed stream is never retried', { operation: 'stream', committed: true }, moveOn),
  retryCase('token counting is never retried in place', { operation: 'count-tokens' }, moveOn),
  retryCase('a Batch submission is never retried in place', { operation: 'batch-create' }, moveOn),

  // Which failures retry.
  retryCase('a rate limit retries', { failure: { class: 'rate-limited', statusCode: 429 } }, wait(500)),
  retryCase('a timeout retries', { failure: { class: 'timeout' } }, wait(500)),
  retryCase('a transport error retries', { failure: { class: 'transport-error' } }, wait(500)),
  retryCase('a failure outside the four classes moves on', { failure: { class: null, statusCode: 400, subkind: 'BadRequest' } }, moveOn),
  retryCase('a context-length refusal moves on', { failure: { class: null, statusCode: 400, subkind: 'ContextWindowExceeded' } }, moveOn),
  retryCase('a rejected signed state moves on', { failure: { class: null, statusCode: 400, subkind: 'BadRequest', signedStateRejected: true } }, moveOn),
  // Credential and account faults: another try signs the same way. They are
  // classed provider-unavailable for failover, so the check comes first.
  retryCase('a 401 moves on at once', { failure: { class: 'provider-unavailable', statusCode: 401, subkind: 'Authentication' } }, moveOn),
  retryCase('a 403 moves on at once', { failure: { class: 'provider-unavailable', statusCode: 403, subkind: 'PermissionDenied' } }, moveOn),
  retryCase('a 402 moves on at once', { failure: { class: 'provider-unavailable', statusCode: 402 } }, moveOn),
  retryCase('a 412 moves on at once', { failure: { class: 'provider-unavailable', statusCode: 412 } }, moveOn),
  retryCase('a model the provider does not serve moves on at once', { failure: { class: 'provider-unavailable', statusCode: 404, subkind: 'BadRequest' } }, moveOn),
  retryCase('an authentication failure without a status moves on at once', { failure: { class: 'provider-unavailable', subkind: 'Authentication' } }, moveOn),
  retryCase('the credential fault marker wins over a retryable class', {
    failure: { class: 'rate-limited', statusCode: 429, credentialFault: true },
  }, moveOn),

  // Retry-After.
  retryCase('a Retry-After replaces the backoff', { failure: { class: 'rate-limited', statusCode: 429, retryAfterMs: 2000 } }, wait(2000)),
  retryCase('a Retry-After shorter than the backoff replaces it too', {
    triesOnDeployment: 2, failure: { class: 'rate-limited', statusCode: 429, retryAfterMs: 300 },
  }, wait(300)),
  retryCase('a Retry-After of zero retries at once', { failure: { class: 'rate-limited', statusCode: 429, retryAfterMs: 0 } }, wait(0)),
  retryCase('a Retry-After at the cap is waited out', { failure: { class: 'rate-limited', statusCode: 429, retryAfterMs: 10_000 } }, wait(10_000)),
  retryCase('a Retry-After above the cap moves on', { failure: { class: 'rate-limited', statusCode: 429, retryAfterMs: 10_001 } }, moveOn),
  retryCase('a Retry-After on the last try still moves on', {
    triesOnDeployment: 3, failure: { class: 'rate-limited', statusCode: 429, retryAfterMs: 0 },
  }, moveOn),

  // The deadline and the request's native call cap.
  retryCase('a wait that fits the time left is waited', { remainingMs: 500 }, wait(500)),
  retryCase('a wait longer than the time left moves on', { remainingMs: 499 }, moveOn),
  retryCase('a Retry-After longer than the time left moves on', {
    remainingMs: 1000, failure: { class: 'rate-limited', statusCode: 429, retryAfterMs: 2000 },
  }, moveOn),
  retryCase('the fifteenth native call of a request may still be retried', { nativeCalls: 15 }, wait(500)),
  retryCase('the sixteenth native call of a request is never retried', { nativeCalls: 16 }, moveOn),
]);

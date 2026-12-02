import assert from 'node:assert/strict';
import { test } from 'vitest';

import { providerFallbackServedModel, providerBilledAttempts } from './billed-attempts.js';

function iteration(type: string, model: string | null, input: number, output: number, cached = 0, written = 0) {
  return { type, model, input_tokens: input, output_tokens: output, cache_read_input_tokens: cached, cache_creation_input_tokens: written };
}
function fallbackResponse(iterations: unknown, usage = { inputTokens: 9, outputTokens: 7, totalTokens: 16 }) {
  return { id: 'native', model: 'claude-opus', status: 'completed', output: [], usage, extensions: { 'anthropic.messages': { usage: { effective: { iterations } } } } } as never;
}
test('the attempts a fallback turn billed are listed for the spend ledger in the order they ran, and nothing when no fallback ran', () => {
  const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output, cachedInputTokens: 0, cacheCreationInputTokens: 0 });
  // Anthropic's `input_tokens` excludes cache reads and writes; the ledger prices gross input.
  assert.deepEqual(providerBilledAttempts(fallbackResponse([{ type: 'message', model: null, input_tokens: 100, output_tokens: 0 }, iteration('fallback_message', 'claude-opus', 200, 40, 50, 5)]), 'claude-fable'), [
    { model: 'claude-fable', usage: usage(100, 0) },
    { model: 'claude-opus', usage: { ...usage(255, 40), cachedInputTokens: 50, cacheCreationInputTokens: 5 } },
  ]);
  assert.deepEqual(providerBilledAttempts(fallbackResponse([iteration('message', 'claude-fable', 1, 1), iteration('fallback_message', null, 2, 2)]), 'claude-fable')?.map((entry) => entry.model), ['claude-fable', undefined]);
  assert.equal(providerBilledAttempts(fallbackResponse([iteration('message', 'claude-fable', 1, 1)]), 'claude-fable'), undefined);
  assert.equal(providerBilledAttempts(fallbackResponse(null), 'claude-fable'), undefined);
  assert.equal(providerBilledAttempts(undefined, 'claude-fable'), undefined);
});

test('the model that served a turn is a named fallback target only when the response says that target served', () => {
  const boundary = (to: unknown) => ({ type: 'opaque', dialect: 'anthropic.messages', nativeType: 'fallback', data: { type: 'fallback', from: { model: 'lark-2' }, to } });
  const response = (model: string, output: readonly unknown[] = []) => ({ id: 'native', model, status: 'completed', output: [{ type: 'message' }, ...output], usage: { inputTokens: 9, outputTokens: 7, totalTokens: 16 } }) as never;
  const targets = [{ model: 'lark-2-mini' }, { model: 'lark-2-nano' }];
  const served = (reply: unknown, declared: readonly { readonly model: string | undefined }[] = targets) => providerFallbackServedModel(reply as never, 'lark-2', declared);
  // The response names the target, or opened under the dispatched model's name and handed off to it later.
  assert.equal(served(response('lark-2-mini')), 'lark-2-mini');
  assert.equal(served(response('lark-2-mini', [boundary({ model: 'lark-2-mini' })])), 'lark-2-mini');
  assert.equal(served(response('lark-2', [boundary({ model: 'lark-2-mini' })])), 'lark-2-mini');
  assert.equal(served(response('lark-2', [boundary({ model: 'lark-2-mini' }), boundary({ model: 'lark-2-nano' })])), 'lark-2-nano', 'the last handoff');
  // The dispatched model served.
  assert.equal(served(response('lark-2')), undefined);
  // A model string that is no named target is never a price key: a dated id, a handoff to a model the request did not name.
  assert.equal(served(response('lark-2-20990101')), undefined);
  assert.equal(served(response('lark-2', [boundary({ model: 'lark-3' })])), undefined);
  assert.equal(served(response('lark-2-mini', [boundary({ model: 'lark-3' })])), undefined);
  // Nor is a target's name, in a request that named no fallback or left the choice to the provider.
  assert.equal(served(response('lark-2-mini'), []), undefined);
  assert.equal(served(response('lark-2-mini'), [{ model: undefined }]), undefined);
  // Only a fallback boundary hands a turn off.
  assert.equal(served(response('lark-2', [{ ...boundary({ model: 'lark-2-mini' }), nativeType: 'redacted_thinking' }])), undefined);
  assert.equal(served(response('lark-2', [boundary({ model: 7 }), boundary(null)])), undefined);
  assert.equal(served(undefined), undefined);
});

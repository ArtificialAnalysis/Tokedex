import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { FidelityError, type FidelityDecision, type InputItem, type ProviderReplayState } from '@tokedex/core/ir';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getCompiledProviderConfiguration } from '../../provider-runtime-assets/src/compiled-runtime-authority.js';
import { createEngineClient } from './serving/client.fixtures.js';

const authority = getCompiledProviderConfiguration();
// Each case reads its target's own continuation domain, so a Messages host
// with its own signatures (MiniMax, xAI) is never the native Anthropic target.
const NATIVE_DOMAIN: Readonly<Record<string, string>> = { 'anthropic.messages': 'anthropic.messages.conversation' };
const groupFor = (dialect: string) => {
  const group = authority.deploymentGroups.find((candidate) => candidate.enabled && candidate.addressable !== false
    && candidate.clientDialectId === 'openai.responses' && candidate.operations.every((slice) => slice.providerDialectId === dialect)
    && (NATIVE_DOMAIN[dialect] === undefined || singleWireOperation(candidate).continuationDomainId === NATIVE_DOMAIN[dialect])
    // Every case continues a tool call, so the route must admit the function round trip: only the state under test refuses.
    && candidate.deploymentIds.length === 1 && candidate.capabilities.includes('conversation.history') && candidate.capabilities.includes('tools.function-roundtrip')
    // Newer Claude models replay no redacted thinking, which one native case sends.
    && (dialect !== 'anthropic.messages' || candidate.capabilities.includes('reasoning.redacted-state'))
    && singleWireOperation(candidate).fidelityAdmission.degradationDecisions.some((rule) => rule.degradationId === 'drop-foreign-reasoning-replay'));
  assert.ok(group, `a reviewed ${dialect} route with foreign reasoning admission`);
  return group;
};

const signedCall: InputItem = {
  type: 'function_call', assistantMessageId: 'assistant-fixture', callId: 'call-fixture', callIdSource: 'provider',
  name: 'lookup', arguments: '{}', providerState: [{ type: 'google.thought_signature', signature: 'U0lHLUZJWFRVUkU=', encoding: 'base64' }],
};
const thinking: InputItem = {
  type: 'reasoning', assistantMessageId: 'assistant-fixture', content: [{ type: 'reasoning_text', text: 't' }], summary: [],
  providerState: [{ type: 'anthropic.thinking', signature: 'SIG-FIXTURE' }],
};

const user: InputItem = { type: 'message', role: 'user', content: 'Continue.' };
const again: InputItem = { type: 'message', role: 'user', content: 'Again.' };
const result: InputItem = { type: 'function_call_output', callId: 'call-fixture', output: 'ok' };
const { providerState: _signature, ...unsignedCall } = signedCall;
const tools: CanonicalResponseRequest['tools'] = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];

async function observe(dialect: string, request: Omit<CanonicalResponseRequest, 'model'>) {
  const group = groupFor(dialect);
  const sent: unknown[] = [];
  const decisions: FidelityDecision[] = [];
  const router = createEngineClient({ credentials: () => 'fixture-key', fetch: async (input, init) => {
    const wire = new Request(input, init);
    sent.push(JSON.parse(await wire.text()));
    return Response.json(dialect === 'google.generate-content'
      ? { candidates: [{ content: { role: 'model', parts: [{ text: 'ready' }] }, finishReason: 'STOP' }] }
      : dialect === 'anthropic.messages'
        ? { id: 'fixture', type: 'message', role: 'assistant', model: 'fixture-model', content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
        : { id: 'fixture', choices: [{ index: 0, message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }] });
  } });
  let error: unknown;
  try {
    await router.respond({ model: group.publicModelId, ...request }, { onFidelityDecision: (decision) => { decisions.push(decision); } });
  } catch (caught) {
    error = caught;
  }
  return { error, sent, decisions, group };
}

for (const fidelity of ['strict', 'best_effort'] as const) {
  test(`foreign Google signed function call in instructions keeps the call without its signature for Chat at best effort, and refuses under strict (${fidelity})`, async (t) => {
    const observed = await observe('openai.chat-completions', { fidelity, input: [again], instructions: [user, signedCall, result], tools });
    await t.annotate(JSON.stringify({ error: String(observed.error), sent: observed.sent, decisions: observed.decisions }));
    if (fidelity === 'strict') {
      assert.match(String(observed.error), /does not admit requested behavior continuation\.signed-tool-state/);
      assert.deepEqual(observed.sent, []);
      assert.deepEqual(observed.decisions, []);
      return;
    }
    assert.equal(observed.error, undefined);
    assert.equal(observed.sent.length, 1);
    const wire = JSON.stringify(observed.sent);
    assert.doesNotMatch(wire, /U0lHLUZJWFRVUkU=/);
    assert.match(wire, /"call-fixture"/);
    assert.deepEqual(observed.decisions.flatMap((decision) => decision.degradations.map(({ feature, action }) => [feature, action])), [['foreign signed tool call', 'omit']]);
  });
}


test('equivalent input history discloses both foreign reasoning omission and unsigned Google call substitution in order', async (t) => {
  const observed = await observe('google.generate-content', { fidelity: 'best_effort', input: [user, thinking, unsignedCall, result, again], tools });
  await t.annotate(JSON.stringify({ error: String(observed.error), sent: observed.sent, decisions: observed.decisions }));
  assert.equal(observed.error, undefined);
  assert.equal(observed.sent.length, 1);
  assert.equal(observed.decisions.length, 1);
  assert.equal(observed.decisions[0]?.fidelity, 'lossy_transform');
  assert.deepEqual(observed.decisions[0]?.degradations.map(({ code, path, action }) => [code, path, action]), [
    ['provider.degradation.google.foreign_reasoning_state_dropped', '$.input', 'omit'],
    ['provider.degradation.google.thought_signature_substituted', '$.input', 'approximate'],
  ]);
  assert.match(JSON.stringify(observed.sent), new RegExp(btoa('skip_thought_signature_validator')));
  assert.doesNotMatch(JSON.stringify(observed.sent), /SIG-FIXTURE|"thought":true/);
});

// The authoritative IR union, not a list of production providers or models.
// Audio and Google signatures use their legal part/call carriers.
const replayItems = {
  'openai.reasoning': { type: 'reasoning', assistantMessageId: 'a', content: [], summary: [], providerState: [{ type: 'openai.reasoning', itemId: 'rs-fixture', encryptedContent: 'OPENAI-CIPHER' }] },
  'xai.reasoning': { type: 'reasoning', assistantMessageId: 'a', content: [], summary: [], providerState: [{ type: 'xai.reasoning', encryptedContent: 'XAI-CIPHER' }] },
  'anthropic.thinking': thinking,
  'minimax.thinking': { type: 'reasoning', assistantMessageId: 'a', content: [], summary: [], providerState: [{ type: 'minimax.thinking', signature: 'MINIMAX-SIG' }] },
  'anthropic.redacted_thinking': { type: 'reasoning', assistantMessageId: 'a', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: 'REDACTED-FIXTURE' }] },
  'bedrock.reasoning': { type: 'reasoning', assistantMessageId: 'a', content: [], summary: [], providerState: [{ type: 'bedrock.reasoning', signature: 'BEDROCK-SIG' }] },
  'bedrock.redacted_reasoning': { type: 'reasoning', assistantMessageId: 'a', content: [], summary: [], providerState: [{ type: 'bedrock.redacted_reasoning', data: 'UkVEQUNURUQ=' }] },
  'google.thought_signature': signedCall,
  'openai.audio': { type: 'message', role: 'assistant', assistantMessageId: 'a', content: [{ type: 'output_audio', data: 'YXVkaW8=', providerState: [{ type: 'openai.audio', audioId: 'audio-fixture' }] }] },
} satisfies Record<ProviderReplayState['type'], InputItem>;

for (const [kind, item] of Object.entries(replayItems)) {
  for (const fidelity of ['strict', 'best_effort'] as const) {
    test(`legal ${kind} carrier in input versus instructions (${fidelity})`, async (t) => {
      const dialect = kind === 'google.thought_signature' ? 'openai.chat-completions' : 'google.generate-content';
      for (const field of ['input', 'instructions'] as const) {
        const observed = await observe(dialect, { fidelity, input: [again], [field]: [user, item] });
        await t.annotate(JSON.stringify({ kind, fidelity, field, error: String(observed.error), sent: observed.sent, decisions: observed.decisions }));
        // Only input has an authored whole-item omission. Do not accidentally
        // extend that projection to instructions or mark an omission native.
        const omitted = field === 'input' && fidelity === 'best_effort' && item.type === 'reasoning';
        // A foreign Google signature is stripped from its call in either
        // field at best effort; the call itself is kept.
        if (fidelity === 'best_effort' && kind === 'google.thought_signature') {
          assert.equal(observed.error, undefined, field);
          assert.equal(observed.sent.length, 1);
          assert.doesNotMatch(JSON.stringify(observed.sent), /U0lHLUZJWFRVUkU=/);
          assert.deepEqual(observed.decisions[0]?.degradations.map(({ feature, path }) => [feature, path]), [['foreign signed tool call', '$.input']]);
        } else if (omitted) {
          assert.equal(observed.error, undefined);
          assert.equal(observed.sent.length, 1);
          assert.equal(observed.decisions.length, 1);
          assert.equal(observed.decisions[0]?.fidelity, 'lossy_transform');
          assert.equal(observed.decisions[0]?.degradations[0]?.path, '$.input');
          assert.equal(observed.decisions[0]?.degradations[0]?.action, 'omit');
          assert.deepEqual((observed.sent[0] as { contents: unknown }).contents, [{ role: 'user', parts: [{ text: 'Continue.' }] }]);
        } else {
          assert.ok(observed.error, `${kind}/${field} must refuse`);
          assert.deepEqual(observed.sent, []);
          assert.deepEqual(observed.decisions, []);
        }
      }
    });
  }
}

for (const fidelity of ['strict', 'best_effort'] as const) {
  test(`Chat encrypted history reports field-local indices and preserves input-first refusal order (${fidelity})`, async () => {
    const encrypted: InputItem = { type: 'reasoning', assistantMessageId: 'encrypted', content: [], summary: [], encryptedContent: 'OPAQUE-FIXTURE' };
    // Best effort leaves the item out of input, and says so. The caller asks
    // the model to follow instructions, so it is refused there.
    const strict = fidelity === 'strict';
    for (const [input, instructions, path] of [
      [[again], [user, user, encrypted], '$.instructions[2].encryptedContent'],
      [[again, encrypted], [user, user, encrypted], strict ? '$.input[1].encryptedContent' : '$.instructions[2].encryptedContent'],
      ['Again.', [user, encrypted], '$.instructions[1].encryptedContent'],
      [[again, encrypted], 'String instructions', strict ? '$.input[1].encryptedContent' : undefined],
    ] as const) {
      const observed = await observe('openai.chat-completions', { fidelity, input, instructions });
      if (path === undefined) {
        assert.equal(observed.error, undefined);
        assert.doesNotMatch(JSON.stringify(observed.sent), /OPAQUE-FIXTURE/);
        assert.deepEqual(observed.decisions[0]?.degradations.map(({ path: where, action }) => [where, action]), [['$.input', 'omit']]);
        continue;
      }
      assert.ok(observed.error instanceof FidelityError);
      assert.deepEqual(observed.error.issues, [{ path, feature: 'encrypted reasoning history', fidelity: 'unsupported', reason: 'This route cannot replay encrypted reasoning history.' }]);
      assert.deepEqual(observed.sent, []);
      assert.deepEqual(observed.decisions, []);
    }
  });


  test(`native Google call state survives either field without degradation (${fidelity})`, async () => {
    for (const field of ['input', 'instructions'] as const) {
      const observed = await observe('google.generate-content', { fidelity, input: [again], [field]: [user, signedCall, result], tools });
      assert.equal(observed.error, undefined);
      assert.equal(observed.sent.length, 1);
      assert.match(JSON.stringify(observed.sent), /U0lHLUZJWFRVUkU=/);
      assert.doesNotMatch(JSON.stringify(observed.sent), /skip_thought_signature_validator/);
      assert.equal(observed.decisions[0]?.fidelity, 'native');
      assert.deepEqual(observed.decisions[0]?.degradations, []);
    }
  });

  test(`native signature-only and redacted Anthropic turns survive instructions (${fidelity})`, async () => {
    for (const state of [
      { type: 'anthropic.thinking', signature: 'EMPTY-THOUGHT-SIG' },
      { type: 'anthropic.redacted_thinking', data: 'REDACTED-FIXTURE' },
    ] as const) {
      const item: InputItem = { type: 'reasoning', assistantMessageId: 'empty-native', content: [], summary: [], providerState: [state] };
      const observed = await observe('anthropic.messages', { fidelity, input: [again], instructions: [user, item] });
      assert.equal(observed.error, undefined);
      assert.equal(observed.sent.length, 1);
      assert.match(JSON.stringify(observed.sent), state.type === 'anthropic.thinking' ? /"thinking":"","signature":"EMPTY-THOUGHT-SIG"/ : /"data":"REDACTED-FIXTURE"/);
      assert.equal(observed.decisions[0]?.fidelity, 'native');
      assert.deepEqual(observed.decisions[0]?.degradations, []);
    }
  });

  test(`native assistant group ordering spans instructions and input (${fidelity})`, async () => {
    const a: InputItem = { ...thinking, assistantMessageId: 'a' };
    const b: InputItem = { ...thinking, assistantMessageId: 'b' };
    for (const [instructions, input, split] of [
      [[a], [a], false],
      [[a], [again, b], false],
      [[a, a], [again, b], false],
      [[a], [again, a], true],
      [[a], [again, b, a], true],
      [[a, b], [again, a], true],
    ] as const) {
      const observed = await observe('anthropic.messages', { fidelity, input, instructions });
      if (split) {
        assert.ok(observed.error instanceof FidelityError);
        assert.match(observed.error.message, /split assistantMessageId group/);
        assert.deepEqual(observed.sent, []);
        assert.deepEqual(observed.decisions, []);
      } else {
        assert.equal(observed.error, undefined);
        assert.equal(observed.sent.length, 1);
        assert.equal(observed.decisions[0]?.fidelity, 'native');
      }
    }
  });

  test(`incoherent instruction state refuses before any degradation decision (${fidelity})`, async (t) => {
    for (const summary of [[], [{ type: 'summary_text', text: 'summary' }]] as const) {
      for (const state of [
        { type: 'anthropic.thinking', signature: 'SIG-FIXTURE' },
        { type: 'anthropic.redacted_thinking', data: 'REDACTED-FIXTURE' },
      ] as const) {
        const observed = await observe('google.generate-content', {
          fidelity, input: [again], instructions: [user, { type: 'reasoning', assistantMessageId: 'foreign', content: [], summary, encryptedContent: 'OPAQUE-FIXTURE', providerState: [state] }],
        });
        await t.annotate(JSON.stringify({ kind: state.type, summary: summary.length > 0, fidelity, error: String(observed.error), sent: observed.sent, decisions: observed.decisions }));
        assert.match(String(observed.error), /Group request has incoherent provider continuation metadata/);
        assert.deepEqual(observed.sent, []);
        assert.deepEqual(observed.decisions, []);
      }
    }
  });
}

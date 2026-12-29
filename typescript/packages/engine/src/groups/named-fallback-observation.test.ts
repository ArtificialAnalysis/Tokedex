import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { defineProvider, ProviderError, responseContinuationTarget } from '@tokedex/core';
import { isCandidateModelStreamEvent, type ModelStreamEvent } from '@tokedex/core/ir';
import { ANTHROPIC_MESSAGES_PROFILE, createAnthropicStreamDecoder, decodeAnthropicResponse, type AnthropicFallbackObservation } from '@tokedex/codecs/anthropic';

import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { compileCatalogueAdapterBindings } from '../bindings/compiled-bindings.js';
import { NamedFallbackObservationSession } from './named-fallback-observation.js';
import { testArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';
import { FALLBACK_NAMED_ID } from '../../../provider-configuration/src/provider-managed-fallback.fixtures.js';

const authority = testCatalogue();
const registries = testCatalogueRegistries(authority);
const bindings = compileCatalogueAdapterBindings(testArtifact('compiled.v1.json'), registries.adapters, { validate: validateCompiledProviderConfiguration }, registries.behaviors);
// The primary serves the named-fallback Group; the target is the first model its fallback-target domain names, on the same account.
const fallbackGroup = selectGroup(authority, traits.namedFallback);
const targetDomainId = singleWireOperation(fallbackGroup.group).effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId;
const targetDomain = authority.compiled.parameterDomainDefinitions.find((definition) => definition.parameterDomainId === targetDomainId)!.domain;
assert.ok(targetDomain.kind === 'enum');
const primary = bindings.find((binding) => binding.deployment.deploymentId === fallbackGroup.deployments[0]!.deploymentId)!;
const target = bindings.find((binding) => binding.deployment.modelId === targetDomain.values[0] && binding.deployment.credentialResolverRef.kind === primary.deployment.credentialResolverRef.kind && binding.deployment.credentialResolverRef.reference === primary.deployment.credentialResolverRef.reference)!;
assert.ok(primary);
assert.ok(target);
const provider = defineProvider({ name: 'anthropic', capabilities: [] as const, profile: ANTHROPIC_MESSAGES_PROFILE, async chat() { throw new Error('not used'); } });
const context = { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'public' };
const P = primary.deployment.upstreamModelId;
const T = target.deployment.upstreamModelId;
const boundary = (from = P, to = T) => ({ type: 'fallback', from: { model: from }, to: { model: to }, trigger: { type: 'refusal', category: 'general_harms' } });
const iteration = (model: string, type = 'fallback_message') => ({ type, model, input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
function fixture(allowProjection = false, maximum = 4096) {
  const observed: readonly AnthropicFallbackObservation[][] = [];
  const observations = observed as AnthropicFallbackObservation[][];
  const session = new NamedFallbackObservationSession([{ primary, targets: [target] }], maximum, allowProjection ? { admit(_value, evidence) { observations.push(structuredClone(evidence.observations) as AnthropicFallbackObservation[]); } } : undefined);
  const dispatch = responseContinuationTarget({ deploymentId: primary.deployment.deploymentId, provider, model: P });
  session.register(primary, dispatch);
  const attempt = session.beginAttempt(dispatch);
  const decoder = createAnthropicStreamDecoder(context);
  const events: ModelStreamEvent[] = [];
  function frame(raw: Record<string, unknown>) {
    session.capture(primary, provider, raw, true);
    for (const event of decoder.decode(String(raw.type), raw)) {
      session.bindEvent(primary, event);
      attempt.validateEvent(event);
      events.push(event);
    }
  }
  return { session, dispatch, attempt, observations, events, frame };
}
function start(model = P, usage: Record<string, unknown> = { input_tokens: 1, output_tokens: 0 }) {
  return { type: 'message_start', message: { id: 'native', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } };
}
function finish(f: ReturnType<typeof fixture>, usage: Record<string, unknown> = { output_tokens: 1 }) {
  f.frame({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage });
  f.frame({ type: 'message_stop' });
  const last = f.events.at(-1)!;
  assert.ok(isCandidateModelStreamEvent(last) && last.event.type === 'response.completed');
  const result = { responses: [last.event.response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
  f.attempt.validateResult(result);
  void f.attempt.complete(result);
}

describe('trusted selected named handoff observations', () => {
  it('rejects self and arbitrary later reset boundaries as invalid response', () => {
    const f = fixture(true);
    f.frame(start());
    assert.throws(() => f.frame({ type: 'content_block_start', index: 0, content_block: boundary(P, P) }), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
    const later = fixture(true);
    later.frame(start(T));
    later.frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    later.frame({ type: 'content_block_stop', index: 0 });
    assert.throws(() => later.frame({ type: 'content_block_start', index: 1, content_block: boundary() }), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
  });
  it('keeps every own-field usage snapshot without attributing retained primary input counts to target', () => {
    const f = fixture(true);
    f.frame(start(P, { input_tokens: 7, output_tokens: 0, iterations: null }));
    f.frame({ type: 'content_block_start', index: 0, content_block: boundary() });
    f.frame({ type: 'content_block_stop', index: 0 });
    f.frame({ type: 'message_delta', delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 0, iterations: [] } });
    finish(f, { output_tokens: 1, iterations: [iteration(T)] });
    const snapshots = f.observations.at(-1)!;
    assert.deepEqual(snapshots.filter((entry) => entry.kind === 'usage').map((entry) => entry.usage), [{ output_tokens: 0, iterations: [] }, { output_tokens: 1, iterations: [iteration(T)] }]);
    const initial = snapshots.find((entry) => entry.kind === 'start');
    assert.ok(initial?.kind === 'start');
    assert.deepEqual(initial.usage, { input_tokens: 7, output_tokens: 0, iterations: null });
    assert.equal(snapshots.some((entry) => entry.kind === 'usage' && 'input_tokens' in entry.usage), false);
  });
  it('checks selected callback mutations but preserves unrelated audit exceptions', () => {
    const f = fixture();
    assert.throws(() => f.session.capture(primary, provider, start(), true, (raw) => { ((raw as Record<string, unknown>).message as Record<string, unknown>).model = T; }), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
    const ordinary = fixture();
    const audit = new Error('audit failure');
    assert.throws(() => ordinary.session.capture(primary, provider, start(), true, () => { throw audit; }), (error) => error === audit);
  });
  it('independently checks decoded identity and accounting rather than trusting captured object identity', () => {
    const f = fixture();
    const raw = { id: 'native', type: 'message', role: 'assistant', model: P, content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    f.session.capture(primary, provider, raw, false);
    const altered = decodeAnthropicResponse({ ...raw, model: T }, context);
    assert.throws(() => f.session.bindResult(primary, altered), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
    const alteredUsage = decodeAnthropicResponse({ ...raw, usage: { input_tokens: 99, output_tokens: 1 } }, context);
    assert.throws(() => f.session.bindResult(primary, alteredUsage), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
  });
  it('never rebinds cloned or prior-attempt canonical values by public ID or extensions', () => {
    const f = fixture();
    f.frame(start());
    const original = f.events[0]!;
    assert.throws(() => f.attempt.validateEvent(structuredClone(original)), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
    f.attempt.discard();
    const next = f.session.beginAttempt(f.dispatch);
    assert.throws(() => next.validateEvent(original), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
    next.discard();
  });
});

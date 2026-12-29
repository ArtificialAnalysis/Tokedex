import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { FidelityError, markCandidateLocalRefusal } from './ir/errors.js';
import {
  createRouter,
  AllRoutesFailedError,
  countInputTokens,
  defineProvider,
  DocumentInputError,
  extractRouterErrorData,
  NetworkError,
  ProviderError,
  respond,
  streamResponse,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
  type ResponseCallOptions,
  type ResponseStreamOptions,
  type RouterErrorData,
  type RouterLifecycleEvent,
} from './index.js';
import type {
  CanonicalResponse,
  CanonicalResponseRequest,
  CandidateModelStreamEvent,
  ContinuationLeaseStore,
  FidelityDecision,
  InvocationCompletedModelStreamEvent,
  ModelInvocationResult,
  ModelStreamEvent,
  ProviderProfile,
} from './ir/index.js';
import { prepareDocumentParts } from './provider-utils/index.js';

// The `failover` predicate lets an embedder decide which failures may move to the
// next candidate route. Absent, every failure fails over (the SDK default)
// except a cancellation, an invalid provider response or a request document
// the router could not read, which end the request before the predicate is
// consulted. A gateway passes its own classifier so a content-policy reject
// stays terminal instead of being retried on a sibling deployment.

function profile(provider: string): ProviderProfile {
  return {
    id: `${provider}:test`, provider, dialect: `test.${provider}`, capabilities: {},
    usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  };
}

function legacy(model: string): ChatResponse {
  return { id: 'legacy', provider: 'test', model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
}

function response(model: string): CanonicalResponse {
  return {
    id: `resp_${model}`, object: 'response', provider: 'test', model, createdAt: 1, completedAt: 2, status: 'completed',
    output: [], usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, termination: { reason: 'stop' },
  };
}

function result(value: CanonicalResponse): ModelInvocationResult {
  return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
}

function hasInvocationResult(event: ModelStreamEvent['event']): event is InvocationCompletedModelStreamEvent['event'] {
  return 'result' in event;
}

function hasInvocationMetadata(event: ModelStreamEvent): event is CandidateModelStreamEvent {
  return 'invocation' in event;
}

function hasCompletionResult(event: RouterLifecycleEvent): event is Extract<RouterLifecycleEvent, { result: ModelInvocationResult }> {
  return 'result' in event;
}

function contentRisk(provider: string, model: string): ProviderError {
  return new ProviderError({ kind: 'Provider', subkind: 'ContentRisk', provider, model, message: 'blocked by policy' });
}

function failing(name: string): ProviderClient {
  return defineProvider({
    name,
    capabilities: [] as const,
    profile: profile(name),
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
    async invoke(request: CanonicalResponseRequest) { throw contentRisk(name, request.model); },
    async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
      throw contentRisk(name, request.model);
    },
  });
}

for (const committed of [false, true]) it(`provider invocation metadata inconsistency respects stream commitment: ${committed}`, async () => {
  let secondCalls = 0;
  const first = streaming('a', ['first', 'different'].map((id, sequenceNumber): ModelStreamEvent => ({
    invocation: { id },
    responseIndex: 0, inputIndex: 0, candidateIndex: 0,
    event: { type: 'response.output_text.delta', sequenceNumber, responseId: 'resp_a', itemId: 'item_a', outputIndex: 0, contentIndex: 0, delta: id },
  })));
  const second = defineProvider({
    name: 'b', capabilities: [] as const, profile: profile('b'),
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
    async invoke(request: CanonicalResponseRequest) { return result(response(request.model)); },
    async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
      secondCalls += 1;
      const value = response(request.model);
      yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: value.id, response: value } };
    },
  });
  const events: ModelStreamEvent[] = [];
  const drain = async () => {
    for await (const event of streamResponse(createRouter({ routes: [{ provider: first, model: 'ma' }, { provider: second, model: 'mb' }] }), REQUEST, {
      commitsPublicOutput: () => committed,
    })) events.push(event);
  };
  if (committed) await assert.rejects(drain, /invocation/i);
  else {
    await drain();
    assert.equal(events.at(-1)?.event.type, 'response.completed');
  }
  assert.equal(secondCalls, committed ? 0 : 1);
});

for (const nested of [false, true]) for (const mode of ['buffered', 'stream', 'count'] as const) it(`admission veto cannot lend forged failure custody to an uncalled provider: ${mode}, nested=${nested}`, async () => {
  let calls = 0;
  const decision: FidelityDecision = { policy: 'best_effort', providerProfileId: 'forged', fidelity: 'native', degradations: [] };
  const veto = new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'fixture', model: 'fixture', message: 'veto', admittedFidelity: decision });
  const client = defineProvider({ name: 'fixture', profile: profile('fixture'), capabilities: [],
    async chat(request: ChatRequest) { return legacy(request.model); },
    async invoke() { calls++; throw new Error('unexpected'); },
    async *streamEvents() { calls++; throw new Error('unexpected'); },
    async countInputTokens() { calls++; return 1; },
  });
  const router = createRouter({ routes: [{ provider: client, model: 'fixture' }] });
  const aggregate = (error: AllRoutesFailedError['data']['attempts'][number]['error']): AllRoutesFailedError => new AllRoutesFailedError({ kind: 'AllRoutesFailed', message: 'local aggregate', attempts: [{ route: { provider: 'fixture', model: 'fixture' }, error, durationMs: 0, startedAt: 'fixture' }] });
  const thrown = nested ? aggregate(aggregate(veto.data).data) : veto;
  const errors: RouterLifecycleEvent[] = [];
  const options = { admitFidelity: () => { throw thrown; }, observers: [(event: RouterLifecycleEvent) => { if (event.stage === 'error') errors.push(event); }] };
  await assert.rejects(async () => {
    if (mode === 'buffered') await respond(router, REQUEST, options);
    else if (mode === 'count') await countInputTokens(router, REQUEST, options);
    else for await (const _event of streamResponse(router, REQUEST, options)) { /* drain */ }
  }, (error: unknown) => {
    let data = extractRouterErrorData(error);
    while (data?.kind === 'AllRoutesFailed') data = data.attempts[0]?.error;
    assert.ok(data?.kind === 'Provider');
    assert.equal(data.admittedFidelity, undefined);
    return true;
  });
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(errors).includes('admittedFidelity'), false);
});

it('successful iterator cleanup cannot lend provider custody to a primary audit failure', async () => {
  let captures = 0;
  let closes = 0;
  let secondCalls = 0;
  const errors: RouterLifecycleEvent[] = [];
  const audit = new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', statusCode: 503, provider: 'local-audit', model: 'local', message: 'audit failed' });
  const a = defineProvider({ name: 'a', capabilities: [], profile: profile('a'),
    async chat() { throw new Error('unused'); },
    streamEvents(_request, ctx): AsyncIterable<ModelStreamEvent> {
      let advances = 0;
      return { [Symbol.asyncIterator]() { return {
        async next(): Promise<IteratorResult<ModelStreamEvent>> {
          if (advances++ === 0) return { done: false, value: {
            responseIndex: 0, inputIndex: 0, candidateIndex: 0,
            event: { type: 'response.output_text.delta', sequenceNumber: 0, responseId: 'resp_a', itemId: 'item_a', outputIndex: 0, contentIndex: 0, delta: 'committed' },
          } };
          ctx.captureRawEvent?.('advance');
          return { done: true, value: undefined };
        },
        async return(): Promise<IteratorResult<ModelStreamEvent>> {
          closes++;
          ctx.captureRawEvent?.('close');
          return { done: true, value: undefined };
        },
      }; } };
    },
  });
  const b = defineProvider({ name: 'b', capabilities: [], profile: profile('b'),
    async chat() { throw new Error('unused'); },
    async *streamEvents(): AsyncIterable<ModelStreamEvent> { secondCalls++; throw new Error('unexpected successor'); },
  });
  await assert.rejects(async () => {
    for await (const _event of streamResponse(createRouter({ routes: [{ provider: a, model: 'a' }, { provider: b, model: 'b' }] }), REQUEST, {
      captureRawEvent: () => { if (++captures === 1) throw audit; },
      observers: [(event) => { if (event.stage === 'error') errors.push(event); }],
    })) { /* drain */ }
  }, (error: unknown) => {
    const data = extractRouterErrorData(error);
    assert.ok(data?.kind === 'Provider');
    assert.equal(data.message, audit.message);
    assert.equal(data.admittedFidelity, undefined);
    return true;
  });
  assert.equal(captures, 2);
  assert.equal(closes, 1);
  assert.equal(secondCalls, 0);
  assert.equal(errors.length, 1);
  assert.equal(JSON.stringify(errors).includes('admittedFidelity'), false);
});

for (const mode of ['abort', 'provider', 'malformed', 'consumer-throw', 'consumer-return'] as const) it(`custom iterator cleanup preserves primary stream failure: ${mode}`, async () => {
  let closes = 0;
  let secondCalls = 0;
  const primary = mode === 'abort'
    ? new NetworkError({ kind: 'Network', subkind: 'Abort', provider: 'a', model: 'a', message: 'primary abort' })
    : new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', statusCode: 503, provider: 'a', model: 'a', message: 'primary unavailable' });
  const cleanup = new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', statusCode: 503, provider: 'a', model: 'a', message: 'cleanup veto' });
  const consumer = new Error('consumer primary');
  const events: RouterLifecycleEvent[] = [];
  const a = defineProvider({ name: 'a', capabilities: [], profile: profile('a'),
    async chat() { throw new Error('unused'); },
    streamEvents(): AsyncIterable<ModelStreamEvent> {
      return { [Symbol.asyncIterator]() { return {
        async next(): Promise<IteratorResult<ModelStreamEvent>> {
          if (mode === 'abort' || mode === 'provider') throw primary;
          if (mode === 'malformed') return { done: false, value: { responseIndex: -1, event: { type: 'invalid' } } as unknown as ModelStreamEvent };
          return { done: false, value: { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', responseId: 'resp_a', sequenceNumber: 0, response: response('a') } } };
        },
        async return(): Promise<IteratorResult<ModelStreamEvent>> { closes++; throw cleanup; },
      }; } };
    },
  });
  const b = defineProvider({ name: 'b', capabilities: [], profile: profile('b'), async chat() { throw new Error('unused'); },
    async *streamEvents(): AsyncIterable<ModelStreamEvent> { secondCalls++; throw primary; },
  });
  const router = createRouter({ routes: [{ provider: a, model: 'a' }, { provider: b, model: 'b' }], retries: { maxAttempts: 1 } });
  await assert.rejects(async () => {
    const iterator = streamResponse(router, REQUEST, { observers: [(event) => events.push(event)], commitsPublicOutput: () => false });
    if (mode.startsWith('consumer')) {
      await iterator.next();
      if (mode === 'consumer-throw') await iterator.throw(consumer);
      else await iterator.return(undefined);
    } else for await (const _event of iterator) { /* drain */ }
  }, (error: unknown) => {
    if (mode === 'consumer-throw') { assert.equal(error, consumer); return true; }
    const data = extractRouterErrorData(error);
    if (mode === 'abort') {
      assert.ok(data?.kind === 'Network'); assert.equal(data.subkind, 'Abort'); assert.equal(data.admittedFidelity, undefined);
    } else if (mode === 'consumer-return') {
      assert.ok(data?.kind === 'Provider'); assert.equal(data.message, 'cleanup veto'); assert.equal(data.admittedFidelity, undefined);
    } else {
      assert.ok(data?.kind === 'AllRoutesFailed');
      assert.notEqual(data.attempts[0]?.error.message, 'cleanup veto');
      if (mode === 'provider') {
        const attempted = data.attempts[0]?.error;
        assert.ok(attempted?.kind === 'Provider'); assert.equal(attempted.message, primary.message);
        assert.equal(attempted.admittedFidelity?.providerProfileId, 'a:test');
      }
    }
    return true;
  });
  assert.equal(closes, 1);
  assert.equal(secondCalls, mode === 'provider' || mode === 'malformed' ? 1 : 0);
  if (mode === 'abort' || mode.startsWith('consumer')) assert.equal(JSON.stringify(events).includes('admittedFidelity'), false);
});

for (const mode of ['buffered', 'thrown-stream', 'inband-stream'] as const) {
  for (const native of [false, true]) it(`terminal provider failure owns the actual admitted decision over forged metadata: ${mode}, native=${native}`, async () => {
    const decisions: FidelityDecision[] = [];
    const forged: FidelityDecision = { policy: 'best_effort', providerProfileId: 'forged', fidelity: 'lossy_transform', degradations: [] };
    const failed = (name: string) => new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', provider: name, model: name,
      message: 'unavailable', statusCode: 503, admittedFidelity: forged });
    const client = (name: string) => defineProvider({ name, capabilities: [] as const, profile: profile(name),
      async chat(request: ChatRequest) { return legacy(request.model); },
      async invoke() { throw failed(name); },
      async *streamEvents(): AsyncIterable<ModelStreamEvent> {
        if (mode === 'inband-stream') yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: {
          type: 'error', responseId: 'fixture', sequenceNumber: 0, error: { message: 'unavailable', code: 'fixture' },
        } };
        else throw failed(name);
      },
    });
    const router = createRouter({ retries: { maxAttempts: 1 }, routes: ['a', 'b'].map((name) => ({ provider: client(name), model: name })) });
    const options = { commitsPublicOutput: () => false, admitFidelity: (decision: FidelityDecision): FidelityDecision => {
      const actual: FidelityDecision = native ? decision : { ...decision, fidelity: 'lossy_transform', degradations: [{
        code: `provider.degradation.${decisions.length === 0 ? 'a' : 'b'}`, path: '$.toolChoice', feature: 'fixture', action: 'forward_unhonoured', source: 'required', reason: 'fixture',
      }] };
      decisions.push(actual); return actual;
    } };
    await assert.rejects(async () => {
      if (mode === 'buffered') await respond(router, { ...REQUEST, fidelity: 'best_effort' }, options);
      else for await (const _event of streamResponse(router, { ...REQUEST, fidelity: 'best_effort' }, options)) { /* drain */ }
    }, (error: unknown) => {
      const data = extractRouterErrorData(error);
      assert.equal(data?.kind, 'AllRoutesFailed');
      if (data?.kind !== 'AllRoutesFailed') return false;
      assert.equal(data.attempts.length, 2);
      for (const [index, attempt] of data.attempts.entries()) {
        assert.ok(attempt.error.kind === 'Provider');
        assert.deepEqual(attempt.error.admittedFidelity, decisions[index]);
        assert.notEqual(attempt.error.admittedFidelity?.providerProfileId, 'forged');
      }
      return true;
    });
  });
}

function succeeding(name: string): ProviderClient {
  return defineProvider({
    name,
    capabilities: [] as const,
    profile: profile(name),
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
    async invoke(request: CanonicalResponseRequest) { return result(response(request.model)); },
    async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
      const value = response(request.model);
      yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: value.id, response: value } };
    },
  });
}

function streaming(
  name: string,
  events: readonly ModelStreamEvent[],
  after?: Error,
): ProviderClient {
  return defineProvider({
    name,
    capabilities: [] as const,
    profile: profile(name),
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
    async invoke(request: CanonicalResponseRequest) { return result(response(request.model)); },
    async *streamEvents(): AsyncIterable<ModelStreamEvent> {
      yield* events;
      if (after !== undefined) throw after;
    },
  });
}

function invalidResponseFailing(name: string, calls: { count: number }): ProviderClient {
  return defineProvider({
    name,
    capabilities: [] as const,
    profile: profile(name),
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
    async invoke(request: CanonicalResponseRequest) {
      calls.count += 1;
      throw new ProviderError({
        kind: 'Provider',
        subkind: 'ServerError',
        provider: name,
        model: request.model,
        message: 'provider returned an invalid success payload',
        invalidResponse: true,
      });
    },
    async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
      calls.count += 1;
      throw new ProviderError({
        kind: 'Provider',
        subkind: 'ServerError',
        provider: name,
        model: request.model,
        message: 'provider returned an invalid stream payload',
        invalidResponse: true,
      });
    },
  });
}

// Fetches each document URL itself before it would call the upstream, as the
// inline-only document readers do; every URL answers 404.
function documentReading(name: string, calls: string[]): ProviderClient {
  const fetchDocument: typeof fetch = async () => {
    calls.push(`${name}:fetch`);
    return new Response('gone', { status: 404 });
  };
  return defineProvider({
    name,
    capabilities: [] as const,
    profile: profile(name),
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
    async invoke(request: CanonicalResponseRequest, context) {
      calls.push(name);
      return result(response((await prepareDocumentParts(request, { fetchDocument, signal: context.signal })).model));
    },
    async *streamEvents(request: CanonicalResponseRequest, context): AsyncIterable<ModelStreamEvent> {
      calls.push(name);
      const value = response((await prepareDocumentParts(request, { fetchDocument, signal: context.signal })).model);
      yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: value.id, response: value } };
    },
  });
}

const REQUEST: CanonicalResponseRequest = { model: 'group', input: 'hello' };
const noContentFailover = (error: { kind: string; subkind?: string }): boolean =>
  !(error.kind === 'Provider' && error.subkind === 'ContentRisk');

describe('canonical failover predicate', () => {
  for (const mode of ['buffered', 'candidate-stream', 'invocation-stream'] as const) {
    it(`carries the returned admission decision through provider and public metadata (${mode})`, async () => {
      let admitted: FidelityDecision | undefined;
      let analyzed: FidelityDecision | undefined;
      const provider = defineProvider({
        name: 'admission', capabilities: [] as const, profile: profile('admission'),
        async chat(request: ChatRequest) { return legacy(request.model); },
        async invoke(request: CanonicalResponseRequest, context) {
          assert.equal(context.fidelity, admitted);
          return { ...result(response(request.model)), invocation: { id: 'invocation', fidelity: analyzed! } };
        },
        async *streamEvents(request: CanonicalResponseRequest, context): AsyncIterable<ModelStreamEvent> {
          assert.equal(context.fidelity, admitted);
          const value = response(request.model);
          if (mode === 'invocation-stream') {
            yield { fidelity: analyzed!, event: { type: 'invocation.completed', sequenceNumber: 0, result: { responses: [], coordinates: [], extensions: { 'synthetic.test': { terminal: true } }, fidelity: analyzed!, invocation: { id: 'invocation', fidelity: analyzed! } } } };
          } else {
            for (const sequenceNumber of [0, 1]) {
              yield {
                responseIndex: 0, inputIndex: 0, candidateIndex: 0,
                fidelity: analyzed!,
                invocation: { id: 'invocation', fidelity: analyzed! },
                event: sequenceNumber === 0
                  ? { type: 'response.created', sequenceNumber, responseId: value.id, response: { ...value, status: 'in_progress', completedAt: null } }
                  : { type: 'response.completed', sequenceNumber, responseId: value.id, response: value },
              };
            }
          }
        },
      });
      const router = createRouter({ routes: [{ provider, model: 'm' }] });
      const options = {
        admitFidelity: (decision: FidelityDecision): FidelityDecision => {
          analyzed = decision;
          admitted = {
            ...decision, fidelity: 'lossy_transform',
            issues: [{ path: '$.input', feature: 'retained native issue', fidelity: 'native' }],
            degradations: [{ code: 'provider.degradation.test.control', path: '$.toolChoice', feature: 'test control', action: 'forward_unhonoured', source: 'required', reason: 'synthetic reviewed loss' }],
          };
          return admitted;
        },
      };
      if (mode === 'buffered') {
        const value = await respond(router, { ...REQUEST, fidelity: 'best_effort' }, options);
        assert.equal(value.fidelity, admitted);
        assert.equal(value.invocation?.fidelity, admitted);
      } else {
        const events: ModelStreamEvent[] = [];
        for await (const event of streamResponse(router, { ...REQUEST, fidelity: 'best_effort' }, options)) events.push(event);
        assert.equal(events.length, mode === 'candidate-stream' ? 2 : 1);
        for (const event of events) {
          assert.equal(event.fidelity, admitted);
          if (hasInvocationResult(event.event)) {
            assert.equal(event.event.result.fidelity, admitted);
            assert.equal(event.event.result.invocation?.fidelity, admitted);
          } else {
            assert.ok(hasInvocationMetadata(event));
            assert.equal(event.invocation?.fidelity, admitted);
          }
        }
      }
    });
  }

  for (const stream of [false, true]) {
    it(`does not carry an abandoned candidate's admission losses into its successor (${stream})`, async () => {
      const admitted: FidelityDecision[] = [];
      const completed: ModelInvocationResult[] = [];
      const routes = [{ provider: failing('a'), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }];
      const options = {
        admitFidelity: (decision: FidelityDecision): FidelityDecision => {
          assert.deepEqual(decision.degradations, []);
          const merged: FidelityDecision = admitted.length === 0 ? {
            ...decision, fidelity: 'lossy_transform',
            degradations: [{ code: 'provider.degradation.test.control', path: '$.toolChoice', feature: 'test control', action: 'forward_unhonoured', source: 'required', reason: 'synthetic reviewed loss' }],
          } : decision;
          admitted.push(merged);
          return merged;
        },
        observers: [(event: RouterLifecycleEvent) => {
          if (event.stage === 'completion' && hasCompletionResult(event)) completed.push(event.result);
        }],
      };
      const router = createRouter({ routes });
      if (stream) {
        for await (const event of streamResponse(router, { ...REQUEST, fidelity: 'best_effort' }, options)) {
          assert.ok(hasInvocationMetadata(event));
          assert.equal(event.invocation?.fidelity, admitted[1]);
        }
      } else {
        const value = await respond(router, { ...REQUEST, fidelity: 'best_effort' }, options);
        assert.equal(value.fidelity, admitted[1]);
        assert.equal(value.invocation?.fidelity, admitted[1]);
      }
      assert.equal(admitted.length, 2);
      assert.equal(completed.length, 1);
      assert.equal(completed[0]?.fidelity, admitted[1]);
      assert.deepEqual(completed[0]?.fidelity?.degradations, []);
    });
  }

  it('starts retry admission from the analyzed decision rather than the previous admission output', async () => {
    const admitted: FidelityDecision[] = [];
    let calls = 0;
    const provider = defineProvider({
      name: 'retry', capabilities: [] as const, profile: profile('retry'),
      async chat(request: ChatRequest) { return legacy(request.model); },
      async invoke(request: CanonicalResponseRequest, context) {
        assert.equal(context.fidelity, admitted.at(-1));
        if (calls++ === 0) throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'retry', model: request.model, message: 'synthetic retry' });
        return result(response(request.model));
      },
    });
    const value = await respond(createRouter({ routes: [{ provider, model: 'm' }], retries: { maxAttempts: 2, initialBackoffMs: 0 } }), REQUEST, {
      admitFidelity: (decision) => {
        assert.equal(decision.issues, undefined);
        const merged: FidelityDecision = { ...decision, issues: [{ path: '$.input', feature: `attempt ${admitted.length}`, fidelity: 'native' }] };
        admitted.push(merged);
        return merged;
      },
    });
    assert.equal(calls, 2);
    assert.equal(admitted.length, 2);
    assert.equal(value.fidelity, admitted[1]);
    assert.equal(value.invocation?.fidelity, admitted[1]);
  });

  for (const stream of [false, true]) {
    for (const fidelity of [false, true]) {
      for (const veto of [false, true]) {
        it(`preserves vetoed request fidelity only, without changing default fallback (${stream}, ${fidelity}, ${veto})`, async () => {
          const original = fidelity
            ? new FidelityError([{ path: '$.extensions["synthetic"]["carrier"]', feature: 'raw carrier', fidelity: 'unsupported' }], 'request')
            : new Error('ordinary provider bug');
          const lifecycle: string[] = [];
          const calls: string[] = [];
          const first = defineProvider({
            name: 'a', capabilities: [] as const, profile: profile('a'),
            async chat(request: ChatRequest) { return legacy(request.model); },
            async invoke() { calls.push('a'); await Promise.resolve(); throw original; },
            async *streamEvents(): AsyncIterable<ModelStreamEvent> { calls.push('a'); await Promise.resolve(); throw original; },
          });
          const second = succeeding('b');
          const router = createRouter({ routes: [{ provider: first, model: 'ma' }, { provider: second, model: 'mb' }] });
          const options = { observers: [(event: { stage: string }) => { lifecycle.push(event.stage); }], ...(veto ? { failover: () => false } : {}) };
          const run = async () => {
            if (stream) {
              const events: ModelStreamEvent[] = [];
              for await (const event of streamResponse(router, REQUEST, options)) events.push(event);
              assert.equal(events.at(-1)?.event.type, 'response.completed');
            } else assert.equal((await respond(router, REQUEST, options)).responses[0]?.model, 'mb');
          };
          if (veto) {
            await assert.rejects(run, (error: unknown) => {
              if (fidelity) {
                assert.equal(error, original);
                assert.ok(error instanceof FidelityError);
                assert.equal(error.phase, 'request');
                assert.deepEqual(error.issues, (original as FidelityError).issues);
              } else if (!stream) {
                assert.equal((error as { data?: { subkind?: string } }).data?.subkind, 'ProviderAuthorBug');
              } else assert.equal(error, original);
              return true;
            });
            assert.deepEqual(lifecycle, stream
              ? ['route-select', 'pre-submit', 'stream-start', 'stream-end', 'error']
              : ['route-select', 'pre-submit', 'error']);
          } else {
            await run();
            assert.equal(lifecycle.filter((stage) => stage === 'route-select').length, 2);
            assert.equal(lifecycle.at(-1), 'completion');
          }
          assert.deepEqual(calls, ['a']);
        });
      }
    }
  }

  it('records no provider attempt when fidelity admission vetoes before provider execution', async () => {
    const veto = new FidelityError([{ path: '$.parallelToolCalls', feature: 'parallel tool control', fidelity: 'unsupported' }], 'request');
    for (const operation of ['respond', 'stream'] as const) {
      const lifecycle: string[] = [];
      let invocations = 0;
      const provider = defineProvider({
        name: 'admission', capabilities: [] as const, profile: profile('admission'),
        async chat(request: ChatRequest) { return legacy(request.model); },
        async invoke(request: CanonicalResponseRequest) {
          invocations += 1;
          return result(response(request.model));
        },
        async *streamEvents(): AsyncIterable<ModelStreamEvent> { invocations += 1; },
      });
      // A second route would serve it: a veto is the caller's answer, not a failure to fail over from.
      const router = createRouter({ routes: [{ provider, model: 'm' }, { provider, model: 'n' }] });
      const options = { admitFidelity: async () => { throw veto; }, observers: [(event: RouterLifecycleEvent) => lifecycle.push(event.stage)] };
      const call = operation === 'respond' ? respond(router, REQUEST, options)
        : (async () => { for await (const _event of streamResponse(router, REQUEST, options)) { /* drain */ } })();
      await assert.rejects(call, (error: unknown) => error === veto, operation);
      assert.equal(invocations, 0, operation);
      assert.deepEqual(lifecycle, [], operation);
    }
  });


  it('respond: a predicate that vetoes the error class makes it terminal', async () => {
    const router = createRouter({ routes: [{ provider: failing('a'), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }] });
    await assert.rejects(respond(router, REQUEST, { failover: noContentFailover }), (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.data.subkind, 'ContentRisk');
      assert.equal(err.data.provider, 'a');
      return true;
    });
  });

  it('streamResponse: fails over before first yield by default, terminal under the predicate', async () => {
    const routes = [{ provider: failing('a'), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }];
    const events: ModelStreamEvent[] = [];
    for await (const event of streamResponse(createRouter({ routes }), REQUEST)) events.push(event);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event.type, 'response.completed');

    await assert.rejects(
      (async () => {
        for await (const _event of streamResponse(createRouter({ routes }), REQUEST, { failover: noContentFailover })) {
          // drain
        }
      })(),
      (err: unknown) => err instanceof ProviderError && err.data.subkind === 'ContentRisk' && err.data.provider === 'a'
    );
  });

  it('treats a candidate-less invocation terminal as one completed invocation without fallback', async () => {
    let secondCalls = 0;
    const blocked = streaming('a', [{
      event: {
        type: 'invocation.completed', sequenceNumber: 0,
        result: {
          invocation: { id: 'invoke_blocked', providerInvocationId: 'native_blocked' },
          responses: [], coordinates: [],
          extensions: { 'google.gemini': { promptFeedback: { blockReason: 'SAFETY' } } },
        },
      },
    }]);
    const second = defineProvider({
      name: 'b', capabilities: [] as const, profile: profile('b'),
      async chat(request: ChatRequest) { return legacy(request.model); },
      async invoke(request: CanonicalResponseRequest) { return result(response(request.model)); },
      async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
        secondCalls += 1;
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: 'resp_b', response: response(request.model) } };
      },
    });
    const lifecycle: unknown[] = [];
    const events: ModelStreamEvent[] = [];
    for await (const event of streamResponse(createRouter({ routes: [{ provider: blocked, model: 'ma' }, { provider: second, model: 'mb' }] }), REQUEST, {
      observers: [(event) => lifecycle.push(event)],
    })) events.push(event);
    assert.equal(secondCalls, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event.type, 'invocation.completed');
    const completion = lifecycle.find((event) => (event as { stage?: string }).stage === 'completion') as { result?: ModelInvocationResult } | undefined;
    assert.deepEqual(completion?.result, (events[0]?.event).result);
  });

  it('permits independent candidate terminals but rejects an invocation terminal after a candidate lifecycle', async () => {
    const { usage: _firstUsage, ...first } = response('ma');
    const { usage: _secondUsage, ...secondBase } = response('ma');
    const second = { ...secondBase, id: 'resp_second' };
    const candidates = streaming('a', [
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: first.id, response: first } },
      { responseIndex: 1, inputIndex: 0, candidateIndex: 1, event: { type: 'response.completed', sequenceNumber: 0, responseId: second.id, response: second } },
    ]);
    const events: ModelStreamEvent[] = [];
    for await (const event of streamResponse(createRouter({ routes: [{ provider: candidates, model: 'ma' }] }), REQUEST)) events.push(event);
    assert.deepEqual(events.map((event) => event.event.type), ['response.completed', 'response.completed']);

    const duplicateTerminal = streaming('a', [
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: first.id, response: first } },
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.delta', sequenceNumber: 1, responseId: first.id, itemId: 'message', outputIndex: 0, contentIndex: 0, delta: 'late' } },
    ]);
    await assert.rejects(
      (async () => { for await (const _event of streamResponse(createRouter({ routes: [{ provider: duplicateTerminal, model: 'ma' }] }), REQUEST)) void _event; })(),
      /after candidate 0 reached a terminal lifecycle/,
    );

    const { completedAt: _completedAt, ...createdResponse } = response('ma');
    const incoherent = streaming('a', [
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId: 'resp_created', response: { ...createdResponse, id: 'resp_created', status: 'in_progress' } } },
      { event: { type: 'invocation.completed', sequenceNumber: 0, result: { invocation: { id: 'mixed' }, responses: [], coordinates: [], extensions: { 'google.gemini': { promptFeedback: { blockReason: 'SAFETY' } } } } } },
    ]);
    await assert.rejects(
      (async () => { for await (const _event of streamResponse(createRouter({ routes: [{ provider: incoherent, model: 'ma' }] }), REQUEST)) void _event; })(),
      /cannot mix candidate events with an invocation terminal/,
    );
  });

  it('keeps provider-invalid buffered and pre-yield stream results terminal by default', async () => {
    const first = { count: 0 };
    const routes = [
      { provider: invalidResponseFailing('a', first), model: 'ma' },
      { provider: succeeding('b'), model: 'mb' },
    ];

    await assert.rejects(
      respond(createRouter({ routes }), REQUEST),
      (err: unknown) => err instanceof ProviderError && err.data.invalidResponse === true,
    );
    assert.equal(first.count, 1);

    await assert.rejects(
      (async () => {
        for await (const _event of streamResponse(createRouter({ routes }), REQUEST)) {
          // provider-invalid pre-yield result is terminal
        }
      })(),
      (err: unknown) => err instanceof ProviderError && err.data.invalidResponse === true,
    );
    assert.equal(first.count, 2);
  });

  for (const mode of ['buffered', 'stream'] as const) {
    it(`keeps a document the first route could not read terminal: a permissive predicate is not consulted, no second route (${mode})`, async () => {
      const calls: string[] = [];
      const router = createRouter({
        routes: [{ provider: documentReading('a', calls), model: 'ma' }, { provider: documentReading('b', calls), model: 'mb' }],
        retries: { maxAttempts: 3, initialBackoffMs: 0 },
      });
      const request: CanonicalResponseRequest = {
        model: 'group',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'paper.pdf', source: { type: 'url', url: 'https://files.test/missing.pdf' } }] }],
      };
      const failover = (error: { kind: string }): boolean => {
        calls.push(`failover:${error.kind}`);
        return true;
      };
      await assert.rejects(async () => {
        if (mode === 'buffered') await respond(router, request, { failover });
        else for await (const _event of streamResponse(router, request, { failover })) { /* drain */ }
      }, (error: unknown) => {
        assert.ok(error instanceof DocumentInputError, `expected DocumentInputError, got ${String(error)}`);
        assert.deepEqual([error.data.reason, error.data.path, error.data.statusCode], ['unreachable', '$.input[0].content[0]', 404]);
        return true;
      });
      assert.deepEqual(calls, ['a', 'a:fetch'], 'the predicate is not consulted and the second route is never invoked');
    });
  }

  it('keeps fallback open when a trusted projection suppresses a non-continuation event', async () => {
    let projectionCalls = 0;
    const first = streaming('a', [{
      responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: {
        type: 'response.output_text.delta', sequenceNumber: 0, responseId: 'resp_a',
        itemId: 'item_a', outputIndex: 0, contentIndex: 0, delta: 'hidden',
      },
    }], new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'a', model: 'ma', message: 'transient' }));
    const events: ModelStreamEvent[] = [];
    for await (const event of streamResponse(createRouter({
      routes: [{ provider: first, model: 'ma' }, { provider: succeeding('b'), model: 'mb' }],
    }), REQUEST, {
      commitsPublicOutput: () => {
        projectionCalls += 1;
        return false;
      },
    })) events.push(event);

    assert.equal(projectionCalls, 2);
    assert.deepEqual(events.map((event) => event.event.type), [
      'response.output_text.delta',
      'response.completed',
    ]);
  });

  it('identifies a candidate-less fallback as a new native attempt after lifecycle-only output', async () => {
    const first = streaming('a', [{
      responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: { type: 'response.created', sequenceNumber: 0, responseId: 'route_a', response: { ...response('ma'), id: 'route_a', status: 'in_progress', completedAt: null, output: [] } },
    }], new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'a', model: 'ma', message: 'transient' }));
    const second = defineProvider({
      name: 'b', capabilities: [] as const, profile: profile('b'),
      async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
      async invoke(request: CanonicalResponseRequest) { return result(response(request.model)); },
      async *streamEvents(): AsyncIterable<ModelStreamEvent> {
        yield { event: { type: 'invocation.completed', sequenceNumber: 0, result: { invocation: { id: 'route_b' }, responses: [], coordinates: [], extensions: { 'synthetic.test': { terminal: true } } } } };
      },
    });
    const attempts: string[] = [];
    const events: ModelStreamEvent[] = [];
    for await (const event of streamResponse(createRouter({ routes: [{ provider: first, model: 'ma' }, { provider: second, model: 'mb' }] }), REQUEST, {
      commitsPublicOutput: (current, state) => {
        attempts.push(`${state.attemptToken}:${current.event.type}`);
        return false;
      },
    })) events.push(event);
    assert.deepEqual(events.map((event) => event.event.type), ['response.created', 'invocation.completed']);
    assert.notEqual(attempts[0]?.split(':').slice(-1)[0], undefined);
    assert.notEqual(attempts[0]?.replace(/:response\.created$/, ''), attempts[1]?.replace(/:invocation\.completed$/, ''), 'each route invocation has an opaque distinct Core token');
  });

  it('rejects a naturally truncated provider stream instead of treating it as a successful empty completion', async () => {
    const first = streaming('a', [{
      responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: {
        type: 'response.output_text.delta', sequenceNumber: 0, responseId: 'resp_a',
        itemId: 'item_a', outputIndex: 0, contentIndex: 0, delta: 'truncated',
      },
    }]);
    await assert.rejects(
      (async () => {
        for await (const _event of streamResponse(createRouter({ routes: [{ provider: first, model: 'ma' }] }), REQUEST)) {
          // The delta can be observed only by canonical callers; the stream is
          // still invalid because no terminal lifecycle event arrived.
        }
      })(),
      (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true,
    );
  });

  // Observers read the yielded event, and hosts frame the throw that follows
  // as the client's one error; neither may happen twice.
  it('yields a committed in-band error once, then throws it as the one terminal failure without fallback', async () => {
    const value = response('ma');
    const first = streaming('a', [
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId: value.id, response: { ...value, status: 'in_progress', completedAt: null } } },
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.delta', sequenceNumber: 1, responseId: value.id, itemId: 'item_a', outputIndex: 0, contentIndex: 0, delta: 'partial' } },
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'error', sequenceNumber: 2, responseId: value.id, error: { message: 'upstream failure', code: 'server_error' } } },
    ]);
    let secondCalls = 0;
    const second = defineProvider({
      name: 'b', capabilities: [] as const, profile: profile('b'),
      async chat(request: ChatRequest) { return legacy(request.model); },
      async invoke(request: CanonicalResponseRequest) { secondCalls += 1; return result(response(request.model)); },
      async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
        secondCalls += 1;
        const served = response(request.model);
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: served.id, response: served } };
      },
    });
    const yielded: string[] = [];
    const errors: RouterLifecycleEvent[] = [];
    await assert.rejects(
      (async () => {
        for await (const event of streamResponse(createRouter({ routes: [{ provider: first, model: 'ma' }, { provider: second, model: 'mb' }] }), REQUEST, {
          observers: [(event) => { if (event.stage === 'error') errors.push(event); }],
        })) yielded.push(event.event.type);
      })(),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.subkind, 'ServerError');
        assert.equal(error.data.provider, 'a');
        assert.equal(error.data.providerCode, 'server_error');
        return true;
      },
    );
    assert.deepEqual(yielded, ['response.created', 'response.output_text.delta', 'error']);
    assert.equal(errors.length, 1, 'the failure is accounted once');
    assert.equal(secondCalls, 0, 'a committed stream never falls back');
  });

  it("raises a provider error event that arrives before anything is committed as the provider's error, classified for its dialect", async () => {
    const value = response('ma');
    const event = { type: 'error' as const, sequenceNumber: 0, responseId: value.id, error: { code: 'rate_limit_error', message: 'provider response failed' } };
    const failing = () => streaming('a', [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event }]);
    const options = { classifyStreamFailure: (error: { readonly code: string }) => error.code === 'rate_limit_error' ? { subkind: 'RateLimit' as const, statusCode: 429, providerType: error.code } : undefined };
    const served: string[] = [];
    for await (const streamed of streamResponse(createRouter({ routes: [{ provider: failing(), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }] }), REQUEST, options)) served.push(streamed.event.type);
    assert.deepEqual(served, ['response.completed'], 'the next route serves');
    await assert.rejects(
      (async () => {
        for await (const _event of streamResponse(createRouter({ routes: [{ provider: failing(), model: 'ma' }] }), REQUEST, options)) {
          // A lone route's failure reaches the caller as the provider's error.
        }
      })(),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.deepEqual([error.data.subkind, error.data.statusCode, error.data.providerType, error.data.provider], ['RateLimit', 429, 'rate_limit_error', 'a']);
        return true;
      },
    );
  });

  it('classifies a provider error event after output as it does one before it', async () => {
    const value = response('ma');
    const provider = streaming('a', [
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId: value.id, response: { ...value, status: 'in_progress', completedAt: null } } },
      { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'error', sequenceNumber: 1, responseId: value.id, error: { code: 'rate_limit_error', message: 'provider response failed' } } },
    ]);
    await assert.rejects(
      (async () => {
        for await (const _event of streamResponse(createRouter({ routes: [{ provider, model: 'ma' }] }), REQUEST, { classifyStreamFailure: (error) => ({ subkind: 'RateLimit', statusCode: 429, providerType: error.code }) })) {
          // The first event commits the stream.
        }
      })(),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.deepEqual([error.data.subkind, error.data.statusCode, error.data.providerType, error.data.providerCode], ['RateLimit', 429, 'rate_limit_error', 'rate_limit_error']);
        return true;
      },
    );
  });

  describe('a response the provider calls failed', () => {
    const failed: CanonicalResponse = { ...response('ma'), status: 'failed', termination: { reason: 'error' }, error: { code: 'server_error', message: 'upstream failure' } };
    const provider = (): ProviderClient => ({
      ...streaming('a', [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.failed', sequenceNumber: 0, responseId: failed.id, response: failed } }]),
      invoke: async () => result(failed),
    });
    const both = () => createRouter({ routes: [{ provider: provider(), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }] });
    const types = async (router: ReturnType<typeof createRouter>, options: ResponseStreamOptions) => {
      const seen: string[] = [];
      for await (const event of streamResponse(router, REQUEST, options)) seen.push(event.event.type);
      return seen;
    };

    it('is the result of a call whose caller can read one', async () => {
      assert.equal((await respond(both(), REQUEST)).responses[0]?.status, 'failed');
      assert.deepEqual(await types(both(), {}), ['response.failed']);
    });

    it('keeps a buffered answer the provider wrote before it failed, unless it names an error', async () => {
      const options = { failedResponseIsFailure: true };
      const { error: _error, ...unnamed } = failed;
      const text: CanonicalResponse['output'] = [{ type: 'message', id: 'msg_1', assistantMessageId: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'yes', annotations: [] }] }];
      for (const [output, served] of [[text, 'ma'], [[], 'mb']] as const) {
        const partial: ProviderClient = { ...provider(), invoke: async () => result({ ...unnamed, output }) };
        const router = createRouter({ routes: [{ provider: partial, model: 'ma' }, { provider: succeeding('b'), model: 'mb' }] });
        assert.equal((await respond(router, REQUEST, options)).responses[0]?.model, served);
      }
    });

    it("is the provider's error where the caller can't, so the next route serves", async () => {
      const options = { failedResponseIsFailure: true };
      assert.equal((await respond(both(), REQUEST, options)).responses[0]?.model, 'mb');
      assert.deepEqual(await types(both(), options), ['response.completed']);
      const alone = createRouter({ routes: [{ provider: provider(), model: 'ma' }], retries: { maxAttempts: 1 } });
      for (const call of [respond(alone, REQUEST, options), types(alone, options)]) {
        await assert.rejects(call, (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.deepEqual([error.data.subkind, error.data.provider, error.data.providerCode, error.data.message], ['ServerError', 'a', 'server_error', 'upstream failure']);
          return true;
        });
      }
    });
  });

  it("classifies a pre-commit stream error by the wire of the member that attempted it", async () => {
    // The same rate_limit_error code is a documented rate limit only on Messages.
    const wires: Record<string, string> = { 'chat-member': 'openai.chat-completions', 'messages-member': 'anthropic.messages' };
    const failing = (name: string) => streaming(name, [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'error' as const, sequenceNumber: 0, responseId: response('m').id, error: { code: 'rate_limit_error', message: 'provider response failed' } } }]);
    const seen: string[] = [];
    const classifyStreamFailure = (error: { readonly code: string }, route: { readonly deploymentId?: string }) => {
      seen.push(route.deploymentId!);
      return wires[route.deploymentId!] === 'anthropic.messages' && error.code === 'rate_limit_error' ? { subkind: 'RateLimit' as const, statusCode: 429, providerType: error.code } : undefined;
    };
    await assert.rejects(
      (async () => {
        for await (const _event of streamResponse(createRouter({ routes: [
          { provider: failing('a'), model: 'ma', deploymentId: 'chat-member' },
          { provider: failing('b'), model: 'mb', deploymentId: 'messages-member' },
        ] }), REQUEST, { classifyStreamFailure })) {
          assert.fail('unexpected public output');
        }
      })(),
      (error: unknown) => {
        assert.ok(error instanceof AllRoutesFailedError);
        assert.deepEqual(error.data.attempts.map((attempt) => attempt.error.kind === 'Provider' ? [attempt.error.provider, attempt.error.subkind] : [attempt.error.kind]), [['a', 'ServerError'], ['b', 'RateLimit']]);
        return true;
      },
    );
    assert.deepEqual(seen, ['chat-member', 'messages-member']);
  });

  it('makes a successful continuation lease terminal before a projection callback can throw', async () => {
    let puts = 0;
    let secondCalls = 0;
    const store: ContinuationLeaseStore = {
      async put() { puts += 1; },
      async resolve() { return []; },
      async consume() {},
    };
    const first = streaming('a', [{
      responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: {
        type: 'response.output_item.done', sequenceNumber: 0, responseId: 'resp_a', outputIndex: 0,
        item: {
          type: 'function_call', id: 'item_a', assistantMessageId: 'assistant_a', status: 'completed',
          callId: 'call_a', callIdSource: 'provider', name: 'lookup', arguments: '{}',
        },
      },
    }]);
    const second = defineProvider({
      name: 'b', capabilities: [] as const, profile: profile('b'),
      async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
      async invoke(request: CanonicalResponseRequest) { return result(response(request.model)); },
      async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
        secondCalls += 1;
        const value = response(request.model);
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: value.id, response: value } };
      },
    });

    await assert.rejects(
      (async () => {
        for await (const _event of streamResponse(createRouter({
          routes: [{ provider: first, model: 'ma' }, { provider: second, model: 'mb' }],
        }), REQUEST, {
          continuation: { store, ownerKey: 'owner', publicModelGroup: 'group' },
          // This remains retry-eligible absent the successful lease latch.
          // A generic Error would be terminal under configuration-error
          // classification and would not prove the no-fallback invariant.
          commitsPublicOutput: () => {
            throw new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'a', model: 'ma', message: 'projection transient failure' });
          },
        })) {
          // The callback throws before Core may yield the event.
        }
      })(),
      /projection transient failure/,
    );
    assert.equal(puts, 1);
    assert.equal(secondCalls, 0);
  });
  it('leases a truncated turn from both the buffered and streamed paths, but not a failed one', async () => {
    const truncated = (model: string, status: CanonicalResponse['status'], reason: 'length' | 'error'): CanonicalResponse => ({
      ...response(model), status, termination: { reason },
      output: [{ type: 'function_call', id: 'item_t', assistantMessageId: 'am_t', status: 'completed', callId: 'call_t', callIdSource: 'provider', name: 'lookup', arguments: '{}' }],
    });
    const leases = async (status: CanonicalResponse['status'], reason: 'length' | 'error', stream: boolean) => {
      const puts: unknown[] = [];
      const store: ContinuationLeaseStore = {
        async put(lease) { puts.push(lease); },
        async resolve() { return []; },
        async consume() {},
      };
      const value = truncated('ma', status, reason);
      const provider = defineProvider({
        name: 'a', capabilities: [] as const, profile: profile('a'),
        async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
        async invoke() { return result(value); },
        async *streamEvents(): AsyncIterable<ModelStreamEvent> {
          yield {
            responseIndex: 0, inputIndex: 0, candidateIndex: 0,
            event: {
              type: status === 'completed' ? 'response.completed' : status === 'failed' ? 'response.failed' : 'response.incomplete',
              sequenceNumber: 0, responseId: value.id, response: value,
            },
          };
        },
      });
      const router = createRouter({ routes: [{ provider, model: 'ma' }] });
      const options = { continuation: { store, ownerKey: 'owner', publicModelGroup: 'group' } };
      if (stream) { for await (const _event of streamResponse(router, REQUEST, options)) { /* drain */ } }
      else await respond(router, REQUEST, options);
      return puts.length;
    };
    assert.equal(await leases('incomplete', 'length', false), 1);
    assert.equal(await leases('incomplete', 'length', true), 1);
    assert.equal(await leases('failed', 'error', false), 0);
    assert.equal(await leases('failed', 'error', true), 0);
  });
});

// An embedder's `retryWait` retries one route in place before failover moves
// to the next; it is how a follow-up turn keeps a provider's prompt cache.
function unavailable(provider: string, model: string): ProviderError {
  return new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', provider, model, statusCode: 503, message: 'try again' });
}

/** Fails its first `failures` calls with a 503, then serves. */
function flaky(name: string, failures: number, calls: { count: number }): ProviderClient {
  return defineProvider({
    name,
    capabilities: [] as const,
    profile: profile(name),
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
    async invoke(request: CanonicalResponseRequest) {
      calls.count += 1;
      if (calls.count <= failures) throw unavailable(name, request.model);
      return result(response(request.model));
    },
    async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
      calls.count += 1;
      if (calls.count <= failures) throw unavailable(name, request.model);
      const value = response(request.model);
      yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: value.id, response: value } };
    },
  });
}

describe('retrying a route in place', () => {
  it('respond retries a route for as long as retryWait gives a wait, sleeping that wait', async () => {
    const first = { count: 0 };
    const second = { count: 0 };
    const slept: number[] = [];
    const asked: number[] = [];
    const lifecycle: RouterLifecycleEvent[] = [];
    const router = createRouter({ routes: [{ provider: flaky('a', 5, first), model: 'ma' }, { provider: flaky('b', 0, second), model: 'mb' }], retries: { maxAttempts: 3 } });
    const out = await respond(router, REQUEST, {
      retryWait: (_error, attempt) => { asked.push(attempt); return [500, 1000][attempt]; },
      sleep: async (ms) => { slept.push(ms); },
      observers: [(event: RouterLifecycleEvent) => { lifecycle.push(event); }],
    });
    assert.equal(out.responses[0]?.model, 'mb');
    // Three tries on the first route (the policy's cap), then the next route.
    assert.equal(first.count, 3);
    assert.equal(second.count, 1);
    assert.deepEqual(asked, [0, 1]);
    assert.deepEqual(slept, [500, 1000]);
    assert.deepEqual(lifecycle.filter((event) => event.stage === 'retry-attempt').map((event) => [event.attempt, 'backoffMs' in event ? event.backoffMs : undefined]), [[1, 500], [2, 1000]]);
  });

  it('respond retries in place on a failure failover would not move on', async () => {
    const calls = { count: 0 };
    const router = createRouter({ routes: [{ provider: flaky('a', 1, calls), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }], retries: { maxAttempts: 2 } });
    const out = await respond(router, REQUEST, { failover: () => false, retryWait: () => 0, sleep: async () => {} });
    assert.equal(out.responses[0]?.model, 'ma');
    assert.equal(calls.count, 2);
  });

  it('streamResponse retries a route before its first public event when retryWait gives a wait', async () => {
    const calls = { count: 0 };
    const slept: number[] = [];
    const tokens = new Set<string>();
    const lifecycle: RouterLifecycleEvent[] = [];
    const router = createRouter({ routes: [{ provider: flaky('a', 2, calls), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }], retries: { maxAttempts: 3 } });
    const events: ModelStreamEvent[] = [];
    for await (const event of streamResponse(router, REQUEST, {
      retryWait: (_error, attempt) => [500, 1000][attempt],
      sleep: async (ms) => { slept.push(ms); },
      commitsPublicOutput: (_event, state) => { tokens.add(state.attemptToken); return true; },
      observers: [(event: RouterLifecycleEvent) => { lifecycle.push(event); }],
    })) events.push(event);
    assert.equal(calls.count, 3);
    assert.deepEqual(slept, [500, 1000]);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event.type === 'response.completed' && events[0].event.response.model, 'ma');
    // The serving attempt is the third native invocation, with its own token.
    assert.deepEqual([...tokens].map((token) => token.split(':').at(-1)), ['2']);
    assert.deepEqual(lifecycle.filter((event) => event.stage === 'retry-attempt').map((event) => event.attempt), [1, 2]);
  });

  it('streamResponse does not retry a route after it committed an event', async () => {
    let retried = 0;
    const delta: ModelStreamEvent = {
      responseIndex: 0, inputIndex: 0, candidateIndex: 0,
      event: { type: 'response.output_text.delta', sequenceNumber: 0, responseId: 'resp_a', itemId: 'item_a', outputIndex: 0, contentIndex: 0, delta: 'partial' },
    };
    const router = createRouter({ routes: [{ provider: streaming('a', [delta], unavailable('a', 'ma')), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }], retries: { maxAttempts: 3 } });
    await assert.rejects(async () => {
      for await (const _event of streamResponse(router, REQUEST, { retryWait: () => { retried += 1; return 0; }, sleep: async () => {} })) {
        // drain
      }
    }, (error: unknown) => error instanceof ProviderError && error.data.provider === 'a');
    assert.equal(retried, 0);
  });

  it("streamResponse surfaces a route's own error when only that route was tried", async () => {
    const calls = { count: 0 };
    const router = createRouter({ routes: [{ provider: flaky('a', 9, calls), model: 'ma' }], retries: { maxAttempts: 3 } });
    await assert.rejects(async () => {
      for await (const _event of streamResponse(router, REQUEST, { retryWait: () => 0, sleep: async () => {} })) {
        // drain
      }
    }, (error: unknown) => error instanceof ProviderError && error.data.subkind === 'ServiceUnavailable');
    assert.equal(calls.count, 3);
  });

  it('streamResponse without retryWait never retries a route', async () => {
    const calls = { count: 0 };
    const router = createRouter({ routes: [{ provider: flaky('a', 1, calls), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }], retries: { maxAttempts: 3 } });
    const events: ModelStreamEvent[] = [];
    for await (const event of streamResponse(router, REQUEST)) events.push(event);
    assert.equal(calls.count, 1);
    assert.equal(events[0]?.event.type === 'response.completed' && events[0].event.response.model, 'mb');
  });

  it('an abort during the wait ends the call as cancelled without another attempt', async () => {
    for (const mode of ['buffered', 'stream'] as const) {
      const calls = { count: 0 };
      const controller = new AbortController();
      const router = createRouter({ routes: [{ provider: flaky('a', 1, calls), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }], retries: { maxAttempts: 3 } });
      const options = {
        signal: controller.signal,
        retryWait: () => 500,
        sleep: async (_ms: number, signal: AbortSignal) => { controller.abort(); signal.throwIfAborted(); },
      };
      const run = mode === 'buffered' ? () => respond(router, REQUEST, options) : async () => {
        for await (const _event of streamResponse(router, REQUEST, options)) {
          // drain
        }
      };
      await assert.rejects(run, (error: unknown) => extractRouterErrorData(error)?.kind === 'Network', mode);
      assert.equal(calls.count, 1, mode);
    }
  });

  /** Answers its first `failures` calls with a 503, then refuses every later one before calling its provider, as a route left no key does. */
  function refusingAfter(name: string, failures: number, calls: { count: number }): ProviderClient {
    const fail = (model: string): Error => {
      calls.count += 1;
      return calls.count <= failures ? unavailable(name, model) : markCandidateLocalRefusal(new Error(`${name} has no key left`));
    };
    return defineProvider({
      name,
      capabilities: [] as const,
      profile: profile(name),
      async chat(request: ChatRequest): Promise<ChatResponse> { return legacy(request.model); },
      async invoke(request: CanonicalResponseRequest): Promise<ModelInvocationResult> { throw fail(request.model); },
      // Every call fails before its first event.
      async *streamEvents(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> { throw fail(request.model); },
    });
  }

  /** Runs one call to its end: the model that served it, or the error it ended with. */
  async function settle(mode: 'buffered' | 'stream', router: ReturnType<typeof createRouter>, options: ResponseCallOptions & ResponseStreamOptions): Promise<unknown> {
    try {
      if (mode === 'buffered') return (await respond(router, REQUEST, options)).responses[0]?.model;
      let model: string | undefined;
      for await (const event of streamResponse(router, REQUEST, options)) if (event.event.type === 'response.completed') model = event.event.response.model;
      return model;
    } catch (error) {
      return error;
    }
  }

  it('a retry refused before it was sent moves on only where failover moves on from the failure the retry followed', async () => {
    for (const mode of ['buffered', 'stream'] as const) {
      for (const movesOn of [true, false]) {
        const calls = { count: 0 };
        const asked: string[] = [];
        const router = createRouter({ routes: [{ provider: refusingAfter('a', 1, calls), model: 'ma' }, { provider: succeeding('b'), model: 'mb' }], retries: { maxAttempts: 3 } });
        const ended = await settle(mode, router, {
          retryWait: () => 0,
          sleep: async () => {},
          failover: (error: RouterErrorData) => { asked.push(error.kind === 'Provider' ? `${error.provider}:${error.subkind}` : error.kind); return movesOn; },
        });
        const label = `${mode}, failover ${movesOn ? 'moves on' : 'stops'}`;
        assert.equal(calls.count, 2, label);
        // The retry skipped failover; the refusal asks it, about the 503 the retry followed.
        assert.deepEqual(asked, ['a:ServiceUnavailable'], label);
        if (movesOn) assert.equal(ended, 'mb', label);
        else assert.ok(ended instanceof ProviderError && ended.data.provider === 'a' && ended.data.subkind === 'ServiceUnavailable', label);
      }
    }
  });

  it('a refusal of a route not yet tried leaves failover with the failure that led to it', async () => {
    for (const mode of ['buffered', 'stream'] as const) {
      const asked: string[] = [];
      const router = createRouter({ routes: [
        { provider: flaky('a', 1, { count: 0 }), model: 'ma' },
        { provider: refusingAfter('b', 0, { count: 0 }), model: 'mb' },
        { provider: succeeding('c'), model: 'mc' },
      ], retries: { maxAttempts: 1 } });
      const ended = await settle(mode, router, { failover: (error: RouterErrorData) => { asked.push(error.kind === 'Provider' ? error.provider : error.kind); return true; } });
      assert.equal(ended, 'mc', mode);
      assert.deepEqual(asked, ['a'], mode);
    }
  });
});

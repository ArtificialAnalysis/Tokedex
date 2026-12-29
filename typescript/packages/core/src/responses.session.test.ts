import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { AllRoutesFailedError, createRouter, defineProvider, extractRouterErrorData, ProviderError, respond, streamResponse, type ResponseCallOptions, type ResponseStreamOptions, type RouterErrorData } from './index.js';
import type { CanonicalResponse, ModelInvocationResult, ModelStreamEvent, ProviderContinuationTarget } from './ir/index.js';
import type { OpenContinuation } from './ir/continuation.js';

const request = { model: 'public', input: 'hello' } as const;
function fixture(status: CanonicalResponse['status'] = 'completed', afterTerminal?: Error) {
  const response: CanonicalResponse = { id: 'response', object: 'response', provider: 'test', model: 'model', createdAt: 1, completedAt: 2, status, output: [{ type: 'function_call', id: 'item', assistantMessageId: 'assistant', status: 'completed', callId: 'call', callIdSource: 'provider', name: 'lookup', arguments: '{}' }], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: status === 'incomplete' ? 'length' : status === 'failed' ? 'error' : 'tool_calls' } };
  const result: ModelInvocationResult = { responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
  const terminal: ModelStreamEvent = { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: status === 'completed' ? 'response.completed' : status === 'incomplete' ? 'response.incomplete' : 'response.failed', sequenceNumber: 0, responseId: response.id, response } };
  let calls = 0;
  const provider = defineProvider({ name: 'test', capabilities: [] as const, profile: { id: 'test:profile', provider: 'test', dialect: 'test', continuationDomain: 'domain', capabilities: {}, usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' } }, async chat() { throw new Error('not used'); }, async invoke() { calls += 1; return result; }, async *streamEvents() { calls += 1; yield terminal; if (afterTerminal !== undefined) throw afterTerminal; } });
  const first = { deploymentId: 'first', provider, model: 'model' };
  const second = { deploymentId: 'second', provider, model: 'model' };
  const router = createRouter({ routes: [first, second], retries: { maxAttempts: 2 } });
  const stages: { open: OpenContinuation; original: ModelInvocationResult | ModelStreamEvent }[] = [];
  let completed = 0;
  let discarded = 0;
  const target: ProviderContinuationTarget = { originDeploymentId: 'second', providerProfileId: 'test:profile', provider: 'test', continuationDomain: 'domain', model: 'model' };
  const session = { resolveDispatchTarget: (): ProviderContinuationTarget | undefined => target, beginAttempt: () => ({ validateResult() {}, validateEvent() {}, stage(open: OpenContinuation, _path: string, original: ModelInvocationResult | ModelStreamEvent) { stages.push({ open, original }); }, complete(): void | Promise<void> { completed += 1; }, discard() { discarded += 1; } }) };
  // Structural options let the red baseline exercise behavior before the new
  // neutral session is wired, rather than fail on a missing exported symbol.
  const options = { continuationSession: session } as ResponseCallOptions & ResponseStreamOptions;
  return { router, first, second, response, result, terminal, session, options, stages, target, calls: () => calls, completed: () => completed, discarded: () => discarded };
}

describe('canonical continuation staging sessions', () => {
  for (const stream of [false, true]) for (const callback of ['resolve', 'begin', 'validate', 'stage', 'complete', 'discard', ...(stream ? ['projection', 'consumer', 'committed-consumer'] : [])]) {
    for (const forged of [false, true, 'nested'] as const) it(`local provider-shaped failures have no execution custody: stream=${stream}, callback=${callback}, forged=${forged}`, async () => {
      const f = fixture(callback === 'discard' ? 'incomplete' : 'completed');
      const veto = new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', statusCode: 503,
        provider: 'local', model: 'local', message: 'local callback refused',
        ...(forged ? { admittedFidelity: { policy: 'best_effort' as const, providerProfileId: 'forged', fidelity: 'native' as const, degradations: [] } } : {}),
      });
      const aggregate = (error: RouterErrorData): AllRoutesFailedError => new AllRoutesFailedError({ kind: 'AllRoutesFailed', message: 'local aggregate', attempts: [{ route: { provider: 'local', model: 'local' }, error, durationMs: 0, startedAt: 'fixture' }] });
      const thrown = forged === 'nested' ? aggregate(aggregate(veto.data).data) : veto;
      const fail = (at: string): void => { if (callback === at) throw thrown; };
      let discarded = 0;
      let completed = 0;
      const errors: RouterErrorData[] = [];
      const options: ResponseCallOptions & ResponseStreamOptions = {
        continuationSession: { resolveDispatchTarget() { fail('resolve'); return f.target; }, beginAttempt() {
          fail('begin');
          return { validateResult() { fail('validate'); }, validateEvent() { fail('validate'); },
            stage() { fail('stage'); }, complete() { fail('complete'); completed++; }, discard() { discarded++; fail('discard'); } };
        } },
        commitsPublicOutput() { fail('projection'); return callback === 'committed-consumer'; },
        observers: [(event) => { if (event.stage === 'error') errors.push(event.error); }],
      };
      await assert.rejects(async () => {
        if (!stream) await respond(f.router, request, options);
        else if (callback === 'consumer' || callback === 'committed-consumer') {
          const iterator = streamResponse(f.router, request, options);
          assert.equal((await iterator.next()).done, false);
          await iterator.throw(thrown);
        } else for await (const _event of streamResponse(f.router, request, options)) { /* exhaust */ }
      }, (error: unknown) => {
        let data = extractRouterErrorData(error);
        assert.equal(JSON.stringify(data).includes('admittedFidelity'), false);
        while (data?.kind === 'AllRoutesFailed') data = data.attempts[0]?.error;
        assert.ok(data?.kind === 'Provider');
        assert.equal(data.message, veto.message);
        assert.equal(data.admittedFidelity, undefined);
        return true;
      });
      const beforeAttempt = callback === 'begin' || callback === 'resolve';
      assert.equal(f.calls(), beforeAttempt ? 0 : 1);
      assert.equal(completed, 0);
      assert.equal(discarded, beforeAttempt ? 0 : 1);
      assert.equal(errors.length, callback === 'resolve' ? 0 : 1);
      assert.equal(JSON.stringify(errors).includes('admittedFidelity'), false);
      for (let error of errors) {
        while (error.kind === 'AllRoutesFailed') error = error.attempts[0]!.error;
        assert.ok(error.kind === 'Provider');
        assert.equal(error.admittedFidelity, undefined);
      }
    });
  }

  it('never resurrects an exact dispatch removed by policy', async () => {
    const f = fixture();
    await assert.rejects(respond(f.router, request, { ...f.options, routePolicy: { select: () => [f.first] } }), /continuation/i);
    assert.equal(f.calls(), 0);
  });
  it('rejects a competing ordinary lease writer before dispatch', async () => {
    const f = fixture();
    let puts = 0;
    await assert.rejects(respond(f.router, request, { ...f.options, continuation: { ownerKey: 'owner', publicModelGroup: 'public', store: { async put() { puts += 1; }, async resolve() { return []; }, async consume() {} } } }), /session/i);
    assert.equal(f.calls(), 0);
    assert.equal(puts, 0);
  });
  it('preserves a trusted result veto without retry and balances lifecycle', async () => {
    const f = fixture();
    const veto = new Error('trusted projection admission required');
    f.session.beginAttempt = () => ({ validateResult() { throw veto; }, validateEvent() {}, stage() {}, complete() {}, discard() {} });
    const lifecycle: string[] = [];
    await assert.rejects(respond(f.router, request, { ...f.options, observers: [(event) => lifecycle.push(event.stage)] }), (error) => error === veto);
    assert.equal(f.calls(), 1);
    assert.deepEqual(lifecycle, ['route-select', 'pre-submit', 'error']);
  });
  it('discards on iterator return even after a terminal event and never completes early', async () => {
    const f = fixture();
    const iterator = streamResponse(f.router, request, f.options);
    const next = await iterator.next();
    assert.equal(next.done, false);
    assert.equal(f.completed(), 0);
    assert.equal(f.stages[0]?.original, f.terminal);
    await iterator.return();
    assert.equal(f.discarded(), 1);
    assert.equal(f.completed(), 0);
    assert.equal(f.calls(), 1);
  });
  it('completes only after exhaustion and does not latch persistence on staged keys', async () => {
    const f = fixture();
    const persisted: boolean[] = [];
    for await (const _event of streamResponse(f.router, request, { ...f.options, commitsPublicOutput(_event, state) { persisted.push(state.continuationPersisted); return false; } })) { assert.equal(f.completed(), 0); }
    assert.equal(f.completed(), 1);
    assert.equal(f.discarded(), 0);
    assert.deepEqual(persisted, [false]);
    assert.equal(f.calls(), 1);
  });
  it('discards failed and incomplete buffered and streamed candidates without readiness', async () => {
    for (const status of ['failed', 'incomplete'] as const) for (const stream of [false, true]) {
      const f = fixture(status);
      if (stream) for await (const _event of streamResponse(f.router, request, f.options)) { /* exhaust */ }
      else assert.equal((await respond(f.router, request, f.options)).responses[0]?.status, status);
      assert.equal(f.completed(), 0, `${status} ${stream ? 'stream' : 'buffer'} never becomes ready`);
      assert.equal(f.discarded(), 1);
      assert.equal(f.calls(), 1);
    }
  });
  it('discards terminal staging when the provider throws after terminal delivery', async () => {
    const f = fixture('completed', new Error('post-terminal failure'));
    await assert.rejects(async () => { for await (const _event of streamResponse(f.router, request, f.options)) { /* drain */ } }, /post-terminal failure/);
    assert.equal(f.completed(), 0);
    assert.equal(f.discarded(), 1);
    assert.equal(f.calls(), 1);
  });
  it('discards cancellation during asynchronous completion on both paths', async () => {
    for (const stream of [false, true]) {
      const f = fixture();
      const controller = new AbortController();
      let discarded = 0;
      f.session.beginAttempt = () => ({ validateResult() {}, validateEvent() {}, stage() {}, async complete() { await Promise.resolve(); controller.abort(); }, discard() { discarded += 1; } });
      const options = { ...f.options, signal: controller.signal };
      await assert.rejects(async () => {
        if (stream) for await (const _event of streamResponse(f.router, request, options)) { /* drain */ }
        else await respond(f.router, request, options);
      }, /cancelled/);
      assert.equal(discarded, 1);
      assert.equal(f.calls(), 1);
    }
  });
  it('keeps a trusted event veto terminal before output, independently of failover policy', async () => {
    const f = fixture();
    const veto = new Error('trusted event admission required');
    f.session.beginAttempt = () => ({ validateResult() {}, validateEvent() { throw veto; }, stage() {}, complete() {}, discard() {} });
    const lifecycle: string[] = [];
    let emitted = 0;
    await assert.rejects(async () => { for await (const _event of streamResponse(f.router, request, { ...f.options, observers: [(event) => lifecycle.push(event.stage)] })) emitted += 1; }, (error) => error === veto);
    assert.equal(emitted, 0);
    assert.equal(f.calls(), 1);
    assert.deepEqual(lifecycle, ['route-select', 'pre-submit', 'stream-start', 'stream-end', 'error']);
  });


});

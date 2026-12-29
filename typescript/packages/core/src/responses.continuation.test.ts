import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createRouter, defineProvider, respond, responseContinuationTarget, streamResponse, type ChatResponse } from './index.js';
import { createInMemoryContinuationLeaseStore, FidelityError, type CanonicalResponse, type CanonicalResponseRequest, type ContinuationLeaseLookup, type ContinuationLeaseStore, type InputItem, type ProviderContinuationLease } from './ir/index.js';

const input: readonly InputItem[] = [
  { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
  { type: 'function_call_output', callId: 'caller', output: 'result' },
];
const request: CanonicalResponseRequest = { model: 'public-model', input };

function fixture(terminal: Partial<CanonicalResponse> = {}, names: readonly string[] = ['A', 'B']) {
  const dispatched: CanonicalResponseRequest[] = [];
  const calls: string[] = [];
  const routes = names.map((name) => ({
    deploymentId: name, model: `model-${name}`,
    provider: defineProvider({
      name, capabilities: [] as const,
      profile: { id: `profile-${name}`, provider: name, dialect: `fixture.${name}`, capabilities: {}, usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' } },
      async chat(): Promise<ChatResponse> { throw new Error('unexpected legacy dispatch'); },
      async invoke(value: CanonicalResponseRequest) {
        calls.push(name);
        dispatched.push(structuredClone(value));
        return { responses: [{ ...response(value.model), ...terminal }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
      },
      async *streamEvents(value: CanonicalResponseRequest) {
        calls.push(name);
        dispatched.push(structuredClone(value));
        const completed = { ...response(value.model), ...terminal };
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed' as const, sequenceNumber: 0, responseId: completed.id, response: completed } };
      },
    }),
  }));
  const router = createRouter({ routes, retries: { maxAttempts: 1 } });
  return { router, dispatched, calls };
}

function response(model: string): CanonicalResponse {
  return { id: 'response', object: 'response', provider: 'fixture', model, createdAt: 1, completedAt: 2, status: 'completed', output: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop' } };
}

function lease(target: ProviderContinuationLease['target'], callId = 'caller'): ProviderContinuationLease {
  return { schemaVersion: 1, leaseId: `lease-${callId}`, ownerKey: 'owner', publicModelGroup: 'namespace', target, reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId }], createdAt: 1, expiresAt: 10_000 };
}

const missing = (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === 'router.continuation.affinity_missing';

for (const stream of [false, true]) {
  describe(`tool continuation resolution (${stream ? 'streamed' : 'buffered'})`, () => {
    async function run(f: ReturnType<typeof fixture>, value: CanonicalResponseRequest, store: ContinuationLeaseStore, mode?: 'refuse' | 'unpinned', onServed?: () => void) {
      const options = { continuation: { store, ownerKey: 'owner', publicModelGroup: 'namespace', ...(mode === undefined ? {} : { unleasedToolCalls: mode }), ...(onServed === undefined ? {} : { onUnleasedToolCallsServed: onServed }) } };
      if (stream) { for await (const _packet of streamResponse(f.router, value, options)) { /* drain */ } }
      else await respond(f.router, value, options);
    }

    it('keeps missing affinity refused by default on heterogeneous routes', async () => {
      const f = fixture();
      await assert.rejects(run(f, request, createInMemoryContinuationLeaseStore()), missing);
      assert.deepEqual(f.calls, []);
    });

    it('enforces explicit refusal even on one route', async () => {
      for (const names of [['A'], ['A', 'B']]) {
        const f = fixture({}, names);
        await assert.rejects(run(f, request, createInMemoryContinuationLeaseStore(), 'refuse'), missing);
        assert.deepEqual(f.calls, []);
      }
    });


    it('keeps a throwing served observer from retrying a successful dispatch', async () => {
      const f = fixture();
      let observed = 0;
      await run(f, request, createInMemoryContinuationLeaseStore(), 'unpinned', () => {
        observed += 1;
        throw new Error('observational fixture failure');
      });
      assert.deepEqual(f.calls, ['A']);
      assert.deepEqual(f.dispatched[0]?.input, input);
      assert.equal(observed, 1);
    });

    it('never restores historical replay state on the explicit zero-hit path', async () => {
      const f = fixture();
      const backing = createInMemoryContinuationLeaseStore({ now: () => 1_000 });
      const oldCall = { ...input[0]!, assistantMessageId: 'older-assistant', callId: 'older' } as InputItem;
      const oldLease = { ...lease(responseContinuationTarget(f.router.routes[1]!), 'older'), replayItems: [{ type: 'function_call' as const, callId: 'older', name: 'lookup', arguments: '{}', providerState: [{ type: 'google.thought_signature' as const, signature: 'foreign-fixture-signature', encoding: 'base64' as const }] as const }] };
      await backing.put(oldLease);
      const lookups: ContinuationLeaseLookup[] = [];
      const store: ContinuationLeaseStore = { ...backing, async resolve(lookup) { lookups.push(lookup); return backing.resolve(lookup); } };
      const fullInput: readonly InputItem[] = [oldCall, { type: 'function_call_output', callId: 'older', output: 'old result' }, { type: 'message', role: 'user', content: 'next' }, ...input];
      await run(f, { ...request, input: fullInput }, store, 'unpinned');
      assert.deepEqual(f.dispatched[0]?.input, fullInput);
      assert.equal(lookups.length, 1, 'the unleased lookup never requests historical replay keys');
      assert.deepEqual(f.calls, ['A']);
    });

    it('does not report failed or cancelled canonical terminal output as unleased success', async () => {
      for (const terminal of [
        { status: 'failed' as const, termination: { reason: 'error' as const } },
        { status: 'cancelled' as const, termination: { reason: 'cancelled' as const } },
        { termination: { reason: 'error' as const } },
      ]) {
        const f = fixture(terminal);
        let served = 0;
        await run(f, request, createInMemoryContinuationLeaseStore(), 'unpinned', () => { served += 1; });
        assert.deepEqual(f.calls, ['A']);
        assert.equal(served, 0);
      }
    });

    it('takes back a signed call with declared defaults filled in, and sends the signed arguments', async () => {
      const f = fixture();
      const store = createInMemoryContinuationLeaseStore({ now: () => 1_000 });
      const providerState = [{ type: 'google.thought_signature' as const, signature: 'fixture-signature', encoding: 'base64' as const }] as const;
      await store.put({ ...lease(responseContinuationTarget(f.router.routes[1]!)), replayItems: [{ type: 'function_call' as const, callId: 'caller', name: 'lookup', arguments: '{"key":"a"}', providerState }] });
      const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' }, all: { type: 'boolean', default: false } }, required: ['key'] } }];
      const echoed = (args: string, declared = true): CanonicalResponseRequest => ({ ...request, ...(declared ? { tools } : {}), input: [{ ...input[0]!, arguments: args } as InputItem, input[1]!] });
      await run(f, echoed('{"all":false,"key":"a"}'), store);
      const [sent] = f.dispatched[0]!.input as readonly InputItem[];
      assert.deepEqual(sent, { ...input[0]!, arguments: '{"key":"a"}', providerState });
      // Another value, another key's default, and a default this request does not declare are changes to the call.
      const conflict = (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === 'router.continuation.affinity_conflict';
      for (const changed of [echoed('{"all":true,"key":"a"}'), echoed('{"key":false}'), echoed('{"all":false,"key":"a"}', false)]) await assert.rejects(run(f, changed, store), conflict);
      assert.deepEqual(f.calls, ['B']);
    });

    it('refuses partial hits and provider handles under both explicit modes', async () => {
      const f = fixture();
      const store = createInMemoryContinuationLeaseStore({ now: () => 1_000 });
      await store.put(lease(responseContinuationTarget(f.router.routes[1]!)));
      for (const mode of ['unpinned', 'refuse'] as const) await assert.rejects(run(f, { ...request, input: [...input, { type: 'function_call_output', callId: 'missing', output: 'missing result' }] }, store, mode), missing);
      const options = { continuation: { store: createInMemoryContinuationLeaseStore(), ownerKey: 'owner', publicModelGroup: 'namespace', unleasedToolCalls: 'unpinned' as const, lookupReferences: [{ key: { type: 'provider_handle' as const, provider: 'fixture', handle: 'missing' }, path: '$.previous' }] } };
      if (stream) await assert.rejects(async () => { for await (const _packet of streamResponse(f.router, request, options)) { /* drain */ } }, missing);
      else await assert.rejects(respond(f.router, request, options), missing);
      assert.deepEqual(f.calls, []);
    });

    it('passes a partial hit\'s unleased tool call to the codec pinned to the lease, and refuses a zero hit', async () => {
      const f = fixture();
      const store = createInMemoryContinuationLeaseStore({ now: () => 1_000 });
      await store.put(lease(responseContinuationTarget(f.router.routes[1]!)));
      const options = (backing: ContinuationLeaseStore) => ({ continuation: { store: backing, ownerKey: 'owner', publicModelGroup: 'namespace', unleasedToolCalls: 'refuse' as const, toolCallLossPoint: true as const } });
      const partial = { ...request, input: [
        input[0]!, { type: 'function_call', assistantMessageId: 'assistant', callId: 'added', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
        input[1]!, { type: 'function_call_output', callId: 'added', output: 'added result' },
      ] satisfies InputItem[] };
      if (stream) { for await (const _packet of streamResponse(f.router, partial, options(store))) { /* drain */ } }
      else await respond(f.router, partial, options(store));
      assert.deepEqual(f.calls, ['B']);
      assert.deepEqual(f.dispatched[0]?.input, partial.input);
      const empty = createInMemoryContinuationLeaseStore();
      if (stream) await assert.rejects(async () => { for await (const _packet of streamResponse(f.router, partial, options(empty))) { /* drain */ } }, missing);
      else await assert.rejects(respond(f.router, partial, options(empty)), missing);
      assert.deepEqual(f.calls, ['B']);
    });
  });
}

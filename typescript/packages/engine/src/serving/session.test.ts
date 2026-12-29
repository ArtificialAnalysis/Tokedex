import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CanonicalResponse, CanonicalResponseRequest, ModelInvocationResult } from '@tokedex/core/ir';
import type { CompiledExecutionContext, CompiledProjectedStreamEvent } from '../host/execution-context.js';
import type { CompiledGroupInventory, CompiledModelGroupInventory } from '../host/inventory-types.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import { createInMemoryResponseContinuationStore, type ReservableResponseContinuationStore } from '../continuation/response-store.js';
import { ResponseContinuationCapacityError, ResponseContinuationStoreUnavailableError } from '../continuation/response-store-limits.js';
import type { CompiledEngine } from '../engine.js';
import { canonicalResponseHistoryRecord, continuationRoot, nativeResponseHandleRecord } from './continuation.js';
import type { DialectBinding, DialectRoutePlan } from './dialect-bindings.js';
import { serveCompiled, type CompiledServingInput, type CompiledServingRefusal } from './session.js';
import type { CompiledRouteTarget } from './target.js';

const group = (overrides: Partial<CompiledGroupInventory> = {}): CompiledGroupInventory => ({
  configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', tenantId: 'tenant',
  groupId: 'group', clientDialectId: 'fixture.responses',
  publicModelId: 'model', addressable: true, semanticOperationId: 'responses.create', nativeOperationId: 'fixture.create', continuationDomainId: 'fixture.conversation', continuationPolicyId: 'canonical-history', requestContractId: 'fixture.request.v1', enabled: true, listed: true, available: true,
  deploymentIds: ['deployment'],
  projectionContractId: 'projection.fixture', projectionContractVersion: '1.0.0',
  trustedProjectionImplementationId: 'projection.fixture', trustedProjectionImplementationVersion: '1.0.0',
  ...overrides,
});
const canonicalGroup = group();
const nativeGroup = group({ groupId: 'native', continuationPolicyId: 'preserve-provider-state' });
const modelGroup = { tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', publicModelId: 'routed', modelGroupId: 'routed-group' } as CompiledModelGroupInventory;
const groupTarget = (inventory: CompiledGroupInventory): CompiledRouteTarget => ({ kind: 'group', group: inventory });
// Only the admitted rows: a session never reads current availability, which probes credentials.
const plan = { admittedGroup: (groupId: string) => [canonicalGroup, nativeGroup].find((candidate) => candidate.groupId === groupId) } as unknown as DialectRoutePlan;

const encoded: string[] = [];
const binding = (continuation = true, encode?: () => unknown): DialectBinding => ({
  ...(continuation ? { continuation: { kind: 'responses' } } : {}),
  codec: {
    encode: encode ?? ((result: ModelInvocationResult, model: string) => {
      encoded.push(result.responses[0]!.id);
      return { id: result.responses[0]?.id, model };
    }),
  },
}) as unknown as DialectBinding;

const receiptFor = (inventory: CompiledGroupInventory, publicModelId = inventory.publicModelId, modelGroupId?: string): CompiledServingReceipt => ({
  authority: { tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content' },
  root: { groupId: inventory.groupId, clientDialectId: inventory.clientDialectId, publicModelId },
  serving: { ...(modelGroupId === undefined ? {} : { modelGroupId }), groupId: inventory.groupId, deploymentId: 'deployment' },
});

const response = (overrides: Partial<CanonicalResponse> = {}): CanonicalResponse => ({
  id: 'resp_public', object: 'response', provider: 'fixture', model: 'upstream', createdAt: 1, status: 'completed',
  output: [{ type: 'message', id: 'msg_1', assistantMessageId: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }] as never,
  ...overrides,
});
const result = (served = response()): ModelInvocationResult => ({ responses: [served], coordinates: [] });

interface StubEngine {
  readonly engine: CompiledEngine;
  readonly contexts: CompiledExecutionContext[];
  readonly requests: CanonicalResponseRequest[];
}

function stubEngine(options: {
  readonly receipt?: CompiledServingReceipt;
  readonly served?: CanonicalResponse;
  readonly packets?: readonly CompiledProjectedStreamEvent[];
  readonly run?: (context: CompiledExecutionContext) => Promise<void>;
} = {}): StubEngine {
  const contexts: CompiledExecutionContext[] = [];
  const requests: CanonicalResponseRequest[] = [];
  const engine = {
    async countTokens(_address: unknown, request: CanonicalResponseRequest, context: CompiledExecutionContext) {
      contexts.push(context);
      requests.push(request);
      await options.run?.(context);
      return { inputTokens: 17, estimated: false, policy: 'strict' };
    },
    respond: () => { throw new Error('the session serves through respondProjected'); },
    async respondProjected(_address: unknown, request: CanonicalResponseRequest, context: CompiledExecutionContext) {
      contexts.push(context);
      requests.push(request);
      if (options.receipt !== undefined) context.onServingReceipt?.(options.receipt);
      await options.run?.(context);
      const served = result(options.served);
      return { nativeResult: served, publicResult: served };
    },
    async *streamProjected(_address: unknown, request: CanonicalResponseRequest, context: CompiledExecutionContext) {
      contexts.push(context);
      requests.push(request);
      if (options.receipt !== undefined) context.onServingReceipt?.(options.receipt);
      await options.run?.(context);
      for (const packet of options.packets ?? []) yield packet;
    },
  } as unknown as CompiledEngine;
  return { engine, contexts, requests };
}

class Refused extends Error {
  constructor(readonly reason: CompiledServingRefusal) {
    super(reason.kind);
  }
}
const refusedAs = (kind: CompiledServingRefusal['kind'], fields: Record<string, unknown> = {}) => (error: unknown) => {
  assert.ok(error instanceof Refused, `expected a refusal, got ${String(error)}`);
  assert.deepEqual(error.reason, { kind, ...fields });
  return true;
};

let clock = 1_000;
const now = () => clock;

function input(overrides: Partial<CompiledServingInput> & { readonly store?: ReservableResponseContinuationStore } = {}): CompiledServingInput {
  const { store, ...rest } = overrides;
  return {
    engine: stubEngine().engine,
    plan,
    binding: binding(),
    address: { tenantId: 'tenant', clientDialectId: 'fixture.responses', publicModelId: 'model' },
    target: groupTarget(canonicalGroup),
    request: { model: 'model', input: 'hi' },
    ownerKey: 'owner',
    exposureScope: { kind: 'unrestricted' },
    continuation: { store: store ?? createInMemoryResponseContinuationStore({ now }), now, ttlMs: 10_000, reservationTtlMs: 5_000 },
    refusal: (reason) => new Refused(reason),
    ...rest,
  };
}

function packet(type: string, served: CanonicalResponse, publicEvents: readonly unknown[] = ['frame'], extra: Partial<CompiledProjectedStreamEvent> = {}): CompiledProjectedStreamEvent {
  return { event: { event: { type, sequenceNumber: 0, response: served } }, publicEvents, committed: publicEvents.length > 0, ...extra } as unknown as CompiledProjectedStreamEvent;
}

async function drain(stream: AsyncGenerator<CompiledProjectedStreamEvent, void, void>): Promise<CompiledProjectedStreamEvent[]> {
  const packets: CompiledProjectedStreamEvent[] = [];
  for await (const value of stream) packets.push(value);
  return packets;
}

/** A store whose reservations count their releases and can be made to fail. */
function instrumentedStore(failures: { get?: boolean; reserve?: 'outage' | 'capacity'; commit?: boolean } = {}) {
  const inner = createInMemoryResponseContinuationStore({ now });
  const events: string[] = [];
  const store: ReservableResponseContinuationStore = {
    get: async (responseId, owner) => {
      if (failures.get === true) throw new ResponseContinuationStoreUnavailableError(new Error('down'));
      return inner.get(responseId, owner);
    },
    put: (record) => inner.put(record),
    reserveWrite: async (request) => {
      if (failures.reserve === 'outage') throw new ResponseContinuationStoreUnavailableError(new Error('down'));
      if (failures.reserve === 'capacity') throw new ResponseContinuationCapacityError();
      const reservation = await inner.reserveWrite(request);
      events.push('reserve');
      return {
        commit: async (record) => {
          events.push('commit');
          if (failures.commit === true) throw new ResponseContinuationStoreUnavailableError(new Error('down'));
          await reservation.commit(record);
        },
        release: async () => {
          events.push('release');
          await reservation.release();
        },
      };
    },
  };
  return { store, inner, events };
}

describe('serveCompiled refusals', () => {
  it('refuses a Responses target without a continuation policy', async () => {
    await assert.rejects(serveCompiled(input({ target: groupTarget(group({ continuationPolicyId: 'none' })) })), refusedAs('continuation-not-authorized'));
  });

  it('refuses previous_response_id on a dialect without continuation', async () => {
    await assert.rejects(
      serveCompiled(input({ binding: binding(false), request: { model: 'model', input: 'hi', previousResponseId: 'resp_old' } })),
      refusedAs('previous-response-unsupported'),
    );
  });

  it('refuses a missing stored turn by the policy it was looked up under', async () => {
    const request = { model: 'model', input: 'hi', previousResponseId: 'resp_missing' } as CanonicalResponseRequest;
    await assert.rejects(serveCompiled(input({ request })), refusedAs('previous-response-not-found', { policy: 'canonical' }));
    await assert.rejects(serveCompiled(input({ request, target: groupTarget(nativeGroup) })), refusedAs('previous-response-not-found', { policy: 'native' }));
  });

  it('refuses replay of input that is not text or items', async () => {
    const store = createInMemoryResponseContinuationStore({ now });
    const root = continuationRoot(groupTarget(canonicalGroup));
    await store.put(canonicalResponseHistoryRecord({
      now, ttlMs: 10_000, owner: 'owner', root, receipt: receiptFor(canonicalGroup), input: [], response: { id: 'resp_old', output: [] },
    })!);
    await assert.rejects(
      serveCompiled(input({ store, request: { model: 'model', input: { unexpected: true }, previousResponseId: 'resp_old' } as unknown as CanonicalResponseRequest })),
      refusedAs('unreplayable-input'),
    );
  });




  it('refuses a lease too short to serve in, and gives the reservation back', async () => {
    const { store, events } = instrumentedStore();
    await assert.rejects(
      serveCompiled(input({ store, continuation: { store, now, ttlMs: 10_000, reservationTtlMs: 1 } })),
      refusedAs('continuation-unavailable', { stage: 'reservation' }),
    );
    assert.deepEqual(events, ['reserve', 'release']);
  });


});

describe('serveCompiled stored turns', () => {
  it('resumes a native turn from its handle and pins its receipt', async () => {
    const store = createInMemoryResponseContinuationStore({ now });
    const receipt = receiptFor(nativeGroup);
    await store.put(nativeResponseHandleRecord({
      now, ttlMs: 10_000, owner: 'owner', root: continuationRoot(groupTarget(nativeGroup)), receipt, response: { id: 'resp_old', providerResponseId: 'native_old' },
    })!);
    const stub = stubEngine({ receipt, served: response({ providerResponseId: 'native_new' }) });
    const session = await serveCompiled(input({
      store, engine: stub.engine, target: groupTarget(nativeGroup),
      request: { model: 'model', input: 'again', previousResponseId: 'resp_old' },
    }));
    await session.respond(new AbortController().signal);
    assert.equal(stub.requests[0]!.previousResponseId, 'native_old');
    assert.deepEqual(stub.contexts[0]!.requiredServingReceipt, receipt);
  });

  it('replays canonical history ahead of the new input and keeps the caller\'s storage choice', async () => {
    const store = createInMemoryResponseContinuationStore({ now });
    const receipt = receiptFor(canonicalGroup);
    const prior = [{ type: 'message', role: 'user', content: 'first' }] as const;
    await store.put(canonicalResponseHistoryRecord({
      now, ttlMs: 10_000, owner: 'owner', root: continuationRoot(groupTarget(canonicalGroup)), receipt, input: prior, response: { id: 'resp_old', output: [] },
    })!);
    const stub = stubEngine({ receipt });
    const session = await serveCompiled(input({
      store, engine: stub.engine, request: { model: 'model', input: 'second', previousResponseId: 'resp_old', store: false },
    }));
    await session.respond(new AbortController().signal);
    const sent = stub.requests[0]!;
    assert.equal(sent.previousResponseId, undefined);
    assert.equal(sent.store, false);
    assert.deepEqual(sent.input, [...prior, { type: 'message', role: 'user', content: 'second' }]);
  });


  it('commits a canonical record before encoding, and names the stored turn in the body', async () => {
    encoded.length = 0;
    const { store, inner, events } = instrumentedStore();
    const stub = stubEngine({ receipt: receiptFor(canonicalGroup) });
    const session = await serveCompiled(input({
      store, engine: stub.engine,
      binding: binding(true, () => {
        events.push('encode');
        return { ok: true };
      }),
    }));
    const served = await session.respond(new AbortController().signal);
    assert.equal(served.json, '{"ok":true}');
    assert.equal(served.finalized, false);
    assert.deepEqual(events, ['reserve', 'commit', 'encode', 'release']);
    assert.equal((await inner.get('resp_public', 'owner'))?.history.length, 2);
  });

  it('stores a native handle only once the response has encoded', async () => {
    const { store, inner, events } = instrumentedStore();
    const stub = stubEngine({ receipt: receiptFor(nativeGroup), served: response({ providerResponseId: 'native_new' }) });
    const failing = await serveCompiled(input({
      store, engine: stub.engine, target: groupTarget(nativeGroup),
      binding: binding(true, () => { throw new TypeError('unencodable'); }),
    }));
    await assert.rejects(failing.respond(new AbortController().signal), TypeError);
    assert.deepEqual(events, ['reserve', 'release']);
    assert.equal(await inner.get('resp_public', 'owner'), undefined);

    const session = await serveCompiled(input({ store, engine: stub.engine, target: groupTarget(nativeGroup) }));
    await session.respond(new AbortController().signal);
    assert.equal((await inner.get('resp_public', 'owner'))?.compiledNativeHandle?.nativeResponseId, 'native_new');
  });

  it('stores a ModelGroup turn by its serving candidate\'s admitted row, never reading current availability', async () => {
    const { store, inner } = instrumentedStore();
    const stub = stubEngine({ receipt: receiptFor(nativeGroup, 'routed', 'routed-group'), served: response({ providerResponseId: 'native_new' }) });
    const read: string[] = [];
    const probing = () => assert.fail('current availability probes credentials, an excluded provider\'s too');
    const watched = {
      admittedGroup: (groupId: string) => { read.push(groupId); return plan.admittedGroup(groupId); },
      group: probing,
      inventory: probing,
    } as unknown as DialectRoutePlan;
    const session = await serveCompiled(input({
      store, engine: stub.engine, plan: watched, excludedProviders: ['fixture-excluded-provider'],
      target: { kind: 'model-group', modelGroup, candidates: [canonicalGroup, nativeGroup] },
    }));
    await session.respond(new AbortController().signal);
    assert.deepEqual([...new Set(read)], ['native'], 'the receipt\'s serving Group decides');
    assert.equal((await inner.get('resp_public', 'owner'))?.compiledNativeHandle?.nativeResponseId, 'native_new');
  });

  it('stores the turn of a router\'s custom member, which only the target names', async () => {
    const { store, inner } = instrumentedStore();
    const custom = group({ groupId: 'custom', tenantId: 'operator', configurationRevision: 'sha256:operator', configurationContentDigest: 'sha256:operator' });
    const session = await serveCompiled(input({ store, engine: stubEngine({ receipt: receiptFor(custom, 'routed', 'routed-group') }).engine,
      target: { kind: 'model-group', modelGroup, candidates: [canonicalGroup, custom] } }));
    await session.respond(new AbortController().signal);
    const stored = (await inner.get('resp_public', 'owner'))?.compiledCanonicalHistory;
    assert.deepEqual([stored?.tenantId, stored?.configurationRevision, stored?.groupId], ['tenant', 'sha256:revision', 'custom']);
  });

  it('releases the reservation after a commit, and the record stays', async () => {
    const { store, inner, events } = instrumentedStore();
    const stub = stubEngine({ receipt: receiptFor(canonicalGroup) });
    const session = await serveCompiled(input({ store, engine: stub.engine }));
    await session.respond(new AbortController().signal);
    assert.deepEqual(events, ['reserve', 'commit', 'release']);
    assert.ok(await inner.get('resp_public', 'owner'));
    await session.close();
    assert.deepEqual(events, ['reserve', 'commit', 'release']);
  });


  it('aborts the Engine call just inside the lease with the deadline refusal', async () => {
    const stub = stubEngine({
      receipt: receiptFor(canonicalGroup),
      run: (context) => new Promise((_resolve, reject) => {
        context.signal!.addEventListener('abort', () => reject(context.signal!.reason as Error), { once: true });
      }),
    });
    const session = await serveCompiled(input({ engine: stub.engine, continuation: { store: createInMemoryResponseContinuationStore({ now }), now, ttlMs: 10_000, reservationTtlMs: 20 } }));
    await assert.rejects(session.respond(new AbortController().signal), refusedAs('continuation-unavailable', { stage: 'deadline' }));
  });

  it('reports the deadline when the provider names the abort its own', async () => {
    const providerAbort = (context: CompiledExecutionContext) => new Promise<void>((_resolve, reject) => {
      context.signal!.addEventListener('abort', () => reject(new Error('provider call aborted')), { once: true });
    });
    const shortLease = () => ({ store: createInMemoryResponseContinuationStore({ now }), now, ttlMs: 10_000, reservationTtlMs: 20 });
    const buffered = await serveCompiled(input({ engine: stubEngine({ receipt: receiptFor(canonicalGroup), run: providerAbort }).engine, continuation: shortLease() }));
    await assert.rejects(buffered.respond(new AbortController().signal), refusedAs('continuation-unavailable', { stage: 'deadline' }));
    const streamed = await serveCompiled(input({ engine: stubEngine({ receipt: receiptFor(canonicalGroup), run: providerAbort }).engine, continuation: shortLease() }));
    await assert.rejects(drain(streamed.stream(new AbortController().signal)), refusedAs('continuation-unavailable', { stage: 'deadline' }));
  });

  it('reports the deadline when the reservation runs out before its timer fires', async () => {
    // Core ends a call as a Timeout, without dispatching it, once the time left reads zero.
    const outOfTime = (context: CompiledExecutionContext) => {
      clock += 5_000;
      assert.ok(context.remainingMs!() <= 0, 'the reservation has no time left');
      return Promise.reject(new Error('Request timed out'));
    };
    try {
      const buffered = await serveCompiled(input({ engine: stubEngine({ receipt: receiptFor(canonicalGroup), run: outOfTime }).engine }));
      await assert.rejects(buffered.respond(new AbortController().signal), refusedAs('continuation-unavailable', { stage: 'deadline' }));
      const streamed = await serveCompiled(input({ engine: stubEngine({ receipt: receiptFor(canonicalGroup), run: outOfTime }).engine }));
      await assert.rejects(drain(streamed.stream(new AbortController().signal)), refusedAs('continuation-unavailable', { stage: 'deadline' }));
    } finally {
      clock = 1_000;
    }
  });

  it('keeps a caller cancellation that lands after the deadline', async () => {
    const caller = new AbortController();
    const cancelled = new Error('caller cancelled');
    const stub = stubEngine({
      receipt: receiptFor(canonicalGroup),
      run: (context) => new Promise((_resolve, reject) => {
        context.signal!.addEventListener('abort', () => {
          caller.abort();
          reject(cancelled);
        }, { once: true });
      }),
    });
    const session = await serveCompiled(input({ engine: stub.engine, continuation: { store: createInMemoryResponseContinuationStore({ now }), now, ttlMs: 10_000, reservationTtlMs: 20 } }));
    await assert.rejects(session.respond(caller.signal), (error) => error === cancelled);
  });




  it('carries the turn\'s own sensitive-value resolver into its buffered and streamed calls', async () => {
    const secrets = { resolve: () => 'turn-value' };
    const buffered = stubEngine({ receipt: receiptFor(canonicalGroup) });
    await (await serveCompiled(input({ engine: buffered.engine, context: { secrets } }))).respond(new AbortController().signal);
    const served = response();
    const streamed = stubEngine({ receipt: receiptFor(canonicalGroup), packets: [packet('response.created', served), packet('response.completed', served)] });
    const hostStreamProjection = () => ({ project: () => [] });
    await drain((await serveCompiled(input({ engine: streamed.engine, context: { secrets } }))).stream(new AbortController().signal, { hostStreamProjection }));
    assert.equal(buffered.contexts[0]!.secrets, secrets);
    assert.equal(streamed.contexts[0]!.secrets, secrets);
    assert.equal(streamed.contexts[0]!.hostStreamProjection, hostStreamProjection);
  });


  it('hands every call the time left before the caller\'s deadline, or before the stored turn\'s reservation when that ends sooner', async () => {
    const unstoredRequest = { model: 'model', input: 'hi', store: false } as CanonicalResponseRequest;
    // A turn that stores nothing reserves nothing, so the caller's deadline alone bounds it.
    const unstored = stubEngine();
    await (await serveCompiled(input({ engine: unstored.engine, request: unstoredRequest, remainingMs: () => 1_200 }))).respond(new AbortController().signal);
    assert.equal(unstored.contexts[0]!.remainingMs!(), 1_200);
    // A stored turn reserves for 5 s here: a caller deadline inside that wins, and a later one yields to the reservation.
    for (const [caller, left] of [[1_200, 1_200], [60_000, 4_999]] as const) {
      const stored = stubEngine({ receipt: receiptFor(canonicalGroup) });
      await (await serveCompiled(input({ engine: stored.engine, remainingMs: () => caller }))).respond(new AbortController().signal);
      assert.equal(stored.contexts[0]!.remainingMs!(), left, `caller deadline ${caller} ms`);
    }
    // With neither, a call has no deadline to plan against.
    const unbounded = stubEngine();
    await (await serveCompiled(input({ engine: unbounded.engine, request: unstoredRequest }))).respond(new AbortController().signal);
    assert.equal('remainingMs' in unbounded.contexts[0]!, false);
  });


});

describe('serveCompiled streams', () => {
  it('persists a native handle at the terminal packet and releases at the end', async () => {
    const { store, inner, events } = instrumentedStore();
    const served = response({ providerResponseId: 'native_new' });
    const stub = stubEngine({
      receipt: receiptFor(nativeGroup),
      packets: [packet('response.created', served), packet('response.completed', served)],
    });
    const session = await serveCompiled(input({ store, engine: stub.engine, target: groupTarget(nativeGroup) }));
    assert.equal((await drain(session.stream(new AbortController().signal))).length, 2);
    assert.deepEqual(events, ['reserve', 'commit', 'release']);
    assert.ok((await inner.get('resp_public', 'owner'))?.compiledNativeHandle);
  });

  it('refuses native output before the provider names its response', async () => {
    const served = response();
    const stub = stubEngine({ receipt: receiptFor(nativeGroup), packets: [packet('response.created', served)] });
    const session = await serveCompiled(input({ engine: stub.engine, target: groupTarget(nativeGroup) }));
    await assert.rejects(drain(session.stream(new AbortController().signal)), refusedAs('missing-serving-handle', { policy: 'native', stage: 'stream-output' }));
  });

  it('refuses public ModelGroup output ahead of response.created, whatever the member keeps', async () => {
    const candidates = [canonicalGroup, nativeGroup];
    const served = response();
    const stub = stubEngine({
      receipt: receiptFor(canonicalGroup, 'routed', 'routed-group'),
      packets: [packet('response.output_text.delta', served)],
    });
    const session = await serveCompiled(input({ engine: stub.engine, target: { kind: 'model-group', modelGroup, candidates } }));
    await assert.rejects(drain(session.stream(new AbortController().signal)), refusedAs('missing-serving-handle', { policy: 'canonical', stage: 'stream-output' }));
  });

  it('hands a stored canonical stream its reservation and skips a record the Engine committed', async () => {
    const { store, events } = instrumentedStore();
    const served = response();
    const stub = stubEngine({
      receipt: receiptFor(canonicalGroup),
      packets: [packet('response.created', served), packet('response.completed', served, ['done'], { canonicalHistoryPersisted: true })],
    });
    const session = await serveCompiled(input({ store, engine: stub.engine }));
    await drain(session.stream(new AbortController().signal));
    assert.ok(stub.contexts[0]!.canonicalHistoryStorage);
    assert.deepEqual(events, ['reserve', 'release']);
  });

  it('lets the host close a stream it abandons', async () => {
    const { store, events } = instrumentedStore();
    const session = await serveCompiled(input({ store }));
    await session.close();
    await session.close();
    assert.deepEqual(events, ['reserve', 'release']);
    await assert.rejects(drain(session.stream(new AbortController().signal)), /serves one call/);
  });
});


describe('invocation-owned resources', () => {
  for (const mode of ['respond', 'stream', 'countTokens'] as const) it(`releases and sanitizes a failed ${mode} exactly once`, async () => {
    const observed: unknown[] = [];
    let disposed = 0;
    const stub = stubEngine({ run: async (context) => {
      context.observer?.({ stage: 'error', error: { kind: 'Configuration', subkind: 'InvalidConfig', message: 'fixture-token' } } as never);
      throw new Error('fixture-token');
    } });
    const session = await serveCompiled(input({ engine: stub.engine, request: { model: 'model', input: 'hi', store: false },
      dispose: () => { disposed++; }, sanitizeError: () => new Error('sanitized'), redact: () => ({ safe: true }),
      context: { observer: (event) => { observed.push(event); } },
    }));
    const signal = new AbortController().signal;
    await assert.rejects(mode === 'stream' ? drain(session.stream(signal)) : session[mode](signal), /sanitized/);
    await session.close();
    assert.equal(disposed, 1);
    assert.deepEqual(observed, [{ safe: true }]);
  });
});

it('cancels a pending continuation lookup or reservation and releases a late grant', async () => {
  for (const phase of ['get', 'reserveWrite'] as const) {
    const { store, events } = instrumentedStore();
    let entered!: () => void;
    let unblock!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const resume = new Promise<void>((resolve) => { unblock = resolve; });
    const after = async () => { entered(); await resume; };
    const signal = new AbortController();
    const opening = serveCompiled(input({
      store: {
        ...store,
        get: async (...args) => { if (phase === 'get') await after(); return store.get(...args); },
        reserveWrite: async (...args) => { if (phase === 'reserveWrite') await after(); return store.reserveWrite(...args); },
      },
      signal: signal.signal,
      request: { model: 'model', input: 'hi', ...(phase === 'get' ? { previousResponseId: 'prev' } : {}) },
    }));
    await started;
    signal.abort();
    try { await assert.rejects(opening, /Request aborted/); } finally { unblock(); }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(events, phase === 'reserveWrite' ? ['reserve', 'release'] : []);
  }
});

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  countInputTokens,
  createRouter,
  defineProvider,
  estimateCanonicalInputTokens,
  NetworkError,
  ProviderError,
  RouterError,
  type ChatResponse,
  type ProviderClient,
} from './index.js';
import { FidelityError, type CanonicalResponseRequest, type FidelityDecision, type ProviderProfile } from './ir/index.js';

function profile(provider: string): ProviderProfile {
  return {
    id: `${provider}:test`, provider, dialect: `test.${provider}`, capabilities: {},
    usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  };
}

function provider(name: string, options: {
  readonly count?: (request: CanonicalResponseRequest) => Promise<number>;
  readonly unsupported?: boolean;
} = {}): ProviderClient {
  return defineProvider({
    name,
    capabilities: [] as const,
    profile: profile(name),
    async chat(): Promise<ChatResponse> { throw new Error('not used'); },
    analyzeRequest: () => ({
      policy: 'strict',
      fidelity: options.unsupported === true ? 'unsupported' : 'native',
      issues: options.unsupported === true ? [{ path: '$.input', feature: 'test', fidelity: 'unsupported' }] : [],
      degradations: [],
      features: new Set(),
    }),
    ...(options.count === undefined ? {} : { countInputTokens: options.count }),
  });
}

const request: CanonicalResponseRequest = { model: 'public', instructions: 'Be brief.', input: 'Hello there' };

describe('countInputTokens', () => {
  for (const invalid of [false, true]) it(`retains actual admitted fidelity on terminal count failure, invalid=${invalid}`, async () => {
    const decision: FidelityDecision = { policy: 'best_effort', providerProfileId: 'actual', fidelity: 'native', degradations: [] };
    const router = createRouter({ routes: [{ provider: provider('counts', { count: async () => {
      if (invalid) return -1;
      throw new ProviderError({ kind: 'Provider', subkind: 'BadRequest', provider: 'counts', model: 'a', message: 'refused', statusCode: 400,
        admittedFidelity: { ...decision, providerProfileId: 'forged' } });
    } }), model: 'a' }] });
    await assert.rejects(countInputTokens(router, request, { admitFidelity: () => decision }), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.deepEqual(error.data.admittedFidelity, decision);
      return true;
    });
  });

  it('asks the first route that can serve the request, with its routed model', async () => {
    const seen: string[] = [];
    const router = createRouter({ routes: [
      { provider: provider('refuses', { unsupported: true, count: async () => { throw new Error('must not count'); } }), model: 'a' },
      { provider: provider('counts', { count: async (routed) => { seen.push(routed.model); return 42; } }), model: 'b' },
      { provider: provider('later', { count: async () => { throw new Error('must not count'); } }), model: 'c' },
    ] });
    const counted = await countInputTokens(router, request);
    assert.equal(counted.inputTokens, 42);
    assert.equal(counted.estimated, false);
    assert.equal(counted.route.model, 'b');
    assert.deepEqual(seen, ['b']);
  });

  it('estimates when the serving provider has no count of its own', async () => {
    const router = createRouter({ routes: [{ provider: provider('silent'), model: 'a' }] });
    const counted = await countInputTokens(router, request);
    assert.equal(counted.estimated, true);
    assert.equal(counted.inputTokens, estimateCanonicalInputTokens({ ...request, model: 'a' }));
  });

  it('runs the admission hook before counting and propagates its veto', async () => {
    let counted = 0;
    const router = createRouter({ routes: [{ provider: provider('p', { count: async () => { counted += 1; return 1; } }), model: 'a' }] });
    await assert.rejects(countInputTokens(router, request, { admitFidelity: () => { throw new Error('vetoed'); } }), /vetoed/u);
    assert.equal(counted, 0);
  });

  it('passes the returned admission decision to the provider counter', async () => {
    let admitted: FidelityDecision | undefined;
    const counter = defineProvider({
      name: 'counter', capabilities: [] as const, profile: profile('counter'),
      async chat(): Promise<ChatResponse> { throw new Error('not used'); },
      async countInputTokens(_request, context) {
        assert.equal(context.fidelity, admitted);
        return 17;
      },
    });
    const counted = await countInputTokens(createRouter({ routes: [{ provider: counter, model: 'a' }] }), request, {
      admitFidelity: (decision) => {
        admitted = { ...decision, issues: [{ path: '$.input', feature: 'synthetic native annotation', fidelity: 'native' }] };
        return admitted;
      },
    });
    assert.equal(counted.inputTokens, 17);
    assert.equal(counted.estimated, false);
  });

  it('estimates when the provider cannot count right now, but not when it refuses the request', async () => {
    const failing = (error: Error) => createRouter({ routes: [{ provider: provider('p', { count: async () => { throw error; } }), model: 'a' }] });
    for (const error of [
      new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'p', model: 'a', message: 'overloaded' }),
      new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'p', model: 'a', message: 'reset' }),
    ]) {
      const counted = await countInputTokens(failing(error), request);
      assert.equal(counted.estimated, true, error.message);
    }
    const refusal = new ProviderError({ kind: 'Provider', subkind: 'BadRequest', provider: 'p', model: 'a', message: 'bad' });
    await assert.rejects(countInputTokens(failing(refusal), request), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      const { admittedFidelity, ...data } = error.data;
      assert.deepEqual(data, refusal.data);
      assert.equal(admittedFidelity?.fidelity, 'native');
      return true;
    });
  });

  it('fails a count whose deadline passed while the provider prepared it, instead of estimating', async () => {
    // The provider's own deadline check, once its credential read outlasted the call, with no turn of the event loop for a timer.
    let remaining = 1_000;
    const timedOut = new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'p', model: 'a', message: 'Request timed out' });
    const router = createRouter({ routes: [{ provider: provider('p', { count: async () => { remaining = 0; throw timedOut; } }), model: 'a' }] });
    await assert.rejects(countInputTokens(router, request, { remainingMs: () => remaining }), (error: unknown) => {
      assert.ok(error instanceof NetworkError);
      assert.equal(error.data.subkind, 'Timeout');
      return true;
    });
    // The same failure within the deadline is a counter that cannot count right now.
    remaining = 1_000;
    const live = createRouter({ routes: [{ provider: provider('p', { count: async () => { throw timedOut; } }), model: 'a' }] });
    assert.equal((await countInputTokens(live, request, { remainingMs: () => remaining })).estimated, true);
  });

  it('refuses a request no route can serve, and a count that is not a token count', async () => {
    const refusing = createRouter({ routes: [{ provider: provider('refuses', { unsupported: true }), model: 'a' }] });
    await assert.rejects(countInputTokens(refusing, request), FidelityError);
    const broken = createRouter({ routes: [{ provider: provider('broken', { count: async () => -1 }), model: 'a' }] });
    await assert.rejects(
      countInputTokens(broken, request),
      (error: unknown) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.invalidResponse === true,
    );
  });
});

describe('estimateCanonicalInputTokens', () => {
  it('counts about four characters a token and a flat rate per inline image', () => {
    const text = estimateCanonicalInputTokens({ model: 'm', input: 'x'.repeat(400) });
    assert.equal(text, 100);
    const image = `data:image/png;base64,${'A'.repeat(200_000)}`;
    const withImage = estimateCanonicalInputTokens({
      model: 'm',
      input: [{ type: 'message', role: 'user', content: [
        { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: 'A'.repeat(200_000) } },
        { type: 'input_image', source: { type: 'url', url: image } },
      ] }],
    });
    assert.equal(withImage < 3_300, true);
    assert.equal(withImage >= 3_200, true);
  });
});

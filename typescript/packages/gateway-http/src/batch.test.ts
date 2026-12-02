import assert from 'node:assert/strict';
import { it } from 'vitest';
import { CompiledProviderExcludedError, NativeBatchProviderError, NativeBatchTransportError, PROVIDER_ORDER_HEADER, ProviderPinError, type CompiledBatchContext, type CompiledBatchJob } from '@tokedex/engine';
import { matchHttpBatchRoute, serveHttpBatch, type HttpBatchFailure } from './index.js';

const address = { tenantId: 'fixture-tenant', publicModelId: 'fixture-model', clientDialectId: 'openai.chat-completions' };
const job: CompiledBatchJob = {
  id: 'fixture-job',
  deploymentId: 'fixture-deployment',
  initial: { status: 'validating' },
  locator: { address, operation: 'chat.completions', deploymentId: 'fixture-deployment', upstreamId: 'fixture-job', binding: 'fixture-binding' },
  async retrieve() { return { status: 'complete' }; },
  async results() { return { kind: 'inline', data: [] }; },
  async cancel() { return { status: 'cancelling' }; },
};
const body = {
  model: address.publicModelId,
  operation: job.locator.operation,
  items: [{ customId: 'first', body: { messages: [] } }],
};
const options = { tenantId: address.tenantId, ownerKey: 'fixture-owner', receiptSecret: 'fixture-receipt-secret', now: () => 0 };

it('rejects an expired Batch receipt before reopening a provider job', async () => {
  const engine = {
    async submitBatch() { return job; },
    async reopenBatch() { assert.fail('expired receipt must never reach the engine'); },
  };
  const created = await serveHttpBatch({ ...options, engine, route: { kind: 'create' }, body });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  const route = matchHttpBatchRoute('GET', `/v1/batches/${id}`);
  assert.ok(route);
  const expired = await serveHttpBatch({ ...options, engine, route, now: () => 30 * 24 * 60 * 60 * 1000 });
  assert.equal(expired.status, 404);
  assert.equal(expired.headers.get('cache-control'), 'no-store');
});

it('reports a safe receipt key failure before provider submission and keeps the response generic', async () => {
  const diagnostics: HttpBatchFailure[] = [];
  const response = await serveHttpBatch({
    ...options, receiptSecret: '', route: { kind: 'create' }, body,
    engine: {
      async submitBatch() { assert.fail('must derive a receipt key before submission'); },
      async reopenBatch() { assert.fail('creation does not reopen jobs'); },
    },
    onFailure(diagnostic) { diagnostics.push(diagnostic); throw new Error('fixture logger failure'); },
  });
  assert.deepEqual(diagnostics, [{ stage: 'receipt_key' }]);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: {
    code: 'batch_provider_error', message: 'The Batch request could not be completed.',
  } });
});

it('reports safe provider diagnostics without changing generic errors or unavailable-job mapping', async () => {
  for (const kind of ['create', 'retrieve'] as const) {
    const diagnostics: HttpBatchFailure[] = [];
    const error = new NativeBatchProviderError(404, 'not_found');
    const engine = {
      async submitBatch() { if (kind === 'create') throw error; return job; },
      async reopenBatch() { throw error; },
    };
    let route: NonNullable<ReturnType<typeof matchHttpBatchRoute>> = { kind: 'create' };
    if (kind === 'retrieve') {
      const created = await serveHttpBatch({ ...options, engine, route, body });
      const { id } = await created.json() as { id: string };
      const matched = matchHttpBatchRoute('GET', `/v1/batches/${id}`);
      assert.ok(matched);
      route = matched;
    }
    const response = await serveHttpBatch({ ...options, engine, route, body, onFailure: (failure) => diagnostics.push(failure) });
    assert.deepEqual(diagnostics, [{ stage: 'provider_http', providerStatus: 404, diagnostic: { kind: 'http', reason: 'not_found', code: 'not_found' } }]);
    assert.equal(response.status, kind === 'create' ? 502 : 404);
    assert.deepEqual(await response.json(), { error: kind === 'create'
      ? { code: 'batch_provider_error', message: 'The Batch request could not be completed.' }
      : { code: 'batch_not_found', message: 'The Batch job is unavailable.' } });
  }
});

it('distinguishes transport failures in trusted diagnostics while keeping responses generic', async () => {
  const diagnostics: HttpBatchFailure[] = [];
  const response = await serveHttpBatch({
    ...options, route: { kind: 'create' }, body, onFailure: (failure) => diagnostics.push(failure),
    engine: {
      async submitBatch() { throw new NativeBatchTransportError(); },
      async reopenBatch() { assert.fail('creation does not reopen jobs'); },
    },
  });
  assert.deepEqual(diagnostics, [{ stage: 'transport' }]);
  assert.equal(response.status, 502);
});

it('hands the caller exclusion to submission and reopening, and answers an excluded-only model as permission denied', async () => {
  const excludedProviders = ['fixture-excluded-provider'];
  const seen: (readonly string[] | undefined)[] = [];
  const engine = {
    async submitBatch(_address: unknown, _submission: unknown, context?: CompiledBatchContext) { seen.push(context?.excludedProviders); return job; },
    async reopenBatch(_locator: unknown, context?: CompiledBatchContext) { seen.push(context?.excludedProviders); return job; },
  };
  const created = await serveHttpBatch({ ...options, engine, route: { kind: 'create' }, body, excludedProviders });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  const route = matchHttpBatchRoute('GET', `/v1/batches/${id}`);
  assert.ok(route);
  assert.equal((await serveHttpBatch({ ...options, engine, route, excludedProviders })).status, 200);
  await serveHttpBatch({ ...options, engine, route });
  assert.deepEqual(seen, [excludedProviders, excludedProviders, undefined]);

  const diagnostics: HttpBatchFailure[] = [];
  const refused = await serveHttpBatch({
    ...options, route: { kind: 'create' }, body, excludedProviders, onFailure: (failure) => diagnostics.push(failure),
    engine: {
      async submitBatch() { throw new CompiledProviderExcludedError(); },
      async reopenBatch() { assert.fail('creation does not reopen jobs'); },
    },
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await refused.json(), { error: { code: 'permission_denied', message: 'The requested model is not available to this key.' } });
  assert.deepEqual(diagnostics, [], 'a caller refusal is not a provider failure');
});

it('hands the caller\'s provider order to submission only, and answers an unknown one with its header as the param', async () => {
  const providerOrder = ['fixture-beta', 'fixture-alpha'];
  const seen: (readonly string[] | undefined)[] = [];
  const engine = {
    async submitBatch(_address: unknown, _submission: unknown, context?: CompiledBatchContext) { seen.push(context?.providerOrder); return job; },
    async reopenBatch(_locator: unknown, context?: CompiledBatchContext) { seen.push(context?.providerOrder); return job; },
  };
  const created = await serveHttpBatch({ ...options, engine, route: { kind: 'create' }, body, providerOrder });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  const route = matchHttpBatchRoute('GET', `/v1/batches/${id}`);
  assert.ok(route);
  assert.equal((await serveHttpBatch({ ...options, engine, route, providerOrder })).status, 200);
  assert.deepEqual(seen, [providerOrder, undefined]);

  const refused = await serveHttpBatch({
    ...options, route: { kind: 'create' }, body, providerOrder: ['fixture-nowhere'],
    engine: {
      async submitBatch() { throw new ProviderPinError('x-tokedex-provider-order names fixture-nowhere, which is not a provider here', PROVIDER_ORDER_HEADER); },
      async reopenBatch() { assert.fail('creation does not reopen jobs'); },
    },
  });
  assert.equal(refused.status, 400);
  assert.deepEqual((await refused.json() as { error: { code: string; param: string } }).error.param, 'x-tokedex-provider-order');
});

import assert from 'node:assert/strict';
import { it } from 'vitest';
import { embeddedBatches } from './batch.js';
import { NativeBatchProviderError } from '@tokedex/engine';
import { BatchClientError, Router, type HttpBatchSubmission } from './index.js';
import { expandCase, loadAuthority, loadCase, replayFetch, type RecordedUpstreamRequest } from './parity.fixtures.js';

const submission = {
  model: 'fixture-batch-model',
  operation: 'chat.completions',
  items: [{ customId: 'question', body: { messages: [{ role: 'user', content: 'Say hello' }] } }],
} satisfies HttpBatchSubmission;

it('uses the embedded Router provider list for Batch creation unless the request supplies one', async () => {
  const fixture = expandCase(loadCase('batches/lifecycle-submit-poll-read-each-result-file-and-cancel').kase);
  const input = fixture.steps[0]!.body as unknown as HttpBatchSubmission;
  const requests: RecordedUpstreamRequest[] = [];
  const router = new Router({
    authority: loadAuthority(fixture.authority),
    credentials: fixture.credentials,
    batch: { receiptSecret: 'fixture-batch-receipt' },
    providers: ['fixture-unavailable'],
    fetch: replayFetch(fixture.upstream.slice(0, 3), requests),
  });
  const refused = (error: unknown) => error instanceof BatchClientError && error.status === 400 && error.code === 'invalid_request';

  await assert.rejects(router.batches.create(input), refused);
  await assert.rejects(router.batches.create(input, { providers: [] }), TypeError);
  assert.equal(requests.length, 0);

  const job = await router.batches.create(input, { providers: ['openai'] });
  assert.deepEqual(job.native, fixture.upstream[1]!.json);
  assert.deepEqual((await router.batches.retrieve(job.id)).native, fixture.upstream[2]!.json);
  await assert.rejects(router.batches.create(input), refused);
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${new URL(url).pathname}`), [
    'POST /v1/files', 'POST /v1/batches', 'GET /v1/batches/fixture-upstream-job',
  ]);
});

it('creates, retrieves, streams an error file, and cancels the same router job', async () => {
  const id = 'batch_fixture';
  const paths: string[] = [];
  const { signal } = new AbortController();
  const client = new Router({ baseUrl: 'https://router.invalid/proxy/', apiKey: 'fixture-router-key', fetch: async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = `${request.method} ${url.pathname}${url.search}`;
    paths.push(path);
    assert.equal(url.origin, 'https://router.invalid');
    assert.equal(request.headers.get('authorization'), 'Bearer fixture-router-key');
    assert.equal(init?.signal, signal);
    switch (path) {
      case 'POST /proxy/v1/batches':
        assert.equal(request.headers.get('content-type'), 'application/json');
        assert.deepEqual(await request.json(), submission);
        return Response.json({ id, native: { status: 'validating' } }, { status: 201 });
      case `GET /proxy/v1/batches/${id}`:
        return Response.json({ id, native: { status: 'in_progress' } });
      case `GET /proxy/v1/batches/${id}/results?file=errors`:
        return new Response('{"custom_id":"question","error":{"code":"invalid_request"}}\n', {
          headers: { 'content-type': 'Application/X-NDJSON; charset=utf-8' },
        });
      case `POST /proxy/v1/batches/${id}/cancel`:
        assert.equal(request.body, null);
        return Response.json({ id, native: { status: 'cancelling' } });
      default:
        assert.fail(`Unexpected Batch request ${path}`);
    }
  } }).batches;

  assert.deepEqual(await client.create(submission, { signal }), { id, native: { status: 'validating' } });
  assert.equal((await client.retrieve(id, { signal })).native.status, 'in_progress');
  const result = await client.results(id, { file: 'errors', signal });
  assert.equal(result.kind, 'file');
  assert.equal(result.response.bodyUsed, false);
  assert.equal(await result.response.text(), '{"custom_id":"question","error":{"code":"invalid_request"}}\n');
  assert.equal((await client.cancel(id, { signal })).native.status, 'cancelling');
  assert.equal(paths.length, 4);
});

it('normalizes malformed and invalid successful JSON for every Batch method', async () => {
  for (const body of ['{', '{}']) {
    const client = new Router({
      baseUrl: 'https://router.invalid', apiKey: 'fixture-router-key',
      fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    }).batches;
    for (const [method, call] of Object.entries({
      create: () => client.create(submission),
      retrieve: () => client.retrieve('fixture-job'),
      cancel: () => client.cancel('fixture-job'),
      results: () => client.results('fixture-job'),
    })) {
      await assert.rejects(call, (error: unknown) =>
        error instanceof BatchClientError && error.status === 200 &&
        error.message === `Invalid Batch ${method === 'results' ? 'results' : 'job'} response`);
    }
  }
});

it('retains HTTP statuses for malformed unsuccessful JSON', async () => {
  const client = new Router({
    baseUrl: 'https://router.invalid', apiKey: 'fixture-router-key',
    fetch: async () => new Response('{', { status: 502 }),
  }).batches;
  for (const call of [
    () => client.create(submission), () => client.retrieve('fixture-job'),
    () => client.cancel('fixture-job'), () => client.results('fixture-job'),
  ]) {
    await assert.rejects(call, (error: unknown) =>
      error instanceof BatchClientError && error.status === 502 && error.message === 'Batch request returned HTTP 502');
  }
});

it('preserves transport failures and aborts while reading successful or unsuccessful JSON', async () => {
  const abort = new DOMException('Fixture read aborted', 'AbortError');
  const transport = new TypeError('Fixture connection closed');
  const syntaxTransport = new SyntaxError('Fixture body stream failed');
  for (const failure of [abort, transport, syntaxTransport]) {
    for (const status of [200, 502]) {
      const client = new Router({
        baseUrl: 'https://router.invalid', apiKey: 'fixture-router-key',
        fetch: async () => new Response(new ReadableStream({ start: (controller) => controller.error(failure) }), { status }),
      }).batches;
      for (const call of [
        () => client.create(submission), () => client.retrieve('fixture-job'),
        () => client.cancel('fixture-job'), () => client.results('fixture-job'),
      ]) {
        await assert.rejects(call, (error: unknown) => error === failure);
      }
    }
    const client = new Router({
      baseUrl: 'https://router.invalid', apiKey: 'fixture-router-key',
      fetch: async () => { throw failure; },
    }).batches;
    await assert.rejects(() => client.create(submission), (error: unknown) => error === failure);
  }
});

it('returns inline results and signed download links through the same results method', async () => {
  const data = [{ customId: 'question', result: { text: 'hello' } }];
  const urls = { 'result.jsonl': 'https://storage.invalid/output?signature=fixture' };
  const client = new Router({ baseUrl: 'https://router.invalid', apiKey: 'fixture-router-key', fetch: async (input, init) => {
    const request = new Request(input, init);
    switch (request.url) {
      case 'https://router.invalid/v1/batches/inline/results': return Response.json({ kind: 'inline', data });
      case 'https://router.invalid/v1/batches/downloads/results': return Response.json({ kind: 'downloads', urls });
      default: assert.fail(`Unexpected Batch request ${request.url}`);
    }
  } }).batches;
  assert.deepEqual(await client.results('inline'), { kind: 'inline', data });
  assert.deepEqual(await client.results('downloads'), { kind: 'downloads', urls });
});

it('surfaces router errors and keeps bearer credentials off redirects', async () => {
  let calls = 0;
  const client = new Router({ baseUrl: 'https://router.invalid', apiKey: 'fixture-router-key', fetch: async (input, init) => {
    const request = new Request(input, init);
    calls += 1;
    assert.equal(request.redirect, 'manual');
    if (request.method === 'POST') return new Response(null, { status: 307, headers: { location: 'https://untrusted.invalid' } });
    return Response.json({ error: { code: 'batch_job_unavailable', message: 'Batch job not found' } }, { status: 404 });
  } }).batches;
  await assert.rejects(() => client.create(submission), (error) => error instanceof BatchClientError && error.status === 307);
  await assert.rejects(() => client.retrieve('missing'), (error) =>
    error instanceof BatchClientError && error.status === 404 && error.code === 'batch_job_unavailable' && error.message === 'Batch job not found');
  await assert.rejects(() => client.retrieve('..'), /Invalid Batch job ID/u);
  assert.equal(calls, 2);
});

it('removes short, encoded and literal gateway key echoes from Batch failures', async () => {
  const apiKey = 'q/';
  for (const echo of [apiKey, encodeURIComponent(apiKey)]) {
    for (const transport of [false, true]) {
      const router = new Router({ baseUrl: 'https://gateway.invalid', apiKey, fetch: async () => {
        if (transport) throw new TypeError('Transport echoed ' + echo);
        return Response.json({ error: { message: 'Gateway echoed ' + echo } }, { status: 403 });
      } });
      await assert.rejects(router.batches.create(submission), (error: unknown) => {
        assert.ok(error instanceof Error);
        if (!transport) assert.ok(error instanceof BatchClientError && error.status === 403);
        assert.ok(!error.message.includes(echo));
        return true;
      });
    }
  }
});

it('reopens an embedded receipt only under its issuing tenant, owner, secret and lifetime', async () => {
  let submitted = 0, reopened = 0, now = 0;
  const job = {
    id: 'upstream-id', deploymentId: 'deployment', initial: { status: 'pending' },
    retrieve: async () => ({ status: 'finished' }), cancel: async () => ({}),
    results: async () => ({ kind: 'inline' as const, data: ['finished'] }),
  };
  const engine: Parameters<typeof embeddedBatches>[0] = {
    submitBatch: async (address, input) => {
      submitted++;
      assert.equal(address.clientDialectId, 'openai.chat-completions');
      return { ...job, locator: { address, operation: input.operation, deploymentId: job.deploymentId, upstreamId: job.id, binding: 'fixture' } };
    },
    reopenBatch: async (locator) => {
      reopened++;
      assert.equal(locator.upstreamId, job.id);
      return job;
    },
  };
  const open = (receiptSecret: string, ownerKey: string, tenant = 'tenant') =>
    embeddedBatches(engine, tenant, { receiptSecret, ownerKey }, () => now);
  await assert.rejects(open('', 'owner').create(submission), /receiptSecret/u);
  assert.equal(submitted, 0);
  const created = await open('fixture-secret', 'owner').create(submission);
  assert.equal(created.id.includes(job.id), false);
  const restart = open('fixture-secret', 'owner');
  assert.deepEqual(await restart.retrieve(created.id), { id: created.id, native: { status: 'finished' } });
  assert.deepEqual(await restart.results(created.id), { kind: 'inline', data: ['finished'] });
  for (const other of [open('other-key', 'owner'), open('fixture-secret', 'other-owner'), open('fixture-secret', 'owner', 'other-tenant')]) {
    await assert.rejects(other.cancel(created.id), /job is unavailable/u);
  }
  now += 31 * 86400_000;
  await assert.rejects(restart.retrieve(created.id), /job is unavailable/u);
  assert.equal(submitted, 1);
  assert.equal(reopened, 2);
});

it('classifies an embedded Batch provider refusal and checks cancellation before submission', async () => {
  let attempts = 0;
  const resource = embeddedBatches({
    submitBatch: async () => { attempts++; throw new NativeBatchProviderError(429); },
    reopenBatch: async () => assert.fail('no job was created'),
  }, 'tenant', { receiptSecret: 'fixture-secret' }, Date.now);
  await assert.rejects(resource.create(submission), (error: unknown) => error instanceof BatchClientError
    && error.status === 502 && error.code === 'batch_provider_error' && error.message === 'The Batch request could not be completed.');
  await assert.rejects(resource.create(submission, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(attempts, 1);
});

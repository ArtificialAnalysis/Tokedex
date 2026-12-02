import assert from 'node:assert/strict';
import { test } from 'vitest';
import { submitAnthropicBatch, submitFireworksBatch, submitGoogleBatch } from './native-batch-direct.js';
import { nativeBatchHttp, NativeBatchProviderError, NativeBatchTransportError } from './native-batch-wire.js';
import type { NativeBatchHttp, NativeBatchItem } from './native-batch-wire.js';

const message = { role: 'user', content: 'Reply with one word.' };

test('Anthropic Batch wraps Messages parameters and keeps JSONL retrieval on its original job path', async () => {
  const item = { customId: 'request_1', body: { model: 'fixture-model', messages: [message], max_tokens: 4 } };
  const jobPath = '/v1/messages/batches/msgbatch_fixture';
  const calls: string[] = [];
  const http: NativeBatchHttp = async (method, path, init) => {
    calls.push(`${method} ${path}`);
    if (path === '/v1/messages/batches') {
      assert.equal(init?.body, JSON.stringify({ requests: [{ custom_id: item.customId, params: item.body }] }));
    }
    if (path === `${jobPath}/results`) return new Response('{"custom_id":"request_1"}\n');
    return Response.json({ id: 'msgbatch_fixture', results_url: 'https://outside.invalid/results' });
  };

  await assert.rejects(submitAnthropicBatch(http, '/v1', [{ ...item, customId: 'invalid ID' }]), /custom ID/u);
  assert.deepEqual(calls, []);

  const job = await submitAnthropicBatch(http, '/v1', [item]);
  await job.retrieve();
  await job.cancel();
  const results = await job.results();
  assert.equal(results.kind, 'files');
  assert.equal(await results.output?.text(), '{"custom_id":"request_1"}\n');
  assert.deepEqual(calls, [
    'POST /v1/messages/batches', `GET ${jobPath}`, `POST ${jobPath}/cancel`, `GET ${jobPath}/results`,
  ]);
});

test('Google Batch submits to the model resource and returns correlated inline successes and errors', async () => {
  const items = [
    { customId: 'one', body: { contents: [{ parts: [{ text: 'First request' }] }] } },
    { customId: 'two', body: { contents: [{ parts: [{ text: 'Second request' }] }] } },
  ];
  const inline = [
    { metadata: { key: 'one' }, response: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } },
    { metadata: { key: 'two' }, error: { code: 3, message: 'invalid' } },
  ];
  const calls: string[] = [];
  const http: NativeBatchHttp = async (method, path, init) => {
    calls.push(`${method} ${path}`);
    switch (path) {
      case '/v1beta/models/fixture-model:batchGenerateContent':
        assert.equal(init?.body, JSON.stringify({
          batch: {
            displayName: 'tokedex-batch',
            inputConfig: { requests: { requests: items.map(({ body, customId }) => ({ request: body, metadata: { key: customId } })) } },
          },
        }));
        return Response.json({ name: 'batches/fixture' });
      case '/v1beta/batches/fixture':
        return Response.json({ done: true, response: { inlinedResponses: { inlinedResponses: inline } } });
      case '/v1beta/batches/fixture:cancel':
        assert.equal(init?.body, '{}');
        return new Response(null, { status: 204 });
      default:
        assert.fail(`Unexpected Batch path ${path}`);
    }
  };
  const job = await submitGoogleBatch(http, '/v1beta', 'fixture-model', items);
  assert.deepEqual(await job.results(), { kind: 'inline', data: inline });
  assert.deepEqual(await job.cancel(), {});
  assert.deepEqual(calls, [
    'POST /v1beta/models/fixture-model:batchGenerateContent', 'GET /v1beta/batches/fixture', 'POST /v1beta/batches/fixture:cancel',
  ]);
});


test('Fireworks Batch stops after a retired dataset endpoint refuses creation', async () => {
  const calls: string[] = [];
  const http = nativeBatchHttp('https://fixture.invalid', {}, async (request) => request.headers, async (input, init) => {
    const request = new Request(input, init);
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({
      code: 12,
      message: 'datasets have been removed; only GetDataset, ListDatasets, and DeleteDataset remain available for archived records.',
    }, { status: 501 });
  });

  await assert.rejects(submitFireworksBatch(http, '/v1', 'fixture-account', 'accounts/model-owner/models/fixture-model', [
    { customId: 'one', body: { messages: [message] } },
  ]), (error: unknown) => {
    assert.ok(error instanceof NativeBatchProviderError);
    assert.equal(error.status, 501);
    assert.equal(error.message, 'Native Batch provider returned HTTP 501');
    assert.deepEqual(error.diagnostic, { kind: 'http', reason: 'unavailable' });
    return true;
  });
  assert.deepEqual(calls, ['POST /v1/accounts/fixture-account/datasets']);
});

test('Fireworks Batch uploads model-free dataset rows and exposes signed result files without following links', async () => {
  const model = 'accounts/model-owner/models/fixture-model';
  const item: NativeBatchItem = { customId: 'request-1', body: { model, messages: [message], max_tokens: 4 } };
  const account = 'accounts/fixture-account';
  const accountPath = `/v1/${account}`;
  const links = { 'results.jsonl': 'https://storage.invalid/results?signature=fixture', 'errors.jsonl': 'https://storage.invalid/errors?signature=fixture' };
  const calls: string[] = [];
  let resultLinks: Readonly<Record<string, string>> = links;
  let inputId: string;
  let outputId: string;
  const http: NativeBatchHttp = async (method, path, init) => {
    const url = new URL(path, 'https://fixture.invalid');
    calls.push(`${method} ${path}`);
    if (method === 'POST' && url.pathname === `${accountPath}/datasets`) {
      const body = JSON.parse(init?.body ?? '') as { datasetId: string; dataset: unknown };
      inputId = body.datasetId;
      assert.deepEqual(body.dataset, { userUploaded: {}, exampleCount: '1' });
      return Response.json({});
    }
    if (method === 'POST' && url.pathname === `${accountPath}/datasets/${inputId}:upload`) {
      assert.match(init?.contentType ?? '', /^multipart\/form-data; boundary=/u);
      const request = new Request(url, { method: 'POST', headers: { 'content-type': init?.contentType ?? '' }, body: init?.body ?? '' });
      const upload = (await request.formData()).get('file');
      assert.ok(upload instanceof File);
      assert.equal(upload.name, 'requests.jsonl');
      assert.equal(await upload.text(), JSON.stringify({ custom_id: item.customId, body: { messages: [message], max_tokens: 4 } }) + '\n');
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && url.pathname === `${accountPath}/batchInferenceJobs`) {
      const id = url.searchParams.get('batchInferenceJobId');
      assert.ok(id);
      outputId = `${id}-output`;
      assert.equal(init?.body, JSON.stringify({ model, inputDatasetId: `${account}/datasets/${inputId}`, outputDatasetId: `${account}/datasets/${outputId}` }));
      return Response.json({ name: `${account}/batchInferenceJobs/${id}` });
    }
    if (method === 'GET' && url.pathname === `${accountPath}/datasets/${outputId}:getDownloadEndpoint`) {
      return Response.json({ filenameToSignedUrls: resultLinks });
    }
    assert.fail(`Unexpected Batch request ${method} ${path}`);
  };

  await assert.rejects(submitFireworksBatch(http, '/v1', 'fixture-account', model, [{ ...item, body: { model } }]), /exactly one/u);
  assert.deepEqual(calls, []);

  const job = await submitFireworksBatch(http, '/v1', 'fixture-account', model, [item]);
  assert.deepEqual(await job.results(), { kind: 'downloads', urls: links });
  resultLinks = { 'results.jsonl': 'http://outside.invalid/download' };
  await assert.rejects(job.results(), /Invalid Fireworks Batch download URL/u);
  await assert.rejects(job.cancel(), /does not support cancellation/u);
  assert.equal(calls.length, 5);
});

test('Fireworks Batch removes its own dataset after a definite upload or job rejection', async () => {
  for (const stage of ['upload', 'job', 'cleanup']) {
    const calls: string[] = [];
    let datasetPath = '';
    const failure = new NativeBatchProviderError(400);
    const http: NativeBatchHttp = async (method, path, init) => {
      calls.push(`${method} ${path}`);
      if (method === 'DELETE') {
        assert.equal(path, datasetPath);
        if (stage === 'cleanup') throw new NativeBatchTransportError();
        return Response.json({});
      }
      if (path.endsWith('/datasets')) {
        const input = JSON.parse(init?.body ?? '') as { datasetId: string };
        datasetPath = `${path}/${input.datasetId}`;
        return Response.json({});
      }
      if (path.endsWith(':upload') && stage !== 'upload') return Response.json({});
      throw failure;
    };
    await assert.rejects(submitFireworksBatch(http, '/v1', 'fixture-account', 'accounts/model-owner/models/fixture-model', [
      { customId: 'one', body: { messages: [message] } },
    ]), (error) => error === failure);
    assert.equal(calls.filter((call) => call.startsWith('DELETE ')).length, 1);
    assert.equal(calls.at(-1), `DELETE ${datasetPath}`);
    assert.equal(calls.filter((call) => call.includes('/batchInferenceJobs')).length, stage === 'upload' ? 0 : 1);
    if (stage === 'cleanup') assert.deepEqual(failure.diagnostic, {
      kind: 'http', reason: 'invalid_request', cleanup: { outcome: 'failed', kind: 'transport' },
    });
  }
});

test('Fireworks Batch preserves datasets on ambiguous outcomes without resubmitting', async () => {
  for (const stage of ['dataset', 'upload', 'job', 'malformed-job']) {
    const calls: string[] = [];
    const http: NativeBatchHttp = async (method, path) => {
      calls.push(`${method} ${path}`);
      if (stage === 'dataset' || (stage === 'upload' && path.endsWith(':upload')) || stage === 'job' && path.includes('/batchInferenceJobs')) {
        throw new NativeBatchTransportError();
      }
      if (stage === 'malformed-job' && path.includes('/batchInferenceJobs')) return new Response('invalid JSON');
      return Response.json({});
    };
    await assert.rejects(submitFireworksBatch(http, '/v1', 'fixture-account', 'accounts/model-owner/models/fixture-model', [
      { customId: 'one', body: { messages: [message] } },
    ]));
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false);
    assert.ok(calls.filter((call) => call.includes('/batchInferenceJobs')).length <= 1);
  }
});

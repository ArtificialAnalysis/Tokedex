// The Batch checks the parity corpus cannot express: fresh SDK processes
// reopening one another's receipts, exact 64-bit digits through every
// client, and a gateway body limit. The other Batch comparisons are corpus
// families now (typescript/packages/gateway/src/compiled/parity/batch-cases.fixtures.ts).

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createInstalledCompiledGatewayAuthority } from '../../typescript/packages/gateway/dist/compiled/installed-authority.js';
import { createCompiledGatewayDepsFromStore } from '../../typescript/packages/gateway/dist/compiled/from-store.js';
import { startCompiledNodeGateway } from '../../typescript/packages/gateway/dist/compiled/node.js';
import { computeMasterKeyVerifier } from '../../typescript/packages/gateway/dist/auth/master-key.js';
import { sealArtifact } from '../../typescript/packages/provider-configuration/dist/index.js';
import { qualificationAuthority, retainAuthorityClosure, singletonQualificationAuthority, fixtureCredentials } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { closeConsumers, consume } from './parity.mjs';
import { Router } from '../../typescript/packages/sdk/dist/index.js';
import { pythonConsumerPath, rustConsumerPath } from './provenance.mjs';

async function batchFixture(providerId, dialect) {
  const data = await qualificationAuthority();
  const cell = data.cells.find((cell) => cell.providerId === providerId && cell.dialect === dialect
    && data.authority.deployments.find((deployment) => deployment.deploymentId === cell.deploymentId)?.nativeBatch?.status === 'supported');
  assert.ok(cell, `fixture needs a reviewed ${providerId} ${dialect} Batch deployment`);
  const authority = singletonQualificationAuthority(data.authority, cell);
  return { cell, authority, credentials: fixtureCredentials(authority, 'obvious-provider-fixture') };
}

async function startBatchGateway(authority, credentials, fetchImpl, maxRequestBytes) {
  const installed = createInstalledCompiledGatewayAuthority();
  const env = { ...credentials, TOKEDEX_VERIFIER_ROOT: 'b'.repeat(64) };
  const apiKey = 'obvious-gateway-fixture';
  const deps = createCompiledGatewayDepsFromStore({
    state: { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(apiKey, env) }, virtualKeys: [] } },
    baseEnv: env, authority: installed.admit(authority), installed: installed.authority, logger: () => {}, fetchImpl, maxRequestBytes,
  });
  const gateway = await startCompiledNodeGateway(deps, { port: 0, hostname: '127.0.0.1' });
  return { gateway, options: { baseUrl: `http://127.0.0.1:${gateway.port}`, apiKey } };
}

async function freshBatchProcess(language, state, command, parse = JSON.parse) {
  const commands = {
    typescript: [process.execPath, fileURLToPath(new URL('typescript-consumer.mjs', import.meta.url))],
    python: [pythonConsumerPath(), '-I', fileURLToPath(new URL('../../python/scripts/sdk_consumer.py', import.meta.url))],
    rust: [rustConsumerPath()],
  };
  const [executable, ...args] = commands[language];
  const run = promisify(execFile)(executable, args, {
    env: { PATH: process.env.PATH, XDG_STATE_HOME: state }, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  });
  run.child.stdin.end(JSON.stringify(command) + '\n');
  return parse((await run).stdout);
}

// The tests share no state and mostly wait on the fresh SDK processes they
// start, so they overlap.
test.concurrent('fresh SDK processes reopen embedded Batch receipts across languages using only provider keys', async () => {
  const { cell, authority: unlisted, credentials } = await batchFixture('anthropic', 'anthropic.messages');
  // Qualification addresses are unlisted; list them so discovery must show this cell's own Batch row.
  const { revision: _revision, contentDigest: _digest, ...base } = unlisted;
  const authority = retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', {
    ...base, deploymentGroups: base.deploymentGroups.map((group) => ({ ...group, discovery: { listed: true } })),
  }), base.deploymentGroups.map((group) => group.groupId));
  const directory = await mkdtemp(join(tmpdir(), 'tokedex-receipts-'));
  const languages = ['typescript', 'python', 'rust'];
  const receipts = new Map();
  const collection = cell.providerApiOrigin + '/v1/messages/batches';
  const item = { customId: 'fixture-item', body: { messages: [{ role: 'user', content: 'Say hello' }], max_tokens: 16 } };
  const output = JSON.stringify({ custom_id: item.customId, result: { type: 'succeeded', message: nativeFixture(cell, false).json } }) + '\n';
  const invoke = (language, state, operation, input, fixtures, batch) =>
    freshBatchProcess(language, state, { authority, credentials, batch, operation: 'batches.' + operation, input, fixtures });

  try {
    for (const issuer of languages) {
      const state = join(directory, issuer);
      await mkdir(state, { mode: 0o700 });
      const discovery = await freshBatchProcess(issuer, state, { authority, credentials, operation: 'models.list', input: {}, fixtures: [] });
      assert.ok(discovery.ok, issuer + ': ' + JSON.stringify(discovery.error));
      assert.deepEqual(discovery.result.filter((row) => row.id === cell.alias).map((row) => [row.object, row.client_dialect_id, row.native_batch]),
        [['model', cell.dialect, [{ operation: 'messages', status: 'supported', available: true }]]], issuer + ': native discovery row');
      assert.deepEqual(discovery.requests, []);
      assert.deepEqual(await readdir(state), [], 'construction and discovery never touch Batch state');
      const upstreamId = 'fixture-job-' + issuer;
      const initial = { id: upstreamId, processing_status: 'in_progress' };
      const created = await invoke(issuer, state, 'create', { model: cell.alias, operation: 'messages', items: [item] }, [{ json: initial }]);
      assert.ok(created.ok, issuer + ': ' + JSON.stringify(created.error));
      assert.deepEqual(created.result.native, initial);
      assert.deepEqual(created.requests.map(({ method, url, body }) => ({ method, url, body })), [{
        method: 'POST', url: collection, body: { requests: [{ custom_id: item.customId, params: { ...item.body, model: cell.upstreamModelId } }] },
      }]);
      assert.notEqual(created.result.id, upstreamId);
      receipts.set(issuer, { state, id: created.result.id, url: collection + '/' + upstreamId, native: { id: upstreamId, processing_status: 'ended' } });
    }
    for (const [index, reader] of languages.entries()) {
      for (const [issuer, { state, id, url, native }] of receipts) {
        const polled = await invoke(reader, state, 'retrieve', { id }, [{ json: native }]);
        assert.ok(polled.ok, issuer + ' → ' + reader + ': ' + JSON.stringify(polled.error));
        assert.deepEqual(polled.result, { id, native });
        assert.deepEqual(polled.requests.map(({ method, url }) => [method, url]), [['GET', url]]);
      }
      const { state, id, url } = receipts.get(languages[(index + 1) % languages.length]);
      const results = await invoke(reader, state, 'results', { id }, [{ text: output, headers: { 'content-type': 'application/x-ndjson' } }]);
      assert.ok(results.ok, JSON.stringify(results.error));
      assert.equal(results.result.kind, 'file');
      assert.equal(results.result.body, output);
      assert.deepEqual(results.requests.map(({ method, url }) => [method, url]), [['GET', url + '/results']]);
      const native = { processing_status: 'canceling' };
      const cancelled = await invoke(reader, state, 'cancel', { id }, [{ json: native }]);
      assert.ok(cancelled.ok, JSON.stringify(cancelled.error));
      assert.deepEqual(cancelled.result, { id, native });
      assert.deepEqual(cancelled.requests.map(({ method, url }) => [method, url]), [['POST', url + '/cancel']]);
      const denied = await invoke(reader, state, 'retrieve', { id }, [], { ownerKey: 'another-owner' });
      assert.equal(denied.ok, false);
      assert.equal(denied.requests.length, 0);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.concurrent('Batch submissions, native metadata and inline results preserve integer digits through every client', async ({ onTestFinished }) => {
  const { cell, authority, credentials } = await batchFixture('google', 'google.generate-content');
  const digits = '9007199254740993';
  // Read the actual digits before JS number conversion can hide a rounded provider, SDK or gateway value.
  const exact = (text) => JSON.parse(text, (_key, value, ctx) =>
    typeof value === 'number' && !Number.isSafeInteger(value) ? BigInt(ctx.source) : value);
  const cases = [
    ['64-bit integers and literal JSON keys', { opaque: { '$serde_json::private::Number': 'ordinary text' } }, ['typescript', 'python', 'rust']],
    ['wider integers', { wide: 18446744073709551617n }, ['typescript', 'python']],
  ];
  for (const [, fields, languages] of cases) {
    const args = { id: BigInt(digits), negative: -BigInt(digits), ...fields, safe: Number.MAX_SAFE_INTEGER, label: digits };
    const wireArgs = Object.fromEntries(Object.entries(args).map(([key, value]) => [key,
      typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value]));
    const row = (args) => ({ parts: [{ functionCall: { name: 'lookup', args } }] });
    const data = [{ response: { candidates: [{ content: row(wireArgs) }] } }];
    const initial = JSON.stringify({ name: 'batches/fixture-job', metadata: wireArgs });
    const finished = JSON.stringify({ response: { inlinedResponses: { inlinedResponses: data } } });
    const provider = async (source, init) => {
      const req = new Request(source, init);
      if (req.method === 'POST') {
        assert.deepEqual(exact(await req.text()).batch.inputConfig.requests.requests[0].request.contents[0], row(args));
        return new Response(initial);
      }
      return new Response(finished);
    };
    const { gateway, options } = await startBatchGateway(authority, credentials, provider);
    onTestFinished(gateway.close);
    const batch = { receiptSecret: 'obvious-fixture-receipt' };
    const input = (args) => ({ model: cell.alias, operation: 'generateContent',
      items: [{ customId: 'row', body: { contents: [row(args)] } }] });
    const curl = async (path, body) => exact((await promisify(execFile)('curl', [
      '--silent', '--show-error', '--fail', '--noproxy', '*', '--header', 'Authorization: Bearer ' + options.apiKey,
      ...(body ? ['--header', 'content-type: application/json', '--data-binary', JSON.stringify(body)] : []),
      options.baseUrl + '/v1/batches' + path,
    ])).stdout);
    const reference = await curl('', input(wireArgs));
    const expected = await curl('/' + reference.id + '/results');
    assert.deepEqual(reference.native.metadata, args);
    assert.deepEqual(expected.data[0].response.candidates[0].content, row(args));
    for (const mode of ['embedded', 'gateway']) for (const language of languages) {
      {
        if (language === 'typescript') {
          const router = new Router(mode === 'gateway' ? options : { authority, credentials, batch, fetch: provider });
          const job = await router.batches.create(input(args));
          assert.deepEqual(job.native.metadata, reference.native.metadata);
          assert.deepEqual(await router.batches.results(job.id), expected);
        } else {
          const config = mode === 'gateway' ? { gateway: options } : { authority, credentials, batch };
          const read = (operation, input, text) => freshBatchProcess(language, tmpdir(), {
            ...config, operation: 'batches.' + operation, input, fixtures: [{ text }],
          }, exact);
          const created = await read('create', input(wireArgs), initial);
          assert.ok(created.ok, JSON.stringify(created.error));
          assert.deepEqual(created.result.native.metadata, reference.native.metadata);
          if (mode === 'embedded') assert.deepEqual(created.requests[0].body.batch.inputConfig.requests.requests[0].request.contents[0], row(args));
          const result = await read('results', { id: created.result.id }, finished);
          assert.ok(result.ok, JSON.stringify(result.error));
          assert.deepEqual(result.result, expected);
        }
      }
    }
  }
});

test.concurrent('the gateway HTTP body limit applies to remote Batch submissions', async ({ onTestFinished }) => {
  const { cell, authority, credentials } = await batchFixture('anthropic', 'anthropic.messages');
  const input = { model: cell.alias, operation: 'messages', items: [{ customId: 'row',
    body: { messages: [{ role: 'user', content: 'a'.repeat(256) }] },
  }] };
  const { gateway, options } = await startBatchGateway(authority, credentials,
    () => assert.fail('an oversized request reached the provider'), 256);
  onTestFinished(gateway.close);
  onTestFinished(closeConsumers);
  const reference = await fetch(options.baseUrl + '/v1/batches', { method: 'POST',
    headers: { authorization: 'Bearer ' + options.apiKey, 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const { error } = await reference.json();
  assert.deepEqual([reference.status, error.code], [413, 'request_too_large']);
  for (const language of ['typescript', 'python', 'rust']) {
    const call = { operation: 'batches.create', input };
    const remote = await consume(language, { ...call, gateway: options });
    assert.equal(remote.ok, false, language);
    assert.deepEqual([remote.error.status, remote.error.code], [reference.status, error.code], language);
    const local = await consume(language, { ...call, authority, credentials, batch: { receiptSecret: 'obvious-fixture-receipt' },
      fixtures: [{ json: { id: 'fixture-job', processing_status: 'in_progress' } }],
    });
    assert.ok(local.ok, JSON.stringify(local.error));
    assert.equal(local.requests.length, 1, language);
  }
});

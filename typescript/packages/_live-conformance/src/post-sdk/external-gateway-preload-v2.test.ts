import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';

import { testArtifact } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { nativeRequestPredicateFromCompiledV2, type ExternalGatewayNativeRequestPredicateV2 } from './external-gateway-contract-v2.js';
import { createExternalGatewayPreloadV2, createPerCallExternalGatewayPreloadV2, perCallBindingV2 } from './external-gateway-preload-v2.js';
import { POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2, syntheticCredentialDigestForPredicateV2 } from './gateway-cell-fixtures-v2.js';

test('session preload rejects missing, reused and changed call bindings before forwarding', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aa-preload-session-'));
  try {
    const bindingFile = join(directory, 'active-call.json');
    const preload = join(directory, 'preload.mjs');
    await writeFile(preload, createExternalGatewayPreloadV2({
      expectedCredentialSha256: createHash('sha256').update('synthetic-secret-sentinel').digest('hex'),
      proxyEndpoint: 'http://127.0.0.1:1/unused', relayCapability: 'unused', callBindingFile: bindingFile,
      predicate: { method: 'POST', url: 'https://provider.invalid/messages', model: 'synthetic', providerDialectId: 'synthetic', nativeOperationId: 'synthetic', authProfileId: 'synthetic', authorizationHeader: 'x-api-key', authorizationScheme: 'api-key', modelLocation: 'body', stream: false, streamLocation: 'body' },
    }));
    const script = `
      import assert from 'node:assert/strict';
      import { writeFileSync, unlinkSync } from 'node:fs';
      const file = ${JSON.stringify(bindingFile)};
      let forwarded = 0;
      const forwardedVersions = [];
      globalThis.fetch = async (url, init) => {
        forwarded++;
        assert.equal(url, 'http://127.0.0.1:1234/relay');
        const headers = new Headers(init.headers);
        assert.equal(headers.get('x-api-key'), null);
        forwardedVersions.push(headers.get('anthropic-version'));
        assert.equal(JSON.stringify(init).includes('synthetic-secret-sentinel'), false);
        return new Response('ok');
      };
      await import(${JSON.stringify(pathToFileURL(preload).href)});
      const set = (capability) => writeFileSync(file, JSON.stringify({ proxyEndpoint: 'http://127.0.0.1:1234/relay', relayCapability: capability }), { mode: 0o600 });
      const send = (anthropicVersion) => fetch('https://provider.invalid/messages', { method: 'POST', headers: { 'x-api-key': 'synthetic-secret-sentinel', ...(anthropicVersion === undefined ? {} : { 'anthropic-version': anthropicVersion }) }, body: JSON.stringify({ model: 'synthetic' }) });
      await assert.rejects(send);
      assert.equal(forwarded, 0);
      set('first');
      await send('caller-version-sentinel');
      await assert.rejects(send);
      assert.equal(forwarded, 1);
      assert.deepEqual(forwardedVersions, ['caller-version-sentinel']);
      set('second');
      await send();
      assert.equal(forwarded, 2);
      assert.deepEqual(forwardedVersions, ['caller-version-sentinel', null]);
      unlinkSync(file);
      await assert.rejects(send);
      set('third');
      const clone = Request.prototype.clone;
      Request.prototype.clone = function() {
        const copy = clone.call(this);
        const text = copy.text.bind(copy);
        copy.text = async () => { const body = await text(); set('replacement'); return body; };
        return copy;
      };
      await assert.rejects(send, /call changed/);
      assert.equal(forwarded, 2);
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { env: {}, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.error, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preload forwards each compiled provider's sealed URL only with that provider's credential header", async () => {
  const compiled = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  const byProvider = new Map<string, ExternalGatewayNativeRequestPredicateV2>();
  for (const deployment of compiled.deployments) {
    const operation = deployment.operations[0];
    if (operation === undefined || byProvider.has(deployment.providerId)) continue;
    byProvider.set(deployment.providerId, nativeRequestPredicateFromCompiledV2({ deployment, operation, stream: false }));
  }
  const providers = new Set(compiled.deployments.filter((deployment) => deployment.operations.length > 0).map((deployment) => deployment.providerId));
  assert.ok(providers.size > 0);
  assert.deepEqual([...byProvider.keys()].sort(), [...providers].sort());
  const directory = await mkdtemp(join(tmpdir(), 'aa-preload-provider-'));
  try {
    for (const [provider, predicate] of byProvider) {
      const preload = join(directory, `${provider}.mjs`);
      const source = createExternalGatewayPreloadV2({ proxyEndpoint: 'http://127.0.0.1:1/relay', relayCapability: 'capability', predicate, expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(predicate) });
      for (const value of Object.values(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2)) assert.equal(source.includes(value), false);
      await writeFile(preload, source);
      const body = JSON.stringify(predicate.modelLocation === 'body' ? { model: predicate.model } : { contents: [] });
      const attempt = (url: string, headers: Record<string, string>) => {
        const script = `
          let forwarded = 0;
          globalThis.fetch = async () => { forwarded += 1; return new Response('ok'); };
          await import(${JSON.stringify(pathToFileURL(preload).href)});
          let error = null;
          try { await fetch(${JSON.stringify(url)}, { method: 'POST', headers: ${JSON.stringify(headers)}, body: ${JSON.stringify(body)} }); }
          catch (caught) { error = caught.message; }
          console.log(JSON.stringify({ forwarded, error }));
        `;
        const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { env: {}, encoding: 'utf8', timeout: 15_000 });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout) as { forwarded: number; error: string | null };
      };
      const json = { 'content-type': 'application/json' };
      const key = `post-sdk-synthetic-${provider}-key`;
      const credential: Record<string, string> = { ...json, [predicate.authorizationHeader]: predicate.authorizationScheme === 'Bearer' ? `Bearer ${key}` : key };
      const otherHeader = predicate.authorizationHeader === 'authorization' ? 'x-api-key' : 'authorization';
      const otherUrl = [...byProvider.values()].find((item) => item.url !== predicate.url)!.url;
      const refusedTarget = { forwarded: 0, error: 'offline gateway transport rejected an unsealed target' };
      const refusedShape = { forwarded: 0, error: 'offline gateway transport rejected provider authorization shape' };
      assert.deepEqual(attempt(predicate.url, credential), { forwarded: 1, error: null }, provider);
      const wrongKey = provider === 'openai' ? POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.ANTHROPIC_API_KEY : POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2.OPENAI_API_KEY;
      assert.deepEqual(attempt(predicate.url, { ...json, [predicate.authorizationHeader]: predicate.authorizationScheme === 'Bearer' ? `Bearer ${wrongKey}` : wrongKey }), { forwarded: 0, error: 'offline gateway transport rejected provider credential digest' }, `${provider} with another provider's key`);
      assert.deepEqual(attempt(otherUrl, credential), refusedTarget, `${provider} at ${otherUrl}`);
      assert.deepEqual(attempt(predicate.url, json), refusedShape, `${provider} without its credential header`);
      assert.deepEqual(attempt(predicate.url, { ...json, [otherHeader]: credential[predicate.authorizationHeader]! }), refusedShape, `${provider} with ${otherHeader}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('one per-call preload holds each call to its own binding\'s provider, credential and relay', async () => {
  const compiled = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  const byProvider = new Map<string, ExternalGatewayNativeRequestPredicateV2>();
  for (const deployment of compiled.deployments) {
    const operation = deployment.operations[0];
    if (operation === undefined || byProvider.has(deployment.providerId)) continue;
    byProvider.set(deployment.providerId, nativeRequestPredicateFromCompiledV2({ deployment, operation, stream: false }));
  }
  const directory = await mkdtemp(join(tmpdir(), 'aa-preload-per-call-'));
  try {
    const bindingFile = join(directory, 'active-call.json');
    const preload = join(directory, 'preload.mjs');
    const source = createPerCallExternalGatewayPreloadV2({ callBindingFile: bindingFile });
    for (const value of Object.values(POST_SDK_SYNTHETIC_PROVIDER_KEYS_V2)) assert.equal(source.includes(value), false);
    await writeFile(preload, source);
    const authorization = (predicate: ExternalGatewayNativeRequestPredicateV2, provider: string) => {
      const key = `post-sdk-synthetic-${provider}-key`;
      return { [predicate.authorizationHeader]: predicate.authorizationScheme === 'Bearer' ? `Bearer ${key}` : key };
    };
    // Every provider's cells, one after another in one process, each attempt under a fresh binding.
    const attempts = [...byProvider].flatMap(([provider, predicate], index) => {
      const [otherProvider, otherPredicate] = [...byProvider].find(([other, item]) => other !== provider && item.url !== predicate.url)!;
      const endpoint = `http://127.0.0.1:${2000 + index}/relay`;
      const body = JSON.stringify(predicate.modelLocation === 'body' ? { model: predicate.model } : { contents: [] });
      const bind = (capability: string) => perCallBindingV2({ proxyEndpoint: endpoint, relayCapability: capability, predicate, expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(predicate) });
      return [
        { name: `${provider} at ${otherProvider}'s URL`, binding: bind(`${provider}-1`), url: otherPredicate.url, headers: authorization(predicate, provider), body },
        { name: `${provider} with ${otherProvider}'s key`, binding: bind(`${provider}-2`), url: predicate.url, headers: authorization(predicate, otherProvider), body },
        ...(predicate.modelLocation === 'body' ? [{ name: `${provider} for another model`, binding: bind(`${provider}-3`), url: predicate.url, headers: authorization(predicate, provider), body: JSON.stringify({ model: `${predicate.model}-other` }) }] : []),
        { name: `${provider} served`, binding: bind(`${provider}-4`), url: predicate.url, headers: authorization(predicate, provider), body, endpoint, capability: `${provider}-4` },
        { name: `${provider} again on a spent capability`, binding: bind(`${provider}-4`), url: predicate.url, headers: authorization(predicate, provider), body },
      ];
    });
    const script = `
      import { writeFileSync, unlinkSync } from 'node:fs';
      const file = ${JSON.stringify(bindingFile)};
      const forwarded = [];
      globalThis.fetch = async (url, init) => { forwarded.push([url, new Headers(init.headers).get('x-tokedex-post-sdk-relay-capability')]); return new Response('ok'); };
      await import(${JSON.stringify(pathToFileURL(preload).href)});
      const outcome = async ({ url, headers, body }) => {
        try { await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }); return 'forwarded'; }
        catch (error) { return error.message; }
      };
      const attempts = ${JSON.stringify(attempts)};
      const results = { unbound: await outcome(attempts[0]) };
      writeFileSync(file, JSON.stringify({ proxyEndpoint: 'http://127.0.0.1:1/relay', relayCapability: 'unsealed' }));
      results.unsealed = await outcome(attempts[0]);
      for (const attempt of attempts) {
        writeFileSync(file, attempt.binding);
        results[attempt.name] = await outcome(attempt);
        unlinkSync(file);
      }
      console.log(JSON.stringify({ results, forwarded }));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { env: {}, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, 0, result.stderr);
    const { results, forwarded } = JSON.parse(result.stdout) as { results: Record<string, string>; forwarded: [string, string][] };
    assert.match(results.unbound ?? '', /ENOENT/u, 'no binding, no call');
    assert.equal(results.unsealed, 'offline gateway transport rejected a call without its sealed predicate');
    const expected: Record<string, string> = {};
    for (const attempt of attempts) {
      expected[attempt.name] = attempt.name.endsWith('URL') ? 'offline gateway transport rejected an unsealed target'
        : attempt.name.endsWith('key') ? 'offline gateway transport rejected provider credential digest'
        : attempt.name.endsWith('model') ? 'offline gateway transport rejected an unsealed model'
        : attempt.name.endsWith('served') ? 'forwarded'
        : 'offline gateway transport rejected inactive or repeated call';
    }
    const { unbound: _unbound, unsealed: _unsealed, ...perCall } = results;
    assert.deepEqual(perCall, expected);
    assert.deepEqual(forwarded, attempts.flatMap((attempt) => attempt.endpoint === undefined ? [] : [[attempt.endpoint, attempt.capability]]));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

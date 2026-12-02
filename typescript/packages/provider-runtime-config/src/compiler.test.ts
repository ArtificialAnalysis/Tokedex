import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { compileDirectProviderAPIs, serializeDirectProviderAPIs } from './compiler.js';
import { resolveDirectProviderAPIDeployment } from './runtime.js';
import type { DirectProviderAPIsSource } from './types.js';

const directProviderAPIsSource = JSON.parse(readFileSync(new URL('../generated/provider-runtime.v1.json', import.meta.url), 'utf8')) as DirectProviderAPIsSource;

type DeepMutable<T> = T extends readonly (infer Item)[]
  ? DeepMutable<Item>[]
  : T extends object
    ? { -readonly [Key in keyof T]: DeepMutable<T[Key]> }
    : T;

function mutableClone(): DeepMutable<DirectProviderAPIsSource> {
  return structuredClone(directProviderAPIsSource) as unknown as DeepMutable<DirectProviderAPIsSource>;
}

function apiById(
  source: DeepMutable<DirectProviderAPIsSource>,
  id: string,
): DeepMutable<DirectProviderAPIsSource>['providerApis'][number] {
  const api = source.providerApis.find((candidate) => candidate.id === id);
  assert.ok(api !== undefined);
  return api;
}


test('compiles only the reviewed direct ProviderAPI product shape', () => {
  const runtime = compileDirectProviderAPIs(directProviderAPIsSource);

  assert.deepEqual(runtime.providers.map((provider) => provider.id), ['anthropic', 'google', 'openai']);
  assert.deepEqual(runtime.providerApis.map((api) => [api.id, api.protocol]), [
    ['anthropic-messages', 'anthropic.messages'],
    ['google-generate-content', 'google.generate-content'],
    ['openai-chat-completions', 'openai.chat-completions'],
    ['openai-responses', 'openai.responses'],
  ]);
  assert.deepEqual(runtime.models.map((model) => model.id), [
    'claude-sonnet-5',
    'gemini-2.5-flash',
    'gpt-5.6-luna',
  ]);
  assert.equal(runtime.endpoints.length, 4);
  assert.equal(runtime.providerTenants.length, 3);
  assert.equal(runtime.deployments.length, 4);
  assert.ok(runtime.deployments.every((deployment) => deployment.limits.maxNativeAttempts === 1));

  const serialized = serializeDirectProviderAPIs(directProviderAPIsSource);
  for (const forbidden of [
    'connection',
    'runtimeTraits',
    'requestTransforms',
    'sourceField',
    'targetField',
    'writeMode',
    'aa-catalogue-v0',
    '@google/genai',
    '@anthropic-ai/sdk',
    'openai@',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `runtime output contains forbidden configuration term ${forbidden}`);
  }
});

test('preserves exact direct API destinations, auth styles, and native operations', () => {
  const runtime = compileDirectProviderAPIs(directProviderAPIsSource);
  const byId = new Map(runtime.providerApis.map((api) => [api.id, api]));

  assert.deepEqual(byId.get('openai-chat-completions'), {
    id: 'openai-chat-completions',
    providerId: 'openai',
    origin: 'https://api.openai.com',
    auth: { type: 'bearer', header: 'authorization' },
    protocol: 'openai.chat-completions',
    trustedAdapter: 'openai',
    requiredHeaders: {},
    operations: [
      { id: 'create', method: 'POST', pathTemplate: '/v1/chat/completions', responseMode: 'buffered' },
      { id: 'stream', method: 'POST', pathTemplate: '/v1/chat/completions', responseMode: 'streaming' },
    ],
  });
  assert.deepEqual(byId.get('openai-responses')?.operations, [
    { id: 'create', method: 'POST', pathTemplate: '/v1/responses', responseMode: 'buffered' },
    { id: 'stream', method: 'POST', pathTemplate: '/v1/responses', responseMode: 'streaming' },
  ]);
  assert.deepEqual(byId.get('anthropic-messages'), {
    id: 'anthropic-messages',
    providerId: 'anthropic',
    origin: 'https://api.anthropic.com',
    auth: { type: 'api-key', header: 'x-api-key' },
    protocol: 'anthropic.messages',
    trustedAdapter: 'anthropic',
    requiredHeaders: { 'anthropic-version': '2023-06-01' },
    operations: [
      { id: 'create', method: 'POST', pathTemplate: '/v1/messages', responseMode: 'buffered' },
      { id: 'stream', method: 'POST', pathTemplate: '/v1/messages', responseMode: 'streaming' },
    ],
  });
  assert.deepEqual(byId.get('google-generate-content')?.operations, [
    {
      id: 'generate-content',
      method: 'POST',
      pathTemplate: '/v1beta/models/{model}:generateContent',
      responseMode: 'buffered',
    },
    {
      id: 'stream-generate-content',
      method: 'POST',
      pathTemplate: '/v1beta/models/{model}:streamGenerateContent?alt=sse',
      responseMode: 'streaming',
    },
  ]);
  assert.deepEqual(runtime.providerTenants.map((tenant) => tenant.credential), [
    { source: 'environment', name: 'ANTHROPIC_API_KEY' },
    { source: 'environment', name: 'GEMINI_API_KEY' },
    { source: 'environment', name: 'OPENAI_API_KEY' },
  ]);
});


test('runtime endpoints reject obsolete endpoint-wide image permission', () => {
  for (const acceptsImageInput of [true, false, undefined, null, 'true']) {
    const source = mutableClone();
    Object.assign(source.endpoints[0]!, { acceptsImageInput });
    assert.throws(() => compileDirectProviderAPIs(source));
  }
});


test('rejects unreviewed destinations, operations, auth, and headers', () => {
  const wrongOrigin = mutableClone();
  apiById(wrongOrigin, 'openai-chat-completions').origin = 'https://proxy.example';
  assert.throws(() => compileDirectProviderAPIs(wrongOrigin), /reviewed direct Provider origin/);

  const wrongOperation = mutableClone();
  apiById(wrongOperation, 'openai-responses').operations[0]!.pathTemplate = '/v1/not-responses';
  assert.throws(() => compileDirectProviderAPIs(wrongOperation), /reviewed direct API surface/);

  const wrongAuth = mutableClone();
  apiById(wrongAuth, 'openai-chat-completions').auth = { type: 'api-key', header: 'x-api-key' };
  assert.throws(() => compileDirectProviderAPIs(wrongAuth), /reviewed direct Provider auth style/);

  const secretHeader = mutableClone();
  apiById(secretHeader, 'openai-chat-completions').requiredHeaders.authorization = 'must-not-be-portable';
  assert.throws(() => compileDirectProviderAPIs(secretHeader), /required headers do not match/);
});

test('rejects cross-Provider tenants, missing deployments, and credential literals', () => {
  const crossProvider = mutableClone();
  crossProvider.providerTenants[0]!.endpointIds = ['google-generate-content--gemini-2.5-flash'];
  assert.throws(() => compileDirectProviderAPIs(crossProvider), /another Provider/);

  const undeployed = mutableClone();
  undeployed.deployments.pop();
  assert.throws(() => compileDirectProviderAPIs(undeployed), /every Endpoint must be enabled and deployed/);

  const credentialLiteral = mutableClone() as unknown as {
    providerTenants: Array<{ credential: Record<string, unknown> }>;
  };
  credentialLiteral.providerTenants[0]!.credential.value = 'must-not-be-portable';
  assert.throws(() => compileDirectProviderAPIs(credentialLiteral), /structurally invalid/);
});

test('resolves one exact Deployment graph and rejects the wrong ProviderAPI protocol', () => {
  const runtime = compileDirectProviderAPIs(directProviderAPIsSource);
  const resolved = resolveDirectProviderAPIDeployment(
    runtime,
    'openai-chat-completions--gpt-5.6-luna--default',
    'openai.chat-completions'
  );

  assert.equal(resolved.provider.id, 'openai');
  assert.equal(resolved.providerApi.id, 'openai-chat-completions');
  assert.equal(resolved.model.id, 'gpt-5.6-luna');
  assert.equal(resolved.endpoint.providerModelId, 'gpt-5.6-luna');
  assert.equal(resolved.providerTenant.credential.name, 'OPENAI_API_KEY');
  assert.equal(resolved.deployment.limits.maxNativeAttempts, 1);

  assert.throws(
    () => resolveDirectProviderAPIDeployment(
      runtime,
      'openai-responses--gpt-5.6-luna--default',
      'openai.chat-completions'
    ),
    /expected ProviderAPI protocol/
  );
  assert.throws(
    () => resolveDirectProviderAPIDeployment(runtime, 'not-a-deployment'),
    /Deployment is not present/
  );
});

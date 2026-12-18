import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { ConfigurationError } from '@tokedex/core';
import type * as Engine from '@tokedex/engine';
import type { CompiledBindingIdentity, CompiledEnginePorts } from '@tokedex/engine';
import { VERTEX_CHAT_HOST, VERTEX_SERVICE_ACCOUNT_PROFILE } from '@tokedex/provider-configuration/vertex-hosts';
import { emptyAuthority } from './empty-authority.fixtures.js';

// The Router keeps its engine ports private and no installed row declares a
// token exchange, so this captures the ports the Router hands `createEngine`.
const captured: CompiledEnginePorts[] = [];
(globalThis as { capturedEnginePorts?: CompiledEnginePorts[] }).capturedEnginePorts = captured;
vi.mock('@tokedex/engine', async (importOriginal) => {
  const real = await importOriginal<typeof Engine>();
  const createEngine: typeof real.createEngine = (options) => {
    (globalThis as { capturedEnginePorts?: CompiledEnginePorts[] }).capturedEnginePorts!.push(options.compiled.ports);
    return real.createEngine(options);
  };
  return { ...real, createEngine };
});
const { Router } = await import('./router.js');

const REFERENCE = 'FIXTURE_SERVICE_ACCOUNT_JSON';
const OAUTH = {
  type: 'oauth2-jwt-bearer', header: 'authorization', credentialFormat: 'service-account-json.v1', tokenEndpoint: 'https://oauth2.fixture.invalid/token',
  scope: 'https://scope.fixture.invalid/auth/fixture', assertionLifetimeSeconds: 3600, refreshSkewSeconds: 300, exchangeTimeoutSeconds: 30,
} as const;

function identity(authProfile: unknown): CompiledBindingIdentity {
  return {
    tenantId: 'production',
    deployment: {
      deploymentId: 'fixture-deployment', providerId: 'fixture', providerTenantId: 'fixture-account', trustedImplementationId: 'fixture',
      credentialResolverRef: { kind: 'environment', reference: REFERENCE },
      operations: [{ operationId: 'responses', authProfileId: 'fixture.profile', authProfile }],
    },
  } as unknown as CompiledBindingIdentity;
}

test('the SDK refuses a substituted Vertex origin or profile before reading either credential', () => {
  const reads: string[] = [];
  const before = captured.length;
  new Router({ authority: emptyAuthority(), credentials: (name) => {
    reads.push(name);
    return name === VERTEX_CHAT_HOST.credential ? 'fixture-key' : undefined;
  } });
  const { authentication } = captured[before]!;
  const { tenantId, deployment } = identity(VERTEX_SERVICE_ACCOUNT_PROFILE);
  const vertex = { ...deployment, providerId: VERTEX_CHAT_HOST.providerId, trustedImplementationId: VERTEX_CHAT_HOST.implementationId,
    providerApiOrigin: VERTEX_CHAT_HOST.templates[1].origin, credentialResolverRef: { kind: 'environment' as const, reference: VERTEX_CHAT_HOST.credential } };
  reads.length = 0;
  for (const invalid of [
    { ...vertex, providerApiOrigin: 'https://unreviewed.invalid' },
    { ...vertex, operations: identity({ type: 'bearer', header: 'authorization' }).deployment.operations },
    { ...vertex, providerId: 'fixture' },
    { ...vertex, trustedImplementationId: 'fixture' },
    { ...vertex, credentialResolverRef: deployment.credentialResolverRef },
  ]) {
    const rejected = { tenantId, deployment: invalid };
    assert.equal(authentication.isReady(rejected), false);
    assert.throws(() => authentication.resolve(rejected, invalid.operations[0]!), /reviewed Vertex binding/u);
  }
  assert.equal(reads.length, 0);
  assert.equal(authentication.isReady({ tenantId, deployment: vertex }), true);
  assert.ok(reads.includes(VERTEX_CHAT_HOST.credential));
});

test('the SDK installs AWS SigV4, reading only the companions its reviewed profile names', async () => {
  const sigv4 = { type: 'aws-sigv4', service: 'fixture-service', accessKeyIdReference: 'FIXTURE_AWS_KEY_ID', sessionTokenReference: 'FIXTURE_AWS_TOKEN' } as const;
  const env: Record<string, string | undefined> = { [REFERENCE]: 'fixture-secret-value', FIXTURE_AWS_KEY_ID: 'AKIDEXAMPLE', AWS_ACCESS_KEY_ID: 'ambient-id', AWS_SESSION_TOKEN: 'ambient-token' };
  const reads: string[] = [];
  const before = captured.length;
  new Router({ authority: emptyAuthority(), now: () => Date.UTC(2026, 0, 2, 3, 4, 5), credentials: (name) => { reads.push(name); return env[name]; } });
  const ports = captured[before]!;
  const signed = identity(sigv4);
  assert.equal(ports.authentication.isReady(signed), true);
  const request = { method: 'POST', url: 'https://fixture-service.eu-west-1.amazonaws.com/v1/invoke', body: '{}', headers: {} };
  const context = { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
  const headers = await ports.authentication.resolve(signed, signed.deployment.operations[0]!)(request, context);
  assert.match(headers['authorization']!, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/eu-west-1\/fixture-service\/aws4_request, SignedHeaders=host;x-amz-date, /u);
  assert.equal(headers['x-amz-security-token'], undefined, 'an unset session token is never filled from the ambient AWS name');
  assert.ok(!reads.some((name) => name.startsWith('AWS_')), 'the ambient AWS names are never read');
  const ambient = { ...signed, deployment: { ...signed.deployment, credentialResolverRef: { kind: 'environment', reference: 'AWS_SECRET_ACCESS_KEY' } } } as unknown as CompiledBindingIdentity;
  env['AWS_SECRET_ACCESS_KEY'] = 'ambient-secret';
  assert.equal(ports.authentication.isReady(ambient), false, 'a signing secret is never the ambient AWS name');
  assert.throws(() => ports.authentication.resolve(ambient, ambient.deployment.operations[0]!), ConfigurationError);
  env['FIXTURE_AWS_KEY_ID'] = undefined;
  assert.equal(ports.authentication.isReady(signed), false, 'a missing access key id makes the deployment unready');
});

test('the SDK serves a SigV4 profile with its Bedrock API key alone, prefers the key pair when both are set, and is unready with neither', async () => {
  const dual = { type: 'aws-sigv4', service: 'fixture-service', accessKeyIdReference: 'FIXTURE_AWS_KEY_ID', bearerTokenReference: 'FIXTURE_BEDROCK_API_KEY' } as const;
  // Invented values; AWS's own variable is set too, and must never be read.
  const env: Record<string, string | undefined> = { FIXTURE_BEDROCK_API_KEY: 'fixture-bedrock-api-key', AWS_BEARER_TOKEN_BEDROCK: 'ambient-bedrock-api-key' };
  const reads: string[] = [];
  const before = captured.length;
  new Router({ authority: emptyAuthority(), now: () => Date.UTC(2026, 0, 2, 3, 4, 5), credentials: (name) => { reads.push(name); return env[name]; } });
  const ports = captured[before]!;
  const binding = identity(dual);
  const request = { method: 'POST', url: 'https://fixture-service.eu-west-1.amazonaws.com/v1/invoke', body: '{}', headers: {} };
  const context = { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
  const authorize = () => ports.authentication.resolve(binding, binding.deployment.operations[0]!)(request, context);
  assert.equal(ports.authentication.isReady(binding), true, 'the API key alone makes the deployment ready');
  const bearer = await authorize();
  assert.equal(bearer['authorization'], 'Bearer fixture-bedrock-api-key');
  assert.deepEqual(Object.keys(bearer).filter((name) => name.toLowerCase().startsWith('x-amz-')), []);
  env[REFERENCE] = 'fixture-secret-value';
  env['FIXTURE_AWS_KEY_ID'] = 'AKIDEXAMPLE';
  assert.match((await authorize())['authorization']!, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//u);
  env[REFERENCE] = undefined;
  env['FIXTURE_AWS_KEY_ID'] = undefined;
  env['FIXTURE_BEDROCK_API_KEY'] = undefined;
  assert.equal(ports.authentication.isReady(binding), false, 'neither the key pair nor the API key leaves the deployment unready');
  await assert.rejects(authorize(), ConfigurationError);
  assert.ok(!reads.includes('AWS_BEARER_TOKEN_BEDROCK'), 'AWS\'s own variable is never read');
});

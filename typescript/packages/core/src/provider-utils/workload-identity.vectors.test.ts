import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import type { WorkloadIdentityScript } from './workload-identity.fixtures.js';
import { RouterError } from '@tokedex/core';
import { createRequestAuthorizerRegistry, createWorkloadIdentityMinter, parseWorkloadIdentityPrincipal, requestAuthorization, type WorkloadIdentityExchange, type WorkloadIdentityProfile } from '@tokedex/core/provider-utils';

// The shared vector every SDK runs; see its note.
const VECTOR = JSON.parse(readFileSync(new URL('../../../../../conformance/vectors/workload-identity/minting.json', import.meta.url), 'utf8')) as {
  readonly bindings: Readonly<Record<string, WorkloadIdentityProfile & { readonly providerId: string; readonly origin: string }>>;
  readonly principals: readonly { readonly name: string; readonly exchange: WorkloadIdentityExchange; readonly text: string; readonly expected: { readonly source: string; readonly ids: Record<string, string> } | { readonly refused: string } }[];
  readonly scripts: readonly WorkloadIdentityScript[];
};

for (const { name, exchange, text, expected } of VECTOR.principals) {
  test(`workload identity principal: ${name}`, () => {
    const { principal, refused } = parseWorkloadIdentityPrincipal(exchange, text);
    if ('refused' in expected) assert.deepEqual({ principal, refused }, { principal: undefined, refused: expected.refused });
    else assert.deepEqual({ principal, refused }, { principal: { exchange, ...expected }, refused: undefined });
  });
}

for (const script of VECTOR.scripts) {
  test(`workload identity script: ${script.name}`, async () => {
    const binding = VECTOR.bindings[script.binding]!;
    const { providerId: _providerId, origin: _origin, ...profile } = binding;
    const clock = { now: script.startMs };
    let token = '';
    let step: (typeof script.steps)[number] = script.steps[0]!;
    let count = 0;
    const accepted = new Set<string>();
    let exchanged: { headers: Record<string, string>; body: unknown } | null = null;
    const posts: unknown[] = [];
    const issuer: typeof fetch = async (url, init) => {
      assert.equal(init?.method, 'POST');
      count++;
      const headers = Object.fromEntries(new Headers(init?.headers));
      const body = (headers['content-type'] === 'application/x-www-form-urlencoded'
        ? Object.fromEntries(new URLSearchParams(String(init?.body))) : JSON.parse(String(init?.body))) as Record<string, unknown>;
      if (step.posts !== undefined) {
        const reply = step.posts[posts.length]!;
        posts.push({ url: String(url), headers, body });
        return new Response(reply.issuerBody, { status: reply.issuerStatus });
      }
      assert.equal(String(url), script.tokenUrl);
      assert.equal(exchanged, null, 'one exchange per step');
      exchanged = { headers, body };
      const assertion = String(body['subject_token'] ?? body['assertion'] ?? body['client_assertion']);
      if (step.issuerFailure === 'network') throw new TypeError('connection reset');
      if (step.issuerStatus !== undefined) return new Response(step.issuerBody ?? '{"error":"fixture"}', { status: step.issuerStatus, headers: { 'content-type': 'application/json' } });
      if (script.singleUse && accepted.has(assertion)) return new Response('{"error":"fixture"}', { status: 401 });
      accepted.add(assertion);
      return Response.json({ access_token: `${script.tokenPrefix}${count}`, token_type: 'Bearer', expires_in: script.expiresIn,
        ...(binding.exchange === 'openai-token-exchange' ? { expires_at: Math.floor(clock.now / 1000) + script.expiresIn } : {}) });
    };
    const start = () => {
      const minter = createWorkloadIdentityMinter({ fetch: issuer, now: () => clock.now, sources: { bound: (source, name) => source === 'pod' && name === binding.reference, read: async () => { clock.now += step.readMs ?? 0; return token; } } });
      return { minter, registry: createRequestAuthorizerRegistry({ kinds: ['static-header', 'oauth2-jwt-bearer', 'aws-sigv4'], fetch: issuer, now: () => clock.now, workloadIdentity: minter }) };
    };
    let process = start();
    for (const [index, current] of script.steps.entries()) {
      step = current;
      clock.now += step.advanceMs;
      if (step.token !== undefined) token = step.token;
      if (step.restart === true) process = start();
      exchanged = null;
      posts.length = 0;
      const authorize = process.registry.authorizer(script.profile, { tenantId: 'tenant', providerTenantId: 'default', reference: 'KEY' }, {
        candidateId: 'KEY', read: () => { throw new Error('unset'); }, readIfSet: () => undefined, readCompanion: (name) => name === binding.reference ? script.principal : undefined,
      }, profile);
      const result = requestAuthorization(authorize, script.origin).headers({ method: 'POST', url: `${script.origin}/v1/fixture`, headers: script.requestHeaders, body: '{}' }, new AbortController().signal);
      if (step.refused === undefined) assert.deepEqual(await result, step.sent, `step ${index}`);
      else {
        const subkind = { malformed: 'ServerError', 'credential-fault': 'Authentication', 'service-unavailable': 'ServiceUnavailable', 'rate-limit': 'RateLimit' }[step.refused];
        await assert.rejects(result, (error) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.subkind === subkind
          && ((error.data as { credentialFault?: boolean }).credentialFault === true) === (step.refused === 'credential-fault'), `step ${index}`);
      }
      await process.minter.settled();
      assert.deepEqual(posts, (step.posts ?? []).map(({ url, headers, body }) => ({ url, headers, body })), 'ordered exchanges');
      assert.deepEqual(exchanged, step.exchange, `step ${index} exchange`);
    }
  });
}

test('regional STS sessions stay separate and oversized XML cannot replace a session', async () => {
  const script = VECTOR.scripts.find(({ binding }) => binding === 'amazon-bedrock.converse')!;
  const profile = VECTOR.bindings[script.binding]!;
  assert.ok(profile.exchange === 'aws-web-identity');
  const first = script.steps[0]!;
  const xml = first.posts![0]!.issuerBody;
  const exchanges: string[] = [];
  const minter = createWorkloadIdentityMinter({
    sources: { bound: () => true, read: async () => first.token! }, now: () => script.startMs,
    fetch: async (url) => {
      exchanges.push(String(url));
      return new Response(exchanges.length === 3 ? xml + ' '.repeat(65536) : xml.replace('FIXTURE1', 'FIXTURE' + exchanges.length));
    },
  });
  const scope = { tenantId: 'tenant', providerTenantId: 'default', reference: 'KEY' };
  const session = (region: string) => minter.aws(profile, region, scope, 'KEY', script.principal,
    { signal: new AbortController().signal, registerSensitiveValues: () => undefined });
  assert.equal((await session('us-east-1')).accessKeyId, 'FIXTURE1');
  assert.equal((await session('us-west-2')).accessKeyId, 'FIXTURE2');
  await assert.rejects(session('eu-west-1'), /malformed response/u);
  assert.equal((await session('us-east-1')).accessKeyId, 'FIXTURE1');
  assert.deepEqual(exchanges, ['https://sts.us-east-1.amazonaws.com/', 'https://sts.us-west-2.amazonaws.com/', 'https://sts.eu-west-1.amazonaws.com/']);
});

test('a regional STS answer at the mint deadline is never used or cached', async () => {
  const script = VECTOR.scripts.find(({ binding }) => binding === 'amazon-bedrock.converse')!;
  const profile = VECTOR.bindings[script.binding]!;
  assert.ok(profile.exchange === 'aws-web-identity');
  const first = script.steps[0]!;
  let now = script.startMs;
  let exchanges = 0;
  const minter = createWorkloadIdentityMinter({
    sources: { bound: () => true, read: async () => first.token! }, now: () => now,
    fetch: async () => {
      exchanges++;
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(first.posts![0]!.issuerBody)); },
        pull(controller) { now += 30_000; controller.close(); },
      }));
    },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(minter.aws(profile, 'us-east-1', { tenantId: 'tenant', providerTenantId: 'default', reference: 'KEY' }, 'KEY', script.principal,
      { signal: new AbortController().signal, registerSensitiveValues: () => undefined }), { reason: 'timeout' });
  }
  assert.equal(exchanges, 2);
});

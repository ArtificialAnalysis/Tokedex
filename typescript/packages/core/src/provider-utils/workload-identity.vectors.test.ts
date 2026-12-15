import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { RouterError } from '@tokedex/core';
import { createRequestAuthorizerRegistry, createWorkloadIdentityMinter, parseWorkloadIdentityPrincipal, requestAuthorization, type WorkloadIdentityExchange, type WorkloadIdentityProfile } from '@tokedex/core/provider-utils';

// The shared vector every SDK runs; see its note.
const VECTOR = JSON.parse(readFileSync(new URL('../../../../../conformance/vectors/workload-identity/minting.json', import.meta.url), 'utf8')) as {
  readonly bindings: Readonly<Record<string, WorkloadIdentityProfile & { readonly providerId: string; readonly origin: string }>>;
  readonly principals: readonly { readonly name: string; readonly exchange: WorkloadIdentityExchange; readonly text: string; readonly expected: { readonly source: string; readonly ids: Record<string, string> } | { readonly refused: string } }[];
  readonly scripts: readonly {
    readonly name: string; readonly binding: string; readonly origin: string; readonly tokenUrl: string; readonly singleUse: boolean; readonly profile: { readonly type: 'bearer' | 'api-key'; readonly header: string }; readonly principal: string;
    readonly startMs: number; readonly tokenPrefix: string; readonly expiresIn: number; readonly requestHeaders: Readonly<Record<string, string>>;
    readonly steps: readonly {
      readonly advanceMs: number; readonly token?: string; readonly restart?: boolean; readonly issuerStatus?: number; readonly issuerBody?: string; readonly issuerFailure?: 'network'; readonly readMs?: number;
      readonly exchange: { readonly headers: Record<string, string>; readonly body: unknown } | null;
      readonly sent?: Readonly<Record<string, string>>; readonly refused?: 'credential-fault' | 'service-unavailable' | 'rate-limit';
    }[];
  }[];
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
    const issuer: typeof fetch = async (url, init) => {
      assert.equal(String(url), script.tokenUrl);
      count++;
      const headers = Object.fromEntries(new Headers(init?.headers));
      const body = (headers['content-type'] === 'application/x-www-form-urlencoded'
        ? Object.fromEntries(new URLSearchParams(String(init?.body))) : JSON.parse(String(init?.body))) as Record<string, unknown>;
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
      return { minter, registry: createRequestAuthorizerRegistry({ kinds: ['static-header'], fetch: issuer, now: () => clock.now, workloadIdentity: minter }) };
    };
    let process = start();
    for (const [index, current] of script.steps.entries()) {
      step = current;
      clock.now += step.advanceMs;
      if (step.token !== undefined) token = step.token;
      if (step.restart === true) process = start();
      exchanged = null;
      const authorize = process.registry.authorizer(script.profile, { tenantId: 'tenant', providerTenantId: 'default', reference: 'KEY' }, {
        candidateId: 'KEY', read: () => { throw new Error('unset'); }, readIfSet: () => undefined, readCompanion: (name) => name === binding.reference ? script.principal : undefined,
      }, profile);
      const result = requestAuthorization(authorize, script.origin).headers({ method: 'POST', url: `${script.origin}/v1/fixture`, headers: script.requestHeaders, body: '{}' }, new AbortController().signal);
      if (step.refused === undefined) assert.deepEqual(await result, step.sent, `step ${index}`);
      else {
        const subkind = { 'credential-fault': 'Authentication', 'service-unavailable': 'ServiceUnavailable', 'rate-limit': 'RateLimit' }[step.refused];
        await assert.rejects(result, (error) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.subkind === subkind
          && ((error.data as { credentialFault?: boolean }).credentialFault === true) === (step.refused === 'credential-fault'), `step ${index}`);
      }
      await process.minter.settled();
      assert.deepEqual(exchanged, step.exchange, `step ${index} exchange`);
    }
  });
}

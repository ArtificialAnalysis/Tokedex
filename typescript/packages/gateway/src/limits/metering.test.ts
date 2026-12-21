// What each request is charged, and what the gate refuses before dispatch: a
// cancelled stream is charged an estimate, its max_tokens or else what its
// deployment can produce, a failover's refused attempt nothing, an unknown
// price is refused under a budget that says so, rate limits count
// `count_tokens` but not `/v1/models`, and a span's cost comes from the same
// pricing the ledger charges with.

import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'vitest';
import { MASTER } from '../access/access.fixtures.js';
import { NANO_USD_PER_USD } from '../access/contract/index.js';
import { GatewayError } from '@tokedex/engine';
import { trustedChatPathPrefix } from '@tokedex/provider-runtime-assets/trusted-composition';
import { defaultTestAuthority, resealedTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { CatalogueArtifactSchema, TenantConfigurationSchema, sealArtifact, streamCancellationTransportDigest, validateModelMetadataArtifact, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { compilePriceCard, type PriceCardInput } from '@tokedex/provider-configuration/pricing';
import { flatEndpoint, installedMetadataWith, scheduledMetadata, type FixtureScheduleEntry } from '../pricing/catalogue-prices.fixtures.js';
import { priceKeyId, type DeploymentPriceInput, type PriceSnapshot } from '../pricing/pricer.js';
import type { Pricer, ResolvedPrice } from '../pricing/types.js';
import { createObservabilityRecorder, type GatewayObservability } from '../observability/observability-recorder.js';
import type { OtelExportRecord, OtelGatewayRequestOutcome } from '../observability/otel.js';
import { MASTER_KEY, OWNER, mintPlaygroundKey, largestOutputCeiling, limitsHarness, limitsModel, raisedOutputCeilingAuthority, outputCeilingModels, pricedModelOn, tieredPriceModels, upstreamAnswer, type LimitsHarness } from './limits.fixtures.js';
import { requestedMaxOutputTokens } from './port.js';
import { DEFAULT_UNREPORTED_OUTPUT_TOKENS } from './meter.js';
import { EMPTY_LIMITS } from './snapshot.js';
import { ENV, T0 } from './limits.fixtures.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';

const DOLLAR = '1000000';
const usd = (value: number) => Math.round(value * NANO_USD_PER_USD);
const encoder = new TextEncoder();

/** An SSE answer whose first frame arrives at once and whose rest never does, until the stream is cancelled. */
function heldStream(first: string): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return new Promise(() => undefined);
      sent = true;
      controller.enqueue(encoder.encode(first));
      return undefined;
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

const GOOGLE_CHUNK = `data: ${JSON.stringify({ responseId: 'g1', modelVersion: 'synthetic-model-version', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hello world!' }] } }] })}\n\n`;

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

async function drained(response: Promise<Response>): Promise<Response> {
  const answered = await response;
  await answered.clone().arrayBuffer();
  return answered;
}

const wire = 'google';

function streamCancellationAuthority(scope: 'verified' | 'speed-only' | 'other-operation' | 'other-native' | 'other-wire' | 'other-model' | 'other-origin' | 'other-tenant' | 'other-transport' | 'wire-override' | 'no-speed' | 'mixed-speeds' | 'missing-variant-speed') {
  const base = defaultTestAuthority();
  const authoring = base.authoring;
  const compiled = base.authority.input as CompiledProviderConfiguration;
  const { model } = limitsModel(base);
  const group = compiled.deploymentGroups.find((entry) => entry.publicModelId === model && entry.clientDialectId === 'google.generate-content')!;
  const deployment = compiled.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0])!;
  const operation = deployment.operations.find((entry) => entry.operationId === singleWireOperation(group).operationId)!;
  const catalogue = CatalogueArtifactSchema.parse(authoring.catalogue);
  const tenant = TenantConfigurationSchema.parse(authoring.tenantConfiguration);
  const endpoint = catalogue.endpoints.find((entry) => entry.endpointId === deployment.endpointId)!;
  const providerApi = catalogue.providerApis.find((entry) => entry.providerApiId === deployment.providerApiId)!;
  const providerTenant = tenant.providerTenants.find((entry) => entry.providerTenantId === deployment.providerTenantId)!;
  const evidence = {
    operationId: scope === 'other-operation' ? 'other.operation' : operation.operationId,
    nativeOperationId: scope === 'other-native' ? 'other.native.operation' : operation.nativeOperationId,
    providerDialectId: scope === 'other-wire' ? 'other.wire' : operation.providerDialectId,
    wireModelId: scope === 'other-model' ? 'another-model' : deployment.upstreamModelId,
    origin: scope === 'other-origin' ? 'https://other.example' : providerApi.origin,
    providerTenantId: scope === 'other-tenant' ? 'other-tenant' : providerTenant.providerTenantId,
    transportDigest: scope === 'other-transport' ? `sha256:${'0'.repeat(64)}` : streamCancellationTransportDigest(providerApi, endpoint, providerTenant, operation),
    serviceTier: 'default', stopBoundMs: 750,
    evidence: { documentation: 'https://example.test/stream-review', reviewedAt: '2026-12-04', method: 'Synthetic stop observation.' },
  } as const;
  const metadata = validateModelMetadataArtifact(authoring.modelMetadata);
  const mixed = scope === 'mixed-speeds' || scope === 'missing-variant-speed';
  const secondVariant = { variantId: 'fixture-faster', displayName: 'Faster fixture variant', reasoning: 'disabled' } as const;
  const { contentDigest: _catalogueDigest, revision: _catalogueRevision, ...catalogueBody } = catalogue;
  const { contentDigest: _metadataDigest, revision: _metadataRevision, ...metadataBody } = metadata;
  const { contentDigest: _tenantDigest, revision: _tenantRevision, ...tenantBody } = tenant;
  const installed = testAuthorityOver({
    ...authoring,
    catalogue: scope === 'speed-only' ? catalogue : sealArtifact('catalogue.v1', { ...catalogueBody,
      endpoints: catalogue.endpoints.map((entry) => entry !== endpoint ? entry : {
        ...entry, streamCancellation: [evidence], ...(mixed ? { variants: [...entry.variants ?? [], secondVariant] } : {}),
      }),
    }),
    tenantConfiguration: scope !== 'wire-override' ? tenant : sealArtifact('tenant-configuration.v1', { ...tenantBody,
      providerTenants: tenant.providerTenants.map((entry) => entry !== providerTenant ? entry : {
        ...entry, modelOverrides: { ...entry.modelOverrides, [endpoint.modelId]: 'overridden-wire-model' },
      }),
    }),
    modelMetadata: scope === 'no-speed' ? metadata : sealArtifact('model-metadata.v3', { ...metadataBody, models: metadata.models.map((entry) => entry.modelId !== deployment.modelId ? entry : {
      ...entry, variants: [
        ...entry.variants.map((variant) => ({ ...variant, outputTokensPerSecond: 200 })),
        ...(mixed ? [{ ...entry.variants[0]!, variantId: secondVariant.variantId,
          ...(scope === 'mixed-speeds' ? { outputTokensPerSecond: 300 } : {}) }] : []),
      ].sort((left, right) => left.variantId < right.variantId ? -1 : left.variantId > right.variantId ? 1 : 0),
    }) }),
  });
  const effective = (installed.authority.input as CompiledProviderConfiguration).deployments.find((entry) => entry.deploymentId === deployment.deploymentId)!;
  return { installed, effective, operationId: operation.operationId };
}

/** A recorder that keeps each call's terminal, and the cost on it in nano-USD. */
function spanCosts() {
  const calls: OtelExportRecord[] = [];
  const observability = createObservabilityRecorder({ otelDrains: [{ name: 'capture', export: (_payload, call) => { if (call !== undefined) calls.push(call); } }] });
  return {
    observability,
    endedAt: () => calls.flatMap((call) => ('terminal' in call ? [call.terminal.endedAt] : [])),
    nano: () => calls.flatMap((call) => ('terminal' in call ? [call.terminal as { readonly costUsd?: number }] : [])).map((terminal) => (terminal.costUsd === undefined ? undefined : Math.round(terminal.costUsd * 1_000_000_000))),
  };
}

/** An upstream call held until `release`; `reached` resolves once the gateway has made it. */
function heldCall() {
  let release!: () => void;
  let arrive!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  return { reached, release, hold: async (): Promise<void> => { arrive(); await released; } };
}

describe('metering', () => {
  it('prices a Messages stream that breaks after final upstream usage and before message_stop', async () => {
    const { model, provider, upstream } = pricedModelOn('anthropic.messages', 'anthropic.messages');
    const harness = await limitsHarness();
    await harness.price(DOLLAR, { provider, model: upstream });
    const { token } = await harness.key();
    const frames = [
      { type: 'message_start', message: { id: 'msg_empty', type: 'message', role: 'assistant', model: upstream, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 17 } },
    ];
    harness.upstream.answer = () => new Response(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

    const response = await drained(harness.request('messages', token, { model, stream: true, max_tokens: 32 }));
    assert.equal(response.status, 200);
    assert.deepEqual((await harness.settlements()).map((entry) => [entry.pricing, entry.usage]), [['priced', { inputTokens: 7, outputTokens: 17 }]]);
    assert.equal(harness.gate.inFlight(), 0);
  });

  it('charges a stream cancelled before its usage frame an estimate, never nothing', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    harness.upstream.answer = () => heldStream(GOOGLE_CHUNK);
    const response = await harness.request(wire, token, { stream: true });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).done, false);
    await reader.cancel();
    await settle();
    const [settled] = await harness.settlements();
    assert.equal(settled?.pricing, 'estimated');
    // Visible UTF-8 bytes are a floor for the estimate when usage never arrives.
    assert.ok((settled?.usage?.outputTokens ?? 0) >= 12, JSON.stringify(settled?.usage));
    assert.ok((settled?.usage?.inputTokens ?? 0) > 0);
    assert.equal(settled?.costNanoUsd, usd((settled!.usage!.inputTokens ?? 0) + (settled!.usage!.outputTokens ?? 0)));
    assert.equal(harness.ledger.spent({ kind: 'key', id: keyId }, 'total', harness.now), settled?.costNanoUsd);
    assert.equal(harness.gate.inFlight(), 0, 'the cancelled request released its slot');
  });

  it.each(['other-operation', 'other-native', 'other-wire', 'other-model', 'other-origin', 'other-tenant', 'other-transport', 'wire-override'] as const)(
    'leaves cancellation eligibility absent when the evidence names %s', (scope) => {
      const { effective, operationId } = streamCancellationAuthority(scope);
      assert.equal(effective.operations.find((operation) => operation.operationId === operationId)?.streamCancellation, undefined);
    });

  it('uses the highest reachable output speed only when all reachable variants have measurements', () => {
    const measured = streamCancellationAuthority('mixed-speeds').effective;
    assert.equal(measured.outputTokensPerSecond, 300);
    const incomplete = streamCancellationAuthority('missing-variant-speed').effective;
    assert.equal(incomplete.outputTokensPerSecond, undefined);
  });

  it.each(['verified', 'sealed-credential', 'no-speed', 'speed-only'] as const)('settles a cancelled stream with %s cancellation inputs', async (scope) => {
    const { installed, effective, operationId } = streamCancellationAuthority(scope === 'sealed-credential' ? 'verified' : scope);
    assert.equal(effective.outputTokensPerSecond, scope === 'no-speed' ? undefined : 200);
    assert.equal(effective.operations.find((operation) => operation.operationId === operationId)?.streamCancellation?.stopBoundMs,
      scope === 'speed-only' ? undefined : 750);
    const credentialName = effective.credentialResolverRef.reference;
    const harness = await limitsHarness({
      installed, baseEnv: { ...ENV, [credentialName]: 'synthetic-ambient' },
      ...(scope === 'sealed-credential' ? { sealedCredential: { name: credentialName, value: 'synthetic-sealed' } } : {}),
      given: ({ access, limits }) => ({ access, limits: {
        ...limits,
        admit(auth, options) {
          const admission = limits.admit(auth, options);
          return { ...admission, observer(plan) {
            const clock = plan?.streamClock;
            return admission.observer(clock === undefined ? plan : { ...plan, streamClock: {
              ...clock, now: () => 0, cutAt: () => clock.cutAt() === undefined ? undefined : 1_000,
            } });
          } };
        },
      } }),
    });
    await harness.price(DOLLAR);
    const { token } = await harness.key();
    let signedKey: string | null = null;
    harness.upstream.answer = (_url, _calls, request) => {
      signedKey = request.headers.get('x-goog-api-key');
      return heldStream(GOOGLE_CHUNK);
    };
    const response = await harness.request(wire, token, { stream: true, generationConfig: { maxOutputTokens: 4_096 } });
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).done, false);
    await reader.cancel();
    await settle();
    assert.equal(signedKey, scope === 'sealed-credential' ? 'synthetic-sealed' : 'synthetic-ambient');
    const [settled] = await harness.settlements();
    assert.deepEqual([settled?.kind, settled?.pricing], ['attempt', 'estimated']);
    // Twelve relayed bytes and 1.75 seconds at four times the 200 tok/s output speed.
    assert.equal(settled?.usage?.outputTokens, scope === 'verified' ? 1_412 : 4_096);
    assert.equal(settled?.costNanoUsd, usd((settled!.usage!.inputTokens ?? 0) + (settled!.usage!.outputTokens ?? 0)));
    assert.equal(harness.gate.inFlight(), 0);
  });

  it('settles an abandoned input-heavy request from its bytes without claiming reported usage', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { token } = await harness.key();
    harness.upstream.answer = () => heldStream(GOOGLE_CHUNK);
    const contents = [{ role: 'user', parts: [{ text: 'qjxz'.repeat(1_000) }] }];
    const response = await harness.request(wire, token, { stream: true, contents });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).done, false);
    await reader.cancel();
    await settle();
    const settlements = await harness.settlements();
    assert.equal(settlements.length, 1);
    assert.equal(settlements[0]?.pricing, 'estimated');
    assert.ok((settlements[0]?.usage?.inputTokens ?? 0) >= encoder.encode(JSON.stringify({ contents })).byteLength);
    assert.equal(harness.gate.inFlight(), 0);
  });

  it('charges an abandoned call that names no output limit what its deployment declares it produces, and the catalogue\'s largest ceiling where it declares none', async () => {
    const { declared, undeclared } = outputCeilingModels();
    // The test catalogue as it is, and with its largest ceiling raised on a deployment neither model uses: the bound follows it.
    const { raised, raisedId } = raisedOutputCeilingAuthority();
    // Served narrowed by an admin edit that drops the raised deployment: the charge stays at the installed largest.
    const narrowed = resealedTestAuthority((tenant) => {
      const narrowedGroups = tenant.deploymentGroups.map((group) => ({ ...group, deploymentIds: group.deploymentIds.filter((id) => id !== raisedId) }));
      const dropped = new Set(narrowedGroups.filter((group) => group.deploymentIds.length === 0).map((group) => group.groupId));
      return {
        ...tenant,
        deployments: tenant.deployments.filter((deployment) => deployment.deploymentId !== raisedId),
        deploymentGroups: narrowedGroups.filter((group) => group.deploymentIds.length > 0),
        modelGroups: tenant.modelGroups?.filter((modelGroup) => modelGroup.models.every((member) => member.deploymentGroups.every((group) => !dropped.has(group.groupId)))),
      };
    });
    assert.ok(largestOutputCeiling(narrowed) < largestOutputCeiling(raised), 'sanity: the served set no longer declares the installed largest');
    for (const [installed, served, model, bound] of [
      [defaultTestAuthority(), undefined, declared.model, declared.ceiling],
      [defaultTestAuthority(), undefined, undeclared, largestOutputCeiling()],
      [raised, undefined, undeclared, largestOutputCeiling(raised)],
      [raised, narrowed, undeclared, largestOutputCeiling(raised)],
      // And the other way: a served ceiling above the installed one still raises the charge.
      [defaultTestAuthority(), raised, undeclared, largestOutputCeiling(raised)],
    ] as const) {
      const harness = await limitsHarness({ installed, ...(served === undefined ? {} : { served }) });
      await harness.price(DOLLAR);
      const { token } = await harness.key();
      let sent: unknown;
      harness.upstream.answer = (_url, _call, request) => {
        sent = request.body;
        return new Promise<Response>((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      };
      const client = new AbortController();
      const pending = Promise.resolve(harness.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
        signal: client.signal,
      })).then((response) => response.arrayBuffer(), () => undefined);
      for (let waited = 0; harness.upstream.calls === 0 && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
      client.abort();
      await pending;
      await settle();
      const settled = await harness.settlements();
      assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage?.outputTokens]), [['estimated', bound]], model);
      // An Anthropic upstream must be told a limit, so it was allowed exactly the ceiling charged.
      assert.equal(requestedMaxOutputTokens(sent), model === undeclared ? undefined : bound, model);
    }
  });

  it('charges an abandoned custom-model call that names no output limit the installed authority\'s largest ceiling, and the policy bound below it', async () => {
    // A custom-model upstream that answers nothing until its caller goes away.
    const held = new Set<ServerResponse>();
    const upstream = createServer((request, response) => {
      request.resume();
      held.add(response);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const port = (upstream.address() as AddressInfo).port;
    try {
      for (const [installed, bound] of [
        [defaultTestAuthority(), Math.max(largestOutputCeiling(), DEFAULT_UNREPORTED_OUTPUT_TOKENS)],
        [raisedOutputCeilingAuthority().raised, largestOutputCeiling() + 1_000],
      ] as const) {
        assert.ok(bound >= DEFAULT_UNREPORTED_OUTPUT_TOKENS);
        const harness = await limitsHarness({
          installed,
          customModels: [{ publicModelId: 'custom-held', protocol: 'openai.chat-completions', baseUrl: `http://custom-upstream.test:${port}`, upstreamModelId: 'held', listed: true }],
          operatorResolve: (_hostname, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]),
        });
        // A custom model is reached only by a key that names it.
        const { token } = await harness.key({ allowedModels: ['custom-held'] });
        const before = held.size;
        const client = new AbortController();
        const pending = Promise.resolve(harness.app.request('/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'custom-held', messages: [{ role: 'user', content: 'hi' }] }),
          signal: client.signal,
        })).then((response) => response.arrayBuffer(), () => undefined);
        for (let waited = 0; held.size === before && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(held.size, before + 1, 'sanity: the custom model\'s upstream was called');
        client.abort();
        await pending;
        await settle();
        const settled = await harness.settlements();
        assert.deepEqual(settled.map((entry) => entry.usage?.outputTokens), [bound], String(bound));
      }
    } finally {
      for (const response of held) response.destroy();
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it('charges an abandoned call with an unknown deployment maximum the max_tokens it sent upstream', async () => {
    const { undeclared } = outputCeilingModels();
    const stated = largestOutputCeiling() * 2;
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    let sent: unknown;
    harness.upstream.answer = (_url, _call, request) => {
      sent = request.body;
      return new Promise<Response>((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    };
    const client = new AbortController();
    const pending = Promise.resolve(harness.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: undeclared, max_tokens: stated, messages: [{ role: 'user', content: 'hi' }] }),
      signal: client.signal,
    })).then((response) => response.arrayBuffer(), () => undefined);
    for (let waited = 0; harness.upstream.calls === 0 && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    client.abort();
    await pending;
    await settle();
    assert.equal(requestedMaxOutputTokens(sent), stated, 'sanity: the upstream was allowed what the request stated');
    const settled = await harness.settlements();
    assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage?.outputTokens]), [['estimated', stated]]);
    assert.ok(settled[0]!.costNanoUsd > 0);
    assert.equal(harness.ledger.spent({ kind: 'key', id: keyId }, 'total', harness.now), settled[0]!.costNanoUsd);
  });

  it('refuses a stated maximum above every known member maximum locally without upstream work or a charge', async () => {
    const { declared } = outputCeilingModels();
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    const response = await drained(harness.request('chat', token, { model: declared.model, max_tokens: declared.ceiling + 1 }));
    assert.equal(response.status, 422, await response.clone().text());
    assert.equal(harness.upstream.calls, 0);
    assert.deepEqual(await harness.settlements(), []);
    assert.equal(harness.ledger.spent({ kind: 'key', id: keyId }, 'total', harness.now), 0);
    assert.equal(harness.gate.inFlight(), 0);
  });

  it('refuses before dispatch a request whose max_tokens alone could not fit what is left', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(10) });
    const body = { generationConfig: { maxOutputTokens: 11 } };
    const refused = await drained(harness.request(wire, token, body));
    assert.equal(refused.status, 402);
    assert.match(await refused.text(), /lower max_tokens/);
    assert.equal(harness.upstream.calls, 0);
    assert.equal((await drained(harness.request(wire, token, { generationConfig: { maxOutputTokens: 10 } }))).status, 200);
  });

  it('gives a request the pre-check refuses its rate token back', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key({ limits: { rpm: 1 } });
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(10) });
    assert.equal((await drained(harness.request(wire, token, { generationConfig: { maxOutputTokens: 11 } }))).status, 402);
    assert.equal((await drained(harness.request(wire, token, { generationConfig: { maxOutputTokens: 10 } }))).status, 200, 'the one request a minute is still there');
    assert.equal((await drained(harness.request(wire, token, { generationConfig: { maxOutputTokens: 10 } }))).status, 429);
  });


  it('limits requests per minute, answering 429 with when to retry, and never counts discovery', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { token } = await harness.key({ limits: { rpm: 2 } });
    const first = await drained(harness.request(wire, token));
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-tokedex-ratelimit-limit'), '2');
    assert.equal(first.headers.get('x-tokedex-ratelimit-remaining'), '1');
    for (let listing = 0; listing < 5; listing += 1) {
      assert.equal((await drained(Promise.resolve(harness.app.request('/v1/models', { headers: { authorization: `Bearer ${token}` } })))).status, 200);
    }
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    const limited = await drained(harness.request(wire, token));
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '30');
    assert.equal(limited.headers.get('retry-after-ms'), '30000');
    harness.now += 30_000;
    assert.equal((await drained(harness.request(wire, token))).status, 200, 'a token has refilled');
  });

  it('records a limit refusal as a gateway outcome attributed to the key it refused, and nothing when tracing is opted out', async () => {
    const outcomes: OtelGatewayRequestOutcome[] = [];
    const observability: GatewayObservability = {
      sinkFor: () => undefined,
      recordGatewayRequestOutcome: (context, outcome) => {
        if (context.traceEnabled !== false) outcomes.push(outcome);
      },
    };
    const harness = await limitsHarness({ observability });
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(1) });
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    assert.equal((await drained(harness.request(wire, token))).status, 402);
    assert.equal((await drained(harness.request(wire, token, {}, { 'x-tokedex-trace': 'false' }))).status, 402);
    await settle();
    assert.deepEqual(outcomes.map((outcome) => [outcome.status, outcome.code, outcome.type]), [[402, 'budget_exceeded', 'compiled_gateway']]);
    // Refused after authentication, so the refusal is the key's to see in its reports.
    assert.deepEqual(outcomes.map(({ keyId: id, userId, workspaceId, principalKind }) => ({ id, userId, workspaceId, principalKind })), [{ id: keyId, userId: undefined, workspaceId: OWNER, principalKind: 'service' }]);
  });

  it('costs spans with the pricing the ledger charges with', async () => {
    const calls: OtelExportRecord[] = [];
    const observability = createObservabilityRecorder({ otelDrains: [{ name: 'capture', export: (_payload, call) => { if (call !== undefined) calls.push(call); } }] });
    const harness = await limitsHarness({ observability });
    await harness.price('1');
    const { token } = await harness.key();
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    await settle();
    const terminal = calls.flatMap((call) => ('terminal' in call ? [call.terminal] : []))[0] as { readonly costUsd?: number } | undefined;
    // $1 per million tokens, 7 tokens: the span and the settlement agree.
    assert.equal(terminal?.costUsd, 7 / 1_000_000);
    const [settled] = await harness.settlements();
    assert.equal(settled?.costNanoUsd, 7_000);
  });

  it('costs a span on a deployment with its own price at that price, as the ledger charges it, whatever the override and the catalogue say', async () => {
    const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
    // A million tokens cost $3 in and $11 out on every deployment, $1 by the override and $2 in the catalogue.
    const own: DeploymentPriceInput = { input: { input: '3', output: '11' }, version: 'deployment:test' };
    const spans = spanCosts();
    const harness = await limitsHarness({
      observability: spans.observability, deploymentPrices: new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, own])),
      modelMetadata: installedMetadataWith((endpoints) => endpoints.map((entry) => flatEndpoint(entry.endpointId, '2'))),
    });
    await harness.price('1');
    const { token } = await harness.key();
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    await settle();
    // 5 tokens in and 2 out: 5 × 3,000 + 2 × 11,000 nano. 7,000 by the override, 14,000 from the catalogue.
    assert.deepEqual((await harness.settlements()).map((entry) => [entry.costNanoUsd, entry.priceSource]), [[37_000, 'deployment']]);
    assert.deepEqual(spans.nano(), [37_000]);
    // The same request once no deployment has a price of its own: the override, in both.
    harness.deploymentPrices(new Map());
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    await settle();
    assert.deepEqual((await harness.settlements()).map((entry) => [entry.costNanoUsd, entry.priceSource]), [[37_000, 'deployment'], [7_000, 'override']]);
    assert.deepEqual(spans.nano(), [37_000, 7_000]);
  });

  it('prices an attempt for the ledger and span at the same gateway settlement instant', async () => {
    const flat: ResolvedPrice = { input: { input: '1', output: '1' }, card: compilePriceCard({ input: '1', output: '1' }), source: 'catalogue', version: 'catalogue:test' };
    const instants: number[] = [];
    const pricer: Pricer = {
      prices: (_key, facts) => {
        instants.push(facts.at);
        return [flat];
      },
    };
    const spans = spanCosts();
    const harness = await limitsHarness({ observability: spans.observability, pricer });
    const { token } = await harness.key();
    let reached = 0;
    let answered = 0;
    harness.upstream.answer = async (url) => {
      reached = harness.now;
      await Promise.resolve();
      harness.now += 50;
      answered = harness.now;
      return upstreamAnswer(url);
    };
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    await settle();
    assert.deepEqual([(await harness.settlements()).map((entry) => entry.costNanoUsd), spans.nano()], [[7_000], [7_000]]);
    // No budget binds the key, so nothing was pre-checked: one lookup settled the attempt and one cost its span.
    assert.equal(instants.length, 2, JSON.stringify(instants));
    assert.equal(instants[0], instants[1], 'one instant, read by both');
    assert.ok(answered - reached >= 40, 'the upstream took its time');
    assert.equal(instants[0], answered);
    assert.notEqual(instants[0], reached, 'not the dispatch instant');
  });

  it('serves a key its own budgets and rate limits, and amounts only for its own and its user\'s', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key({ limits: { rpm: 60 } });
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(20) });
    await harness.budget({ target: { kind: 'org' }, window: 'month', limitNanoUsd: usd(500) });
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    const view = await drained(Promise.resolve(harness.app.request('/v1/limits', { headers: { authorization: `Bearer ${token}` } })));
    assert.equal(view.status, 200);
    assert.equal(view.headers.get('cache-control'), 'no-store');
    const body = (await view.json()) as { key_id: string; budgets: Record<string, unknown>[]; rate_limits: Record<string, unknown>[] };
    assert.equal(body.key_id, keyId);
    const byScope = new Map(body.budgets.map((budget) => [budget['scope'], budget]));
    assert.deepEqual(byScope.get('key'), {
      scope: 'key', window: 'month', applies_via: 'explicit', resets_at: '2026-10-01T00:00:00.000Z', exhausted: false,
      limit_usd: '20.000000', spent_usd: '7.000000', remaining_usd: '13.000000',
    });
    assert.deepEqual(byScope.get('org'), { scope: 'org', window: 'month', applies_via: 'explicit', resets_at: '2026-10-01T00:00:00.000Z', exhausted: false }, 'no org amounts');
    assert.deepEqual(body.rate_limits, [{ scope: 'key', requests_per_minute: 60, remaining: 59, reset_ms: 1000 }]);
    // An Anthropic client sends its key as `x-api-key`, which `/v1/models` takes too.
    assert.equal((await drained(Promise.resolve(harness.app.request('/v1/limits', { headers: { 'x-api-key': token } })))).status, 200);
    assert.equal((await drained(Promise.resolve(harness.app.request('/v1/limits', { headers: { authorization: 'Bearer limits-master' } })))).status, 401);
  });
});

describe('metering: failover and unknown prices', () => {
  for (const stream of [false, true]) for (const failFirst of [false, true]) {
    it(`prices and discloses the serving host, resolving each host's own credential (stream=${stream}, failover=${failFirst})`, async () => {
      const catalogue = testCatalogue();
      const { group, deployments } = selectGroup(catalogue, traits.crossHost, traits.priced);
      const baseEnv = { ...ENV, ...Object.fromEntries(deployments.map((deployment, index) => [deployment.credentialResolverRef.reference, `fixture-host-key-${index}`])) };
      const harness = await limitsHarness({ baseEnv });
      const { keyId, token } = await harness.key();
      const seen: string[] = [];
      harness.upstream.answer = (url, call, request) => {
        const deployment = deployments[call - 1]!;
        assert.ok(deployment, 'the bounded Group cannot exceed its two members');
        assert.ok(url.startsWith(deployment.providerApiOrigin));
        assert.equal((request.body as { model: string }).model, deployment.upstreamModelId);
        assert.equal(request.headers.get('authorization'), `Bearer fixture-host-key-${call - 1}`);
        seen.push(deployment.deploymentId);
        if (failFirst && call === 1) return Response.json({ error: { message: 'fixture unavailable' } }, { status: 503 });
        const completion = { id: 'fixture-completion', object: 'chat.completion', created: 1, model: deployment.upstreamModelId,
          choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } };
        return stream ? new Response(`data: ${JSON.stringify({ ...completion, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(completion);
      };
      const response = await drained(harness.request('chat', token, { model: group.publicModelId, stream }));
      assert.equal(response.status, 200, await response.text());
      const serving = deployments[failFirst ? 1 : 0]!;
      assert.deepEqual(seen, deployments.slice(0, failFirst ? 2 : 1).map((deployment) => deployment.deploymentId));
      assert.equal(response.headers.get('x-tokedex-provider'), serving.providerId);
      assert.equal(response.headers.get('x-tokedex-deployment'), serving.deploymentId);
      assert.equal(response.headers.get('x-tokedex-model'), serving.upstreamModelId);
      const settlements = await harness.settlements();
      assert.equal(settlements.length, failFirst ? 2 : 1);
      if (failFirst) assert.deepEqual([settlements[0]?.provider, settlements[0]?.pricing, settlements[0]?.costNanoUsd], [deployments[0]!.providerId, 'none', 0]);
      const prices = catalogue.modelMetadata!.endpoints.find((endpoint) => endpoint.endpointId === serving.endpointId)!.prices!;
      const expected = Math.round((5 * Number(prices.input) + 2 * Number(prices.output)) * 1_000);
      const settled = settlements.at(-1)!;
      assert.deepEqual([settled.provider, settled.model, settled.deploymentId, settled.pricing, settled.costNanoUsd], [serving.providerId, serving.upstreamModelId, serving.deploymentId, 'priced', expected]);
      assert.equal(harness.ledger.spent({ kind: 'key', id: keyId }, 'total', harness.now), expected);
    });
  }

  it('settles each failover attempt: the refused one for nothing, the served one priced', async () => {
    const harness = await limitsHarness();
    const { token } = await harness.key();
    harness.upstream.answer = (_url, call) => (call === 1 ? Response.json({ error: { message: 'overloaded', type: 'server_error' } }, { status: 503 }) : undefined);
    const served = await drained(harness.request('chat', token, { model: 'aa/openai-fast' }));
    assert.equal(served.status, 200, await served.text());
    const settled = await harness.settlements();
    assert.ok(settled.length >= 2, `every attempt settled: ${settled.map((entry) => entry.settlementId).join(', ')}`);
    assert.deepEqual(settled.slice(0, -1).map((entry) => [entry.pricing, entry.costNanoUsd]), settled.slice(0, -1).map(() => ['none', 0]));
    assert.equal(settled.at(-1)?.pricing, 'priced');
    assert.ok((settled.at(-1)?.costNanoUsd ?? 0) > 0);
    assert.equal(new Set(settled.map((entry) => entry.settlementId)).size, settled.length, 'one id per attempt');
    assert.ok(settled.every((entry) => entry.requestId === settled[0]?.requestId), 'one request');
  });

  it('refuses an unpriced model under a blocking budget, serves it under an allowing one, and serves it once marked free', async () => {
    const harness = await limitsHarness({ modelMetadata: installedMetadataWith(() => []) });
    const { keyId, token } = await harness.key();
    const budgetId = await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(100) });
    const refused = await drained(harness.request(wire, token));
    assert.equal(refused.status, 403);
    assert.equal((await refused.json() as { error: { details: { reason: string }[] } }).error.details[0]?.reason, 'PRICE_UNAVAILABLE');
    assert.equal(harness.upstream.calls, 0);
    const policy = (unknownPrice: 'allow' | 'block') => harness.service.mutate(MASTER, {
      action: 'budget.update',
      resource: { type: 'budget', id: budgetId },
      plan: (tx) => tx.budgets.put({ budgetId: budgetId as `bud_${string}`, target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(100), unknownPrice, alertThresholds: [], note: null }),
    });
    await policy('allow');
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    assert.equal((await harness.settlements()).at(-1)?.pricing, 'unpriced');
    await policy('block');
    await harness.price('0');
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    const free = (await harness.settlements()).at(-1);
    assert.deepEqual([free?.pricing, free?.costNanoUsd, free?.priceSource], ['priced', 0, 'override']);
  });

  it('serves a deployment only its own price names under a blocking budget, at that price, and refuses it once nothing prices it', async () => {
    const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
    // $3 a million tokens in and $11 out on every deployment; the catalogue prices none.
    const own: DeploymentPriceInput = { input: { input: '3', output: '11' }, version: 'deployment:test' };
    const prices: ReadonlyMap<string, DeploymentPriceInput> = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, own]));
    const harness = await limitsHarness({ modelMetadata: installedMetadataWith(() => []), deploymentPrices: prices });
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(100) });
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    const [settled] = await harness.settlements();
    // 5 tokens in and 2 out: 5 × 3,000 + 2 × 11,000 nano.
    assert.deepEqual([settled?.pricing, settled?.costNanoUsd, settled?.priceSource, settled?.priceVersion], ['priced', 37_000, 'deployment', 'deployment:test']);
    const served = settled?.deploymentId;
    assert.ok(served !== undefined && prices.has(served), 'settled on the deployment that served');
    // Every other deployment keeps its price: the one that served is a candidate by its own id.
    harness.deploymentPrices(new Map([...prices].filter(([deploymentId]) => deploymentId !== served)));
    const refused = await drained(harness.request(wire, token));
    assert.equal(refused.status, 403);
    assert.equal((await refused.json() as { error: { details: { reason: string }[] } }).error.details[0]?.reason, 'PRICE_UNAVAILABLE');
    assert.equal(harness.upstream.calls, 1, 'refused before dispatch');
  });
});

describe('metering: the prices a request arrived under', () => {
  // A million tokens cost $3 in and $11 out before an edit and $5 and $13 after it.
  // Every answer is 5 tokens in and 2 out: 5 × 3,000 + 2 × 11,000 = 37,000 nano before, 5 × 5,000 + 2 × 13,000 = 51,000 after.
  const BEFORE = { input: '3', output: '11' };
  const AFTER = { input: '5', output: '13' };
  const own = (input: PriceCardInput, version: string): DeploymentPriceInput => ({ input, version });
  const charged = async (harness: LimitsHarness) => (await harness.settlements()).map((entry) => [entry.pricing, entry.costNanoUsd, entry.priceSource, entry.priceVersion]);
  const refusedFor = async (response: Response) => [response.status, (await response.json() as { error?: { details?: { reason: string }[] } }).error?.details?.[0]?.reason];

  for (const limited of [true, false]) {
    it(`prices a request, in the ledger and its span, by the deployment prices installed when it arrived, and the next request by those installed since (limits ${limited ? 'on' : 'off'})`, async () => {
      const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
      const every = (input: PriceCardInput, version: string) => new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, own(input, version)]));
      const spans = spanCosts();
      const harness = await limitsHarness({ observability: spans.observability, deploymentPrices: every(BEFORE, 'deployment:before'), ...(limited ? {} : { limits: false }) });
      const token = limited ? (await harness.key()).token : MASTER_KEY;
      const upstream = heldCall();
      harness.upstream.answer = async (url, call) => {
        if (call === 1) await upstream.hold();
        return upstreamAnswer(url);
      };
      const inFlight = drained(harness.request(wire, token));
      await upstream.reached;
      harness.now += 1_000;
      harness.deploymentPrices(every(AFTER, 'deployment:after'));
      upstream.release();
      assert.equal((await inFlight).status, 200);
      assert.equal((await drained(harness.request(wire, token))).status, 200);
      await settle();
      assert.deepEqual(spans.nano(), [37_000, 51_000]);
      // Without limits nothing settles; the spans above are then costed from the gateway's own snapshot.
      assert.deepEqual(await charged(harness), limited ? [['priced', 37_000, 'deployment', 'deployment:before'], ['priced', 51_000, 'deployment', 'deployment:after']] : []);
    });
  }


  for (const edited of ['deployment prices', 'operator override'] as const) {
    it(`prices an attempt retried after the ${edited} changed by what stood when its request arrived`, async () => {
      const catalogue = testCatalogue();
      const { group, deployments } = selectGroup(catalogue, traits.crossHost, traits.priced);
      const baseEnv = { ...ENV, ...Object.fromEntries(deployments.map((deployment, index) => [deployment.credentialResolverRef.reference, `fixture-host-key-${index}`])) };
      const serving = deployments[1]!;
      const servingKey = { provider: serving.providerId, model: serving.upstreamModelId };
      const every = (input: PriceCardInput, version: string) => new Map(deployments.map((deployment) => [deployment.deploymentId, own(input, version)]));
      const spans = spanCosts();
      const harness = await limitsHarness({ baseEnv, observability: spans.observability, ...(edited === 'deployment prices' ? { deploymentPrices: every(BEFORE, 'deployment:before') } : {}) });
      if (edited === 'operator override') await harness.price(BEFORE, servingKey);
      const { token } = await harness.key();
      const upstream = heldCall();
      const reached: string[] = [];
      harness.upstream.answer = async (url, call) => {
        reached.push(deployments[call - 1]?.deploymentId ?? url);
        if (call !== 1) return upstreamAnswer(url);
        // The first attempt fails only once the prices have changed, so the second is dispatched after the edit.
        await upstream.hold();
        return Response.json({ error: { message: 'fixture unavailable' } }, { status: 503 });
      };
      const inFlight = drained(harness.request('chat', token, { model: group.publicModelId }));
      await upstream.reached;
      if (edited === 'deployment prices') {
        harness.now += 1_000;
        harness.deploymentPrices(every(AFTER, 'deployment:after'));
      } else {
        harness.now += 1_000;
        await harness.price(AFTER, servingKey);
      }
      upstream.release();
      const answered = await inFlight;
      assert.equal(answered.status, 200, await answered.text());
      assert.deepEqual(reached, deployments.slice(0, 2).map((deployment) => deployment.deploymentId));
      await settle();
      const original = edited === 'deployment prices' ? ['priced', 37_000, 'deployment', 'deployment:before'] : ['priced', 37_000, 'override', 'override:2026-09-29T12:00:00.000Z'];
      // The refused attempt reported no usage: it is charged nothing and its span carries no cost.
      assert.deepEqual(await charged(harness), [['none', 0, undefined, undefined], original]);
      assert.deepEqual(spans.nano(), [undefined, 37_000]);
      // The next request walks the Group in authored order again: the first
      // deployment fails once more, and the one that served answers at what was set since.
      const next: number[] = [];
      harness.upstream.answer = (_url, call) => {
        next.push(call);
        return call === 3 ? Response.json({ error: { message: 'fixture unavailable' } }, { status: 503 }) : undefined;
      };
      assert.equal((await drained(harness.request('chat', token, { model: group.publicModelId }))).status, 200);
      assert.deepEqual(next, [3, 4], 'the first deployment, then the one that served');
      await settle();
      const since = edited === 'deployment prices' ? ['priced', 51_000, 'deployment', 'deployment:after'] : ['priced', 51_000, 'override', 'override:2026-09-29T12:00:01.000Z'];
      assert.deepEqual((await charged(harness)).at(-1), since);
      assert.equal(spans.nano().at(-1), 51_000);
    });
  }

  for (const pricedAtArrival of [true, false]) {
    it(`pre-checks a request ${pricedAtArrival ? 'priced' : 'unpriced'} when it arrived by that, whatever is set while its key is authenticated`, async () => {
      // Authentication is synchronous, so nothing can be awaited within it: the edit is made from inside its read of the keys.
      let edit: (() => void) | undefined;
      const harness = await limitsHarness({
        // Nothing but an operator override prices the model.
        modelMetadata: installedMetadataWith(() => []),
        given: ({ access, limits }) => ({
          limits,
          access: {
            ...(access.usage === undefined ? {} : { usage: access.usage }),
            current: () => {
              const pending = edit;
              edit = undefined;
              pending?.();
              return access.current();
            },
          },
        }),
      });
      const { keyId, token } = await harness.key();
      // The budget refuses a model with no known price.
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(100) });
      if (pricedAtArrival) await harness.price(BEFORE);
      const live = harness.holder.current();
      const overrides = pricedAtArrival
        ? new Map<string, ResolvedPrice>()
        : new Map([[priceKeyId(harness.model.provider, harness.model.upstream), { input: BEFORE, card: compilePriceCard(BEFORE), source: 'override', version: 'override:set-since' } satisfies ResolvedPrice]]);
      let edits = 0;
      edit = () => {
        edits += 1;
        harness.holder.swap({ ...live, limits: { ...live.limits, priceOverrides: overrides } });
      };
      const first = await drained(harness.request(wire, token));
      assert.equal(edits, 1, 'the override changed while the key was authenticated');
      const next = await drained(harness.request(wire, token));
      if (pricedAtArrival) {
        assert.equal(first.status, 200);
        assert.deepEqual(await refusedFor(next), [403, 'PRICE_UNAVAILABLE'], 'the next request arrives with the override gone');
        assert.deepEqual(await charged(harness), [['priced', 37_000, 'override', 'override:2026-09-29T12:00:00.000Z']]);
        assert.equal(harness.upstream.calls, 1);
      } else {
        assert.deepEqual(await refusedFor(first), [403, 'PRICE_UNAVAILABLE']);
        assert.equal(next.status, 200, 'the next request arrives with the override set');
        assert.deepEqual(await charged(harness), [['priced', 37_000, 'override', 'override:set-since']]);
        assert.equal(harness.upstream.calls, 1, 'the first was refused before dispatch');
      }
    });
  }


  /** What a request in flight while `tamper` runs, and the request after it, were charged, and what their spans cost. */
  async function chargedAround(harness: LimitsHarness, token: string, spans: ReturnType<typeof spanCosts>, tamper: () => void) {
    const upstream = heldCall();
    const held = harness.upstream.calls + 1;
    harness.upstream.answer = async (url, call) => {
      if (call === held) await upstream.hold();
      return upstreamAnswer(url);
    };
    const inFlight = drained(harness.request(wire, token));
    await upstream.reached;
    tamper();
    upstream.release();
    assert.equal((await inFlight).status, 200);
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    await settle();
    return { ledger: await charged(harness), spans: spans.nano() };
  }
  const loose = (value: unknown) => value as Record<string, unknown>;
  const INSTALLED = ['priced', 37_000, 'deployment', 'deployment:before'];
  /** Every deployment at the price before the edit; the map, each entry and each entry's input are the caller's own objects. */
  const callerPrices = (): Map<string, DeploymentPriceInput> => new Map((defaultTestAuthority().authority.input as CompiledProviderConfiguration).deployments.map((deployment) => [deployment.deploymentId, own({ ...BEFORE }, 'deployment:before')]));
  const declaredDearer = (): DeploymentPriceInput => own({ ...AFTER }, 'deployment:after');
  const dearer = (): ResolvedPrice => ({ input: { ...AFTER }, card: compilePriceCard(AFTER), source: 'deployment', version: 'deployment:after' });
  const dearerTier = () => ({ ...dearer().card.base, aboveInputTokens: 1 });

  const callerChanges: readonly (readonly [string, (map: Map<string, DeploymentPriceInput>, entries: readonly DeploymentPriceInput[]) => void])[] = [
    ['another price is set for each deployment in the map they were installed from', (map) => { for (const deploymentId of [...map.keys()]) map.set(deploymentId, declaredDearer()); }],
    ['each deployment is deleted from the map they were installed from', (map) => { for (const deploymentId of [...map.keys()]) map.delete(deploymentId); }],
    ['the map they were installed from is cleared', (map) => { map.clear(); }],
    ['the input and version of each entry they were installed from are replaced, and a card and a source put on it', (_map, entries) => { for (const entry of entries) Object.assign(loose(entry), dearer(), { source: 'catalogue' }); }],
    ['a rate inside each entry\'s input is changed', (_map, entries) => { for (const entry of entries) Object.assign(loose(entry.input), AFTER); }],
    ['a tier is added inside each entry\'s input', (_map, entries) => { for (const entry of entries) loose(entry.input)['tiers'] = [{ ...AFTER, aboveInputTokens: 1 }]; }],
  ];
  for (const [what, change] of callerChanges) {
    it(`prices a request in flight and the next by the deployment prices installed, after ${what}`, async () => {
      const prices = callerPrices();
      const entries = [...prices.values()];
      const spans = spanCosts();
      const harness = await limitsHarness({ observability: spans.observability, deploymentPrices: prices });
      const { token } = await harness.key();
      // The caller's map and entries stay its own to change: nothing here throws.
      const outcome = await chargedAround(harness, token, spans, () => change(prices, entries));
      assert.deepEqual(outcome, { ledger: [INSTALLED, INSTALLED], spans: [37_000, 37_000] });
      const installed = [...harness.runtime.deploymentPrices() ?? []];
      assert.equal(installed.length, entries.length);
      assert.deepEqual([...new Set(installed.map(([, entry]) => JSON.stringify([entry.input, entry.source, entry.version, entry.card.tiers.length])))], ['[{"input":"3","output":"11"},"deployment","deployment:before",0]']);
    });
  }

  it('refuses every change to the deployment prices it hands back out and to the price snapshot a request in flight holds, and prices that request and the next as installed', async () => {
    const taken: PriceSnapshot[] = [];
    const spans = spanCosts();
    const harness = await limitsHarness({
      observability: spans.observability, deploymentPrices: callerPrices(),
      given: ({ access, limits }) => ({
        access,
        limits: {
          ...limits,
          priceSnapshot: (sources) => {
            const snapshot = limits.priceSnapshot(sources);
            taken.push(snapshot);
            return snapshot;
          },
        },
      }),
    });
    const { token } = await harness.key();
    let refused = 0;
    const outcome = await chargedAround(harness, token, spans, () => {
      const handedOut = harness.runtime.deploymentPrices();
      const [snapshot] = taken;
      assert.ok(handedOut !== undefined && snapshot !== undefined && taken.length === 1);
      assert.equal(snapshot.deploymentPrices, handedOut, 'the request in flight prices from the index the runtime hands out');
      const attempts: (() => void)[] = [
        () => { (handedOut as Map<string, ResolvedPrice>).clear(); },
        () => { Map.prototype.clear.call(handedOut); },
        () => { loose(handedOut)['get'] = () => dearer(); },
        () => { loose(snapshot)['deploymentPrices'] = new Map([...handedOut.keys()].map((deploymentId) => [deploymentId, dearer()])); },
        () => { loose(snapshot)['overrides'] = new Map(); },
        () => { loose(snapshot)['catalogue'] = undefined; },
      ];
      for (const [deploymentId, entry] of handedOut) {
        attempts.push(
          () => { (handedOut as Map<string, ResolvedPrice>).set(deploymentId, dearer()); },
          () => { (handedOut as Map<string, ResolvedPrice>).delete(deploymentId); },
          () => { Map.prototype.set.call(handedOut, deploymentId, dearer()); },
          () => { Map.prototype.delete.call(handedOut, deploymentId); },
          () => { loose(entry)['card'] = dearer().card; },
          () => { loose(entry)['input'] = dearer().input; },
          () => { loose(entry)['version'] = 'deployment:after'; },
          () => { loose(entry)['source'] = 'catalogue'; },
          () => { loose(entry.input)['input'] = AFTER.input; },
          () => { loose(entry.card)['base'] = dearer().card.base; },
          () => { loose(entry.card.base)['input'] = dearer().card.base.input; },
          () => { (entry.card.tiers as unknown[]).push(dearerTier()); },
        );
      }
      for (const attempt of attempts) {
        assert.throws(attempt, TypeError);
        refused += 1;
      }
    });
    assert.ok(refused > 18, 'every route was tried');
    assert.deepEqual(outcome, { ledger: [INSTALLED, INSTALLED], spans: [37_000, 37_000] });
  });

  it('refuses a change in place to an operator override\'s price, to the index that holds it or to the limits snapshot that names it, and prices a request in flight and the next by the override as it was set', async () => {
    const taken: PriceSnapshot[] = [];
    const spans = spanCosts();
    const harness = await limitsHarness({
      observability: spans.observability,
      given: ({ access, limits }) => ({
        access,
        limits: {
          ...limits,
          priceSnapshot: (sources) => {
            const snapshot = limits.priceSnapshot(sources);
            taken.push(snapshot);
            return snapshot;
          },
        },
      }),
    });
    const id = priceKeyId(harness.model.provider, harness.model.upstream);
    const mutators = (index: ReadonlyMap<string, ResolvedPrice>): (() => void)[] => [
      () => { (index as Map<string, ResolvedPrice>).set(id, dearer()); },
      () => { (index as Map<string, ResolvedPrice>).delete(id); },
      () => { (index as Map<string, ResolvedPrice>).clear(); },
      () => { Map.prototype.set.call(index, id, dearer()); },
      () => { Map.prototype.delete.call(index, id); },
      () => { Map.prototype.clear.call(index); },
      () => { loose(index)['get'] = () => dearer(); },
    ];
    // With no override set, the index every such gateway shares.
    const none = harness.holder.current().limits.priceOverrides;
    assert.equal(none, EMPTY_LIMITS.priceOverrides);
    for (const attempt of mutators(none)) assert.throws(attempt, TypeError);
    // Nor is the limits snapshot pointed at another index, with no override set or with one.
    const repoint = () => { loose(harness.holder.current().limits)['priceOverrides'] = new Map([[id, dearer()]]); };
    assert.throws(repoint, TypeError);
    assert.deepEqual([none.size, none.has(id), [...none]], [0, false, []]);

    await harness.price(BEFORE);
    const { token } = await harness.key();
    let refused = 0;
    const outcome = await chargedAround(harness, token, spans, () => {
      const live = harness.holder.current().limits.priceOverrides;
      const [snapshot] = taken;
      assert.ok(snapshot?.overrides !== undefined && taken.length === 1);
      assert.equal(snapshot.overrides, live, 'the request in flight prices from the index the access authority holds');
      const entry = live.get(id);
      assert.ok(entry !== undefined);
      for (const attempt of [
        // Through the access authority, then through the price snapshot the request in flight holds.
        ...mutators(live),
        ...mutators(snapshot.overrides),
        repoint,
        () => { loose(entry)['card'] = dearer().card; },
        () => { loose(entry)['input'] = dearer().input; },
        () => { loose(entry)['version'] = 'override:after'; },
        () => { loose(entry.input)['input'] = AFTER.input; },
        () => { loose(entry.card)['base'] = dearer().card.base; },
        () => { loose(entry.card.base)['input'] = dearer().card.base.input; },
        () => { (entry.card.tiers as unknown[]).push(dearerTier()); },
      ]) {
        assert.throws(attempt, TypeError);
        refused += 1;
      }
      assert.deepEqual([live.size, live.get(id), [...live.keys()]], [1, entry, [id]]);
    });
    assert.equal(refused, 22, 'every route was tried');
    const AS_SET = ['priced', 37_000, 'override', 'override:2026-09-29T12:00:00.000Z'];
    assert.deepEqual(outcome, { ledger: [AS_SET, AS_SET], spans: [37_000, 37_000] });
    // A playground key changes the limits snapshot without recompiling it: the one derived from it is as closed.
    const compiled = harness.holder.current().limits;
    await mintPlaygroundKey(harness, 'ses_01J9ZX0000000000000000SES1');
    const derived = harness.holder.current().limits;
    assert.ok(derived !== compiled && derived.playgroundKeys.size === 1 && derived.priceOverrides === compiled.priceOverrides);
    assert.throws(repoint, TypeError);
  });


  // An entry declares an input and a version the spend store keeps, and nothing else. Installed, the first two would
  // price calls by a card or a date nobody declared them by; the rest would price calls whose settlement the store refuses.
  const notADeploymentPrice: readonly (readonly [string, (declared: DeploymentPriceInput) => unknown, RegExp])[] = [
    ['carries a card and a source beside its input', (declared) => ({ ...declared, card: compilePriceCard(AFTER), source: 'catalogue' }), /card is not a field of a deployment price/],
    ['carries a date to take effect from', (declared) => ({ ...declared, effectiveFrom: '2027-01-01' }), /effectiveFrom is not a field of a deployment price/],
    ['has a version one character longer than the spend store keeps', (declared) => ({ ...declared, version: 'v'.repeat(257) }), /its version must be/],
    ['has a version holding a NUL', (declared) => ({ ...declared, version: 'deployment:\u0000' }), /its version must be/],
    ['has a version holding a lone surrogate', (declared) => ({ ...declared, version: 'deployment:\uD800' }), /its version must be/],
  ];
  for (const [what, odd, why] of notADeploymentPrice) {
    it(`refuses to install deployment prices holding an entry that ${what}, by its deployment id, and keeps pricing and settling by those installed`, async () => {
      const prices = callerPrices();
      const [oddId] = prices.keys();
      assert.ok(oddId !== undefined);
      const withOdd = new Map([...prices, [oddId, odd(own({ ...BEFORE }, 'deployment:before')) as DeploymentPriceInput]]);
      const refusal = (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration' && error.message.includes(JSON.stringify(oddId)) && why.test(error.message);
      await assert.rejects(limitsHarness({ deploymentPrices: withOdd }), refusal);
      const spans = spanCosts();
      const harness = await limitsHarness({ observability: spans.observability, deploymentPrices: prices });
      assert.throws(() => harness.deploymentPrices(withOdd), refusal);
      const { keyId, token } = await harness.key();
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: 100_000_000_000 });
      assert.equal((await drained(harness.request(wire, token))).status, 200);
      await settle();
      assert.deepEqual([await charged(harness), spans.nano()], [[INSTALLED], [37_000]]);
      assert.equal(harness.ledger.spent({ kind: 'key', id: keyId }, 'total', harness.now), 37_000, 'the call is drawn from its budget');
    });
  }

  it('settles a call priced by a deployment under its version as declared, at the longest version the spend store keeps', async () => {
    const longest = `deployment:${'v'.repeat(245)}`;
    assert.equal(longest.length, 256);
    const spans = spanCosts();
    const harness = await limitsHarness({ observability: spans.observability, deploymentPrices: new Map([...callerPrices()].map(([deploymentId, declared]) => [deploymentId, own(declared.input, longest)])) });
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: 100_000_000_000 });
    assert.equal((await drained(harness.request(wire, token))).status, 200);
    await settle();
    assert.deepEqual([await charged(harness), spans.nano()], [[['priced', 37_000, 'deployment', longest]], [37_000]]);
    assert.equal(harness.ledger.spent({ kind: 'key', id: keyId }, 'total', harness.now), 37_000);
  });

  it('refuses a request whose gate is handed a price snapshot it did not take, before anything is dispatched or charged', async () => {
    const harness = await limitsHarness({ given: ({ access, limits }) => ({ access, limits: { ...limits, priceSnapshot: () => ({}) } }) });
    // An override prices the model: priced from no snapshot, the call would settle unpriced at nothing.
    await harness.price(BEFORE);
    const { token } = await harness.key();
    const refused = await drained(harness.request(wire, token));
    assert.equal(refused.status, 500);
    assert.deepEqual([harness.upstream.calls, await charged(harness), harness.gate.inFlight()], [0, [], 0]);
  });
});

describe('metering: count_tokens', () => {
  function assertCountLimitHeaders(counted: Response): void {
    assert.deepEqual(Object.fromEntries([...counted.headers].filter(([name]) => name.startsWith('x-tokedex-budget') || name.startsWith('x-tokedex-ratelimit'))), {
      'x-tokedex-ratelimit-limit': '2',
      'x-tokedex-ratelimit-remaining': '0',
      'x-tokedex-ratelimit-reset-ms': '60000',
    });
  }

  it('counts toward the rate limit but no budget binds it', async () => {
    const harness: LimitsHarness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key({ limits: { rpm: 2 } });
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(1) });
    harness.upstream.answer = (url) => (url.includes(':countTokens') ? Response.json({ totalTokens: 7 }) : undefined);
    const count = () => drained(Promise.resolve(harness.app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: harness.model.model, messages: [{ role: 'user', content: 'hi' }] }),
    })));
    assert.equal((await drained(harness.request('google', token))).status, 200, 'spends the day\'s $1 and more');
    assert.equal((await drained(harness.request('google', token))).status, 402);
    const counted = await count();
    assert.equal(counted.status, 200, `a spent budget does not bind count_tokens: ${await counted.text()}`);
    assertCountLimitHeaders(counted);
    assert.equal((await count()).status, 429, 'but it took a rate token');
    assert.equal((await harness.settlements()).length, 1, 'count_tokens settles nothing');
  });

  it('admits a Google countTokens as it admits count_tokens', async () => {
    const harness: LimitsHarness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key({ limits: { rpm: 2 } });
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(1) });
    harness.upstream.answer = (url) => (url.includes(':countTokens') ? Response.json({ totalTokens: 7 }) : undefined);
    const count = () => drained(Promise.resolve(harness.app.request(`/v1/models/${harness.model.model}:countTokens`, {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })));
    assert.equal((await drained(harness.request('google', token))).status, 200, 'spends the day\'s $1 and more');
    assert.equal((await drained(harness.request('google', token))).status, 402);
    const counted = await count();
    assert.equal(counted.status, 200, `a spent budget does not bind countTokens: ${await counted.clone().text()}`);
    assertCountLimitHeaders(counted);
    assert.deepEqual(await counted.json(), { totalTokens: 7 });
    assert.equal((await count()).status, 429, 'but it took a rate token');
    assert.equal((await harness.settlements()).length, 1, 'countTokens settles nothing');
  });
});

describe('metering: ModelGroups', () => {
  it('pre-checks every Group a ModelGroup may be served by, then meters the one that served', async () => {
    const harness = await limitsHarness();
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(0.001) });
    const refused = await drained(harness.request('chat', token, { model: 'aa/openai-fast', max_tokens: 1_000_000 }));
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(harness.upstream.calls, 0, 'refused from its candidates\' prices, before dispatch');
    const served = await drained(harness.request('chat', token, { model: 'aa/openai-fast' }));
    assert.equal(served.status, 200, await served.clone().text());
    const [settled] = await harness.settlements();
    assert.deepEqual([settled?.provider, settled?.pricing], ['openai', 'priced']);
  });
});


describe('metering: a tiered model on either OpenAI wire', () => {
  it('charges a call served over the Responses wire what the same usage costs over the Chat wire, below and above the long-context tier', async () => {
    const installed = defaultTestAuthority();
    const [selected] = tieredPriceModels(installed);
    assert.ok(selected !== undefined);
    const { model, provider, upstream, prices, origins } = selected;
    const [tier] = prices.tiers;
    assert.ok(tier !== undefined);
    // The card's own rules, written out here rather than taken from the pricing code: the highest tier whose
    // threshold the input exceeds applies, else the base rates, and a missing cache-read rate is the input rate.
    type Usage = { readonly input: number; readonly cached: number; readonly output: number };
    const ratesFor = (input: number) => prices.tiers.filter((candidate) => input > candidate.aboveInputTokens).at(-1) ?? prices;
    const costAt = (usage: Usage, rates: { readonly input: string; readonly cachedInput: string | null; readonly output: string }) =>
      ((usage.input - usage.cached) * Number(rates.input) + usage.cached * Number(rates.cachedInput ?? rates.input) + usage.output * Number(rates.output)) / 1_000_000;
    const cost = (usage: Usage) => costAt(usage, ratesFor(usage.input));
    const sample = (input: number): Usage => ({ input, cached: Math.floor(input * 0.4), output: 100 });
    // At the threshold the base rates apply; one token above it, the first tier's.
    const usages = [sample(tier.aboveInputTokens), sample(tier.aboveInputTokens + 1)];
    assert.equal(ratesFor(usages[0]!.input), prices);
    assert.equal(ratesFor(usages[1]!.input), tier);
    assert.notEqual(costAt(usages[1]!, tier), costAt(usages[1]!, prices), 'the card cannot tell its tier from its base rates');
    const answer = (url: string, usage: (typeof usages)[number]) => url.endsWith('/responses')
      ? Response.json({
        id: 'resp_tiered', object: 'response', created_at: 1, status: 'completed', model: upstream,
        output: [{ type: 'message', id: 'msg_tiered', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hi', annotations: [] }] }],
        usage: { input_tokens: usage.input, input_tokens_details: { cached_tokens: usage.cached }, output_tokens: usage.output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: usage.input + usage.output },
      })
      : Response.json({
        id: 'chatcmpl-tiered', object: 'chat.completion', created: 1, model: upstream,
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: usage.input, prompt_tokens_details: { cached_tokens: usage.cached }, completion_tokens: usage.output, total_tokens: usage.input + usage.output },
      });
    const prefix = trustedChatPathPrefix(provider) ?? '/v1';
    const routes = {
      responses: { clientDialectId: 'openai.responses', path: '/responses' },
      messages: { clientDialectId: 'anthropic.messages', path: '/responses' },
      chat: { clientDialectId: 'openai.chat-completions', path: '/chat/completions' },
    } as const;
    const expected: Record<string, unknown> = {};
    const actual: Record<string, unknown> = {};
    for (const usage of usages) {
      for (const [wire, { clientDialectId, path }] of Object.entries(routes) as [keyof typeof routes, (typeof routes)[keyof typeof routes]][]) {
        const [origin, ...others] = origins[clientDialectId];
        assert.ok(origin !== undefined && others.length === 0, `${clientDialectId}: one provider API origin`);
        const harness = await limitsHarness({ installed });
        const { token } = await harness.key();
        const dispatched: string[] = [];
        harness.upstream.answer = (input) => {
          dispatched.push(input);
          return answer(input, usage);
        };
        const served = await drained(harness.request(wire, token, { model }));
        const [settled] = await harness.settlements();
        const label = `${wire} ${usage.input} in`;
        expected[label] = [200, [`${origin}${prefix}${path}`], 'priced', usd(cost(usage))];
        actual[label] = [served.status, dispatched, settled?.pricing, settled?.costNanoUsd];
      }
    }
    assert.deepEqual(actual, expected);
  });
});

describe('metering: catalogue prices dated by a schedule', () => {
  // $2 a million tokens in and $5 out until the boundary, $3 and $11 from it on. Every upstream answer reports 5 tokens
  // in and 2 out: 5 × 2,000 + 2 × 5,000 = 20,000 nano at the earlier price, 5 × 3,000 + 2 × 11,000 = 37,000 at the later.
  const BOUNDARY = T0 + 60_000;
  const [EARLIER, LATER] = [{ input: '2', output: '5' }, { input: '3', output: '11' }] as const;
  const [EARLIER_NANO, LATER_NANO] = [20_000, 37_000];
  /** Every Endpoint the test authority serves on this one schedule, so whichever deployment an attempt reaches is priced by it. */
  const everyEndpoint = (entries: readonly FixtureScheduleEntry[]) => {
    const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
    const metadata = scheduledMetadata(Object.fromEntries(compiled.deployments.map((deployment) => [deployment.endpointId, entries])));
    return { metadata, version: (start: string) => `catalogue:${metadata.priceLedgerDigest}@${start}` };
  };
  const dated = () => everyEndpoint([EARLIER, { from: BOUNDARY, ...LATER }]);
  const AT_BOUNDARY = '2026-09-29T12:01:00.000Z';
  /** A complete Google stream: one chunk that says its text, stops and reports the usage every upstream answer does. */
  const googleStream = () => new Response(encoder.encode(`data: ${JSON.stringify({
    responseId: 'g1', modelVersion: 'synthetic-model-version',
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi there' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
  })}\n\n`), { headers: { 'content-type': 'text/event-stream' } });
  const charged = async (harness: LimitsHarness) => (await harness.settlements()).map((entry) => [entry.pricing, entry.costNanoUsd, entry.priceSource, entry.priceVersion]);

  it('charges the real stream terminal before a delayed lifecycle completion with observation on or off', async () => {
    for (const enabled of [true, false]) {
      const { metadata, version } = dated();
      const spans = spanCosts();
      let sawTerminal = false;
      let trailingAfterTerminal = false;
      const harness = await limitsHarness({
        modelMetadata: metadata, observability: spans.observability, observabilityEnabled: enabled,
        given: ({ access, limits }) => ({ access, limits: {
          ...limits,
          admit(auth, options) {
            const admission = limits.admit(auth, options);
            return { ...admission, observer(plan) {
              const observe = admission.observer(plan);
              return (event) => {
                if (event.stage === 'chunk' && 'protocol' in event && event.event.event.type === 'response.completed') sawTerminal = true;
                if (event.stage === 'completion') { trailingAfterTerminal = sawTerminal; harness.now = BOUNDARY + 60_000; }
                observe(event);
              };
            } };
          },
        } }),
      });
      harness.now = BOUNDARY - 1;
      harness.upstream.answer = googleStream;
      const { token } = await harness.key();
      assert.equal((await drained(harness.request(wire, token, { stream: true }))).status, 200);
      await settle();
      assert.equal(trailingAfterTerminal, true);
      // 5 × 2,000 + 2 × 5,000 at the terminal, not the later card's 37,000.
      assert.deepEqual(await charged(harness), [['priced', 20_000, 'catalogue', version('unknown')]]);
      assert.deepEqual((await harness.settlements()).map((entry) => entry.settledAt), [BOUNDARY - 1]);
      assert.deepEqual(spans.nano(), enabled ? [20_000] : []);
      assert.deepEqual(spans.endedAt(), enabled ? [new Date(BOUNDARY - 1).toISOString()] : []);
    }
  });

  it('captures cancellation before cleanup advances the clock, with or without observation', async () => {
    for (const enabled of [true, false]) {
      const { metadata, version } = everyEndpoint([{ input: '0', output: '5' }, { from: BOUNDARY, input: '0', output: '11' }]);
      const spans = spanCosts();
      let cleaned = false;
      const harness = await limitsHarness({
        modelMetadata: metadata, observability: spans.observability, observabilityEnabled: enabled,
        given: ({ access, limits }) => ({ access, limits: {
          ...limits,
          admit(auth, options) {
            const admission = limits.admit(auth, options);
            return { ...admission, finish() { cleaned = true; harness.now = BOUNDARY + 60_000; admission.finish(); } };
          },
        } }),
      });
      harness.now = BOUNDARY - 1;
      harness.upstream.answer = () => heldStream(GOOGLE_CHUNK);
      const { token } = await harness.key();
      const response = await harness.request(wire, token, { stream: true, generationConfig: { maxOutputTokens: 20 } });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      try { assert.equal((await reader.read()).done, false); } finally { await reader.cancel(); }
      await settle();
      assert.equal(cleaned, true);
      // Zero input price and a 20-token output allowance: 20 × 5,000, not 20 × 11,000.
      assert.deepEqual(await charged(harness), [['estimated', 100_000, 'catalogue', version('unknown')]]);
      assert.deepEqual((await harness.settlements()).map((entry) => entry.settledAt), [BOUNDARY - 1]);
      assert.deepEqual(spans.endedAt(), enabled ? [new Date(BOUNDARY - 1).toISOString()] : []);
    }
  });

  for (const stream of [false, true]) for (const crossing of ['enter', 'leave', 'dated-entry'] as const) {
    it(`selects the settlement card across a held ${crossing} off-peak boundary (${stream ? 'streamed' : 'buffered'})`, async () => {
      const offPeak: NonNullable<FixtureScheduleEntry['offPeak']> = {
        prices: { input: '1', output: '3', cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {} },
        windows: [{ day: 2, fromMinute: 721, toMinute: 722 }], dates: [],
        source: { kind: 'reviewed', documentation: 'https://fixture.example/prices', retrievedAt: '2026-09-29', publishedZone: 'UTC' },
      };
      const { metadata, version } = everyEndpoint(crossing === 'dated-entry'
        ? [EARLIER, { from: BOUNDARY, ...LATER, offPeak }]
        : [{ ...EARLIER, offPeak }]);
      const boundary = crossing === 'leave' ? BOUNDARY + 60_000 : BOUNDARY;
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: metadata, observability: spans.observability });
      const upstream = heldCall();
      harness.now = boundary - 1;
      harness.upstream.answer = async (url) => { await upstream.hold(); return stream ? googleStream() : upstreamAnswer(url); };
      const { token } = await harness.key();
      const pending = drained(harness.request(wire, token, { stream }));
      await upstream.reached;
      try {
        assert.deepEqual(await harness.settlements(), []);
        harness.now = boundary;
      } finally { upstream.release(); }
      assert.equal((await pending).status, 200);
      await settle();
      // 5 × 1,000 + 2 × 3,000 off-peak; 5 × 2,000 + 2 × 5,000 on the base card.
      const cost = crossing === 'leave' ? 20_000 : 11_000;
      const expectedVersion = version(crossing === 'dated-entry' ? AT_BOUNDARY : 'unknown') + (crossing === 'leave' ? '' : '#off-peak');
      assert.deepEqual(await charged(harness), [['priced', cost, 'catalogue', expectedVersion]]);
      assert.deepEqual(spans.nano(), [cost]);
      assert.deepEqual(spans.endedAt(), [new Date(boundary).toISOString()]);
      assert.deepEqual((await harness.settlements()).map((entry) => entry.settledAt), [boundary]);
    });
  }

  for (const stream of [false, true]) {
    const mode = stream ? 'streamed' : 'buffered';

    it(`charges a request settled a millisecond before a price starts the earlier price and one settled at its start the later, in the ledger and the span alike (${mode})`, async () => {
      const { metadata, version } = dated();
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: metadata, observability: spans.observability });
      harness.now = BOUNDARY - 1;
      if (stream) harness.upstream.answer = googleStream;
      const { token } = await harness.key();
      assert.equal((await drained(harness.request(wire, token, { stream }))).status, 200);
      harness.now = BOUNDARY;
      assert.equal((await drained(harness.request(wire, token, { stream }))).status, 200);
      await settle();
      assert.deepEqual(await charged(harness), [['priced', EARLIER_NANO, 'catalogue', version('unknown')], ['priced', LATER_NANO, 'catalogue', version(AT_BOUNDARY)]]);
      assert.deepEqual(spans.nano(), [EARLIER_NANO, LATER_NANO]);
    });

    it(`charges a request dispatched before a price starts and settled after it the price in effect at settlement (${mode})`, async () => {
      const { metadata, version } = dated();
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: metadata, observability: spans.observability });
      // The upstream answers a minute after the later price started.
      harness.upstream.answer = (url) => {
        harness.now = BOUNDARY + 60_000;
        return stream ? googleStream() : upstreamAnswer(url);
      };
      const { token } = await harness.key();
      assert.equal((await drained(harness.request(wire, token, { stream }))).status, 200);
      await settle();
      const settled = await harness.settlements();
      assert.deepEqual(settled.map((entry) => [entry.pricing, entry.costNanoUsd, entry.priceVersion, entry.settledAt]), [['priced', LATER_NANO, version(AT_BOUNDARY), BOUNDARY + 60_000]]);
      assert.deepEqual(spans.nano(), [LATER_NANO]);
    });
  }

  for (const limits of [false, true]) {
    it(`prices at settlement with ${limits ? 'observation disabled' : 'limits disabled'}`, async () => {
      const { metadata, version } = dated();
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: metadata, observability: spans.observability, ...(limits ? {} : { limits: false }), observabilityEnabled: !limits });
      harness.upstream.answer = (url) => { harness.now = BOUNDARY; return upstreamAnswer(url); };
      const token = limits ? (await harness.key()).token : MASTER_KEY;
      assert.equal((await drained(harness.request(wire, token))).status, 200);
      await settle();
      assert.deepEqual(await charged(harness), limits ? [['priced', LATER_NANO, 'catalogue', version(AT_BOUNDARY)]] : []);
      assert.deepEqual(spans.nano(), limits ? [] : [LATER_NANO]);
    });
  }

  it('prices each attempt at its own settlement: a refused attempt costs nothing and the successful retry crosses the boundary', async () => {
    const { metadata, version } = dated();
    const spans = spanCosts();
    const harness = await limitsHarness({ modelMetadata: metadata, observability: spans.observability });
    const { token } = await harness.key();
    harness.upstream.answer = (_url, call) => {
      harness.now = call === 1 ? BOUNDARY - 1 : BOUNDARY;
      return call === 1 ? Response.json({ error: { message: 'overloaded', type: 'server_error' } }, { status: 503 }) : undefined;
    };
    assert.equal((await drained(harness.request('chat', token, { model: 'aa/openai-fast' }))).status, 200);
    await settle();
    // The refused attempt reported no usage, so its span has no cost.
    assert.deepEqual([await charged(harness), spans.nano(), harness.upstream.calls],
      [[['none', 0, undefined, undefined], ['priced', LATER_NANO, 'catalogue', version(AT_BOUNDARY)]], [undefined, LATER_NANO], 2]);
  });

  it('before a dated first price: pre-check uses admission while allowed calls use settlement', async () => {
    const { metadata, version } = everyEndpoint([{ from: BOUNDARY, ...LATER }]);
    const spans = spanCosts();
    const harness = await limitsHarness({ modelMetadata: metadata, observability: spans.observability });
    const blocking = await harness.key();
    await harness.budget({ target: { kind: 'key', id: blocking.keyId }, window: 'month', limitNanoUsd: usd(100) });
    const allowing = await harness.key();
    await harness.budget({ target: { kind: 'key', id: allowing.keyId }, window: 'month', limitNanoUsd: usd(100), unknownPrice: 'allow' });
    // Admitted a minute before the price starts: nothing prices the model then, whenever the call would be dispatched.
    const refused = await drained(harness.request(wire, blocking.token));
    assert.deepEqual([refused.status, (await refused.json() as { error: { details: { reason: string }[] } }).error.details[0]?.reason, harness.upstream.calls], [403, 'PRICE_UNAVAILABLE', 0]);
    // Allowed and settled before the start: unpriced in the ledger and the span.
    harness.now = BOUNDARY - 1;
    assert.equal((await drained(harness.request(wire, allowing.token))).status, 200);
    // Still admitted before the start; the upstream answers at the boundary.
    harness.upstream.answer = (url) => { harness.now = BOUNDARY; return upstreamAnswer(url); };
    assert.equal((await drained(harness.request(wire, allowing.token))).status, 200);
    // Admitted at the start: the blocking budget has a price to check, and the call is charged it.
    harness.now = BOUNDARY;
    assert.equal((await drained(harness.request(wire, blocking.token))).status, 200);
    await settle();
    assert.deepEqual([await charged(harness), spans.nano()], [
      [['unpriced', 0, undefined, undefined], ['priced', LATER_NANO, 'catalogue', version(AT_BOUNDARY)], ['priced', LATER_NANO, 'catalogue', version(AT_BOUNDARY)]],
      [undefined, LATER_NANO, LATER_NANO],
    ]);
  });
});

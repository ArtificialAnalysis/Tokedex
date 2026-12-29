import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { Sink } from '@tokedex/core';
import { openAiContractFixtures } from '../../../providers/openai/src/contract.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { GatewayConfig } from '../config/types.js';
import { createObservabilityRecorder } from '../observability/observability-recorder.js';
import type { OtelExportRecord, OtelSession } from '../observability/otel.js';
import { testEnv } from '../test-env.fixtures.js';
import { createCompiledGatewayApp } from './app.js';
import { REQUEST_ID_HEADERS } from './app/response-headers.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import { openAiChatModel, testProviderEnv } from './test-gateway.fixtures.js';

const installed = defaultTestAuthority();
const ENV = { ...testEnv({ OPENAI_API_KEY: 'sk-test' }), ...testProviderEnv(installed) };
const CONFIG: GatewayConfig = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } };
/** Served on the OpenAI Chat wire to Chat and Messages clients alike. */
const MODEL = openAiChatModel(installed, ['openai.chat-completions', 'anthropic.messages']);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
/** What the provider names its own answer; never the client's to see. */
const UPSTREAM_REQUEST_ID = 'fixture-private-request-id';
/** A well-formed id a client might send hoping the gateway takes it. */
const CLIENT_REQUEST_ID = '00000000-0000-4000-8000-000000000000';
/** Prompts that make the upstream fail before the gateway commits, or break a stream after it has. */
const FAIL = 'fail before commit';
const BREAK = 'break after commit';
const MAX_REQUEST_BYTES = 4096;
const masterHeaders = { authorization: 'Bearer master', 'content-type': 'application/json' };

/** An OpenAI Chat upstream that, as OpenAI does, answers under a request id of its own. */
const upstream: typeof fetch = async (_input, init) => {
  const prompt = String(init?.body);
  const { stream } = JSON.parse(prompt) as { readonly stream?: boolean };
  const headers = { 'x-request-id': UPSTREAM_REQUEST_ID };
  if (prompt.includes(FAIL)) return Response.json({ error: { type: 'server_error', message: 'upstream unavailable' } }, { status: 503, headers });
  if (stream !== true) return Response.json(openAiContractFixtures.base.basicNativeResponse, { headers });
  const streamed = prompt.includes(BREAK) ? openAiContractFixtures.streaming!.midStreamErrorSseBody : openAiContractFixtures.streaming!.basicStreamingSseBody;
  return new Response(streamed, { headers: { ...headers, 'content-type': 'text/event-stream' } });
};

function storeDeps(): CompiledGatewayDeps {
  return createCompiledGatewayDepsFromStore({
    state: { config: CONFIG }, baseEnv: ENV, authority: installed.authority, installed: installed.authority,
    fetchImpl: upstream, maxRequestBytes: MAX_REQUEST_BYTES,
  });
}

function gateway(extra: Partial<CompiledGatewayDeps> = {}) {
  return createCompiledGatewayApp({ ...storeDeps(), logger: () => undefined, ...extra }).app;
}

function post(body: unknown, headers: Record<string, string> = masterHeaders): RequestInit {
  return { method: 'POST', headers, body: JSON.stringify(body) };
}

function chat(content: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: MODEL, messages: [{ role: 'user', content }], ...extra };
}

/** The id a response returns, once every name it goes by agrees on one gateway-minted UUID. */
function returnedId(response: Response, label: string): string {
  const [first, ...rest] = REQUEST_ID_HEADERS.map((name) => response.headers.get(name));
  assert.match(first ?? '', UUID_V4, `${label}: ${REQUEST_ID_HEADERS[0]}`);
  rest.forEach((value, index) => assert.equal(value, first, `${label}: ${REQUEST_ID_HEADERS[index + 1]}`));
  return first!;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}


describe('compiled gateway request id', () => {



  it('neither adopts nor echoes a request id the client sends', async () => {
    const app = gateway();
    const sent = Object.fromEntries(['x-request-id', 'request-id', 'x-tokedex-request-id', 'x-client-request-id'].map((name) => [name, CLIENT_REQUEST_ID]));
    for (const [label, init] of [
      ['served', post(chat('Hi'), { ...masterHeaders, ...sent })],
      ['refused', post(chat('Hi'), { 'content-type': 'application/json', ...sent })],
    ] as const) {
      const response = await app.request('/v1/chat/completions', init);
      await response.text();
      assert.notEqual(returnedId(response, label), CLIENT_REQUEST_ID, label);
      assert.equal(response.headers.get('x-client-request-id'), null, label);
      assert.ok(![...response.headers.values()].includes(CLIENT_REQUEST_ID), label);
    }
  });

  it('returns an id for a path outside basePath, which reaches only notFound', async () => {
    const app = gateway({ basePath: '/api/ai' });
    const outside = await app.request('/v1/chat/completions', post(chat('Hi')));
    assert.equal(outside.status, 404, await outside.clone().text());
    const inside = await app.request('/api/ai/v1/chat/completions', post(chat('Hi')));
    assert.equal(inside.status, 200, await inside.clone().text());
    assert.notEqual(returnedId(outside, 'outside'), returnedId(inside, 'inside'));
  });


  it('names a refusal outcome, its trajectory, and a provider-call span by the id the response returns', async () => {
    const records: OtelExportRecord[] = [];
    const app = gateway({ observability: createObservabilityRecorder({ otelDrains: [{ name: 'capture', export: (_payload, call) => { if (call !== undefined) records.push(call); } }] }) });
    const refused = await app.request('/v1/chat/completions', post(chat('Hi', { model: 'no-such-model' })));
    assert.equal(refused.status, 404, await refused.clone().text());
    const traced = await app.request('/v1/chat/completions', post(chat('Hi', { model: 'no-such-model' }), { ...masterHeaders, 'x-tokedex-trajectory-id': 'caller-trajectory' }));
    assert.equal(traced.status, 404, await traced.clone().text());
    const served = await app.request('/v1/chat/completions', post(chat('Hi')));
    assert.equal(served.status, 200, await served.clone().text());
    await served.text();
    await settle();
    const outcomes = records.flatMap((record) => (record.kind === 'gateway_request_outcome' ? [record] : []));
    assert.deepEqual(outcomes.map(({ requestId, trajectoryId }) => ({ requestId, trajectoryId })), [
      { requestId: returnedId(refused, 'refused'), trajectoryId: returnedId(refused, 'refused') },
      { requestId: returnedId(traced, 'traced'), trajectoryId: 'caller-trajectory' },
    ]);
    const spans = records.flatMap((record) => (record.kind === 'gateway_request_outcome' ? [] : [record.start]));
    assert.deepEqual(spans.map(({ requestId }) => requestId), [returnedId(served, 'served')]);
  });

  it('files a refusal before authentication under its own id, whatever trace the caller names', async () => {
    const records: OtelExportRecord[] = [];
    const app = gateway({ observability: createObservabilityRecorder({ otelDrains: [{ name: 'capture', export: (_payload, call) => { if (call !== undefined) records.push(call); } }] }) });
    const served = await app.request('/v1/chat/completions', post(chat('Hi')));
    assert.equal(served.status, 200, await served.clone().text());
    await served.text();
    // Another request's returned id is also its trace's id; naming it must not join that trace.
    const joined = { 'x-tokedex-trajectory-id': returnedId(served, 'served'), 'x-tokedex-trace-id': returnedId(served, 'served') };
    const unauthenticated = await app.request('/v1/chat/completions', post(chat('Hi'), { 'content-type': 'application/json', ...joined }));
    assert.equal(unauthenticated.status, 401, await unauthenticated.clone().text());
    const unrouted = await app.request('/v1/nowhere', post(chat('Hi'), { ...masterHeaders, ...joined }));
    assert.equal(unrouted.status, 404, await unrouted.clone().text());
    await settle();
    const outcomes = records.flatMap((record) => (record.kind === 'gateway_request_outcome' ? [record] : []));
    assert.deepEqual(outcomes.map(({ requestId, trajectoryId }) => ({ requestId, trajectoryId })), [
      { requestId: returnedId(unauthenticated, 'unauthenticated'), trajectoryId: returnedId(unauthenticated, 'unauthenticated') },
      { requestId: returnedId(unrouted, 'unrouted'), trajectoryId: returnedId(unrouted, 'unrouted') },
    ]);
  });

  it.each([
    {
      header: 'x-api-key',
      path: '/v1/messages',
      body: { model: 'no-such-model', max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] },
      ambiguousBearer: 'Bearer wrong-fixture',
    },
    {
      header: 'x-goog-api-key',
      path: '/v1/models/no-such-model:generateContent',
      body: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] },
      ambiguousBearer: masterHeaders.authorization,
    },
  ])('installs credential redaction on refusals authenticated with $header', async ({ header, path, body, ambiguousBearer }) => {
    const outcomes: Array<{ requestId: string; trajectoryId: string; session: string | undefined; hasRedactor: boolean }> = [];
    const app = gateway({
      observability: {
        sinkFor: () => undefined,
        recordGatewayRequestOutcome(context, outcome) {
          outcomes.push({
            requestId: outcome.requestId,
            trajectoryId: outcome.trajectoryId,
            session: context.session?.clientTrajectoryId,
            hasRedactor: context.redactCredential !== undefined,
          });
        },
      },
    });
    const trajectory = 'native-refusal-session';
    const headers = { [header]: 'master', 'content-type': 'application/json', 'x-tokedex-trajectory-id': trajectory };
    const authenticated = await app.request(path, post(body, headers));
    assert.equal(authenticated.status, 404, await authenticated.clone().text());
    assert.deepEqual(outcomes, [{
      requestId: returnedId(authenticated, 'authenticated'), trajectoryId: trajectory, session: trajectory, hasRedactor: true,
    }]);

    const ambiguous = await app.request(path, post(body, { ...headers, authorization: ambiguousBearer }));
    assert.equal(ambiguous.status, 401, await ambiguous.clone().text());
    assert.equal(outcomes.length, 2);
    assert.equal(outcomes[1]?.trajectoryId, returnedId(ambiguous, 'ambiguous'));
    assert.equal(outcomes[1]?.session, undefined);
  });

  it('records a refusal before authentication even when the caller opts out, and honours an authenticated opt-out', async () => {
    const records: OtelExportRecord[] = [];
    const app = gateway({ observability: createObservabilityRecorder({ otelDrains: [{ name: 'capture', export: (_payload, call) => { if (call !== undefined) records.push(call); } }] }) });
    const optOut = { 'x-tokedex-trace': 'false' };
    const unauthenticated = await app.request('/v1/chat/completions', post(chat('Hi'), { 'content-type': 'application/json', ...optOut }));
    assert.equal(unauthenticated.status, 401, await unauthenticated.clone().text());
    const unrouted = await app.request('/v1/nowhere', post(chat('Hi'), { 'content-type': 'application/json', 'x-tokedex-trace-enabled': 'false' }));
    assert.equal(unrouted.status, 404, await unrouted.clone().text());
    const authenticated = await app.request('/v1/chat/completions', post(chat('Hi', { model: 'no-such-model' }), { ...masterHeaders, ...optOut }));
    assert.equal(authenticated.status, 404, await authenticated.clone().text());
    await settle();
    const outcomes = records.flatMap((record) => (record.kind === 'gateway_request_outcome' ? [record.requestId] : []));
    assert.deepEqual(outcomes, [returnedId(unauthenticated, 'unauthenticated'), returnedId(unrouted, 'unrouted')]);
  });

  it('files a Claude Code session\'s requests under one session for their key, while OTLP keeps each request\'s own trace', async () => {
    const records: OtelExportRecord[] = [];
    const app = gateway({ observability: createObservabilityRecorder({ otelDrains: [{ name: 'capture', export: (_payload, call) => { if (call !== undefined) records.push(call); } }] }) });
    const session = { ...masterHeaders, 'x-claude-code-session-id': 'cc-session' };
    for (const headers of [session, session, masterHeaders]) {
      const response = await app.request('/v1/chat/completions', post(chat('Hi'), headers));
      assert.equal(response.status, 200, await response.clone().text());
      await response.text();
    }
    const refused = await app.request('/v1/chat/completions', post(chat('Hi', { model: 'no-such-model' }), session));
    assert.equal(refused.status, 404);
    await settle();
    const starts = records.map((record): OtelSession & { readonly requestId: string; readonly trajectoryId: string } => (record.kind === 'gateway_request_outcome' ? record : record.start));
    assert.deepEqual(starts.map(({ sessionSource, clientTrajectoryId }) => [sessionSource, clientTrajectoryId]), [
      ['claude-code', 'cc-session'], ['claude-code', 'cc-session'], [undefined, undefined], ['claude-code', 'cc-session'],
    ]);
    assert.equal(new Set(starts.filter((start) => start.sessionId !== undefined).map((start) => start.sessionId)).size, 1, 'one session, refusal included');
    // The OTLP trace stays the request's own: no client header becomes an exported trajectory.
    assert.deepEqual(starts.map(({ requestId, trajectoryId }) => trajectoryId === requestId), [true, true, true, true]);
  });

  it('files a refused turn under the session its body names, with the task\'s served turns', async () => {
    const records: OtelExportRecord[] = [];
    const app = gateway({ observability: createObservabilityRecorder({ otelDrains: [{ name: 'capture', export: (_payload, call) => { if (call !== undefined) records.push(call); } }] }) });
    const headers = { ...masterHeaders, 'x-tokedex-tags': 'agent:fixture' };
    const tools = [{ type: 'function', function: { name: 'fixture_tool', parameters: { type: 'object', properties: {} } } }];
    const served = await app.request('/v1/chat/completions', post(chat('Hi', { tools }), headers));
    assert.equal(served.status, 200, await served.clone().text());
    await served.text();
    const refused = await app.request('/v1/chat/completions', post(chat('Hi', { tools, model: 'no-such-model' }), headers));
    assert.equal(refused.status, 404);
    await settle();
    const starts = records.map((record): OtelSession => (record.kind === 'gateway_request_outcome' ? record : record.start));
    assert.deepEqual(starts.map(({ sessionSource }) => sessionSource), ['fingerprint', 'fingerprint']);
    assert.equal(new Set(starts.map(({ sessionId }) => sessionId)).size, 1, 'one session, refusal included');
  });


  it('hands an embedder\'s sinks the id the response returns, with no limits or observability recorder', async () => {
    const events: Array<readonly [string, string]> = [];
    const record = (type: string) => (event: { readonly requestId: string }) => { events.push([type, event.requestId]); };
    const sink: Sink = {
      onRequestStart: record('start'), onResponse: record('response'), onError: record('error'),
      onStreamStart: record('stream-start'), onStreamEnd: record('stream-end'),
    };
    const app = gateway({ sinks: [sink] });
    const buffered = await app.request('/v1/chat/completions', post(chat('Hi')));
    assert.equal(buffered.status, 200, await buffered.clone().text());
    await buffered.text();
    const streamed = await app.request('/v1/chat/completions', post(chat('Hi', { stream: true })));
    assert.equal(streamed.status, 200, await streamed.clone().text());
    await streamed.text();
    const bufferedId = returnedId(buffered, 'buffered');
    const streamedId = returnedId(streamed, 'streamed');
    assert.deepEqual(events, [
      ['start', bufferedId], ['response', bufferedId],
      ['start', streamedId], ['stream-start', streamedId], ['response', streamedId], ['stream-end', streamedId],
    ]);
  });
});

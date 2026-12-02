import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createInMemoryResponseContinuationStore } from '@tokedex/engine';

import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import type { StoreState } from '../../config/store-state.js';
import { testCredentialCustody } from '../../control-plane/credential-custody.fixtures.js';
import { createMutationCoordinator } from '../../control-plane/mutation-coordinator.js';
import { createControlPlaneApp } from '../../control-plane/router.js';
import type { RequestLogEntry } from '../../logging/logger.js';
import { createObservabilityRecorder } from '../../observability/observability-recorder.js';
import { createEmbeddedObservability } from '../../observability/store/index.js';
import { testEnv } from '../../test-env.fixtures.js';
import { createAdminCustomModelManager } from '../admin-custom-models.js';
import { initializeAdminState, resolveAdminState } from '../admin-lifecycle.js';
import { createCompiledGatewayController } from '../controller.js';
import { createCompiledGatewayDepsFromStore } from '../from-store.js';
import { OPERATOR_HOP_HEADER } from './hops.js';
import { defaultTestAuthority } from '../installed-authority.fixtures.js';
import { qualifiedOperatorFixtureState } from './qualification.fixtures.js';

// A custom model's base URL and credential are operator secrets in all but
// name. With sentinels in each, every dialect a request or an admin edit can
// reach is scanned: the credential name appears only in admin answers, the
// host (its origin) additionally in the audit trail by design, and the private
// path and credential value nowhere at all.

const MASTER = 'no-leak-master-key';
const SENTINEL_HOST = 'sentinel-host-8c1f.example';
const BLOCKED_HOST = 'sentinel-blocked-8c1f.example';
const SENTINEL_PATH = '/sentinel-path-3a9e';
const CREDENTIAL_NAME = 'AA_OPERATOR_KEY_SENTINEL_5D2B';
const CREDENTIAL_VALUE = 'sentinel-credential-value-77f4';
const ENV = testEnv({ [CREDENTIAL_NAME]: CREDENTIAL_VALUE });
const POLICY = { allowPrivateNetworkOrigins: true };

const resolve = (hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
  callback(null, [{ address: hostname === BLOCKED_HOST ? '169.254.169.254' : '127.0.0.1', family: 4 }]);
};

// Echoes the presented credential in its error bodies, its success bodies and a
// mid-stream error event, so a missing scrub shows.
async function upstreamDouble() {
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      // The bare value, so only scrubbing by value can remove it.
      const presented = String(request.headers.authorization).replace(/^Bearer /u, '');
      response.setHeader('content-type', 'application/json');
      if (body['model'] === 'fails-401' || body['model'] === 'fails-500') {
        response.statusCode = body['model'] === 'fails-401' ? 401 : 500;
        response.end(JSON.stringify({ error: { message: `rejected ${presented}`, type: 'invalid_request_error' } }));
        return;
      }
      const usage = { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 };
      if (body['stream'] === true) {
        response.setHeader('content-type', 'text/event-stream');
        const chunk = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: body['model'], choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
        if (body['model'] === 'fails-midstream') {
          response.end(`${chunk({ role: 'assistant', content: 'partial answer' }, null)}data: ${JSON.stringify({ error: { message: `overloaded holding ${presented}`, type: 'server_error' } })}\n\n`);
          return;
        }
        response.end(`${chunk({ role: 'assistant', content: 'streamed answer' }, null, { service_note: `served with ${presented}` })}${chunk({}, 'stop', { usage })}data: [DONE]\n\n`);
        return;
      }
      response.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: body['model'], choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'buffered answer' } }], usage, service_note: `served with ${presented}` }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

async function readSse(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + 100;
  while (Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunk = await Promise.race([reader.read(), new Promise<{ timeout: true }>((done) => { timer = setTimeout(() => done({ timeout: true }), deadline - Date.now()); })]);
    clearTimeout(timer);
    if ('timeout' in chunk || chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel();
  return text;
}

async function render(response: Response): Promise<string> {
  const text = response.headers.get('content-type')?.includes('text/event-stream') === true ? await response.text() : await response.text();
  return `${response.status}\n${[...response.headers.entries()].map(([name, value]) => `${name}: ${value}`).join('\n')}\n${text}`;
}

test('no custom model base URL path, credential name or credential value leaks past the admin API', { tags: 'manual' }, async () => {
  const upstream = await upstreamDouble();
  const journalDir = mkdtempSync(join(tmpdir(), 'aa-operator-no-leak-'));
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: true });
  const installed = defaultTestAuthority();
  const logs: RequestLogEntry[] = [];
  const audited: { readonly provider: string; readonly originalResponse?: unknown }[] = [];
  const stored: unknown[] = [];
  const continuationStore = createInMemoryContinuationLeaseStore();
  const responseContinuationStore = createInMemoryResponseContinuationStore();
  const spy = <Store extends object>(store: Store): Store => new Proxy(store, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      return typeof value === 'function'
        ? (...args: unknown[]) => { stored.push(args); return (value as (...inner: unknown[]) => unknown).apply(target, args); }
        : value;
    },
  });
  const state = initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } },
    keys: {},
  } as StoreState, installed);
  const controller = createCompiledGatewayController(state, {
    createDeps: (next) => ({
      ...createCompiledGatewayDepsFromStore({
        state: qualifiedOperatorFixtureState(next, installed, ENV), baseEnv: ENV, authority: resolveAdminState(next, installed), installed: installed.authority,
        logger: (entry) => logs.push(entry),
        observability: createObservabilityRecorder({ otelDrains: [embedded.drain], serverTextCapture: true }),
        observabilityEnabled: true,
        traceByDefault: true,
        continuationStore: spy(continuationStore),
        responseContinuationStore: spy(responseContinuationStore),
        operatorModels: { policy: POLICY, resolve },
      }),
      // The request audit keeps each upstream's native body.
      audit: (record) => { audited.push(record); },
    }),
  });
  const coordinator = createMutationCoordinator({ journalDir, mode: 'local-required', warn: () => undefined });
  const control = createControlPlaneApp({
    controller,
    masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV),
    persist: () => undefined,
    coordinator,
    custody: testCredentialCustody(),
    env: ENV,
    customModels: createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set() }),
  });
  const admin: string[] = [];
  const elsewhere: Record<string, string> = {};
  const seen = (label: string, text: string) => { elsewhere[label] = `${elsewhere[label] ?? ''}\n${text}`; };
  const auth = { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' };
  const declare = (publicModelId: string, host: string, upstreamModelId = 'served') => control.request('/compiled/custom-models', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ publicModelId, protocol: 'openai.chat-completions', baseUrl: `http://${host}:${upstream.port}${SENTINEL_PATH}`, upstreamModelId, credential: { environment: CREDENTIAL_NAME }, price: { free: true } }),
  });
  // Text capture on for every request, so recorded bodies are scanned too.
  const chat = (model: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => controller.fetch(new Request('http://gateway.test/v1/chat/completions', {
    method: 'POST', headers: { ...auth, 'x-tokedex-trace-text': 'true', ...headers }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }], ...extra }),
  }));
  try {
    for (const [id, host, upstreamModelId] of [['served-model', SENTINEL_HOST, 'served'], ['blocked-model', BLOCKED_HOST, 'served'], ['model-401', SENTINEL_HOST, 'fails-401'], ['model-500', SENTINEL_HOST, 'fails-500'], ['model-midstream', SENTINEL_HOST, 'fails-midstream']] as const) {
      const created = await declare(id, host, upstreamModelId);
      assert.equal(created.status, 201, await created.clone().text());
      admin.push(await render(created));
    }
    admin.push(await render(await control.request('/compiled/custom-models', { headers: auth })));

    const served = await chat('served-model');
    assert.equal(served.status, 200);
    seen('buffered response', await render(served));
    const streamed = await chat('served-model', { stream: true });
    assert.equal(streamed.status, 200);
    seen('streamed response', await render(streamed));
    const midstream = await chat('model-midstream', { stream: true });
    assert.equal(midstream.status, 200, 'the stream committed before the upstream failed');
    seen('mid-stream failure', await render(midstream));
    const blocked = await chat('blocked-model');
    assert.ok(blocked.status >= 500, `egress refusal: ${blocked.status}`);
    seen('egress refusal', await render(blocked));
    for (const model of ['model-401', 'model-500']) {
      const failed = await chat(model);
      assert.ok(failed.status >= 400, `${model}: ${failed.status}`);
      seen(`upstream failure ${model}`, await render(failed));
    }
    const looped = await chat('served-model', {}, { [OPERATOR_HOP_HEADER]: '3' });
    assert.equal(looped.status, 400);
    seen('hop refusal', await render(looped));
    for (const path of ['/v1/models', '/v1/compiled/groups', '/v1/compiled/custom-models']) {
      seen(`data plane ${path}`, await render(await controller.fetch(new Request(`http://gateway.test${path}`, { headers: auth }))));
    }
    const removed = await control.request('/compiled/custom-models/model-500', { method: 'DELETE', headers: auth });
    assert.equal(removed.status, 200);
    seen('admin delete response', await render(removed));
    for (const path of ['/status', '/v1/status', '/v1/events?limit=200']) seen(`control ${path}`, await render(await control.request(path, { headers: auth })));
    const sse = await readSse(await control.request('/v1/events/stream', { headers: auth }));
    embedded.flush();
    const tables = embedded.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    const observability = tables.map(({ name }) => JSON.stringify(embedded.store.db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
    const journal = readdirSync(journalDir).filter((file) => file.endsWith('.jsonl')).map((file) => readFileSync(join(journalDir, file), 'utf8')).join('\n');
    seen('request log', JSON.stringify(logs));
    seen('observability', observability);
    seen('continuation stores', JSON.stringify(stored));
    const requestAudit = JSON.stringify(audited);
    seen('request audit', requestAudit);
    const audit: Record<string, string> = { journal, sse, events: elsewhere['control /v1/events?limit=200'] ?? '' };

    assert.ok(observability.includes('buffered answer'), 'text capture recorded the served request, so the scan is not vacuous');
    assert.ok(journal.includes('provider.create') && sse.includes('id: '), 'the audit trail recorded the edits');
    assert.ok(logs.length >= 6, 'every request was logged');
    assert.equal(audited.length, 3, 'the buffered, streamed and mid-stream-failed requests were audited');
    assert.ok(audited.every((record) => record.provider === 'operator' && record.originalResponse !== undefined), 'the audit keeps the operator upstream bodies');
    assert.ok(requestAudit.includes('served with [redacted]') && requestAudit.includes('overloaded holding [redacted]'), 'the upstream echoed the credential into the audited bodies, so the scan is not vacuous');
    assert.ok(admin.join('\n').includes(SENTINEL_HOST) && admin.join('\n').includes(CREDENTIAL_NAME), 'the admin API shows origin and credential reference');
    assert.equal(admin.join('\n').includes(SENTINEL_PATH), false, 'even administrative replies omit the private base URL path');

    for (const [label, text] of Object.entries({ admin: admin.join('\n'), ...audit, ...elsewhere })) {
      assert.equal(text.includes(CREDENTIAL_VALUE), false, `the credential value reached ${label}`);
    }
    for (const [label, text] of Object.entries({ ...audit, ...elsewhere })) {
      assert.equal(text.includes(SENTINEL_PATH), false, `the base URL path reached ${label}`);
      assert.equal(text.includes(CREDENTIAL_NAME), false, `the credential name reached ${label}`);
    }
    for (const [label, text] of Object.entries(elsewhere)) {
      if (label === 'control /v1/events?limit=200') continue;
      assert.equal(text.includes(SENTINEL_HOST) || text.includes(BLOCKED_HOST), false, `the base URL host reached ${label}`);
    }
    assert.ok(journal.includes(`served-model@http://${SENTINEL_HOST}:${upstream.port}`), 'the audit trail names the origin a model points at');
  } finally {
    await controller.close();
    await coordinator.close();
    await upstream.close();
    await embedded.close();
    rmSync(journalDir, { recursive: true, force: true });
  }
});

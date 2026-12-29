// The custom-model control suite's shared gateway: one production-qualification
// gateway with a real gate, a scripted upstream and a server-only scoped key,
// built as the suite is collected, and the cases that run against it. Its
// cases split across two files, so neither runs them all:
// custom-model-control.test.ts registers the publication cases and
// custom-model-control-qualification.test.ts the qualification runs. Each file
// builds its own gateway, and every case leaves that gateway as it found it.
import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, test, vi } from 'vitest';
import { getRequestListener } from '@hono/node-server';
import { trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import { Hono } from 'hono';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminCustomModelManager } from './admin-custom-models.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore, createCompiledQualificationDepsFromStore } from './from-store.js';
import { createCompiledGatewayApp } from './app.js';
import { accessHarness, signIn, seedIdentity, ADMIN_USER } from '../access/control-plane.fixtures.js';
import { createAccessControlPlane } from '../access/control-plane.js';
import { DEFAULT_WORKSPACE_ID } from '../access/workspaces/model.js';
import { reviewedCredentialNames } from './operator/credentials.js';
import { defaultTestAuthority, testCatalogueInstalledSources } from './installed-authority.fixtures.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayError } from '@tokedex/engine';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { isUnreadableCatalogue } from '../config/split-store.js';
import type { QualificationLogEntry } from './custom-model-qualification.js';

const MASTER = 'custom-model-control-master';
export const ENV = testEnv({ AA_OPERATOR_KEY_VLLM: 'operator-secret' });
export const POLICY = { allowPrivateNetworkOrigins: true };
export const RESERVED = reviewedCredentialNames(testCatalogueInstalledSources().compiled.deployments, trustedBindingCredentials());
export const installed = defaultTestAuthority();

/** The cases a file registers against its own shared gateway. */
export type SharedGatewayCases = 'publication' | 'qualification';

const unregistered = (() => undefined) as unknown as typeof test;

export function describeSharedGateway(cases: SharedGatewayCases): void {
  const publication = cases === 'publication' ? test : unregistered;
  const qualification = cases === 'qualification' ? test : unregistered;
  // node:test ran this as one test whose body awaited its cases as it went. Here
  // its setup runs as the suite is collected, with every fixture in scope for
  // the cases, and its own steps between and after those cases are cases too.
  describe('production qualification uses four ordinary native settlements before enabling, with a real gate and server-only scoped key', async () => {
    let calls = 0;
    let mode: 'normal' | 'wrong-result' | 'missing-usage' | 'stream-error' | 'hold' | 'accounting-wrong' | 'accounting-unavailable' | 'candidate-unavailable' = 'normal';
    let httpFailure: number | undefined;
    let failCall = 1;
    let runCalls = 0;
    const upstreamSessions: unknown[] = [];
    const diagnosticLogs: QualificationLogEntry[] = [];
    const ordinaryLogs: unknown[] = [];
    let loggingThrows = false;
    let onHold: (() => void) | undefined;
    let releaseHeld: (() => void) | undefined;
    let afterReply: (() => void | Promise<void>) | undefined;
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const upstream = createServer((incoming, response) => {
      let text = '';
      incoming.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
      incoming.on('end', () => void (async () => {
        calls++;
        runCalls++;
        upstreamSessions.push(incoming.headers['x-upstream-session']);
        await afterReply?.();
        if (httpFailure !== undefined && runCalls === failCall) {
          response.writeHead(httpFailure, { 'content-type': 'application/json', 'x-request-id': 'provider-id-secret-sentinel' });
          response.end(JSON.stringify({ error: { message: 'provider-body-secret-sentinel https://private.example.test/key' } }));
          return;
        }
        const body = JSON.parse(text) as Record<string, unknown>;
        const token = /(?:code exactly: |no punctuation: |with token )([a-f0-9]{8})/u.exec(text)?.[1];
        const items = (body['messages'] ?? body['input']) as Record<string, unknown>[];
        const payload = incoming.url === '/v1/responses' ? items.find((item) => item['type'] === 'function_call_output')?.['output']
          : incoming.url === '/v1/chat/completions' ? items.find((item) => item['role'] === 'tool')?.['content']
            : items.flatMap((item) => Array.isArray(item['content']) ? item['content'] as Record<string, unknown>[] : []).find((item) => item['type'] === 'tool_result')?.['content'];
        const result = typeof payload === 'string' ? (JSON.parse(payload) as { result: string }).result : undefined;
        const reply = (mode === 'wrong-result' ? token : result ?? token) ?? 'wrong';
        const tool = body['tools'] !== undefined && payload === undefined;
        const usage = mode === 'missing-usage' ? undefined : { input_tokens: 113, output_tokens: 17 };
        const chatUsage = mode === 'missing-usage' ? undefined : { prompt_tokens: 113, completion_tokens: 17, total_tokens: 130 };
        const model = body['model'];
        const message = { id: 'msg_synthetic', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply, annotations: [] }] };
        const responses = { id: 'resp_synthetic', object: 'response', created_at: 1, status: 'completed', model, error: null, incomplete_details: null,
          output: tool ? [{ id: 'fc_synthetic', type: 'function_call', call_id: 'call_synthetic', name: 'qualification_echo', arguments: JSON.stringify({ token }), status: 'completed' }] : [message], usage };
        const messages = { id: 'msg_synthetic', type: 'message', role: 'assistant', model, stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null,
          content: tool ? [{ type: 'tool_use', id: 'call_synthetic', name: 'qualification_echo', input: { token } }] : [{ type: 'text', text: reply }], usage };
        const chat = { id: 'chatcmpl_synthetic', object: 'chat.completion', created: 1, model, usage: chatUsage,
          choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop', message: tool ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_synthetic', type: 'function', function: { name: 'qualification_echo', arguments: JSON.stringify({ token }) } }] } : { role: 'assistant', content: reply } }] };
        if (body['stream'] !== true) { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(incoming.url === '/v1/responses' ? responses : incoming.url === '/v1/messages' ? messages : chat)); return; }
        response.setHeader('content-type', 'text/event-stream');
        const finishStream = () => {
        if (incoming.url === '/v1/responses') {
          const packets = [{ type: 'response.created', sequence_number: 0, response: { ...responses, status: 'in_progress', output: [] } },
            { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
            { type: 'response.output_text.delta', sequence_number: 2, output_index: 0, item_id: message.id, content_index: 0, delta: reply, logprobs: [] },
            { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: message }, { type: 'response.completed', sequence_number: 4, response: responses }];
          response.end(packets.map((packet) => `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`).join(''));
        } else if (incoming.url === '/v1/messages') {
          const packets = [{ type: 'message_start', message: { ...messages, content: [], stop_reason: null, usage: { input_tokens: 113, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
            { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 17 } }, { type: 'message_stop' }];
          response.end(packets.map((packet) => `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`).join(''));
        } else {
          const chunk = (delta: unknown, finish: string | null, usage?: unknown) => `data: ${JSON.stringify({ id: 'chatcmpl_synthetic', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\n`;
          response.end(`${chunk({ role: 'assistant', content: reply }, null)}${chunk({}, 'stop', chatUsage)}data: [DONE]\n\n`);
        }
        };
        if (mode === 'stream-error') {
          response.write(`data: ${JSON.stringify({ id: 'provider-id-secret-sentinel', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })}\n\n`);
          setTimeout(() => { response.end('event: error\ndata: {"error":{"message":"provider-body-secret-sentinel"}}\n\n'); }, 30);
          return;
        }
        if (mode === 'hold') { response.flushHeaders(); releaseHeld = finishStream; onHold?.(); return; }
        finishStream();
      })());
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const port = (upstream.address() as AddressInfo).port;
    const harness = await accessHarness({ fresh: true });
    harness.now = Date.now();
    const { runtime } = harness;
    let holdFinalAudit: (() => void) | undefined;
    let releaseFinalAudit: (() => void) | undefined;
    const journal = harness.coordinator.journal!;
    const append = journal.append.bind(journal);
    // The audit journal stays wrapped for every case, as it did for the whole node:test test.
    afterAll(() => vi.restoreAllMocks());
    vi.spyOn(journal, 'append').mockImplementation(async (record: Record<string, unknown>) => {
      if (holdFinalAudit !== undefined && record['eventType'] === 'control.change.requested'
        && (record['data'] as Record<string, unknown>)['action'] === 'provider.update') {
        const held = holdFinalAudit;
        holdFinalAudit = undefined;
        await new Promise<void>((resolve) => { releaseFinalAudit = resolve; held(); });
      }
      return append(record);
    });
    const userManagement = { access: runtime.holder, limits: runtime.limits.gate };
    const editor = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: RESERVED });
    const custody = testCredentialCustody();
    const depsFor = (state: StoreState) => ({ state, baseEnv: ENV, authority: resolveAdminState(state, installed),
      resolveSealedKey: (current: StoreState, name: string) => custody.resolveBinding(current, name), isSealedKeyReady: (current: StoreState, name: string) => custody.isBindingReady(current, name),
      userManagement, logger: (entry: unknown) => { ordinaryLogs.push(entry); }, operatorModels: { policy: POLICY, resolve: toLoopback } });
    const controller = createCompiledGatewayController(emptyState(), { createDeps: (state) => createCompiledGatewayDepsFromStore(depsFor(state)) });
    const wrapper = new InMemoryKeyWrapper();
    const plane = await createAccessControlPlane(runtime, { masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), env: ENV, bindHost: '127.0.0.1',
      catalogue: (workspaceId?: string) => controller.catalogue?.(workspaceId), coordinator: harness.coordinator, now: () => harness.now, alerts: { keyWrapper: () => wrapper } });
    const persisted: StoreState[] = [];
    const directory = mkdtempSync(join(tmpdir(), 'aa-custom-write-boundary-'));
    afterAll(() => rmSync(directory, { recursive: true, force: true }));
    let recoverAfterRefusal: (() => void) | undefined;
    let files: ReturnType<typeof createTestFileStore> | undefined;
    const control = createControlPlaneApp({ controller, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), persist: async (state, options) => { await files?.write(state, options); persisted.splice(0, persisted.length, state); },
      refresh: async () => {
        if (files === undefined) return;
        try {
          const current = (await files.read())!;
          resolveAdminState(current, installed);
        } catch (error) {
          if (!isUnreadableCatalogue(error)) throw error;
          const recover = recoverAfterRefusal;
          recoverAfterRefusal = undefined;
          recover?.();
          throw new GatewayError('ServiceUnavailable', 'this gateway cannot load the stored catalogue, so it changed nothing; its log has the detail.');
        }
      },
      custody, env: ENV, coordinator: harness.coordinator, customModels: editor,
      qualification: { log: (entry) => { diagnosticLogs.push(entry); if (loggingThrows) throw new Error('synthetic logging failure'); }, access: { ...runtime, spend: { ...runtime.spend, settlements: async (query) => {
        if (mode === 'accounting-unavailable') throw new GatewayError('ServiceUnavailable', 'synthetic accounting outage');
        const entries = await runtime.spend.settlements(query);
        return mode === 'accounting-wrong' ? entries.map((entry) => ({ ...entry, priceVersion: 'wrong-revision' })) : entries;
      } } }, createCandidate: async (state, claim) => {
        if (mode === 'candidate-unavailable') {
          assert.equal(editor.list(state)[0]!.qualification?.status, 'testing');
          throw new GatewayError('ServiceUnavailable', 'synthetic candidate outage');
        }
        return createCompiledGatewayApp(await createCompiledQualificationDepsFromStore(depsFor(state), claim));
      } },
      access: { api: plane.api, actor: plane.actor, stillAuthorized: plane.stillAuthorized, readsCredentials: plane.readsCredentials,
        sessionIdleDeadline: (c) => plane.sessionIdleDeadline(c) },
    });
    const root = new Hono();
    root.use('/control/*', plane.gate.middleware);
    root.route('/control', control);
    root.use('/auth/*', plane.auth.gate);
    root.route('/auth', plane.auth.app);
    let headers = await signIn({ plane }, null, undefined, 'http://localhost');
    const controlHeaders = () => headers;
    const post = (path: string, body: unknown, extra: RequestInit = {}) => root.request(`http://localhost/control${path}`, { method: 'POST', headers, body: JSON.stringify(body), ...extra });
    const read = () => editor.list(controller.state())[0]!;
    const start = (patch: Record<string, unknown> = {}, extra: RequestInit = {}) => post(`/compiled/custom-models/${read().publicModelId}/qualification`, { revision: read().revision,
      ...(read().qualification?.runId === undefined ? {} : { previousRunId: read().qualification!.runId }), workspaceId: DEFAULT_WORKSPACE_ID, capUsd: '0.10', consent: true, ...patch }, extra);
    const add = async (protocol: 'openai.chat-completions' | 'openai.responses' | 'anthropic.messages', price: unknown = { input: '2', output: '9' }, credential = false, maxOutputTokens = 128) => {
      const declaration = { publicModelId: 'production-native-candidate', upstreamModelId: 'invented-upstream', protocol,
        ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens } } : {}), baseUrl: `http://vllm.test:${port}`,
        ...(credential ? { credential: { custody: 'AA_OPERATOR_KEY_QUALIFICATION' } } : {}) };
      const response = await post('/compiled/custom-models', { ...declaration, price: price ?? { free: true } });
      assert.equal(response.status, 201, await response.clone().text());
      if (price === null) {
        const cleared = await root.request(`http://localhost/control/compiled/custom-models/${declaration.publicModelId}`, { method: 'PUT', headers,
          body: JSON.stringify({ revision: read().revision, declaration }) });
        assert.equal(cleared.status, 200, await cleared.text());
        assert.equal(read().price, undefined);
      }
    };
    const remove = async () => {
      const response = await root.request(`http://localhost/control/compiled/custom-models/${read().publicModelId}`, { method: 'DELETE', headers });
      assert.equal(response.status, 200, await response.text());
    };
    const putCredential = async (value: string) => {
      const response = await root.request('http://localhost/control/keys/AA_OPERATOR_KEY_QUALIFICATION', { method: 'PUT', headers, body: JSON.stringify({ value }) });
      assert.equal(response.status, 200, await response.text());
    };
    files = createTestFileStore(join(directory, 'config.json'), ENV, installed);
    await files.write(controller.state());
    controller.apply((await files.read())!);
    const catalogueBytes = readFileSync(files.catalogueLocation, 'utf8');
    const breakCatalogue = () => writeFileSync(files!.catalogueLocation, '{ unreadable catalogue');
    const restoreCatalogue = () => writeFileSync(files!.catalogueLocation, catalogueBytes);
    const unchanged = () => ({ operator: readFileSync(files!.location, 'utf8'), active: JSON.stringify(controller.state()) });
    const assertUnavailable = async (response: Response) => {
      assert.equal(response.status, 503, await response.clone().text());
      assert.deepEqual(await response.json(), { error: { message: 'this gateway cannot load the stored catalogue, so it changed nothing; its log has the detail.', type: 'api_error', code: 'ServiceUnavailable' } });
    };
    for (const outcome of ['enabled', 'upstream_auth'] as const) publication(`an accepted qualification retains ${outcome} after an actual HTTP client disconnect`, async () => {
      mode = 'hold';
      await add('openai.chat-completions');
      let disconnected!: () => void;
      const disconnectObserved = new Promise<void>((resolve) => { disconnected = resolve; });
      let completed!: (response: Response) => void;
      const completion = new Promise<Response>((resolve) => { completed = resolve; });
      const serve = getRequestListener(async (request) => {
        const qualificationPost = request.method === 'POST' && request.url.endsWith('/qualification');
        if (qualificationPost) request.signal.addEventListener('abort', disconnected, { once: true });
        const response = await root.fetch(request);
        if (qualificationPost) completed(response);
        return response;
      });
      const listener = createServer((request, response) => { void serve(request, response); });
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const gatewayPort = (listener.address() as AddressInfo).port;
      const before = calls;
      const held = new Promise<void>((resolve) => { onHold = resolve; });
      const client = httpRequest({ hostname: '127.0.0.1', port: gatewayPort, method: 'POST',
        path: `/control/compiled/custom-models/${read().publicModelId}/qualification`, headers: { ...headers, host: 'localhost' } });
      client.on('error', () => undefined);
      client.end(JSON.stringify({ revision: read().revision, workspaceId: DEFAULT_WORKSPACE_ID, capUsd: '0.10', consent: true }));
      try {
        await held;
        assert.equal(read().qualification?.status, 'testing');
        assert.equal(calls - before, 2, 'disconnect occurs only after the accepted run reaches streaming');
        client.destroy();
        await disconnectObserved;
        if (outcome === 'upstream_auth') { httpFailure = 403; failCall = runCalls + 1; }
        releaseHeld?.();
        const terminal = await completion;
        const status = await fetch(`http://127.0.0.1:${gatewayPort}/control/compiled/custom-models`, { headers: { ...headers, host: 'localhost' } });
        assert.equal(status.status, 200);
        const view = await status.json() as { customModels: { qualification: { status: string; failure?: string; failedCheck?: string } }[] };
        assert.equal(view.customModels[0]!.qualification.status, outcome === 'enabled' ? 'enabled' : 'failed');
        assert.equal(view.customModels[0]!.qualification.failure, outcome === 'enabled' ? undefined : 'upstream_auth');
        assert.equal(view.customModels[0]!.qualification.failedCheck, outcome === 'enabled' ? undefined : 'function_call');
        assert.equal(terminal.status, outcome === 'enabled' ? 200 : 400);
        assert.equal(calls - before, outcome === 'enabled' ? 4 : 3, 'no retry or extra calls after disconnect');
        assert.equal(controller.catalogue?.().accepts(read().publicModelId), outcome === 'enabled');
        assert.equal([...runtime.service.model().records.values()].filter((record) => record.name === 'Custom model qualification').at(-1)!.status, 'revoked');
      } finally {
        client.destroy();
        releaseHeld?.();
        await completion;
        httpFailure = undefined;
        mode = 'normal';
        listener.closeAllConnections();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
        await remove();
      }
    });
    for (const operation of ['create', 'replace', 'remove', 'start-qualify', 'finish-qualify', 'finish-qualify-restored'] as const) publication(`out-of-sync custom ${operation} refuses publication and recovers`, async () => {
      const finishing = operation === 'finish-qualify' || operation === 'finish-qualify-restored';
      const declaration = { publicModelId: 'production-native-candidate', upstreamModelId: 'invented-upstream', protocol: 'openai.chat-completions', baseUrl: `http://vllm.test:${port}`, price: { input: '2', output: '9' } };
      if (operation !== 'create') await add('openai.chat-completions');
      const edit = () => root.request(`http://localhost/control/compiled/custom-models/${read().publicModelId}`, { method: 'PUT', headers,
        body: JSON.stringify({ revision: read().revision, declaration: { ...declaration, price: { input: '3', output: '11' } } }) });
      const invoke = () => operation === 'create' ? post('/compiled/custom-models', declaration)
        : operation === 'replace' ? edit()
          : operation === 'remove' ? root.request(`http://localhost/control/compiled/custom-models/${read().publicModelId}`, { method: 'DELETE', headers }) : start();
      let before = unchanged();
      const beforeCalls = calls;
      if (finishing) {
        afterReply = () => {
          if (calls !== beforeCalls + 4) return;
          before = unchanged();
          assert.equal(read().qualification?.status, 'testing');
          breakCatalogue();
        };
      } else breakCatalogue();
      if (operation === 'finish-qualify-restored') recoverAfterRefusal = restoreCatalogue;
      await assertUnavailable(await invoke());
      afterReply = undefined;
      assert.deepEqual(unchanged(), before, 'neither operator bytes nor active state may change while out of sync');
      assert.equal(calls - beforeCalls, finishing ? 4 : 0);
      if (finishing) {
        assert.equal(read().qualification?.status, 'testing', 'neither enabled nor failed evidence was persisted or activated');
        assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
      }
      restoreCatalogue();
      if (finishing) {
        assert.equal(editor.list((await files!.read())!)[0]!.qualification?.status, 'testing');
        // A refused terminal publication is not resumable: explicitly re-author and approve a fresh run.
        assert.equal((await edit()).status, 200);
      }
      const recovered = await invoke();
      assert.equal(recovered.status, operation === 'create' ? 201 : 200, await recovered.clone().text());
      if (operation === 'start-qualify' || finishing) {
        assert.equal(read().qualification?.status, 'enabled');
        assert.equal(editor.list((await files!.read())!)[0]!.qualification?.status, 'enabled');
        assert.equal(controller.catalogue?.().accepts(read().publicModelId), true);
      }
      if (operation !== 'remove') await remove();
    });
    qualification('production qualification refuses bad consent, caps, prices and credentials, and fails closed on each upstream fault, on the shared gateway', async () => {
      files = undefined;
      for (const protocol of ['openai.chat-completions', 'openai.responses', 'anthropic.messages'] as const) {
        const withCredential = protocol === 'openai.responses';
        if (withCredential) await putCredential('synthetic-before');
        await add(protocol, { input: '2', output: '9' }, withCredential);
        const before = calls;
        assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
        for (const patch of [{ capUsd: '' }, { capUsd: '0' }, { capUsd: '9007199.254740992' }, { consent: false }, { workspaceId: '' }, { revision: 'stale' }, { capUsd: '0.000001' }]) {
          const refused = await start(patch);
          assert.notEqual(refused.status, 200, await refused.text());
          assert.equal(calls, before, 'invalid consent, scope, revision or suite estimate never dispatches');
        }
        const deniedBearer = await start({}, { headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' } });
        assert.equal(deniedBearer.status, 403);
        const previousRunId = read().qualification?.runId;
        const response = await start();
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal(calls - before, 4);
        assert.equal(read().qualification?.status, 'enabled');
        assert.equal(controller.catalogue?.().accepts(read().publicModelId), true);
        const replay = await start({ previousRunId });
        assert.equal(replay.status, 400, await replay.text());
        assert.equal(calls - before, 4, 'replaying completed approval never earns another suite');
        const keys = [...runtime.service.model().records.values()].filter((record) => record.name === 'Custom model qualification');
        const key = keys.at(-1)!;
        assert.equal(key.status, 'revoked');
        const entries = await runtime.spend.settlements({ scope: { kind: 'key', id: key.keyId }, limit: 10 });
        assert.equal(entries.length, 4);
        assert.ok(entries.every((entry) => entry.priceSource === 'deployment' && entry.priceVersion === read().revision && entry.costNanoUsd === 379_000 && entry.pricing === 'priced'), JSON.stringify(entries));
        assert.equal(entries.reduce((sum, entry) => sum + entry.costNanoUsd, 0), 1_516_000);
        assert.doesNotMatch(await response.text(), /tokedex_ik_|credentialBinding|qualification-base|tool_calls|arguments/);
        if (withCredential) {
          const revision = read().revision;
          await putCredential('synthetic-after');
          assert.equal(read().revision, revision);
          assert.equal(read().qualification?.status, 'enabled', 'stored evidence alone is not current serving authority');
          const status = await root.request('http://localhost/control/v1/catalogue/custom-models', { headers });
          assert.equal(status.status, 200);
          const view = await status.json() as { customModels: { publicModelId: string; status: string; problem?: { code: string } }[] };
          const row = view.customModels.find((value) => value.publicModelId === read().publicModelId)!;
          assert.equal(row.status, 'disabled');
          assert.equal(row.problem?.code, 'stale_qualification');
          assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
          assert.equal(calls - before, 4, 'rotation and authoritative status reads never probe the endpoint');
        }
        await remove();
      }
      for (const capUsd of ['0.100000001', '0.50', '1', '5', '10', '1234567', '9007199.254740991']) {
        await add('openai.chat-completions');
        const before = calls;
        const response = await start({ capUsd });
        assert.equal(response.status, 400, await response.text());
        assert.equal(calls, before, 'the server product cap applies to browser callers too');
        await remove();
      }
      await add('openai.chat-completions');
      const estimate = read().qualificationEstimateUsd!;
      const nano = BigInt(estimate.replace('.', ''));
      const shortCap = `${(nano - 1n) / 1_000_000_000n}.${((nano - 1n) % 1_000_000_000n).toString().padStart(9, '0')}`;
      const beforeCap = calls;
      assert.equal((await start({ capUsd: shortCap })).status, 400);
      assert.equal(read().qualification?.failure, 'cap_exceeded');
      assert.equal(calls, beforeCap);
      assert.equal((await start({ capUsd: estimate })).status, 200, 'exact estimate is admitted');
      assert.equal(calls - beforeCap, 4);
      await remove();
      await add('openai.chat-completions', { free: true }, true);
      const missingState = controller.state();
      const missingKeys = { ...missingState.sealedKeys };
      delete missingKeys['AA_OPERATOR_KEY_QUALIFICATION'];
      controller.apply({ ...missingState, sealedKeys: missingKeys });
      const beforeMissing = calls;
      assert.equal((await start()).status, 400);
      assert.equal(read().qualification?.failure, 'missing_credential');
      assert.equal(calls, beforeMissing, 'a missing required credential is not a no-auth endpoint');
      await remove();
      for (const [status, expected, index, check] of [[401, 'upstream_auth', 0, 'history'], [403, 'upstream_auth', 1, 'streaming'], [404, 'upstream_not_found', 2, 'function_call'],
        [429, 'upstream_rate_limited', 3, 'function_result'], [500, 'upstream_error', 0, 'history'], [503, 'upstream_error', 1, 'streaming']] as const) {
          await add('openai.chat-completions');
          httpFailure = status; failCall = index + 1; runCalls = 0;
          const logStart = diagnosticLogs.length;
          assert.equal((await start()).status, 400);
          assert.equal(read().qualification?.failure, expected, `actual upstream ${status}`);
          assert.equal(read().qualification?.failedCheck, check);
          assert.equal(runCalls, index + 1, 'no retries or remaining checks after failure');
          const records = diagnosticLogs.slice(logStart);
          const attempt = records.at(-2)!;
          assert.equal(attempt.event, 'qualification_check');
          assert.equal(attempt.check, check);
          assert.equal(attempt.upstreamStatus, status);
          assert.ok(attempt.gatewayStatus && attempt.requestId && attempt.latencyMs! >= 0);
          assert.equal(records[0]!.event, 'qualification_start');
          assert.equal(records.at(-1)!.event, 'qualification_end');
          assert.equal(records.at(-1)!.reason, expected);
          assert.ok(records.every((entry) => entry.runId === read().qualification?.runId));
          const statusResponse = await root.request('http://localhost/control/v1/catalogue/custom-models', { headers });
          const statusView = await statusResponse.json() as { customModels: { qualification?: { failure: string; failedCheck: string } }[] };
          assert.deepEqual(statusView.customModels[0]!.qualification, { status: 'failed', failure: expected, failedCheck: check });
          httpFailure = undefined;
          await remove();
      }
      assert.equal(ordinaryLogs.length, 0, 'private qualification never invokes ordinary raw candidate logging');
      assert.doesNotMatch(JSON.stringify(diagnosticLogs), /provider-body-secret-sentinel|provider-id-secret-sentinel|private\.example|operator-secret|Bearer|arguments/);
      await add('openai.responses', { free: true });
      const free = await start({ capUsd: '0.000000001' });
      assert.equal(free.status, 200, await free.text());
      await remove();
      await add('openai.responses', null);
      const beforeAbsent = calls;
      const absent = await start();
      assert.equal(absent.status, 400, await absent.text());
      assert.equal(calls, beforeAbsent, 'absent price is not free');
      await remove();
      await add('anthropic.messages', { input: '2', output: '9' }, false, 16);
      const beforeCeiling = calls;
      const overCeiling = await start();
      assert.equal(overCeiling.status, 400, await overCeiling.text());
      assert.equal(calls - beforeCeiling, 4);
      assert.equal(read().qualification?.status, 'failed', 'an endpoint ignoring its output ceiling cannot earn enabled evidence');
      await remove();
      for (const failure of ['wrong-result', 'missing-usage', 'stream-error', 'accounting-wrong', 'accounting-unavailable', 'candidate-unavailable'] as const) {
        mode = failure;
        await add('openai.chat-completions');
        const before = calls;
        const response = await start();
        assert.equal(response.status, 400, await response.text());
        assert.equal(calls - before, failure === 'candidate-unavailable' ? 0 : failure === 'missing-usage' ? 1 : failure === 'stream-error' ? 2 : 4);
        assert.equal(read().qualification?.status, 'failed');
        if (failure === 'stream-error') {
          assert.equal(read().qualification?.failure, 'protocol_mismatch');
          assert.equal(read().qualification?.failedCheck, 'streaming');
          const check = diagnosticLogs.at(-2)!;
          assert.equal(check.gatewayStatus, 200, 'postcommit stream failure keeps the committed gateway status');
          assert.equal(check.upstreamStatus, undefined, 'a stream error frame is not an upstream HTTP 5xx');
          assert.ok(check.latencyMs! >= 20, 'check latency includes consumption, not just response headers');
        }
        assert.equal(editor.list(persisted.at(-1)!)[0]!.qualification?.status, 'failed');
        assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
        await remove();
      }
      mode = 'hold';
      await add('openai.chat-completions');
      let held!: () => void;
      const holding = new Promise<void>((resolve) => { held = resolve; });
      onHold = held;
      const before = calls;
      const running = start();
      await holding;
      const duplicate = await start();
      assert.equal(duplicate.status, 400, await duplicate.text());
      assert.equal(calls - before, 2);
      const cancelled = await post(`/compiled/custom-models/${read().publicModelId}/qualification/cancel`, { runId: read().qualification?.runId });
      assert.equal(cancelled.status, 200, await cancelled.text());
      assert.equal((await running).status, 400);
      assert.equal(read().qualification?.failure, 'cancelled');
      assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
      assert.equal(calls - before, 2);
      assert.equal(editor.list(persisted.at(-1)!)[0]!.qualification?.failure, 'cancelled');
      const cancelledRestart = createCompiledGatewayController(persisted.at(-1)!, { createDeps: (state) => createCompiledGatewayDepsFromStore(depsFor(state)) });
      try { assert.equal(cancelledRestart.catalogue?.().accepts(read().publicModelId), false, 'accepted cancellation stays unavailable after restart'); }
      finally { await cancelledRestart.close(); }
      await remove();
      for (const mutation of ['edit', 'credential-rotation', 'timeout', 'session-expiry'] as const) {
        if (mutation === 'credential-rotation') await putCredential('synthetic-before');
        await add('openai.chat-completions', { input: '2', output: '9' }, mutation === 'credential-rotation');
        const held = new Promise<void>((resolve) => { onHold = resolve; });
        const runTimeout = new AbortController();
        const timeoutMock = mutation === 'timeout' ? vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds: number) => milliseconds === 5 * 60_000 ? runTimeout.signal : originalTimeout(milliseconds)) : undefined;
        const before = calls;
        const running = start();
        await held;
        timeoutMock?.mockRestore();
        if (mutation === 'edit') {
          const response = await root.request(`http://localhost/control/compiled/custom-models/${read().publicModelId}`, { method: 'PUT', headers,
            body: JSON.stringify({ revision: read().revision, declaration: { publicModelId: read().publicModelId, baseUrl: `http://vllm.test:${port}`, upstreamModelId: 'replacement-upstream', protocol: 'openai.chat-completions', price: { input: '7', output: '3' } } }) });
          assert.equal(response.status, 200, await response.text());
        } else if (mutation === 'credential-rotation') await putCredential('synthetic-after');
        else if (mutation === 'timeout') runTimeout.abort(new DOMException('synthetic deadline', 'TimeoutError'));
        else harness.now += 24 * 60 * 60_000;
        releaseHeld?.();
        const response = await running;
        assert.equal(response.status, mutation === 'session-expiry' ? 403 : 400, await response.text());
        assert.equal(calls - before, 2, 'mutation or lost session cannot earn remaining calls');
        assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
        if (mutation === 'edit') assert.equal(read().qualification?.status, 'pending', 'failed old run never replaces the edited declaration');
        if (mutation === 'credential-rotation') assert.equal(read().qualification?.failure, 'stale');
        if (mutation === 'timeout') assert.equal(read().qualification?.failure, 'timeout');
        if (mutation === 'session-expiry') break;
        await remove();
      }
      harness.now = Date.now();
      headers = await signIn({ plane }, null, undefined, 'http://localhost');
      await remove();
      for (const interruption of ['cancel', 'disconnect'] as const) {
        await add('openai.chat-completions');
        // Arm only after the claim commits: the held intent is the final
        // enabled publication, not the initial testing claim or upstream I/O.
        const before = calls;
        const disconnect = new AbortController();
        const held = new Promise<void>((resolve) => {
          onHold = () => { holdFinalAudit = resolve; releaseHeld?.(); };
        });
        const running = start({}, { signal: disconnect.signal });
        await held;
        const pendingCancel = interruption === 'cancel'
          ? post(`/compiled/custom-models/${read().publicModelId}/qualification/cancel`, { runId: read().qualification?.runId }) : undefined;
        if (interruption === 'disconnect') disconnect.abort();
        for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
        // A terminal commit has already won. Cancellation must refuse rather
        // than claim success, even while its final audit intent is held.
        releaseFinalAudit?.();
        const response = await running;
        assert.equal(response.status, 200, await response.text());
        if (pendingCancel !== undefined) {
          const cancelled = await pendingCancel;
          assert.equal(cancelled.status, 400, await cancelled.text());
        }
        assert.equal(calls - before, 4, 'terminal arbitration never earns a fifth call');
        assert.equal(read().qualification?.status, 'enabled');
        assert.equal(editor.list(persisted.at(-1)!)[0]!.qualification?.status, 'enabled', 'durable and active terminal decisions agree');
        const restarted = createCompiledGatewayController(persisted.at(-1)!, { createDeps: (state) => createCompiledGatewayDepsFromStore(depsFor(state)) });
        try { assert.equal(restarted.catalogue?.().accepts(read().publicModelId), true); }
        finally { await restarted.close(); }
        assert.equal([...runtime.service.model().records.values()].filter((record) => record.name === 'Custom model qualification').at(-1)!.status, 'revoked');
        await remove();
      }
    });
    qualification('a qualification run keeps one session, and an edit to the headers needs a new run', async () => {
      mode = 'normal';
      const declaration = { publicModelId: 'production-native-candidate', upstreamModelId: 'invented-upstream', protocol: 'openai.chat-completions', baseUrl: `http://vllm.test:${port}`,
        price: { input: '2', output: '9' }, sessionHeader: 'x-upstream-session' };
      const saved = await post('/compiled/custom-models', declaration);
      assert.equal(saved.status, 201, await saved.clone().text());
      try {
        const sessions: unknown[] = [];
        for (const headers of [undefined, { 'x-team': 'research' }]) {
          if (headers !== undefined) {
            const edited = await root.request(`http://localhost/control/compiled/custom-models/${read().publicModelId}`, { method: 'PUT', headers: controlHeaders(),
              body: JSON.stringify({ revision: read().revision, declaration: { ...declaration, headers } }) });
            assert.equal(edited.status, 200, await edited.clone().text());
            assert.equal(read().qualification?.status, 'pending');
            assert.deepEqual(read().headers, headers);
          }
          const before = upstreamSessions.length;
          const run = await start();
          assert.equal(run.status, 200, await run.clone().text());
          assert.equal(read().qualification?.status, 'enabled');
          const sent = upstreamSessions.slice(before);
          assert.equal(sent.length, 4);
          assert.equal(new Set(sent).size, 1, 'the four checks share one session');
          assert.match(String(sent[0]), /^ses_[0-9a-f]{32}$/);
          sessions.push(sent[0]);
        }
        assert.notEqual(sessions[0], sessions[1], 'another run is another session');
      } finally { await remove(); }
    });
    qualification('human device start returns its exact accepted run before completion and cancels only that run', async () => {
      await seedIdentity(harness.store);
      await runtime.service.serialiser.run(() => runtime.service.refreshUnserialized());
      const human = await signIn({ plane }, ADMIN_USER, undefined, 'http://localhost');
      const secret = 'd'.repeat(43);
      const cliPost = (path: string, body: unknown, device?: string) => root.request(`http://localhost${path}`, { method: 'POST',
        headers: { 'content-type': 'application/json', ...(device === undefined ? {} : { 'X-TOKEDEX-Qualification-Session': device }) }, body: JSON.stringify(body) });
      const begin = await cliPost('/control/v1/qualification-device/start', { secret });
      assert.equal(begin.status, 200, await begin.clone().text());
      const { code } = await begin.json() as { code: string };
      const approve = await root.request('http://localhost/auth/v1/qualification-device/approve', { method: 'POST', headers: human, body: JSON.stringify({ code, consent: true }) });
      assert.equal(approve.status, 200, await approve.clone().text());
      assert.equal((await cliPost('/control/v1/qualification-device/redeem', { code, secret })).status, 200);
      const device = `${code}.${secret}`;
      await add('openai.chat-completions');
      mode = 'hold';
      const held = new Promise<void>((resolve) => { onHold = resolve; });
      const before = calls;
      const response = await start({}, { headers: { 'content-type': 'application/json', 'X-TOKEDEX-Qualification-Session': device } });
      assert.equal(response.status, 202, await response.clone().text());
      const accepted = await response.json() as { runId: string; publicModelId: string; status: string };
      assert.equal(accepted.runId, read().qualification?.runId);
      assert.equal(accepted.status, 'testing');
      await held;
      assert.equal((await cliPost(`/control/compiled/custom-models/${accepted.publicModelId}/qualification/cancel`, { runId: 'wrong-run' }, device)).status, 400);
      assert.equal(read().qualification?.status, 'testing');
      assert.equal((await cliPost(`/control/compiled/custom-models/${accepted.publicModelId}/qualification/cancel`, { runId: accepted.runId }, device)).status, 200);
      releaseHeld?.();
      assert.equal(read().qualification?.failure, 'cancelled');
      assert.equal(calls - before, 2);
      mode = 'normal';
      const next = await start({}, { headers: { 'content-type': 'application/json', 'X-TOKEDEX-Qualification-Session': device } });
      assert.equal(next.status, 202, await next.clone().text());
      const nextRun = await next.json() as { runId: string };
      assert.notEqual(nextRun.runId, accepted.runId);
      for (let wait = 0; wait < 100 && read().qualification?.status === 'testing'; wait++) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(read().qualification?.status, 'enabled');
      assert.equal(read().qualification?.runId, nextRun.runId);
      const key = [...runtime.service.model().records.values()].filter((record) => record.name === 'Custom model qualification').at(-1)!;
      assert.equal(key.owner.userId, ADMIN_USER);
      assert.equal(key.status, 'revoked');
      await remove();
      for (const boundary of ['next-native-call', 'final-publication'] as const) {
        const previous = new Set((await plane.sessions.list(ADMIN_USER)).map((session) => session.id));
        const human = await signIn({ plane }, ADMIN_USER, undefined, 'http://localhost');
        const parent = (await plane.sessions.list(ADMIN_USER)).find((session) => !previous.has(session.id))!;
        const begin = await cliPost('/control/v1/qualification-device/start', { secret });
        const { code } = await begin.json() as { code: string };
        const approval = await root.request('http://localhost/auth/v1/qualification-device/approve', { method: 'POST', headers: human, body: JSON.stringify({ code, consent: true }) });
        assert.equal(approval.status, 200, await approval.clone().text());
        assert.equal((await cliPost('/control/v1/qualification-device/redeem', { code, secret })).status, 200);
        const credential = `${code}.${secret}`;
        await add('openai.chat-completions');
        mode = 'hold';
        const held = new Promise<void>((resolve) => { onHold = resolve; });
        const before = calls;
        const response = await start({}, { headers: { 'content-type': 'application/json', 'X-TOKEDEX-Qualification-Session': credential } });
        assert.equal(response.status, 202, await response.clone().text());
        const accepted = await response.json() as { runId: string };
        await held;
        if (boundary === 'next-native-call') await plane.sessions.revoke(ADMIN_USER, parent.id);
        else afterReply = async () => { if (calls - before === 4) await plane.sessions.revoke(ADMIN_USER, parent.id); };
        releaseHeld?.();
        for (let wait = 0; wait < 100 && read().qualification?.status === 'testing'; wait++) await new Promise((resolve) => setTimeout(resolve, 50));
        afterReply = undefined;
        assert.equal(read().qualification?.runId, accepted.runId);
        assert.equal(read().qualification?.status, 'failed', boundary);
        assert.equal(calls - before, boundary === 'next-native-call' ? 2 : 4, 'revoked authority cannot earn another native call or enabled evidence');
        assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
        assert.equal((await root.request('http://localhost/control/compiled/custom-models', { headers: { 'X-TOKEDEX-Qualification-Session': credential } })).status, 401);
        assert.equal([...runtime.service.model().records.values()].filter((record) => record.name === 'Custom model qualification').at(-1)!.status, 'revoked');
        await remove();
      }
    });
    qualification('shutdown stops an active run before its remaining calls', async () => {
      mode = 'hold';
      await add('openai.chat-completions');
      const heldForShutdown = new Promise<void>((resolve) => { onHold = resolve; });
      const beforeShutdown = calls;
      const shuttingDown = start();
      await heldForShutdown;
      await control.closeQualifications();
      releaseHeld?.();
      assert.equal((await shuttingDown).status, 400);
      assert.equal(read().qualification?.failure, 'cancelled');
      assert.equal(calls - beforeShutdown, 2, 'shutdown stops an active run before its remaining calls');
      assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
      assert.ok([...runtime.service.model().records.values()].filter((record) => record.name === 'Custom model qualification').every((record) => record.status === 'revoked'));
    });
    afterAll(async () => {
      releaseFinalAudit?.();
      await control.closeQualifications();
      await controller.close();
      await plane.alerts.close();
      await harness.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    });
  });
}

const toLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
  callback(null, [{ address: '127.0.0.1', family: 4 }]);
};

export function request(path: string, init: RequestInit = {}): Request {
  return new Request(`http://gateway.test${path}`, {
    ...init,
    headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

export function emptyState(): StoreState {
  return initializeAdminState({
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } },
    keys: {},
  } as StoreState, installed);
}

/** A gateway started on `state` with one startup policy for both serving and the admin API. */
export function gateway(state: StoreState, policy: typeof POLICY) {
  const controller = createCompiledGatewayController(state, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({
      state: next, baseEnv: ENV, authority: resolveAdminState(next, installed), installed: installed.authority,
      operatorModels: { policy, resolve: toLoopback },
    }),
  });
  const persisted: StoreState[] = [];
  const app = createControlPlaneApp({
    controller,
    masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV),
    persist: (next) => { persisted.push(next); },
    custody: testCredentialCustody(),
    env: ENV,
    customModels: createAdminCustomModelManager(installed, { policy, reservedCredentialNames: RESERVED }),
  });
  return { app, controller, persisted };
}

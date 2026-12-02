// The relay the built Node gateway launcher dispatches through: claims,
// cancellation, hop framing and gzip. The launcher's own run of every sealed
// offline cell is split across built-node-cli.launcher-*.gateway-artifact.ts;
// the other built Node CLI cases are in the sibling built-node-cli.*.gateway-artifact.ts files.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { describe, test } from 'vitest';
import { nativeResponseForCell, runtimeBinding } from './built-node-cli-artifact.js';
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2 } from './cohort-v2.js';
import { createExternalGatewayExecutorPortsV2 } from './external-gateway-executor-v2.js';
import { closeBuiltNodeGatewayV2, createBuiltNodeGatewayExecutionV2, startBuiltNodeGatewayV2 } from './built-node-gateway-v2.js';
import { createPrerequisitePortV2 } from './ports-v2.js';
import { createFinalEvidenceV2, createRunControllerV2 } from './run-controller-v2.js';

test('external relay claims before reads so a concurrent second entry cannot create a second provider attempt', async () => {
  const fixture = await runtimeBinding();
  let nativeCalls = 0;
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: true,
    rawFetch: async () => {
      nativeCalls += 1;
      return Response.json({ id: 'chatcmpl-relay', object: 'chat.completion', created: 1, model: 'gpt-5.6-luna', choices: [{ index: 0, message: { role: 'assistant', content: 'relay' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    },
    gateway: { execute: async ({ proxyEndpoint, nativeRequestPredicate, relayCapability }) => {
      const body = JSON.stringify({ model: nativeRequestPredicate.model, stream: nativeRequestPredicate.stream });
      const headers = { 'content-type': 'application/json', authorization: 'Bearer child-only', 'x-tokedex-post-sdk-relay-capability': relayCapability };
      const [first, second] = await Promise.all([fetch(proxyEndpoint, { method: 'POST', headers, body }), fetch(proxyEndpoint, { method: 'POST', headers, body })]);
      assert.deepEqual([first.status, second.status].sort(), [200, 502]);
      return 'passed';
    } },
  });
  const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
  const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
  await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal });
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.equal(nativeCalls, 1);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
});

test('external relay propagates client cancellation to the controller-counted native transport', async () => {
  const fixture = await runtimeBinding();
  let started!: () => void;
  const rawStarted = new Promise<void>((resolve) => { started = resolve; });
  let receivedSignal: AbortSignal | undefined;
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: true,
    rawFetch: async (_request, init) => new Promise<Response>((_resolve, reject) => {
      receivedSignal = init?.signal ?? undefined;
      started();
      receivedSignal?.addEventListener('abort', () => reject(new Error('client cancelled relay')), { once: true });
    }),
    gateway: { execute: async ({ proxyEndpoint, nativeRequestPredicate, relayCapability }) => {
      const abort = new AbortController();
      const request = fetch(proxyEndpoint, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer child-only', 'x-tokedex-post-sdk-relay-capability': relayCapability }, body: JSON.stringify({ model: nativeRequestPredicate.model, stream: nativeRequestPredicate.stream }), signal: abort.signal }).catch(() => undefined);
      await rawStarted;
      abort.abort();
      await request;
      assert.equal(receivedSignal?.aborted, true);
      return 'passed';
    } },
  });
  const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
  const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
  await assert.rejects(controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal }), /network/u);
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1]);
});

test('controller cancellation stops a gateway that has not yet entered the relay', async () => {
  const fixture = await runtimeBinding();
  let nativeCalls = 0;
  const ports = createExternalGatewayExecutorPortsV2({
    compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: true,
    rawFetch: async () => {
      nativeCalls += 1;
      return Response.json({ unexpected: true });
    },
    gateway: { execute: async ({ signal }) => new Promise<'passed'>((resolve) => {
      signal.addEventListener('abort', () => resolve('passed'), { once: true });
    }) },
  });
  const prerequisite = createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true });
  const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [prerequisite], transport: [ports.transport], executors: [ports.executor] });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 20);
  try {
    await assert.rejects(controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: abort.signal }), /cancelled/u);
  } finally {
    clearTimeout(timer);
  }
  controller.finalize();
  const evidence = createFinalEvidenceV2(controller);
  assert.equal(nativeCalls, 0);
  assert.deepEqual([evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 0, 0]);
  assert.equal(evidence.reason, 'cancelled');
});

// Each mode starts one built CLI, on one cell's budget.
describe('built Node gateway relays fetch-decoded gzip native responses in buffered and streamed modes', () => {
  for (const stream of [false, true]) test(stream ? 'streamed' : 'buffered', async () => {
    const cell = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find(item => item.groupId === 'openai-gpt-5-6-luna-chat' && item.stream === stream)!;
    const fixture = await runtimeBinding({ groupId: cell.groupId, stream });
    const original = nativeResponseForCell(cell);
    const wire = await original.text();
    const compressed = gzipSync(wire);
    let nativeCalls = 0;
    const upstream = createHttpServer((_request, response) => {
      nativeCalls += 1;
      response.writeHead(200, { 'content-type': original.headers.get('content-type') ?? 'application/json', 'content-encoding': 'gzip', 'content-length': compressed.byteLength });
      response.end(compressed);
    });
    upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
    const address = upstream.address(); assert.ok(address !== null && typeof address !== 'string');
    try {
      const ports = createExternalGatewayExecutorPortsV2({ compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: stream,
        gateway: createBuiltNodeGatewayExecutionV2(cell),
        rawFetch: async (_request, init) => {
          const response = await fetch(`http://127.0.0.1:${address.port}/synthetic-provider`, { signal: init?.signal ?? null });
          assert.equal(response.headers.get('content-encoding'), 'gzip');
          assert.equal(response.headers.get('content-length'), String(compressed.byteLength));
          assert.equal(await response.clone().text(), wire, 'Node fetch has decoded bytes while retaining encoded representation headers');
          return response;
        },
      });
      const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true })], transport: [ports.transport], executors: [ports.executor] });
      await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal });
      controller.finalize();
      const evidence = createFinalEvidenceV2(controller);
      assert.equal(evidence.status, 'passed');
      assert.deepEqual([nativeCalls, evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1, 1]);
    } finally { upstream.closeAllConnections(); await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve())); }
  });
});

test('private relay preserves status and application headers while replacing hop framing', async () => {
  for (const status of [201, 429]) {
    const fixture = await runtimeBinding({ groupId: 'openai-gpt-5-6-luna-chat', stream: false });
    const headers = new Headers({
      'content-type': 'application/json', 'content-length': '9999', 'content-encoding': 'synthetic-opaque',
      connection: 'keep-alive, X-Private-Hop', 'x-private-hop': 'must-not-forward',
      'keep-alive': 'timeout=99', 'proxy-authenticate': 'synthetic-proxy-challenge',
      'proxy-authorization': 'synthetic-proxy-authorization', 'proxy-connection': 'keep-alive',
      te: 'trailers', trailer: 'x-upstream-trailer', 'transfer-encoding': 'chunked', upgrade: 'synthetic-upgrade',
      'retry-after': '7', 'cache-control': 'no-store', 'x-application-response': 'preserved',
    });
    headers.append('set-cookie', 'first=synthetic; HttpOnly');
    headers.append('set-cookie', 'second=synthetic; Secure');
    let nativeCalls = 0;
    const body = '{"synthetic":"preserved"}';
    const ports = createExternalGatewayExecutorPortsV2({ compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: false,
      rawFetch: async () => { nativeCalls += 1; return new Response(body, { status, headers }); },
      gateway: { execute: async ({ proxyEndpoint, relayCapability, signal, nativeRequestPredicate }) => {
        const response = await fetch(proxyEndpoint, { method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-tokedex-post-sdk-relay-capability': relayCapability, 'x-tokedex-post-sdk-auth-shape': 'validated' }, body: JSON.stringify({ model: nativeRequestPredicate.model, stream: false }) });
        assert.equal(response.status, status);
        assert.equal(await response.text(), body);
        assert.equal(response.headers.get('content-length'), null);
        assert.equal(response.headers.get('content-encoding'), 'synthetic-opaque', 'unknown coding metadata must remain attached to opaque bytes');
        assert.ok(!response.headers.get('connection')?.toLowerCase().includes('x-private-hop'));
        assert.notEqual(response.headers.get('keep-alive'), 'timeout=99');
        for (const name of ['x-private-hop', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade']) assert.equal(response.headers.get(name), null);
        assert.equal(response.headers.get('retry-after'), '7');
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.headers.get('content-type'), 'application/json');
        assert.equal(response.headers.get('x-application-response'), 'preserved');
        assert.deepEqual(response.headers.getSetCookie(), ['first=synthetic; HttpOnly', 'second=synthetic; Secure']);
        return 'passed';
      } },
    });
    const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true })], transport: [ports.transport], executors: [ports.executor] });
    const run = controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal });
    if (status < 300) assert.equal(await run, 'passed'); else await assert.rejects(run, /http-non2xx/);
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([nativeCalls, evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1, 1]);
    assert.equal(evidence.reason, status < 300 ? 'case-passed' : 'http-non2xx');
  }
});

test('private relay streams fetch-decoded gzip incrementally without waiting for upstream completion', async () => {
  const fixture = await runtimeBinding({ groupId: 'openai-gpt-5-6-luna-chat', stream: true });
  const first = 'data: {"synthetic":"first"}\n\n';
  const last = 'data: [DONE]\n\n';
  const firstCompressed = gzipSync(first); const lastCompressed = gzipSync(last);
  let releaseUpstream!: () => void;
  const released = new Promise<void>(resolve => { releaseUpstream = resolve; });
  let nativeCalls = 0;
  const upstream = createHttpServer((_request, response) => {
    nativeCalls += 1;
    response.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'content-length': firstCompressed.byteLength + lastCompressed.byteLength });
    response.write(firstCompressed);
    void released.then(() => response.end(lastCompressed));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const address = upstream.address(); assert.ok(address !== null && typeof address !== 'string');
  try {
    const ports = createExternalGatewayExecutorPortsV2({ compiled: fixture.compiled, caseBinding: fixture.caseBinding, binding: fixture.portBinding, nativeStream: true,
      rawFetch: (_request, init) => fetch(`http://127.0.0.1:${address.port}/synthetic-stream`, { signal: init?.signal ?? null }),
      gateway: { execute: async ({ proxyEndpoint, relayCapability, signal, nativeRequestPredicate }) => {
        const response = await fetch(proxyEndpoint, { method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-tokedex-post-sdk-relay-capability': relayCapability, 'x-tokedex-post-sdk-auth-shape': 'validated' }, body: JSON.stringify({ model: nativeRequestPredicate.model, stream: true }) });
        assert.equal(response.headers.get('content-encoding'), null);
        assert.equal(response.headers.get('content-length'), null);
        const reader = response.body!.getReader(); const decoder = new TextDecoder();
        let wire = '';
        while (wire.length < first.length) { const next = await reader.read(); assert.equal(next.done, false); wire += decoder.decode(next.value, { stream: true }); }
        assert.equal(wire, first, 'downstream sees the first decoded frame while upstream completion is gated');
        releaseUpstream();
        for (;;) { const next = await reader.read(); if (next.done) break; wire += decoder.decode(next.value, { stream: true }); }
        assert.equal(wire, first + last);
        return 'passed';
      } },
    });
    const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: [createPrerequisitePortV2({ binding: fixture.portBinding, acquire: () => true })], transport: [ports.transport], executors: [ports.executor] });
    assert.equal(await controller.run({ caseId: fixture.caseBinding.authority.scenario.caseId, callNumber: 1, validateRequest: () => undefined, signal: new AbortController().signal }), 'passed');
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual([nativeCalls, evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls], [1, 1, 1, 1]);
  } finally { releaseUpstream(); upstream.closeAllConnections(); await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve())); }
});

// The launcher and rich parts run their cells at once (artifact-cell-test.ts):
// each cell's gateway must own its port and its state directory.
test('two built Node gateways started at once get distinct ports and state directories', async () => {
  const signal = AbortSignal.timeout(30_000);
  const started = await Promise.allSettled([0, 1].map(() => startBuiltNodeGatewayV2({ preload: () => '', signal })));
  const gateways = started.flatMap((outcome) => outcome.status === 'fulfilled' ? [outcome.value] : []);
  try {
    for (const outcome of started) if (outcome.status === 'rejected') throw outcome.reason;
    const [first, second] = gateways as [typeof gateways[number], typeof gateways[number]];
    assert.notEqual(first.port, second.port);
    assert.notEqual(first.home, second.home);
    for (const gateway of gateways) {
      await access(`${gateway.home}/.tokedex`);
      const ready = await fetch(`http://127.0.0.1:${gateway.port}/readyz`);
      assert.equal(ready.status, 200);
    }
    // A cancelled startup can leave the cleanup path a child that already exited by signal.
    const exited = once(first.child, 'exit');
    first.child.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
  } finally {
    await Promise.all(gateways.map(closeBuiltNodeGatewayV2));
  }
  for (const gateway of gateways) await assert.rejects(access(gateway.home), { code: 'ENOENT' });
});

import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ApiError, GoogleGenAI } from '@google/genai';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createInMemoryProviderFileStore } from '@tokedex/ports';
import { testStaticAuthentication } from '../../../engine/src/catalogue/compiled-authentication.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import type { RequestLogEntry } from '../logging/logger.js';
import { COMPILED_GATEWAY_TEST_INPUT, compiledGatewayTestValidator, createCompiledGatewayTestComposition } from './app.fixtures.js';
import { createCompiledGatewayApp, type CompiledGatewayDeps } from './app.js';
import { startCompiledNodeGateway } from './node.js';
import { compiledGoogleGenerateContentBinding, compiledOpenAiChatBinding } from './standard-bindings.js';

// Google's Files API through the gateway, driven by Google's own SDK: an
// upload goes through to Google under the gateway's key in the SDK's own
// chunks, each key sees and reads only its own files, and a prompt may name
// only a file its key uploaded here.

const ENV = { TOKEDEX_VERIFIER_ROOT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
const GOOGLE_MODEL = 'fixture-google-thinking-budget';
const GOOGLE_PUBLIC_MODEL = 'fixture/fixture-google-thinking-budget';
const ORIGIN = 'https://generativelanguage.googleapis.com';
const GENERATED = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'Seen.' }] }, finishReason: 'STOP', index: 0 }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
  modelVersion: GOOGLE_MODEL,
};

interface UpstreamCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly bytes: number;
  readonly json?: Record<string, unknown>;
}

/** Google's Files API and generateContent, in memory. */
function fakeGoogle(options: { readonly expiresInMs?: number } = {}) {
  const calls: UpstreamCall[] = [];
  const sessions = new Map<string, { received: number; displayName?: string; mimeType: string; declared: number }>();
  const files = new Map<string, Record<string, unknown>>();
  let next = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = init?.body;
    const bytes = body instanceof Uint8Array ? body.byteLength : typeof body === 'string' ? Buffer.byteLength(body) : 0;
    const json = typeof body === 'string' && body !== '' ? JSON.parse(body) as Record<string, unknown> : undefined;
    calls.push({ method, url: url.href, headers, bytes, ...(json === undefined ? {} : { json }) });
    assert.equal(url.origin, ORIGIN);
    assert.equal(headers.get('x-goog-api-key'), 'gateway-google-key', 'every call to Google carries the gateway\'s own key');
    if (url.pathname === '/upload/v1beta/files' && url.searchParams.get('upload_id') === null) {
      const id = `session-${next += 1}`;
      const file = (json?.['file'] ?? {}) as { displayName?: string };
      sessions.set(id, { received: 0, mimeType: headers.get('x-goog-upload-header-content-type') ?? 'application/octet-stream', declared: Number(headers.get('x-goog-upload-header-content-length')), ...(file.displayName === undefined ? {} : { displayName: file.displayName }) });
      return new Response(null, { status: 200, headers: { 'x-goog-upload-url': `${ORIGIN}/upload/v1beta/files?upload_id=${id}&upload_protocol=resumable`, 'x-goog-upload-status': 'active' } });
    }
    if (url.pathname === '/upload/v1beta/files') {
      const session = sessions.get(url.searchParams.get('upload_id') ?? '');
      if (session === undefined) return Response.json({ error: { code: 404, message: 'Upload not found.', status: 'NOT_FOUND' } }, { status: 404 });
      assert.equal(Number(headers.get('x-goog-upload-offset')), session.received, 'chunks arrive in order');
      session.received += bytes;
      if (!(headers.get('x-goog-upload-command') ?? '').includes('finalize')) return new Response(null, { status: 200, headers: { 'x-goog-upload-status': 'active' } });
      const name = `files/upload${next += 1}`;
      const file = {
        name, mimeType: session.mimeType, sizeBytes: String(session.received),
        createTime: '2026-11-23T00:00:00Z', updateTime: '2026-11-23T00:00:00Z',
        expirationTime: new Date(Date.now() + (options.expiresInMs ?? 48 * 3_600_000)).toISOString(),
        uri: `${ORIGIN}/v1beta/${name}`, state: 'PROCESSING', source: 'UPLOADED',
        ...(session.displayName === undefined ? {} : { displayName: session.displayName }),
      };
      files.set(name, file);
      return Response.json({ file }, { headers: { 'x-goog-upload-status': 'final' } });
    }
    const file = /^\/v1beta\/(files\/[a-z0-9-]+)$/u.exec(url.pathname)?.[1];
    if (file !== undefined && method === 'GET') {
      const found = files.get(file);
      if (found === undefined) return Response.json({ error: { code: 404, message: `File ${file} not found.`, status: 'NOT_FOUND' } }, { status: 404 });
      return Response.json({ ...found, state: 'ACTIVE' });
    }
    if (file !== undefined && method === 'DELETE') {
      return files.delete(file) ? Response.json({}) : Response.json({ error: { code: 404, message: 'gone', status: 'NOT_FOUND' } }, { status: 404 });
    }
    if (url.pathname.endsWith(':generateContent')) return Response.json(GENERATED);
    throw new Error(`unexpected Google call: ${method} ${url.href}`);
  };
  return { fetch, calls, files };
}

function gatewayDeps(google: ReturnType<typeof fakeGoogle>, extra: Partial<CompiledGatewayDeps> = {}): CompiledGatewayDeps & { readonly keys: readonly { readonly token: string }[] } {
  const validated = compiledGatewayTestValidator.validate(COMPILED_GATEWAY_TEST_INPUT);
  const keys = [mintVirtualKey(0, ENV), mintVirtualKey(1, ENV)];
  return {
    keys,
    tenantId: validated.tenantId,
    compiled: {
      input: COMPILED_GATEWAY_TEST_INPUT,
      composition: createCompiledGatewayTestComposition(),
      ports: {
        authentication: testStaticAuthentication(() => () => 'gateway-google-key'),
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl: google.fetch,
      },
    },
    bindings: [compiledGoogleGenerateContentBinding(), compiledOpenAiChatBinding()],
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) }, virtualKeys: keys.map((key) => key.entry) },
    ...extra,
  };
}

async function withGateway(
  body: (sdk: (key: number) => GoogleGenAI, context: { readonly google: ReturnType<typeof fakeGoogle>; readonly base: string; readonly keys: readonly { readonly token: string }[]; readonly logs: RequestLogEntry[] }) => Promise<void>,
  options: { readonly google?: ReturnType<typeof fakeGoogle>; readonly deps?: Partial<CompiledGatewayDeps> } = {},
): Promise<void> {
  const google = options.google ?? fakeGoogle();
  const logs: RequestLogEntry[] = [];
  const deps = gatewayDeps(google, { logger: (entry) => logs.push(entry), ...options.deps });
  const gateway = await startCompiledNodeGateway(deps, { port: 0, hostname: '127.0.0.1' });
  const base = `http://127.0.0.1:${gateway.port}`;
  try {
    await body((key) => new GoogleGenAI({ apiKey: deps.keys[key]!.token, httpOptions: { baseUrl: base, apiVersion: 'v1' } }), { google, base, keys: deps.keys, logs });
  } finally {
    await gateway.close();
  }
}

const blob = (bytes: number, type = 'video/mp4') => new Blob([new Uint8Array(bytes).fill(7)], { type });


test('each key lists, reads and deletes only its own files, and another key\'s answers as missing', async () => {
  await withGateway(async (sdk, { google }) => {
    const mine = await sdk(0).files.upload({ file: blob(10, 'image/png'), config: { mimeType: 'image/png' } });
    await sdk(1).files.upload({ file: blob(20, 'image/png'), config: { mimeType: 'image/png' } });
    const listed: string[] = [];
    for await (const file of await sdk(0).files.list()) listed.push(file.name!);
    assert.deepEqual(listed, [mine.name]);
    const read = await sdk(0).files.get({ name: mine.name! });
    assert.equal(read.state, 'ACTIVE', 'a read refreshes the file from Google');
    await assert.rejects(sdk(1).files.get({ name: mine.name! }), (error: unknown) => error instanceof ApiError && error.status === 404);
    await assert.rejects(sdk(1).files.delete({ name: mine.name! }), (error: unknown) => error instanceof ApiError && error.status === 404);
    assert.ok(google.files.has(mine.name!), 'another key\'s delete never reaches Google');
    await sdk(0).files.delete({ name: mine.name! });
    assert.equal(google.files.has(mine.name!), false);
    await assert.rejects(sdk(0).files.get({ name: mine.name! }), (error: unknown) => error instanceof ApiError && error.status === 404);
  });
});


test('an upload past the key\'s byte ceiling is refused before any bytes move, and deleting frees the room', async () => {
  await withGateway(async (sdk, { google }) => {
    const first = await sdk(0).files.upload({ file: blob(600), config: { mimeType: 'video/mp4' } });
    await assert.rejects(sdk(0).files.upload({ file: blob(500), config: { mimeType: 'video/mp4' } }), /file storage is full|429|413/u);
    assert.equal(google.calls.filter((call) => call.url.includes('upload_id=')).length, 1, 'the refused upload sent no bytes');
    await sdk(1).files.upload({ file: blob(900), config: { mimeType: 'video/mp4' } });
    await sdk(0).files.delete({ name: first.name! });
    await sdk(0).files.upload({ file: blob(900), config: { mimeType: 'video/mp4' } });
  }, { deps: { providerFileStore: createInMemoryProviderFileStore({ maxBytesPerOwner: 1_000 }) } });
});

test('a chunk may not run past the size its upload declared', async () => {
  await withGateway(async (_sdk, { base, keys, google }) => {
    const headers = { 'x-goog-api-key': keys[0]!.token };
    const started = await fetch(`${base}/upload/v1beta/files`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start', 'x-goog-upload-header-content-length': '10', 'x-goog-upload-header-content-type': 'text/plain' },
      body: JSON.stringify({ file: { displayName: 'notes' } }),
    });
    assert.equal(started.status, 200, await started.clone().text());
    const uploadUrl = started.headers.get('x-goog-upload-url')!;
    assert.match(uploadUrl, /\/upload\/v1beta\/files\?upload_id=[A-Za-z0-9_-]+$/u);
    assert.doesNotMatch(uploadUrl, /session-/u, 'Google\'s own session URL stays with the gateway');
    const over = await fetch(uploadUrl, { method: 'POST', headers: { ...headers, 'x-goog-upload-command': 'upload, finalize', 'x-goog-upload-offset': '0' }, body: new Uint8Array(11) });
    assert.equal(over.status, 413, await over.text());
    const stranger = await fetch(uploadUrl, { method: 'POST', headers: { 'x-goog-api-key': keys[1]!.token, 'x-goog-upload-command': 'upload, finalize', 'x-goog-upload-offset': '0' }, body: new Uint8Array(10) });
    assert.equal(stranger.status, 404, 'another key cannot finish the upload');
    const done = await fetch(uploadUrl, { method: 'POST', headers: { ...headers, 'x-goog-upload-command': 'upload, finalize', 'x-goog-upload-offset': '0' }, body: new Uint8Array(10) });
    assert.equal(done.status, 200, await done.clone().text());
    assert.equal(done.headers.get('x-goog-upload-status'), 'final');
    assert.equal(((await done.json()) as { file: { sizeBytes: string } }).file.sizeBytes, '10');
    assert.equal(google.calls.filter((call) => call.url.includes('upload_id=')).length, 1);
  });
});

test('Files answer in Google\'s envelope, refuse a file name the caller picks, and leave OpenAI\'s /v1/files to OpenAI clients', async () => {
  await withGateway(async (_sdk, { base, keys, logs }) => {
    const named = await fetch(`${base}/upload/v1beta/files`, {
      method: 'POST',
      headers: { 'x-goog-api-key': keys[0]!.token, 'content-type': 'application/json', 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start', 'x-goog-upload-header-content-length': '10' },
      body: JSON.stringify({ file: { name: 'files/chosen' } }),
    });
    assert.equal(named.status, 400);
    assert.equal(((await named.json()) as { error: { status: string } }).error.status, 'INVALID_ARGUMENT');
    const register = await fetch(`${base}/v1/files:register`, { method: 'POST', headers: { 'x-goog-api-key': keys[0]!.token } });
    assert.equal(register.status, 404);
    assert.equal(((await register.json()) as { error: { status: string } }).error.status, 'NOT_FOUND');
    const openAi = await fetch(`${base}/v1/files`, { headers: { authorization: `Bearer ${keys[0]!.token}` } });
    assert.equal(openAi.status, 404);
    assert.equal(logs.some((entry) => entry.route === 'compiled:gemini-files:start' && entry.status === 400), true);
  });
});

test('the Files store is shared across requests but not across gateways built without one', async () => {
  const google = fakeGoogle();
  const deps = gatewayDeps(google);
  const first = createCompiledGatewayApp(deps);
  const second = createCompiledGatewayApp(deps);
  const headers = { 'x-goog-api-key': deps.keys[0]!.token };
  const start = (app: typeof first.app) => app.request('/upload/v1beta/files', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start', 'x-goog-upload-header-content-length': '4' }, body: '{}',
  });
  const started = await start(first.app);
  const uploadPath = new URL(started.headers.get('x-goog-upload-url')!);
  const finish = (app: typeof first.app) => app.request(`${uploadPath.pathname}${uploadPath.search}`, { method: 'POST', headers: { ...headers, 'x-goog-upload-command': 'upload, finalize', 'x-goog-upload-offset': '0' }, body: new Uint8Array(4) });
  assert.equal((await finish(second.app)).status, 404, 'a separate in-memory store knows no upload');
  assert.equal((await finish(first.app)).status, 200);
});

test('a Native Batch may name only files its key uploaded, as a prompt may', async () => {
  await withGateway(async (sdk, { base, keys, google }) => {
    const mine = await sdk(0).files.upload({ file: blob(10, 'application/pdf'), config: { mimeType: 'application/pdf' } });
    const item = (fileUri: string) => ({ contents: [{ role: 'user', parts: [{ fileData: { mimeType: 'application/pdf', fileUri } }, { text: 'Summarize.' }] }] });
    const before = google.calls.length;
    for (const uri of [mine.uri!, `${ORIGIN}/v1/files/never-uploaded`]) {
      const response = await fetch(`${base}/v1/batches`, {
        method: 'POST',
        headers: { authorization: `Bearer ${keys[1]!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: GOOGLE_PUBLIC_MODEL, operation: 'generateContent', requests: [{ customId: 'one', body: item(uri) }] }),
      });
      assert.equal(response.status, 403, await response.clone().text());
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'permission_denied');
    }
    assert.equal(google.calls.length, before, 'a refused batch never reaches Google');
  });
});

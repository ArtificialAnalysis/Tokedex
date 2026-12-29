import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ApiError, GoogleGenAI } from '@google/genai';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { providerFileIdentity } from '@tokedex/engine';
import { createInMemoryProviderFileStore } from '@tokedex/ports';
import { testStaticAuthentication } from '../../../engine/src/compiled-authentication.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import type { RequestLogEntry } from '../logging/logger.js';
import { COMPILED_GATEWAY_TEST_INPUT, compiledGatewayTestValidator, createCompiledGatewayTestComposition } from './app.fixtures.js';
import { createCompiledGatewayApp } from './app.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';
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
function fakeGoogle(options: { readonly expiresInMs?: number; readonly key?: string } = {}) {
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
    assert.equal(headers.get('x-goog-api-key'), options.key ?? 'gateway-google-key', 'every call to Google carries the gateway\'s own key');
    if (url.pathname === '/upload/v1beta/files' && url.searchParams.get('upload_id') === null) {
      const id = `session-${next += 1}`;
      const file = (json?.['file'] ?? {}) as { displayName?: string };
      sessions.set(id, { received: 0, mimeType: headers.get('x-goog-upload-header-content-type') ?? 'application/octet-stream', declared: Number(headers.get('x-goog-upload-header-content-length')), ...(file.displayName === undefined ? {} : { displayName: file.displayName }) });
      return new Response(null, { status: 200, headers: { 'x-goog-upload-url': `${ORIGIN}/upload/v1beta/files?upload_id=${id}&upload_protocol=resumable`, 'x-goog-upload-status': 'active' } });
    }
    if (url.pathname === '/upload/v1beta/files') {
      const session = sessions.get(url.searchParams.get('upload_id') ?? '');
      if (session === undefined) return Response.json({ error: { code: 404, message: 'Upload not found.', status: 'NOT_FOUND' } }, { status: 404 });
      if (headers.get('x-goog-upload-command') === 'cancel') {
        sessions.delete(url.searchParams.get('upload_id')!);
        return new Response(null, { headers: { 'x-goog-upload-status': 'cancelled' } });
      }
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
    const before = google.calls.length;
    await assert.rejects(sdk(0).files.upload({ file: blob(500), config: { mimeType: 'video/mp4' } }), /file storage is full|429|413/u);
    assert.equal(google.calls.length, before, 'the refused upload never opens an upstream session');
    await sdk(1).files.upload({ file: blob(900), config: { mimeType: 'video/mp4' } });
    await sdk(0).files.delete({ name: first.name! });
    await sdk(0).files.upload({ file: blob(900), config: { mimeType: 'video/mp4' } });
  }, { deps: { providerFileStore: createInMemoryProviderFileStore({ maxBytesPerOwner: 1_000 }) } });
});

test('a failed Google start releases the local quota reservation', async () => {
  const google = fakeGoogle();
  let failed = false;
  const refused: typeof fetch = async (input, init) => {
    if (!failed && new Headers(init?.headers).get('x-goog-upload-command') === 'start') {
      failed = true;
      return Response.json({ error: { message: 'start refused' } }, { status: 400 });
    }
    return google.fetch(input, init);
  };
  await withGateway(async (sdk) => {
    await assert.rejects(sdk(0).files.upload({ file: blob(10), config: { mimeType: 'video/mp4' } }), /start refused/u);
    const uploaded = await sdk(0).files.upload({ file: blob(10), config: { mimeType: 'video/mp4' } });
    assert.ok(uploaded.name, 'the failed attempt held no room');
  }, { google: { ...google, fetch: refused }, deps: { providerFileStore: createInMemoryProviderFileStore({ maxFilesPerOwner: 1 }) } });
});

test('a successful upstream start is cancelled when the local session cannot be activated', async () => {
  const store = createInMemoryProviderFileStore({ maxFilesPerOwner: 1 });
  let activate = false;
  await withGateway(async (sdk, { google }) => {
    await assert.rejects(sdk(0).files.upload({ file: blob(10), config: { mimeType: 'video/mp4' } }));
    assert.deepEqual(google.calls.map((call) => call.headers.get('x-goog-upload-command')), ['start', 'cancel']);
    activate = true;
    const uploaded = await sdk(0).files.upload({ file: blob(10), config: { mimeType: 'video/mp4' } });
    assert.ok(uploaded.name);
  }, { deps: { providerFileStore: { ...store, activateUpload: async (...args) => activate && store.activateUpload(...args) } } });
});

test('a new Google credential cannot send or erase another credential\'s files or uploads', async () => {
  const original = fakeGoogle();
  const replacement = fakeGoogle({ key: 'replacement-google-key' });
  const providerFileStore = createInMemoryProviderFileStore();
  const deps = gatewayDeps(original, { providerFileStore });
  const first = createCompiledGatewayApp(deps);
  const second = createCompiledGatewayApp({
    ...deps, compiled: { ...deps.compiled, ports: { ...deps.compiled.ports,
      authentication: testStaticAuthentication(() => () => 'replacement-google-key'), fetchImpl: replacement.fetch,
    } },
  });
  try {
    const headers = { 'x-goog-api-key': deps.keys[0]!.token };
    const start = (host = first) => host.app.request('/upload/v1beta/files', {
      method: 'POST', headers: { ...headers, 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start', 'x-goog-upload-header-content-length': '4' },
    });
    const pathOf = (response: Response) => {
      assert.equal(response.status, 200);
      const url = new URL(response.headers.get('x-goog-upload-url')!);
      return `${url.pathname}${url.search}`;
    };
    const complete = (path: string, host = first) => host.app.request(path, {
      method: 'POST', headers: { ...headers, 'x-goog-upload-command': 'upload, finalize', 'x-goog-upload-offset': '0' }, body: new Uint8Array(4),
    });
    const uploaded = await complete(pathOf(await start()));
    assert.equal(uploaded.status, 200);
    const { file } = await uploaded.json() as { file: { name: string; uri: string } };
    const pending = pathOf(await start());
    const prompt = (host: typeof first) => host.app.request(`/v1/models/${GOOGLE_PUBLIC_MODEL}:generateContent`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ fileData: { mimeType: 'application/pdf', fileUri: file.uri } }, { text: 'Summarize.' }] }] }),
    });
    assert.equal((await second.app.request(`/v1/${file.name}`, { headers })).status, 404);
    assert.equal((await second.app.request(`/v1/${file.name}`, { method: 'DELETE', headers })).status, 404);
    assert.deepEqual(await (await second.app.request('/v1/files', { headers })).json(), {});
    assert.equal((await prompt(second)).status, 403);
    assert.equal((await complete(pending, second)).status, 404);
    assert.equal(replacement.calls.length, 0, 'the new credential sent no requests about the old files or session');
    const collision = await complete(pathOf(await start(second)), second);
    assert.equal(collision.status, 404);
    assert.deepEqual(replacement.calls.filter((call) => call.method === 'DELETE').map((call) => call.url), [`${ORIGIN}/v1beta/${file.name}`]);
    assert.equal(replacement.files.has(file.name), false, 'the replacement account retained no orphan');
    assert.equal(original.files.has(file.name), true, 'the original account kept its file');
    assert.equal((await first.app.request(`/v1/${file.name}`, { headers })).status, 200);
    assert.equal((await prompt(first)).status, 200);
    assert.equal((await complete(pending)).status, 200);
  } finally {
    await Promise.all([first.runtime.close(), second.runtime.close()]);
  }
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

test('a Gemini Files page token only continues the same owner and Google account', async () => {
  const original = fakeGoogle();
  const replacement = fakeGoogle({ key: 'replacement-google-key' });
  const now = 2_000;
  const providerFileStore = createInMemoryProviderFileStore({ now: () => now });
  const deps = gatewayDeps(original, { providerFileStore });
  const first = createCompiledGatewayApp(deps);
  const second = createCompiledGatewayApp({
    ...deps, compiled: { ...deps.compiled, ports: { ...deps.compiled.ports,
      authentication: testStaticAuthentication(() => () => 'replacement-google-key'), fetchImpl: replacement.fetch,
    } },
  });
  try {
    const ownerKey = `virtual:${deps.auth.virtualKeys![0]!.keyId}`;
    const save = async (key: string, name: string, createdAt: number) => {
      const account = await providerFileIdentity(ORIGIN, { 'x-goog-api-key': key });
      assert.ok(account);
      const expiresAt = now + 1;
      await providerFileStore.beginUpload({ ownerKey, uploadId: name, account, createdAt, expiresAt, declaredBytes: 4, sessionUrl: `${ORIGIN}/upload/session` });
      assert.equal(await providerFileStore.completeUpload(ownerKey, name, { ownerKey, name, account, createdAt, expiresAt, sizeBytes: 4, resource: { name } }), true);
    };
    await save('gateway-google-key', 'files/previous', now - 2);
    await save('gateway-google-key', 'files/current', now - 1);
    await save('replacement-google-key', 'files/replacement', now);
    const list = (gateway: typeof first, key = 0, pageToken?: string) => {
      const params = new URLSearchParams({ pageSize: '1' });
      if (pageToken !== undefined) params.set('pageToken', pageToken);
      return gateway.app.request(`/v1/files?${params}`, { headers: { 'x-goog-api-key': deps.keys[key]!.token } });
    };
    const page = await list(first);
    assert.equal(page.status, 200);
    const { files, nextPageToken } = await page.json() as { files: { name: string }[]; nextPageToken: string };
    assert.deepEqual(files, [{ name: 'files/current' }]);
    assert.ok(nextPageToken);

    const switched = await list(second, 0, nextPageToken);
    assert.equal(switched.status, 400, 'reject the cursor issued for the previous Google account');
    assert.deepEqual(await (await list(second)).json(), { files: [{ name: 'files/replacement' }] });
    assert.equal((await list(first, 1, nextPageToken)).status, 400, 'another gateway key cannot reuse the token');
    assert.equal((await list(first, 0, `${nextPageToken.slice(0, -1)}${nextPageToken.endsWith('0') ? '1' : '0'}`)).status, 400);
    assert.deepEqual(await (await list(first, 0, nextPageToken)).json(), { files: [{ name: 'files/previous' }] });
    assert.deepEqual([...original.calls, ...replacement.calls], [], 'pagination does not contact Google');
  } finally {
    await Promise.all([first.runtime.close(), second.runtime.close()]);
  }
});

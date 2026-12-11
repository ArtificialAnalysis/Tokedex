import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { run } from './main.js';

const token = 'synthetic-api-bearer';
const principal = { object: 'principal', kind: 'master', id: null, name: 'Operator', via: 'bearer',
  breakGlass: true, permissions: ['status.read'], installPermissions: ['status.read'], token: 'sentinel-response-secret' };

async function gateway(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const requests: { method: string | undefined; path: string | undefined; body: string; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, path: request.url, body, authorization: request.headers.authorization });
      handler(request, response);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { requests, env: { TOKEDEX_HOST: `http://127.0.0.1:${address.port}`, TOKEDEX_TOKEN: token },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); } };
}

async function invoke(args: string[], env: Readonly<Record<string, string | undefined>>) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}

async function binary(args: string[], env: Readonly<Record<string, string | undefined>>, input = '', descriptor?: number) {
  const child = spawn(process.execPath, [new URL('../bin.mjs', import.meta.url).pathname, ...args], {
    env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe', ...(descriptor === undefined ? [] : [descriptor])], timeout: 6000,
  });
  assert.ok(child.stdout && child.stderr && child.stdin);
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.stdin.on('error', () => { /* An early usage error may close stdin. */ });
  child.stdin.end(input);
  const code = await new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  return { code, stdout, stderr };
}

function safe(result: { stdout: string; stderr: string }) {
  assert.doesNotMatch(result.stdout + result.stderr, /sentinel|synthetic-api-bearer/u);
}

test('api dispatches explicit methods, coerces fields and masks secret bodies without printing headers', async () => {
  const http = await gateway((request, response) => {
    response.writeHead(request.method === 'POST' ? 201 : request.method === 'DELETE' ? 204 : 200,
      { 'Content-Type': 'application/json', 'Set-Cookie': 'sentinel-cookie' });
    response.end(JSON.stringify({ token: 'sentinel-response-secret', nested: { secret: 'sentinel-hidden' } }));
  });
  try {
    const result = await invoke(['api', 'POST', '/synthetic', '--field', 'enabled=true', '--field', 'count=3',
      '--field', 'absent=null', '--field', 'name=sentinel-input', '--json'], http.env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).data.response.status, 201);
    assert.equal(JSON.parse(result.stdout).data.response.bodyWithheld, false);
    assert.equal(JSON.parse(result.stdout).data.response.body.token, '█');
    safe(result);
    assert.deepEqual(http.requests[0], { method: 'POST', path: '/synthetic', authorization: `Bearer ${token}`,
      body: JSON.stringify({ enabled: true, count: 3, absent: null, name: 'sentinel-input' }) });
    const removed = await invoke(['api', 'DELETE', '/synthetic', '--json'], http.env);
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(JSON.parse(removed.stdout).data.response.status, 204);
    const read = await invoke(['api', 'GET', '/synthetic', '--field', 'secret=sentinel-query', '--json'], http.env);
    assert.equal(read.code, 0, read.stderr);
    assert.equal(http.requests[2]?.path, '/synthetic?secret=sentinel-query');
    assert.equal(http.requests[2]?.body, '');
    safe(read);
  } finally { await http.close(); }
});

test('api dry-run shows a masked request without dispatch and jq distinguishes reads, previews and applied writes', async () => {
  const http = await gateway((_request, response) => { response.writeHead(204); response.end(); });
  try {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
      const result = await invoke(['api', method, '/synthetic?token=sentinel-query',
        '--field', 'token=sentinel-body', '--dry-run', '--json'], http.env);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).data.preview.applied, false);
      assert.equal(JSON.parse(result.stdout).data.request.path, '█');
      safe(result);
    }
    assert.equal(http.requests.length, 0);
    const invalid = await invoke(['api', 'POST', '/synthetic', '--json', '--jq', '('], http.env);
    assert.equal(invalid.code, 2);
    assert.equal(http.requests.length, 0);
    const filter = '., error("sentinel-jq-error")';
    const write = await invoke(['api', 'POST', '/synthetic', '--json', '--jq', filter], http.env);
    assert.equal(write.code, 1);
    assert.equal(JSON.parse(write.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
    assert.equal(JSON.parse(write.stdout).data.response.status, 204);
    safe(write);
    const preview = await invoke(['api', 'POST', '/synthetic', '--dry-run', '--json', '--jq', filter], http.env);
    assert.equal(JSON.parse(preview.stderr).error.code, 'PREVIEW_JQ_FAILED');
    for (const method of ['GET', 'HEAD']) {
      const read = await invoke(['api', method, '/synthetic', '--json', '--jq', filter], http.env);
      assert.equal(read.code, 2);
      assert.equal(read.stdout, '');
      assert.equal(JSON.parse(read.stderr).error.code, 'USAGE');
    }
    assert.equal(http.requests.length, 3);
    const selected = await invoke(['api', 'POST', '/synthetic', '--json=token'], http.env);
    assert.equal(selected.code, 2);
    assert.equal(http.requests.length, 3);
  } finally { await http.close(); }
});

test('api OPTIONS jq failure never reports applied changes, unlike POST, and previews never dispatch', async () => {
  const http = await gateway((_request, response) => { response.writeHead(204); response.end(); });
  try {
    const filter = '., error("sentinel-filter")';
    const options = await invoke(['api', 'OPTIONS', '/synthetic', '--json', '--jq', filter], http.env);
    assert.equal(options.code, 2);
    assert.equal(options.stdout, '');
    assert.equal(JSON.parse(options.stderr).error.code, 'USAGE');
    assert.doesNotMatch(options.stderr, /CHANGE_APPLIED|changes.*applied|write outcome/iu);
    assert.equal(http.requests.length, 1);
    const post = await invoke(['api', 'POST', '/synthetic', '--json', '--jq', filter], http.env);
    assert.equal(post.code, 1);
    assert.equal(JSON.parse(post.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
    assert.equal(JSON.parse(post.stdout).data.response.status, 204);
    const preview = await invoke(['api', 'OPTIONS', '/synthetic', '--dry-run', '--json', '--jq', filter], http.env);
    assert.equal(preview.code, 2); assert.equal(preview.stdout, '');
    assert.equal(JSON.parse(preview.stderr).error.code, 'USAGE');
    assert.equal(http.requests.length, 2);
    for (const result of [options, post, preview]) safe(result);
  } finally { await http.close(); }
});

test('api missing-resource 404 preserves not-found status without blaming unsupported routes', async () => {
  const http = await gateway((_request, response) => {
    response.writeHead(404, { 'Content-Type': 'application/json' }); response.end('{"error":"sentinel-resource-missing"}');
  });
  try {
    const result = await invoke(['api', 'DELETE', '/control/v1/inference-keys/missing-fixture', '--json'], http.env);
    assert.equal(result.code, 5); assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, 'NOT_FOUND'); assert.match(error.hint, /resource.*not found/iu);
    assert.doesNotMatch(error.hint + error.fix, /unsupported|supports this command|gateway route was not found/iu);
    safe(result); assert.equal(http.requests.length, 1);
  } finally { await http.close(); }
});

test('api masks complete encoded parameter values and form-space echoes in previews, jq and applied-write fallback', async () => {
  let secret = '';
  const http = await gateway((_request, response) => {
    response.writeHead(201, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ echo: secret, public: 'visible' }));
  });
  try {
    for (const value of ['alpha&omega', 'alpha#omega', 'alpha omega', 'alpha"omega', "alpha'omega", 'alpha\nomega']) {
      secret = value;
      const path = `/route?password=${encodeURIComponent(value)}`;
      const before = http.requests.length;
      const preview = await binary(['api', 'POST', path, '--dry-run', '--json'], http.env);
      assert.equal(preview.code, 0, preview.stderr);
      assert.equal(JSON.parse(preview.stdout).data.request.path, '█');
      assert.equal(http.requests.length, before);
      const read = await invoke(['api', 'GET', '/route', '--field', `password=${value}`, '--json', '--jq', '.data.response.body'], http.env);
      assert.equal(read.code, 0, read.stderr);
      assert.deepEqual(JSON.parse(read.stdout), { echo: '█', public: 'visible' });
      const fallback = await invoke(['api', 'POST', path, '--json', '--jq', '., error("sentinel-filter")'], http.env);
      assert.equal(fallback.code, 1);
      assert.equal(JSON.parse(fallback.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
      assert.deepEqual(JSON.parse(fallback.stdout).data.response.body, { echo: '█', public: 'visible' });
      assert.equal(JSON.parse(fallback.stdout).data.request.path, '█');
      for (const output of [preview, read, fallback]) {
        assert.doesNotMatch(output.stdout + output.stderr, /alpha|omega/u); safe(output);
      }
    }
  } finally { await http.close(); }
});

for (const kind of ['reset', 'invite']) for (const mode of ['jq', 'fallback']) {
  test(`api mixed raw and encoded ${kind} links fail closed before ${mode}`, async () => {
    let url = '';
    const http = await gateway((_request, response) => {
      response.writeHead(201, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ url, echo: 'alphabet&omega' }));
    });
    try {
      for (const field of ['token', 'api_key']) for (const next of ['next', 'return_to']) for (const separator of ['%23', '%3F']) {
        const encodedLink = `%2F${separator}${kind}%3Dalphabet%26omega`;
        for (const value of [`/route?${field}=public-marker&${next}=${encodedLink}`,
          `/route?${next}=${encodedLink}&${field}=public-marker`]) {
          url = value;
          const result = await invoke(['api', 'POST', '/synthetic', '--json', '--jq',
            mode === 'jq' ? '.data.response.body' : '., error("sentinel-filter")'], http.env);
          if (mode === 'jq') {
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), { url: '█', echo: '█' });
          } else {
            assert.equal(result.code, 1);
            assert.equal(JSON.parse(result.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
            assert.equal(JSON.parse(result.stdout).data.response.status, 201);
            assert.deepEqual(JSON.parse(result.stdout).data.response.body, { url: '█', echo: '█' });
          }
          assert.doesNotMatch(result.stdout + result.stderr, /alpha|omega|public-marker|%2F%/u); safe(result);
        }
      }
      assert.equal(http.requests.length, 16);
    } finally { await http.close(); }
  });
}

for (const kind of ['reset', 'invite']) for (const mode of ['jq', 'fallback']) {
  test(`api whole-string ${kind} masking handles malformed text before and after twice-encoded links in ${mode}`, async () => {
    let url = '';
    const http = await gateway((_request, response) => {
      response.writeHead(201, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ url, echo: 'alphabet&omega', public: 'visible' }));
    });
    try {
      for (const noise of ['progress=100%', 'note=%ZZ', 'note=%E2%82']) for (const rounds of [1, 2]) {
        let encodedLink = `/#${kind}=alphabet&omega`;
        for (let index = 0; index < rounds; index++) encodedLink = encodeURIComponent(encodedLink);
        for (const value of [`/route?token=public-marker&next=${encodedLink}&${noise}`,
          `/route?${noise}&token=public-marker&next=${encodedLink}`]) {
          url = value;
          const result = await invoke(['api', 'POST', '/synthetic', '--json', '--jq',
            mode === 'jq' ? '.data.response.body' : '., error("sentinel-filter")'], http.env);
          assert.equal(result.code, mode === 'jq' ? 0 : 1, result.stderr);
          const body = mode === 'jq' ? JSON.parse(result.stdout) : JSON.parse(result.stdout).data.response.body;
          assert.deepEqual(body, { url: '█', echo: '█', public: 'visible' });
          if (mode === 'fallback') {
            assert.equal(JSON.parse(result.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
            assert.equal(JSON.parse(result.stdout).data.response.status, 201);
          }
          assert.doesNotMatch(result.stdout + result.stderr, /alpha|omega|public-marker|%2F|%252F/u); safe(result);
        }
      }
      assert.equal(http.requests.length, 12);
    } finally { await http.close(); }
  });
}

test('api binary fails closed on many masked-name collisions without amplifying output', async () => {
  const body = { secret: ['alphabet', 'bravoooo'], ...Object.fromEntries(Array.from({ length: 1024 }, (_, index) =>
    [index.toString(2).padStart(14, '0').replaceAll('0', 'alphabet').replaceAll('1', 'bravoooo'), true])) };
  const http = await gateway((_request, response) => {
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(body));
  });
  try {
    const result = await binary(['api', 'GET', '/collisions', '--json'], http.env);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.length < 2048, 'Output must not amplify colliding names');
    assert.equal(JSON.parse(result.stdout).data.response.body, '█');
    assert.equal(http.requests.length, 1);
  } finally { await http.close(); }
});


test('api refuses cross-origin paths, obsolete flags, invalid input and redirects without forwarding the bearer', async () => {
  const target = await gateway((_request, response) => { response.end('sentinel-target'); });
  const http = await gateway((_request, response) => {
    response.writeHead(307, { Location: `${target.env.TOKEDEX_HOST}/sentinel-target` }); response.end();
  });
  try {
    for (const args of [['api', 'GET', '//sentinel.example/path'], ['api', 'GET', 'https://sentinel.example/path'],
      ['api', 'GET', '/a/../sentinel'], ['api', 'GET', '/synthetic#sentinel'],
      ['api', '/synthetic'], ['api', 'GET', '/synthetic', '--method', 'POST'],
      ['api', 'POST', '/synthetic', '--body-file', 'sentinel'],
      ['api', 'POST', '/synthetic', '--field', 'sentinel-invalid']]) {
      const result = await invoke(args, http.env);
      assert.equal(result.code, 2, result.stderr);
      assert.equal(result.stdout, ''); safe(result);
    }
    assert.equal(http.requests.length, 0);
    const missingHost = await invoke(['api', 'GET', '/synthetic'], { TOKEDEX_TOKEN: token });
    assert.equal(missingHost.code, 2);
    const redirect = await invoke(['api', 'POST', '/synthetic'], http.env);
    assert.equal(JSON.parse(redirect.stderr).error.code, 'REDIRECT_REFUSED');
    safe(redirect);
    assert.equal(target.requests.length, 0);
    assert.equal(http.requests.length, 1);
  } finally { await http.close(); await target.close(); }
});

test('api me JSON is masked before output selection and jq', async () => {
  const http = await gateway((_request, response) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(principal)); });
  try {
    const result = await invoke(['api', 'GET', '/control/v1/me', '--json', '--jq', '.data.response.body'], http.env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).kind, 'master');
    assert.equal(JSON.parse(result.stdout).token, '█');
    safe(result);
    assert.equal(http.requests.length, 1);
  } finally { await http.close(); }
});

test('api prints unknown safe JSON including nested arrays, while masking secrets, echoed bearer and embedded JSON', async () => {
  let bearer = token;
  const http = await gateway((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Set-Cookie', 'sentinel-cookie');
    response.end(JSON.stringify({ count: 3, nested: [{ public: 'visible', enabled: true }, null],
      apiKey: 'sentinel-api', csrfToken: 'sentinel-csrf', password: 'sentinel-password',
      credentials: { value: 'sentinel-credential' }, echo: ['sentinel-api', bearer],
      [bearer]: 'public value', embedded: JSON.stringify({ harmless: bearer, token: 'sentinel-embedded' }),
      url: 'https://gateway.example.test/#invite=sentinel-link',
    }));
  });
  try {
    for (const value of [token, 'Z7', 'Q']) {
      bearer = value;
      const result = await invoke(['api', 'GET', '/unrecognized', '--json'], { ...http.env, TOKEDEX_TOKEN: bearer });
      assert.equal(result.code, 0, result.stderr);
      const body = JSON.parse(result.stdout).data.response.body;
      assert.equal(body.count, 3);
      assert.deepEqual(body.nested, [{ public: 'visible', enabled: true }, null]);
      for (const field of ['apiKey', 'csrfToken', 'password', 'credentials']) assert.equal(body[field], '█');
      assert.deepEqual(body.echo, ['█', '█']);
      assert.ok(Object.hasOwn(body, '█'));
      safe(result);
      assert.ok(!JSON.stringify(body).includes(bearer), 'Even short bearer values and property names must be scrubbed');
    }
    const filtered = await invoke(['api', 'GET', '/unrecognized', '--json', '--jq', '.data.response.body.nested[0].public'], { ...http.env, TOKEDEX_TOKEN: bearer });
    assert.equal(filtered.stdout, '"visible"\n');
  } finally { await http.close(); }
});

test('api masks all credential-returning admin reply shapes before jq and applied-write fallback', async () => {
  const routes = [
    ['/control/v1/inference-keys', { object: 'inference_key', token: 'sentinel-create', shownOnce: true }],
    ['/control/v1/inference-keys/fixture/rotate', { token: 'sentinel-rotate', rotated: { generation: 2 } }],
    ['/control/v1/inference-keys/fixture/pickup', { token: 'sentinel-pickup' }],
    ['/control/v1/management-keys', { token: 'sentinel-management' }],
    ['/control/v1/management-keys/fixture/rotate', { token: 'sentinel-management-rotate' }],
    ['/control/v1/playground-keys', { token: 'sentinel-playground', budget: { window: 'day' } }],
    ['/control/v1/users/fixture/deprovision', { revealed: [{ keyId: 'fixture', name: 'Public label', token: 'sentinel-deprovision', previousSecretValidUntil: null, warning: null }] }],
    ['/control/v1/users/fixture/password-reset', { object: 'password_reset_link', url: 'https://gateway.example.test/#reset=sentinel-reset', userId: 'fixture' }],
    ['/control/v1/invites', { url: 'https://gateway.example.test/#invite=sentinel-invite' }],
    ['/control/v1/invites/fixture/regenerate', { replaces: 'fixture', url: 'https://gateway.example.test/#invite=sentinel-regenerate' }],
  ] as const;
  const replies = new Map<string, unknown>(routes);
  const http = await gateway((request, response) => {
    response.writeHead(201, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(replies.get(request.url ?? '')));
  });
  try {
    for (const [path] of routes) {
      const result = await invoke(['api', 'POST', path, '--json'], http.env);
      assert.equal(result.code, 0, result.stderr);
      const reply = JSON.parse(result.stdout).data.response;
      assert.equal(reply.status, 201);
      assert.equal(reply.bodyWithheld, false);
      assert.match(JSON.stringify(reply.body), /█/u);
      safe(result);
      assert.match(reply.notice, /Credentials are masked.*do not repeat an accepted write/iu);
      if (path === '/control/v1/inference-keys') assert.match(reply.notice, /api-keys create.*--token-file.*--secretless/u);
    }
    const fallback = await invoke(['api', 'POST', '/control/v1/inference-keys', '--json', '--jq', '., error("sentinel-jq")'], http.env);
    assert.equal(JSON.parse(fallback.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
    assert.equal(JSON.parse(fallback.stdout).data.response.body.token, '█');
    safe(fallback);
  } finally { await http.close(); }
});

test('api withholds non-JSON or malformed bodies with a notice without falsely failing accepted writes', async () => {
  let type = 'text/plain';
  const http = await gateway((_request, response) => {
    response.writeHead(201, { 'Content-Type': type }); response.end('sentinel-unparseable');
  });
  try {
    for (const value of ['text/plain', 'application/json']) {
      type = value;
      const result = await invoke(['api', 'POST', '/synthetic', '--json'], http.env);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).data.response.body, null);
      assert.equal(JSON.parse(result.stdout).data.response.bodyWithheld, true);
      assert.match(JSON.parse(result.stdout).data.response.notice, /withheld/iu);
      safe(result);
    }
  } finally { await http.close(); }
});

test('api dry-run previews masked input files and nested fields without credential custody or network access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'api-preview-'));
  try {
    const file = join(directory, 'body.json');
    await writeFile(file, '{"name":"Visible name","password":"sentinel-password","data":[{"token":"sentinel-token"}]}');
    const result = await invoke(['api', 'POST', '/unknown?reset=sentinel-reset', '--input', file, '--dry-run', '--json'], {});
    assert.equal(result.code, 0, result.stderr);
    const request = JSON.parse(result.stdout).data.request;
    assert.equal(request.method, 'POST');
    assert.equal(request.body.name, 'Visible name');
    assert.equal(request.body.password, '█');
    assert.equal(request.body.data[0].token, '█');
    assert.equal(request.path, '█');
    safe(result);
    const fields = await invoke(['api', 'PATCH', '/unknown', '-F', 'nested[name]=visible', '-F', 'nested[token]=sentinel-nested',
      '-F', 'items[]=one', '-F', 'items[]=two', '--dry-run', '--json'], {});
    assert.equal(fields.code, 0, fields.stderr);
    assert.deepEqual(JSON.parse(fields.stdout).data.request.body, { nested: { name: 'visible', token: '█' }, items: ['one', 'two'] });
    safe(fields);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('real api binary handles long public JSON and deep secret echoes within bounded execution', async () => {
  let payload: unknown = { public: 'a'.repeat(512 * 1024), token: 'sentinel-hidden' };
  const http = await gateway((_request, response) => {
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(payload));
  });
  try {
    const normal = await binary(['api', 'GET', '/unknown', '--json', '--jq', '.data.response.body.public | length'], http.env);
    assert.equal(normal.code, 0, normal.stderr);
    assert.equal(normal.stdout, `${512 * 1024}\n`);
    let deep: unknown = { token: 'sentinel-deep' };
    for (let index = 0; index < 40; index++) deep = { nested: deep };
    payload = { echo: 'sentinel-deep', deep };
    const closed = await binary(['api', 'GET', '/unknown', '--json'], http.env);
    assert.equal(closed.code, 0, closed.stderr);
    assert.equal(JSON.parse(closed.stdout).data.response.body, '█');
    safe(closed);
    assert.equal(http.requests.length, 2);
    const preview = await binary(['api', 'POST', '/unknown', '--input', '-', '--dry-run', '--json'],
      { HOME: '/missing-custody' }, '{"name":"visible","token":"sentinel-stdin"}');
    assert.equal(preview.code, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).data.request.body, { name: 'visible', token: '█' });
    safe(preview);
    assert.equal(http.requests.length, 2);
  } finally { await http.close(); }
});

test('api preserves public JSON scalars and arrays rather than mistaking null or false for absent output', async () => {
  let payload: unknown;
  const http = await gateway((_request, response) => {
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(payload));
  });
  try {
    for (const value of [null, false, 0, 'visible', [1, false, null]]) {
      payload = value;
      const result = await invoke(['api', 'GET', '/unknown', '--json'], http.env);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).data.response.body, value);
    }
  } finally { await http.close(); }
});

const release050 = 'https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v0.5.0';

test('doctor reports safe connection, login, release and catalogue revisions from the signed-in release read', async () => {
  let deny = false;
  const served = `sha256:${'b'.repeat(64)}`;
  const shipped = `sha256:${'c'.repeat(64)}`;
  const http = await gateway((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/healthz') response.end(JSON.stringify({ ok: true, service: 'tokedex', token: 'sentinel-health' }));
    else if (request.url === '/control/v1/release') {
      response.statusCode = deny ? 401 : 200;
      if (!deny) response.setHeader('Tokedex-Update', `latest="0.5.0", url="${release050}", catalogue=?0`);
      response.end(JSON.stringify({ object: 'release', version: '0.4.1', environment: 'fixture', commit: 'a'.repeat(40), token: 'sentinel-version',
        catalogue: { revision: served, releaseRevision: shipped, isReleaseCatalogue: false, extra: 'sentinel-catalogue' },
        update: { state: 'available', latest: '0.5.0', url: release050, checkedAt: Date.UTC(2026, 11, 9), catalogue: 'check' } }));
    } else if (request.url === '/control/v1/me') {
      response.statusCode = deny ? 401 : 200; response.end(JSON.stringify(principal));
    } else { response.statusCode = 404; response.end('{}'); }
  });
  try {
    const result = await invoke(['doctor', '--json'], http.env);
    assert.equal(result.code, 0, result.stderr);
    const data = JSON.parse(result.stdout).data;
    assert.deepEqual(data.connection, { ok: true, service: 'tokedex' });
    assert.equal(data.login.ok, true);
    assert.deepEqual(data.gatewayVersion, { available: true, version: '0.4.1', environment: 'fixture', commit: 'a'.repeat(40),
      update: { available: true, state: 'available', latest: '0.5.0', url: release050, checkedAt: '2026-12-09T00:00:00.000Z', catalogue: 'check' } });
    // Doctor always names a newer release in notices, and leaves stderr alone.
    assert.deepEqual(data.notices, [{ kind: 'update', latest: '0.5.0', url: release050, catalogue: 'check',
      message: `This gateway can be upgraded to Tokedex 0.5.0. Its catalogue change needs a check before you upgrade. Release notes: ${release050}` }]);
    assert.equal(result.stderr, '');
    assert.deepEqual(data.catalogueVersion, { available: true, revision: served, releaseRevision: shipped, isReleaseCatalogue: false });
    assert.equal(data.backend.available, false);
    assert.doesNotMatch(result.stdout, /sentinel-/u);
    safe(result);
    assert.deepEqual(http.requests.map((request) => [request.method, request.path]), [
      ['GET', '/healthz'], ['GET', '/control/v1/me'], ['GET', '/control/v1/release'],
    ]);
    // Behind sign-in, a refused bearer gets neither the release nor the catalogue.
    deny = true;
    const denied = await invoke(['doctor', '--json=login,gatewayVersion,catalogueVersion'], http.env);
    assert.equal(denied.code, 1, denied.stderr);
    const refused = JSON.parse(denied.stdout).data;
    assert.deepEqual(refused.login, { ok: false, error: 'AUTHENTICATION_FAILED' });
    assert.deepEqual(refused.gatewayVersion, { available: false, version: null, environment: null, commit: null, error: 'AUTHENTICATION_FAILED' });
    assert.equal(refused.catalogueVersion.available, false);
    safe(denied);
  } finally { await http.close(); }
});

test('doctor marks only the update unavailable when its check time is outside the dates JavaScript can hold', async () => {
  const http = await gateway((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/healthz') response.end(JSON.stringify({ ok: true, service: 'tokedex' }));
    else if (request.url === '/control/v1/release') {
      response.end(JSON.stringify({ object: 'release', version: '0.4.1', environment: 'fixture', commit: null, catalogue: null,
        update: { state: 'available', latest: '0.5.0', url: release050, checkedAt: Number.MAX_SAFE_INTEGER, catalogue: 'check' } }));
    } else if (request.url === '/control/v1/me') response.end(JSON.stringify(principal));
    else { response.statusCode = 404; response.end('{}'); }
  });
  try {
    const result = await invoke(['doctor', '--json'], http.env);
    assert.equal(result.code, 0, result.stderr);
    const data = JSON.parse(result.stdout).data;
    assert.deepEqual(data.gatewayVersion, { available: true, version: '0.4.1', environment: 'fixture', commit: null, update: { available: false } });
    assert.equal(data.login.ok, true);
  } finally { await http.close(); }
});

test('other commands pass a newer release on as one stderr line a day for each gateway, and only Tokedex\'s own release page', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'update-notice-'));
  await mkdir(join(directory, 'tokedex'), { mode: 0o700 });
  let header = `latest="0.5.0", url="${release050}", catalogue=?1`;
  const http = await gateway((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Tokedex-Update', header);
    response.end(JSON.stringify(principal));
  });
  const env = { ...http.env, XDG_CONFIG_HOME: directory };
  try {
    const first = await invoke(['api', 'GET', '/control/v1/me', '--json'], env);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stderr, `tdx: This gateway can be upgraded to Tokedex 0.5.0. Release notes: ${release050}\n`);
    assert.doesNotMatch(first.stdout, /0\.5\.0/u);
    assert.equal((await invoke(['api', 'GET', '/control/v1/me', '--json'], env)).stderr, '', 'printed twice in a day');
    // auth status reports it every time, in its output.
    const status = await invoke(['auth', 'status', '--json=notices'], env);
    assert.deepEqual(JSON.parse(status.stdout).data.notices.map((notice: { latest: string }) => notice.latest), ['0.5.0']);
    assert.equal(status.stderr, '');
    // A gateway cannot make tdx relay any other link.
    header = 'latest="0.5.0", url="https://example.test/upgrade", catalogue=?1';
    const spoofed = await invoke(['auth', 'status', '--json=notices'], env);
    assert.deepEqual(JSON.parse(spoofed.stdout).data.notices, []);
    // With no profile directory to keep the day in, as with a token from the environment in CI, the line never repeats: it stays quiet.
    header = `latest="0.5.0", url="${release050}", catalogue=?1`;
    const bare = { ...http.env, XDG_CONFIG_HOME: join(directory, 'empty') };
    await mkdir(bare.XDG_CONFIG_HOME, { mode: 0o700 });
    for (const run of [1, 2]) assert.equal((await invoke(['api', 'GET', '/control/v1/me', '--json'], bare)).stderr, '', `run ${run}`);
    assert.equal(JSON.parse((await invoke(['auth', 'status', '--json=notices'], bare)).stdout).data.notices.length, 1, 'auth status still reports it');
  } finally {
    await http.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('api saved login and explicit profile preserve request, response and source without bearer echoes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'api-profile-'));
  const http = await gateway((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(request.url === '/control/v1/me' ? principal : { public: 'visible', echo: token }));
  });
  const env = { XDG_CONFIG_HOME: directory };
  try {
    const file = join(directory, 'supplied-token');
    await writeFile(file, token, { mode: 0o600 });
    const login = await binary(['auth', 'login', '--method', 'token', '--value-file', file, '--host', http.env.TOKEDEX_HOST, '--json'], env);
    assert.equal(login.code, 0, login.stderr);
    for (const flags of [[], ['--profile', 'default']]) for (const execute of [invoke, binary]) {
      const result = await execute(['api', 'POST', '/profile-fixture', '--field', 'name=visible', ...flags, '--json'], env);
      assert.equal(result.code, 0, result.stderr);
      const data = JSON.parse(result.stdout).data;
      assert.equal(data.request.path, '/profile-fixture');
      assert.equal(data.request.bodyPresent, true);
      assert.deepEqual(data.response.body, { public: 'visible', echo: '█' });
      assert.deepEqual(data.source, { profile: 'default', profileSource: flags.length ? 'flag' : 'default',
        origin: http.env.TOKEDEX_HOST, hostSource: 'profile', credential: 'profile', ephemeral: false, browserSignIn: false });
      safe(result);
    }
  } finally { await http.close(); await rm(directory, { recursive: true, force: true }); }
});

test('api key views and lists preserve ids, timestamps, paths and nonsecret scalar metadata', async () => {
  const item = { id: '01M3PGJEG0', createdAt: '2026-11-11T01:00:00Z', updatedAt: '2026-11-11T01:00:01Z',
    name: 'seed-0', status: 'live', secrets: [{ generation: 0, state: 'live' }, { generation: 1, state: 'live' }] };
  let payload: unknown = item;
  const http = await gateway((_request, response) => {
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(payload));
  });
  try {
    for (const list of [false, true]) {
      payload = list ? { data: [item], page: { limit: 50 } } : item;
      const path = '/control/v1/inference-keys' + (list ? '' : '/01M3PGJEG0');
      const result = await binary(['api', 'GET', path, '--json'], http.env);
      assert.equal(result.code, 0, result.stderr);
      const data = JSON.parse(result.stdout).data;
      assert.equal(data.request.path, path);
      const body = list ? data.response.body.data[0] : data.response.body;
      assert.deepEqual(body, { ...item, secrets: '█' });
      if (list) assert.equal(data.response.body.page.limit, 50);
    }
    payload = { methods: { password: true }, secret: null, authorization: false, cookie: 1, token: 0 };
    const invite = await binary(['api', 'POST', '/control/v1/invites', '--field', 'name=visible', '--json'], http.env);
    assert.equal(invite.code, 0, invite.stderr);
    const data = JSON.parse(invite.stdout).data;
    assert.equal(data.request.bodyPresent, true);
    assert.equal(data.source.ephemeral, true);
    assert.deepEqual(data.response.body, { methods: { password: '█' }, secret: '█', authorization: '█', cookie: '█', token: '█' });
  } finally { await http.close(); }
});

test('api masks cookie and authorization names and all credential families in otherwise innocent strings', async () => {
  const http = await gateway((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ cookie: 'sentinel-cookie-value', authorization: 'sentinel-auth-value',
      public: ['prefix tokedex_ik_x suffix', 'tokedex_vk_x', 'tokedex_pat_x', 'tokedex_future_x', 'Bearer Q', 'Bearer longer88'], echo: 'Q', longEcho: 'longer88' }));
  });
  try {
    const result = await binary(['api', 'GET', '/credential-text', '--json'], http.env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).data.response.body,
      { cookie: '█', authorization: '█', public: ['█', '█', '█', '█', '█', '█'], echo: 'Q', longEcho: '█' });
    safe(result);
  } finally { await http.close(); }
});

test('api reports fixed fail-closed limit kinds without disclosing values', async () => {
  let deep: unknown = { public: 'visible' };
  for (let index = 0; index < 40; index++) deep = { nested: deep };
  const cases = [
    ['depth', deep],
    ['nodes', Array.from({ length: 100_001 }, () => null)],
    ['secret count', { secret: Array.from({ length: 1030 }, (_, index) => `sentinel-${index}`) }],
    ['work budget', { secret: Array.from({ length: 200 }, (_, index) => `sentinel-${index}`), public: 'v'.repeat(100_000) }],
    ['name collision', { secret: ['alphabet', 'bravoooo'], alphabet: true, bravoooo: false }],
  ] as const;
  let payload: unknown;
  const http = await gateway((_request, response) => {
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(payload));
  });
  try {
    for (const [kind, value] of cases) {
      payload = value;
      const result = await binary(['api', 'GET', '/limits', '--json'], http.env);
      assert.equal(result.code, 0, result.stderr);
      const response = JSON.parse(result.stdout).data.response;
      assert.equal(typeof response.body, 'string', kind);
      assert.equal(response.body, '█', kind);
      assert.equal(response.notice, `Output masked because the ${kind} limit was reached.`);
      safe(result);
    }
  } finally { await http.close(); }
});

test('api input rejects a non-regular descriptor containing valid JSON without dispatch', async () => {
  const http = await gateway((_request, response) => { response.end('{}'); });
  const directory = await mkdtemp(join(tmpdir(), 'api-nonregular-'));
  const path = join(directory, 'input');
  execFileSync('mkfifo', [path]);
  const reader = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const writer = await open(path, constants.O_WRONLY | constants.O_NONBLOCK);
    try { await writer.writeFile('{"name":"visible"}'); } finally { await writer.close(); }
    // An inherited FIFO has valid JSON plus EOF, so removing the regular-file
    // check would dispatch; unrelated parse/read failures cannot pass this test.
    const result = await binary(['api', 'POST', '/nonregular', '--input', '/dev/fd/3', '--json'], http.env, '', reader.fd);
    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(http.requests.length, 0);
  } finally { await reader.close(); await http.close(); await rm(directory, { recursive: true, force: true }); }
});

test('doctor failures gate scripts on connection or login but not gateway version availability', async () => {
  let health = true; let login = true; let version = true;
  const http = await gateway((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/healthz') response.end(JSON.stringify({ ok: health, service: 'tokedex' }));
    else if (request.url === '/control/v1/me') { response.statusCode = login ? 200 : 401; response.end(JSON.stringify(principal)); }
    else { response.statusCode = version ? 200 : 404; response.end(JSON.stringify({ object: 'release', version: 'source', environment: 'fixture', commit: null, catalogue: null })); }
  });
  try {
    for (const flags of [[false, true, true], [true, false, true], [false, false, false], [true, true, false]]) {
      [health, login, version] = flags as [boolean, boolean, boolean];
      const result = await binary(['doctor', '--json'], http.env);
      assert.equal(result.code, health && login ? 0 : 1, result.stderr);
      assert.equal(result.stderr, '');
      const data = JSON.parse(result.stdout).data;
      assert.equal(data.connection.ok, health); assert.equal(data.login.ok, login);
      assert.equal(data.gatewayVersion.available, version); safe(result);
    }
  } finally { await http.close(); }
});

test('api request Bearer and link values under innocent names keep no minimum: their short echoes are masked', async () => {
  const http = await gateway((_request, response) => {
    response.writeHead(201, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ bearerEcho: 'Q', linkEcho: 'Z7', visible: 'public' }));
  });
  try {
    const result = await binary(['api', 'POST', '/request-floor', '--field', 'note=Bearer Q', '--field', 'next=/r?token=Z7', '--json'], http.env);
    assert.equal(result.code, 0, result.stderr);
    const data = JSON.parse(result.stdout).data;
    assert.deepEqual(data.response.body, { bearerEcho: '█', linkEcho: '█', visible: 'public' });
    safe(result);
  } finally { await http.close(); }
});

test('api response alias floor preserves seven-character echoes and masks eight before jq and applied-write fallback', async () => {
  const payload = { secret: ['short77', 'long8888'], shortEcho: 'short77', longEcho: 'long8888',
    requestEcho: 'req5', bearerEcho: 'Q', familyEcho: 'tokedex_x_y', authorizationText: 'Bearer Z', textEcho: 'Z',
    'prefix-short77': true, 'prefix-long8888': false };
  const expected = { secret: '█', shortEcho: 'short77', longEcho: '█', requestEcho: '█', bearerEcho: '█',
    familyEcho: '█', authorizationText: '█', textEcho: 'Z', 'prefix-short77': true, '█': false };
  const http = await gateway((_request, response) => {
    response.writeHead(201, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(payload));
  });
  try {
    for (const mode of ['jq', 'fallback']) {
      const result = await binary(['api', 'POST', '/floor-fixture', '--field', 'password=req5', '--json', '--jq',
        mode === 'jq' ? '.data.response.body' : '., error("sentinel-filter")'], { ...http.env, TOKEDEX_TOKEN: 'Q' });
      assert.equal(result.code, mode === 'jq' ? 0 : 1, result.stderr);
      const body = mode === 'jq' ? JSON.parse(result.stdout) : JSON.parse(result.stdout).data.response.body;
      assert.deepEqual(body, expected);
      if (mode === 'fallback') {
        assert.equal(JSON.parse(result.stderr).error.code, 'CHANGE_APPLIED_JQ_FAILED');
        assert.equal(JSON.parse(result.stdout).data.request.path, '/floor-fixture');
      }
      assert.doesNotMatch(result.stdout + result.stderr, /long8888|req5|tokedex_x_y|Bearer Z/u);
      safe(result);
    }
    assert.equal(http.requests.length, 2);
    assert.ok(http.requests.every((request) => request.body === '{"password":"req5"}'));
    const preview = await binary(['api', 'POST', '/floor-fixture', '--field', 'password=req5', '--field', 'echo=req5', '--dry-run', '--json'], {});
    assert.equal(preview.code, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).data.request.body, { password: '█', echo: '█' });
    assert.equal(http.requests.length, 2);
  } finally { await http.close(); }
});

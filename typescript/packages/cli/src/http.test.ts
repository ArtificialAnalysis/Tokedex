import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'vitest';
import { connection } from './connection.js';
import { CliError } from './errors.js';
import { configureRequestDeadline, connectDeadline, requestDeadline, withRequestDeadlines } from './deadline.js';
import { getJson, requestJson, requestResponse } from './http.js';
import { run } from './main.js';
import { parseCommand } from './parser.js';

async function gateway(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const requests: { method: string | undefined; path: string | undefined; body: string; type: string | undefined; bearer: string | undefined }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8'); request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, path: request.url, body,
        type: request.headers['content-type'], bearer: request.headers.authorization });
      handler(request, response);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  return { requests, connection: connection('synthetic-transport-token', { profile: 'fixture', profileSource: 'flag' },
    { origin, hostSource: 'flag' }, 'TOKEDEX_TOKEN', true),
  close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); } };
}

const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof CliError); assert.equal(error.code, expected);
  assert.doesNotMatch(error.hint + error.fix, /sentinel|synthetic-transport-token/u); return true;
};


// Each test starts its own gateway, and the slow ones wait out real request deadlines, so they overlap.
test.concurrent('strict JSON consumers report explicit applied outcomes while API consumers withhold unreadable accepted bodies', async () => {
  const http = await gateway((_request, response) => { response.writeHead(201, { 'Content-Type': 'application/json' }); response.end('sentinel-invalid-json'); });
  try {
    assert.deepEqual(await requestResponse(http.connection, '/synthetic', { method: 'POST' }), { status: 201, body: null, bodyFormat: 'withheld' });
    await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'POST' }), code('CHANGE_APPLIED_RESPONSE_INVALID'));
    await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'GET' }), code('INVALID_RESPONSE'));
    await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'OPTIONS', body: { probe: true } }), code('INVALID_RESPONSE'));
    assert.equal(http.requests.at(-1)?.body, '{"probe":true}');
    assert.deepEqual(await requestResponse(http.connection, '/synthetic', { method: 'OPTIONS' }), { status: 201, body: null, bodyFormat: 'withheld' });
    assert.equal(http.requests.length, 5);
  } finally { await http.close(); }
});

test.concurrent('write server errors preserve uncertainty after a recorded mutation, unlike read server errors', async () => {
  let mutations = 0;
  const http = await gateway((request, response) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? '')) mutations++;
    response.writeHead(500, { 'Content-Type': 'application/json' }); response.end('{"error":"sentinel-server-detail"}');
  });
  try {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await assert.rejects(requestJson(http.connection, '/synthetic', { method }), (error: unknown) => {
        code('GATEWAY_UNAVAILABLE')(error); assert.ok(error instanceof CliError);
        assert.match(error.fix, /write outcome may be unknown.*inspect gateway state before repeating/iu);
        assert.match(error.fix, /no automatic retry/iu); assert.doesNotMatch(error.fix, /trying again/iu); return true;
      });
    }
    await assert.rejects(requestResponse(http.connection, '/synthetic', { method: 'POST' }), (error: unknown) => {
      code('GATEWAY_UNAVAILABLE')(error); assert.ok(error instanceof CliError);
      assert.match(error.fix, /write outcome may be unknown/iu); return true;
    });
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      await assert.rejects(requestJson(http.connection, '/synthetic', { method }), (error: unknown) => {
        code('GATEWAY_UNAVAILABLE')(error); assert.ok(error instanceof CliError);
        assert.doesNotMatch(error.fix, /write outcome|repeating/iu); return true;
      });
    }
    assert.equal(mutations, 5); assert.equal(http.requests.length, 8);
  } finally { await http.close(); }
});

test.concurrent('OPTIONS network errors and timeouts never claim an unknown write outcome, unlike POST', async () => {
  let hold = false;
  const http = await gateway((request) => { if (!hold) request.socket.destroy(); });
  try {
    for (const held of [false, true]) {
      hold = held;
      for (const method of ['OPTIONS', 'POST']) {
        await assert.rejects(requestJson(http.connection, '/synthetic', { method, timeoutMs: 500 }), (error: unknown) => {
          code(held ? 'REQUEST_TIMEOUT' : 'TRANSPORT_FAILED')(error); assert.ok(error instanceof CliError);
          if (method === 'POST') assert.match(error.fix, /write outcome may be unknown/iu);
          else assert.doesNotMatch(error.hint + error.fix, /write outcome|accepted the change|changes.*applied/iu);
          return true;
        });
      }
    }
    assert.equal(http.requests.length, 4);
  } finally { await http.close(); }
});

test.concurrent('a per-request deadline and a non-mutating POST shape timeout and server-error wording', async () => {
  let hold = true;
  const http = await gateway((_request, response) => {
    if (!hold) { response.writeHead(500, { 'Content-Type': 'application/json' }); response.end('{"error":"sentinel-server-detail"}'); }
  });
  try {
    for (const mutating of [false, undefined]) {
      const note = (error: unknown) => {
        assert.ok(error instanceof CliError);
        if (mutating === false) assert.doesNotMatch(error.hint + error.fix, /write outcome|accepted the change/iu);
        else assert.match(error.fix, /write outcome may be unknown/iu);
        return true;
      };
      const options = { method: 'POST', timeoutMs: 300, ...(mutating === undefined ? {} : { mutating }) };
      hold = true;
      await assert.rejects(requestJson(http.connection, '/synthetic', options), (error: unknown) => {
        code('REQUEST_TIMEOUT')(error); assert.ok(error instanceof CliError);
        assert.match(error.fix, /limited to 0\.3 seconds and was not retried/u); return note(error);
      });
      hold = false;
      await assert.rejects(requestJson(http.connection, '/synthetic', options), (error: unknown) => code('GATEWAY_UNAVAILABLE')(error) && note(error));
    }
    assert.equal(http.requests.length, 4);
  } finally { await http.close(); }
});

test.concurrent('404 missing resources use fixed not-found diagnostics rather than claiming unsupported routes', async () => {
  const http = await gateway((_request, response) => {
    response.writeHead(404, { 'Content-Type': 'application/json' }); response.end('{"message":"sentinel-missing-resource"}');
  });
  try {
    await assert.rejects(requestJson(http.connection, '/control/v1/inference-keys/missing-fixture', { method: 'DELETE' }), (error: unknown) => {
      code('NOT_FOUND')(error); assert.ok(error instanceof CliError); assert.equal(error.exitCode, 5);
      assert.match(error.hint, /resource.*not found/iu);
      assert.doesNotMatch(error.hint + error.fix, /unsupported|supports this command|gateway route was not found/iu); return true;
    });
    assert.equal(http.requests.length, 1);
  } finally { await http.close(); }
});

test.concurrent('API transport returns bounded unknown JSON for consumer masking and withholds non-JSON with success metadata', async () => {
  let type = 'application/json'; let body: string | Buffer = '{"token":"sentinel-raw","public":true}'; let status = 201;
  const http = await gateway((_request, response) => {
    response.writeHead(status, { 'Content-Type': type, 'Set-Cookie': 'sentinel-cookie' }); response.end(body);
  });
  try {
    assert.deepEqual(await requestResponse(http.connection, '/synthetic', { method: 'POST' }), {
      status: 201, body: { token: 'sentinel-raw', public: true }, bodyFormat: 'json',
    });
    type = 'application/problem+json';
    assert.equal((await requestResponse(http.connection, '/synthetic', { method: 'POST' })).bodyFormat, 'json');
    for (const [contentType, content] of [['text/plain', 'sentinel-non-json'], ['application/json', 'sentinel-invalid'],
      ['application/json', Buffer.from([0x22, 0xff, 0x22])]] as const) {
      type = contentType; body = content;
      assert.deepEqual(await requestResponse(http.connection, '/synthetic', { method: 'POST' }), { status: 201, body: null, bodyFormat: 'withheld' });
    }
    body = JSON.stringify('x'.repeat(1024 * 1024));
    assert.deepEqual(await requestResponse(http.connection, '/synthetic', { method: 'POST' }), { status: 201, body: null, bodyFormat: 'withheld' });
    await assert.rejects(requestResponse(http.connection, '/synthetic', { method: 'GET' }), code('RESPONSE_TOO_LARGE'));
    status = 204;
    assert.deepEqual(await requestResponse(http.connection, '/synthetic', { method: 'DELETE' }), { status: 204, body: null, bodyFormat: 'empty' });
    status = 200;
    assert.deepEqual(await requestResponse(http.connection, '/synthetic', { method: 'HEAD' }), { status: 200, body: null, bodyFormat: 'empty' });
  } finally { await http.close(); }
});

test.concurrent('a route reader can set its own bounded response size while generic reads retain the default', async () => {
  const path = '/synthetic-inventory';
  let data = 'x'.repeat(1024 * 1024);
  const http = await gateway((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(data));
  });
  try {
    await assert.rejects(getJson(http.connection, path), code('RESPONSE_TOO_LARGE'));
    await assert.rejects(requestResponse(http.connection, path, { method: 'GET' }), code('RESPONSE_TOO_LARGE'));
    assert.equal(await getJson(http.connection, path, { responseLimitMiB: 2 }), data);

    data = 'x'.repeat(2 * 1024 * 1024);
    await assert.rejects(getJson(http.connection, path, { responseLimitMiB: 2 }), code('RESPONSE_TOO_LARGE'));
  } finally { await http.close(); }
});

test.concurrent('all transport consumers refuse redirects, invalid methods, unsafe URLs and GET bodies without retries', async () => {
  const target = await gateway((_request, response) => { response.end('sentinel-target'); });
  const http = await gateway((_request, response) => {
    response.writeHead(307, { Location: `${target.connection.source.origin}/target` }); response.end();
  });
  try {
    for (const path of ['//sentinel.example/path', 'https://sentinel.example/path', '/a/../b', '/%2e%2e/b', '/a#sentinel', '/a\\b', '/a\nb']) {
      await assert.rejects(requestJson(http.connection, path, { method: 'POST' }), code('USAGE'));
    }
    await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'GET', body: {} }), code('USAGE'));
    await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'TRACE' }), code('USAGE'));
    await assert.rejects(getJson(http.connection, '/synthetic?secret=sentinel'), code('USAGE'));
    assert.equal(http.requests.length, 0);
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      await assert.rejects(requestJson(http.connection, '/synthetic', { method }), code('REDIRECT_REFUSED'));
    }
    assert.equal(http.requests.length, 4); assert.equal(target.requests.length, 0);
  } finally { await http.close(); await target.close(); }
});

test.concurrent('first-account diagnostics map only a bounded parsed code and never remote messages or secret details', async () => {
  let reply = JSON.stringify({ error: { code: 'first_account_required', message: 'sentinel-private', url: 'https://example.test/#invite=sentinel-private' } });
  const http = await gateway((_request, response) => {
    response.writeHead(409, { 'Content-Type': 'application/json' }); response.end(reply);
  });
  try {
    for (const method of ['GET', 'POST']) await assert.rejects(requestJson(http.connection, '/control/v1/invites', { method }), (error: unknown) => {
      assert.ok(error instanceof CliError); assert.equal(error.code, 'FIRST_ACCOUNT_REQUIRED'); assert.equal(error.exitCode, 6);
      assert.match(error.fix, /dashboard.*interactive/u); assert.doesNotMatch(error.hint + error.fix, /sentinel|#invite/u); return true;
    });
    for (const body of ['not-json', 'null', '{"error":null}', '{"error":{"code":"unknown","message":"first_account_required sentinel-private"}}',
      JSON.stringify({ padding: 'x'.repeat(64 * 1024), error: { code: 'first_account_required' } })]) {
      reply = body;
      await assert.rejects(requestJson(http.connection, '/control/v1/invites', { method: 'POST' }), code('CONFLICT'));
    }
    assert.equal(http.requests.length, 7, 'each request is attempted only once');
  } finally { await http.close(); }
});

test.concurrent('conflicts name a recognized gateway code with CLI text only, and fall back to CONFLICT otherwise', async () => {
  let status = 409; let reply = '';
  const http = await gateway((_request, response) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(reply); });
  const leak = { message: 'sentinel-private', review: { digest: 'sha256:sentinel' }, param: 'sentinel-param' };
  try {
    for (const [error, expected] of [[{ code: 'review_required' }, 'REVIEW_REQUIRED'], [{ code: 'review_stale' }, 'REVIEW_STALE'],
      [{ code: 'slug_taken' }, 'SLUG_TAKEN'], [{ code: 'rotation_in_progress' }, 'ROTATION_IN_PROGRESS'], [{ code: 'key_revoked' }, 'KEY_REVOKED'],
      [{ code: 'unique_conflict', param: 'window' }, 'BUDGET_EXISTS'], [{ code: 'unique_conflict', param: 'Idempotency-Key' }, 'CONFLICT'],
      [{ code: 'unique_conflict' }, 'CONFLICT'], [{ code: 'write_conflict' }, 'CONFLICT'], [{ code: 'Review_Required' }, 'CONFLICT']] as const) {
      reply = JSON.stringify({ error: { ...leak, ...error } });
      await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'POST' }), (thrown: unknown) => {
        code(expected)(thrown); assert.equal((thrown as CliError).exitCode, 6); return true;
      }, JSON.stringify(error));
    }
    // The same codes reach the api command and management-key routes, so each fix names the request form too.
    for (const [error, form] of [['rotation_in_progress', /--end-previous-grace.*endPreviousGrace/u], ['key_revoked', /create a new key/iu],
      ['review_required', /\?dryRun=true.*--acknowledge <digest>.*acknowledge field/u]] as const) {
      reply = JSON.stringify({ error: { code: error } }); status = 409;
      await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'POST' }), (thrown: unknown) => {
        assert.match((thrown as CliError).fix, form); assert.doesNotMatch((thrown as CliError).hint, /reduces access/u); return true;
      }, error);
    }
    // A recognized code under another status keeps that status's mapping.
    status = 400; reply = JSON.stringify({ error: { code: 'review_required' } });
    await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'POST' }), code('USAGE'));
  } finally { await http.close(); }
});

test.concurrent('public CLI preserves an observed refusal when its diagnostic JSON body stalls', async () => {
  let status = 403;
  const http = await gateway((_request, response) => {
    response.writeHead(status, { 'Content-Type': 'application/json' }); response.write('{"error":');
  });
  try {
    for (const expected of [{ status: 403, exit: 4, code: 'FORBIDDEN' }, { status: 409, exit: 6, code: 'CONFLICT' }]) {
      status = expected.status;
      for (const action of ['show', 'disable']) {
        const result = await new Promise<{ exit: number; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(process.execPath, [new URL('../bin.mjs', import.meta.url).pathname, 'users', action, '--id', 'usr_synthetic', '--json'], {
            env: { PATH: process.env.PATH, TOKEDEX_HOST: http.connection.source.origin, TOKEDEX_TOKEN: 'synthetic-transport-token', TOKEDEX_TIMEOUT: '1' }, stdio: 'pipe',
          });
          let stdout = ''; let stderr = '';
          child.stdout.on('data', (chunk) => { stdout += String(chunk); }); child.stderr.on('data', (chunk) => { stderr += String(chunk); }); child.stdin.end();
          const timer = setTimeout(() => { child.kill(); }, 10_000);
          child.on('error', (error) => { clearTimeout(timer); reject(error); });
          child.on('close', (exit) => { clearTimeout(timer); resolve({ exit: exit ?? 1, stdout, stderr }); });
        });
        assert.equal(result.stdout, ''); assert.equal(result.exit, expected.exit, result.stderr);
        assert.equal(JSON.parse(result.stderr).error.code, expected.code);
        assert.doesNotMatch(result.stderr, /outcome may be unknown|REQUEST_TIMEOUT|synthetic-transport-token/u);
      }
    }
    assert.equal(http.requests.length, 4, 'neither refused reads nor writes retry');
  } finally { await http.close(); }
});

test('a request waits 3 seconds for a read and 15 for a write, and --timeout or TOKEDEX_TIMEOUT sets every deadline', async () => {
  const parse = (...argv: string[]) => parseCommand(['doctor', ...argv]);
  await withRequestDeadlines(async () => {
    assert.equal(requestDeadline(false), 3000);
    assert.equal(requestDeadline(true), 15_000);
    assert.equal(requestDeadline(true, 300), 300, 'a command deadline applies when nothing is configured');
  });
  await withRequestDeadlines(async () => {
    configureRequestDeadline(parse(), { TOKEDEX_TIMEOUT: '20' });
    assert.equal(requestDeadline(false), 20_000);
    assert.equal(requestDeadline(true), 20_000);
    assert.equal(requestDeadline(true, 30_000), 30_000, 'a configured timeout never shortens a command that needs longer');
    assert.equal(connectDeadline(), 20_000);
  });
  await withRequestDeadlines(async () => {
    configureRequestDeadline(parse('--timeout', '45'), { TOKEDEX_TIMEOUT: '20' });
    assert.equal(requestDeadline(false), 45_000, 'the flag takes precedence over the environment');
  });
  await withRequestDeadlines(async () => { assert.equal(requestDeadline(false), 3000, 'a run never inherits another run\'s setting'); });

  const http = await gateway(() => { /* never answers */ });
  try {
    await withRequestDeadlines(async () => {
      configureRequestDeadline(parse('--timeout', '1'), {});
      await assert.rejects(requestJson(http.connection, '/synthetic', { method: 'GET' }), (error: unknown) => {
        code('REQUEST_TIMEOUT')(error); assert.ok(error instanceof CliError);
        assert.match(error.fix, /limited to 1 seconds and was not retried\. Allow longer with --timeout <seconds> or TOKEDEX_TIMEOUT\./u);
        return true;
      });
    });
  } finally { await http.close(); }
});

test('an invalid --timeout or TOKEDEX_TIMEOUT is refused before any request, without echoing the value', async () => {
  for (const [argv, environment] of [
    [['doctor', '--host', 'http://127.0.0.1:9', '--timeout', '0'], {}],
    [['doctor', '--host', 'http://127.0.0.1:9', '--timeout', '601'], {}],
    [['doctor', '--host', 'http://127.0.0.1:9'], { TOKEDEX_TIMEOUT: 'sentinel-30s' }],
  ] as const) {
    let stderr = '';
    const exit = await run(argv, { stdout: () => {}, stderr: (text) => { stderr += text; } }, environment);
    assert.equal(exit, 2);
    const { error } = JSON.parse(stderr) as { error: { code: string; hint: string } };
    assert.equal(error.code, 'USAGE');
    assert.match(error.hint, /(--timeout|TOKEDEX_TIMEOUT) is a whole number of seconds from 1 to 600\./u);
    assert.doesNotMatch(stderr, /sentinel|601/u);
  }
});

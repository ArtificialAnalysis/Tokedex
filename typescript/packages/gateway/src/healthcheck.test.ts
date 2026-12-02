import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkGatewayReadiness } from './healthcheck-probe.js';

async function listening(handler: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/readyz` };
}

async function closedPortUrl(): Promise<string> {
  const { server, url } = await listening(() => undefined);
  server.close();
  await once(server, 'close');
  return url;
}

test('a 200 on the readiness path is healthy without retaining the document', async () => {
  const { server, url } = await listening((_request, response) => response.end('{"ok":true}'));
  try {
    assert.deepEqual(await checkGatewayReadiness(url), { healthy: true });
  } finally {
    server.close();
  }
});

test('any other status is unhealthy and names it', async () => {
  const { server, url } = await listening((_request, response) => { response.statusCode = 503; response.end('starting'); });
  try {
    assert.deepEqual(await checkGatewayReadiness(url), { healthy: false, retryable: false, reason: `${url} answered 503` });
  } finally {
    server.close();
  }
});



function runHealthcheck(url: string, script = fileURLToPath(new URL('./healthcheck.ts', import.meta.url)), preload?: string, failFast = false): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', ...(preload === undefined ? [] : ['--import', pathToFileURL(preload).href]), script, ...(failFast ? ['--fail-fast'] : []), url], {
      env: { ...process.env, TOKEDEX_MASTER_KEY: 'healthcheck-placeholder' },
    }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : Number(error.code ?? 1), stdout, stderr });
    });
  });
}


test('run through a symlinked path it still checks, and fails against a closed port', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'healthcheck-link-'));
  try {
    const link = join(directory, 'healthcheck.ts');
    await symlink(fileURLToPath(new URL('./healthcheck.ts', import.meta.url)), link);
    const refused = await closedPortUrl();
    assert.deepEqual(await runHealthcheck(refused, link), { code: 1, stdout: '', stderr: `unhealthy: ${refused} is unreachable: ECONNREFUSED\n` });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});



test('readiness and other public paths send no authorization even with a master key set', async () => {
  const { server, url } = await listening((request, response) => {
    assert.equal(request.headers.authorization, undefined);
    response.end('{"keyNames":["private-name"],"virtualKeyCount":731}');
  });
  try {
    for (const path of ['/readyz', '/healthz']) {
      assert.deepEqual(await runHealthcheck(new URL(path, url).href), { code: 0, stdout: 'healthy\n', stderr: '' });
    }
  } finally { server.close(); }
});

test('control-status probes authenticate only loopback hosts and refuse remote hosts before dispatch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'healthcheck-hosts-'));
  const { server, url } = await listening((request, response) => {
    assert.equal(request.headers.authorization, 'Bearer healthcheck-placeholder');
    response.end('{"keyNames":["private-name"],"virtualKeyCount":731}');
  });
  const preload = join(directory, 'record-request.mjs');
  const calls = join(directory, 'calls.jsonl');
  try {
    await writeFile(preload, [
      "import http from 'node:http';",
      "import { appendFileSync } from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const request = http.request;',
      'http.request = (target, options, callback) => {',
      `  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ target, headers: options.headers }) + '\\n');`,
      `  return request(${JSON.stringify(url)}, options, callback);`,
      '};',
      'syncBuiltinESMExports();',
    ].join('\n'));
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      assert.deepEqual(await runHealthcheck(`http://${host}:4000/control/status`, undefined, preload), { code: 0, stdout: 'healthy\n', stderr: '' });
    }
    const sent = await readFile(calls, 'utf8');
    assert.equal(sent.trim().split('\n').length, 3);
    for (const host of ['other-host.invalid', 'localhost.other-host.invalid', '127.0.0.2', '[::2]']) {
      const target = `http://${host}:4000/control/status`;
      assert.deepEqual(await runHealthcheck(target, undefined, preload), {
        code: 1,
        stdout: '',
        stderr: `unhealthy: ${target} refuses a non-loopback control-status probe\n`,
      });
      assert.equal(await readFile(calls, 'utf8'), sent, 'a refused probe must not dispatch an HTTP request');
    }
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test('an unhealthy control-status response never prints its document', async () => {
  const { server, url } = await listening((_request, response) => {
    response.statusCode = 503;
    response.end('{"keyNames":["private-name"],"virtualKeyCount":731}');
  });
  const target = url.replace('/readyz', '/control/status');
  try {
    assert.deepEqual(await runHealthcheck(target), { code: 1, stdout: '', stderr: `unhealthy: ${target} answered 503\n` });
  } finally { server.close(); }
});

test('terminal exit 3 requires the explicit fail-fast mode', async () => {
  const { server, url } = await listening((_request, response) => { response.statusCode = 503; response.end('private document'); });
  try {
    assert.equal((await runHealthcheck(url)).code, 1);
    assert.deepEqual(await runHealthcheck(url, undefined, undefined, true), { code: 3, stdout: '', stderr: `unhealthy: ${url} answered 503\n` });
  } finally { server.close(); }
  const refused = await closedPortUrl();
  assert.equal((await runHealthcheck(refused, undefined, undefined, true)).code, 1);
  const remote = 'http://other-host.invalid/control/status';
  assert.equal((await runHealthcheck(remote)).code, 1);
  assert.deepEqual(await runHealthcheck(remote, undefined, undefined, true), { code: 3, stdout: '', stderr: `unhealthy: ${remote} refuses a non-loopback control-status probe\n` });
});

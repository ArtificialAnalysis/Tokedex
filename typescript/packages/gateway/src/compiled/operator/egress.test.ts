import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { test } from 'vitest';
import { Agent, fetch as undiciFetch } from 'undici';

import { validateOperatorBaseUrl } from './address-policy.js';
import { createGuardedLookup, createOperatorFetch } from './egress.js';
import { OPERATOR_HOP_HEADER, setInboundSession, withInboundHops } from './hops.js';
import type { ServerResponse } from 'node:http';

const PRIVATE_ON = { allowPrivateNetworkOrigins: true };
const PRIVATE_OFF = { allowPrivateNetworkOrigins: false };

async function listen(server: Server | ReturnType<typeof createTcpServer>): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: Server | ReturnType<typeof createTcpServer>): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

// A resolver that answers from a script, one answer per call.
function scriptedResolver(answers: readonly (readonly string[])[]) {
  const calls: { hostname: string; family: number | undefined }[] = [];
  let next = 0;
  const resolve = (hostname: string, options: { readonly all: true; readonly family?: number }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
    calls.push({ hostname, family: options.family });
    const answer = answers[Math.min(next, answers.length - 1)] ?? [];
    next += 1;
    callback(null, answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  };
  return { resolve, calls };
}

function lookupResult(lookup: ReturnType<typeof createGuardedLookup>, all: boolean): Promise<{ error: unknown; result: unknown }> {
  return new Promise((resolve) => {
    (lookup as unknown as (hostname: string, options: object, callback: (...args: unknown[]) => void) => void)('operator.test', { all }, (error, ...result) => {
      resolve({ error, result });
    });
  });
}

test('undici hands the connector lookup to net.connect and tls.connect', async () => {
  let connections = 0;
  const http = createHttpServer((_request, response) => response.end('ok'));
  http.on('connection', () => { connections += 1; });
  const tcp = createTcpServer((socket) => { connections += 1; socket.destroy(); });
  const [httpPort, tcpPort] = [await listen(http), await listen(tcp)];
  const seen: string[] = [];
  const agent = new Agent({
    connect: {
      lookup: ((hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
        seen.push(hostname);
        if (options.all === true) callback(null, [{ address: '127.0.0.1', family: 4 }]);
        else callback(null, '127.0.0.1', 4);
      }) as never,
    },
  });
  try {
    const response = await undiciFetch(`http://lookup-proof.test:${httpPort}/`, { dispatcher: agent });
    assert.equal(await response.text(), 'ok', 'net.connect reached the address the lookup chose');
    await assert.rejects(undiciFetch(`https://lookup-proof-tls.test:${tcpPort}/`, { dispatcher: agent }));
    assert.deepEqual(seen, ['lookup-proof.test', 'lookup-proof-tls.test']);
    assert.equal(connections, 2, 'tls.connect also dialled the address the lookup chose');
  } finally {
    await agent.close();
    await close(http);
    await close(tcp);
  }
});

test('the guarded lookup answers single and all-address calls and refuses any bad address', async () => {
  const origin = validateOperatorBaseUrl('https://operator.test', PRIVATE_OFF);
  const ok = createGuardedLookup({ origin, policy: PRIVATE_OFF, resolve: scriptedResolver([['8.8.8.8', '2606:4700::1111']]).resolve });
  assert.deepEqual(await lookupResult(ok, false), { error: null, result: ['8.8.8.8', 4] });
  assert.deepEqual((await lookupResult(ok, true)).result, [[{ address: '8.8.8.8', family: 4 }, { address: '2606:4700::1111', family: 6 }]]);
  for (const answer of [['8.8.8.8', '169.254.169.254'], ['10.0.0.1'], ['2606:4700::1111', '::ffff:127.0.0.1'], []]) {
    const lookup = createGuardedLookup({ origin, policy: PRIVATE_OFF, resolve: scriptedResolver([answer]).resolve });
    for (const all of [false, true]) {
      const { error } = await lookupResult(lookup, all);
      assert.ok(error instanceof Error && (error as NodeJS.ErrnoException).code === 'EOPERATORORIGIN', `${answer.join(',')} all=${all}`);
    }
  }
});

test('DNS rebinding between two requests is refused at the second connection', async () => {
  const origin = validateOperatorBaseUrl('https://operator.test', PRIVATE_OFF);
  const lookup = createGuardedLookup({ origin, policy: PRIVATE_OFF, resolve: scriptedResolver([['8.8.8.8'], ['10.0.0.1']]).resolve });
  assert.equal((await lookupResult(lookup, false)).error, null, 'the first answer is public');
  assert.match(String((await lookupResult(lookup, false)).error), /private-network address/u, 'the rebound answer is refused');

  let connections = 0;
  const server = createHttpServer((_request, response) => {
    response.setHeader('connection', 'close');
    response.end('{}');
  });
  server.on('connection', () => { connections += 1; });
  const port = await listen(server);
  const scripted = scriptedResolver([['127.0.0.1'], ['169.254.169.254']]);
  const operator = createOperatorFetch({ origin: validateOperatorBaseUrl(`http://operator.test:${port}`, PRIVATE_ON), policy: PRIVATE_ON, resolve: scripted.resolve });
  try {
    const first = await operator.fetch(`http://operator.test:${port}/v1/chat/completions`, { method: 'POST', body: '{}' });
    assert.equal(first.status, 200);
    await first.text();
    await assert.rejects(operator.fetch(`http://operator.test:${port}/v1/chat/completions`, { method: 'POST', body: '{}' }));
    assert.equal(scripted.calls.length, 2, 'each connection resolved again');
    assert.equal(connections, 1, 'the rebound address was never dialled');
  } finally {
    await operator.close();
    await close(server);
  }
});

test('a refused resolution never opens a socket, for http and https', async () => {
  let connections = 0;
  const server = createHttpServer((_request, response) => response.end('{}'));
  server.on('connection', () => { connections += 1; });
  const port = await listen(server);
  try {
    for (const [scheme, policy, answer] of [
      ['https', PRIVATE_OFF, '127.0.0.1'],
      ['https', PRIVATE_ON, '169.254.169.254'],
      ['http', PRIVATE_ON, '8.8.8.8'],
    ] as const) {
      const operator = createOperatorFetch({
        origin: validateOperatorBaseUrl(`${scheme}://operator.test:${port}`, PRIVATE_ON),
        policy,
        resolve: scriptedResolver([[answer]]).resolve,
      });
      await assert.rejects(operator.fetch(`${scheme}://operator.test:${port}/v1/chat/completions`, { method: 'POST', body: '{}' }), `${scheme} ${answer}`);
      await operator.close();
    }
    assert.equal(connections, 0);
  } finally {
    await close(server);
  }
});


interface Seen { url: string | undefined; headers: IncomingHttpHeaders }

async function recordingServer(handler: (url: string, response: ServerResponse) => void): Promise<{ server: Server; port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createHttpServer((request, response) => {
    seen.push({ url: request.url, headers: request.headers });
    handler(request.url ?? '', response);
  });
  return { server, port: await listen(server), seen };
}

test('every attempt of one request sends one session, and declared headers replace the client\'s', async () => {
  const { server, port, seen } = await recordingServer((_url, response) => { response.end('{}'); });
  const operator = createOperatorFetch({
    origin: validateOperatorBaseUrl(`http://operator.test:${port}`, PRIVATE_ON), policy: PRIVATE_ON, resolve: scriptedResolver([['127.0.0.1']]).resolve,
    headers: { 'user-agent': 'example-gateway/1.0' }, sessionHeader: 'x-upstream-session',
  });
  const attempt = async () => { await (await operator.fetch(`http://operator.test:${port}/v1/chat/completions`, { method: 'POST', body: '{}', headers: { 'user-agent': 'client' } })).text(); };
  try {
    let reads = 0;
    for (const session of ['ses_named', undefined]) {
      await withInboundHops(0, async () => {
        setInboundSession(async () => { reads += 1; return session; });
        await attempt();
        await attempt();
      });
    }
    const sessions = seen.map(({ headers }) => String(headers['x-upstream-session']));
    assert.deepEqual(sessions.slice(0, 2), ['ses_named', 'ses_named']);
    assert.match(sessions[2]!, /^ses_[0-9a-f]{32}$/u, 'a request with no known session still names one');
    assert.equal(sessions[3], sessions[2], 'and keeps it for its next attempt');
    assert.equal(reads, 2);
    assert.ok(seen.every(({ headers }) => headers['user-agent'] === 'example-gateway/1.0'));
  } finally {
    await operator.close();
    await close(server);
  }
});

test('operator egress stays inside its base URL, marks its hop, and never follows a redirect', async () => {
  const { server, port, seen } = await recordingServer((url, response) => {
    if (url.startsWith('/serving/v1/chat/completions')) {
      response.writeHead(307, { location: `/elsewhere` });
      response.end();
      return;
    }
    response.end('followed');
  });
  const operator = createOperatorFetch({
    origin: validateOperatorBaseUrl(`http://operator.test:${port}/serving`, PRIVATE_ON),
    policy: PRIVATE_ON,
    resolve: scriptedResolver([['127.0.0.1']]).resolve,
  });
  try {
    const redirected = await operator.fetch(`http://operator.test:${port}/serving/v1/chat/completions`, { method: 'POST', body: '{}', redirect: 'follow' });
    assert.equal(redirected.status, 307, 'the 3xx is returned, not followed, even when the caller asks to follow');
    assert.deepEqual(seen.map((entry) => entry.url), ['/serving/v1/chat/completions']);
    assert.equal(seen[0]?.headers[OPERATOR_HOP_HEADER], '1', 'a request that arrived with no hops leaves with one');
    const relayed = await withInboundHops(2, () => operator.fetch(`http://operator.test:${port}/serving/v1/chat/completions`, { method: 'POST', body: '{}' }));
    await relayed.text();
    assert.equal(seen[1]?.headers[OPERATOR_HOP_HEADER], '3', 'the count leaves one above the request being served');
    for (const url of [
      `http://operator.test:${port}/elsewhere`,
      `http://operator.test:${port}/servingx/v1/chat/completions`,
      `http://other.test:${port}/serving/v1/chat/completions`,
      `http://operator.test:${port}/serving/../elsewhere`,
      `http://operator.test:${port}/serving/%2e%2e/elsewhere`,
    ]) {
      await assert.rejects(operator.fetch(url, { method: 'POST', body: '{}' }), /limited to its declared base URL/u, url);
    }
    await assert.rejects(operator.fetch(new Request(`http://operator.test:${port}/serving/v1/chat/completions`)), /not a Request/u);
    assert.equal(seen.length, 2);
  } finally {
    await operator.close();
    await close(server);
  }
});


test('operator egress refuses the gateway itself and blocked IP literals before connecting', async () => {
  let connections = 0;
  const { server, port } = await recordingServer((_url, response) => response.end('{}'));
  server.on('connection', () => { connections += 1; });
  try {
    const byName = createOperatorFetch({
      origin: validateOperatorBaseUrl(`http://operator.test:${port}`, PRIVATE_ON),
      policy: PRIVATE_ON,
      selfPorts: [port],
      resolve: scriptedResolver([['127.0.0.1']]).resolve,
    });
    await assert.rejects(byName.fetch(`http://operator.test:${port}/v1/chat/completions`, { method: 'POST', body: '{}' }));
    await byName.close();
    assert.throws(() => createOperatorFetch({ origin: validateOperatorBaseUrl(`http://127.0.0.1:${port}`, PRIVATE_ON), policy: PRIVATE_ON, selfPorts: [port] }), /this gateway/u);
    assert.throws(() => createOperatorFetch({ origin: validateOperatorBaseUrl(`https://127.0.0.1:${port}`, PRIVATE_ON), policy: PRIVATE_OFF }), /private-network/u);
    assert.equal(connections, 0);
  } finally {
    await close(server);
  }
});

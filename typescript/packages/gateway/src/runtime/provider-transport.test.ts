import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { connect, createServer as netServer, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, onTestFinished, test } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { type CompiledProviderConfiguration, type TenantConfiguration } from '@tokedex/provider-configuration/schemas';
import { createCompiledGatewayDepsFromStore } from '../compiled/from-store.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { createTransportAuthorityFixture, installTransportAuthorityFixture, transportAuthority, type TransportAuthorityFixture } from './provider-transport.fixtures.js';
import { createProviderTransport } from './provider-transport.js';

test('provider transport rejects scoped Requests but preserves unmatched and caller-owned fetch', async () => {
  const target = 'https://127.0.0.1:1';
  const installed = transportAuthority(target, 'https://control.localhost');
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  assert.deepEqual(compiled.deployments.map((deployment) => deployment.providerId).sort(), ['xai', 'zai']);
  assert.equal(compiled.deploymentGroups.length, 2);
  const env = testEnv({});
  const state = initializeAdminState({ config: {
    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('fixture-master', env) },
  } }, installed);
  const deps = createCompiledGatewayDepsFromStore({ state, baseEnv: env, authority: installed.authority });
  const transport = createProviderTransport();
  try {
    const fetchImpl = transport.compose(deps).compiled.ports.fetchImpl!;
    await assert.rejects(fetchImpl(new Request(`${target}/api/paas/v4/chat/completions`,
      { signal: AbortSignal.abort(new Error('synthetic target abort')) })),
      { name: 'TypeError', message: 'provider transport accepts a URL, not a Request' });
    const abort = new Error('unmatched request abort');
    await assert.rejects(fetchImpl(new Request('http://127.0.0.1:1/unmatched', { signal: AbortSignal.abort(abort) })),
      (error: unknown) => error === abort);
    const owned: typeof fetch = async (input) => new Response(await (input as Request).text());
    const injected = { ...deps, compiled: { ...deps.compiled, ports: { ...deps.compiled.ports, fetchImpl: owned } } };
    assert.equal(transport.compose(injected), injected);
    const response = await transport.compose(injected).compiled.ports.fetchImpl!(
      new Request(`${target}/api/paas/v4/chat/completions`, { method: 'POST', body: 'caller-owned' }));
    assert.equal(await response.text(), 'caller-owned');
  } finally { await transport.close(); }
});


test('serialized transport fixtures still reject tampered compiled bytes and mismatched source', () => {
  const fixture = createTransportAuthorityFixture('https://target.localhost', 'https://control.localhost');
  const serialized = JSON.stringify(fixture);
  const tampered = JSON.parse(serialized) as TransportAuthorityFixture;
  tampered.compiled.tenantId = 'fixture-tampered-tenant';
  assert.throws(() => installTransportAuthorityFixture(tampered).authority, /content digest/);

  const mismatched = JSON.parse(serialized) as TransportAuthorityFixture;
  const { revision: _revision, contentDigest: _digest, ...tenant } = mismatched.authoring.tenantConfiguration as TenantConfiguration;
  tenant.deploymentGroups[0]!.discovery.listed = !tenant.deploymentGroups[0]!.discovery.listed;
  const authoring = { ...mismatched.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', tenant) };
  assert.throws(() => installTransportAuthorityFixture({ ...mismatched, authoring }).authority, /installed authoring does not match compiled authority/);
});

describe('Node gateway provider transport matches proxy opt-in and isolates direct family timers', () => {
  let directory: string;
  const sockets = new Set<Duplex>();
  const targetSockets = new Set<Duplex>();
  const tunnels: string[] = [];
  const paths: string[] = [];
  let streamCloses = 0;
  let target: ReturnType<typeof httpsServer>;
  let control: ReturnType<typeof httpsServer>;
  const proxy = httpServer();
  const occupied = netServer();
  const servers: (ReturnType<typeof httpsServer> | ReturnType<typeof httpServer>)[] = [proxy];
  const setupAbort = new AbortController();
  let setupCompleted = false;
  const cleanupFixture = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  };
  // Own partial setup before the first async filesystem operation. A late
  // non-abortable operation also runs this cleanup in the setup hook's finally.
  afterAll(async () => { setupAbort.abort(); await cleanupFixture(); });
  const port = (server: typeof target | typeof proxy) => (server.address() as AddressInfo).port;
  beforeAll(async () => {
    const deadline = setTimeout(() => setupAbort.abort(new Error('shared fixture setup deadline')), 10_000);
    const signal = setupAbort.signal;
    try {
    directory = await mkdtemp(join(tmpdir(), 'provider-transport-'));
    signal.throwIfAborted();
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(directory, 'key.pem'),
      '-out',
      join(directory, 'ca.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=target.localhost',
      '-addext',
      'subjectAltName=DNS:target.localhost,DNS:control.localhost',
    ],
    { stdio: 'ignore', timeout: 5_000, killSignal: 'SIGKILL' },
  );
  signal.throwIfAborted();
  const tls = { key: await readFile(join(directory, 'key.pem'), { signal }), cert: await readFile(join(directory, 'ca.pem'), { signal }) };
  signal.throwIfAborted();
  const upstream = (target: boolean) => {
    const server = httpsServer(tls, (request, response) => {
      paths.push(request.url!);
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      request.resume();
      request.on('end', () => {
        if (body !== '' && (JSON.parse(body) as { stream?: boolean }).stream) {
          response.setHeader('content-type', 'text/event-stream');
          const chunk = `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
            model: 'fixture', choices: [{ index: 0, delta: { content: 'loopback-stream' }, finish_reason: null }] })}\n\n`;
          response.write(chunk);
          const interval = setInterval(() => response.write(chunk), 100);
          response.once('close', () => { clearInterval(interval); streamCloses++; });
          return;
        }
        response.setHeader('content-type', 'application/json');
        if (!target) response.setHeader('connection', 'close');
        response.end(
          JSON.stringify({
            id: 'fixture',
            object: 'chat.completion',
            created: 1,
            model: 'fixture',
            choices: [{ index: 0, message: { role: 'assistant', content: 'loopback-answer' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      });
    });
    server.keepAliveTimeout = 120_000;
    server.on('connection', (socket) => {
      sockets.add(socket);
      if (target) targetSockets.add(socket);
      socket.on('close', () => {
        sockets.delete(socket);
        targetSockets.delete(socket);
      });
    });
    return server;
  };
  target = upstream(true);
  servers.push(target);
  control = upstream(false);
  servers.push(control);
    for (const server of servers) {
      signal.throwIfAborted();
      server.listen({ port: 0, host: '127.0.0.1', signal });
      await once(server, 'listening', { signal });
    }
    signal.throwIfAborted();
    await writeFile(join(directory, 'authority.fixture.json'), JSON.stringify(createTransportAuthorityFixture(
      `https://target.localhost:${port(target)}`, `https://control.localhost:${port(control)}`,
    )), { signal });
    proxy.on('connect', (request, client, head) => {
      assert.equal(request.url, `target.localhost:${port(target)}`);
      tunnels.push(request.url!);
      const upstreamSocket = connect(port(target), '127.0.0.1');
      sockets.add(client);
      sockets.add(upstreamSocket);
      client.on('close', () => sockets.delete(client));
      upstreamSocket.on('close', () => sockets.delete(upstreamSocket));
      client.on('error', () => upstreamSocket.destroy());
      upstreamSocket.on('error', () => client.destroy());
      upstreamSocket.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstreamSocket.write(head);
        client.pipe(upstreamSocket);
        upstreamSocket.pipe(client);
      });
    });
    await writeFile(join(directory, 'proxy-variable.fixture'), 'NODE_USE_ENV_PROXY=1\n', { signal });
    await writeFile(join(directory, 'proxy-options.fixture'), 'NODE_OPTIONS=--use-env-proxy\n', { signal });
    signal.throwIfAborted();
    setupCompleted = true;
    } finally {
      clearTimeout(deadline);
      if (!setupCompleted) {
        setupAbort.abort();
        await cleanupFixture();
      }
    }
  });
  // A case whose cleanup did not complete stops the matrix: its child may
  // still hold sockets a later case would count.
  let matrixStopped: string | undefined;
    for (const [mode, root] of [
      ['direct', 'node'],
      ['direct', 'config'],
      ['direct', 'standalone'],
      ['https-proxy', 'node'],
      ['proxy-no-optin', 'node'],
      ['proxy-argv', 'node'],
      ['proxy-options', 'node'],
      ['proxy-negative-override', 'node'],
      ['proxy-envfile-variable', 'node'],
      ['proxy-envfile-options', 'node'],
      ['disabled-family', 'node'],
      ['stream-abort', 'node'],
      ['no-proxy', 'node'],
      ['http-proxy', 'node'],
      ['injected', 'node'],
      ['injected', 'config'],
      ['injected', 'standalone'],
      ['reload', 'standalone'],
      ['listen-failure', 'node'],
      ['listen-failure', 'config'],
      ['listen-failure', 'standalone'],
      ['listen-cleanup-failure', 'node'],
      ['listen-cleanup-failure', 'config'],
      ['listen-cleanup-failure', 'standalone'],
      ['construction-failure', 'node'],
      ['construction-cleanup-failure', 'node'],
      ['construction-failure', 'config'],
      ['construction-cleanup-failure', 'config'],
      ['close-failure', 'node'],
      ['close-failure', 'config'],
      ['close-failure', 'standalone'],
    ]) {
      // The fork retains its 30s limit. Each serial case gets 5s to observe
      // termination/assertions, with a separate 5s cleanup hook, not a shared
      // wall-clock budget for all 31 independent Node processes.
      test(`${mode}/${root}`, async (t) => {
      assert.equal(matrixStopped, undefined, `${matrixStopped}: cleanup incomplete; stop the matrix`);
      let cleanupCompleted = false;
      // Registered first, so it runs after the cleanup hook below.
      onTestFinished(() => {
        if (!cleanupCompleted) matrixStopped = `${mode}/${root}`;
        assert.ok(cleanupCompleted, `${mode}/${root}: cleanup incomplete; stop the matrix`);
      });
      assert.ok(setupCompleted, 'shared fixture setup completed before any mode');
      // Darwin permits a wildcard bind alongside an IPv4 loopback listener.
      // Occupy that bind only where it proves the representative timeout or
      // a listener failure; other cases use an unbound IPv6 address for refusal.
      const needsOccupiedPort = mode === 'direct' && root === 'node' || mode!.startsWith('listen-');
      if (needsOccupiedPort && !occupied.listening) {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE' ? resolve() : reject(error);
          occupied.once('error', onError);
          occupied.listen({ port: port(target), host: '::', signal: setupAbort.signal }, () => {
            occupied.off('error', onError);
            resolve();
          });
        });
      } else if (!needsOccupiedPort && occupied.listening) {
        await new Promise<void>((resolve) => occupied.close(() => resolve()));
      }
      const started = performance.now();
      console.log(`MODE START ${mode}/${root} ${new Date().toISOString()}`);
      let passed = false;
      const priorTunnels = tunnels.length;
      let gatewayTunnels = priorTunnels;
      let baselineConnects = -1;
      const priorStreamCloses = streamCloses;
      const proxyUrl = `http://127.0.0.1:${port(proxy)}`;
      const child = fork(
        new URL('./provider-transport-child.fixtures.ts', import.meta.url),
        [mode!, root!, String(port(target)), String(port(control)), directory],
        {
          execArgv: ['--import', 'tsx', '--import', new URL('../test-setup.fixtures.ts', import.meta.url).pathname,
            ...(mode === 'proxy-argv' ? ['--use-env-proxy'] : []),
            ...(mode === 'proxy-negative-override' ? ['--no-use-env-proxy'] : []),
            ...(mode!.startsWith('proxy-envfile-') ? [`--env-file=${join(directory, mode === 'proxy-envfile-variable' ? 'proxy-variable.fixture' : 'proxy-options.fixture')}`] : []),
            ...(mode === 'disabled-family' ? ['--no-network-family-autoselection'] : []),
          ],
          env: {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            NODE_DEBUG: 'net',
            NODE_EXTRA_CA_CERTS: join(directory, 'ca.pem'),
            HTTP_PROXY: mode === 'http-proxy' ? proxyUrl : '',
            HTTPS_PROXY: mode!.startsWith('proxy-') || mode === 'https-proxy' || mode === 'no-proxy' ? proxyUrl : '',
            NO_PROXY: mode === 'no-proxy' ? 'target.localhost,control.localhost,127.0.0.1' : 'control.localhost,127.0.0.1',
            ALL_PROXY: '',
            ...(!mode!.startsWith('proxy-envfile-') ? {
              NODE_USE_ENV_PROXY: ['https-proxy', 'http-proxy', 'no-proxy', 'proxy-negative-override'].includes(mode!) ? '1' : '',
              NODE_OPTIONS: ['proxy-options', 'proxy-negative-override'].includes(mode!) ? '--use-env-proxy' : '',
            } : {}),
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          timeout: 30_000,
        },
      );
      let output = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      const polling = new AbortController();
      let fail!: (error: Error) => void;
      const failure = new Promise<never>((_resolve, reject) => { fail = reject; });
      // 'close', unlike 'exit', also waits for piped output to drain.
      const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
      const abort = () => { polling.abort(); child.kill('SIGKILL'); };
      t.signal.addEventListener('abort', abort, { once: true });
      child.on('error', fail);
      const send = (message: object) => child.send(message, (error) => { if (error) fail(error); });
      const handlers = new Set<Promise<void>>();
      let closedWhileAlive = false;
      let liveSockets = -1;
      const handleMessage = async (message: { closed?: boolean; aborted?: boolean; baseline?: boolean }) => {
        if (message.baseline) {
          baselineConnects = tunnels.length - priorTunnels;
          const deadline = Date.now() + 5_000;
          while (targetSockets.size > 0 && Date.now() < deadline) await delay(10, undefined, { signal: polling.signal });
          assert.equal(targetSockets.size, 0, 'baseline connection is closed before gateway phase');
          gatewayTunnels = tunnels.length;
          send({ checked: true });
          return;
        }
        if (message.aborted) {
          const deadline = Date.now() + 5_000;
          while (streamCloses === priorStreamCloses && Date.now() < deadline) await delay(10, undefined, { signal: polling.signal });
          send({ upstreamClosed: streamCloses === priorStreamCloses + 1 });
          return;
        }
        if (!message.closed) {
          liveSockets = targetSockets.size;
          send({ checked: true });
          return;
        }
        const deadline = Date.now() + 5_000;
        while (targetSockets.size > 0 && Date.now() < deadline) await delay(10, undefined, { signal: polling.signal });
        closedWhileAlive = targetSockets.size === 0;
        send({ checked: true });
      };
      const onMessage = (message: Parameters<typeof handleMessage>[0]) => {
        const pending = handleMessage(message).catch(fail);
        handlers.add(pending);
        void pending.then(() => handlers.delete(pending));
      };
      child.on('message', onMessage);
      t.onTestFinished(async () => {
        try {
          child.off('message', onMessage);
          abort();
          await exited;
          await Promise.all(handlers);
          child.off('error', fail);
          child.stdout!.removeAllListeners('data');
          child.stderr!.removeAllListeners('data');
          // No prior case's socket close events may change the next case's
          // counters, including when a failed child leaves a tunnel behind.
          await Promise.all([...sockets].map(async (socket) => {
            const closed = once(socket, 'close');
            socket.destroy();
            await closed;
          }));
          assert.equal(targetSockets.size, 0);
          assert.equal(sockets.size, 0);
          cleanupCompleted = true;
        } finally {
          t.signal.removeEventListener('abort', abort);
          console.log(`MODE END ${mode}/${root} ${new Date().toISOString()} elapsed_ms=${Math.round(performance.now() - started)} status=${t.signal.aborted ? 'cancelled' : passed && cleanupCompleted ? 'passed' : 'failed'} pid=${child.pid} exit=${child.exitCode} signal=${child.signalCode}`);
        }
      }, 5_000);
      const code = await Promise.race([exited, failure]);
      assert.equal(code, 0, `${mode}/${root}\n${output}`);
      const section = (name: string) => output.split(`BEGIN_${name}\n`)[1]?.split(`END_${name}\n`)[0] ?? '';
      const startupFailure = mode!.startsWith('listen-') || mode!.startsWith('construction-');
      const direct = baselineConnects === 0 && mode !== 'injected' && mode !== 'disabled-family' && !startupFailure;
      if (direct) assert.match(section('zai'), /setting the attempt timeout to 2500 ms/, output);
      if (mode !== 'injected' && !startupFailure) {
        const baseline = /DEFAULT_TIMEOUT=(\d+)/.exec(output)![1];
        assert.notEqual(baseline, '2500');
        if (mode === 'disabled-family') assert.doesNotMatch(section('xai'), /setting the attempt timeout/, output);
        else assert.match(section('xai'), new RegExp(`setting the attempt timeout to ${baseline} ms`), output);
      }
      if (!startupFailure) {
        const baseline = /DEFAULT_TIMEOUT=(\d+)/.exec(output)![1];
        if (mode === 'disabled-family') {
          assert.doesNotMatch(section('zai'), /setting the attempt timeout/, output);
          assert.doesNotMatch(section('default'), /setting the attempt timeout/, output);
        } else assert.match(section('default'), new RegExp(`setting the attempt timeout to ${baseline} ms`), output);
      }
      assert.doesNotMatch(section('xai'), /setting the attempt timeout to 2500 ms/, output);
      assert.doesNotMatch(section('default'), /setting the attempt timeout to 2500 ms/, output);
      assert.ok(baselineConnects === 0 || baselineConnects === 1, 'one independent default-fetch observation');
      assert.equal(tunnels.length - gatewayTunnels, startupFailure || mode === 'injected' ? 0 : baselineConnects, `${mode}: CONNECT count matches actual Node default fetch`);
      assert.ok(closedWhileAlive, 'gateway shutdown releases keep-alive provider sockets before process exit');
      if (mode === 'stream-abort') assert.equal(streamCloses, priorStreamCloses + 1, 'client abort closes the unfinished upstream SSE response');
      assert.equal(
        liveSockets,
        startupFailure ? -1 : mode === 'injected' ? 0 : 1,
        'exactly one provider connection survives until lifecycle shutdown, including reload',
      );
      const timer = (name: string) => /setting the attempt timeout to \d+ ms/.exec(section(name))?.[0] ?? 'none';
      console.log(
        `${mode}/${root}: target=${timer('zai')}; control=${timer('xai')}; process=${timer('default')}; baselineCONNECT=${baselineConnects}; CONNECT=${tunnels.length - gatewayTunnels}; live=${liveSockets}; released=${closedWhileAlive}`,
      );
      passed = true;
      });
      // A timed-out hook keeps running. Never let its late socket snapshot
      // overlap another child: the check above stops the matrix.
    }
  afterAll(() => {
    assert.ok(paths.includes('/api/paas/v4/chat/completions'));
    assert.ok(paths.includes('/v1/chat/completions'));
  });
});

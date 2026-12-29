import assert from 'node:assert/strict';
import dns from 'node:dns';
import { readFileSync, writeSync } from 'node:fs';
import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { join } from 'node:path';
import { Server } from 'node:http';
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher } from 'undici';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { testEnv } from '../test-env.fixtures.js';
import { createCompiledGatewayDepsFromStore } from '../compiled/from-store.js';
import { startCompiledNodeGateway } from '../compiled/node.js';
import { startCompiledConfigServer } from '../compiled/config-server.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { workspacesComposition } from '../access/access.fixtures.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { startStandaloneServer } from './standalone.js';
import { installTransportAuthorityFixture, type TransportAuthorityFixture } from './provider-transport.fixtures.js';
import type { Backends } from './backends.js';

const [mode, root, targetPort, controlPort, directory] = process.argv.slice(2);
const targetOrigin = `https://target.localhost:${targetPort}`;
const controlOrigin = `https://control.localhost:${controlPort}`;
// One direct case retains the stalled IPv4 attempt. The other modes still
// exercise real address fallback, using an unbound IPv6 address for fast refusal.
const stalledAddress = mode === 'direct' && root === 'node' || mode!.startsWith('listen-');
// Every address returned by this synthetic DNS fixture is loopback.
const lookup = dns.lookup;
dns.lookup = ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
  if (hostname === 'target.localhost' || hostname === 'control.localhost') {
    if ((options as dns.LookupOptions)?.all) {
      callback(null, [
        { address: stalledAddress ? '127.0.0.2' : '::1', family: stalledAddress ? 4 : 6 },
        { address: '127.0.0.1', family: 4 },
      ]);
    } else callback(null, '127.0.0.1', 4);
    return;
  }
  return lookup(
    hostname,
    options as dns.LookupOptions,
    callback as (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family: number) => void,
  );
}) as typeof lookup;

// Observe Node's default fetch independently, then close its connection before
// the gateway starts so socket and CONNECT counts remain phase-local.
const baseline = await fetch(`${targetOrigin}/baseline`, { headers: { connection: 'close' } });
await baseline.text();
await new Promise<void>((resolve) => {
  process.once('message', () => resolve());
  process.send!({ baseline: true });
});

const fixture = JSON.parse(readFileSync(join(directory!, 'authority.fixture.json'), 'utf8')) as TransportAuthorityFixture;
const installed = installTransportAuthorityFixture(fixture);
const input = installed.authority.input as CompiledProviderConfiguration;
const model = (providerId: string) =>
  input.deploymentGroups.find(
    (group) =>
      group.clientDialectId === 'openai.chat-completions' &&
      group.deploymentIds.every((id) =>
        input.deployments.some(
          (deployment) =>
            deployment.deploymentId === id &&
            deployment.providerId === providerId &&
            deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions'),
        ),
      ),
  )!.publicModelId;
const env = testEnv({ TOKEDEX_OBSERVABILITY: '0', ZAI_API_KEY: 'fixture-placeholder', XAI_API_KEY: 'fixture-placeholder' });
const key = mintVirtualKey(undefined, env);
async function mintInferenceKey(port: number): Promise<string> {
  const minted = await fetch(`http://127.0.0.1:${port}/control/v1/inference-keys`, {
    method: 'POST',
    headers: { authorization: 'Bearer fixture-master', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'provider-transport', allowedModels: null }),
  });
  const body = (await minted.json()) as { token?: string };
  assert.equal(minted.status, 201, JSON.stringify(body));
  return body.token!;
}
const listenFailure = mode!.startsWith('listen-');
const constructionFailure = mode!.startsWith('construction-');
const config = {
  server: { port: listenFailure ? Number(targetPort) : 0, masterKeyVerifier: computeMasterKeyVerifier('fixture-master', env) },
  virtualKeys: [key.entry],
};
const state = initializeAdminState({ config }, installed);
const configConstructionError = new Error('synthetic config construction failure');
if (constructionFailure && root === 'config') {
  Object.defineProperty(installed.authority.composition.validator, 'validate', {
    value: () => { throw configConstructionError; },
  });
}
let current = state;
let revision = 'first';
let builds = 0;
const checkSockets = (closed: boolean) =>
  new Promise<void>((resolve) => {
    process.once('message', () => resolve());
    process.send!({ closed });
  });
let injectedCalls = 0;
const fetchImpl: typeof fetch = async (_input, init) => {
  assert.equal(Object.hasOwn(init ?? {}, 'dispatcher'), false);
  injectedCalls++;
  return Response.json({
    id: 'fixture',
    object: 'chat.completion',
    created: 1,
    model: 'fixture',
    choices: [{ index: 0, message: { role: 'assistant', content: 'caller-owned' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
};
const injection = mode === 'injected' ? { fetchImpl } : {};
const beforeDispatcher = getGlobalDispatcher();
const beforeTimeout = getDefaultAutoSelectFamilyAttemptTimeout();
writeSync(2, `DEFAULT_TIMEOUT=${beforeTimeout}\n`);
let poolCloses = 0;
const Pool = process.env.NODE_USE_ENV_PROXY === '1' || mode === 'proxy-argv' || mode === 'proxy-options' ? EnvHttpProxyAgent : Agent;
const closePool = Pool.prototype.close;
Pool.prototype.close = new Proxy(closePool, {
  apply(target, receiver, args: unknown[]) {
    if (args.length === 0) poolCloses++;
    const result: unknown = Reflect.apply(target, receiver, args);
    return args.length === 0 && mode!.endsWith('cleanup-failure')
      ? (result as Promise<void>).then(() => {
          throw new Error('fixture pool close failure');
        })
      : result;
  },
});
const start = () =>
  root === 'node'
    ? startCompiledNodeGateway(
        {
          ...createCompiledGatewayDepsFromStore({
            state,
            baseEnv: env,
            authority: installed.authority,
            continuationStore: createInMemoryContinuationLeaseStore(),
            ...injection,
          }),
          ...(constructionFailure ? { bindings: [...installed.authority.bindings, installed.authority.bindings[0]!] } : {}),
        },
        { port: config.server.port, hostname: '127.0.0.1' },
      )
    : root === 'config'
      ? startCompiledConfigServer(
          { server: config.server, virtualKeys: config.virtualKeys, aliases: { sourceEdits: {}, addresses: {} } },
          { installed, hostname: '127.0.0.1', baseEnv: env, ...injection },
        )
      : startStandaloneServer({
          store: {
            location: join(directory!, 'config.json'),
            read: async () => current,
            revision: async () => revision,
            createIfAbsent: async () => false,
            write: async () => {
              throw new Error('unexpected write');
            },
          },
          baseEnv: env,
          compiled: { ...installed, ...injection },
          custody: testCredentialCustody(),
          userManagement: workspacesComposition(),
          dataPlane: {
            onBuild: () => {
              builds++;
            },
          },
          ...(mode === 'reload'
            ? {
                backends: {
                  contract: { configShared: true, configPollIntervalMs: 5, continuationTtlMs: 60_000 },
                  auditJournal: createInMemoryAuditJournal(),
                  journalDir: join(directory!, 'events'),
                } as unknown as Backends,
              }
            : {}),
        });
if (listenFailure || constructionFailure) {
  await assert.rejects(start, (error: unknown) => {
    const original = error instanceof AggregateError ? (error.errors[0] as Error) : (error as Error);
    if (constructionFailure && root === 'config') assert.equal(original.cause, configConstructionError);
    else assert.match(original.message, constructionFailure ? /duplicate exact dialect binding/ : /EADDRINUSE/);
    if (mode!.endsWith('cleanup-failure')) {
      assert.ok(error instanceof AggregateError);
      assert.match(String(error.errors[1]), /fixture pool close failure/);
      assert.equal(error.errors.length, 2);
    } else {
      assert.equal(error, original, 'successful cleanup preserves the original failure object');
      if (listenFailure) assert.equal((error as NodeJS.ErrnoException).code, 'EADDRINUSE');
    }
    return true;
  });
} else {
  const server = await start();
  try {
    // A store-mode gateway authenticates inference keys from its access store, not configured virtual keys.
    const token = root === 'standalone' ? await mintInferenceKey(server.port) : key.token;
    const served = async (providerId: string) => {
      writeSync(2, `BEGIN_${providerId}\n`);
      const init = {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: model(providerId), messages: [{ role: 'user', content: 'ping' }] }),
      };
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, init);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.match(body, mode === 'injected' ? /caller-owned/ : /loopback-answer/);
      writeSync(2, `END_${providerId}\n`);
    };
    for (const providerId of ['zai', 'xai']) await served(providerId);
    if (mode === 'reload') {
      current = { ...state, config: { ...state.config, upstreamErrorMessages: false } };
      revision = 'second';
      const deadline = Date.now() + 5_000;
      while (builds < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(builds, 2, 'a new compiled candidate activated');
      assert.equal(poolCloses, 0, 'candidate replacement does not close the shared transport');
      await served('zai');
    }
    writeSync(2, 'BEGIN_default\n');
    const response = await fetch(`${controlOrigin}/default`);
    await response.text();
    assert.equal(response.status, 200);
    writeSync(2, 'END_default\n');
    assert.equal(getGlobalDispatcher(), beforeDispatcher);
    assert.equal(getDefaultAutoSelectFamilyAttemptTimeout(), beforeTimeout);
    if (mode === 'injected') assert.equal(injectedCalls, 2);
    await checkSockets(false);
    if (mode === 'stream-abort') {
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(new Error('SSE fixture deadline')), 5_000);
      try {
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
          method: 'POST', signal: controller.signal,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: model('zai'), stream: true, messages: [{ role: 'user', content: 'ping' }] }),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type')!, /text\/event-stream/);
        const reader = response.body!.getReader();
        let received = '';
        while (!received.includes('loopback-stream')) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false, 'upstream is still streaming');
          received += new TextDecoder().decode(chunk.value);
        }
        controller.abort();
        await assert.rejects(reader.read(), (error: Error) => error.name === 'AbortError');
        reader.releaseLock();
        const closed = new Promise<{ upstreamClosed: boolean }>((resolve) => process.once('message', resolve));
        process.send!({ aborted: true });
        assert.equal((await closed).upstreamClosed, true, 'abort propagates through the gateway and pool to upstream');
      } finally { clearTimeout(deadline); }
    }
  } finally {
    const closeHttp = Server.prototype.close;
    if (mode === 'close-failure') {
      Server.prototype.close = function (callback) {
        return closeHttp.call(this, () => callback?.(new Error('fixture HTTP close failure')));
      };
    }
    const first = server.close();
    assert.equal(server.close(), first);
    try {
      if (mode === 'close-failure') await assert.rejects(first, /shutdown|cleanup/);
      else await first;
    } finally {
      Server.prototype.close = closeHttp;
    }
  }
}
if (listenFailure || constructionFailure || mode === 'injected') {
  assert.equal(poolCloses, mode === 'injected' ? 0 : 1, 'one lifecycle-owned pool closes once; injected fetch allocates none');
}
Pool.prototype.close = closePool;
await checkSockets(true);
dns.lookup = lookup;
process.disconnect();

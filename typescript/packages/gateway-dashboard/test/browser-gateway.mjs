// A disposable built gateway: a fresh install with no wizard, no live
// credentials and its own temporary state. Each browser test starts one
// through browser-gateway-host.mjs (node-test-context.mjs says which share
// one); the docs screenshots (../scripts/docs-screenshots.mjs) start theirs
// in-process. It runs from the
// gateway's `dist`, so build first (`pnpm build:gateway-dashboard && pnpm
// build:refs` from typescript/).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { rmSync } from 'node:fs';
import { cp, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMasterKeyVerifier } from '../../gateway/src/auth/master-key.ts';
import { initializeAdminState } from '../../gateway/src/compiled/admin-lifecycle.ts';
import { createInstalledCompiledGatewayAuthority } from '../../gateway/src/compiled/installed-authority.ts';
import { compiledCredentials } from '../../gateway/src/control-plane/wizard.ts';
import { installFingerprintKey } from '../../gateway/src/fingerprint-key.ts';
import { accessStoresOf, createBackendsFromEnv } from '../../gateway/src/runtime/backends.ts';
import { startStandaloneServer } from '../../gateway/src/runtime/standalone.ts';
import { QUICK_START_PROVIDERS } from '../src/quick-start.ts';
import { docsScreenshotsProvider } from '../scripts/docs-screenshots-provider.mjs';

// A connection a caller keeps open stays open for the whole test. By default
// Node closes one five seconds after its last reply, and a gateway that a busy
// computer holds up for longer than that closes it with the caller's next
// request unread: ECONNRESET for a call from the test, which does not retry
// as a browser does. Once the gateway closes, a connection still answering is
// kept no longer than its answer, or the close would wait all that time for it.
const servers = new Set();
subscribe('http.server.request.start', ({ server }) => {
  if (servers.has(server)) return;
  servers.add(server);
  server.keepAliveTimeout = 600_000;
});
function hangUp() {
  for (const server of servers) server.keepAliveTimeout = 1;
}

const now = () => Date.UTC(2026, 0, 2);

/** What tells a gateway to keep all its state in `stateDir`. */
const stateEnv = (stateDir) => ({
  TOKEDEX_KEK_DIR: join(stateDir, 'auth'),
  TOKEDEX_VERIFIER_ROOT_DIR: join(stateDir, 'auth'),
  TOKEDEX_CONTROL_JOURNAL_DIR: join(stateDir, 'events'),
  TOKEDEX_OBSERVABILITY_STORE_PATH: join(stateDir, 'observability.sqlite'),
});

/**
 * Installs this process has written, by name, as their files: a gateway
 * starts from a copy of one, which costs a fraction of writing it again.
 */
const installs = new Map();
process.once('exit', () => {
  for (const { dir } of installs.values()) rmSync(dir, { recursive: true, force: true });
});

/** An install nobody has started yet. */
async function newInstall(installed) {
  const dir = await mkdtemp(join(tmpdir(), 'aa-router-browser-install-'));
  const masterKey = `browser-test-master-${randomUUID()}`;
  const env = stateEnv(dir);
  installFingerprintKey(env);
  const backends = await createBackendsFromEnv(env, { storePath: join(dir, 'config.json') });
  try {
    const initial = initializeAdminState({
      config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(masterKey, env) } },
    }, { ...installed, now });
    assert.equal(await backends.configStore.createIfAbsent(initial), true);
  } finally {
    await backends.close();
  }
  return { dir, masterKey };
}

/**
 * Boots a gateway in this process and answers with its address, its master
 * key, its sign-in discovery document, the Playground's model (for that suite)
 * and `close`, which can keep what the gateway holds by then as an install for
 * a later gateway to start `from`. Three suites need more than a fresh
 * install: `playground`, the one whose model calls reach an upstream (the fake
 * one below); `staged-approval`, where the CLI stages a binding change that a
 * person approves on /approve; and `docs-screenshots`, no test, which
 * photographs its dashboard for the public docs and has a fake upstream of its
 * own.
 */
export async function startBrowserGateway(kind, from = 'new') {
  const installed = createInstalledCompiledGatewayAuthority();
  if (from === 'new' && !installs.has(from)) installs.set(from, await newInstall(installed));
  const { dir, masterKey } = installs.get(from);
  const stateDir = await mkdtemp(join(tmpdir(), 'aa-router-browser-'));
  const env = stateEnv(stateDir);
  let backends;
  let server;
  let stalls;
  let keep;
  // The last step of the gateway's own shutdown, so a SIGTERM, whose handler
  // there exits the process once the shutdown ends, removes the state too.
  const removeState = async () => {
    try {
      await backends?.close();
      if (keep !== undefined) {
        const kept = `${stateDir}-install`;
        await rename(stateDir, kept);
        installs.set(keep, { dir: kept, masterKey });
      }
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  };
  const close = async (keepAs) => {
    keep = keepAs;
    clearInterval(stalls);
    hangUp();
    // A gateway that never started has no shutdown to do it.
    if (server === undefined) await removeState();
    else await server.close();
  };
  try {
    await cp(dir, stateDir, { recursive: true });
    // Telemetry also uses a process-wide fingerprint cache: prime it from this install.
    installFingerprintKey(env);
    // The Playground suite calls a model end to end, and the docs screenshots a few; every other suite must not reach a provider.
    const served = kind === 'playground' ? chatModel(installed) : null;
    const compiled = {
      ...installed,
      now,
      fetchImpl: kind === 'docs-screenshots'
        ? docsScreenshotsProvider
        : served === null
          ? async () => { throw new Error('browser tests must not call providers'); }
          : fakeChatProvider,
    };
    // Key-creation forms need ready catalogue models; synthetic bindings enable discovery only.
    for (const { name, providers } of compiledCredentials(compiled.authoring).filter(({ kind }) => kind === 'key')) {
      // The docs show an install with a few providers connected: the ones the quick start features.
      if (kind === 'docs-screenshots' && !providers.some((provider) => QUICK_START_PROVIDERS.includes(provider))) continue;
      env[name] = 'browser-test-provider-key';
    }
    if (kind === 'staged-approval') {
      // A provider whose groups a workspace may bind. With no public URL its single sign-on stays off, so the sign-in card is unchanged.
      env.TOKEDEX_OIDC_PROVIDERS_FILE = join(stateDir, 'identity-providers.json');
      await writeFile(env.TOKEDEX_OIDC_PROVIDERS_FILE, JSON.stringify({ providers: [
        { id: 'okta', displayName: 'Okta', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none' },
      ] }));
    }
    backends = await createBackendsFromEnv(env, { storePath: join(stateDir, 'config.json') });
    server = await startStandaloneServer({
      store: backends.configStore,
      baseEnv: env,
      backends,
      compiled,
      userManagement: await accessStoresOf(backends),
      onShutdown: removeState,
    });
    const base = `http://127.0.0.1:${server.port}`;
    const discovery = await fetch(`${base}/auth/v1/config`);
    assert.equal(discovery.status, 200, 'the built gateway has user management');
    const config = await discovery.json();
    if (from === 'new') assert.equal(config.firstRun, true, 'the test starts on a fresh install');
    if (served !== null) {
      // $0.10 a token, so the fake call's 3 prompt and 2 completion tokens cost exactly $0.50,
      // and a person's $1-a-day playground allowance holds two of them.
      const priced = await fetch(`${base}/control/v1/pricing/overrides`, {
        method: 'POST',
        headers: { authorization: `Bearer ${masterKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ provider: served.provider, model: served.upstream, price: { input: '100000', output: '100000' } }),
      });
      assert.equal(priced.status, 201, `the fake model is priced: ${await priced.text()}`);
    }
    stalls = watchForStalls(stateDir);
    return { base, masterKey, config, playgroundModel: served?.model, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * A model served by its own id on Chat Completions, every deployment on the
 * Chat Completions wire, billed under one provider and upstream model: what
 * the fake provider answers. Chosen by trait, so any catalogue serves.
 */
function chatModel(installed) {
  const compiled = installed.authority.input;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  for (const group of compiled.deploymentGroups) {
    if (group.clientDialectId !== 'openai.chat-completions' || group.enabled === false || group.discovery?.listed === false) continue;
    // Only Chat Completions Groups under this id, so the Playground's call can reach no other wire.
    const own = compiled.deploymentGroups.filter((other) => other.publicModelId === group.publicModelId && other.clientDialectId === 'openai.chat-completions');
    if (own.length !== 1) continue;
    const members = own.flatMap((other) => other.deploymentIds).map((id) => deployments.get(id));
    if (members.length === 0 || members.some((deployment) => deployment === undefined)) continue;
    if (!members.every((deployment) => deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions'))) continue;
    const billed = new Set(members.map((deployment) => JSON.stringify([deployment.providerId, deployment.upstreamModelId])));
    if (billed.size !== 1) continue;
    const [provider, upstream] = JSON.parse([...billed][0]);
    return { model: group.publicModelId, provider, upstream };
  }
  throw new Error('the catalogue serves no model on Chat Completions over the Chat Completions wire alone; the Playground suite needs one');
}

/** The fake provider: a Chat Completions answer with fixed usage for any chat call, and nothing else. */
async function fakeChatProvider(input, init) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.endsWith('/chat/completions')) throw new Error(`unexpected upstream ${url}`);
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : await new Response(init?.body).text());
  const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  const message = 'Fixture reply from the fake provider.';
  if (body.stream === true) {
    const frames = [
      { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: message }, finish_reason: null }] },
      { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
    ];
    return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }
  return Response.json({ id: 'chatcmpl-fixture', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: message }, finish_reason: 'stop' }], usage });
}

/**
 * Says when the gateway, which runs in this process, could not have answered
 * promptly: its event loop ran a timer more than a second late, or libuv's
 * pool (files, crypto, DNS) took more than a second to stat a directory. A
 * browser test that times out waiting on the gateway shows here, with the
 * time, beside the test that saw it.
 */
function watchForStalls(dir) {
  const intervalMs = 500;
  const log = (what) => console.error(`[gateway stall] ${new Date().toISOString()} ${what}`);
  let due = performance.now() + intervalMs;
  let statStarted;
  let statReported = false;
  const timer = setInterval(() => {
    const now = performance.now();
    if (now - due > 1_000) log(`event loop ran a timer ${Math.round(now - due)}ms late`);
    due = now + intervalMs;
    if (statStarted !== undefined) {
      if (!statReported && now - statStarted > 1_000) {
        statReported = true;
        log('libuv pool has not finished a stat of the state directory in a second');
      }
      return;
    }
    statStarted = now;
    void stat(dir).catch(() => undefined).finally(() => {
      if (statReported) log(`libuv pool finished that stat after ${Math.round(performance.now() - statStarted)}ms`);
      statStarted = undefined;
      statReported = false;
    });
  }, intervalMs);
  timer.unref();
  return timer;
}

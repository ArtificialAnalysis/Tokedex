// A disposable built gateway for one browser suite, with no wizard, no live
// credentials and its own temporary state. Playwright starts one per suite,
// or one per worker of the dashboard suite, through
// browser-gateway-server.mjs; the docs screenshots
// (../scripts/docs-screenshots.mjs) start one in-process. It runs from the
// gateway's `dist`, so build first (`pnpm build:gateway-dashboard && pnpm
// build:refs` from typescript/).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMasterKeyVerifier } from '../../gateway/dist/auth/master-key.js';
import { initializeAdminState } from '../../gateway/dist/compiled/admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority } from '../../gateway/dist/compiled/installed-authority.js';
import { compiledCredentials } from '../../gateway/dist/control-plane/wizard.js';
import { installFingerprintKey } from '../../gateway/dist/fingerprint-key.js';
import { accessStoresOf, createBackendsFromEnv } from '../../gateway/dist/runtime/backends.js';
import { startStandaloneServer } from '../../gateway/dist/runtime/standalone.js';
import { QUICK_START_PROVIDERS } from '../dist/quick-start.js';
import { docsScreenshotsProvider } from '../scripts/docs-screenshots-provider.mjs';

/** Every suite that boots a gateway of its own. */
export const BROWSER_GATEWAY_SUITES = [
  'dashboard',
  'user-management',
  'alerts',
  'documentation',
  'roles',
  'roles-snapshot',
  'workspaces-onboarding',
  'workspaces-team',
  // The CLI stages a binding change that a person approves on /approve.
  'staged-approval',
  // The one suite whose model calls reach an upstream: the fake one below.
  'playground',
  // Not a test: seeds a gateway and photographs its dashboard for the public docs. Its upstream is a fake of its own.
  'docs-screenshots',
];

/**
 * Boots the gateway for `suite` in this process and answers with its address,
 * its master key, the Playground's model (for that suite) and `close`.
 */
export async function startBrowserGateway(suite, { masterKey = `browser-test-master-${randomUUID()}` } = {}) {
  assert.ok(BROWSER_GATEWAY_SUITES.includes(suite), `unknown browser suite ${suite}: one of ${BROWSER_GATEWAY_SUITES.join(', ')}`);
  const stateDir = await mkdtemp(join(tmpdir(), 'aa-router-browser-'));
  const env = {
    TOKEDEX_KEK_DIR: join(stateDir, 'auth'),
    TOKEDEX_VERIFIER_ROOT_DIR: join(stateDir, 'auth'),
    TOKEDEX_CONTROL_JOURNAL_DIR: join(stateDir, 'events'),
    TOKEDEX_OBSERVABILITY_STORE_PATH: join(stateDir, 'observability.sqlite'),
  };
  let backends;
  let server;
  const stalls = watchForStalls(stateDir);
  // The last step of the gateway's own shutdown, so a SIGTERM, whose handler
  // there exits the process once the shutdown ends, removes the state too.
  const removeState = async () => {
    try {
      await backends?.close();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  };
  const close = async () => {
    clearInterval(stalls);
    // A gateway that never started has no shutdown to do it.
    if (server === undefined) await removeState();
    else await server.close();
  };
  try {
    // Telemetry also uses a process-wide fingerprint cache: prime it from this install.
    installFingerprintKey(env);
    const installed = createInstalledCompiledGatewayAuthority();
    // The Playground suite calls a model end to end, and the docs screenshots a few; every other suite must not reach a provider.
    const served = suite === 'playground' ? chatModel(installed) : null;
    const compiled = {
      ...installed,
      fetchImpl: suite === 'docs-screenshots'
        ? docsScreenshotsProvider
        : served === null
          ? async () => { throw new Error('browser tests must not call providers'); }
          : fakeChatProvider,
    };
    // Key-creation forms need ready catalogue models; synthetic bindings enable discovery only.
    for (const { name, providers } of compiledCredentials(compiled.authoring).filter(({ kind }) => kind === 'key')) {
      // The docs show an install with a few providers connected: the ones the quick start features.
      if (suite === 'docs-screenshots' && !providers.some((provider) => QUICK_START_PROVIDERS.includes(provider))) continue;
      env[name] = 'browser-test-provider-key';
    }
    if (suite === 'staged-approval') {
      // A provider whose groups a workspace may bind. With no public URL its single sign-on stays off, so the sign-in card is unchanged.
      env.TOKEDEX_OIDC_PROVIDERS_FILE = join(stateDir, 'identity-providers.json');
      await writeFile(env.TOKEDEX_OIDC_PROVIDERS_FILE, JSON.stringify({ providers: [
        { id: 'okta', displayName: 'Okta', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none' },
      ] }));
    }
    backends = await createBackendsFromEnv(env, { storePath: join(stateDir, 'config.json') });
    const initial = initializeAdminState({
      config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(masterKey, env) } },
    }, compiled);
    assert.equal(await backends.configStore.createIfAbsent(initial), true);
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
    assert.equal((await discovery.json()).firstRun, true, 'the suite starts on a fresh install');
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
    return { base, masterKey, playgroundModel: served?.model, close };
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

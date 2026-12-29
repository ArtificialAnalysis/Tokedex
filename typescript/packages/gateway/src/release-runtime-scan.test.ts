import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { testStaticAuthentication } from '../../engine/src/compiled-authentication.fixtures.js';
// THE RELEASE SCAN — asserted against the BUILT runtime, not the source tree.
//
// WHY THIS EXISTS AS A SEPARATE SUITE. Every other test in this package imports
// `src/`. That proves what the repository does; it does not prove what the
// PUBLISHED artifact does. This distinction is not theoretical here: the
// `node:sqlite` bundling defect in this same package was a `dist/` that behaved
// differently from a green `src/` suite, and the trap it set — an auth path
// absent from source but present in the bundle — is exactly the one a claim like
// "no readable secret at rest" cannot afford to walk into.
//
// So this builds the real bundle (`tsup`, the same config `prepack` runs) into a
// throwaway directory and exercises the artifact. It is slow and it is worth it:
// this is the only test in the package whose subject is the thing users install.
//
// BEHAVIOUR FIRST, TEXT SECOND. The primary assertions drive the built app over
// HTTP, because a grep for a removed identifier proves only that a name is gone,
// not that a code path is. The textual scans that follow are a backstop for the
// case a future refactor makes the behavioural probe unreachable.

import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { computeMasterKeyVerifier } from './auth/master-key.js';
import { mintVirtualKey } from './auth/virtual-key-verifier.js';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from '@tokedex/provider-runtime-config';
import { getModelGroupStrategyRegistrySnapshot } from '@tokedex/provider-runtime-assets/compiled-authority';
const MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT = getModelGroupStrategyRegistrySnapshot();
import { createTrustedGatewayModelGroupStrategyRegistry } from '@tokedex/provider-runtime-assets/trusted-composition';
import { openAiContractFixtures } from '../../providers/openai/src/contract.fixtures.js';
import { productionArtifact } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import type { GatewayConfig } from './config/types.js';
import type { CompiledGatewayDeps } from './compiled/app/gateway-inputs.js';
import { compiledOpenAiChatBinding } from './compiled/standard-bindings.js';
import { testEnv } from './test-env.fixtures.js';

const run = promisify(execFile);
const PACKAGE_ROOT = dirname(fileURLToPath(new URL('./', import.meta.url)));

const MASTER = 'release-scan-master-4c1f';
// The BUILT app resolves the auth root from the env it is handed, exactly as the
// source one does — so the bundle gets the suite's pinned root too.
const ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const CONFIG: GatewayConfig = {
  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
};

let outDir: string;
let bundleText: string;
type BuiltApp = { request(path: string, init?: RequestInit): Promise<Response> };
let createCompiledGatewayApp: (deps: CompiledGatewayDeps) => { readonly app: BuiltApp };
type CompiledNodeStarter = (
  deps: CompiledGatewayDeps,
  options: { readonly port: number; readonly hostname?: string },
) => Promise<{ readonly port: number; close(): Promise<void> }>;

let startCompiledNodeGateway: CompiledNodeStarter;

type AuthConfig = Pick<GatewayConfig, 'server' | 'virtualKeys'>;
let testGateway: Omit<CompiledGatewayDeps, 'auth'>;
const BUILT_APPS: ReadonlyArray<{ readonly name: string; build(auth: AuthConfig): BuiltApp }> = [
  { name: 'compiled', build: (auth) => createCompiledGatewayApp({ ...testGateway, auth }).app },
];


async function gatewayInputs(): Promise<Omit<CompiledGatewayDeps, 'auth'>> {
  const input = productionArtifact('compiled.v1.json');
  return {
    tenantId: validateCompiledProviderConfiguration(input).tenantId,
    compiled: {
      input,
      composition: {
        adapters: createTrustedDirectAdapterRegistry(productionArtifact('adapter-registry.v1.json') as never),
        projections: createTrustedGatewayProjectionRegistry(productionArtifact('projection-contract-registry.v1.json') as never),
        routingStrategies: createTrustedGatewayRoutingStrategyRegistry(productionArtifact('routing-strategy-registry.v1.json') as never),
        behaviors: createTrustedGatewayBehaviorRegistry(productionArtifact('behavior-contract-registry.v1.json') as never),
        modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT),
        validator: { validate: validateCompiledProviderConfiguration },
      },
      ports: {
        authentication: testStaticAuthentication(() => () => { throw new Error('an auth probe must not open a provider credential'); }),
        continuationStore: createInMemoryContinuationLeaseStore(),
      },
    },
    bindings: [compiledOpenAiChatBinding()],
    authEnv: ENV,
  };
}

// Bundling is a real build; give it room on a cold cache.
const BUILD_TIMEOUT_MS = 180_000;

beforeAll(async () => {
  // Keep generated bundles out of concurrent runtime-source scans and the
  // package's shared dist. After tsup's clean build, restore only the ESM scope
  // and external-dependency resolution the bundle would inherit in the package.
  outDir = await mkdtemp(join(tmpdir(), 'aa-release-scan-'));
  await run(join(PACKAGE_ROOT, 'node_modules', '.bin', 'tsup'), ['--out-dir', outDir], {
    cwd: PACKAGE_ROOT,
    timeout: BUILD_TIMEOUT_MS,
  });
  await writeFile(join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
  await symlink(join(PACKAGE_ROOT, 'node_modules'), join(outDir, 'node_modules'), 'dir');
  bundleText = await readFile(join(outDir, 'index.js'), 'utf8');
  const mod = (await import(pathToFileURL(join(outDir, 'index.js')).href)) as {
    createCompiledGatewayApp: typeof createCompiledGatewayApp;
  };
  createCompiledGatewayApp = mod.createCompiledGatewayApp;
  const compiled = (await import(pathToFileURL(join(outDir, 'compiled', 'node.js')).href)) as {
    startCompiledNodeGateway?: CompiledNodeStarter;
  };
  assert.ok(compiled.startCompiledNodeGateway !== undefined, 'compiled/node does not export startCompiledNodeGateway');
  startCompiledNodeGateway = compiled.startCompiledNodeGateway;
  testGateway = await gatewayInputs();
});

afterAll(async () => {
  await rm(outDir, { recursive: true, force: true });
});

describe('release scan: the BUILT runtime, not the source tree', () => {
  it('the bundle really was built and really is what we are testing (guard the guard)', () => {
    assert.ok(bundleText.length > 10_000, 'the bundle is implausibly small — the build produced nothing useful');
    assert.equal(typeof createCompiledGatewayApp, 'function', 'the bundle does not export createCompiledGatewayApp');
    assert.ok(!outDir.startsWith(`${PACKAGE_ROOT}${sep}`), 'temporary bundles must not enter runtime-source scans');
  });

  it('ships the explicit compiled Node entry after a clean tsup build', async () => {
    // `tsup` has `clean: true`; this artifact can only exist if the real bundle
    // entry includes it, never because a prior tsc build left it in dist.
    const packageJson = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
      exports?: Record<string, { import?: string }>;
    };
    assert.equal(packageJson.exports?.['./compiled/node']?.import, './dist/compiled/node.js');
    const artifact = await readFile(join(outDir, 'compiled', 'node.js'), 'utf8');
    assert.ok(artifact.length > 1_000, 'compiled/node artifact is implausibly small');
    assert.equal(typeof startCompiledNodeGateway, 'function', 'compiled/node does not export startCompiledNodeGateway');
  });

  it('serves compiled discovery and a fake native request across the clean bundle boundary', async () => {
    const input = productionArtifact('compiled.v1.json');
    const compiledConfiguration = validateCompiledProviderConfiguration(input);
    let credentialFactories = 0;
    let credentialReads = 0;
    let upstreamCalls = 0;
    let failUpstream = false;
    const fakeFetch: typeof fetch = async (input) => {
      upstreamCalls += 1;
      if (failUpstream) {
        return new Response(JSON.stringify({ error: { message: 'private upstream failure prose' } }), {
          status: 503, headers: { 'content-type': 'application/json' },
        });
      }
      // A Chat Group may target its model's Responses deployment, so answer in the shape the bundle asked for.
      const url = input instanceof Request ? input.url : String(input);
      const body = new URL(url).pathname.endsWith('/responses')
        ? {
          id: 'resp_contract_1', object: 'response', status: 'completed', model: 'upstream-model',
          output: [{
            type: 'message', id: 'msg_contract_1', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'Hello!', annotations: [] }],
          }],
          usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
        }
        : openAiContractFixtures.base.basicNativeResponse;
      return new Response(JSON.stringify(body), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    };
    const gateway = await startCompiledNodeGateway({
      tenantId: compiledConfiguration.tenantId,
      compiled: {
        input,
        composition: {
          adapters: createTrustedDirectAdapterRegistry(productionArtifact('adapter-registry.v1.json') as never),
          projections: createTrustedGatewayProjectionRegistry(productionArtifact('projection-contract-registry.v1.json') as never),
          routingStrategies: createTrustedGatewayRoutingStrategyRegistry(productionArtifact('routing-strategy-registry.v1.json') as never),
          behaviors: createTrustedGatewayBehaviorRegistry(productionArtifact('behavior-contract-registry.v1.json') as never),
          modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT),
          validator: { validate: validateCompiledProviderConfiguration },
        },
        ports: {
          authentication: testStaticAuthentication(() => {
              credentialFactories += 1;
              return () => {
                credentialReads += 1;
                return 'fake-key';
              };
            }),
          continuationStore: createInMemoryContinuationLeaseStore(),
          fetchImpl: fakeFetch,
        },
      },
      bindings: [compiledOpenAiChatBinding()],
      auth: { server: { port: 0, masterKeyVerifier: CONFIG.server.masterKeyVerifier } },
      authEnv: ENV,
    }, { port: 0, hostname: '127.0.0.1' });
    try {
      const headers = { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' };
      const discovery = await fetch(`http://127.0.0.1:${gateway.port}/v1/models`, { headers });
      assert.equal(discovery.status, 200);
      const success = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: 'POST', headers,
        body: JSON.stringify({ model: 'openai/gpt-5.6-sol', messages: [{ role: 'user', content: 'Hi' }] }),
      });
      assert.equal(success.status, 200);
      const successBody = await success.json() as {
        model: string; choices: Array<{ message: { content: string } }>; usage: { total_tokens: number };
      };
      assert.equal(successBody.model, 'openai/gpt-5.6-sol');
      assert.equal(successBody.choices[0]?.message.content, 'Hello!');
      assert.equal(successBody.usage.total_tokens, 5);

      failUpstream = true;
      const unavailable = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: 'POST', headers,
        body: JSON.stringify({ model: 'openai/gpt-5.6-sol', messages: [{ role: 'user', content: 'Hi' }] }),
      });
      assert.equal(unavailable.status, 503);
      const unavailableBody = await unavailable.text();
      assert.doesNotMatch(unavailableBody, /private upstream failure prose/);
      assert.match(unavailableBody, /upstream unavailable/);
      assert.match(unavailableBody, /api_error/);
    } finally {
      await gateway.close();
    }
    assert.equal(credentialFactories, 2);
    assert.equal(credentialReads, 2);
    assert.equal(upstreamCalls, 2);
  });

  // Security assertions run against the built compiled app.
  for (const built of BUILT_APPS) {
    it(`the built ${built.name} app authenticates the master key through the verifier`, async () => {
      const app = built.build({ server: CONFIG.server });
      const ok = await app.request('/v1/models', { headers: { authorization: `Bearer ${MASTER}` } });
      assert.equal(ok.status, 200);
      const bad = await app.request('/v1/models', { headers: { authorization: `Bearer ${MASTER}x` } });
      assert.equal(bad.status, 401);
    });

    it(`the built ${built.name} app never accepts the STORED verifier as a credential`, async () => {
      const app = built.build({ server: CONFIG.server });
      const res = await app.request('/v1/models', {
        headers: { authorization: `Bearer ${CONFIG.server.masterKeyVerifier}` },
      });
      assert.equal(res.status, 401, 'the value at rest in config.json authenticated against the built runtime');
    });

    it(`the built ${built.name} app has no HTTP Basic auth path`, async () => {
      const app = built.build({ server: CONFIG.server });
      const res = await app.request('/v1/models', {
        headers: { authorization: `Basic ${Buffer.from('alice:s3cret').toString('base64')}` },
      });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), null, 'the built runtime still negotiates Basic');
    });

    it(`the built ${built.name} app rejects a config carrying a plaintext master key`, () => {
      assert.throws(
        // Deliberately past the type: the point is what the BUILT validator
        // does with a document some older tool wrote.
        () => built.build({ server: { port: 0, masterKey: MASTER } } as unknown as AuthConfig),
        /server\.masterKeyVerifier is required/
      );
    });

    // ── The legacy plaintext virtual-key path ───────────────────
    it(`the built ${built.name} app authenticates a virtual key ONLY through its verifier`, async () => {
      const minted = mintVirtualKey(undefined, ENV);
      const app = built.build({ server: CONFIG.server, virtualKeys: [{ ...minted.entry, allowedModels: ['openai/gpt-5.6-sol'] }] });
      assert.equal((await app.request('/v1/models', { headers: { authorization: `Bearer ${minted.token}` } })).status, 200);
      // The stored verifier is not a credential — the exact confusion that would
      // turn a stolen store back into a set of working keys.
      assert.equal(
        (await app.request('/v1/models', { headers: { authorization: `Bearer ${minted.entry.verifier}` } })).status,
        401
      );
    });

    it(`the built ${built.name} app has NO plaintext virtual-key path, in any environment`, async () => {
      // The trap this whole suite exists for: a `key`-plaintext branch absent from
      // src but present in dist. Asserted against the ARTIFACT, and with the
      // retired feature flag set every way it was ever accepted — the flag is gone
      // from source, so if the bundle still honours it, the bundle is stale.
      const plaintext = 'vk-legacy-plaintext-release-scan';
      for (const flag of [undefined, '1', 'true', 'yes', 'on', '0']) {
        if (flag !== undefined) process.env.TOKEDEX_VIRTUAL_KEY_VERIFIER = flag;
        else delete process.env.TOKEDEX_VIRTUAL_KEY_VERIFIER;
        assert.throws(
          () => built.build({ server: CONFIG.server, virtualKeys: [{ key: plaintext }] } as unknown as AuthConfig),
          /virtualKeys\[\]\.key .* no longer accepted/s,
          `a plaintext virtual key was accepted with the flag set to ${String(flag)}`
        );
      }
      delete process.env.TOKEDEX_VIRTUAL_KEY_VERIFIER;
    });

  }

  // ── Packaging: what the bundle ships, not just what it authenticates ──────
  it('the bundle ships the dashboard assets the built runtime reads from disk', async () => {
    const manifest = JSON.parse(await readFile(join(outDir, 'assets', 'manifest.json'), 'utf8')) as string[];
    assert.ok(manifest.includes('index.html'));
    for (const file of manifest) {
      const bytes = await readFile(join(outDir, 'assets', file));
      assert.ok(bytes.length > 0, `dist/assets/${file} is empty`);
    }
    const dashboard = await readFile(join(outDir, 'assets', 'index.html'), 'utf8');
    assert.ok(!/dashboard assets have not been built/i.test(dashboard), 'the shipped dashboard is the fallback page');
  });

  it('ships the administration verbs in the binary, refusing an absent-store read without creating it', async () => {
    const cli = await readFile(join(outDir, 'cli.js'), 'utf8');
    assert.doesNotMatch(cli, /["']@tokedex\/cli(?:\/[^"']*)?["']/, 'the output mask must be inlined, not imported from @tokedex/cli');
    const home = await mkdtemp(join(tmpdir(), 'aa-release-admin-'));
    try {
      const refused = await run(process.execPath, [join(outDir, 'cli.js'), 'keys', 'list', '--store', join(home, 'absent', 'config.json')], {
        env: { PATH: process.env.PATH ?? '', HOME: home }, timeout: BUILD_TIMEOUT_MS,
      }).then(() => undefined, (error: { code?: number; stderr?: string }) => error);
      assert.equal(refused?.code, 7);
      assert.equal((JSON.parse(refused?.stderr ?? '{}') as { error?: { code?: string } }).error?.code, 'LOCAL_CONFIGURATION');
      assert.deepEqual(await readdir(home), [], 'an absent-store read created state');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('the bundle keeps `node:sqlite` as a Node built-in, never a bare `sqlite` package', async () => {
    // Only the CLI (standalone runtime) opens the observability store; the
    // embed API never imports it.
    const cli = await readFile(join(outDir, 'cli.js'), 'utf8');
    assert.ok(cli.includes('node:sqlite'), 'cli.js lost the node:sqlite import');
    for (const name of ['index.js', 'cli.js']) {
      const text = await readFile(join(outDir, name), 'utf8');
      assert.ok(!/import\(\s*["']sqlite["']\s*\)/.test(text), `${name} contains a bare import("sqlite")`);
    }
  });

  it('the embed API ships no database driver; the CLI ships the adapters', async () => {
    // The state adapters and their drivers reach the gateway only through the
    // composition root the CLI uses. An embedder installing `@tokedex/gateway`
    // for `createCompiledGatewayApp` must not pull a database client into its bundle.
    for (const driver of ['pg', 'kysely', 'ioredis']) {
      assert.ok(!new RegExp(`from\\s*["']${driver}["']|require\\(\\s*["']${driver}["']\\)|import\\(\\s*["']${driver}["']\\)`).test(bundleText), `index.js references ${driver}`);
    }
    const cli = await readFile(join(outDir, 'cli.js'), 'utf8');
    for (const driver of ['pg', 'kysely', 'ioredis']) {
      assert.ok(new RegExp(`["']${driver}["']`).test(cli), `cli.js lost the ${driver} adapter`);
    }
  });

  it('the mail library is the CLI\'s, imported on spend alerts\' first email, and never the embed API\'s', async () => {
    // Spend alerts are composed only by the standalone runtime, so an embedder
    // never loads nodemailer, and a server that sends no email never does either.
    assert.ok(!/["']nodemailer["']/.test(bundleText), 'index.js references nodemailer');
    const cli = await readFile(join(outDir, 'cli.js'), 'utf8');
    assert.match(cli, /import\(\s*["']nodemailer["']\s*\)/, 'cli.js lost its lazy import of nodemailer');
    assert.ok(!/from\s*["']nodemailer["']|require\(\s*["']nodemailer["']\s*\)/.test(cli), 'cli.js imports nodemailer at load');
  });

  it('the retired identifiers are absent from the bundle text as well', () => {
    // The backstop. `basicAuthMiddleware` and `evaluateBasicAuth` were the whole
    // Basic implementation; `BASIC_AUTH_REALM` was the only string it emitted.
    for (const identifier of [
      'basicAuthMiddleware',
      'evaluateBasicAuth',
      'BASIC_AUTH_REALM',
      // The feature flag that could re-enable the legacy path, and
      // the flag's env-var name. Either surviving in the artifact means the
      // bundle is not the source.
      'VERIFIER_AUTH_ENV',
      'TOKEDEX_VIRTUAL_KEY_VERIFIER',
    ]) {
      assert.ok(!bundleText.includes(identifier), `the bundle still contains ${identifier}`);
    }
  });
});

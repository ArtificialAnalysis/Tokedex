import { singleWireOperation } from '../typescript/packages/provider-configuration/src/group-operations.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { bundleInContainerModuleV2, inContainerModuleV2, runInContainerModuleV2 } from '../typescript/packages/_live-conformance/src/post-sdk/in-container-module-v2.js';
import type { ImageSmokeInput } from './in-container/image-smoke.js';
import { validateCatalogueFile } from '../typescript/packages/provider-configuration/src/catalogue-file.js';
import type { CompiledProviderConfiguration } from '../typescript/packages/provider-configuration/src/schemas.js';
import type { StateFileInput } from '../typescript/packages/_live-conformance/src/in-container/state-file.js';
import { isInvokedAsMain } from '../typescript/scripts/invoked-as-main.mjs';

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const RELEASE = { environment: 'image-qa', commit_sha: 'c'.repeat(40) } as const;
const REFUSED_BOOT_TIMEOUT_MS = 60_000;

// The offline preload (compiled-gateway-entrypoint-preload.mjs) answers the
// provider APIs below, at `${origin}${path}` and with that API's synthetic key.
// Select only Groups whose route reaches one of them, not other hosts that
// happen to expose the same client dialect; the preload still verifies the
// exact selected target.
const SYNTHETIC_PROVIDER_KEYS = {
  OPENAI_API_KEY: 'synthetic-openai-key',
  ANTHROPIC_API_KEY: 'synthetic-anthropic-key',
  GEMINI_API_KEY: 'synthetic-google-key',
} as const;
const syntheticKeyEnv = Object.entries(SYNTHETIC_PROVIDER_KEYS).flatMap(([name, value]) => ['--env', `${name}=${value}`]);

type SmokeRoute = Readonly<{ providerDialectId: string; providerApiId: string; path: string }>;
type SmokeTarget = Readonly<{
  protocol: string;
  capability: string;
  credential: keyof typeof SYNTHETIC_PROVIDER_KEYS;
  /** In order of preference; each is a provider API the preload answers. */
  routes: readonly SmokeRoute[];
}>;

const SMOKE_TARGETS: readonly SmokeTarget[] = [
  { protocol: 'anthropic.messages', capability: 'conversation.history', credential: 'ANTHROPIC_API_KEY', routes: [{ providerDialectId: 'anthropic.messages', providerApiId: 'anthropic-messages', path: '/v1/messages' }] },
  { protocol: 'google.generate-content', capability: 'conversation.history', credential: 'GEMINI_API_KEY', routes: [{ providerDialectId: 'google.generate-content', providerApiId: 'google-generate-content', path: '/v1beta/models/' }] },
  // OpenAI may serve its Chat Groups through Responses only.
  { protocol: 'openai.chat-completions', capability: 'streaming.lifecycle', credential: 'OPENAI_API_KEY', routes: [
    { providerDialectId: 'openai.chat-completions', providerApiId: 'openai-chat-completions', path: '/v1/chat/completions' },
    { providerDialectId: 'openai.responses', providerApiId: 'openai-responses', path: '/v1/responses' },
  ] },
  { protocol: 'openai.responses', capability: 'continuation.provider-state', credential: 'OPENAI_API_KEY', routes: [{ providerDialectId: 'openai.responses', providerApiId: 'openai-responses', path: '/v1/responses' }] },
];

export function selectSmokeCases(configuration: CompiledProviderConfiguration) {
  return Object.fromEntries(SMOKE_TARGETS.map(({ protocol, capability, credential, routes }) => {
    const answerable = (deploymentId: string | undefined, providerApiId: string) => configuration.deployments.some((deployment) =>
      deployment.deploymentId === deploymentId && deployment.enabled && deployment.providerApiId === providerApiId &&
      deployment.credentialResolverRef.kind === 'environment' && deployment.credentialResolverRef.reference === credential);
    const eligible = (route: SmokeRoute) => configuration.deploymentGroups.find((candidate) =>
      candidate.enabled && candidate.discovery.listed && candidate.clientDialectId === protocol &&
      singleWireOperation(candidate).providerDialectId === route.providerDialectId && candidate.capabilities.includes(capability) &&
      candidate.deploymentIds.length === 1 && answerable(candidate.deploymentIds[0], route.providerApiId));
    const found = routes.flatMap((route) => {
      const group = eligible(route);
      return group === undefined ? [] : [{ route, group }];
    })[0];
    assert.ok(found, `compiled image lacks eligible ${protocol} smoke coverage (${capability})`);
    const { route, group } = found;
    const deployment = configuration.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[0])!;
    return [protocol, {
      publicModelId: group.publicModelId,
      upstreamModelId: deployment.upstreamModelId,
      url: `${deployment.providerApiOrigin}${route.path}${route.providerDialectId === 'google.generate-content' ? `${encodeURIComponent(deployment.upstreamModelId)}:generateContent` : ''}`,
      providerDialectId: route.providerDialectId,
    }];
  }));
}

/** How long a start may take before the check counts the gateway as hung. */
export const GATEWAY_START_BUDGET_MS = 60_000;

type ContainerState = Readonly<{
  Running: boolean;
  Status: string;
  Health?: Readonly<{ Status: string; Log?: ReadonlyArray<Readonly<{ ExitCode: number; Output: string }>> }>;
}>;

/**
 * Waits for the image's own HEALTHCHECK to pass. Its output is only a health
 * signal; release identity is checked separately. A stopped container fails at once.
 */
export async function waitForHealthyContainer(input: Readonly<{
  inspect: () => Promise<string>;
  budgetMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}>): Promise<void> {
  const budgetMs = input.budgetMs ?? GATEWAY_START_BUDGET_MS;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + budgetMs;
  while (true) {
    const state = JSON.parse(await input.inspect()) as ContainerState;
    const last = state.Health?.Log?.at(-1);
    if (!state.Running) throw new Error(`gateway container ${state.Status} before its healthcheck passed`);
    if (state.Health === undefined) throw new Error('gateway image declares no HEALTHCHECK');
    if (state.Health.Status === 'healthy' && last?.ExitCode === 0) return;
    if (state.Health.Status === 'unhealthy') throw new Error(`gateway healthcheck failed: ${last?.Output ?? 'no output'}`);
    if (now() >= deadline) throw new Error(`gateway healthcheck did not pass within ${budgetMs} ms; last check: ${last?.Output ?? 'none yet'}`);
    await sleep(input.pollMs ?? 250);
  }
}

export async function assertHealthy(container: string, dockerCommand: (args: readonly string[], source?: string) => Promise<string> = (args, source) => runOutput('docker', args, { ...(source === undefined ? {} : { input: source }) })): Promise<void> {
  await waitForHealthyContainer({ inspect: () => dockerCommand(['inspect', '--format', '{{json .State}}', container]) });
  await runInContainerModuleV2({
    container,
    module: new URL('./in-container/readiness.ts', import.meta.url),
    input: { url: 'http://127.0.0.1:4000/readyz', release: RELEASE },
    dockerCommand,
  });
}

function runOutput(command: string, args: readonly string[], options: { readonly input?: string; readonly cwd?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, stdio: ['pipe', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { output += chunk; });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(output) : reject(new Error(`${command} ${args.join(' ')} exited ${code}`)));
    child.stdin.end(options.input);
  });
}

async function run(command: string, args: readonly string[], options: { readonly input?: string; readonly cwd?: string } = {}): Promise<void> {
  await runOutput(command, args, options);
}

/**
 * The gateway writes its state as the image's unprivileged `node` user with
 * mode 0600.  Read and arrange synthetic fixtures through a one-shot copy of
 * that same image rather than weakening custody for the host test runner.
 */
async function stateAsImageOwner(tag: string, stateDirectory: string, input: StateFileInput): Promise<string> {
  return runOutput('docker', [
    'run', '--rm', '-i', '--name', `aa-router-compiled-helper-${process.pid}-${Date.now()}-${++helperNumber}`, '--network', 'none',
    '--mount', `type=bind,src=${stateDirectory},dst=/state${input.operation === 'inspect' ? ',readonly' : ''}`,
    '--entrypoint', 'node', tag, '--input-type=module', '-',
  ], { input: await bundleInContainerModuleV2(inContainerModuleV2('state-file'), input) });
}
let helperNumber = 0;

async function readStateAsImageOwner(tag: string, stateDirectory: string, filename = 'config.json'): Promise<{ readonly contents: string; readonly mode: number }> {
  return JSON.parse(await stateAsImageOwner(tag, stateDirectory, { operation: 'inspect', path: `/state/${filename}` })) as { readonly contents: string; readonly mode: number };
}

async function writeStateAsImageOwner(tag: string, stateDirectory: string, contents: string): Promise<void> {
  await stateAsImageOwner(tag, stateDirectory, { operation: 'write', path: '/state/config.json', contents });
}

export async function runImageSmoke(input: Readonly<{ container: string; smoke: ImageSmokeInput; dockerCommand?: (args: readonly string[], input?: string) => Promise<string> }>): Promise<void> {
  await runInContainerModuleV2({ container: input.container, module: new URL('./in-container/image-smoke.ts', import.meta.url), input: input.smoke, dockerCommand: input.dockerCommand ?? ((args, source) => runOutput('docker', args, { ...(source === undefined ? {} : { input: source }) })) });
}

async function verifyKeyStartup(tag: string): Promise<void> {
  const container = `aa-router-compiled-keys-${process.pid}-${Date.now()}`;
  // A key short enough to guess stops the production ENTRYPOINT. If that
  // regresses the container serves instead of exiting, so the wait is bounded.
  const refusedName = `${container}-refused`;
  const refused = spawnSync('docker', ['run', '--rm', '--name', refusedName, '--network', 'none', '--env', 'TOKEDEX_MASTER_KEY=short-image-key', ...syntheticKeyEnv, tag], { encoding: 'utf8', timeout: REFUSED_BOOT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  spawnSync('docker', ['rm', '--force', refusedName], { stdio: 'ignore' });
  assert.equal(refused.error, undefined, 'the entrypoint kept running with a short master key');
  assert.notEqual(refused.status, 0, 'the entrypoint served with a short master key');
  assert.match(refused.stderr, /at least 32 characters/);
  assert.doesNotMatch(refused.stderr, /short-image-key/, 'the refusal never echoes the key');
  const inspect = () => runOutput('docker', ['inspect', '--format', '{{json .State}}', container]);
  try {
    await runOutput('docker', ['run', '--detach', '--name', container, '--network', 'none', tag]);
    await waitForHealthyContainer({ inspect });
    const generated = await runOutput('docker', ['exec', container, 'cat', '/home/node/.tokedex/master-key']);
    assert.match(generated.trim(), /^[a-f0-9]{64}$/);
    const logs = await runOutput('docker', ['logs', container]);
    assert.equal(logs.split(generated.trim()).length - 1, 1);
    await run('docker', ['restart', container]);
    await waitForHealthyContainer({ inspect });
    assert.equal(await runOutput('docker', ['exec', container, 'cat', '/home/node/.tokedex/master-key']), generated);
  } finally {
    await run('docker', ['rm', '--force', container]);
  }
}

async function verifyProductionEntrypoint(tag: string, qa: string, stateDirectory: string): Promise<void> {
  // The image bundles authority rather than exposing its source package. Read
  // the build input, then require the running image to attest the same digest
  // before issuing any inference probes.
  const configuration = validateCatalogueFile(JSON.parse(await readFile(join(root, 'typescript/catalogue/production/expected/compiled.v1.json'), 'utf8'))).compiled;
  const cases = selectSmokeCases(configuration);
  await writeFile(join(qa, 'smoke-cases.json'), JSON.stringify(cases));
  let container = `aa-router-compiled-entrypoint-${process.pid}-${Date.now()}`;
  const start = async (): Promise<void> => {
    await runOutput('docker', [
      'run', '--detach', '--name', container, '--network', 'none',
      '--user', '1000:1000', '--cap-drop', 'ALL',
      '--mount', `type=bind,src=${stateDirectory},dst=/home/node/.tokedex`,
      '--mount', `type=bind,src=${qa},dst=/qa,readonly`,
      '--env', 'TOKEDEX_MASTER_KEY=compiled-image-test-master-0123456789',
      ...syntheticKeyEnv,
      '--env', `TOKEDEX_ENVIRONMENT=${RELEASE.environment}`,
      '--env', `TOKEDEX_COMMIT_SHA=${RELEASE.commit_sha}`,
      '--env', 'NODE_OPTIONS=--import=file:///qa/compiled-gateway-entrypoint-preload.mjs',
      tag,
    ]);
  };
  try {
    await start();
    // This reaches the production ENTRYPOINT over container-local loopback.
    // No provider transport is available: the container has no network.
    await assertHealthy(container);
    await runInContainerModuleV2({
      container,
      module: new URL('./in-container/mounted-state.ts', import.meta.url),
      input: { directory: '/home/node/.tokedex' },
      dockerCommand: (args, source) => runOutput('docker', args, { ...(source === undefined ? {} : { input: source }) }),
    });
    await runImageSmoke({ container, smoke: { baseUrl: 'http://127.0.0.1:4000', masterKey: 'compiled-image-test-master-0123456789', cases, configurationContentDigest: configuration.contentDigest } });
    const initialLogs = await runOutput('docker', ['logs', container]);
    assert.match(initialLogs, /Initialized compiled container gateway store/);
    assert.match(initialLogs, /Gateway is ready\./);

    // Let the embedded audit writer release its file lock before a separate
    // catalogue-command container opens the same mounted store.
    await run('docker', ['stop', container]);
    await run('docker', ['rm', container]);

    // Simulate unsupported pre-release compiled state: serving and admin
    // commands refuse it without migrating or rewriting the mounted document.
    const initialState = await readStateAsImageOwner(tag, stateDirectory);
    assert.equal(initialState.mode, 0o600, 'gateway state remains private to the image owner');
    const initialized = JSON.parse(initialState.contents) as Record<string, unknown>;
    assert.equal(initialized['schemaVersion'], 'gateway-operator-config.v1');
    assert.ok(initialized['adminConfiguration'] !== undefined, 'fresh compiled image must initialize admin configuration');
    const initialCatalogue = JSON.parse((await readStateAsImageOwner(tag, stateDirectory, 'catalogue.json')).contents) as Record<string, unknown>;
    const { schemaVersion: _operatorSchema, adminConfiguration: _obsoleteAdmin, ...oldGateway } = initialized;
    const oldCompiled = { ...oldGateway, compiledAuthoring: initialCatalogue['authoring'] };
    const oldBytes = `${JSON.stringify(oldCompiled, null, 2)}\n`;
    const refusedRead = async (contents: string, label: string, argv: readonly string[] = []): Promise<void> => {
      await writeStateAsImageOwner(tag, stateDirectory, contents);
      await assert.rejects(
        runOutput('docker', [
          'run', '--rm', '--network', 'none',
          '--mount', `type=bind,src=${stateDirectory},dst=/home/node/.tokedex`,
          '--env', 'TOKEDEX_MASTER_KEY=compiled-image-test-master-0123456789',
          ...syntheticKeyEnv,
          tag, ...argv,
        ]),
        /exited/,
      );
      assert.equal((await readStateAsImageOwner(tag, stateDirectory)).contents, contents, `${label}: refused command must not rewrite state or revoke authentication`);
    };
    const { compiledAuthoring: _obsoleteAuthoring, ...uninitialized } = oldCompiled;
    const oldGatewayConfig = initialized['config'] as { server: Record<string, unknown> };
    const { masterKeyVerifier: _obsoleteVerifier, ...oldServer } = oldGatewayConfig.server;
    for (const runtimeMode of ['compiled', 'legacy', undefined]) for (const argv of [[], ['catalogue', 'preview'], ['catalogue', 'apply', '--acknowledge', `sha256:${'0'.repeat(64)}`]]) {
      await refusedRead(JSON.stringify({
        ...uninitialized,
        ...(runtimeMode === undefined ? {} : { runtimeMode }),
        config: {
          ...oldGatewayConfig,
          server: { ...oldServer, masterKey: 'synthetic-obsolete-image-master' },
          virtualKeys: [{ key: 'synthetic-obsolete-image-virtual', allowedModels: ['obsolete-address'] }],
          model_list: [{ name: 'obsolete-address', provider: 'openai', model: 'obsolete-model' }],
        },
      }), `${runtimeMode ?? 'unmarked'}/${argv.join(' ') || 'startup'}`, argv);
    }
    await refusedRead(oldBytes, 'old compiled');
    await writeStateAsImageOwner(tag, stateDirectory, initialState.contents);

    container = `${container}-restart`;
    await start();
    await assertHealthy(container);
    await runInContainerModuleV2({
      container,
      module: new URL('./in-container/mounted-state.ts', import.meta.url),
      input: { directory: '/home/node/.tokedex' },
      dockerCommand: (args, source) => runOutput('docker', args, { ...(source === undefined ? {} : { input: source }) }),
    });
    await runImageSmoke({ container, smoke: { baseUrl: 'http://127.0.0.1:4000', masterKey: 'compiled-image-test-master-0123456789', cases, configurationContentDigest: configuration.contentDigest, restart: true } });
  } finally {
    // The assertion failure is the useful error; do not let best-effort test
    // cleanup hide it if Docker has already removed the container.
    await run('docker', ['rm', '--force', container]).catch(() => undefined);
    // The runner need not share the image's UID. Remove private test-state
    // children as their container owner, leaving the runner-owned mount empty.
    await stateAsImageOwner(tag, stateDirectory, { operation: 'clear', path: '/state' });
  }
}

async function verifyStartup(tag: string): Promise<void> {
  const unusable = ['--network', 'none', '--read-only',
    '--env', 'HOME=/dev/null', '--env', 'USERPROFILE=/dev/null',
    '--env', 'TOKEDEX_DATABASE_URL=postgres://synthetic:synthetic@127.0.0.1:1/synthetic',
    '--env', 'TOKEDEX_DATABASE_MIGRATE=auto'];
  // Help must bypass even unusable HOME/store/backend settings in the real ENTRYPOINT.
  for (const args of [[], ['--help'], ['-h'], ['--store', '/unopened/config.json'], ['rebuild', '--store', 'invalid-relative-path', '--help']]) {
    const help = await runOutput('docker', ['run', '--rm', ...unusable, tag, 'catalogue', ...args]);
    assert.match(help, /tokedex-gateway catalogue/);
    assert.match(help, /catalogue rebuild/);
  }
  // Anything that is not a verb is refused before anything opens, and not echoed.
  const refusedArgs = spawnSync('docker', ['run', '--rm', ...unusable, tag, 'not-a-verb-sentinel'], { encoding: 'utf8' });
  assert.notEqual(refusedArgs.status, 0, 'the entrypoint accepted a non-verb argument');
  assert.doesNotMatch(`${refusedArgs.stdout}${refusedArgs.stderr}`, /not-a-verb-sentinel/);
  // Helm's migration Job command, against an unreachable database: a refusal, not a missing executable.
  const migrate = spawnSync('docker', ['run', '--rm', ...unusable, '--entrypoint', 'node', tag, '/app/dist/cli.js', 'migrate', '--check'], { encoding: 'utf8' });
  assert.equal(migrate.status, 7, migrate.stderr);
  assert.doesNotMatch(migrate.stderr, /synthetic:synthetic/);
  await verifyKeyStartup(tag);
}

type VerificationPhase = 'all' | 'startup' | 'entrypoint';

/**
 * Verify the production image: `image` when given, or one built from this
 * checkout's Dockerfile and removed afterwards. CI can run parts on separate
 * runners so their gateway starts do not compete for CPU.
 */
export async function verifyCompiledGatewayImage(image?: string, phase: VerificationPhase = 'all'): Promise<void> {
  assert.ok(image === undefined || image.trim().length > 0, '--image requires a nonempty local image reference');
  const tag = image ?? `aa-router-compiled-image-qa:${process.pid}-${Date.now()}`;
  try {
    if (image === undefined) {
      const dockerfile = await readFile(join(root, 'docker/gateway.Dockerfile'), 'utf8');
      // Use the builder's bundled Dockerfile frontend without fetching a separate
      // parser image. Strip only its syntax directive, keeping the production
      // build instructions intact.
      const withoutSyntaxDirective = dockerfile.replace(/^# syntax=.*\r?\n/, '');
      await run('docker', ['buildx', 'build', '--load', '--progress=plain', '-f', '-', '-t', tag, '.'], { input: withoutSyntaxDirective, cwd: root });
    }
    if (phase !== 'entrypoint') await verifyStartup(tag);
    if (phase !== 'startup') await verifyMountedEntrypoint(tag);
    if (phase === 'all') {
      await run(process.execPath, [join(root, 'docker/catalogue-store-smoke.mjs'), tag], { cwd: root });
    }
  } finally {
    if (image === undefined) await run('docker', ['image', 'rm', '--force', tag]).catch(() => undefined);
  }
}

async function verifyMountedEntrypoint(tag: string): Promise<void> {
  const qa = await mkdtemp(join(tmpdir(), 'aa-router-compiled-image-'));
  try {
    await chmod(qa, 0o755);
    await writeFile(
      join(qa, 'compiled-gateway-entrypoint-preload.mjs'),
      await readFile(join(root, 'docker/compiled-gateway-entrypoint-preload.mjs'), 'utf8'),
    );
    const stateDirectory = join(qa, 'state');
    await mkdir(stateDirectory);
    // Model a kubelet-managed fsGroup mount: root retains ownership, while the
    // non-root gateway can create private children but cannot chmod the mount.
    await run('docker', [
      'run', '--rm', '--network', 'none', '--user', '0:0',
      '--mount', `type=bind,src=${stateDirectory},dst=/state`,
      '--entrypoint', 'sh', tag, '-c', 'chown 0:1000 /state && chmod 2775 /state',
    ]);
    await verifyProductionEntrypoint(tag, qa, stateDirectory);
  } finally {
    await run('docker', [
      'run', '--rm', '--network', 'none', '--user', '0:0',
      '--mount', `type=bind,src=${qa},dst=/qa`,
      '--entrypoint', 'rm', tag, '-rf', '/qa/state',
    ]).catch(() => undefined);
    await rm(qa, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { image: { type: 'string' }, phase: { type: 'string', default: 'all' } } });
  assert.ok(values.phase === 'all' || values.phase === 'startup' || values.phase === 'entrypoint', `Unknown image verification phase: ${values.phase}`);
  await verifyCompiledGatewayImage(values.image, values.phase);
}

if (isInvokedAsMain(import.meta.url)) void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

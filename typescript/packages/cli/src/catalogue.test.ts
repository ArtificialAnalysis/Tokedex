import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { run } from './main.js';
import { createInMemoryAuditJournal } from '../../ports/src/audit-journal.js';
import type { SpendStore } from '../../ports/src/spend.js';
import { workspacesComposition } from '../../gateway/src/access/access.fixtures.js';
import { computeMasterKeyVerifier } from '../../gateway/src/auth/master-key.js';
import { initializeAdminState } from '../../gateway/src/compiled/admin-lifecycle.js';
import { defaultTestAuthority } from '../../gateway/src/compiled/installed-authority.fixtures.js';
import { createInstalledCompiledGatewayAuthority, type InstalledCompiledGatewayAuthority } from '../../gateway/src/compiled/installed-authority.js';
import { testProviderEnv } from '../../gateway/src/compiled/test-gateway.fixtures.js';
import type { StateStore } from '../../gateway/src/config/store.js';
import type { StoreState } from '../../gateway/src/config/store-state.js';
import { testCredentialCustody } from '../../gateway/src/control-plane/credential-custody.fixtures.js';
import type { Backends } from '../../gateway/src/runtime/backends.js';
import { startStandaloneServer, type StandaloneServer } from '../../gateway/src/runtime/standalone.js';
import { testEnv } from '../../gateway/src/test-env.fixtures.js';

const MASTER = 'synthetic-catalogue-master-bearer';
const SECRET = 'synthetic-upstream-secret-sentinel';
const installed = defaultTestAuthority();
// Provider credentials let the catalogue serve, so its model list is not empty.
const ENV = testEnv({ ...testProviderEnv(installed), TOKEDEX_OBSERVABILITY: '0', TOKEDEX_ALLOW_PRIVATE_NETWORK_ORIGINS: 'true' });
const STALE_SOURCE = 'synthetic-retired-source';
const STALE_MODEL_GROUP = 'synthetic-retired-model-group';
const sentinels = [MASTER, SECRET];

let server: StandaloneServer;
let origin: string;
let writes = 0;
let home: string;
let files: string;
let closedOrigin: string;

async function direct(method: string, path: string, body?: unknown, token = MASTER): Promise<{ status: number; body: any }> {
  const response = await fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() };
}
const read = async (path: string) => (await direct('GET', path)).body;
const view = () => read('/control/compiled/addresses');
async function mint(permissions: readonly string[]): Promise<string> {
  const minted = await direct('POST', '/control/v1/management-keys', { name: 'synthetic-narrow', grants: [{ permissions, scope: {} }],
    owner: { kind: 'none', userId: null, workspaceId: null } });
  assert.equal(minted.status, 201);
  sentinels.push(minted.body.token);
  return minted.body.token;
}
async function file(name: string, content: unknown): Promise<string> {
  const path = join(files, name);
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

function bin(args: readonly string[], env: Readonly<Record<string, string | undefined>>, input?: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [new URL('../dist/bin.js', import.meta.url).pathname, ...args], { env, stdio: 'pipe' });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (text) => { stdout += String(text); }); child.stderr.on('data', (text) => { stderr += String(text); });
    child.on('error', reject); child.on('close', (code) => { resolve({ code: code ?? 1, stdout, stderr }); });
    child.stdin.end(input);
  });
}

async function invoke(args: readonly string[], env: Readonly<Record<string, string | undefined>>) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}

const envFor = (token: string | undefined = MASTER, host = origin) =>
  ({ TOKEDEX_HOST: host, TOKEDEX_TOKEN: token, HOME: home, XDG_CONFIG_HOME: home, PATH: process.env.PATH });
function secretFree(result: { stdout: string; stderr: string }) {
  for (const sentinel of sentinels) assert.ok(!(result.stdout + result.stderr).includes(sentinel), 'a credential sentinel was displayed');
}
async function cli(args: readonly string[], token?: string): Promise<any> {
  const result = await invoke(args.some((arg) => arg.startsWith('--json')) ? args : [...args, '--json'], envFor(token));
  secretFree(result);
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
  return JSON.parse(result.stdout).data;
}
/** A refused command prints nothing on stdout and changes no saved state. */
async function refused(args: readonly string[], exit: number, token?: string, env = envFor(token)): Promise<string> {
  const before = writes;
  const result = await invoke([...args, '--json'], env);
  secretFree(result);
  assert.equal(result.code, exit, result.stderr); assert.equal(result.stdout, '');
  assert.equal(writes, before, 'a refused command changed saved state');
  return JSON.parse(result.stderr).error.code;
}

const COLLIDING = ['tokedex_mk_syntheticcollidingname0123', 'tokedex_ik_syntheticcollidingname4567'] as const;
const DIALECT = 'synthetic.dialect';
const VIEW = { sources: [], intent: { sourceEdits: {}, addresses: {} }, addresses: [], modelGroups: [], problems: [], serving: { memberOnly: [], unaddressed: [] } };
const SOURCE_GROUP = { groupId: 'synthetic-group', clientDialectId: DIALECT, publicModelId: 'synthetic-model', enabled: true, discovery: { listed: true } };
const OVERRIDE = { object: 'price_override', id: 'synthetic:model', provider: 'synthetic', model: 'model', price: { input: '1', output: '2' }, free: false, note: null, updatedAt: null };
async function stubGateway(delayMs = 0) {
  let body: unknown = null; let type = 'application/json'; let status = 200; let count = 0;
  const stub = createServer((_req, res) => {
    count++;
    const answer = () => { res.writeHead(status, { 'content-type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : String(body)); };
    if (delayMs === 0) answer(); else { const timer = setTimeout(answer, delayMs); res.on('close', () => { clearTimeout(timer); }); }
  });
  await new Promise<void>((resolve) => { stub.listen(0, '127.0.0.1', resolve); });
  const address = stub.address(); assert.ok(address && typeof address !== 'string');
  return { env: envFor(MASTER, `http://127.0.0.1:${address.port}`), reply: (value: unknown, contentType = 'application/json', code = 200) => { body = value; type = contentType; status = code; }, requests: () => count,
    close: async () => { stub.closeAllConnections(); await new Promise<void>((resolve) => { stub.close(() => { resolve(); }); }); } };
}

/** Refused before any request: a closed origin would turn any request into TRANSPORT_FAILED instead. */
async function local(args: readonly string[]): Promise<string> {
  return refused(args, 2, undefined, envFor(MASTER, closedOrigin));
}

/** An assembled loopback gateway over an in-memory store; `onWrite` observes each saved state. */
async function boot(authority: InstalledCompiledGatewayAuthority, baseEnv: Record<string, string>, onWrite: () => void,
  aliases?: Parameters<typeof initializeAdminState>[2]): Promise<StandaloneServer> {
  let state: StoreState = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, baseEnv) } } }, authority, aliases);
  let revision = 0;
  const store: StateStore = { location: '/synthetic/cli-catalogue/config.json',
    async read() { return state; }, async revision() { return String(revision); }, async createIfAbsent() { return false; },
    async write(next, options) { options?.guard?.(state); state = next; revision++; onWrite(); } };
  const backends = { contract: { configShared: true, configPollIntervalMs: 2_000, continuationTtlMs: 60_000 },
    auditJournal: createInMemoryAuditJournal(), journalDir: '/synthetic/cli-catalogue/events' } as unknown as Backends;
  const userManagement = workspacesComposition();
  spendStore = userManagement.spend;
  return startStandaloneServer({ store, baseEnv, host: '127.0.0.1', compiled: authority, custody: testCredentialCustody(),
    backends, manualPolls: true, userManagement, dataPlane: { warn: () => {} } });
}
/** The booted gateway's spend ledger, where a test settles calls the gateway made with no price. */
let spendStore: SpendStore | undefined;

const noProxy = process.env.no_proxy;
beforeAll(async () => {
  // Undici reads proxy settings from the process. These fixtures serve loopback directly.
  process.env.no_proxy = '127.0.0.1';
  home = await mkdtemp(join(tmpdir(), 'cli-catalogue-home-'));
  files = await mkdtemp(join(tmpdir(), 'cli-catalogue-files-'));
  // Saved edits for a Group and a ModelGroup the catalogue no longer has.
  server = await boot(installed, ENV, () => { writes++; },
    { sourceEdits: { [STALE_SOURCE]: { listed: false } }, modelGroupEdits: { [STALE_MODEL_GROUP]: { listed: false } }, addresses: {} });
  origin = `http://127.0.0.1:${server.port}`;
  const closed = createServer();
  await new Promise<void>((resolve) => { closed.listen(0, '127.0.0.1', resolve); });
  const address = closed.address(); assert.ok(address && typeof address !== 'string');
  closedOrigin = `http://127.0.0.1:${address.port}`;
  await new Promise<void>((resolve) => { closed.close(() => { resolve(); }); });
});
afterAll(async () => {
  if (noProxy === undefined) delete process.env.no_proxy;
  else process.env.no_proxy = noProxy;
  await server.close();
  await rm(home, { recursive: true, force: true }); await rm(files, { recursive: true, force: true });
});

/** Two reviewed sources with distinct public models on one client dialect, from the fixture's own view. */
async function sources(): Promise<[any, any]> {
  const all = (await view()).sources as any[];
  for (const first of all) {
    const second = all.find((other) => other.clientDialectId === first.clientDialectId && other.publicModelId !== first.publicModelId);
    if (second) return [first, second];
  }
  throw new Error('the fixture needs two reviewed sources on one client dialect');
}

describe('catalogue commands against an assembled gateway', () => {
  it('reads map to their routes and print shape-checked, masked output', async () => {
    const groups = await read('/control/v1/catalogue/groups');
    const listed = await cli(['models', 'providers', 'list']);
    assert.deepEqual(listed.providers.map((row: any) => row.groupId), groups.data.map((row: any) => row.groupId));
    assert.equal(listed.bindingsDigest, groups.dialect_bindings_digest);
    // Token-count limits print as the gateway sent them, though their names match the secret-name rule.
    assert.ok(groups.data.some((row: any) => typeof row.contextWindowTokens === 'number'));
    assert.ok(groups.model_groups.some((row: any) => row.clientDialects.some((dialect: any) => typeof dialect.contextWindowTokens === 'number')));
    const explainedMembers = groups.model_groups.flatMap((router: any) => router.clientDialects.flatMap((dialect: any) => dialect.strategyExplanation?.members ?? []));
    assert.ok(explainedMembers.some((member: any) => member.metrics !== null && typeof member.metrics === 'object'
      && Object.values(member.metrics).some((value) => typeof value === 'number')), 'the fixture exposes numeric ranking metrics');
    const printedMembers = listed.routers.flatMap((router: any) => router.clientDialects.flatMap((dialect: any) => dialect.strategyExplanation?.members ?? []));
    assert.ok(printedMembers.some((member: any) => typeof member.metrics === 'object' && member.metrics !== null
      && Object.values(member.metrics).some((value) => typeof value === 'number')), 'ranking metrics remain visible in CLI output');
    assert.ok(printedMembers.every((member: any) => !Object.hasOwn(member, 'keys')), 'no secret-shaped explanation alias');
    assert.deepEqual(listed.providers, groups.data); assert.deepEqual(listed.routers, groups.model_groups);
    const catalogueModels = (await read('/control/v1/catalogue/models')).data;
    assert.ok(catalogueModels.some((model: any) => typeof model.clientProfiles === 'object' && Object.values(model.clientProfiles)
      .some((profile) => typeof (profile as any).contextWindowTokens === 'number' && typeof (profile as any).maxOutputTokens === 'number')),
    'the fixture serves catalogue models with token limits');
    assert.deepEqual((await cli(['models', 'list'])).models, catalogueModels);
    const capabilities = await read('/control/compiled/capabilities');
    const shown = (await cli(['admin', 'capabilities'])).capabilities;
    assert.equal(shown.schema, capabilities.schema); assert.deepEqual(shown.clientDialects, capabilities.clientDialects);
    const addresses = await view();
    assert.deepEqual(await cli(['models', 'aliases', 'list', '--json=aliases,problems']), { aliases: addresses.addresses, problems: addresses.problems });
    assert.deepEqual((await cli(['models', 'routers', 'list'])).routers, addresses.modelGroups);
    const strategies = await read('/control/compiled/model-group-strategies');
    const strategyView = (await cli(['models', 'routers', 'strategies', 'list'])).strategies;
    assert.equal(strategyView.language, strategies.language); assert.equal(strategyView.limits.sortKeys, '█');
    const pricing = await read('/control/v1/pricing');
    const prices = await cli(['pricing', 'list']);
    assert.deepEqual(prices.coverage, pricing.coverage); assert.equal(prices.deployments.length, pricing.data.length);
    assert.deepEqual(await cli(['models', 'custom', 'status']), { customModels: (await read('/control/v1/catalogue/custom-models')).customModels });
    assert.equal(writes, 0);
  });


  it('refuses writes the bearer is not authorized for and leaves state unchanged', async () => {
    const [source] = await sources();
    const catalogueReader = await mint(['catalogue.read']);
    assert.equal(await refused(['models', 'providers', 'disable', '--id', source.groupId], 4, catalogueReader), 'FORBIDDEN');
    assert.equal((await view()).sources.find((row: any) => row.groupId === source.groupId).enabled, true);
    assert.equal(await refused(['models', 'custom', 'list'], 4, catalogueReader), 'FORBIDDEN');
    assert.ok(Array.isArray((await cli(['models', 'aliases', 'list'], catalogueReader)).aliases));
    const priceReader = await mint(['catalogue.read', 'pricing.read']);
    const [row] = (await read('/control/v1/pricing')).data;
    assert.equal(await refused(['pricing', 'overrides', 'set', '--provider', row.provider, '--model', row.model, '--free'], 4, priceReader), 'FORBIDDEN');
    assert.deepEqual((await cli(['pricing', 'list'], priceReader)).overrides, []);
  });







  it('lists named custom pools and previews attaching one to a server model', async () => {
    const { env, reply, requests, close } = await stubGateway();
    try {
      const pool = { id: 'demo-pool', baseUrl: 'https://fixture.example.test', protocol: 'openai.chat-completions', available: true };
      reply({ pools: [{ ...pool, internalKeyReference: 'synthetic-secret-name' }] });
      const result = await invoke(['models', 'custom', 'pools', '--workspace-id', 'ws_fixture', '--json'], env);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).data.pools, [pool]);
      assert.equal(requests(), 1);
      const path = await file('pooled-declaration.json', { publicModelId: 'team/local', upstreamModelId: 'fixture-upstream',
        baseUrl: pool.baseUrl, protocol: pool.protocol, credential: { pool: pool.id }, price: { free: true } });
      const preview = await invoke(['models', 'custom', 'create', '--body-file', path, '--dry-run', '--json'], env);
      assert.equal(preview.code, 0, preview.stderr);
      const body = JSON.parse(preview.stdout).data.preview.request.body;
      assert.equal(body.pool, pool.id);
      assert.equal(body.upstreamAuth, 'pool');
      assert.equal(requests(), 1);
    } finally { await close(); }
  });

  it('custom model help documents explicit pending declarations accepted by dry-run without requests', async () => {
    const { env, requests, close } = await stubGateway();
    const offline = { ...env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: '/unavailable/profile' };
    try {
      const human = await bin(['models', 'custom', 'create', '--help'], offline);
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, /a model on your own server: publicModelId, baseUrl, upstreamModelId and protocol/u);
      assert.match(human.stdout, /--provider <string>.*--provider-model <string>.*--id <string>/su);
      for (const term of ['openai.chat-completions', 'openai.responses', 'anthropic.messages', 'apiVersion', 'maxOutputTokens', 'USD per million tokens', 'pending', 'server-owned']) {
        assert.ok(human.stdout.includes(term), term);
      }
      const machine = await bin(['models', 'custom', 'create', '--help', '--json'], offline);
      assert.equal(machine.code, 0, machine.stderr);
      const create = JSON.parse(machine.stdout).data;
      const example = /Example declaration: (\{.+\})\.$/u.exec(create.description)?.[1];
      assert.ok(example, 'help supplies a complete declaration example');
      const declaration = JSON.parse(example);
      for (const protocol of ['openai.chat-completions', 'openai.responses', 'anthropic.messages']) {
        const body = { ...declaration, protocol, ...(protocol === 'openai.responses' ? { price: { free: true } } : {}),
          ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 128 } } : {}) };
        const result = await bin(['models', 'custom', 'create', '--body-file', await file('help-custom.json', body), '--dry-run', '--json'], offline);
        assert.equal(result.code, 0, result.stderr);
        const preview = JSON.parse(result.stdout).data.preview;
        assert.equal(preview.applied, false);
        assert.equal(preview.request.body.protocol, protocol);
        assert.deepEqual(preview.request.body.price, body.price);
        if (protocol === 'anthropic.messages') assert.deepEqual(preview.request.body.messages, { apiVersion: body.messages.apiVersion, maxOutputTokens: 128 });
      }
      // A hosted declaration names its provider, model IDs, API and price.
      const flags = await bin(['models', 'custom', 'create', '--provider', 'synthetic-provider', '--provider-model', 'accounts/synthetic/models/next', '--id', 'team/next',
        '--api', 'messages', '--max-output-tokens', '512', '--inputs', 'image,file', '--price-input', '0.60', '--price-output', '2.50', '--unlisted', '--dry-run', '--json'], offline);
      assert.equal(flags.code, 0, flags.stderr);
      assert.deepEqual(JSON.parse(flags.stdout).data.preview.request.body, { publicModelId: 'team/next', provider: 'synthetic-provider', upstreamModelId: 'accounts/synthetic/models/next',
        protocol: 'anthropic.messages', messages: { maxOutputTokens: 512 }, inputs: ['image', 'file'], price: { input: '0.60', output: '2.50' }, listed: false, upstreamAuth: 'provider' });
      // Prompt-cache rates, each only where given.
      const cached = await bin(['models', 'custom', 'create', '--provider', 'synthetic-provider', '--provider-model', 'next', '--id', 'team/next',
        '--price-input', '3', '--price-output', '15', '--price-cached-input', '0.30', '--price-cache-write', '3.75', '--dry-run', '--json'], offline);
      assert.equal(cached.code, 0, cached.stderr);
      assert.deepEqual(JSON.parse(cached.stdout).data.preview.request.body.price, { input: '3', output: '15', cachedInput: '0.30', cacheWrite: '3.75' });
      const free = await bin(['models', 'custom', 'create', '--provider', 'synthetic-provider', '--provider-model', 'next', '--id', 'team/next', '--free', '--dry-run', '--json'], offline);
      assert.equal(free.code, 0, free.stderr);
      const hosted = { publicModelId: 'team/next', provider: 'synthetic-provider', upstreamModelId: 'next' };
      assert.deepEqual(JSON.parse(free.stdout).data.preview.request.body, { ...hosted, price: { free: true }, upstreamAuth: 'provider' });
      const hostedFile = { ...hosted, price: { input: '0', output: '0.000001' } };
      const pricedFile = await bin(['models', 'custom', 'create', '--body-file', await file('help-hosted-custom.json', hostedFile), '--dry-run', '--json'], offline);
      assert.equal(pricedFile.code, 0, pricedFile.stderr);
      assert.deepEqual(JSON.parse(pricedFile.stdout).data.preview.request.body, { ...hostedFile, upstreamAuth: 'provider' });
      for (const [args, message] of [
        [['--provider', 'synthetic-provider', '--provider-model', 'next'], /--provider requires --id/u],
        [['--provider', 'synthetic-provider', '--provider-model', 'next', '--id', 'team/next', '--price-input', '1'], /--price-input requires --price-output/u],
        [['--provider', 'synthetic-provider', '--provider-model', 'next', '--id', 'team/next', '--price-cached-input', '0.1'], /--price-cached-input requires --price-input/u],
        [['--provider', 'synthetic-provider', '--provider-model', 'next', '--id', 'team/next', '--free', '--inputs', 'audio'], /--inputs lists image, file or both/u],
        [['--provider', 'synthetic-provider', '--provider-model', 'next', '--id', 'team/next', '--body-file', await file('both.json', declaration)], /exactly one of: --provider, --body-file/u],
      ] as const) {
        const refused = await bin(['models', 'custom', 'create', ...args, '--dry-run', '--json'], offline);
        assert.equal(refused.code, 2, refused.stdout);
        assert.match(refused.stderr, message);
      }
      for (const name of ['list', 'status']) {
        const result = await bin(['models', 'custom', name, '--help', '--json'], offline);
        assert.equal(result.code, 0, result.stderr);
        const help = JSON.parse(result.stdout).data;
        assert.match(help.description, name === 'list' ? /entryIndex.*entryRevision.*problem/u : /serving.*disabled.*problem/u);
        assert.match(help.output.fields[0].description, name === 'list' ? /revision.*qualification.*invalid/u : /publicModelId.*status.*problem/u);
      }
      const namespace = await bin(['models', 'custom', '--help', '--json'], offline);
      assert.equal(namespace.code, 0, namespace.stderr);
      const help = JSON.parse(namespace.stdout).data;
      assert.match(help.description, /pending.*not served/u);
      assert.deepEqual(help.children.map((child: { name: string }) => child.name), ['providers', 'pools', 'list', 'status', 'create', 'edit', 'visibility', 'qualify', 'remove']);
      assert.equal(requests(), 0, 'help and documented declaration dry-runs never contact the gateway');
    } finally { await close(); }
  });

  it('requires a valid explicit price before creating or previewing a custom model', async () => {
    const { env, requests, close } = await stubGateway();
    try {
      const base = ['models', 'custom', 'create', '--json'];
      const flags = ['--provider', 'synthetic-provider', '--provider-model', 'next', '--id', 'team/next'];
      const hosted = { publicModelId: 'team/next', upstreamModelId: 'next', provider: 'synthetic-provider' };
      const server = { publicModelId: 'team/next', upstreamModelId: 'next', baseUrl: 'https://synthetic.invalid', protocol: 'openai.chat-completions' };
      const fromFile = async (name: string, declaration: unknown) => ['--body-file', await file(`${name}.json`, declaration)];
      const cases = [
        { args: flags, error: /--price-input is required unless --free or --body-file/u },
        { args: [...flags, '--price-input', '0', '--price-output', '0.000000'] },
        { args: [...flags, '--price-input', '1e-3', '--price-output', '2'] },
        { args: [...flags, '--price-input', '1', '--price-output', '2', '--price-cache-write', '0.0000001'] },
        { args: await fromFile('missing-hosted-price', hosted) },
        { args: await fromFile('missing-server-price', server) },
        { args: await fromFile('incomplete-hosted-price', { ...hosted, price: { input: '1' } }) },
        { args: await fromFile('numeric-server-price', { ...server, price: { input: 1, output: '2' } }) },
        { args: await fromFile('zero-server-price', { ...server, price: { input: '0.0', output: '0' } }) },
        { args: await fromFile('ambiguous-hosted-price', { ...hosted, price: { free: true, input: '1', output: '2' } }) },
      ];
      for (const dryRun of [[], ['--dry-run']]) for (const { args, error } of cases) {
        const result = await invoke([...base, ...args, ...dryRun], env);
        assert.equal(result.code, 2, result.stdout);
        assert.match(result.stderr, error ?? /Creating a custom model requires an explicit price/u);
      }
      assert.equal(requests(), 0);
    } finally { await close(); }
  });

  it('lists and edits an existing unpriced hosted model', async () => {
    const { env, reply, close } = await stubGateway();
    try {
      const declaration = { publicModelId: 'synthetic-existing-model', provider: 'synthetic-provider',
        upstreamModelId: 'invented-upstream', protocol: 'openai.chat-completions', listed: true };
      const revision = 'synthetic-existing-revision';
      reply({ customModels: [{ ...declaration, revision }] });
      const listed = await invoke(['models', 'custom', 'list', '--json'], env);
      assert.equal(listed.code, 0, listed.stderr);
      assert.deepEqual(JSON.parse(listed.stdout).data.customModels, [{ ...declaration, revision, upstreamAuth: 'provider' }]);

      reply(declaration);
      const fileName = await file('existing-hosted-model.json', declaration);
      const edited = await invoke(['models', 'custom', 'edit', '--id', declaration.publicModelId, '--provider', declaration.provider,
        '--revision', revision, '--body-file', fileName, '--json'], env);
      assert.equal(edited.code, 0, edited.stderr);
      assert.deepEqual(JSON.parse(edited.stdout).data.customModel, { ...declaration, upstreamAuth: 'provider' });
    } finally { await close(); }
  });

  it('creates, lists, inspects and removes a custom model by an id containing a slash', async () => {
    const publicModelId = 'synthetic-maker/synthetic-model';
    const declaration = { publicModelId, baseUrl: `${closedOrigin}/synthetic-path`, upstreamModelId: 'synthetic-upstream',
      protocol: 'openai.chat-completions', price: { input: '2', output: '9' }, headers: { 'user-agent': 'example-gateway/1.0' }, sessionHeader: 'x-upstream-session',
      credential: { environment: 'AA_OPERATOR_KEY_SYNTHETIC' } };
    const projected = { publicModelId, baseUrl: closedOrigin, upstreamModelId: declaration.upstreamModelId, protocol: declaration.protocol,
      headers: declaration.headers, sessionHeader: declaration.sessionHeader, price: declaration.price, qualification: { status: 'pending' }, listed: true, upstreamAuth: 'environment' };
    const created = await cli(['models', 'custom', 'create', '--body-file', await file('custom.json', declaration)]);
    assert.deepEqual(created, { customModel: projected, preview: null });
    const [listed] = (await cli(['models', 'custom', 'list'])).customModels;
    assert.match(listed.revision, /^sha256:[0-9a-f]{64}$/u);
    assert.deepEqual(listed, { ...projected, revision: listed.revision });
    assert.ok(!(await cli(['models', 'providers', 'list'])).unreviewed.some((row: any) => row.publicModelId === publicModelId), 'production create stays pending');
    assert.ok((await cli(['models', 'custom', 'status'])).customModels.some((model: any) => model.publicModelId === publicModelId && model.status === 'disabled'));
    assert.deepEqual(await cli(['models', 'custom', 'remove', '--id', publicModelId]), { removed: publicModelId, preview: null });
    assert.deepEqual((await read('/control/compiled/custom-models')).customModels, []);
    const accented = 'synthétique-fabricant/modèle';
    await cli(['models', 'custom', 'create', '--body-file', await file('accented.json', { ...declaration, publicModelId: accented })]);
    assert.deepEqual((await read('/control/compiled/custom-models')).customModels.map((model: any) => model.publicModelId), [accented]);
    assert.deepEqual(await cli(['models', 'custom', 'remove', '--id', accented]), { removed: accented, preview: null });
    assert.deepEqual((await read('/control/compiled/custom-models')).customModels, []);
    const spaced = 'synthetic maker/synthetic model';
    await cli(['models', 'custom', 'create', '--body-file', await file('spaced.json', { ...declaration, publicModelId: spaced })]);
    assert.deepEqual((await read('/control/compiled/custom-models')).customModels.map((model: any) => model.publicModelId), [spaced]);
    assert.deepEqual(await cli(['models', 'custom', 'remove', '--id', spaced]), { removed: spaced, preview: null });
    assert.deepEqual((await read('/control/compiled/custom-models')).customModels, []);
    for (const protocol of ['openai.responses', 'anthropic.messages']) {
      const native = { ...declaration, protocol, price: { free: true }, ...(protocol === 'anthropic.messages' ? { messages: { apiVersion: '2023-06-01', maxOutputTokens: 128 } } : {}) };
      const saved = await cli(['models', 'custom', 'create', '--body-file', await file('native-custom.json', native)]);
      assert.equal(saved.customModel.protocol, protocol);
      assert.deepEqual(saved.customModel.price, { free: true });
      assert.deepEqual(saved.customModel.qualification, { status: 'pending' });
      await cli(['models', 'custom', 'remove', '--id', publicModelId]);
    }
    const { protocol: _protocol, ...obsolete } = declaration;
    assert.equal(await local(['models', 'custom', 'create', '--body-file', await file('obsolete-custom.json', obsolete)]), 'USAGE');
    assert.equal(await local(['models', 'custom', 'create', '--body-file', await file('forged-evidence.json', { ...declaration, qualification: { status: 'enabled' } })]), 'USAGE');
    for (const id of [' synthetic-maker/model', '..']) assert.equal(await local(['models', 'custom', 'remove', '--id', id]), 'USAGE');
    for (const [index, unsafe] of [{ ...declaration, baseUrl: `http://user:${SECRET}@127.0.0.1:9` },
      { ...declaration, baseUrl: `http://127.0.0.1:9/path?key=${SECRET}` }, { ...declaration, baseUrl: `http://127.0.0.1:9/#${SECRET}` },
      { ...declaration, credential: { value: SECRET } }, { ...declaration, credential: { environment: 'AA_OPERATOR_KEY_SYNTHETIC', custody: SECRET } },
      { ...declaration, apiKey: SECRET }, { ...declaration, headers: { 'x-team': [SECRET] } }, { ...declaration, sessionHeader: [SECRET] }, { ...declaration, baseUrl: `file:///${SECRET}` }, { ...declaration, protocol: ['openai.chat-completions'] }].entries()) {
      assert.equal(await local(['models', 'custom', 'create', '--body-file', await file(`unsafe-${index}.json`, unsafe)]), 'USAGE');
    }
    assert.deepEqual((await read('/control/compiled/custom-models')).customModels, []);
  });

  it('sets a router with a custom model member, lists it with its availability and refuses removing the member model', async () => {
    const all = (await view()).sources as any[];
    const chatSource = all.find((source) => source.clientDialectId === 'openai.chat-completions');
    assert.ok(chatSource, 'the fixture needs a reviewed Chat source');
    const publicModelId = 'synthetic-router-member';
    await cli(['models', 'custom', 'create', '--body-file', await file('member-custom.json', { publicModelId, baseUrl: `${closedOrigin}/synthetic-path`,
      upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions', price: { input: '2', output: '9' } })]);
    const ordered = (await read('/control/compiled/capabilities')).modelGroupStrategies.find((entry: any) => !entry.needsMetadata && !entry.needsRankingVariant);
    const failure = (await read('/control/compiled/capabilities')).failureClasses[0];
    const body = { strategy: { reviewed: { modelGroupStrategyId: ordered.id, modelGroupStrategyVersion: ordered.version } }, maxRequestNativeAttempts: 2,
      fallbackEligibleFailureClasses: [failure], enabled: true, listed: true,
      members: [{ sourceGroupIds: { [chatSource.clientDialectId]: chatSource.groupId } }, { customModel: publicModelId }] };
    const router = await file('custom-member-router.json', body);
    await cli(['models', 'routers', 'set', '--id', 'synthetic-custom-team', '--body-file', router]);
    const listed = await cli(['models', 'routers', 'list']);
    assert.deepEqual(listed.settings['synthetic-custom-team'].members[1], { customModel: publicModelId });
    const previewed = await cli(['models', 'routers', 'preview', '--body-file', router]);
    assert.deepEqual(previewed.customMembers.map((member: any) => [member.position, member.customModel, member.available, member.reason]),
      [[1, publicModelId, false, 'qualification_required']]);
    assert.ok(previewed.explanation.members.some((member: any) => member.model === previewed.customMembers[0].modelId));
    assert.equal(await refused(['models', 'custom', 'remove', '--id', publicModelId], 2), 'USAGE');
    await cli(['models', 'routers', 'remove', '--id', 'synthetic-custom-team']);
    await cli(['models', 'custom', 'remove', '--id', publicModelId]);
    assert.deepEqual((await read('/control/compiled/custom-models')).customModels, []);
  });

  it('adds a model from a provider with flags, served without qualification', async () => {
    const choices = (await cli(['models', 'custom', 'providers'])).providers;
    assert.deepEqual(choices, (await read('/control/compiled/custom-model-providers')).providers);
    const choice = choices.find((entry: any) => entry.unavailableReason === undefined && entry.protocols.length === 1 && entry.protocols[0] === 'openai.chat-completions');
    assert.ok(choice, 'a provider with a ready key serves Chat Completions only');
    const { env, requests, close } = await stubGateway();
    try {
      const offline = { ...env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: '/unavailable/profile' };
      const preview = await invoke(['models', 'custom', 'create', '--provider', choice.providerId, '--provider-model', 'invented-upstream', '--id', 'synthetic-provider-model', '--free', '--dry-run', '--json'], offline);
      assert.equal(preview.code, 0, preview.stderr);
      assert.equal(JSON.parse(preview.stdout).data.preview.request.body.upstreamAuth, 'provider');
      assert.equal(requests(), 0);
    } finally { await close(); }
    const created = (await cli(['models', 'custom', 'create', '--provider', choice.providerId, '--provider-model', 'invented-upstream', '--id', 'synthetic-provider-model', '--free'])).customModel;
    assert.equal(created.provider, choice.providerId);
    assert.deepEqual(created.price, { free: true });
    assert.equal(created.protocol, 'openai.chat-completions');
    assert.equal(created.upstreamAuth, 'provider');
    assert.equal(created.qualification, undefined, 'a model from a provider serves without a test');
    assert.equal((await cli(['models', 'custom', 'status'])).customModels.find((model: any) => model.publicModelId === 'synthetic-provider-model').status, 'serving');
    // The gateway's reasons are never shown, so its refusal names what it refuses.
    const again = await invoke(['models', 'custom', 'create', '--provider', choice.providerId, '--provider-model', 'other-upstream', '--id', 'synthetic-provider-model', '--free', '--json'], envFor());
    assert.equal(again.code, 2);
    assert.match(again.stderr, /The gateway refused this model.*an existing declaration for this provider and gateway model ID/su);
    await cli(['models', 'custom', 'remove', '--id', 'synthetic-provider-model']);
    // Catalogue reads are baseline authority for every authenticated principal.
    for (const [permissions, status] of [[['catalogue.read'], 403], [['credentials.read'], 200]] as const) {
      const token = await mint(permissions);
      assert.equal((await direct('GET', '/control/compiled/custom-model-providers', undefined, token)).status, status);
    }
  });

  it('targets each provider under a shared custom model ID and changes discovery once', async () => {
    const id = 'synthetic-shared-custom';
    const choices = (await cli(['models', 'custom', 'providers'])).providers.filter((provider: any) =>
      provider.unavailableReason === undefined && provider.protocols.includes('openai.chat-completions'));
    const [first, second] = choices.map((provider: any) => provider.providerId);
    assert.ok(first && second, 'two configured provider APIs can serve the fixture');
    const declare = (provider: string, upstream: string, ...price: string[]) => cli(['models', 'custom', 'create', '--id', id, '--provider', provider,
      '--provider-model', upstream, '--api', 'chat-completions', ...price]);
    await declare(first, 'invented-first-upstream', '--price-input', '1', '--price-output', '4');
    const [updated, added] = await Promise.all([
      cli(['models', 'custom', 'visibility', '--id', id, '--listed', 'false', '--expected-listed', 'true']),
      declare(second, 'invented-second-upstream', '--price-input', '2', '--price-output', '8'),
    ]);
    assert.deepEqual(updated.customModel, { publicModelId: id, listed: false });
    assert.equal(added.customModel.provider, second, 'the create reply carries the added member');
    const members = () => cli(['models', 'custom', 'list']).then(({ customModels }) => customModels.filter((value: any) => value.publicModelId === id));
    const listed = await members();
    assert.deepEqual(listed.map((member: any) => [member.provider, member.listed]), [[first, false], [second, false]]);
    const routes = (await cli(['models', 'providers', 'list'])).unreviewed.filter((entry: any) => entry.publicModelId === id);
    const chat = routes.find((entry: any) => entry.clientDialectId === 'openai.chat-completions');
    assert.ok(chat, 'the shared model still has an address when unlisted');
    await cli(['models', 'providers', 'edit', '--id', chat.groupId, '--provider-order', second]);
    const order = (await cli(['models', 'providers', 'show', '--id', chat.groupId])).provider;
    assert.equal(order.setBy, 'operator');
    assert.deepEqual(order.order.map(({ providerId, providerName, price }: any) => ({ providerId, providerName, price })), [
      { providerId: second, providerName: choices[1].label, price: { input: '2', output: '8' } },
      { providerId: first, providerName: choices[0].label, price: { input: '1', output: '4' } },
    ]);
    assert.equal(await refused(['models', 'custom', 'remove', '--id', id], 2), 'USAGE');
    const edit = ['models', 'custom', 'edit', '--id', id, '--provider', second, '--revision', listed[1]!.revision, '--body-file'];
    const missingPrice = await file('unprice-custom-member.json', { publicModelId: id, provider: second,
      upstreamModelId: 'invented-replacement-upstream', protocol: 'openai.chat-completions' });
    assert.equal(await refused([...edit, missingPrice], 2), 'USAGE');
    const replacement = await file('replace-custom-member.json', { publicModelId: id, provider: second, upstreamModelId: 'invented-replacement-upstream',
      protocol: 'openai.chat-completions', price: { free: true } });
    const changed = await cli([...edit, replacement]);
    assert.equal(changed.customModel.upstreamModelId, 'invented-replacement-upstream');
    assert.deepEqual((await members()).map((member: any) => [member.provider, member.upstreamModelId, member.listed]),
      [[first, 'invented-first-upstream', false], [second, 'invented-replacement-upstream', false]]);
    assert.equal(await refused(['models', 'custom', 'remove', '--id', id, '--provider', second, '--revision', listed[1]!.revision], 2), 'USAGE');
    assert.deepEqual(await cli(['models', 'custom', 'remove', '--id', id, '--provider', second]), { removed: id, provider: second, preview: null });
    assert.deepEqual((await members()).map((member: any) => member.provider), [first]);
    await cli(['models', 'custom', 'remove', '--id', id]);
  });

  it('creates a provider model without --api when the gateway defaults to Messages alongside Chat', async () => {
    const { env, reply, close } = await stubGateway();
    try {
      const provider = 'synthetic-default';
      const protocol = 'anthropic.messages';
      const publicModelId = 'team/next';
      reply({
        providers: [{ providerId: provider, label: 'Synthetic Default', protocols: ['openai.chat-completions', protocol], defaultProtocol: protocol, workspaceDependent: false }],
        publicModelId, provider, protocol, upstreamModelId: 'next', listed: true,
      });
      const base = ['models', 'custom', 'create', '--provider', provider, '--provider-model', 'next', '--id', publicModelId, '--free', '--json'];
      const created = await invoke(base, env);
      assert.equal(created.code, 0, created.stderr);
      assert.equal(JSON.parse(created.stdout).data.customModel.protocol, protocol);
      const refused = await invoke([...base, '--api', 'chat-completions', '--max-output-tokens', '64'], env);
      assert.equal(refused.code, 2);
      assert.match(refused.stderr, /applies only to a Messages API/u);
    } finally { await close(); }
  });

  it('checks a model from a provider against the provider list before saving, and says what is missing', async () => {
    const { env, requests, reply, close } = await stubGateway();
    try {
      reply({ providers: [
        { providerId: 'synthetic-both', label: 'Synthetic Both', protocols: ['openai.chat-completions', 'anthropic.messages'], workspaceDependent: false },
        { providerId: 'synthetic-off', label: 'Synthetic Off', protocols: [], workspaceDependent: false, unavailableReason: "A custom model can't use Synthetic Off yet: it needs per-account settings." },
      ] });
      const base = ['models', 'custom', 'create', '--provider-model', 'next', '--id', 'team/next', '--free', '--json'];
      for (const [args, hint] of [
        [['--provider', 'synthetic-both'], /Synthetic Both serves more than one API.*--api chat-completions or --api messages/su],
        [['--provider', 'synthetic-both', '--api', 'responses'], /Synthetic Both can't serve a custom model on responses/u],
        [['--provider', 'synthetic-both', '--api', 'chat-completions', '--max-output-tokens', '64'], /applies only to a Messages API/u],
        [['--provider', 'synthetic-off'], /can't use Synthetic Off yet/u],
        [['--provider', 'synthetic-missing'], /No catalogue provider has the id synthetic-missing/u],
      ] as const) {
        const before = requests();
        const refused = await invoke([...base, ...args], env);
        assert.equal(refused.code, 2, refused.stdout);
        assert.match(refused.stderr, hint);
        assert.equal(requests() - before, 1, 'only the provider list is read; nothing is saved');
      }
    } finally { await close(); }
  });

  it('adds a hosted Messages model without an output limit from flags or a file', async () => {
    const choice = ((await cli(['models', 'custom', 'providers'])).providers as any[]).find((entry) =>
      entry.unavailableReason === undefined && entry.protocols.includes('anthropic.messages'));
    assert.ok(choice, 'the fixture needs a provider with a ready Messages API');
    const assertServing = async (modelId: string) => {
      const status = ((await cli(['models', 'custom', 'status'])).customModels as any[]).find((model) => model.publicModelId === modelId);
      assert.equal(status?.status, 'serving', status?.problem?.message);
    };
    const upstreamModelId = 'invented-messages-upstream';
    const protocol = 'anthropic.messages';
    const id = 'synthetic-messages-from-flags';
    const flags = ['--provider', choice.providerId, '--provider-model', upstreamModelId, '--api', 'messages', '--free'];
    const fromFlags = (await cli(['models', 'custom', 'create', ...flags, '--id', id])).customModel;
    assert.deepEqual([fromFlags.publicModelId, fromFlags.protocol, fromFlags.messages, fromFlags.qualification], [id, protocol, undefined, undefined]);
    await assertServing(id);
    await cli(['models', 'custom', 'remove', '--id', id]);

    const fileId = 'synthetic-messages-from-file';
    const body = await file('hosted-messages.json', { publicModelId: fileId, provider: choice.providerId, upstreamModelId, protocol, price: { input: '0', output: '0.000001' } });
    const fromFile = (await cli(['models', 'custom', 'create', '--body-file', body])).customModel;
    assert.deepEqual([fromFile.publicModelId, fromFile.protocol, fromFile.messages, fromFile.qualification], [fileId, protocol, undefined, undefined]);
    await assertServing(fileId);
    await cli(['models', 'custom', 'remove', '--id', fileId]);

    const explicit = (await cli(['models', 'custom', 'create', ...flags, '--id', id, '--max-output-tokens', '512'])).customModel;
    assert.equal(explicit.messages.maxOutputTokens, 512);
    await assertServing(id);
    await cli(['models', 'custom', 'remove', '--id', id]);

    const serverBody = await file('server-messages-without-limit.json', { publicModelId: 'synthetic-server-messages',
      baseUrl: closedOrigin, upstreamModelId, protocol });
    assert.equal(await local(['models', 'custom', 'create', '--body-file', serverBody, '--dry-run']), 'USAGE');
  });

  it('sets, edits and removes a price override by its provider:model id', async () => {
    const [row] = (await read('/control/v1/pricing')).data;
    const id = `${row.provider}:${row.model}`;
    const price = { input: '1.25', output: '3.5' };
    const overrides = async () => (await read('/control/v1/pricing')).overrides;
    const set = await cli(['pricing', 'overrides', 'set', '--provider', row.provider, '--model', row.model,
      '--price-file', await file('price.json', price), '--note', 'synthetic note']);
    assert.deepEqual({ id: set.override.id, free: set.override.free, note: set.override.note }, { id, free: false, note: 'synthetic note' });
    assert.deepEqual((await overrides()).map((entry: any) => [entry.id, entry.price.input, entry.price.output]), [[id, price.input, price.output]]);
    assert.deepEqual((await cli(['pricing', 'list'])).overrides.map((entry: any) => entry.id), [id]);
    assert.equal((await cli(['pricing', 'overrides', 'edit', '--id', id, '--free'])).override.free, true);
    assert.equal((await overrides())[0].free, true);
    assert.deepEqual(await cli(['pricing', 'overrides', 'remove', '--id', id]), { removed: id, preview: null });
    assert.deepEqual(await overrides(), []);
    assert.equal(await local(['pricing', 'overrides', 'edit', '--id', id, '--free', '--price-file', await file('price-again.json', price)]), 'USAGE');
  });

  it('lists calls served with no price and prices them once a price covers them, naming a refusal without the gateway\'s details', async () => {
    const model = { provider: 'synthetic', model: 'unpriced/beta-1' };
    const settled = Date.now() - 3 * 86_400_000;
    await spendStore!.apply(['a', 'b'].map((id) => ({
      settlementId: `cli-unpriced-${id}:1`, kind: 'attempt' as const, admittedAt: settled, settledAt: settled, requestId: `cli-unpriced-${id}`,
      scopes: [{ kind: 'org' as const, id: 'org_default' }], costNanoUsd: 0, pricing: 'unpriced' as const, ...model, usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
    })));
    const listed = await cli(['pricing', 'unpriced', 'list', '--since', '30d']);
    assert.equal(listed.retentionDays, 400);
    assert.deepEqual(listed.models.map((row: any) => [row.provider, row.model, row.calls, row.usage.inputTokens, row.price]), [[model.provider, model.model, 2, 2_000_000, null]],
      'token counts are public, not masked');
    assert.deepEqual((await cli(['pricing', 'unpriced', 'list', '--since', new Date().toISOString()])).models, []);
    assert.equal(await local(['pricing', 'unpriced', 'list', '--since', 'last week']), 'USAGE');
    for (const flags of [[], ['--preview']]) {
      const refused = await invoke(['pricing', 'unpriced', 'price', '--provider', model.provider, '--model', model.model, '--json', ...flags], envFor(MASTER, origin));
      assert.equal(refused.code, 2, refused.stderr);
      assert.match(refused.stderr, /The gateway refused to price these calls\..*No price covers this provider model yet/su);
    }
    const price = await file('unpriced-price.json', { input: '1', output: '2' });
    const set = await cli(['pricing', 'overrides', 'set', '--provider', model.provider, '--model', model.model, '--price-file', price]);
    assert.equal(set.repriced, undefined, 'a price alone prices nothing already made');
    const preview = await cli(['pricing', 'unpriced', 'price', '--provider', model.provider, '--model', model.model, '--preview']);
    assert.deepEqual(preview.priced, { preview: true, calls: 2, estimatedCalls: 0, unpricedCalls: 0, cost: { amount: '4.000000', currency: 'USD' }, workspaceIds: [] });
    const priced = await cli(['pricing', 'unpriced', 'price', '--provider', model.provider, '--model', model.model]);
    assert.deepEqual({ ...priced.priced, preview: undefined }, { ...preview.priced, preview: undefined });
    assert.deepEqual((await cli(['pricing', 'unpriced', 'list'])).models, []);
    await spendStore!.apply([{ settlementId: 'cli-unpriced-c:1', kind: 'attempt', admittedAt: settled, settledAt: settled, requestId: 'cli-unpriced-c',
      scopes: [{ kind: 'org', id: 'org_default' }], costNanoUsd: 0, pricing: 'unpriced', ...model, usage: { inputTokens: 1_000_000, outputTokens: 0 } }]);
    const edited = await cli(['pricing', 'overrides', 'edit', '--id', `${model.provider}:${model.model}`, '--price-file', price, '--apply-to-unpriced']);
    assert.deepEqual([edited.repriced.calls, edited.repriced.cost.amount], [1, '1.000000']);
    await cli(['pricing', 'overrides', 'remove', '--id', `${model.provider}:${model.model}`]);
  });

  it('dry-runs send no request, read no profile and create no files, showing the masked requested change', async () => {
    const [source] = await sources();
    const custom = await file('dry-custom.json', { publicModelId: 'synthetic-maker/dry', baseUrl: `${closedOrigin}/v2`, upstreamModelId: 'synthetic-upstream',
      protocol: 'openai.chat-completions', price: { free: true }, credential: { custody: 'AA_OPERATOR_KEY_DRY' } });
    const before = writes;
    const cases: [readonly string[], string, string, unknown][] = [
      [['models', 'providers', 'disable', '--id', source.groupId], 'PATCH', `/control/compiled/groups/${encodeURIComponent(source.groupId)}`, { enabled: false }],
      [['models', 'aliases', 'set', '--client-dialect', source.clientDialectId, '--address', 'synthetic-dry', '--router', 'synthetic-team'], 'PATCH',
        '/control/compiled/addresses', { changes: [{ clientDialectId: source.clientDialectId, address: 'synthetic-dry', entry: { target: { modelGroupId: 'synthetic-team' }, replaces: null } }] }],
      [['pricing', 'overrides', 'edit', '--id', 'synthetic:model/one', '--free', '--note', 'dry'], 'PATCH',
        '/control/v1/pricing/overrides/synthetic%3Amodel%2Fone', { free: true, note: 'dry' }],
      [['pricing', 'overrides', 'set', '--provider', 'synthetic', '--model', '..', '--free'], 'POST', '/control/v1/pricing/overrides',
        { provider: 'synthetic', model: '..', free: true }],
      [['models', 'aliases', 'remove', '--client-dialect', source.clientDialectId, '--address', '.'], 'PATCH', '/control/compiled/addresses',
        { changes: [{ clientDialectId: source.clientDialectId, address: '.', entry: null }] }],
      [['models', 'custom', 'create', '--body-file', custom], 'POST', '/control/compiled/custom-models',
        { publicModelId: 'synthetic-maker/dry', baseUrl: `${closedOrigin}/v2`, upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions', price: { free: true }, upstreamAuth: 'custody' }],
      [['models', 'routers', 'strategies', 'set', '--id', 'synthetic-dry', '--body-file', await file('dry-strategy.json', { sortKeys: 1 })], 'PUT',
        '/control/compiled/model-group-strategies/synthetic-dry', { sortKeys: '█' }],
    ];
    for (const [args, method, path, body] of cases) {
      for (const token of [undefined, MASTER]) {
        const result = await invoke([...args, '--dry-run', '--json'], { ...envFor(token, closedOrigin), XDG_CONFIG_HOME: '/unavailable/profile' });
        secretFree(result);
        assert.equal(result.code, 0, result.stderr);
        const { preview } = JSON.parse(result.stdout).data;
        assert.deepEqual({ applied: preview.applied, authoritative: preview.authoritative, method: preview.request.method, path: preview.request.path, body: preview.request.body },
          { applied: false, authoritative: false, method, path, body });
        assert.doesNotMatch(result.stdout, /AA_OPERATOR_KEY_DRY/u);
      }
    }
    const changes = { changes: [{ kind: 'group', id: source.groupId, enabled: false, expected: { enabled: true, listed: true } }] };
    const piped = await bin(['models', 'toggle', '--body-file=-', '--dry-run', '--json'], envFor(undefined, closedOrigin), JSON.stringify(changes));
    assert.equal(piped.code, 0, piped.stderr); assert.deepEqual(JSON.parse(piped.stdout).data.preview.request.body, changes);
    assert.equal(writes, before); assert.deepEqual(await readdir(home), []);
  });
  it('fails closed on malformed or unmaskable replies without printing them', async () => {
    const { env, reply: set, requests, close } = await stubGateway();
    let deep: unknown = 'sentinel-stub-body';
    for (let depth = 0; depth < 40; depth++) deep = { nested: deep };
    try {
      for (const [args, body, exit, code] of [
        [['models', 'aliases', 'list'], { sources: 'sentinel-stub-body' }, 7, 'INVALID_RESPONSE'],
        [['models', 'aliases', 'list'], { ...VIEW, intent: { ...VIEW.intent, extra: deep } }, 7, 'OUTPUT_MASK_LIMIT'],
        [['pricing', 'overrides', 'remove', '--id', 'synthetic:model'], { object: 'sentinel-stub-body' }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
        [['pricing', 'overrides', 'edit', '--id', 'synthetic:model', '--free'], { ...OVERRIDE, extra: deep }, 1, 'OUTPUT_MASK_LIMIT'],
        // Two credential-shaped names mask to the same key: a collision fails closed.
        [['models', 'aliases', 'list'], { ...VIEW, intent: { ...VIEW.intent, [COLLIDING[0]]: 1, [COLLIDING[1]]: 2 } }, 7, 'OUTPUT_MASK_LIMIT'],
        [['models', 'providers', 'disable', '--id', 'synthetic-group'], { ...SOURCE_GROUP, [COLLIDING[0]]: 1, [COLLIDING[1]]: 2 }, 1, 'OUTPUT_MASK_LIMIT'],
      ] as const) {
        set(body);
        const result = await bin([...args, '--json'], env);
        secretFree(result);
        assert.equal(result.code, exit, result.stderr); assert.equal(result.stdout, '');
        const { error } = JSON.parse(result.stderr);
        assert.equal(error.code, code);
        // An accepted write that cannot be masked says it was applied.
        if (exit === 1 && code === 'OUTPUT_MASK_LIMIT') { assert.match(error.hint, /applied/u); assert.match(error.fix, /Inspect gateway state before repeating/u); }
        assert.doesNotMatch(result.stderr, /sentinel-stub-body/u);
        for (const name of COLLIDING) assert.ok(!result.stderr.includes(name));
      }
      // A request the masker cannot finish is refused before it is sent, and its dry-run before anything is read or created.
      const before = requests();
      const unmaskable = await file('unmaskable-model-group.json', { members: [deep] });
      for (const extra of [[], ['--dry-run']]) {
        const result = await bin(['models', 'routers', 'set', '--id', 'synthetic-team', '--body-file', unmaskable, ...extra, '--json'], env);
        secretFree(result);
        assert.equal(requests(), before, 'an unmaskable request was sent');
        assert.equal(result.code, 7, result.stderr); assert.equal(result.stdout, '');
        assert.equal(JSON.parse(result.stderr).error.code, 'OUTPUT_MASK_LIMIT');
      }
      assert.deepEqual(await readdir(home), []);
      // Structured values under credential-like names are masked whole, not refused.
      set({ schema: 'compiled-admin-capabilities.v1', addresses: true, modelGroups: true, customModels: true, failureClasses: [], clientDialects: [DIALECT],
        modelGroupStrategies: [], customModelPolicy: { allowPrivateNetworkOrigins: true, credentialSources: ['environment', 'custody'], credentialPrefix: 'AA_OPERATOR_KEY_' } });
      const capabilities = await bin(['admin', 'capabilities', '--json'], env);
      assert.equal(capabilities.code, 0, capabilities.stderr);
      assert.deepEqual(JSON.parse(capabilities.stdout).data.capabilities.customModelPolicy,
        { allowPrivateNetworkOrigins: true, credentialSources: '█', credentialPrefix: '█' });
    } finally { await close(); }
  });

  it('accepts documented records and rejects malformed ones', async () => {
    const { env, reply: set, close } = await stubGateway();
    const model = { object: 'catalogue_model', id: 'synthetic-model', clientDialects: [DIALECT], kind: 'group' };
    const group = { groupId: 'synthetic-group', clientDialectId: DIALECT, publicModelId: 'synthetic-model', addressable: true,
      enabled: true, listed: true, available: false, deploymentIds: ['synthetic-deployment'] };
    const groups = { object: 'list', dialect_bindings_digest: 'synthetic-digest', data: [group], unreviewed: [{ ...group, trust: 'unreviewed' }],
      model_groups: [{ modelGroupId: 'synthetic-team', publicModelId: 'synthetic-team', enabled: true, listed: true,
        clientDialects: [{ clientDialectId: DIALECT, available: true, candidates: [{ modelId: 'synthetic-model', groupId: 'synthetic-group', available: false }] }] }] };
    const badCandidate = { ...groups, model_groups: [{ ...groups.model_groups[0]!, clientDialects: [{ clientDialectId: DIALECT, available: true, candidates: [{}] }] }] };
    const view = { ...VIEW, problems: ['synthetic problem'],
      sources: [{ groupId: 'synthetic-group', publicModelId: 'synthetic-model', clientDialectId: DIALECT, enabled: true, listed: true }],
      addresses: [{ clientDialectId: DIALECT, address: 'synthetic-model', groupId: 'synthetic-group', reviewedHolder: 'synthetic-group', sourceGroupId: 'synthetic-group', origin: 'reviewed' }],
      modelGroups: [{ modelGroupId: 'synthetic-team', origin: 'operator', enabled: true, listed: true, addresses: [] }],
      serving: { memberOnly: [{ groupId: 'synthetic-group', clientDialectId: DIALECT, usedBy: ['synthetic-team'] }], unaddressed: [] } };
    const why = { strategy: { source: 'operator', id: 'synthetic-strategy', digest: 'synthetic-digest' },
      members: [{ model: 'synthetic-model', outcome: 'ranked', position: 0, metrics: {} }, { model: 'synthetic-other', outcome: 'excluded', rule: 'synthetic-rule', reason: 'filter' }] };
    const explained = { id: 'synthetic-team', available: true, explanation: why };
    const strategies = { language: 'strategy-tree.v1', fields: [{ name: 'synthetic', type: 'number', minimum: 0, maximum: 1 }], comparisons: [], sortFields: [], metrics: [],
      sortDirections: [], limits: {}, facts: {}, maximumNativeAttempts: 2, definitions: [{ id: 'synthetic-strategy', errors: [], modelGroups: [explained] },
        { id: 'synthetic-broken', errors: [{ path: '', code: 'synthetic', message: 'synthetic' }], modelGroups: [] }] };
    const badWhys = [{ members: [null] }, { members: [{ model: 'synthetic-model', outcome: 'synthetic' }] }, { ...why, strategy: { source: 'operator', id: 'synthetic-strategy' } }];
    const pricing = { object: 'pricing', catalogueRevision: 'synthetic-revision', coverage: { deployments: 1, priced: 1, unpriced: [] }, month: { windowStart: null, calls: 0, unpricedCalls: 0, estimatedCalls: 0 },
      data: [{ deploymentId: 'synthetic-deployment', provider: 'synthetic', model: 'model', source: 'catalogue', version: null, price: OVERRIDE.price,
        free: false, catalogue: null, override: OVERRIDE }],
      models: [{ id: 'synthetic-model', kind: 'group', deploymentIds: ['synthetic-deployment'] }], overrides: [OVERRIDE] };
    // Every optional price field set; prices stay the strings the gateway sent.
    const rates = { input: '1', output: '2', cachedInput: '0.5', cacheWrite: '1.25', cacheWriteLong: '2', reasoningOutput: '3' };
    const card = { ...rates, tiers: [{ ...rates, aboveInputTokens: 1000 }], toolCalls: { synthetic_tool: '0.01' } };
    const full = { ...OVERRIDE, price: card };
    const nulls = { input: '1', output: '2', cachedInput: null, cacheWrite: '1.25', cacheWriteLong: null };
    const listed = { price: { ...nulls, tiers: [{ ...nulls, aboveInputTokens: 1000 }], toolCalls: { synthetic_tool: '0.01' } },
      sources: { rates: { kind: 'capture', capturedAt: '2026-01-01' } } };
    const priced = { ...pricing, data: [{ ...pricing.data[0]!, price: card, catalogue: listed, override: full }], overrides: [full] };
    const row = (fields: object) => ({ ...priced, data: [{ ...priced.data[0]!, ...fields }] });
    const badCards = [{ input: 42, output: false }, { input: '1' }, {}, { ...card, tiers: [rates] }, { ...card, tiers: [{ ...rates, aboveInputTokens: '1000' }] },
      { ...card, toolCalls: { synthetic_tool: 0.01 } }, { ...card, toolCalls: [] }, { ...card, cachedInput: null }];
    const capabilities = { schema: 'compiled-admin-capabilities.v1', addresses: true, modelGroups: true, customModels: false, failureClasses: [], clientDialects: [DIALECT],
      modelGroupStrategies: [{ id: 'synthetic-strategy', version: '1', needsMetadata: false, needsRankingVariant: false, maximumNativeAttempts: 2 }] };
    // The gateway sends both per-task facts on every variant, null when unpublished.
    const previewed = { members: [{ modelId: 'synthetic-model', rankingVariants: [
      { variantId: 'synthetic-high', intelligenceIndex: { value: 50, estimated: false }, costPerTask: { usd: '0.0375' }, timePerTask: null },
      { variantId: 'synthetic-low', intelligenceIndex: null, costPerTask: null, timePerTask: { seconds: 41.5 } },
      { variantId: 'synthetic-off', intelligenceIndex: null, costPerTask: null, timePerTask: null }] }], explanation: why };
    const body = await file('stub-model-group.json', {});
    const declarationReason = 'protocol must name Chat Completions, Responses or Messages';
    const invalid = { publicModelId: 'synthetic-invalid', entryIndex: 0, entryRevision: 'synthetic-revision',
      problem: { code: 'invalid_declaration', declarationReason,
        message: `stored declaration is invalid: ${declarationReason}; remove it, then declare it again with a protocol` } };
    const cases: [readonly string[], readonly [unknown, ...unknown[]]][] = [
      [['models', 'list'], [{ object: 'list', data: [model] }, { object: 'list', data: [{ ...model, clientDialects: [42] }] },
        { object: 'list', data: [{ object: model.object, id: model.id, clientDialects: model.clientDialects }] }]],
      [['models', 'providers', 'list'], [groups, { ...groups, data: [null] }, badCandidate]],
      [['models', 'aliases', 'list'], [view, { ...view, sources: [null] }, { ...view, addresses: [123] }, { ...view, problems: [false] },
        { ...view, intent: {} }, { ...view, serving: {} }]],
      [['models', 'custom', 'status'], [{ customModels: [{ publicModelId: 'synthetic-model', status: 'disabled', qualification: { status: 'failed', failure: 'upstream_auth', failedCheck: 'history' } }] },
        { customModels: [null] }, { customModels: [{ publicModelId: 'synthetic-model', status: 'disabled', qualification: { status: 'failed', failure: 'untrusted-prose' } }] }]],
      [['models', 'custom', 'list'], [{ customModels: [invalid] },
        { customModels: [null] }, { customModels: [{ publicModelId: 'synthetic-invalid', problem: {} }] }]],
      [['models', 'routers', 'strategies', 'list'], [strategies, { ...strategies, definitions: [null] }, { ...strategies, language: 'synthetic' }, { ...strategies, fields: [{}] },
        { ...strategies, definitions: [{ id: 'synthetic-broken', errors: [null], modelGroups: [] }] },
        { ...strategies, definitions: [{ id: 'synthetic-broken', errors: [{}], modelGroups: [] }] }]],
      [['models', 'routers', 'strategies', 'explain', '--id', 'synthetic-strategy'], [[explained], [null], ...badWhys.map((bad) => [{ ...explained, explanation: bad }])]],
      [['pricing', 'list'], [pricing, { ...pricing, catalogueRevision: 1 }, { ...pricing, month: 'synthetic' }, { ...pricing, coverage: {} },
        { ...pricing, data: [null] }, { ...pricing, models: [1] }, { ...pricing, overrides: [null] }]],
      [['admin', 'capabilities'], [capabilities, { ...capabilities, modelGroupStrategies: [null] }]],
      [['models', 'routers', 'preview', '--body-file', body], [previewed, { ...previewed, members: [null] }, ...badWhys.map((bad) => ({ ...previewed, explanation: bad })),
        { ...previewed, members: [{ modelId: 'synthetic-model', rankingVariants: [{ variantId: 'synthetic-high', intelligenceIndex: { value: '50', estimated: false }, costPerTask: null, timePerTask: null }] }] }]],
      [['models', 'providers', 'enable', '--id', 'synthetic-group'], [SOURCE_GROUP, { groupId: 'synthetic-group' }]],
      [['pricing', 'list'], [priced, ...badCards.flatMap((bad) => [{ ...priced, overrides: [{ ...full, price: bad }] }, row({ price: bad })]),
        row({ catalogue: { ...listed, price: { ...listed.price, tiers: undefined } } }), row({ catalogue: { ...listed, price: { ...listed.price, cachedInput: 1 } } }),
        row({ catalogue: { ...listed, sources: {} } }), { ...priced, month: { ...priced.month, calls: 'not-a-number' } }, { ...priced, month: { windowStart: null } },
        { ...priced, month: null }]],
      // A list price read from the provider's page cites the page instead of a capture day.
      [['pricing', 'list'], [row({ catalogue: { ...listed, sources: { rates: { kind: 'reviewed', documentation: 'https://synthetic.example.test/pricing', retrievedAt: '2026-01-01' } } } }),
        row({ catalogue: { ...listed, sources: { rates: { kind: 'reviewed', retrievedAt: '2026-01-01' } } } }),
        row({ catalogue: { ...listed, sources: { rates: { kind: 'synthetic', capturedAt: '2026-01-01' } } } })]],
      [['pricing', 'overrides', 'edit', '--id', 'synthetic:model', '--free'], [OVERRIDE, { object: 'price_override', id: 'synthetic:model' }, { ...OVERRIDE, id: 'synthetic:other' }]],
      [['pricing', 'overrides', 'edit', '--id', 'synthetic:model', '--free'], [full, ...badCards.map((bad) => ({ ...OVERRIDE, price: bad }))]],
      // Replies may add declaration fields; the projection drops them.
      [['models', 'custom', 'list'], [{ customModels: [{ publicModelId: 'synthetic-model', baseUrl: 'https://synthetic.example.test', upstreamModelId: 'synthetic-upstream',
        protocol: 'openai.chat-completions', listed: true, credential: { environment: 'AA_OPERATOR_KEY_SYNTHETIC' }, addedField: 'synthetic-added-field' }] }, { customModels: [null] }]],
      [['models', 'aliases', 'set', '--client-dialect', DIALECT, '--address', 'synthetic-model', '--group', 'synthetic-group'], [view, { ...view, sources: [null] }]],
    ];
    const wrong: string[] = [];
    try {
      for (const [args, [valid, ...malformed]] of cases) {
        const write = args.slice(0, 3).some((word) => ['enable', 'edit', 'set'].includes(word));
        for (const [index, reply] of [valid, ...malformed].entries()) {
          set(reply);
          const result = await invoke([...args, '--json'], env);
          secretFree(result);
          const expected = index === 0 ? { code: 0, error: undefined }
            : { code: write ? 1 : 7, error: write ? 'CHANGE_APPLIED_RESPONSE_INVALID' : 'INVALID_RESPONSE' };
          const error = result.code === 0 ? undefined : JSON.parse(result.stderr).error.code;
          if (result.code !== expected.code || error !== expected.error || (index > 0 && result.stdout !== '') || result.stdout.includes('synthetic-added-field')) wrong.push(`${args.slice(0, 3).join(' ')} reply ${index}: exit ${result.code}`);
        }
      }
      set({ customModels: [invalid] });
      for (const output of [[], ['--json']]) {
        const result = await invoke(['models', 'custom', 'list', ...output], env);
        assert.equal(result.code, 0, result.stderr);
        assert.ok(result.stdout.includes(declarationReason), 'the safe declaration reason remains visible');
        assert.ok(result.stdout.includes('remove it, then declare it again with a protocol'), 'recovery does not recommend an impossible replacement');
        secretFree(result);
      }
      const failures = ['missing_credential', 'upstream_auth', 'upstream_not_found', 'upstream_rate_limited', 'upstream_error', 'timeout', 'protocol_mismatch', 'cap_exceeded', 'cancelled', 'stale', 'incompatible', 'interrupted'];
      const checks = ['history', 'streaming', 'function_call', 'function_result'];
      set({ customModels: failures.flatMap((failure) => checks.map((failedCheck) => ({ publicModelId: `synthetic-${failure}-${failedCheck}`, status: 'disabled', qualification: { status: 'failed', failure, failedCheck } }))) });
      for (const output of [[], ['--json']]) {
        const result = await invoke(['models', 'custom', 'status', ...output], env);
        assert.equal(result.code, 0, result.stderr);
        for (const code of [...failures, ...checks, 'failed', 'disabled']) assert.ok(result.stdout.includes(code), `status shows ${code}`);
        secretFree(result);
      }
      // A preview is never saved: an unreadable reply is a failed read, not an applied change.
      set('synthetic non-JSON reply', 'text/plain');
      for (const args of [['models', 'aliases', 'preview', '--client-dialect', DIALECT, '--address', 'synthetic-model', '--restore'], ['models', 'routers', 'preview', '--body-file', body]]) {
        const result = await invoke([...args, '--json'], env);
        if (result.code !== 7 || JSON.parse(result.stderr).error.code !== 'INVALID_RESPONSE' || result.stdout !== '') wrong.push(`${args.join(' ')} non-JSON: exit ${result.code}`);
      }
    } finally { await close(); }
    assert.deepEqual(wrong, []);
  });

  it('reports a preview server error as a failed read, and a publication write server error as an unknown outcome', async () => {
    const { env, reply: set, requests, close } = await stubGateway();
    set({ error: { code: 'synthetic-server-error' } }, 'application/json', 500);
    const body = await file('server-error-model-group.json', {});
    try {
      for (const [args, write] of [[['models', 'aliases', 'preview', '--client-dialect', DIALECT, '--address', 'synthetic-model', '--restore'], false],
        [['models', 'routers', 'preview', '--body-file', body], false], [['models', 'providers', 'enable', '--id', SOURCE_GROUP.groupId], true]] as const) {
        const result = await bin([...args, '--json'], env);
        secretFree(result);
        assert.equal(result.code, 7, result.stderr); assert.equal(result.stdout, '');
        const { error } = JSON.parse(result.stderr);
        assert.equal(error.code, 'GATEWAY_UNAVAILABLE');
        if (write) assert.match(error.fix, /write outcome may be unknown/u); else assert.doesNotMatch(error.fix, /write outcome/u);
      }
      assert.equal(requests(), 3);
    } finally { await close(); }
  });


  it('accepts fields a custom-model create reply adds, without printing them', async () => {
    const { env, reply: set, close } = await stubGateway();
    const declared = { publicModelId: 'synthetic/created', baseUrl: 'https://synthetic.example.test/v1', upstreamModelId: 'synthetic-upstream',
      protocol: 'openai.chat-completions', price: { free: true }, listed: true, credential: { environment: 'AA_OPERATOR_KEY_SYNTHETIC' } };
    try {
      set({ ...declared, addedField: 'synthetic-added-field' });
      const result = await bin(['models', 'custom', 'create', '--body-file', await file('created-model.json', declared), '--json'], env);
      assert.equal(result.code, 0, result.stderr); assert.ok(!result.stdout.includes('synthetic-added-field'));
      assert.deepEqual(JSON.parse(result.stdout).data, { customModel: { publicModelId: declared.publicModelId, baseUrl: declared.baseUrl,
        upstreamModelId: declared.upstreamModelId, protocol: declared.protocol, price: declared.price, listed: true, upstreamAuth: 'environment' }, preview: null });
    } finally { await close(); }
  });

  describe('masks echoes of secrets from dropped response fields and from the request', () => {
    let stub: Awaited<ReturnType<typeof stubGateway>>;
    beforeAll(async () => { stub = await stubGateway(); });
    afterAll(async () => { await stub.close(); });
    const requests = () => stub.requests();
    const ALIAS = 'synthetic-alias-sentinel'; const SHORT = 'abc12'; const SENT = 'synthetic-request-sentinel';
    const OTHER = 'synthetic-other-provider-secret-12345';
    const masked = async (args: readonly string[], body: unknown, absent: string): Promise<any> => {
      stub.reply(body);
      const result = await bin(args.some((arg) => arg.startsWith('--json')) ? args : [...args, '--json'], stub.env);
      secretFree(result);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(!(result.stdout + result.stderr).includes(absent), 'an aliased secret was displayed');
      return JSON.parse(result.stdout);
    };
    const operator = { modelGroupId: ALIAS, origin: 'operator', enabled: true, listed: true, addresses: [] };
    const source = { groupId: 'synthetic-group', publicModelId: 'synthetic-model', clientDialectId: DIALECT, enabled: true, listed: true, secret: ALIAS };
    it('a secret-named field the projection drops', async () => {
      assert.deepEqual((await masked(['models', 'aliases', 'list'], { ...VIEW, token: ALIAS, problems: [ALIAS] }, ALIAS)).data.problems, ['█']);
      assert.equal((await masked(['models', 'routers', 'list'], { ...VIEW, sources: [source], modelGroups: [operator] }, ALIAS)).data.routers[0].modelGroupId, '█');
      const models = { object: 'list', apiKey: OTHER, data: [{ object: 'catalogue_model', id: OTHER, clientDialects: [], kind: 'group' }] };
      assert.equal((await masked(['models', 'list', '--json=models'], models, OTHER)).data.models[0].id, '█');
      assert.equal((await masked(['models', 'list', '--json', '--jq', '.data.models'], models, OTHER))[0].id, '█');
    });
    it('the caller bearer in a reply', async () => {
      assert.deepEqual((await masked(['models', 'aliases', 'list'], { ...VIEW, problems: [MASTER, `see ${MASTER} here`] }, MASTER)).data.problems, ['█', '█']);
      // Gateway-chosen names are masked too, such as the Group ids keying saved edits.
      const keyed = await masked(['models', 'aliases', 'list'], { ...VIEW, intent: { sourceEdits: { [`see-${MASTER}`]: { listed: false } }, addresses: {} } }, MASTER);
      assert.deepEqual(keyed.data.intent.sourceEdits, { '█': { listed: false } });
    });
    it('a short request secret in a dry-run preview', async () => {
      const before = requests();
      const short = await file('short-alias.json', { password: SHORT, note: SHORT });
      const planned = await masked(['models', 'routers', 'set', '--id', 'synthetic-team', '--body-file', short, '--dry-run'], VIEW, SHORT);
      assert.equal(planned.data.preview.request.body.note, '█'); assert.equal(requests(), before);
    });
    it('a request secret echoed by a write response', async () => {
      const before = requests();
      const echoed = await file('request-alias.json', { secretNote: SENT });
      const put = await masked(['models', 'routers', 'set', '--id', 'synthetic-team', '--body-file', echoed], { ...VIEW, problems: [SENT] }, SENT);
      assert.deepEqual(put.data.view.problems, ['█']); assert.equal(requests(), before + 1);
    });
    it('a short request secret echoed by a write response', async () => {
      const before = requests();
      const short = await file('short-sent-alias.json', { password: SHORT });
      const put = await masked(['models', 'routers', 'set', '--id', 'synthetic-team', '--body-file', short], { ...VIEW, problems: [SHORT] }, SHORT);
      assert.deepEqual(put.data.view.problems, ['█']); assert.equal(requests(), before + 1);
    });
  });
});

describe('a publication write on the installed production authority', () => {
  let production: StandaloneServer;
  let productionOrigin: string;
  let saved = 0;
  const groups = async () => (await (await fetch(`${productionOrigin}/control/v1/catalogue/groups`, { headers: { authorization: `Bearer ${MASTER}` } })).json());
  beforeAll(async () => {
    const authority = createInstalledCompiledGatewayAuthority();
    production = await boot(authority, testEnv({ ...testProviderEnv(authority), TOKEDEX_OBSERVABILITY: '0' }), () => { saved++; });
    productionOrigin = `http://127.0.0.1:${production.port}`;
  });
  afterAll(async () => { await production.close(); });

  it('lists and shows provider configurations from the full production inventory', async () => {
    const inventory = await groups();
    const listed = await invoke(['models', 'providers', 'list', '--json'], envFor(MASTER, productionOrigin));
    secretFree(listed);
    assert.equal(listed.code, 0, listed.stderr);
    const providers = JSON.parse(listed.stdout).data.providers as any[];
    assert.deepEqual(providers.map((row) => row.groupId), inventory.data.map((row: any) => row.groupId));

    const target = providers.find((row) => row.enabled && row.deploymentIds.length > 0);
    assert.ok(target, 'the production catalogue has an enabled Group with a deployment');
    const shown = await invoke(['models', 'providers', 'show', '--id', target.groupId, '--json'], envFor(MASTER, productionOrigin));
    secretFree(shown);
    assert.equal(shown.code, 0, shown.stderr);
    const provider = JSON.parse(shown.stdout).data.provider;
    assert.equal(provider.groupId, target.groupId);
    const providerIds = new Map<string, string>(inventory.deployments.map((row: any) => [row.deploymentId, row.providerId]));
    assert.deepEqual(provider.order.map((row: any) => row.providerId), [...new Set(target.deploymentIds.map((id: string) => providerIds.get(id)))]);
  });

  it('disables and re-enables a Group through the CLI within the publication deadline', async ({ annotate }) => {
    const inventory = await groups();
    // A Group no ModelGroup lists as a candidate, so disabling it strands nothing.
    const candidates = new Set(inventory.model_groups.flatMap((entry: any) => entry.clientDialects.flatMap((dialect: any) => dialect.candidates.map((candidate: any) => candidate.groupId))));
    const target = inventory.data.find((row: any) => row.enabled && row.addressable && !candidates.has(row.groupId));
    assert.ok(target, 'the production catalogue has an enabled Group outside every ModelGroup');
    for (const action of ['disable', 'enable']) {
      const before = saved; const started = Date.now();
      const result = await bin(['models', 'providers', action, '--id', target.groupId, '--json'], envFor(MASTER, productionOrigin));
      await annotate(`models providers ${action}: ${Date.now() - started} ms`);
      secretFree(result);
      assert.equal(result.code, 0, result.stderr);
      assert.equal((await groups()).data.find((row: any) => row.groupId === target.groupId).enabled, action === 'enable');
      assert.equal(saved, before + 1);
    }
  });
});

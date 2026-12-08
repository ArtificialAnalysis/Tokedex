import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { PLANE_ENV, accessHarness, issueSession, mintManagementKey, sessionHeaders, signIn } from '../../gateway/src/access/control-plane.fixtures.js';
import type { AccessHarness } from '../../gateway/src/access/control-plane.fixtures.js';
import { OIDC_TEST_KIND } from '../../gateway/src/access/identity/oidc/provision.js';
import { ROUTE_TABLE } from '../../gateway/src/access/route-table.js';
import { run } from './main.js';
import { walkCommands } from './schema.js';

type Result = { code: number | null; stdout: string; stderr: string };
type Body = Record<string, unknown>;

const bearer = 'synthetic-cli-identity-bearer';

async function binary(args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<Result> {
  const child = spawn(process.execPath, [new URL('../bin.mjs', import.meta.url).pathname, ...args], {
    env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000,
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const code = await new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  return { code, stdout, stderr };
}

async function invoke(args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<Result> {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}

function errorCode(result: Result): string {
  assert.equal(result.stdout, '');
  return String((JSON.parse(result.stderr) as { error: { code: string } }).error.code);
}
const dataOf = (result: Result) => (JSON.parse(result.stdout) as { data: Body }).data;

async function listen(server: Server): Promise<{ origin: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { origin: `http://127.0.0.1:${address.port}`,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); } };
}

/** Answers every request with the configured status and JSON body, recording what it received. */
async function stubGateway() {
  const received: { method: string; path: string; body: unknown }[] = [];
  let status = 200; let reply: unknown = {};
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
      const text = Buffer.concat(chunks).toString('utf8');
      received.push({ method: request.method ?? '', path: request.url ?? '', body: text === '' ? null : JSON.parse(text) as unknown });
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply));
    })();
  });
  return { ...await listen(server), received, reply: (code: number, body: unknown) => { status = code; reply = body; } };
}

const sliceRoots = ['sso-providers', 'identity-settings'];
const slice = [...walkCommands()].filter(({ path, node }) => sliceRoots.includes(path[0]!) && node.operation !== null);
const sliceRows = ROUTE_TABLE.filter((row) => /^\/control\/v1\/(?:sso-providers|identity-settings)(?:\/|$)/u.test(row.pattern));
// The route guard admits bearers, but the handler answers only the session that ran the test.
const sessionOnly = slice.filter(({ node }) => node.operation?.availability === 'session-only');
const argsOf = ({ node, path }: (typeof slice)[number]) => [...path, ...node.options.filter((option) => option.required).flatMap((option) => [`--${option.name}`, 'synthetic-public-id'])];



/** Counts every request and answers none usefully: anything reaching it is a failure of the caller. */
async function countingServer() {
  let count = 0;
  const server = createServer((request, response) => { count += 1; request.resume(); response.writeHead(500); response.end(); });
  return { ...await listen(server), requests: () => count };
}

describe('dashboard-only identity commands and check dry-runs have no effect', () => {
  let server: Awaited<ReturnType<typeof countingServer>>;
  let config: string;
  beforeAll(async () => {
    server = await countingServer();
    config = await mkdtemp(join(tmpdir(), 'cli-identity-session-'));
  });
  afterAll(async () => {
    await server.close();
    await rm(config, { recursive: true, force: true });
  });

  it('every session-only command exits 7 SESSION_REQUIRED with no request, file or token echo, dry-run and jq included', async () => {
    assert.equal(sessionOnly.length, 4);
    const env = { TOKEDEX_TOKEN: bearer, HOME: config, XDG_CONFIG_HOME: config };
    for (const command of sessionOnly) {
      for (const flags of [[], ['--dry-run'], ['--json'], ['--dry-run', '--json'], ['--json', '--jq', 'INVALID_FILTER(']]) {
        const result = await binary([...argsOf(command), '--host', server.origin, ...flags], env);
        assert.equal(result.code, 7, `${command.path.join(' ')} ${flags.join(' ')}: ${result.stderr}`);
        assert.equal(errorCode(result), 'SESSION_REQUIRED');
        assert.match(result.stderr, /No request was sent/u);
        assert.doesNotMatch(result.stderr, new RegExp(`${bearer}|synthetic-public-id`, 'u'));
      }
    }
    assert.equal(server.requests(), 0);
    assert.deepEqual(await readdir(config), []);
  });

  it('never opens custody: an unsafe profile root that a bearer read trips over is never read by session-only commands or a check dry-run', async () => {
    const unsafe = join(config, 'unsafe');
    await mkdir(join(unsafe, 'tokedex'), { recursive: true });
    await chmod(join(unsafe, 'tokedex'), 0o777);
    try {
      for (const root of [unsafe, join(config, 'missing-root')]) {
        const env = { TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: root };
        // Control: a bearer read with the same environment opens custody and fails on it.
        const control = await binary(['identity-settings', 'show', '--json'], env);
        assert.equal(control.code, 1, control.stderr);
        assert.match(errorCode(control), /^PROFILE_/u);
        for (const command of sessionOnly) {
          const result = await binary([...argsOf(command), '--json'], env);
          assert.equal(result.code, 7, `${command.path.join(' ')}: ${result.stderr}`);
          assert.equal(errorCode(result), 'SESSION_REQUIRED');
        }
        const dry = await binary(['sso-providers', 'check', '--id', 'synthetic-corp', '--dry-run', '--json'], env);
        assert.equal(dry.code, 0, dry.stderr);
        assert.deepEqual((dataOf(dry).preview as Body).request, { action: 'check-sso-provider', id: 'synthetic-corp', profile: 'default', origin: server.origin });
      }
      assert.equal(server.requests(), 0);
      assert.deepEqual(await readdir(join(unsafe, 'tokedex')), []);
    } finally { await rm(unsafe, { recursive: true, force: true }); }
  });


  it('refuses bad ids, credential material, field selections and jq filters before any request', async () => {
    const env = { TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: config };
    for (const id of ['../escape', 'tokedex_mk_SYNTHETICONLY', 'with space', '', '-leading', 'x'.repeat(129)]) {
      for (const flags of [[], ['--dry-run']]) {
        const result = await binary(['sso-providers', 'check', `--id=${id}`, ...flags, '--json'], env);
        assert.equal(result.code, 2, `${id}: ${result.stderr}`); assert.equal(errorCode(result), 'USAGE');
      }
    }
    // The bearer itself is refused as an id once the connection is known.
    const echoed = await binary(['sso-providers', 'check', '--id', bearer, '--json'], env);
    assert.equal(echoed.code, 2, echoed.stderr); assert.equal(errorCode(echoed), 'USAGE');
    for (const args of [['sso-providers', 'list', '--json=bogus'], ['identity-settings', 'show', '--json=passwordLogin'],
      ['sso-providers', 'check', '--id', 'synthetic-corp', '--json=bogus']]) {
      const result = await binary(args, env);
      assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`); assert.equal(errorCode(result), 'USAGE');
    }
    // check is a non-read: jq is preflighted before dispatch, both for a bad filter and a missing jq.
    const bad = await binary(['sso-providers', 'check', '--id', 'synthetic-corp', '--json', '--jq', 'INVALID_FILTER('], env);
    assert.equal(bad.code, 2, bad.stderr); assert.match(bad.stderr, /jq rejected the filter/u);
    const missing = await binary(['sso-providers', 'check', '--id', 'synthetic-corp', '--json', '--jq', '.'], { ...env, PATH: config });
    assert.equal(missing.code, 7, missing.stderr); assert.equal(errorCode(missing), 'JQ_UNAVAILABLE');
    assert.equal(server.requests(), 0);
    // Control: a read is not preflighted, so the same missing jq is only met after its GET.
    const read = await binary(['identity-settings', 'show', '--json', '--jq', '.'], { ...env, PATH: config });
    assert.equal(read.code, 7, read.stderr);
    assert.equal(server.requests(), 1);
    assert.deepEqual(await readdir(config), []);
  });
});

describe('identity replies are validated, masked and fail closed', () => {
  let stub: Awaited<ReturnType<typeof stubGateway>>;
  let config: string;
  const credential = 'tokedex_ik_SYNTHETIC_IDENTITY_NOT_A_CREDENTIAL';
  const droppedSecret = 'synthetic-dropped-client-secret';
  const structuredSecret = 'synthetic-structured-secret-value';
  const encodedBearer = bearer.replaceAll('e', '%65');
  const leaks = new RegExp(`${bearer}|${encodedBearer}|SYNTHETIC_IDENTITY|${droppedSecret}|${structuredSecret}`, 'u');
  const provider = {
    object: 'sso_provider', id: 'synthetic-corp', displayName: 'Synthetic Corp', source: 'file', issuerHost: 'idp.synthetic.test',
    redirectUri: 'https://gateway.example.test/auth/v1/oidc/synthetic-corp/callback', enabled: true, jit: false, authoritative: true,
    allowedEmailDomains: ['corp.example.test', 'eng.example.test'], sync: 'initial', trustedClaims: ['groups'],
    discovery: { state: 'failing', checkedAt: 1_790_000_000_000, retryAt: 1_790_000_001_000, reason: 'connect ECONNREFUSED 192.0.2.10:443' },
  };
  const settings = { object: 'identity_settings', passwordLogin: true, ssoRequired: false, minPasswordLength: 12, sessionIdleMinutes: 60,
    sessionAbsoluteHours: 24, sessionEpoch: 3, allowLocalPasswordForSsoUsers: false, providers: 2,
    warnings: ['Only the master key will be able to sign in if your identity provider is down.'] };
  const { object: _provider, ...expected } = provider;
  const { object: _settings, ...visibleSettings } = settings;
  let deep: unknown = 'synthetic-leaf';
  for (let level = 0; level < 40; level++) deep = [deep];
  const env = () => ({ TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: stub.origin, HOME: config, XDG_CONFIG_HOME: config });
  async function send(args: readonly string[], status: number, body: unknown): Promise<Result> {
    stub.reply(status, body);
    const before = stub.received.length;
    const result = await binary([...args, '--json'], env());
    assert.equal(stub.received.length, before + 1, 'exactly one request');
    assert.doesNotMatch(result.stdout + result.stderr, leaks);
    return result;
  }
  beforeAll(async () => {
    stub = await stubGateway();
    config = await mkdtemp(join(tmpdir(), 'cli-identity-replies-'));
  });
  afterAll(async () => {
    await stub.close();
    await rm(config, { recursive: true, force: true });
  });


  it('scim list reads the provider\'s SCIM inventory and prints every field under the gateway\'s names', async () => {
    const person = { id: 'usr_synthetic_one', displayName: 'Synthetic One', email: 'one@corp.example.test', status: 'active' };
    const other = { id: 'usr_synthetic_two', displayName: 'Synthetic Two', email: 'two@corp.example.test', status: 'active' };
    const entry = { id: 'scu_synthetic', userName: 'one@corp.example.test', externalId: 'synthetic-external-id', person: null };
    const inventory = { providerId: 'synthetic-corp', waiting: [entry], removed: [{ ...entry, id: 'scu_removed', person }],
      unmanaged: [other], conflicts: [{ ...entry, id: 'scu_conflict', person, signsInAs: other }], linksWithoutDirectoryId: 2 };
    const listed = await send(['sso-providers', 'scim', 'list', '--id', 'synthetic-corp'], 200, { object: 'scim_inventory', ...inventory });
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(stub.received.at(-1), { method: 'GET', path: '/control/v1/sso-providers/synthetic-corp/scim', body: null });
    assert.deepEqual(dataOf(listed), { scim: inventory });
    const wrong = await send(['sso-providers', 'scim', 'list', '--id', 'synthetic-corp'], 200, { object: 'scim_inventory', ...inventory, providerId: 'synthetic-other' });
    assert.equal(wrong.code, 7, wrong.stderr); assert.equal(errorCode(wrong), 'INVALID_RESPONSE');
  });

  it('withholds an unprintable identity-provider reason as █ without refusing the reply, while a non-string reason is invalid', async () => {
    const other = { ...provider, id: 'synthetic-other', discovery: { state: 'ok', checkedAt: 7 } };
    const { object: _other, ...otherExpected } = other;
    for (const reason of ['<html>\n<body>', '', 'r'.repeat(4097), `quoted \u0007 bell`, bearer]) {
      const listed = await send(['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, discovery: { ...provider.discovery, reason } }, other] });
      assert.equal(listed.code, 0, `${JSON.stringify(reason).slice(0, 40)}: ${listed.stderr}`);
      assert.deepEqual(dataOf(listed), { ssoProviders: [{ ...expected, discovery: { ...provider.discovery, reason: '█' } }, otherExpected] });
      const checked = await send(['sso-providers', 'check', '--id', 'synthetic-corp'], 200, { ...provider, discovery: { ...provider.discovery, reason } });
      assert.equal(checked.code, 0, checked.stderr);
      assert.deepEqual(dataOf(checked), { ssoProvider: { ...expected, discovery: { ...provider.discovery, reason: '█' } }, preview: null });
    }
    for (const reason of [7, null, ['down']]) {
      const listed = await send(['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, discovery: { ...provider.discovery, reason } }] });
      assert.equal(listed.code, 7, listed.stderr); assert.equal(errorCode(listed), 'INVALID_RESPONSE');
      const checked = await send(['sso-providers', 'check', '--id', 'synthetic-corp'], 200, { ...provider, discovery: { ...provider.discovery, reason } });
      assert.equal(checked.code, 1, checked.stderr); assert.equal(errorCode(checked), 'CHANGE_APPLIED_RESPONSE_INVALID');
    }
  });

  for (const [kind, points] of [
    ['C0 and DEL', [0, 7, 9, 10, 31, 127]],
    ['C1', Array.from({ length: 32 }, (_, index) => 0x80 + index)],
    ['bidi marks', [0x061c, 0x200e, 0x200f]],
    ['bidi embeddings and overrides', [0x202a, 0x202b, 0x202c, 0x202d, 0x202e]],
    ['bidi isolates', [0x2066, 0x2067, 0x2068, 0x2069]],
  ] as const) {
    for (const reason of [true, false]) for (const json of [false, true]) {
      const list = async (cli: typeof binary, point: number) => {
        const value = `synthetic-${String.fromCodePoint(point)}-text`;
        const label = `U+${point.toString(16).toUpperCase().padStart(4, '0')}`;
        stub.reply(200, { object: 'list', data: [{ ...provider, ...(reason
          ? { discovery: { ...provider.discovery, reason: value } } : { displayName: value }) }] });
        const before = stub.received.length;
        const result = await cli(['sso-providers', 'list', ...(json ? ['--json'] : [])], env());
        assert.equal(stub.received.length, before + 1, 'exactly one synthetic loopback request');
        assert.equal(result.code, reason ? 0 : 7, `${label}: ${result.stderr}`);
        assert.ok(!(result.stdout + result.stderr).includes(value), `${label} value must not reach output`);
        if (reason) {
          if (json) assert.deepEqual(dataOf(result), { ssoProviders: [{ ...expected, discovery: { ...provider.discovery, reason: '█' } }] });
          else assert.ok(result.stdout.includes('█'), label);
        } else {
          assert.equal(result.stdout, '');
          if (json) assert.equal(errorCode(result), 'INVALID_RESPONSE');
          else assert.match(result.stderr, /INVALID_RESPONSE/u);
        }
      };
      const claim = `${reason ? 'withholds' : 'refuses'} ${kind} ${reason ? 'reasons' : 'other text'}`;
      const mode = json ? 'JSON' : 'human';
      it(`${claim} at every code point in process (${mode})`, async () => {
        for (const point of points) await list(invoke, point);
      });
      // The binary only passes its arguments to run(), so one code point per class shows it prints the same masking.
      it(`${claim} through the public bin (${mode})`, async () => {
        await list(binary, points[0]);
      });
    }
  }

  for (const json of [false, true]) it(`preserves printable neighbors and multilingual text through the public bin (${json ? 'JSON' : 'human'})`, async () => {
    for (const value of ['synthetic- ~\u00a0\u061b\u061d\u200d\u2010\u2029\u202f\u2065\u206a', 'Français Ελληνικά 日本語 العربية עברית हिन्दी 😀']) {
      const entry = { ...provider, displayName: value, discovery: { ...provider.discovery, reason: value } };
      stub.reply(200, { object: 'list', data: [entry] });
      const result = await binary(['sso-providers', 'list', ...(json ? ['--json'] : [])], env());
      assert.equal(result.code, 0, result.stderr);
      if (json) assert.deepEqual(dataOf(result), { ssoProviders: [{ ...expected, displayName: value, discovery: entry.discovery }] });
      else assert.ok(result.stdout.includes(value), result.stdout);
    }
  });

  // The four deadline tests answer from their own servers and never touch the shared stub, so their waits overlap.
  it.concurrent('allows a synthetic check reply just beyond the gateway discovery deadline', async () => {
    let requests = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const server = await listen(createServer((_request, response) => {
      requests++;
      const timer = setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(provider));
      }, 5100);
      timers.add(timer);
    }));
    try {
      const result = await binary(['sso-providers', 'check', '--id', provider.id, '--json'], { ...env(), TOKEDEX_HOST: server.origin });
      assert.equal(requests, 1);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(dataOf(result), { ssoProvider: expected, preview: null });
    } finally {
      for (const timer of timers) clearTimeout(timer);
      await server.close();
    }
  });

  for (const check of [false, true]) it.concurrent(`bounds a no-reply synthetic ${check ? 'check at six' : 'read at three'} seconds without retries`, async () => {
    let requests = 0;
    const server = await listen(createServer(() => { requests++; }));
    try {
      const result = await binary(['sso-providers', ...(check ? ['check', '--id', provider.id] : ['list']), '--json'], { ...env(), TOKEDEX_HOST: server.origin });
      assert.equal(requests, 1);
      assert.equal(result.code, 7, result.stderr);
      assert.equal(errorCode(result), 'REQUEST_TIMEOUT');
      assert.match(result.stderr, new RegExp(`limited to ${check ? 6 : 3} seconds`, 'u'));
      if (check) assert.match(result.stderr, /write outcome may be unknown/u);
    } finally { await server.close(); }
  });

  it.concurrent('preserves an accepted check when a partial JSON reply stalls past the deadline', async () => {
    let requests = 0;
    const server = await listen(createServer((_request, response) => {
      requests++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.flushHeaders();
      response.write('{"object":"sso_provider",');
    }));
    try {
      const result = await binary(['sso-providers', 'check', '--id', provider.id, '--json'], { ...env(), TOKEDEX_HOST: server.origin });
      assert.equal(requests, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.code, 1, result.stderr);
      assert.equal(errorCode(result), 'CHANGE_APPLIED_RESPONSE_INVALID');
      assert.match(result.stderr, /Inspect gateway state before repeating/u);
    } finally { await server.close(); }
  });

  it('refuses an unmaskable request before dispatching a check', async () => {
    for (const json of [false, true]) {
      const before = stub.received.length;
      const result = await binary(['sso-providers', 'check', '--id', 'synthetic-id', ...(json ? ['--json'] : [])], { ...env(), TOKEDEX_TOKEN: 'o' });
      assert.equal(stub.received.length, before, 'mask preflight must send no request');
      assert.equal(result.code, 7, result.stderr);
      if (json) assert.equal(errorCode(result), 'OUTPUT_MASK_LIMIT');
      else assert.match(result.stderr, /OUTPUT_MASK_LIMIT/u);
      assert.match(result.stderr, /nothing was sent/u);
    }
  });

  it('masks integers and booleans that echo a secret the reply carries elsewhere', async () => {
    // Under innocent names elsewhere: an 8-character assignment value and a secret-named field both become aliases.
    const shown = await send(['identity-settings', 'show'], 200, { ...settings, minPasswordLength: 12345678, sessionEpoch: 90817263,
      note: 'secret=12345678', clientSecret: '90817263' });
    assert.equal(shown.code, 0, shown.stderr);
    assert.deepEqual(dataOf(shown), { identitySettings: { ...visibleSettings, minPasswordLength: '█', sessionEpoch: '█' } });
    const listed = await send(['sso-providers', 'list'], 200, { object: 'list', clientSecret: String(provider.discovery.checkedAt), data: [provider] });
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(dataOf(listed), { ssoProviders: [{ ...expected, discovery: { ...provider.discovery, checkedAt: '█' } }] });
    const checked = await send(['sso-providers', 'check', '--id', 'synthetic-corp'], 200, { ...provider, clientSecret: String(provider.discovery.retryAt) });
    assert.equal(checked.code, 0, checked.stderr);
    assert.deepEqual(dataOf(checked), { ssoProvider: { ...expected, discovery: { ...provider.discovery, retryAt: '█' } }, preview: null });
  });

  it('masks bearer echoes, credentials and echoes of secrets the reply carries elsewhere, including under structured secret fields', async () => {
    const reply = { object: 'list', clientSecret: droppedSecret, data: [{
      ...provider, displayName: `Synthetic ${encodedBearer}`, trustedClaims: [credential], credentials: { primary: structuredSecret },
      allowedEmailDomains: ['corp.example.test', `${structuredSecret}.example.test`],
      discovery: { ...provider.discovery, reason: `discovery failed after ${droppedSecret}` },
    }] };
    const result = await send(['sso-providers', 'list'], 200, reply);
    assert.equal(result.code, 0, result.stderr);
    const [entry] = dataOf(result).ssoProviders as Body[];
    assert.deepEqual(entry, { ...expected, displayName: '█', trustedClaims: ['█'], allowedEmailDomains: ['corp.example.test', '█'],
      discovery: { ...provider.discovery, reason: '█' } });
    // Settings: fields the masker would erase by their gateway names still print real values.
    const shown = await send(['identity-settings', 'show'], 200, { ...settings, sessionToken: droppedSecret,
      warnings: [settings.warnings[0], `seen ${droppedSecret}`, `seen ${encodedBearer}`, credential] });
    assert.equal(shown.code, 0, shown.stderr);
    assert.deepEqual(dataOf(shown), { identitySettings: { ...visibleSettings, warnings: [settings.warnings[0], '█', '█', '█'] } });
    // The write path masks with the whole reply too.
    const checked = await send(['sso-providers', 'check', '--id', 'synthetic-corp'], 200, { ...provider, clientSecret: droppedSecret,
      displayName: credential, discovery: { ...provider.discovery, reason: `refused ${droppedSecret}` } });
    assert.equal(checked.code, 0, checked.stderr);
    assert.deepEqual(dataOf(checked), { ssoProvider: { ...expected, displayName: '█', discovery: { ...provider.discovery, reason: '█' } }, preview: null });
    assert.deepEqual(stub.received.at(-1), { method: 'POST', path: '/control/v1/sso-providers/synthetic-corp/check', body: {} });
  });

  it('masks an encoded bearer in a check reply using the connection secret in both output modes', async () => {
    for (const json of [false, true]) {
      stub.reply(200, { ...provider, displayName: `Synthetic ${encodedBearer}` });
      const before = stub.received.length;
      const result = await binary(['sso-providers', 'check', '--id', provider.id, ...(json ? ['--json'] : [])], env());
      assert.equal(stub.received.length, before + 1);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes('█'), 'encoded bearer must be withheld');
      assert.ok(!result.stdout.includes(encodedBearer), 'encoded bearer must not print');
      assert.ok(!result.stdout.includes(bearer), 'decoded bearer must not print');
      assert.doesNotMatch(result.stderr, leaks);
      if (json) assert.deepEqual(dataOf(result), { ssoProvider: { ...expected, displayName: '█' }, preview: null });
    }
  });


  it('fails closed with no values when a reply trips a masking limit', async () => {
    const secrets = Object.fromEntries(Array.from({ length: 1100 }, (_, n) => [`token${n}`, `secret value ${String(n).padStart(4, '0')}`]));
    for (const [args, body, code, error] of [
      [['sso-providers', 'list'], { object: 'list', data: [provider], extra: deep }, 7, 'OUTPUT_MASK_LIMIT'],
      [['sso-providers', 'list'], { object: 'list', data: [provider], extra: secrets }, 7, 'OUTPUT_MASK_LIMIT'],
      [['sso-providers', 'list'], { object: 'list', data: [], extra: deep }, 7, 'OUTPUT_MASK_LIMIT'],
      [['identity-settings', 'show'], { ...settings, extra: deep }, 7, 'OUTPUT_MASK_LIMIT'],
      [['identity-settings', 'show'], { ...settings, extra: secrets }, 7, 'OUTPUT_MASK_LIMIT'],
      [['sso-providers', 'check', '--id', 'synthetic-corp'], { ...provider, extra: deep }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
    ] as const) {
      const result = await send(args, 200, body);
      assert.equal(result.code, code, `${args.join(' ')}: ${result.stderr}`);
      assert.equal(errorCode(result), error);
      assert.doesNotMatch(result.stderr, /Synthetic Corp|idp\.synthetic|secret value|ECONNREFUSED|Only the master/u);
    }
  });

  it('refuses malformed replies and maps gateway refusals', async () => {
    const withDiscovery = (discovery: unknown) => ({ object: 'list', data: [{ ...provider, discovery }] });
    const cases: readonly [readonly string[], number, unknown, number, string][] = [
      [['sso-providers', 'list'], 200, { object: 'sso_providers', data: [provider] }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, { object: 'list', data: provider }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, object: 'provider' }] }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, enabled: 'yes' }] }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, source: 'database' }] }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, allowedEmailDomains: [7] }] }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, trustedClaims: 'groups' }] }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, displayName: `x\u0000y` }] }, 7, 'INVALID_RESPONSE'],
      // A literal bearer echo outside discovery.reason is refused by the structure check; encoded echoes are masked (above).
      [['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, displayName: `Synthetic ${bearer}` }] }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, { object: 'list', data: [{ ...provider, sync: 7 }] }, 7, 'INVALID_RESPONSE'],
      // scim list checks the inventory against the bearer too: an echo of it in a pushed userName is refused.
      [['sso-providers', 'scim', 'list', '--id', 'synthetic-corp'], 200, { object: 'scim_inventory', providerId: 'synthetic-corp',
        waiting: [{ id: 'scu_synthetic', userName: `synthetic-${bearer}`, externalId: 'synthetic-external-id', person: null }],
        removed: [], unmanaged: [], conflicts: [], linksWithoutDirectoryId: 0 }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, withDiscovery('ok'), 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, withDiscovery({ checkedAt: 1 }), 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, withDiscovery({ state: 7 }), 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, withDiscovery({ state: 'ok', checkedAt: 1.5 }), 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, withDiscovery({ state: 'ok', checkedAt: -1 }), 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'list'], 200, withDiscovery({ state: 'failing', checkedAt: 1, retryAt: '2', reason: 'down' }), 7, 'INVALID_RESPONSE'],
      // Reads require exactly 200.
      [['sso-providers', 'list'], 201, { object: 'list', data: [provider] }, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 202, settings, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 200, { ...settings, object: 'settings' }, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 200, { ...settings, passwordLogin: 'true' }, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 200, { ...settings, minPasswordLength: '12' }, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 200, { ...settings, sessionIdleMinutes: 2.5 }, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 200, { ...settings, sessionEpoch: -1 }, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 200, { ...settings, providers: 1.5 }, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 200, { ...settings, warnings: 'none' }, 7, 'INVALID_RESPONSE'],
      [['identity-settings', 'show'], 200, { ...settings, warnings: [`echo ${bearer}`] }, 7, 'INVALID_RESPONSE'],
      [['sso-providers', 'check', '--id', 'synthetic-corp'], 200, { ...provider, id: 'synthetic-other' }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['sso-providers', 'check', '--id', 'synthetic-corp'], 200, { object: 'list', data: [provider] }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['sso-providers', 'check', '--id', 'synthetic-corp'], 404, { error: { code: 'unknown_provider' } }, 5, 'NOT_FOUND'],
      [['sso-providers', 'check', '--id', 'synthetic-corp'], 503, { error: { code: 'unavailable' } }, 7, 'GATEWAY_UNAVAILABLE'],
      [['sso-providers', 'list'], 403, { error: { code: 'permission_denied' } }, 4, 'FORBIDDEN'],
      [['identity-settings', 'show'], 401, { error: { code: 'invalid_credentials' } }, 3, 'AUTHENTICATION_FAILED'],
    ];
    for (const [args, status, body, code, error] of cases) {
      const result = await send(args, status, body);
      assert.equal(result.code, code, `${args.join(' ')} ${JSON.stringify(body).slice(0, 160)}: ${result.stderr}`);
      assert.equal(errorCode(result), error);
      assert.doesNotMatch(result.stderr, /unknown_provider|permission_denied|"unavailable"/u);
      if (status === 503) assert.match(result.stderr, /write outcome may be unknown/u);
    }
    assert.deepEqual(await readdir(config), []);
  });
});

interface Received { method: string; path: string; authorization: string | undefined }

async function loopbackGateway(h: AccessHarness) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
      const text = Buffer.concat(chunks).toString('utf8');
      received.push({ method: request.method ?? '', path: request.url ?? '', authorization: request.headers.authorization });
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (name !== 'host' && typeof value === 'string') headers.set(name, value);
      const reply = await h.request(request.url ?? '/', { method: request.method ?? 'GET', headers, ...(text === '' ? {} : { body: text }) });
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.end(Buffer.from(await reply.arrayBuffer()));
    })().catch(() => { response.writeHead(500); response.end(); });
  });
  return { ...await listen(server), received };
}

describe('SSO providers and identity settings through the binary against an assembled loopback gateway', () => {
  let h: AccessHarness;
  let gateway: Awaited<ReturnType<typeof loopbackGateway>>;
  let config: string;
  const fetched: string[] = [];
  const tokens = { reader: '', blind: '' };
  const okIssuer = 'https://idp-ok.synthetic.test';
  const downIssuer = 'https://idp-down.synthetic.test';

  async function as(reader: keyof typeof tokens, args: readonly string[], extra: Record<string, string> = {}): Promise<Result> {
    const result = await binary([...args, '--json'], { TOKEDEX_TOKEN: tokens[reader], TOKEDEX_HOST: gateway.origin, HOME: config, XDG_CONFIG_HOME: config, ...extra });
    for (const secret of Object.values(tokens)) assert.equal((result.stdout + result.stderr).includes(secret), false);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-oidc-client-secret/u);
    return result;
  }
  const providerOf = (id: string, issuer: string, discovery: Body, extra: Body = {}) => ({
    id, displayName: `Synthetic ${id}`, source: 'file', issuerHost: new URL(issuer).host,
    redirectUri: `http://gateway.test/auth/v1/oidc/${id}/callback`, enabled: true, jit: false, authoritative: true,
    allowedEmailDomains: [], sync: 'on_login', trustedClaims: ['groups'], discovery, ...extra,
  });
  const downExtra = { jit: true, authoritative: false, allowedEmailDomains: ['synthetic.example.test'], sync: 'initial' };

  beforeAll(async () => {
    config = await mkdtemp(join(tmpdir(), 'cli-identity-gateway-'));
    const file = join(config, 'providers.json');
    await writeFile(file, JSON.stringify({ providers: [
      { id: 'synthetic-ok', displayName: 'Synthetic synthetic-ok', issuer: okIssuer, clientId: 'synthetic-client', clientSecretEnv: 'TOKEDEX_OIDC_SYNTHETIC_SECRET' },
      { id: 'synthetic-down', displayName: 'Synthetic synthetic-down', issuer: downIssuer, clientId: 'synthetic-client', clientSecretEnv: 'TOKEDEX_OIDC_SYNTHETIC_SECRET',
        jit: true, authoritative: false, allowedEmailDomains: ['synthetic.example.test'], roleMapping: { sync: 'initial' } },
    ] }));
    h = await accessHarness({
      planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_SYNTHETIC_SECRET: 'synthetic-oidc-client-secret' },
      // Identity-provider requests stay in process: no network is reached.
      oidcFetch: (url) => {
        fetched.push(url);
        if (url.startsWith(okIssuer)) return Promise.resolve(Response.json({ issuer: okIssuer, authorization_endpoint: `${okIssuer}/authorize`,
          token_endpoint: `${okIssuer}/token`, jwks_uri: `${okIssuer}/jwks` }));
        return Promise.reject(new Error('synthetic identity provider is down'));
      },
    });
    gateway = await loopbackGateway(h);
    tokens.reader = (await mintManagementKey(h, [{ permissions: ['identity.read'], scope: {} }])).token;
    tokens.blind = (await mintManagementKey(h, [{ permissions: ['spend.read'], scope: {} }])).token;
    await rm(file);
  });
  afterAll(async () => {
    await gateway.close();
    await h.close();
    await rm(config, { recursive: true, force: true });
  });


  it('shows settings a dashboard session changed as real values, never masked', async () => {
    const master = await signIn(h, null);
    const changed = await h.request('/control/v1/identity-settings', { method: 'PUT', headers: master,
      body: JSON.stringify({ passwordLogin: false, minPasswordLength: 20, sessionIdleMinutes: 30, allowLocalPasswordForSsoUsers: true }) });
    assert.equal(changed.status, 200, await changed.clone().text());
    const expected = (await changed.json()) as Body;
    const shown = await as('reader', ['identity-settings', 'show']);
    assert.equal(shown.code, 0, shown.stderr);
    const { object: _object, ...visible } = expected;
    assert.deepEqual(dataOf(shown), { identitySettings: visible });
    assert.equal((dataOf(shown).identitySettings as Body).passwordLogin, false);
    assert.equal((dataOf(shown).identitySettings as Body).minPasswordLength, 20);
  });

  it('maps unknown providers and missing permission to exit codes, and a check dry-run reaches nothing even with a saved profile', async () => {
    const unknown = await as('reader', ['sso-providers', 'check', '--id', 'synthetic-missing']);
    assert.equal(unknown.code, 5, unknown.stderr); assert.equal(errorCode(unknown), 'NOT_FOUND');
    for (const args of [['sso-providers', 'list'], ['identity-settings', 'show'], ['sso-providers', 'check', '--id', 'synthetic-ok']]) {
      const denied = await as('blind', args);
      assert.equal(denied.code, 4, denied.stderr); assert.equal(errorCode(denied), 'FORBIDDEN');
    }
    const profiles = join(config, 'profiles');
    await mkdir(profiles, { mode: 0o700 });
    const file = join(config, 'reader-token');
    await writeFile(file, tokens.reader, { mode: 0o600 });
    const env = { HOME: config, XDG_CONFIG_HOME: profiles };
    const login = await binary(['auth', 'login', '--method', 'token', '--value-file', file, '--host', gateway.origin, '--json'], env);
    assert.equal(login.code, 0, login.stderr);
    await rm(file);
    const before = { requests: gateway.received.length, fetched: fetched.length };
    const dry = await binary(['sso-providers', 'check', '--id', 'synthetic-ok', '--dry-run', '--json'], env);
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal((dataOf(dry).preview as Body).applied, false);
    assert.deepEqual({ requests: gateway.received.length, fetched: fetched.length }, before);
    // Control: the saved profile works for a real check.
    const real = await binary(['sso-providers', 'check', '--id', 'synthetic-ok', '--json'], env);
    assert.equal(real.code, 0, real.stderr);
    assert.deepEqual({ requests: gateway.received.length, fetched: fetched.length }, { requests: before.requests + 1, fetched: before.fetched + 1 });
  });

  it('serves an SSO test result only to the session that ran it, so the CLI refuses it without a request', async () => {
    const issued = await issueSession(h.plane, { kind: 'master' }, 'master_key');
    const resultId = 'synthetic-result';
    await h.store.ephemeral.put({ namespace: 'identity', kind: OIDC_TEST_KIND, id: resultId, parentId: issued.sessionId,
      body: { providerId: 'synthetic-ok', outcome: 'synthetic' }, expiresAt: new Date(h.now + 3_600_000).toISOString() });
    const path = `/control/v1/sso-providers/test-results/${resultId}`;
    assert.equal((await h.request(path, { headers: sessionHeaders(issued) })).status, 200);
    assert.equal((await h.request(path, { headers: await signIn(h, null) })).status, 404, 'another session');
    assert.equal((await h.request(path, { headers: { authorization: `Bearer ${tokens.reader}` } })).status, 404, 'a bearer with identity.read');
    const before = gateway.received.length;
    const refused = await as('reader', ['sso-providers', 'test-result', '--id', resultId]);
    assert.equal(refused.code, 7, refused.stderr); assert.equal(errorCode(refused), 'SESSION_REQUIRED');
    assert.equal(gateway.received.length, before);
  });
});

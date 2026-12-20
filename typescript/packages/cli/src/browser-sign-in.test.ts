import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it, vi } from 'vitest';
import * as http from './http.js';
import { CliError } from './errors.js';
import { MEMBER_USER, accessHarness, signIn as dashboardSignIn, type AccessHarness } from '../../gateway/src/access/control-plane.fixtures.js';
import { run } from './main.js';

const issued = ['tokedex_mk_synthetic-first-browser-token', 'tokedex_mk_synthetic-second-browser-token'];
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';

interface Received { readonly method: string; readonly path: string; readonly authorization: string | undefined; readonly body: Record<string, unknown> | null }

async function readBody(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? null : JSON.parse(text) as Record<string, unknown>;
}

/** A gateway that answers a sign-in with `outcome` after one pending poll. */
async function gateway() {
  const received: Received[] = [];
  let outcome: 'approved' | 'denied' | 'expired' = 'approved';
  let polls = 0;
  let signIns = 0;
  let revokeStatus = 200;
  let meStatus = 200;
  // Set once the server listens: its own /cli-sign-in, unless a test names another.
  let verificationUri: unknown;
  const tokenIds = new Map<string, string>();
  const server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const path = request.url ?? '';
      received.push({ method: request.method ?? '', path, authorization: request.headers.authorization, body });
      const reply = (status: number, value: unknown) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (path === '/control/v1/cli-sign-in/start') {
        polls = 0;
        return reply(200, { object: 'cli_sign_in_start', userCode: 'WDJB-MJHT', verificationUri, expiresAt: new Date(Date.now() + 60_000).toISOString(), expiresIn: 60, interval: 1 });
      }
      if (path === '/control/v1/cli-sign-in/redeem') {
        polls += 1;
        if (polls === 1) return reply(200, { object: 'cli_sign_in_redemption', status: 'pending' });
        if (outcome === 'denied') return reply(200, { object: 'cli_sign_in_redemption', status: 'denied' });
        if (outcome === 'expired') return reply(401, { error: { code: 'invalid_credentials' } });
        const token = issued[signIns % issued.length]!;
        const id = `mk_synthetic${signIns}`;
        signIns += 1;
        tokenIds.set(token, id);
        return reply(200, { object: 'cli_sign_in_redemption', status: 'approved', token, id, name: body?.['name'] ?? 'tdx', expiresAt: EXPIRES_AT });
      }
      if (path === '/control/v1/me') {
        if (meStatus !== 200) return reply(meStatus, { error: { code: 'internal' } });
        return reply(200, { object: 'principal', kind: 'user', id: 'usr_synthetic', name: 'Ada', via: 'pat', breakGlass: false,
          permissions: ['catalogue.read'], installPermissions: [], expiresAt: EXPIRES_AT });
      }
      if (path === '/control/v1/me/revoke') {
        const token = request.headers.authorization?.replace(/^Bearer /u, '') ?? '';
        if (revokeStatus !== 200) return reply(revokeStatus, { error: { code: 'internal' } });
        return reply(200, { object: 'management_key', id: tokenIds.get(token) ?? 'mk_unknown', revoked: true });
      }
      return reply(404, { error: { code: 'not_found' } });
    })();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  verificationUri = `http://127.0.0.1:${address.port}/cli-sign-in`;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    received,
    outcome: (value: typeof outcome) => { outcome = value; },
    verificationUri: (value: unknown) => { verificationUri = value; },
    revokeStatus: (value: number) => { revokeStatus = value; },
    meStatus: (value: number) => { meStatus = value; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); });
    },
  };
}

/** Runs the CLI. `onStderr` is given everything written to stderr so far, each time more arrives. */
async function invoke(args: string[], env: Readonly<Record<string, string | undefined>>, onStderr: (stderr: string) => void = () => {}) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; onStderr(stderr); } }, env);
  return { code, stdout, stderr };
}

// The error envelope is the last line on stderr: a sign-in that got as far as showing its code printed that first.
const errorCode = (result: { stderr: string }) => (JSON.parse(result.stderr.trimEnd().split('\n').at(-1)!) as { error: { code: string } }).error.code;
const signIn = ['auth', 'login', '--method', 'browser', '--no-browser', '--json'];

// Each test signs in against its own gateway and profile directory, and waits out real poll intervals.
const signInTest = it.extend<{ g: Awaited<ReturnType<typeof gateway>>; directory: string; env: Record<string, string>; profileFile: string }>({
  g: async ({}, use) => {
    const g = await gateway();
    await use(g);
    await g.close();
  },
  directory: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'tokedex-browser-sign-in-'));
    await use(directory);
    await rm(directory, { recursive: true, force: true });
  },
  env: async ({ g, directory }, use) => { await use({ XDG_CONFIG_HOME: directory, HOME: directory, TOKEDEX_HOST: g.origin }); },
  profileFile: async ({ directory }, use) => { await use(join(directory, 'tokedex', 'default.json')); },
});

describe('browser login destination', () => {
  beforeEach(() => {
    const tty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true });
    for (const key of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY']) vi.stubEnv(key, undefined);
    return () => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      if (tty) Object.defineProperty(process.stderr, 'isTTY', tty);
      else Reflect.deleteProperty(process.stderr, 'isTTY');
    };
  });

  signInTest('refuses an implicit proxy but honours it for an explicit gateway and respects local exclusions', async ({ g, directory, onTestFinished }) => {
    let contacts = 0;
    const proxy = createServer();
    proxy.on('connection', () => { contacts += 1; });
    proxy.on('connect', (_, socket) => { socket.destroy(); });
    await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
    onTestFinished(() => new Promise<void>((resolve) => { proxy.close(() => resolve()); }));
    const address = proxy.address();
    assert.ok(address && typeof address !== 'string');
    vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${address.port}`);
    vi.stubEnv('NO_PROXY', 'other.invalid');
    const env = { XDG_CONFIG_HOME: directory };
    // Route even a mistaken direct connection to the disposable fixture.
    const send = http.publicJson;
    vi.spyOn(http, 'publicJson').mockImplementation((host, path, options) => send({ ...host, origin: g.origin }, path, options));
    const get = http.getJson;
    vi.spyOn(http, 'getJson').mockImplementation((target, path) => get({ ...target, source: { ...target.source, origin: g.origin } }, path));
    const blocked = await invoke(signIn, env);
    assert.equal(contacts, 0);
    assert.equal(g.received.length, 0);
    assert.equal(errorCode(blocked), 'USAGE');
    assert.match(blocked.stderr, /NO_PROXY/u);
    await invoke([...signIn, '--host', g.origin], env);
    assert.equal(contacts, 1);
    vi.stubEnv('NO_PROXY', 'other.invalid,localhost');
    const direct = await invoke(signIn, env);
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(contacts, 1);
    assert.deepEqual(g.received.map(({ path }) => path), ['/control/v1/cli-sign-in/start', '/control/v1/cli-sign-in/redeem',
      '/control/v1/cli-sign-in/redeem', '/control/v1/me']);
  });

  signInTest('keeps the timeout code and identifies the local sign-in attempt', async ({ directory }) => {
    vi.spyOn(http, 'publicJson').mockRejectedValue(new CliError(7, 'REQUEST_TIMEOUT', 'Timed out', 'Check the deadline.'));
    const result = await invoke(signIn, { XDG_CONFIG_HOME: directory });
    assert.equal(errorCode(result), 'REQUEST_TIMEOUT');
    assert.match(result.stderr, /TOKEDEX_HOST/u);
  });

  signInTest('announces the local default before starting and explains a connection failure', async ({ directory }) => {
    let output = '';
    let beforeStart = '';
    const start = vi.spyOn(http, 'publicJson').mockImplementation(async () => {
      beforeStart = output;
      throw new CliError(7, 'TRANSPORT_FAILED', 'Unavailable', 'Check the connection.');
    });
    const env = { XDG_CONFIG_HOME: directory };
    const explicit = await invoke([...signIn, '--profile', 'default'], env);
    assert.equal(explicit.code, 2);
    assert.equal(start.mock.calls.length, 0);
    const result = await invoke(['auth', 'login', '--no-browser'], env, (text) => { output = text; });
    assert.equal(result.code, 7, result.stderr);
    assert.equal(errorCode(result), 'TRANSPORT_FAILED');
    assert.deepEqual(start.mock.calls.map(([host, path]) => [host.origin, path]), [['http://localhost:4000', '/control/v1/cli-sign-in/start']]);
    assert.ok(beforeStart.includes('http://localhost:4000'));
    assert.match(result.stderr, /TOKEDEX_HOST.*--host/u);
  });

  signInTest('distinguishes a responding service that cannot start sign-in', async ({ directory }) => {
    vi.spyOn(http, 'publicJson').mockRejectedValue(new CliError(7, 'GATEWAY_UNAVAILABLE', 'Unavailable', 'Check availability.'));
    const result = await invoke(signIn, { XDG_CONFIG_HOME: directory });
    assert.equal(result.code, 7);
    assert.equal(errorCode(result), 'GATEWAY_UNAVAILABLE');
    assert.match(result.stderr, /responded.*sign-in/u);
  });

  signInTest('keeps implicit login on localhost when a listener advertises another origin', async ({ g, directory }) => {
    const send = http.publicJson;
    vi.spyOn(http, 'publicJson').mockImplementation((host, path, options) => send({ ...host, origin: g.origin }, path, options));
    g.verificationUri('https://untrusted.invalid/cli-sign-in');
    g.outcome('denied');
    const result = await invoke(signIn, { XDG_CONFIG_HOME: directory });
    assert.equal(errorCode(result), 'SIGN_IN_DENIED');
    assert.ok(result.stderr.includes('Open http://localhost:4000/cli-sign-in'));
    assert.doesNotMatch(result.stderr, /untrusted/u);
    assert.ok(g.received.every((request) => request.authorization === undefined));
  });
});

describe.concurrent('auth login --method browser', () => {
  signInTest('shows a code, waits for approval and saves the issued token to the profile', async ({ g, env, profileFile }) => {
    const result = await invoke([...signIn, '--name', 'tdx on laptop', '--expires-in', '7d'], env);
    assert.equal(result.code, 0, result.stderr);
    const data = (JSON.parse(result.stdout) as { data: Record<string, unknown> }).data;
    assert.deepEqual(data, {
      profile: { name: 'default', origin: g.origin }, principal: { kind: 'user', id: 'usr_synthetic', name: 'Ada' },
      breakGlass: false, expiresAt: EXPIRES_AT, warning: null, preview: null,
    });
    assert.doesNotMatch(result.stdout, /tokedex_mk_/u, 'the token is never printed');

    const [start, ...rest] = g.received;
    assert.equal(start!.path, '/control/v1/cli-sign-in/start');
    assert.equal(start!.authorization, undefined);
    const secret = String(start!.body!['secret']);
    assert.match(secret, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(start!.body!['name'], 'tdx on laptop');
    assert.equal(start!.body!['expiresIn'], '7d');
    const redeems = rest.filter((request) => request.path === '/control/v1/cli-sign-in/redeem');
    assert.equal(redeems.length, 2, 'one pending poll, then the approval');
    for (const redeem of redeems) assert.deepEqual(redeem.body, { userCode: 'WDJB-MJHT', secret });
    assert.match(result.stderr, new RegExp(`Open ${g.origin}/cli-sign-in`, 'u'));
    assert.match(result.stderr, /Enter this code in the browser: WDJB-MJHT/u);
    assert.match(result.stderr, /Only enter a code that your own terminal shows you/u);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret, 'u'), 'the secret is never printed');

    const saved = JSON.parse(await readFile(profileFile, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(saved, { version: 1, kind: 'bearer', origin: g.origin, token: issued[0], browserSignIn: { keyId: 'mk_synthetic0' } });
    assert.equal((await stat(profileFile)).mode & 0o777, 0o600);

    const status = await invoke(['auth', 'status', '--json'], env);
    assert.equal(status.code, 0, status.stderr);
    const statusData = (JSON.parse(status.stdout) as { data: { expiresAt: string; source: { browserSignIn: boolean } } }).data;
    assert.equal(statusData.expiresAt, EXPIRES_AT);
    assert.equal(statusData.source.browserSignIn, true);
  });

  signInTest('revokes the previous browser sign-in\'s token on signing in again, and on logout', async ({ g, env, profileFile }) => {
    assert.equal((await invoke(signIn, env)).code, 0);
    const again = await invoke(signIn, env);
    assert.equal(again.code, 0, again.stderr);
    assert.equal((JSON.parse(again.stdout) as { data: { warning: unknown } }).data.warning, null);
    const revokes = () => g.received.filter((request) => request.path === '/control/v1/me/revoke');
    assert.deepEqual(revokes().map((request) => request.authorization), [`Bearer ${issued[0]}`], 'the old token revokes itself');

    const logout = await invoke(['auth', 'logout', '--json'], env);
    assert.equal(logout.code, 0, logout.stderr);
    assert.deepEqual((JSON.parse(logout.stdout) as { data: unknown }).data, { profile: { name: 'default', origin: g.origin }, removed: true, remoteRevoked: true, warning: null, preview: null });
    assert.deepEqual(revokes().map((request) => request.authorization), [`Bearer ${issued[0]}`, `Bearer ${issued[1]}`]);
    await assert.rejects(stat(profileFile), { code: 'ENOENT' });
  });

  signInTest('removes the profile and warns when the gateway does not confirm the revocation', async ({ g, env, profileFile }) => {
    assert.equal((await invoke(signIn, env)).code, 0);
    g.revokeStatus(500);
    const logout = await invoke(['auth', 'logout', '--json'], env);
    assert.equal(logout.code, 0, logout.stderr);
    const data = (JSON.parse(logout.stdout) as { data: Record<string, unknown> }).data;
    assert.equal(data['removed'], true);
    assert.equal(data['remoteRevoked'], false);
    assert.match(String(data['warning']), /stays valid/u);
    await assert.rejects(stat(profileFile), { code: 'ENOENT' });
  });


  signInTest('revokes the issued token when it cannot be checked or saved, since the spent request cannot be redeemed again', async ({ g, directory, env, profileFile }) => {
    const revokes = () => g.received.filter((request) => request.path === '/control/v1/me/revoke').map((request) => request.authorization);
    g.meStatus(500);
    const unchecked = await invoke(signIn, env);
    assert.equal(unchecked.code, 7, unchecked.stderr);
    assert.match(unchecked.stderr, /The token this sign-in issued was revoked/u);
    assert.deepEqual(revokes(), [`Bearer ${issued[0]}`]);
    await assert.rejects(stat(profileFile), { code: 'ENOENT' });

    g.meStatus(200);
    // A writer holding the profile's lock refuses the save before anything is published.
    await mkdir(join(directory, 'tokedex'), { mode: 0o700 });
    await writeFile(join(directory, 'tokedex', 'default.lock'), '', { mode: 0o600 });
    const unsaved = await invoke(signIn, env);
    assert.equal(unsaved.code, 6, unsaved.stderr);
    assert.match(unsaved.stderr, /PROFILE_LOCKED/u);
    assert.match(unsaved.stderr, /The token this sign-in issued was revoked/u);
    assert.deepEqual(revokes(), [`Bearer ${issued[0]}`, `Bearer ${issued[1]}`]);
    await assert.rejects(stat(profileFile), { code: 'ENOENT' });

    g.revokeStatus(500);
    const stranded = await invoke(signIn, env);
    assert.match(stranded.stderr, /could not be revoked: revoke it under Account → Access tokens/u);
  });




  signInTest('refuses an approval page that is not a web page at /cli-sign-in', async ({ g, env }) => {
    for (const uri of [undefined, '/cli-sign-in', 'javascript:alert(1)', 'file:///cli-sign-in', 'ftp://gateway.example.com/cli-sign-in',
      'https://gateway.example.com/', 'https://gateway.example.com/cli-sign-in/../account', 'https://ada:pw@gateway.example.com/cli-sign-in',
      'https://gateway.example.com/cli-sign-in?next=/', 'https://gateway.example.com/cli-sign-in#code']) {
      g.verificationUri(uri);
      const result = await invoke(signIn, env);
      assert.equal(result.code, 7, `${String(uri)}: ${result.stderr}`);
      assert.equal(errorCode(result), 'INVALID_RESPONSE', String(uri));
      assert.doesNotMatch(result.stderr, /^Open /mu, String(uri));
    }
    assert.equal(g.received.filter((request) => request.path === '/control/v1/cli-sign-in/redeem').length, 0);
  });

  signInTest('refuses a supplied token, and sends nothing on a dry run', async ({ g, directory, env }) => {
    for (const [args, extra] of [[signIn, { TOKEDEX_TOKEN: issued[0] }], [[...signIn, '--value-file', join(directory, 'token')], {}]] as const) {
      const result = await invoke([...args], { ...env, ...extra });
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, /Browser sign-in takes no token/u);
    }
    const preview = await invoke([...signIn, '--dry-run'], env);
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal((JSON.parse(preview.stdout) as { data: { preview: { applied: boolean } } }).data.preview.applied, false);
    assert.equal(g.received.length, 0);
  });

  signInTest('reports an expired code when the gateway refuses it after a confirmed pending poll', async ({ g, env, profileFile }) => {
    g.outcome('expired');
    const result = await invoke(signIn, env);
    assert.equal(result.code, 3);
    assert.equal(errorCode(result), 'SIGN_IN_EXPIRED');
    await assert.rejects(stat(profileFile), { code: 'ENOENT' });
  });

  signInTest('starts nothing without --method when there is no terminal to show the code in', async ({ g, env }) => {
    const result = await invoke(['auth', 'login', '--json'], env);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /no terminal to show a sign-in code in/u);
    assert.equal(g.received.length, 0);
  });
});

/** The assembled gateway on a loopback port, so the CLI reaches it over HTTP as it would a real one. */
async function loopback(h: AccessHarness, loseRedemption?: 'response' | 'body') {
  const server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (name !== 'host' && typeof value === 'string') headers.set(name, value);
      const reply = await h.request(request.url ?? '/', { method: request.method ?? 'GET', headers, ...(body === null ? {} : { body: JSON.stringify(body) }) });
      const bytes = Buffer.from(await reply.arrayBuffer());
      if (loseRedemption !== undefined && request.url === '/control/v1/cli-sign-in/redeem' && reply.ok
        && (JSON.parse(bytes.toString()) as { status: string }).status === 'approved') {
        if (loseRedemption === 'response') { request.socket.destroy(); return; }
        response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': bytes.length, Connection: 'close' });
        response.end(bytes.subarray(0, 1));
        return;
      }
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.end(bytes);
    })().catch(() => { response.writeHead(500); response.end(); });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); });
    },
  };
}

describe.concurrent('browser sign-in against the assembled gateway', () => {
  it('approves the code from a dashboard session, then signs out by revoking the token', async () => {
    const h = await accessHarness({ dashboardAssets: { html: '<!doctype html>' } });
    const gateway = await loopback(h);
    const directory = await mkdtemp(join(tmpdir(), 'tokedex-browser-sign-in-e2e-'));
    try {
      const env = { XDG_CONFIG_HOME: directory, HOME: directory, TOKEDEX_HOST: gateway.origin };
      const page = await dashboardSignIn(h, MEMBER_USER);
      let approval: Promise<Response> | undefined;
      const result = await invoke([...signIn, '--name', 'tdx e2e'], env, (stderr) => {
        const code = /Enter this code in the browser: ([A-Z]{4}-[A-Z]{4})/u.exec(stderr)?.[1];
        // The person types the code their terminal shows into the page.
        approval ??= code === undefined ? undefined
          : h.request('/auth/v1/cli-sign-in/decide', { method: 'POST', headers: page, body: JSON.stringify({ userCode: code, decision: 'approve' }) });
      });
      assert.ok(approval !== undefined, result.stderr);
      // Reached on loopback, the page is on the gateway's public URL, where its single sign-on returns.
      assert.match(result.stderr, /^Open http:\/\/gateway\.test\/cli-sign-in$/mu);
      assert.equal((await approval).status, 200);
      assert.equal(result.code, 0, result.stderr);
      const data = (JSON.parse(result.stdout) as { data: { principal: { kind: string; id: string }; expiresAt: string } }).data;
      assert.deepEqual([data.principal.kind, data.principal.id], ['user', MEMBER_USER]);
      assert.equal(Date.parse(data.expiresAt), h.now + 30 * 86_400_000);
      const saved = JSON.parse(await readFile(join(directory, 'tokedex', 'default.json'), 'utf8')) as { token: string; browserSignIn: { keyId: string } };
      const record = h.runtime.service.model().records.get(saved.browserSignIn.keyId);
      assert.equal(record?.name, 'tdx e2e');
      assert.equal(record?.owner.userId, MEMBER_USER);

      const logout = await invoke(['auth', 'logout', '--json'], env);
      assert.equal(logout.code, 0, logout.stderr);
      assert.equal((JSON.parse(logout.stdout) as { data: { remoteRevoked: boolean } }).data.remoteRevoked, true);
      assert.equal(h.runtime.service.model().records.get(saved.browserSignIn.keyId)?.status, 'revoked');
      assert.equal((await h.request('/control/v1/me', { headers: { authorization: `Bearer ${saved.token}` } })).status, 401);
    } finally {
      await gateway.close();
      await h.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['response', 'body'] as const)('reports unconfirmed sign-in when the gateway mints a token but the redemption %s is lost', async (fault) => {
    const h = await accessHarness({ dashboardAssets: { html: '<!doctype html>' } });
    const gateway = await loopback(h, fault);
    const directory = await mkdtemp(join(tmpdir(), 'tokedex-browser-sign-in-e2e-'));
    const tokenName = 'tdx interrupted sign-in';
    try {
      const env = { XDG_CONFIG_HOME: directory, HOME: directory, TOKEDEX_HOST: gateway.origin };
      const page = await dashboardSignIn(h, MEMBER_USER);
      let approval: Promise<Response> | undefined;
      const result = await invoke([...signIn, '--name', tokenName], env, (stderr) => {
        const code = /Enter this code in the browser: ([A-Z]{4}-[A-Z]{4})/u.exec(stderr)?.[1];
        approval ??= code === undefined ? undefined
          : h.request('/auth/v1/cli-sign-in/decide', { method: 'POST', headers: page, body: JSON.stringify({ userCode: code, decision: 'approve' }) });
      });
      assert.equal((await approval)?.status, 200);
      const tokens = [...h.runtime.service.model().records.values()].filter((record) => record.name === tokenName);
      assert.equal(tokens.length, 1, 'the gateway committed exactly one token');
      assert.equal(tokens[0]?.owner.userId, MEMBER_USER);
      assert.equal(result.code, 7, result.stderr);
      assert.equal(errorCode(result), 'SIGN_IN_DELIVERY_UNCONFIRMED');
      assert.match(result.stderr, /Account → Access tokens/u);
      assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /tokedex_mk_/u);
      await assert.rejects(stat(join(directory, 'tokedex', 'default.json')), { code: 'ENOENT' });
    } finally {
      await gateway.close();
      await h.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

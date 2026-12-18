import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it, test } from 'vitest';
import { MockAgent } from 'undici';
import { run } from '../dist/main.js';
import { DEFAULT_WORKSPACE_ID, PROJECT_WORKSPACE, accessHarness, mintManagementKey } from '../../gateway/src/access/control-plane.fixtures.js';
import type { AccessHarness } from '../../gateway/src/access/control-plane.fixtures.js';
import { mintInferenceKey } from '../../gateway/src/access/access.fixtures.js';
import { maskOutput, maskedValue } from './output-mask.js';
import { optionsFor, walkCommands } from './schema.js';

type Result = { code: number | null; stdout: string; stderr: string };
type Body = Record<string, unknown>;

const bearer = 'synthetic-cli-alerts-bearer';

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

function errorCode(result: Result): string {
  assert.equal(result.stdout, '');
  return String((JSON.parse(result.stderr) as { error: { code: string } }).error.code);
}

async function listen(server: Server): Promise<{ origin: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { origin: `http://127.0.0.1:${address.port}`,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); } };
}

/** Counts every request and answers none usefully: anything reaching it is a failure of the caller. */
async function countingServer() {
  let count = 0;
  const server = createServer((request, response) => { count += 1; request.resume(); response.writeHead(500); response.end(); });
  return { ...await listen(server), requests: () => count };
}


const alertCommands = [...walkCommands()].filter(({ path }) => path[0] === 'alerts' || path[0] === 'alert-channels');
const sessionOnly = alertCommands.filter(({ node }) => node.operation?.availability === 'session-only');
/** Required public flags only, with a placeholder id; never a destination or secret. */
const argsOf = ({ node, path }: (typeof alertCommands)[number]) => [...path, ...node.options.filter((option) => option.required).flatMap((option) => [`--${option.name}`, 'synthetic-public-id'])];


// Rows whose handler, not their guard, serves only the session that made the record. identity.test.ts proves this
// one against the assembled gateway harness; a new row needs the same harness proof before it is listed here.


test('no alert command accepts a URL, path, secret or destination input', () => {
  for (const { node, path } of sessionOnly) {
    const route = node.operation?.http.kind === 'fixed' ? node.operation.http.routes[0]! : '';
    assert.deepEqual(node.options.map((option) => option.name), route.includes('/:') ? ['id'] : [], path.join(' '));
    assert.match(node.description, /session-only/u); assert.match(node.description, /dashboard/u);
    assert.match(node.description, /bearer-only/u);
    assert.match(node.description, /--dry-run also refuses/u);
  }
  for (const { node, path } of alertCommands) for (const option of node.options) {
    assert.ok(!['url', 'path', 'json'].includes(option.type.kind), `${path.join(' ')} --${option.name}`);
    assert.doesNotMatch(option.name, /url|secret|token|password|email|code|webhook|key|value|file|stdin|destination|address/u);
    assert.ok(['filter', 'limit', 'workspace-id', 'cursor', 'id', 'all'].includes(option.name), `${path.join(' ')} --${option.name}`);
  }
});

describe('session-only alert administration refuses without any effect', () => {
  let server: Awaited<ReturnType<typeof countingServer>>;
  let config: string;
  beforeAll(async () => {
    server = await countingServer();
    config = await mkdtemp(join(tmpdir(), 'cli-alerts-session-'));
  });
  afterAll(async () => {
    await server.close();
    await rm(config, { recursive: true, force: true });
  });


  it('never opens saved custody: an unsafe or missing profile root that a bearer command trips over is never read', async () => {
    const unsafe = join(config, 'unsafe');
    await mkdir(join(unsafe, 'tokedex'), { recursive: true });
    await chmod(join(unsafe, 'tokedex'), 0o777);
    try {
      for (const root of [unsafe, join(config, 'missing-root')]) {
        const env = { TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: root };
        // Control: a bearer command with the same environment opens custody and fails on it.
        const control = await binary(['alerts', 'unread-count', '--json'], env);
        assert.equal(control.code, 1, control.stderr);
        assert.match(errorCode(control), /^PROFILE_/u);
        for (const command of sessionOnly) {
          const result = await binary([...argsOf(command), '--json'], env);
          assert.equal(result.code, 7, `${command.path.join(' ')}: ${result.stderr}`);
          assert.equal(errorCode(result), 'SESSION_REQUIRED');
        }
      }
      assert.equal(server.requests(), 0);
      assert.deepEqual(await readdir(join(unsafe, 'tokedex')), []);
    } finally { await rm(unsafe, { recursive: true, force: true }); }
  });

  it('keeps existing unavailable commands exactly as they were', async () => {
    const env = { TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: config };
    const unimplemented = ['api-keys', 'remove'];
    assert.equal([...walkCommands()].find(({ path }) => path.join(' ') === unimplemented.join(' '))?.node.operation?.availability, 'not-implemented');
    const gap = await binary([...unimplemented, '--id', 'synthetic-public-id', '--json'], env);
    assert.equal(gap.code, 7); assert.equal(errorCode(gap), 'NOT_IMPLEMENTED');
    assert.deepEqual(JSON.parse(gap.stderr), { error: { code: 'NOT_IMPLEMENTED', hint: 'Runtime execution is not implemented yet.',
      fix: 'Use --help, schema or completion to inspect the planned interface.' } });
    const pickup = await binary(['api-keys', 'pickup', '--id', 'synthetic-public-id', '--json'], env);
    assert.equal(pickup.code, 7);
    assert.deepEqual(JSON.parse(pickup.stderr), { error: { code: 'SESSION_REQUIRED',
      hint: 'Key pickup requires the holder\'s interactive dashboard session; this CLI is bearer-only.',
      fix: 'Use the gateway dashboard as the holder. No request was sent; bearer credentials cannot bypass session-only authorization.' } });
    assert.equal(server.requests(), 0);
    assert.deepEqual(await readdir(config), []);
  });

  it('refuses a session-only write before any jq preflight, while other writes keep it', async () => {
    const env = { TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: config };
    const withoutJq = { ...env, PATH: config };
    for (const [args, environment] of [[['alert-channels', 'create', '--json', '--jq', '.'], withoutJq],
      [['alert-channels', 'remove', '--id', 'synthetic-public-id', '--json', '--jq', '.'], withoutJq],
      [['alert-channels', 'create', '--json', '--jq', 'INVALID_FILTER('], env]] as const) {
      const result = await binary(args, environment);
      assert.equal(result.code, 7, result.stderr); assert.equal(errorCode(result), 'SESSION_REQUIRED');
    }
    // Control: the preflight still runs first for the existing pickup refusal.
    const pickup = await binary(['api-keys', 'pickup', '--id', 'synthetic-public-id', '--json', '--jq', '.'], withoutJq);
    assert.equal(pickup.code, 7); assert.equal(errorCode(pickup), 'JQ_UNAVAILABLE');
    assert.equal(server.requests(), 0);
    assert.deepEqual(await readdir(config), []);
  });
});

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

describe('alert inbox replies are masked, validated and fail closed', () => {
  let stub: Awaited<ReturnType<typeof stubGateway>>;
  let config: string;
  const reviewBearer = 'synthetic-review-bearer';
  const encodedBearer = reviewBearer.replaceAll('e', '%65');
  const doubleEncodedBearer = reviewBearer.replaceAll('e', '%2565');
  const credentialShaped = 'rotate tokedex_mk_SYNTHETIC_REVIEW_ONLY_NOT_A_CREDENTIAL';
  const leaks = new RegExp(`${reviewBearer}|${encodedBearer}|${doubleEncodedBearer}|SYNTHETIC_REVIEW|Bearer synthetic`, 'u');
  const alert = {
    object: 'spend_alert', id: 'alr_synthetic', createdAt: '2026-09-29T12:00:00.000Z', observedAt: '2026-09-29T12:00:00.000Z',
    read: false, threshold: 50, crossed: [50], percent: 60, exhausted: false, spent: { amount: '6.000000', currency: 'USD' },
    period: { start: '2026-09-01T00:00:00.000Z', end: '2026-10-01T00:00:00.000Z' },
    budget: { id: 'bud_synthetic', window: 'month', target: { kind: 'workspace', id: 'ws_synthetic' }, appliesVia: 'explicit',
      limit: { amount: '10.000000', currency: 'USD' }, thresholds: [50], exists: true },
    affected: { kind: 'workspace', id: 'ws_synthetic', name: 'rotate tokedex_ik_ keys', workspace: { id: 'ws_synthetic', name: 'tokedex_mk_ team' } },
    links: { spend: '/spend/?ws=ws_synthetic&month=2026-09', fallback: null },
  };
  type Alert = typeof alert;
  const withName = (name: string, workspaceName = alert.affected.workspace.name): Alert =>
    ({ ...alert, affected: { ...alert.affected, name, workspace: { ...alert.affected.workspace, name: workspaceName } } });
  const withLinks = (spend: string, fallback: string | null = null) => ({ ...alert, links: { spend, fallback } });
  // Deeper than the masker inspects, inside a field the projection drops.
  let deep: unknown = 'synthetic-leaf';
  for (let level = 0; level < 40; level++) deep = [deep];
  const cursor2048 = 'A'.repeat(2048);
  const env = () => ({ TOKEDEX_TOKEN: reviewBearer, TOKEDEX_HOST: stub.origin, HOME: config, XDG_CONFIG_HOME: config });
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
    config = await mkdtemp(join(tmpdir(), 'cli-alerts-replies-'));
  });
  afterAll(async () => {
    await stub.close();
    await rm(config, { recursive: true, force: true });
  });


  it('masks credential-shaped values and encoded bearer echoes in names', async () => {
    for (const [name, workspaceName] of [[credentialShaped, 'Project'], ['Project', 'Bearer synthetic-other-value'],
      [`holder ${encodedBearer}`, 'Project'], ['Project', `team ${doubleEncodedBearer}`]]) {
      const result = await send(['alerts', 'list'], 200, { object: 'list', data: [withName(name!, workspaceName)] });
      assert.equal(result.code, 0, `${name} ${workspaceName}: ${result.stderr}`);
      const [shown] = (JSON.parse(result.stdout) as { data: { alerts: Body[] } }).data.alerts;
      const affected = shown!['affected'] as { name: string; workspace: { name: string } };
      assert.deepEqual([affected.name, affected.workspace.name],
        [name === 'Project' ? 'Project' : '█', workspaceName === 'Project' ? 'Project' : '█']);
    }
    // A secret named anywhere in the reply, even in a dropped field, is masked where it is echoed.
    const result = await send(['alerts', 'list'], 200, { object: 'list', data: [{ ...withName('synthetic-named-echo'), sessionToken: 'synthetic-named-echo' }] });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(((JSON.parse(result.stdout) as { data: { alerts: Body[] } }).data.alerts[0]!['affected'] as Body)['name'], '█');
    assert.doesNotMatch(result.stdout, /synthetic-named-echo|sessionToken/u);
  });

  it('masks relative links that carry secrets, and refuses absolute links, bearer echoes and unusable cursors', async () => {
    const list = (body: Body) => send(['alerts', 'list'], 200, { object: 'list', data: [alert], ...body });
    for (const [spend, fallback] of [['/spend/?token=tokedex_mk_SYNTHETIC_REVIEW_ONLY_NOT_A_CREDENTIAL', null],
      [`/spend/?ws=${encodedBearer}`, null], ['/spend/', `/api-keys/?ws=${doubleEncodedBearer}`]] as const) {
      const result = await list({ data: [withLinks(spend, fallback)] });
      assert.equal(result.code, 0, `${spend}: ${result.stderr}`);
      const [shown] = (JSON.parse(result.stdout) as { data: { alerts: Body[] } }).data.alerts;
      assert.deepEqual(shown!['links'], spend === '/spend/' ? { spend: '/spend/', fallback: '█' } : { spend: '█', fallback: null });
    }
    for (const reply of [
      { data: [withName(`holder ${reviewBearer}`)] },
      { data: [withLinks('/spend/', 'https://example.invalid/?token=tokedex_mk_SYNTHETIC_REVIEW_ONLY_NOT_A_CREDENTIAL')] },
      { data: [withLinks('https://example.invalid/?token=tokedex_mk_SYNTHETIC_REVIEW_ONLY_NOT_A_CREDENTIAL')] },
      { data: [withLinks('https://example.invalid/spend/')] },
      { data: [withLinks('//example.invalid/spend/')] },
      { data: [withLinks('/spend/\\example')] },
      { nextCursor: `x${reviewBearer}` },
      { nextCursor: 'tokedex_mk_SYNTHETICREVIEWONLY' },
      { nextCursor: 'not/a/cursor' },
      { nextCursor: `${cursor2048}A` },
      { nextCursor: null },
    ]) {
      const result = await list(reply);
      assert.equal(result.code, 7, `${JSON.stringify(reply).slice(0, 120)}: ${result.stderr}`);
      assert.equal(errorCode(result), 'INVALID_RESPONSE');
    }
    const valid = await list({ nextCursor: cursor2048 });
    assert.equal(valid.code, 0, valid.stderr);
    assert.equal((JSON.parse(valid.stdout) as { data: Body }).data['nextCursor'], cursor2048);
  });

  it('keeps a sealed-style cursor that trips the broad credential pattern, and refuses one that echoes a learned alias', async () => {
    const sealed = 'BNNqyyOltokedex_v5_4a8eEpOpwjBP8WFdOsCjk8OGWvFisNaIofLAesakhGkxi-XIX3oo7yFDRxUWjqy8AKU_AzsCfl5p2L5c0ufFdNNyDHjN4xCuYxoHjShUwBCR7huRy_hmHcKBYBGJRWzk_bOFrYLw';
    assert.equal(maskOutput(sealed), maskedValue, 'the broad pattern alone would hide this cursor');
    const list = await send(['alerts', 'list'], 200, { object: 'list', data: [alert], nextCursor: sealed });
    assert.equal(list.code, 0, list.stderr);
    assert.equal((JSON.parse(list.stdout) as { data: Body }).data['nextCursor'], sealed);
    assert.deepEqual((JSON.parse(list.stdout) as { data: { alerts: Body[] } }).data.alerts[0]!['affected'], alert.affected);
    const all = await send(['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 2, more: true, nextCursor: sealed });
    assert.equal(all.code, 0, all.stderr);
    assert.deepEqual((JSON.parse(all.stdout) as { data: Body }).data, { marked: 2, more: true, nextCursor: sealed, preview: null });
    const alias = 'c3ludGhldGljLWFsaWFzLXNlZWQ';
    // An alias sent percent-encoded is learned in decoded form too, which a cursor can carry (- is a cursor character).
    const encodedAlias = 'c3ludGhldGlj%2DZW5jb2RlZA';
    for (const [args, body, code, error] of [
      [['alerts', 'list'], { object: 'list', data: [alert], sessionToken: alias, nextCursor: alias }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], { object: 'list', data: [{ ...alert, sessionToken: alias }, alert], nextCursor: alias }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], { object: 'list', data: [{ ...alert, sessionToken: encodedAlias }], nextCursor: decodeURIComponent(encodedAlias) }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'mark-read', '--all'], { object: 'alert_read', marked: 1, more: true, sessionToken: alias, nextCursor: alias }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
    ] as const) {
      const result = await send(args, 200, body);
      assert.equal(result.code, code, `${JSON.stringify(body).slice(0, 120)}: ${result.stderr}`);
      assert.equal(errorCode(result), error);
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(String(body.nextCursor), 'u'));
    }
  });

  it('masks Bearer text in names in place and never renames or collides the projection\'s keys', async () => {
    const key = { ...alert, id: 'alr_synthetic-key', affected: { kind: 'key', id: 'ik_synthetic', name: 'Bearer ffe', workspace: alert.affected.workspace } };
    for (const name of ['Bearer ffe', 'Bearer a']) {
      const result = await send(['alerts', 'list'], 200, { object: 'list', data: [{ ...key, affected: { ...key.affected, name } }, alert] });
      assert.equal(result.code, 0, `${name}: ${result.stderr}`);
      const [shown, other] = (JSON.parse(result.stdout) as { data: { alerts: Body[] } }).data.alerts;
      assert.deepEqual(Object.keys(shown!), Object.keys(other!));
      assert.deepEqual(shown!['affected'], { ...key.affected, name: '█' });
      assert.deepEqual(other!['affected'], alert.affected);
    }
    // An alias of eight or more characters that is also a projection key masks values that echo it, never the key.
    const long = await send(['alerts', 'list'], 200, { object: 'list', data: [
      { ...key, affected: { ...key.affected, name: 'Bearer affected' } }, withName('affected team'), withName('Bearer affected-xyz'), withName('see affected-xyz')] });
    assert.equal(long.code, 0, long.stderr);
    const shown = (JSON.parse(long.stdout) as { data: { alerts: Body[] } }).data.alerts;
    for (const entry of shown) assert.deepEqual(Object.keys(entry), Object.keys(shown[0]!));
    assert.deepEqual(shown.map((entry) => (entry['affected'] as Body)['name']), ['█', '█', '█', '█']);
    assert.deepEqual(shown.map((entry) => (entry['affected'] as Body)['kind']), ['key', 'workspace', 'workspace', 'workspace']);
  });

  it('masks an echo of a secret learned from another alert\'s dropped field', async () => {
    const secret = 'BareSyntheticSecretValue42';
    const result = await send(['alerts', 'list'], 200, { object: 'list', data: [
      { ...withName('ops'), id: 'alr_synthetic-a', sessionToken: secret }, { ...withName(`contact ${secret}`), id: 'alr_synthetic-b' }] });
    assert.equal(result.code, 0, result.stderr);
    const [a, b] = (JSON.parse(result.stdout) as { data: { alerts: Body[] } }).data.alerts;
    assert.equal((a!['affected'] as Body)['name'], 'ops');
    assert.equal((b!['affected'] as Body)['name'], '█');
    assert.doesNotMatch(result.stdout, new RegExp(secret, 'u'));
  });


  it('prints a key alert\'s own key id links, and masks a link that names another key or belongs to another alert kind', async () => {
    const own = '01JD8X3K9QW8R5T2V7N4M6PABC'; const other = '01JD8X3K9QW8R5T2V7N4M6PXYZ';
    const keyAlert = (kind: string, spend: string | null, fallback: string | null) => ({ ...alert, id: 'alr_synthetic-own-key',
      affected: { kind, id: own, name: 'bot', workspace: { id: 'ws_synthetic', name: 'Project' } }, links: { spend, fallback } });
    const shown = async (entry: Body) => {
      const result = await send(['alerts', 'list'], 200, { object: 'list', data: [entry] });
      assert.equal(result.code, 0, result.stderr);
      return [(JSON.parse(result.stdout) as { data: { alerts: Body[] } }).data.alerts[0]!['links'], result.stdout] as const;
    };
    const spend = (id: string) => `/spend/?ws=ws_synthetic&month=2026-09&by=model&spendKey=${id}`;
    const fallback = (id: string) => `/api-keys/?ws=ws_synthetic&key=${id}&type=inference`;
    for (const links of [{ spend: spend(own), fallback: null }, { spend: null, fallback: fallback(own) }]) {
      assert.deepEqual((await shown(keyAlert('key', links.spend, links.fallback)))[0], links);
    }
    for (const [kind, link, field] of [['key', spend(other), 'spend'], ['key', fallback(other), 'fallback'], ['key', `${spend(own)}&spendKey=${other}`, 'spend'],
      ['workspace', spend(own), 'spend']] as const) {
      const [links, stdout] = await shown(keyAlert(kind, field === 'spend' ? link : null, field === 'fallback' ? link : null));
      assert.equal((links as Body)[field], '█', link);
      assert.doesNotMatch(stdout, new RegExp(other, 'u'));
    }
  });

  it('masks each alert under its own work budget, so a large valid page lists whole', async () => {
    // About 100 learned aliases times about 6,000 characters per alert: well inside one alert's budget, but several
    // times the budget if the whole page were masked in one call.
    const row = (n: number) => ({ ...withName(`team ${n} ${'synthetic page text '.repeat(150)}`, `space ${n} ${'synthetic page text '.repeat(150)}`),
      id: `alr_synthetic-page-${n}`, sessionToken: `synthetic-row-secret-${String(n).padStart(4, '0')}` });
    const body = { object: 'list', data: Array.from({ length: 100 }, (_, n) => row(n)) };
    const size = Buffer.byteLength(JSON.stringify(body));
    assert.ok(size > 512 * 1024 && size < 1024 * 1024, `bounded below the CLI's response limit: ${size}`);
    const result = await send(['alerts', 'list'], 200, body);
    assert.equal(result.code, 0, result.stderr);
    const shown = (JSON.parse(result.stdout) as { data: { alerts: Body[] } }).data.alerts;
    assert.deepEqual(shown.map((entry) => entry['id']), body.data.map((entry) => entry.id));
    assert.deepEqual(shown.map((entry) => entry['affected']), body.data.map((entry) => entry.affected));
    assert.doesNotMatch(result.stdout, /synthetic-row-secret/u);
  });


  it('fails closed when a reply trips a masking limit', async () => {
    const tokens = Object.fromEntries(Array.from({ length: 1100 }, (_, n) => [`token${n}`, `secret value ${String(n).padStart(4, '0')}`]));
    const work = Object.fromEntries(Array.from({ length: 1000 }, (_, n) => [`token${n}`, `secret value ${String(n).padStart(4, '0')}`]));
    // Only size limits (secret count, work budget) suggest a smaller page; too deep a reply is refused plainly.
    for (const [args, body, code, error, hint] of [
      [['alerts', 'list'], { object: 'list', data: [{ ...alert, extra: deep }] }, 7, 'INVALID_RESPONSE', false],
      [['alerts', 'list'], { object: 'list', data: [alert], extra: tokens }, 7, 'INVALID_RESPONSE', true],
      [['alerts', 'list'], { object: 'list', data: [{ ...withName('n'.repeat(4096), 'w'.repeat(4096)), extra: work }] }, 7, 'INVALID_RESPONSE', true],
      [['alerts', 'unread-count'], { object: 'alert_unread_count', count: 1, capped: false, extra: deep }, 7, 'INVALID_RESPONSE', false],
      [['alerts', 'mark-read', '--id', 'alr_synthetic'], { object: 'alert_read', marked: 1, more: false, extra: deep }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID', false],
      // With nothing to mask, a limit reached while learning aliases still refuses the reply.
      [['alerts', 'list'], { object: 'list', data: [], extra: deep }, 7, 'INVALID_RESPONSE', false],
      [['alerts', 'list'], { object: 'list', data: [], extra: tokens }, 7, 'INVALID_RESPONSE', true],
      [['alerts', 'mark-read', '--id', 'alr_synthetic'], { object: 'alert_read', marked: 0, more: false, extra: deep }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID', false],
    ] as const) {
      const result = await send(args, 200, body);
      assert.equal(result.code, code, `${args.join(' ')}: ${result.stdout.slice(0, 200)}${result.stderr}`);
      assert.equal(errorCode(result), error);
      assert.equal(/smaller --limit/u.test(result.stderr), hint, result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /secret value|nnnnnnnn/u);
    }
    // unread-count goes through the masker too: a bearer echo in its object tag is not the expected tag.
    const echoed = await send(['alerts', 'unread-count'], 200, { object: `alert_unread_count ${reviewBearer}`, count: 1, capped: false });
    assert.equal(echoed.code, 7); assert.equal(errorCode(echoed), 'INVALID_RESPONSE');
  });

  it('refuses malformed replies and passes a valid mark-all continuation through once', async () => {
    const cases: readonly [readonly string[], number, unknown, number, string][] = [
      [['alerts', 'list'], 200, { object: 'alerts', data: [alert] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, read: 'no' }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, object: 'alert' }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, threshold: '50' }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, spent: { amount: 'six dollars', currency: 'USD' } }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, links: '/spend/' }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, links: { spend: 7, fallback: null } }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [alert], nextCursor: reviewBearer }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'mark-read', '--id', 'alr_synthetic'], 200, { object: 'alert_reads', marked: 1, more: false }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--id', 'alr_synthetic'], 200, { object: 'alert_read', marked: 1, more: 'false' }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 1, more: 'true', nextCursor: 'c3ludGhldGlj' }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, createdAt: 'yesterday' }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, period: { start: '2026-09-01', end: null } }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, budget: { ...alert.budget, window: 'fortnight' } }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'list'], 200, { object: 'list', data: [{ ...alert, affected: { ...alert.affected, kind: 'team' } }] }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'unread-count'], 200, { object: 'alert_unread_count', count: 1.5, capped: false }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'unread-count'], 200, { object: 'list', count: 1, capped: false }, 7, 'INVALID_RESPONSE'],
      [['alerts', 'mark-read', '--id', 'alr_synthetic'], 200, { object: 'alert_read', marked: 1.5, more: false }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 1, more: true }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 1, more: false, nextCursor: 'c3ludGhldGlj' }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 1, more: true, nextCursor: 'not/a/cursor' }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 1, more: true, nextCursor: `${cursor2048}A` }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 1, more: true, nextCursor: `c${reviewBearer}` }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 1, more: true, nextCursor: 'tokedex_mk_SYNTHETICREVIEWONLY' }, 1, 'CHANGE_APPLIED_RESPONSE_INVALID'],
      [['alerts', 'mark-read', '--id', 'alr_synthetic'], 503, { error: { code: 'unavailable' } }, 7, 'GATEWAY_UNAVAILABLE'],
    ];
    for (const [args, status, body, code, error] of cases) {
      const result = await send(args, status, body);
      assert.equal(result.code, code, `${args.join(' ')} ${JSON.stringify(body).slice(0, 160)}: ${result.stderr}`);
      assert.equal(errorCode(result), error);
      assert.doesNotMatch(result.stderr, /"unavailable"/u);
      if (status === 503) assert.match(result.stderr, /write outcome may be unknown/u);
    }
    for (const nextCursor of ['c3ludGhldGljLW5leHQ', cursor2048]) {
      const before = stub.received.length;
      const result = await send(['alerts', 'mark-read', '--all'], 200, { object: 'alert_read', marked: 3, more: true, nextCursor });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual((JSON.parse(result.stdout) as { data: Body }).data, { marked: 3, more: true, nextCursor, preview: null });
      assert.deepEqual(stub.received.slice(before), [{ method: 'POST', path: '/control/v1/alerts/read', body: { all: true } }]);
    }
    assert.deepEqual(await readdir(config), []);
  });
});

describe('alerts list counts a known bearer\'s body positions across the whole page, against an assembled loopback gateway', () => {
  let h: AccessHarness;
  let gateway: Awaited<ReturnType<typeof loopbackGateway>>;
  let config: string;
  let mock: MockAgent;
  const readers: { token: string; body: string }[] = [];
  const USD = 1_000_000_000;
  // The most body positions a v2 token may show with 128 bits unseen, its CRC-32 checksum counted as known.
  const v2Limit = 43 - Math.ceil((128 + 32) / Math.log2(62));

  // A key named `name`, and a spend alert raised for it.
  async function keyAlert(code: string, name: string): Promise<void> {
    const key = await mintInferenceKey(h.runtime.service, { type: 'inference', name, owner: { kind: 'service', userId: null, workspaceId: PROJECT_WORKSPACE }, expiresAt: null, allowedModels: null });
    const alertId = `alr_01J9${code}${'0'.repeat(20)}`;
    const recorded = await h.runtime.alertStore.recordCrossing({
      alertId, budgetId: `bud_01J9${code}${'0'.repeat(20)}`, window: 'month', windowStart: Date.UTC(2026, 8, 1),
      scope: { kind: 'key', id: key.keyId }, thresholds: [50], budgetThresholds: [50], spentNanoUsd: 6 * USD, limitNanoUsd: 10 * USD, exhausted: false,
      observedAt: h.now, detectedBy: 'synthetic-replica', deliveries: [],
      subject: { target: { kind: 'key', id: key.keyId }, appliesVia: 'explicit', workspaceId: PROJECT_WORKSPACE, budgetWorkspaceId: PROJECT_WORKSPACE,
        keyOwnerUserId: null, names: { workspace: null, key: name } },
    });
    assert.equal(recorded.alert?.alertId, alertId);
  }
  async function names(reader: number): Promise<string[]> {
    const result = await binary(['alerts', 'list', '--json'], { TOKEDEX_TOKEN: readers[reader]!.token, TOKEDEX_HOST: gateway.origin, HOME: config, XDG_CONFIG_HOME: config });
    assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
    return ((JSON.parse(result.stdout) as { data: { alerts: Body[] } }).data.alerts).map((alert) => (alert['affected'] as Body)['name'] as string).toReversed();
  }

  beforeAll(async () => {
    config = await mkdtemp(join(tmpdir(), 'cli-alerts-exposure-'));
    mock = new MockAgent();
    mock.disableNetConnect();
    h = await accessHarness({ dashboardAssets: { html: '<!doctype html>' },
      alerts: { slackDispatcher: mock, slackApiDispatcher: mock, loadMailer: () => Promise.reject(new Error('no mail in this test')) } });
    gateway = await loopbackGateway(h);
    for (let n = 0; n < 3; n++) {
      const { token } = await mintManagementKey(h, [{ permissions: ['budgets.read', 'budgets.manage', 'spend.read'], scope: {} }]);
      const body = /^tokedex_mk_[0-9A-HJKMNP-TV-Z]{26}_([0-9A-Za-z]{43})[0-9A-Za-z]{6}$/u.exec(token)?.[1];
      assert.ok(body !== undefined, 'a v2 management token');
      readers.push({ token, body });
    }
    const [a, b, c] = readers.map(({ body }) => body);
    // Reader 0's head and tail at the limit in two alerts; reader 1's head alone; reader 2's two 8-character fragments.
    await keyAlert('DA', a!.slice(0, v2Limit));
    await keyAlert('DB', a!.slice(43 - v2Limit));
    await keyAlert('DC', b!.slice(0, v2Limit));
    await keyAlert('DD', c!.slice(0, 8));
    await keyAlert('DE', c!.slice(30, 38));
  });
  afterAll(async () => {
    await gateway.close();
    await h.close();
    await mock.close();
    await rm(config, { recursive: true, force: true });
  });

  it('masks every alert name showing a body its page shows past the limit, the earlier alert included, and only for that reader', async () => {
    const shown = readers.map(({ body }) => body);
    const [a, b, c] = shown;
    const names0 = [a!.slice(0, v2Limit), a!.slice(43 - v2Limit), b!.slice(0, v2Limit), c!.slice(0, 8), c!.slice(30, 38)];
    // Two alerts of reader 0's own bearer show 32 positions together, so both mask; to anyone else they are opaque.
    assert.deepEqual(await names(0), [maskedValue, maskedValue, ...names0.slice(2)]);
    assert.deepEqual(await names(1), names0);
    assert.deepEqual(await names(2), names0);
  });

  it('refuses a page whose nextCursor takes the bearer\'s body past the limit together with an alert name', async () => {
    const stub = await stubGateway();
    try {
      const { token, body } = readers[0]!;
      const alert = { object: 'spend_alert', id: 'alr_synthetic', createdAt: '2026-09-29T12:00:00.000Z', observedAt: '2026-09-29T12:00:00.000Z',
        read: false, threshold: 50, crossed: [50], percent: 60, exhausted: false, spent: { amount: '6.000000', currency: 'USD' },
        period: { start: '2026-09-01T00:00:00.000Z', end: '2026-10-01T00:00:00.000Z' },
        budget: { id: 'bud_synthetic', window: 'month', target: { kind: 'workspace', id: 'ws_synthetic' }, appliesVia: 'explicit',
          limit: { amount: '10.000000', currency: 'USD' }, thresholds: [50], exists: true },
        affected: { kind: 'workspace', id: 'ws_synthetic', name: body.slice(0, v2Limit), workspace: { id: 'ws_synthetic', name: 'Project' } },
        links: { spend: '/spend/?ws=ws_synthetic&month=2026-09', fallback: null } };
      const list = async (nextCursor: string) => {
        stub.reply(200, { object: 'list', data: [alert], nextCursor });
        return binary(['alerts', 'list', '--json'], { TOKEDEX_TOKEN: token, TOKEDEX_HOST: stub.origin, HOME: config, XDG_CONFIG_HOME: config });
      };
      const refused = await list(body.slice(43 - v2Limit));
      assert.equal(refused.code, 7, refused.stderr); assert.equal(errorCode(refused), 'INVALID_RESPONSE'); assert.equal(refused.stdout, '');
      // A cursor repeating the name's positions adds none, so the page prints whole.
      const shown = await list(body.slice(0, v2Limit));
      assert.equal(shown.code, 0, shown.stderr);
      assert.deepEqual((JSON.parse(shown.stdout) as { data: Body }).data['nextCursor'], body.slice(0, v2Limit));
    } finally { await stub.close(); }
  });
});

describe('cursors that start with a dash pass as values, while known flags stay flags', () => {
  let stub: Awaited<ReturnType<typeof stubGateway>>;
  let config: string;
  const env = () => ({ TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: stub.origin, HOME: config, XDG_CONFIG_HOME: config });
  beforeAll(async () => {
    stub = await stubGateway();
    config = await mkdtemp(join(tmpdir(), 'cli-alerts-dash-'));
  });
  afterAll(async () => {
    await stub.close();
    await rm(config, { recursive: true, force: true });
  });



  it('previews a mark-all cursor starting with - with no request', async () => {
    const before = stub.received.length;
    const result = await binary(['alerts', 'mark-read', '--all', '--cursor', '-c3ludGhldGljLWRhc2g', '--dry-run', '--json'], env());
    assert.equal(result.code, 0, result.stderr);
    const request = ((JSON.parse(result.stdout) as { data: Body }).data['preview'] as Body)['request'] as Body;
    assert.equal(request['cursor'], '-c3ludGhldGljLWRhc2g');
    assert.equal(stub.received.length, before);
  });

});

describe('a write option left without a value before a mistyped flag never reaches the gateway', () => {
  let server: Awaited<ReturnType<typeof countingServer>>;
  let config: string;
  let inputs: string;
  const noProxy = process.env.no_proxy;
  // Known when the cases are built; created in before().
  const bodies = join(tmpdir(), `cli-alerts-typo-bodies-${process.pid}-${Date.now()}`);
  const typos = ['--dry-rn', '--dryrun', '--hepl'];
  // Each implemented write's value-taking options (its own, then the global --host, --profile, --json, --jq and --timeout),
  // with valid synthetic arguments as [flag, value?] entries; the option under test is dropped from them, with any
  // it conflicts with. Booleans take no value. --cursor is left out: a base64url cursor may start with a dash, so it
  // takes one, and the mark-read case is proven against the gateway below. Integer options and --amount take a
  // dash-led token only when a digit follows the dash, which no flag does.
  const global = ['host', 'profile', 'json', 'jq', 'timeout'];
  const budget = 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y3';
  const model = 'synthetic/model';
  const revision = 'synthetic-revision';
  const stagedId = 'stg_SYNTHETICstagedChange0';
  const cases: Record<string, { base: readonly (readonly string[])[]; options: readonly string[] }> = {
    'gateway run': { base: [], options: global },
    'auth login': { base: [['--method', 'browser'], ['--name', 'synthetic-name'], ['--expires-in', '7d']], options: ['method', 'name', 'expires-in', 'value-file', ...global] },
    'auth logout': { base: [], options: global },
    api: { base: [['POST'], ['/synthetic']], options: ['field', 'input', ...global] },
    'providers keys set': { base: [['--name', 'synthetic-name'], ['--value-env', 'SYNTHETIC_VALUE']],
      options: ['name', 'value-file', 'value-env', 'setting', 'field-env', ...global] },
    'providers keys remove': { base: [['--name', 'synthetic-name']], options: ['name', ...global] },
    'api-keys create': { base: [['--name', 'synthetic-name'], ['--all-models'], ['--secretless']],
      options: ['name', 'allowed-model', 'allowed-provider', 'description', 'expires-at', 'token-file', 'owner', ...global] },
    'api-keys edit': { base: [['--id', 'synthetic-public-id'], ['--all-providers']], options: ['id', 'allowed-provider', ...global] },
    'api-keys revoke': { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] },
    'api-keys enable': { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] },
    'api-keys disable': { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] },
    'api-keys rotate': { base: [['--id', 'synthetic-public-id'], ['--token-file', join(bodies, 'never-created.key')]], options: ['id', 'token-file', 'grace', ...global] },
    'alerts mark-read': { base: [['--all']], options: ['id', 'workspace-id', ...global] },
    open: { base: [['--no-browser']], options: global },
    'users enable': { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] },
    'users disable': { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] },
    'users role': { base: [['--id', 'synthetic-public-id'], ['--role-id', 'synthetic-role']], options: ['id', 'role-id', 'workspace-id', ...global] },
    'invites create': { base: [['--target', '{"role":"synthetic-role"}'], ['--secretless']], options: ['target', 'email', 'expires-in-hours', 'token-file', ...global] },
    'invites regenerate': { base: [['--id', 'synthetic-public-id'], ['--secretless']], options: ['id', 'expires-in-hours', 'token-file', ...global] },
    'invites revoke': { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] },
    'observability set': { base: [['--enabled', 'true']], options: ['enabled', ...global] },
    ...Object.fromEntries(['models providers enable', 'models providers disable', 'models providers edits remove', 'models routers remove', 'models routers edits remove',
      'models routers strategies remove', 'pricing overrides remove'].map((command) => [command, { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] }])),
    'models providers edit': { base: [['--id', 'synthetic-public-id'], ['--enabled', 'true'], ['--listed', 'true'], ['--default-order']],
      options: ['id', 'enabled', 'listed', 'provider-order', ...global] },
    'models routers edit': { base: [['--id', 'synthetic-public-id'], ['--enabled', 'true'], ['--listed', 'true']], options: ['id', 'enabled', 'listed', ...global] },
    'models toggle': { base: [['--body-file', join(bodies, 'toggles.json')]], options: ['body-file', ...global] },
    'models custom create': { base: [['--provider', 'synthetic'], ['--provider-model', 'synthetic-upstream'], ['--id', 'synthetic/model'], ['--price-input', '1'], ['--price-output', '2']],
      options: ['provider', 'provider-model', 'id', 'api', 'max-output-tokens', 'inputs', 'price-input', 'price-output', 'price-cached-input', 'price-cache-write', 'price-cache-write-long', 'body-file', ...global] },
    'models custom edit': { base: [['--id', model], ['--provider', 'synthetic'], ['--revision', revision], ['--body-file', join(bodies, 'hosted-custom-model.json')]],
      options: ['id', 'provider', 'revision', 'body-file', ...global] },
    'models custom visibility': { base: [['--id', model], ['--listed', 'true'], ['--expected-listed', 'false']], options: ['id', 'listed', 'expected-listed', ...global] },
    'models custom qualify': { base: [[model], ['--provider', 'synthetic'], ['--cap-usd', '0.10'], ['--workspace', 'ws_synthetic'], ['--consent']], options: ['provider', 'cap-usd', 'workspace', ...global] },
    'models custom qualify cancel': { base: [[model], ['--provider', 'synthetic'], ['--run-id', '00000000-0000-4000-8000-000000000001']], options: ['provider', 'run-id', ...global] },
    'models custom remove': { base: [['--id', model], ['--provider', 'synthetic'], ['--revision', revision]], options: ['id', 'provider', 'revision', ...global] },
    'models routers set': { base: [['--id', 'synthetic-public-id'], ['--body-file', join(bodies, 'body.json')]], options: ['id', 'body-file', ...global] },
    'models routers strategies set': { base: [['--id', 'synthetic-public-id'], ['--body-file', join(bodies, 'body.json')]], options: ['id', 'body-file', ...global] },
    'models aliases set': { base: [['--client-dialect', 'synthetic.dialect'], ['--address', 'synthetic-model'], ['--group', 'synthetic-group'],
      ['--replaces', 'synthetic-group'], ['--listed', 'true']], options: ['client-dialect', 'address', 'group', 'router', 'replaces', 'listed', ...global] },
    'models aliases remove': { base: [['--client-dialect', 'synthetic.dialect'], ['--address', 'synthetic-model']], options: ['client-dialect', 'address', ...global] },
    'pricing overrides set': { base: [['--provider', 'synthetic'], ['--model', 'synthetic-model'], ['--free']], options: ['provider', 'model', 'price-file', 'note', ...global] },
    'pricing overrides edit': { base: [['--id', 'synthetic-public-id'], ['--free']], options: ['id', 'price-file', 'note', ...global] },
    'pricing unpriced price': { base: [['--provider', 'synthetic'], ['--model', 'synthetic-model']], options: ['provider', 'model', ...global] },
    'workspaces create': { base: [['--name', 'synthetic-name']], options: ['name', 'slug', 'purpose', 'tags', 'guardrail', 'rules', 'budget', 'key-budget-default', ...global] },
    'workspaces edit': { base: [['--id', 'synthetic-public-id'], ['--name', 'synthetic-name'], ['--purpose', 'project']],
      options: ['id', 'name', 'purpose', 'tags', ...global] },
    'workspaces guardrail set': { base: [['--id', 'synthetic-public-id'], ['--guardrail', '{"keyBudgetMax":{"window":"month","limit":"1.00"}}'], ['--budget', '{"window":"month","limit":"1.00"}']],
      options: ['id', 'guardrail', 'budget', 'key-budget-default', 'clamp-expiry-days', 'acknowledge', ...global] },
    'workspaces rules set': { base: [['--id', 'synthetic-public-id'], ['--rules', '{"keyRpmMax":60}'], ['--key-budget-default', '{"window":"month","limit":"1.00"}']],
      options: ['id', 'rules', 'key-budget-default', 'clamp-expiry-days', 'acknowledge', ...global] },
    'workspaces pause': { base: [['--id', 'synthetic-public-id']], options: ['id', 'reason', 'acknowledge', ...global] },
    'workspaces idp-bindings add': { base: [['--id', 'synthetic-public-id'], ['--provider', 'synthetic'], ['--group', 'synthetic-group'], ['--role', 'developer'], ['--no-browser']],
      options: ['id', 'provider', 'group', 'role', 'budget', ...global] },
    'workspaces idp-bindings remove': { base: [['--id', 'synthetic-public-id'], ['--provider', 'synthetic'], ['--group', 'synthetic-group'], ['--no-browser']],
      options: ['id', 'provider', 'group', ...global] },
    'workspaces idp-bindings set': { base: [['--id', 'synthetic-public-id'], ['--bindings', '[]'], ['--no-browser']], options: ['id', 'bindings', ...global] },
    'idp-bindings stage': { base: [['--file', join(bodies, 'staged.json')], ['--no-browser']], options: ['file', ...global] },
    'staged-changes cancel': { base: [['--id', stagedId]], options: ['id', ...global] },
    ...Object.fromEntries(['workspaces resume', 'workspaces archive'].map((command) => [command, { base: [['--id', 'synthetic-public-id']], options: ['id', 'acknowledge', ...global] }])),
    'workspaces restore': { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] },
    'sso-providers check': { base: [['--id', 'synthetic-public-id']], options: ['id', ...global] },
    'budgets create': { base: [['--target-kind', 'user'], ['--target-id', 'usr_synthetic'], ['--window', 'day'], ['--limit', '1']],
      options: ['target-kind', 'target-id', 'within-workspace', 'window', 'limit', 'unknown-price', 'on-limit', 'alert-threshold', 'note', ...global] },
    'budgets edit': { base: [['--id', budget], ['--limit', '1']], options: ['id', 'limit', 'unknown-price', 'on-limit', 'alert-threshold', 'note', ...global] },
    'budgets remove': { base: [['--id', budget]], options: ['id', ...global] },
    'budgets adjust': { base: [['--id', budget], ['--amount', '1'], ['--reason-code', 'grant']],
      options: ['id', 'amount', 'reason-code', 'window-start', 'idempotency-key', ...global] },
  };
  const conflicts: Record<string, readonly string[]> = {
    'api-keys edit --allowed-provider': ['--all-providers'],
    'api-keys create --allowed-model': ['--all-models'], 'alerts mark-read --id': ['--all'], 'providers keys set --value-file': ['--value-env'],
    'api-keys create --token-file': ['--secretless'], 'invites create --token-file': ['--secretless'], 'invites regenerate --token-file': ['--secretless'],
    'models aliases set --router': ['--group'], 'models custom create --body-file': ['--provider', '--provider-model', '--id', '--price-input', '--price-output'], 'models providers edit --provider-order': ['--default-order'], 'pricing overrides set --price-file': ['--free'], 'pricing overrides edit --price-file': ['--free'],
    // A supplied token is token login's; browser sign-in refuses one.
    'auth login --value-file': ['--method', '--name', '--expires-in'],
  };
  const values = (): Record<string, string> => ({
    method: 'browser', 'expires-in': '7d', email: 'reader@example.test', field: 'name=value', name: 'synthetic-name', 'value-env': 'SYNTHETIC_VALUE',
    setting: 'SYNTHETIC_REGION=example-region', 'field-env': 'SYNTHETIC_COMPANION=SYNTHETIC_VALUE',
    'allowed-model': 'synthetic-model', 'allowed-provider': 'synthetic-provider', 'role-id': 'synthetic-role', description: 'synthetic description', id: 'synthetic-public-id',
    'workspace-id': 'ws_synthetic', profile: 'default', jq: '.', host: server.origin, 'expires-at': '2099-01-01T00:00:00Z',
    owner: '{"kind":"service","workspaceId":"ws_synthetic"}', target: '{"role":"synthetic-role"}', 'expires-in-hours': '1',
    'value-file': join(inputs, 'value'), input: join(inputs, 'body.json'), 'token-file': join(inputs, 'never-created'),
    enabled: 'true', listed: 'true', 'expected-listed': 'false', revision, 'client-dialect': 'synthetic.dialect', address: 'synthetic-model', group: 'synthetic-group',
    router: 'synthetic-team', replaces: 'synthetic-group', provider: 'synthetic', model: 'synthetic-model', note: 'synthetic note',
    'price-file': join(inputs, 'body.json'), 'body-file': join(inputs, 'body.json'), 'provider-model': 'synthetic-upstream',
    api: 'chat-completions', 'max-output-tokens': '16', inputs: 'image', 'price-input': '1', 'price-output': '2',
    'price-cached-input': '0.1', 'price-cache-write': '1.25', 'price-cache-write-long': '2',
    slug: 'synthetic-slug', purpose: 'project', tags: '["synthetic"]', guardrail: '{"keyBudgetMax":{"window":"month","limit":"1.00"}}', rules: '{"maxKeyLifetimeDays":30}', budget: '{"window":"month","limit":"1.00"}',
    'key-budget-default': '{"window":"month","limit":"1.00"}', 'clamp-expiry-days': '7', acknowledge: 'sha256:00', reason: 'synthetic reason',
    'target-kind': 'user', 'target-id': 'usr_synthetic', 'within-workspace': 'ws_synthetic', window: 'day', limit: '12.5',
    'cap-usd': '0.10', workspace: 'ws_synthetic', 'run-id': '00000000-0000-4000-8000-000000000001',
    'unknown-price': 'allow', 'on-limit': 'alert', 'alert-threshold': '40', amount: '-2.5', 'reason-code': 'refund',
    'window-start': '2026-09-01T00:00:00Z', 'idempotency-key': 'retry-synthetic', grace: '1h', 'provider-order': 'synthetic', timeout: '5',
    role: 'developer', bindings: '[]', file: join(bodies, 'staged.json'),
  });
  // The edited model id must match the declaration, and budget ids have their own grammar.
  const ids: Record<string, string> = { 'models custom edit': model, 'budgets edit': budget, 'budgets remove': budget, 'budgets adjust': budget, 'staged-changes cancel': stagedId };
  // The toggle and custom-model files have their own required shapes.
  const bodyFiles: Record<string, string> = {
    'models toggle': 'toggles.json', 'models custom create': 'custom-model.json', 'models custom edit': 'hosted-custom-model.json',
  };
  const writes = [...walkCommands()].filter(({ node }) => node.operation?.availability === 'implemented' && node.operation.effect !== 'read');
  const inventory = writes.flatMap(({ path, node }) => optionsFor(node)
    .filter((option) => option.type.kind !== 'boolean' && option.name !== 'cursor').map((option) => `${path.join(' ')} --${option.name}`));
  const env = () => ({ PATH: process.env.PATH, TOKEDEX_TOKEN: bearer, HOME: config, XDG_CONFIG_HOME: config, SYNTHETIC_VALUE: 'synthetic-provider-value' });
  async function check(args: readonly string[]): Promise<Result> {
    // The executable is exercised by the cursor and missing-value cases above.
    // Reuse its compiled entry point across the full command/option matrix.
    let stdout = '';
    let stderr = '';
    const code = await run(args, {
      stdout: (text) => { stdout += text; },
      stderr: (text) => { stderr += text; },
    }, env());
    assert.equal(stdout.includes(bearer) || stderr.includes(bearer), false);
    return { code, stdout, stderr };
  }
  beforeAll(async () => {
    // Count any unexpected write on the local stub even in a proxied environment.
    process.env.no_proxy = '127.0.0.1';
    server = await countingServer();
    config = await mkdtemp(join(tmpdir(), 'cli-alerts-typos-'));
    inputs = await mkdtemp(join(tmpdir(), 'cli-alerts-typo-inputs-'));
    await writeFile(join(inputs, 'value'), 'synthetic-provider-value', { mode: 0o600 });
    await writeFile(join(inputs, 'body.json'), '{"name":"value"}', { mode: 0o600 });
    await mkdir(bodies, { mode: 0o700 });
    await writeFile(join(bodies, 'body.json'), '{"name":"value"}', { mode: 0o600 });
    await writeFile(join(bodies, 'toggles.json'), '{"changes":[]}', { mode: 0o600 });
    await writeFile(join(bodies, 'staged.json'), '{"op":"idp_bindings","edits":[{"workspaceId":"ws_synthetic","bindings":[]}]}', { mode: 0o600 });
    await writeFile(join(bodies, 'custom-model.json'), JSON.stringify({ publicModelId: 'synthetic/model', baseUrl: 'https://synthetic.example.test/v1',
      upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions', price: { free: true } }), { mode: 0o600 });
    await writeFile(join(bodies, 'hosted-custom-model.json'), JSON.stringify({ publicModelId: model, provider: 'synthetic',
      upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions' }), { mode: 0o600 });
  });
  afterAll(async () => {
    if (noProxy === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = noProxy;
    await server.close();
    await rm(config, { recursive: true, force: true });
    await rm(inputs, { recursive: true, force: true });
    await rm(bodies, { recursive: true, force: true });
  });

  it('covers every value-taking option of every implemented write, and none but --cursor takes a mistyped flag as its value', async () => {
    // A new write or value-taking option without a case fails here.
    assert.deepEqual(Object.entries(cases).flatMap(([command, { options }]) => options.map((name) => `${command} --${name}`)).sort(), [...inventory].sort());
    const nodes = new Map(writes.map(({ path, node }) => [path.join(' '), node]));
    for (const [command, { base, options }] of Object.entries(cases)) {
      const local = command === 'gateway run';
      const defaults = local ? [['--json']] : [['--json'], ['--host', server.origin]];
      for (const name of options) {
        const flag = `--${name}`;
        const dropped = [flag, ...conflicts[`${command} ${flag}`] ?? []];
        const prefix = [...command.split(' '), ...[...base, ...defaults].filter(([entry]) => !dropped.includes(entry!)).flat()];
        // Control: with a value the same arguments parse (dry-run, so nothing is sent either way).
        const value = name === 'json' ? nodes.get(command)!.output.fields[0]!.name
          : name === 'body-file' && bodyFiles[command] !== undefined ? join(bodies, bodyFiles[command])
            : name === 'id' && ids[command] !== undefined ? ids[command] : values()[name]!;
        const control = await check([...prefix, flag, value, '--dry-run']);
        if (local && ['host', 'profile', 'timeout'].includes(name)) {
          // A valid value reaches the launcher's explicit refusal of connection flags.
          assert.equal(control.code, 2, flag);
          assert.equal(errorCode(control), 'USAGE');
          assert.match(control.stderr, /Gateway startup is local/u, flag);
        } else {
          assert.notEqual(control.code, 2, `${command} ${flag} control: ${control.stderr}`);
        }
        for (const typo of typos) {
          const result = await check([...prefix, flag, typo]);
          assert.equal(result.code, 2, `${command} ${flag} ${typo}: ${result.stdout}${result.stderr}`);
          assert.equal(errorCode(result), 'USAGE');
          if (local && name === 'jq') {
            // A foreground gateway rejects output options without spawning jq.
            assert.match(result.stderr, /Gateway startup is local/u);
            const preview = await check([...prefix, flag, typo, '--dry-run']);
            assert.equal(preview.code, 2);
            assert.equal(errorCode(preview), 'USAGE');
            assert.match(preview.stderr, /jq rejected the filter/u);
            continue;
          }
          // --jq takes the mistyped flag as its filter, which the write's jq preflight refuses before any request;
          // every other kind leaves it as a flag (--json is then bare), which the parser refuses as unknown.
          assert.match(result.stderr, name === 'jq' ? /jq rejected the filter/u : /Unknown flag/u, `${command} ${flag} ${typo}`);
        }
      }
    }
    // Positionals never take a dash-led token either: a missing positional before a typo is read as a flag.
    assert.deepEqual(writes.flatMap(({ path, node }) => node.arguments.map((argument) => `${path.join(' ')} ${argument.name}:${argument.type.kind}`)),
      ['api METHOD:enum', 'api path:string', 'models custom qualify publicModelId:string', 'models custom qualify cancel publicModelId:string', 'open page:enum']);
    for (const typo of typos) {
      for (const args of [['api', typo], ['api', 'POST', typo], ['models', 'custom', 'qualify', typo], ['models', 'custom', 'qualify', 'cancel', typo], ['open', '--no-browser', typo]]) {
        const result = await check([...args, '--json', '--host', server.origin]);
        assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`); assert.equal(errorCode(result), 'USAGE');
      }
    }
    assert.equal(server.requests(), 0);
    assert.deepEqual(await readdir(config), []);
    assert.deepEqual((await readdir(inputs)).sort(), ['body.json', 'value']);
  });
});

describe('mark-read dry-run and invalid input never reach the gateway', () => {
  let server: Awaited<ReturnType<typeof countingServer>>;
  let config: string;
  beforeAll(async () => {
    server = await countingServer();
    config = await mkdtemp(join(tmpdir(), 'cli-alerts-input-'));
  });
  afterAll(async () => {
    await server.close();
    await rm(config, { recursive: true, force: true });
  });

  it('dry-run reports the requested change without credentials, custody, files or requests', async () => {
    const unsafe = join(config, 'unsafe');
    await mkdir(join(unsafe, 'tokedex'), { recursive: true });
    await chmod(join(unsafe, 'tokedex'), 0o777);
    try {
      const env = { TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: unsafe };
      for (const [flags, request] of [
        [['--id', 'alr_synthetic-one', '--id', 'alr_synthetic-two'], { action: 'mark-alerts-read', alertIds: ['alr_synthetic-one', 'alr_synthetic-two'] }],
        [['--all'], { action: 'mark-alerts-read', all: true }],
        [['--all', '--workspace-id', 'ws_synthetic', '--cursor', 'c3ludGhldGljLWN1cnNvcg'], { action: 'mark-alerts-read', all: true, workspaceId: 'ws_synthetic', cursor: 'c3ludGhldGljLWN1cnNvcg' }],
      ] as const) {
        const result = await binary(['alerts', 'mark-read', ...flags, '--dry-run', '--json'], env);
        assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
        const data = (JSON.parse(result.stdout) as { data: Body }).data;
        assert.deepEqual(Object.keys(data), ['preview']);
        const preview = data['preview'] as Body;
        assert.deepEqual([preview['applied'], preview['authoritative'], preview['basis']], [false, false, 'unavailable']);
        assert.deepEqual(preview['request'], { ...request, profile: 'default', origin: server.origin });
      }
      assert.equal(server.requests(), 0);
      assert.deepEqual(await readdir(join(unsafe, 'tokedex')), []);
    } finally { await rm(unsafe, { recursive: true, force: true }); }
    assert.deepEqual(await readdir(config), []);
  });

  it('accepts no request value that could carry Bearer, link or assignment text, so no short request alias can reach a reply', async () => {
    // The request side of the alias rules (no minimum) is covered for api in api-doctor.test.ts; here every input is refused first.
    const env = { TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: config };
    for (const value of ['Bearer Q', '/r?token=Q', 'password=Q', 'x#reset=Q']) {
      for (const args of [['alerts', 'list', '--workspace-id', value], ['alerts', 'list', `--cursor=${value}`], ['alerts', 'unread-count', '--workspace-id', value],
        ['alerts', 'mark-read', '--id', value], ['alerts', 'mark-read', '--all', '--workspace-id', value], ['alerts', 'mark-read', '--all', `--cursor=${value}`]]) {
        const result = await binary([...args, '--json'], env);
        assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`); assert.equal(errorCode(result), 'USAGE');
        assert.equal(result.stderr.includes(value), false);
      }
    }
    assert.equal(server.requests(), 0);
    assert.deepEqual(await readdir(config), []);
  });

  it('refuses invalid combinations and credential-looking input with usage errors before any request', async () => {
    const env = { TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: config };
    const cases: readonly (readonly string[])[] = [
      ['alerts', 'mark-read'],
      ['alerts', 'mark-read', '--id', 'alr_synthetic', '--all'],
      ['alerts', 'mark-read', '--id', 'alr_synthetic', '--cursor', 'c3ludGhldGlj'],
      ['alerts', 'mark-read', '--id', 'alr_synthetic', '--workspace-id', 'ws_synthetic'],
      ['alerts', 'mark-read', '--id', 'tokedex_ik_synthetic'],
      ['alerts', 'mark-read', '--id', bearer],
      ['alerts', 'mark-read', '--id', 'alr synthetic'],
      ['alerts', 'mark-read', '--all', '--cursor', `x${bearer}`],
      ['alerts', 'mark-read', '--all', '--cursor', 'not/base64url'],
      ['alerts', 'mark-read', '--all', '--workspace-id', 'tokedex_mk_synthetic'],
      ['alerts', 'list', '--cursor', 'tokedex_ss_synthetic'],
      ['alerts', 'list', '--cursor', 'x'.repeat(5000)],
      ['alerts', 'list', '--workspace-id', bearer],
      ['alerts', 'list', '--filter', 'read'],
      ['alerts', 'list', '--limit', 'many'],
      ['alerts', 'unread-count', '--workspace-id', 'ws synthetic'],
    ];
    for (const args of cases) for (const flags of [['--json'], ['--json', '--dry-run']]) {
      const result = await binary([...args, ...flags], env);
      assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`);
      assert.equal(errorCode(result), 'USAGE');
      assert.doesNotMatch(result.stderr, new RegExp(`${bearer}|tokedex_(?:ik|mk|ss)_synthetic|alr synthetic`, 'u'));
    }
    assert.equal(server.requests(), 0);
    assert.deepEqual(await readdir(config), []);
  });
});

interface Received { method: string; path: string; body: unknown; authorization: string | undefined; cookie: string | undefined }

/**
 * The assembled gateway root on loopback: each request is recorded as received,
 * then handed to the harness's own app at its public origin.
 */
async function loopbackGateway(h: AccessHarness) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
      const text = Buffer.concat(chunks).toString('utf8');
      received.push({ method: request.method ?? '', path: request.url ?? '', body: text === '' ? null : JSON.parse(text) as unknown,
        authorization: request.headers.authorization, cookie: request.headers.cookie });
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (name !== 'host' && typeof value === 'string') headers.set(name, value);
      const reply = await h.request(request.url ?? '/', { method: request.method ?? 'GET', headers, ...(text === '' ? {} : { body: text }) });
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.end(Buffer.from(await reply.arrayBuffer()));
    })().catch(() => { response.writeHead(500); response.end(); });
  });
  return { ...await listen(server), received };
}

describe('the alert inbox through the binary against an assembled loopback gateway', () => {
  let h: AccessHarness;
  let gateway: Awaited<ReturnType<typeof loopbackGateway>>;
  let config: string;
  let mock: MockAgent;
  const tokens = { wide: '', project: '', observer: '', blind: '' };
  const ids = { org: '', projectOld: '', defaultWs: '', projectNew: '' };
  const USD = 1_000_000_000;

  async function raise(code: string, workspaceId: string | null): Promise<string> {
    const id = `alr_01J9${code}${'0'.repeat(20)}`;
    const recorded = await h.runtime.alertStore.recordCrossing({
      alertId: id, budgetId: `bud_01J9${code}${'0'.repeat(20)}`, window: 'month', windowStart: Date.UTC(2026, 8, 1),
      scope: workspaceId === null ? { kind: 'org', id: 'org_default' } : { kind: 'workspace', id: workspaceId },
      thresholds: [50], budgetThresholds: [50], spentNanoUsd: 6 * USD, limitNanoUsd: 10 * USD, exhausted: false,
      observedAt: h.now, detectedBy: 'synthetic-replica', deliveries: [],
      subject: { target: workspaceId === null ? { kind: 'org' } : { kind: 'workspace', id: workspaceId }, appliesVia: 'explicit',
        workspaceId, budgetWorkspaceId: workspaceId, keyOwnerUserId: null, names: { workspace: null, key: null } },
    });
    assert.equal(recorded.alert?.alertId, id);
    return id;
  }

  async function as(reader: keyof typeof tokens | string, args: readonly string[]): Promise<Result> {
    const token = reader in tokens ? tokens[reader as keyof typeof tokens] : reader;
    const result = await binary([...args, '--json'], { TOKEDEX_TOKEN: token, TOKEDEX_HOST: gateway.origin, HOME: config, XDG_CONFIG_HOME: config });
    for (const secret of Object.values(tokens)) assert.equal((result.stdout + result.stderr).includes(secret), false);
    return result;
  }
  async function ok(reader: keyof typeof tokens, args: readonly string[], request: Omit<Received, 'authorization' | 'cookie'>): Promise<Body> {
    const before = gateway.received.length;
    const result = await as(reader, args);
    assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
    assert.deepEqual(gateway.received.slice(before), [{ ...request, authorization: `Bearer ${tokens[reader]}`, cookie: undefined }]);
    return (JSON.parse(result.stdout) as { data: Body }).data;
  }
  const listIds = (data: Body) => (data['alerts'] as Body[]).map((alert) => alert['id']);
  const get = (path: string) => ({ method: 'GET', path, body: null });
  const unread = async (reader: keyof typeof tokens) => (await ok(reader, ['alerts', 'unread-count'], get('/control/v1/alerts/unread-count')))['count'];

  beforeAll(async () => {
    config = await mkdtemp(join(tmpdir(), 'cli-alerts-inbox-'));
    mock = new MockAgent();
    mock.disableNetConnect();
    h = await accessHarness({ dashboardAssets: { html: '<!doctype html>' },
      alerts: { slackDispatcher: mock, slackApiDispatcher: mock, loadMailer: () => Promise.reject(new Error('no mail in this test')) } });
    gateway = await loopbackGateway(h);
    // The seeded budgets name no recipients, so they tell their admins (budgets.manage over the target):
    // wide and project are told; observer sees the same alerts as wide but is told of none.
    tokens.wide = (await mintManagementKey(h, [{ permissions: ['budgets.read', 'budgets.manage', 'spend.read'], scope: {} }])).token;
    tokens.project = (await mintManagementKey(h, [{ permissions: ['budgets.read', 'budgets.manage', 'spend.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }])).token;
    tokens.observer = (await mintManagementKey(h, [{ permissions: ['budgets.read', 'spend.read'], scope: {} }])).token;
    tokens.blind = (await mintManagementKey(h, [{ permissions: ['spend.read'], scope: {} }])).token;
    // Raised oldest first; the inbox reads newest first.
    ids.org = await raise('CA', null);
    ids.projectOld = await raise('CB', PROJECT_WORKSPACE);
    ids.defaultWs = await raise('CC', DEFAULT_WORKSPACE_ID);
    ids.projectNew = await raise('CD', PROJECT_WORKSPACE);
  });
  afterAll(async () => {
    await gateway.close();
    await h.close();
    await mock.close();
    await rm(config, { recursive: true, force: true });
  });

  it('shows each bearer the alerts its grants reach, as a validated public projection', async () => {
    assert.deepEqual(listIds(await ok('wide', ['alerts', 'list'], get('/control/v1/alerts'))), [ids.projectNew, ids.defaultWs, ids.projectOld, ids.org]);
    const data = await ok('project', ['alerts', 'list'], get('/control/v1/alerts'));
    assert.deepEqual(listIds(data), [ids.projectNew, ids.projectOld]);
    assert.equal(data['nextCursor'], null);
    const [alert] = data['alerts'] as Body[];
    assert.deepEqual(Object.keys(alert!), ['id', 'createdAt', 'observedAt', 'read', 'threshold', 'crossed', 'percent', 'exhausted', 'spent', 'period', 'budget', 'affected', 'links']);
    assert.deepEqual({ ...alert, createdAt: typeof alert!['createdAt'], observedAt: typeof alert!['observedAt'], links: Object.keys(alert!['links'] as Body) }, {
      id: ids.projectNew, createdAt: 'string', observedAt: 'string', read: false, threshold: 50, crossed: [50], percent: 60, exhausted: false,
      spent: { amount: '6.000000', currency: 'USD' }, period: { start: '2026-09-01T00:00:00.000Z', end: '2026-10-01T00:00:00.000Z' },
      budget: { id: ids.projectNew.replace('alr_', 'bud_'), window: 'month', appliesVia: 'explicit', limit: { amount: '10.000000', currency: 'USD' }, thresholds: [50], exists: false },
      affected: { kind: 'workspace', id: PROJECT_WORKSPACE, name: 'Project', workspace: { id: PROJECT_WORKSPACE, name: 'Project' } },
      links: ['spend', 'fallback'],
    });
    assert.deepEqual(await unread('wide'), 4);
    assert.deepEqual(await unread('project'), 2);
  });


  it('maps authorization refusals to exit codes without server details', async () => {
    for (const args of [['alerts', 'list'], ['alerts', 'unread-count'], ['alerts', 'mark-read', '--id', ids.projectNew]]) {
      const denied = await as('blind', args);
      assert.equal(denied.code, 4, denied.stderr); assert.equal(errorCode(denied), 'FORBIDDEN');
      assert.doesNotMatch(denied.stderr, /permission_denied|budgets\.read/u);
      const unknown = await as('synthetic-unknown-bearer', args);
      assert.equal(unknown.code, 3, unknown.stderr); assert.equal(errorCode(unknown), 'AUTHENTICATION_FAILED');
    }
    assert.equal(await unread('project'), 2);
  });

  it('shows alerts a budget does not tell this reader of as already read, uncounted and unmarkable', async () => {
    const all = await ok('observer', ['alerts', 'list'], get('/control/v1/alerts'));
    assert.deepEqual((all['alerts'] as Body[]).map((alert) => [alert['id'], alert['read']]),
      [[ids.projectNew, true], [ids.defaultWs, true], [ids.projectOld, true], [ids.org, true]]);
    assert.deepEqual(listIds(await ok('observer', ['alerts', 'list', '--filter', 'unread'], get('/control/v1/alerts?filter=unread'))), []);
    assert.equal(await unread('observer'), 0);
    assert.equal((await ok('observer', ['alerts', 'mark-read', '--id', ids.org], { method: 'POST', path: '/control/v1/alerts/read', body: { alertIds: [ids.org] } }))['marked'], 0);
    assert.equal(await unread('wide'), 4, 'the same alerts are still unread to a reader they are told to');
  });

  it('sends a dash-led cursor that looks like a mistyped flag as the cursor, which the gateway refuses without marking anything', async () => {
    // --cursor is the only option of an implemented write that takes a dash-led token.
    assert.deepEqual([...walkCommands()].filter(({ node }) => node.operation?.availability === 'implemented' && node.operation.effect !== 'read' &&
      node.options.some((option) => option.name === 'cursor')).map(({ path }) => path.join(' ')), ['alerts mark-read']);
    const readers = ['wide', 'project', 'observer'] as const;
    const snapshot = async () => {
      const state: Record<string, unknown> = {};
      for (const reader of readers) {
        const alerts = (await ok(reader, ['alerts', 'list'], get('/control/v1/alerts')))['alerts'] as Body[];
        state[reader] = { read: alerts.map((alert) => [alert['id'], alert['read']]), unread: await unread(reader) };
      }
      return state;
    };
    // From the seed, before any test marks anything: wide and project are told of their alerts, observer of none.
    const seeded = {
      wide: { read: [[ids.projectNew, false], [ids.defaultWs, false], [ids.projectOld, false], [ids.org, false]], unread: 4 },
      project: { read: [[ids.projectNew, false], [ids.projectOld, false]], unread: 2 },
      observer: { read: [[ids.projectNew, true], [ids.defaultWs, true], [ids.projectOld, true], [ids.org, true]], unread: 0 },
    };
    assert.deepEqual(await snapshot(), seeded);
    // Count every store write the inbox could make, and one read to prove the counters sit on the store it uses.
    const store = h.runtime.alertStore as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const counted = ['recordCrossing', 'markRead', 'claimDeliveries', 'completeDelivery', 'prune', 'listAlerts'];
    const calls: Record<string, number> = Object.fromEntries(counted.map((name) => [name, 0]));
    const originals = Object.fromEntries(counted.map((name) => [name, store[name]!]));
    for (const name of counted) store[name] = (...args: unknown[]) => { calls[name]! += 1; return originals[name]!.apply(h.runtime.alertStore, args); };
    try {
      for (const [args, cursor] of [[['--cursor', '--dryrun'], '--dryrun'], [['--cursor=-Zm9yZ2Vk'], '-Zm9yZ2Vk']] as const) {
        const before = gateway.received.length;
        const refused = await as('project', ['alerts', 'mark-read', '--all', ...args]);
        assert.equal(refused.code, 2, refused.stderr); assert.equal(errorCode(refused), 'USAGE');
        assert.doesNotMatch(refused.stderr, /invalid_cursor|issued|cursor is/u);
        assert.deepEqual(gateway.received.slice(before), [{ method: 'POST', path: '/control/v1/alerts/read', body: { all: true, cursor },
          authorization: `Bearer ${tokens.project}`, cookie: undefined }]);
      }
      assert.deepEqual(calls, { recordCrossing: 0, markRead: 0, claimDeliveries: 0, completeDelivery: 0, prune: 0, listAlerts: 0 });
      assert.deepEqual(await snapshot(), seeded);
      assert.ok(calls.listAlerts! > 0, 'the counters see the inbox\'s own store calls');
      assert.equal(calls.markRead, 0);
    } finally {
      for (const name of counted) store[name] = originals[name]!;
    }
  });


});

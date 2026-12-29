import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { mintAccessToken } from '../../gateway/src/auth/access-token.js';
import { mintToken } from '../../gateway/src/auth/virtual-key-token.js';
import { run } from './main.js';

const bearer = 'synthetic-admin-bearer';
const BUD = 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y3';
const usd = (amount: string) => ({ amount, currency: 'USD' });
const view = {
  object: 'budget', id: BUD, target: { kind: 'key', id: 'key-alpha' }, window: 'month', limit: usd('12.500000'),
  unknownPrice: 'block', onLimit: 'refuse', overridesDefaults: true, alertThresholds: [40, 90], note: 'synthetic note',
  counting: 'window', countsFrom: null, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-02T00:00:00.000Z',
  progress: { spent: usd('3.250000'), remaining: usd('9.250000'), percent: 26, state: 'ok',
    windowStart: '2026-09-01T00:00:00.000Z', resetsAt: '2026-10-01T00:00:00.000Z', asOf: '2026-09-15T00:00:00.000Z' },
  extensions: { private: 'sentinel-private' },
};
// Written independently of the projection: what a reader is shown of `view`.
const shown = {
  id: BUD, target: { kind: 'key', id: 'key-alpha' }, window: 'month', limit: { amount: '12.500000', currency: 'USD' },
  unknownPrice: 'block', onLimit: 'refuse', overridesDefaults: true, alertThresholds: [40, 90], note: 'synthetic note',
  counting: 'window', countsFrom: null, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-02T00:00:00.000Z',
  progress: { spent: { amount: '3.250000', currency: 'USD' }, remaining: { amount: '9.250000', currency: 'USD' }, percent: 26, state: 'ok',
    windowStart: '2026-09-01T00:00:00.000Z', resetsAt: '2026-10-01T00:00:00.000Z', asOf: '2026-09-15T00:00:00.000Z' },
};
const hidden = { object: 'budget', id: 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y4', target: { kind: 'each', member: 'key', within: { kind: 'workspace', id: 'ws-beta' } },
  inherited: false, window: 'total', limit: null, unknownPrice: 'allow', onLimit: 'refuse', overridesDefaults: false, alertThresholds: [],
  note: null, counting: 'member_lifetime', countsFrom: null, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' };
const ledger = { mode: 'embedded', state: 'ok', pending: 3, lastSyncAt: null, rateLimits: 'replica' };

interface Recorded { method: string | undefined; path: string | undefined; body: unknown; authorization: string | undefined;
  idempotencyKey: string | undefined; apiKey: string | undefined }

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'cli-spend-'));
  const requests: Recorded[] = [];
  let status = 200; let reply: unknown = view; let raw: string | undefined;
  // Replies for exact request paths, ahead of the one reply.
  const routes = new Map<string, readonly [body: unknown, code: number]>();
  const server = createServer((req, res) => void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString('utf8');
    const header = (name: string) => { const value = req.headers[name]; return Array.isArray(value) ? value.join(',') : value; };
    requests.push({ method: req.method, path: req.url, body: text ? JSON.parse(text) : null, authorization: header('authorization'),
      idempotencyKey: header('idempotency-key'), apiKey: header('x-api-key') });
    const routed = routes.get(req.url ?? '');
    res.writeHead(routed?.[1] ?? status, { 'content-type': 'application/json' });
    res.end(routed === undefined ? raw ?? JSON.stringify(reply) : JSON.stringify(routed[0]));
  })());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const host = `http://127.0.0.1:${address.port}`;
  return { directory, requests, host, env: { TOKEDEX_HOST: host, TOKEDEX_TOKEN: bearer,
    HOME: directory, XDG_CONFIG_HOME: directory, PATH: process.env.PATH },
  reply: (body: unknown, code = 200) => { reply = body; status = code; raw = undefined; },
  raw: (body: string, code = 200) => { raw = body; status = code; },
  route: (path: string, body: unknown, code = 200) => { routes.set(path, [body, code]); },
  close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); await rm(directory, { recursive: true, force: true }); } };
}
async function invoke(args: string[], env: Readonly<Record<string, string | undefined>>) {
  let stdout = ''; let stderr = '';
  const code = await run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, env);
  return { code, stdout, stderr };
}
async function bin(args: string[], env: Readonly<Record<string, string | undefined>>, input?: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [new URL('../dist/bin.js', import.meta.url).pathname, ...args], { env, stdio: 'pipe' });
    let stdout = ''; let stderr = ''; child.stdout.on('data', (text) => { stdout += String(text); });
    child.stderr.on('data', (text) => { stderr += String(text); }); child.on('error', reject);
    child.on('close', (code) => { resolve({ code: code ?? 1, stdout, stderr }); });
    child.stdin.on('error', () => {}); child.stdin.end(input);
  });
}
function success(result: { code: number; stdout: string; stderr: string }, ...secrets: string[]) {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
  for (const secret of [bearer, 'sentinel-private', ...secrets]) assert.ok(!result.stdout.includes(secret));
  return JSON.parse(result.stdout).data;
}
function refused(result: { code: number; stdout: string; stderr: string }, code: number, label: string, ...secrets: string[]) {
  assert.equal(result.code, code, `${label}: ${result.stderr}`); assert.equal(result.stdout, '', label);
  for (const secret of [bearer, 'sentinel-private', ...secrets]) assert.ok(!result.stderr.includes(secret), label);
  return JSON.parse(result.stderr).error.code as string;
}

test('budget reads send exact filters and project public fields, money and ledger unchanged', async () => {
  const f = await fixture();
  try {
    f.reply({ object: 'list', data: [view, hidden], ledger: { ...ledger, private: 'sentinel-private' } });
    const listed = success(await bin(['budgets', 'list', '--target-kind', 'each', '--target-id', 'key-alpha', '--window', 'total',
      '--state', 'warning', '--workspace-id', 'ws beta/1', '--json'], f.env));
    assert.deepEqual(listed, { budgets: [shown, { id: 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y4',
      target: { kind: 'each', member: 'key', within: { kind: 'workspace', id: 'ws-beta' } }, inherited: false, window: 'total',
      limit: null, unknownPrice: 'allow', onLimit: 'refuse', overridesDefaults: false, alertThresholds: [], note: null,
      counting: 'member_lifetime', countsFrom: null, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' }],
    ledger: { mode: 'embedded', state: 'ok', pending: 3, lastSyncAt: null, rateLimits: 'replica' } });
    f.reply({ ...view, note: `echo ${bearer}` });
    const viewed = success(await invoke(['budgets', 'view', '--id', BUD, '--json=budget'], f.env));
    assert.deepEqual(viewed, { budget: { ...shown, note: '█' } });
    f.reply({ object: 'list', budgetId: BUD, window: 'day', windowStart: '2026-09-15T00:00:00.000Z', resetsAt: '2026-09-16T00:00:00.000Z',
      data: [{ scope: { kind: 'key', id: 'key-gamma' }, spent: usd('1.000000'), remaining: null, state: 'exceeded', calls: 4 }] });
    assert.deepEqual(success(await invoke(['budgets', 'members', '--id', BUD, '--json'], f.env)), {
      budgetId: BUD, window: 'day', windowStart: '2026-09-15T00:00:00.000Z', resetsAt: '2026-09-16T00:00:00.000Z',
      members: [{ scope: { kind: 'key', id: 'key-gamma' }, spent: { amount: '1.000000', currency: 'USD' }, remaining: null, state: 'exceeded', calls: 4 }] });
    assert.deepEqual(f.requests.map((r) => [r.method, r.path, r.body, r.authorization]), [
      ['GET', '/control/v1/budgets?targetKind=each&targetId=key-alpha&window=total&state=warning&workspaceId=ws+beta%2F1', null, `Bearer ${bearer}`],
      ['GET', `/control/v1/budgets/${BUD}`, null, `Bearer ${bearer}`],
      ['GET', `/control/v1/budgets/${BUD}/members`, null, `Bearer ${bearer}`],
    ]);
  } finally { await f.close(); }
});

test('budget create and edit send exact bodies; an edit naming no change is refused locally', async () => {
  const f = await fixture();
  try {
    f.reply(view, 201);
    const created = success(await invoke(['budgets', 'create', '--target-kind', 'key', '--target-id', 'key-alpha', '--window', 'month',
      '--limit', '12.5', '--alert-threshold', '40', '--alert-threshold', '90', '--unknown-price', 'allow', '--on-limit', 'alert',
      '--note', 'Quarterly cap', '--json'], f.env));
    assert.deepEqual(created, { budget: shown, preview: null });
    success(await invoke(['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_r', '--within-workspace', 'ws-beta', '--window', 'day', '--limit', '0.75', '--json'], f.env));
    success(await invoke(['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'total', '--limit', '999999999.999999999', '--json'], f.env));
    success(await invoke(['budgets', 'create', '--target-kind', 'model', '--target-id', 'synthetic-vendor/model:v2', '--within-workspace', 'ws-delta',
      '--window', 'week', '--limit=3', '--json'], f.env));
    f.reply(view);
    success(await invoke(['budgets', 'edit', '--id', BUD, '--limit', '20', '--clear-note', '--json'], f.env));
    success(await bin(['budgets', 'edit', '--id', BUD, '--alert-threshold', '25', '--on-limit', 'refuse', '--unknown-price', 'block', '--note', 'Revised', '--json'], f.env));
    assert.deepEqual(f.requests.map((r) => [r.method, r.path, r.body]), [
      ['POST', '/control/v1/budgets', { target: { kind: 'key', id: 'key-alpha' }, window: 'month', limit: '12.5', unknownPrice: 'allow',
        onLimit: 'alert', alertThresholds: [40, 90], note: 'Quarterly cap' }],
      ['POST', '/control/v1/budgets', { target: { kind: 'user', id: 'usr_r', within: { kind: 'workspace', id: 'ws-beta' } }, window: 'day', limit: '0.75' }],
      ['POST', '/control/v1/budgets', { target: { kind: 'user', id: 'usr_q' }, window: 'total', limit: '999999999.999999999' }],
      ['POST', '/control/v1/budgets', { target: { kind: 'model', id: 'synthetic-vendor/model:v2', within: { kind: 'workspace', id: 'ws-delta' } }, window: 'week', limit: '3' }],
      ['PATCH', `/control/v1/budgets/${BUD}`, { limit: '20', note: null }],
      ['PATCH', `/control/v1/budgets/${BUD}`, { alertThresholds: [25], onLimit: 'refuse', unknownPrice: 'block', note: 'Revised' }],
    ]);
    for (const args of [['budgets', 'edit', '--id', BUD], ['budgets', 'edit', '--id', BUD, '--dry-run'],
      ['budgets', 'edit', '--id', BUD, '--note', 'a', '--clear-note'],
      ['budgets', 'create', '--target-kind', 'org', '--target-id', 'x', '--window', 'day', '--limit', '1'],
      ['budgets', 'create', '--target-kind', 'key', '--window', 'day', '--limit', '1'],
      ['budgets', 'create', '--target-kind', 'workspace', '--target-id', 'ws-beta', '--within-workspace', 'ws-beta', '--window', 'day', '--limit', '1'],
      ['budgets', 'create', '--target-kind', 'each', '--target-id', 'x', '--window', 'day', '--limit', '1'],
      ['budgets', 'create', '--target-kind', 'key', '--target-id', '-x', '--window', 'day', '--limit', '1'],
      // Org, workspace and per-key default budgets are policy; the gateway refuses them on this route.
      ['budgets', 'create', '--target-kind', 'org', '--window', 'day', '--limit', '1'],
      ['budgets', 'create', '--target-kind', 'each', '--window', 'day', '--limit', '1'],
      ['budgets', 'create', '--target-kind', 'workspace', '--target-id', 'ws-beta', '--window', 'day', '--limit', '1'],
      ['budgets', 'create', '--target-kind', 'key', '--target-id', 'key-alpha', '--within-workspace', 'ws-beta', '--window', 'day', '--limit', '1'],
      ['budgets', 'view', '--id', 'bud_short'], ['budgets', 'view', '--id', 'key-alpha'], ['budgets', 'remove', '--id', `${BUD}/x`]]) {
      refused(await invoke(args, f.env), 2, args.join(' '));
    }
    assert.equal(f.requests.length, 6);
  } finally { await f.close(); }
});

test('adjustments send signed amounts exactly as written with an optional Idempotency-Key', async () => {
  const f = await fixture();
  try {
    const adjustment = { object: 'budget_adjustment', id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key.member:1' },
      window: 'month', amount: usd('-0.000000'), reasonCode: 'refund', private: 'sentinel-private' };
    f.reply(adjustment, 201);
    const credit = success(await bin(['budgets', 'adjust', '--id', BUD, '--amount', '-0.000000001', '--reason-code', 'refund',
      '--window-start', '2026-09-01T00:00:00Z', '--idempotency-key', 'retry-7f3', '--json'], f.env));
    assert.deepEqual(credit, { adjustment: { id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key.member:1' }, window: 'month',
      amount: { amount: '-0.000000', currency: 'USD' }, reasonCode: 'refund' }, preview: null });
    f.reply({ ...adjustment, amount: usd('2.250000'), reasonCode: 'grant', scope: { kind: 'org', id: 'org_default' } }, 201);
    success(await bin(['budgets', 'adjust', '--id', BUD, '--amount=2.25', '--reason-code', 'grant', '--json'], f.env));
    success(await invoke(['budgets', 'adjust', '--id', BUD, '--amount=-2.5', '--reason-code', 'correction', '--json'], f.env));
    assert.deepEqual(f.requests.map((r) => [r.method, r.path, r.body, r.idempotencyKey]), [
      ['POST', `/control/v1/budgets/${BUD}/adjustments`, { amount: '-0.000000001', reasonCode: 'refund', windowStart: '2026-09-01T00:00:00Z' }, 'retry-7f3'],
      ['POST', `/control/v1/budgets/${BUD}/adjustments`, { amount: '2.25', reasonCode: 'grant' }, undefined],
      ['POST', `/control/v1/budgets/${BUD}/adjustments`, { amount: '-2.5', reasonCode: 'correction' }, undefined],
    ]);
    // Members are only for per-key defaults, which are policy and cannot be adjusted here.
    for (const extra of [['--member-id', 'key.member:1'], ['--idempotency-key', 'x'.repeat(256)],
      ['--idempotency-key', 'two words'], ['--window-start', '2026-09-01']]) {
      refused(await invoke(['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant', ...extra], f.env), 2, extra.join(' '));
    }
    assert.equal(f.requests.length, 3);
  } finally { await f.close(); }
});

test('an Idempotency-Key is public data: sent verbatim, shown as given, never renames outcome fields even when echoed', async () => {
  const f = await fixture();
  try {
    const dry = { ...f.env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: '/unavailable/profile' };
    // The normal envelope, without data, of the same write and dry-run with a long key.
    const envelope = (result: { stdout: string }) => { const { data: _data, ...rest } = JSON.parse(result.stdout) as Record<string, unknown>; return rest; };
    const long = ['budgets', 'adjust', '--id', BUD, '--amount', '-0.25', '--reason-code', 'refund', '--idempotency-key', 'retry-1', '--json'];
    f.reply({ object: 'budget_adjustment', id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key.member:1' }, window: 'month', amount: usd('-0.250000'), reasonCode: 'refund' }, 201);
    const longWrite = envelope(await bin(long, f.env));
    const longDry = envelope(await bin([...long, '--dry-run'], dry));
    assert.deepEqual(Object.keys(longWrite), ['schemaVersion', 'command']);
    const adjustment = { id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key.member:1' }, window: 'month',
      amount: { amount: '-0.250000', currency: 'USD' }, reasonCode: 'refund' };
    // Short keys, and keys of 8 or more characters equal to projected field names, each echoed by the reply under a secret-named field.
    for (const key of ['a', 'e', 'id', '1', 'adjustment', 'budgetId', 'reasonCode', 'amount', 'key.member:1']) {
      f.reply({ object: 'budget_adjustment', id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key.member:1' }, window: 'month',
        amount: usd('-0.250000'), reasonCode: 'refund', idempotencyKey: key, echo: { idempotencyKey: [key] }, private: 'sentinel-private' }, 201);
      const args = ['budgets', 'adjust', '--id', BUD, '--amount', '-0.25', '--reason-code', 'refund', '--idempotency-key', key, '--json'];
      const written = await bin(args, f.env);
      const outcome = success(written);
      assert.deepEqual(envelope(written), longWrite, key);
      assert.deepEqual(outcome, { adjustment: { id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key.member:1' }, window: 'month',
        amount: { amount: '-0.250000', currency: 'USD' }, reasonCode: 'refund' }, preview: null }, key);
      assert.equal(f.requests.at(-1)?.idempotencyKey, key);
      assert.deepEqual(success(await invoke([...args.slice(0, -1), '--json=adjustment'], f.env)), { adjustment }, `select ${key}`);
      const before = f.requests.length;
      const previewed = await bin([...args, '--dry-run'], dry);
      const data = success(previewed);
      assert.deepEqual(envelope(previewed), longDry, `dry ${key}`);
      assert.deepEqual(Object.keys(data), ['adjustment', 'preview']);
      assert.deepEqual(data.preview.request, { action: 'adjust-budget', id: BUD, amount: '-0.25', reasonCode: 'refund',
        idempotencyKey: key, profile: 'default', origin: f.host }, `dry ${key}`);
      assert.deepEqual(Object.keys(data.preview), ['applied', 'authoritative', 'basis', 'request', 'diff', 'limitations']);
      assert.equal(f.requests.length, before, `dry ${key} sends nothing`);
    }
    // Controls. An ordinary key with no echo.
    f.reply({ object: 'budget_adjustment', id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key.member:1' }, window: 'month',
      amount: usd('-0.250000'), reasonCode: 'refund' }, 201);
    assert.deepEqual(success(await invoke(['budgets', 'adjust', '--id', BUD, '--amount', '-0.25', '--reason-code', 'refund',
      '--idempotency-key', '00000000-0000-4000-8000-000000000001', '--json'], f.env)), { adjustment, preview: null });
    // An unrelated secret-named reply value is still learned and masked where it is echoed; only the exact key is exempt.
    const learned = 'synthetic-echo-alias';
    f.reply({ object: 'budget_adjustment', id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: learned }, window: 'month',
      amount: usd('-0.250000'), reasonCode: 'refund', idempotencyKey: 'adjustment', token: learned }, 201);
    assert.deepEqual(success(await invoke(['budgets', 'adjust', '--id', BUD, '--amount', '-0.25', '--reason-code', 'refund', '--idempotency-key', 'adjustment',
      '--json'], f.env), learned).adjustment, { ...adjustment, scope: { kind: 'key', id: '█' } });
    // Only an exact echo is exempt: a secret-named value that merely contains the key is still learned.
    const extended = 'adjustment-suffix';
    f.reply({ object: 'budget_adjustment', id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: extended }, window: 'month',
      amount: usd('-0.250000'), reasonCode: 'refund', token: extended }, 201);
    assert.deepEqual(success(await invoke(['budgets', 'adjust', '--id', BUD, '--amount', '-0.25', '--reason-code', 'refund', '--idempotency-key', 'adjustment',
      '--json'], f.env), extended).adjustment, { ...adjustment, scope: { kind: 'key', id: '█' } });
    // The rest of the context still masks. Inputs that hide a credential are refused, so the bearer
    // stays a known secret echoed by the reply, and a public query value under a secret-named
    // parameter (keyId) stays a request alias wherever the reply echoes it.
    f.reply({ object: 'budget_adjustment', id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: bearer }, window: 'month',
      amount: usd('1.000000'), reasonCode: 'grant' }, 201);
    assert.deepEqual(success(await invoke(['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant', '--idempotency-key', 'id', '--json'], f.env))
      .adjustment.scope, { kind: 'key', id: '█' });
    f.reply({ object: 'list', data: [{ id: 'req-9:0', kind: 'attempt', requestId: 'req-9', admittedAt: null, settledAt: null, cost: null, pricing: 'none',
      provider: 'key-echo-777', model: 'synthetic-model', deploymentId: null, priceSource: null, priceVersion: null, usage: null }] });
    assert.deepEqual(success(await invoke(['spend', 'settlements', '--key-id', 'key-echo-777', '--json'], f.env), 'key-echo-777').settlements[0].provider, '█');
    assert.equal(f.requests.length, 24);
    assert.match((await invoke(['budgets', 'adjust', '--help'], {})).stdout, /--idempotency-key[^\n]*public de-duplication data, shown as given and never treated as a credential/u);
  } finally { await f.close(); }
});


test('spend subject names the budgets list command only when alert-only budgets target the subject', async () => {
  const f = await fixture();
  try {
    const subject = (selected: Record<string, string>) => ({ object: 'subject_limits', subject: selected, effective: null, budgets: [], rateLimits: [],
      spend: { day: null, week: null, month: null, total: null }, ledger });
    const budgets = (...onLimits: string[]) => ({ object: 'list', data: onLimits.map((onLimit, index) => ({ ...view, id: `${BUD.slice(0, -1)}${index}`, onLimit })), ledger });
    const read = async (args: string[]) => success(await invoke(['spend', 'subject', ...args, '--json'], f.env)).alertOnlyBudgets as unknown;
    const userBudgets = '/control/v1/budgets?targetKind=user&targetId=usr_q';
    f.reply(subject({ userId: 'usr_q' }));
    // The same user's budget within a workspace binds a member scope, not this subject, so it is not counted.
    const within = { ...view, id: `${BUD.slice(0, -1)}9`, target: { kind: 'user', id: 'usr_q', within: { kind: 'workspace', id: 'ws-beta' } }, onLimit: 'alert' };
    f.route(userBudgets, { ...budgets('refuse', 'alert', 'alert'), data: [...budgets('refuse', 'alert', 'alert').data, within] });
    assert.deepEqual(await read(['--user-id', 'usr_q']), { count: 2, command: 'tokedex budgets list --target-kind user --target-id usr_q' });
    assert.deepEqual(f.requests.slice(-2).map((r) => r.path), ['/control/v1/spend/subject?userId=usr_q', userBudgets]);
    // Only binding budgets, none, or a budgets read the credential may not make: no hint, and the subject read still succeeds.
    for (const [body, code] of [[budgets('refuse'), 200], [budgets(), 200], [{ error: { code: 'permission_denied', message: 'sentinel-private' } }, 403],
      [{ object: 'list', data: 'sentinel-private' }, 200]] as const) {
      f.route(userBudgets, body, code);
      assert.equal(await read(['--user-id', 'usr_q']), null, JSON.stringify(body));
    }
    f.reply(subject({ orgId: 'org_default' }));
    f.route('/control/v1/budgets?targetKind=org', budgets('alert'));
    assert.deepEqual(await read(['--scope-kind', 'org']), { count: 1, command: 'tokedex budgets list --target-kind org' });
  } finally { await f.close(); }
});

test('spend reads enforce exactly one selector locally and send exact queries', async () => {
  const f = await fixture();
  try {
    const extra = { private: 'sentinel-private' };
    f.reply({ object: 'subject_limits', subject: { keyId: 'key-alpha', workspaceId: 'ws-beta', ...extra },
      effective: { scope: { kind: 'user', id: 'usr_q' }, window: 'week', remaining: usd('1.250000'), resetsAt: '2026-09-21T00:00:00.000Z', ...extra },
      budgets: [{ budgetId: BUD, scope: { kind: 'key', id: 'key-alpha' }, window: 'day', appliesVia: 'explicit', limit: usd('2.000000'),
        spent: usd('0.500000'), remaining: usd('1.500000'), resetsAt: '2026-09-16T00:00:00.000Z', exceeded: false, constraining: false, ...extra },
      { budgetId: 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y4', scope: { kind: 'user', id: 'usr_q' }, window: 'week', appliesVia: 'default', limit: usd('4.000000'),
        spent: usd('2.750000'), remaining: usd('1.250000'), resetsAt: '2026-09-21T00:00:00.000Z', exceeded: true, constraining: true }],
      rateLimits: [{ scope: { kind: 'key', id: 'key-alpha' }, perMinute: 60, burst: 90, enforcement: 'replica', ...extra }],
      spend: { day: usd('0.500000'), week: usd('2.750000'), month: null, total: usd('7.000000'), ...extra }, ledger: { ...ledger, ...extra }, ...extra });
    // The raw subject.keyId and the keyId query name the key id as secret-named, so its echoes are masked (accepted over-masking).
    assert.deepEqual(success(await invoke(['spend', 'subject', '--key-id', 'key-alpha', '--json'], f.env)), {
      subject: { keyId: '█', workspaceId: 'ws-beta' },
      effective: { scope: { kind: 'user', id: 'usr_q' }, window: 'week', remaining: { amount: '1.250000', currency: 'USD' }, resetsAt: '2026-09-21T00:00:00.000Z' },
      budgets: [{ budgetId: 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y3', scope: { kind: 'key', id: '█' }, window: 'day', appliesVia: 'explicit',
        limit: { amount: '2.000000', currency: 'USD' }, spent: { amount: '0.500000', currency: 'USD' }, remaining: { amount: '1.500000', currency: 'USD' },
        resetsAt: '2026-09-16T00:00:00.000Z', exceeded: false, constraining: false },
      { budgetId: 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y4', scope: { kind: 'user', id: 'usr_q' }, window: 'week', appliesVia: 'default',
        limit: { amount: '4.000000', currency: 'USD' }, spent: { amount: '2.750000', currency: 'USD' }, remaining: { amount: '1.250000', currency: 'USD' },
        resetsAt: '2026-09-21T00:00:00.000Z', exceeded: true, constraining: true }],
      rateLimits: [{ scope: { kind: 'key', id: '█' }, perMinute: 60, burst: 90, enforcement: 'replica' }],
      spend: { day: { amount: '0.500000', currency: 'USD' }, week: { amount: '2.750000', currency: 'USD' }, month: null, total: { amount: '7.000000', currency: 'USD' } },
      ledger: { mode: 'embedded', state: 'ok', pending: 3, lastSyncAt: null, rateLimits: 'replica' }, alertOnlyBudgets: null });
    f.reply({ object: 'series', scope: { kind: 'workspace', id: 'ws-beta', ...extra }, window: 'week', points: [{ windowStart: '2026-07-27T00:00:00.000Z',
      spent: usd('0.420000'), calls: 7, unpricedCalls: 2, estimatedCalls: 1, inputTokens: 300, outputTokens: 45, ...extra }], ...extra });
    assert.deepEqual(success(await bin(['spend', 'series', '--scope-kind', 'workspace', '--scope-id', 'ws-beta', '--window', 'week',
      '--from', '2026-08-01T00:00:00Z', '--to', '2026-09-01T00:00:00+02:00', '--json'], f.env)), {
      scope: { kind: 'workspace', id: 'ws-beta' }, window: 'week', points: [{ windowStart: '2026-07-27T00:00:00.000Z',
        spent: { amount: '0.420000', currency: 'USD' }, calls: 7, unpricedCalls: 2, estimatedCalls: 1, inputTokens: 300, outputTokens: 45 }] });
    f.reply({ object: 'list', data: [{ id: 'req-9:0', kind: 'attempt', requestId: 'req-9', admittedAt: '2026-09-10T08:30:00.000Z',
      settledAt: '2026-09-10T08:30:01.250Z', cost: usd('0.031000'), pricing: 'catalogue', provider: 'prov-a', model: 'synthetic-model', deploymentId: 'dep-b',
      priceSource: 'source-c', priceVersion: 'v3', usage: { inputTokens: 12, outputTokens: 5 }, ...extra }], ...extra });
    assert.deepEqual(success(await invoke(['spend', 'settlements', '--request-id', 'req-9', '--limit', '7', '--since', '2026-09-10T08:30:00Z', '--json'], f.env)), {
      settlements: [{ id: 'req-9:0', kind: 'attempt', requestId: 'req-9', admittedAt: '2026-09-10T08:30:00.000Z', settledAt: '2026-09-10T08:30:01.250Z',
        cost: { amount: '0.031000', currency: 'USD' }, pricing: 'catalogue', provider: 'prov-a', model: 'synthetic-model', deploymentId: 'dep-b',
        priceSource: 'source-c', priceVersion: 'v3', usage: { inputTokens: 12, outputTokens: 5 } }] });
    success(await invoke(['spend', 'settlements', '--scope-kind', 'org', '--json'], f.env));
    assert.deepEqual(f.requests.map((r) => r.path), [
      '/control/v1/spend/subject?keyId=key-alpha', '/control/v1/budgets?targetKind=key&targetId=key-alpha',
      '/control/v1/spend/series?scopeKind=workspace&scopeId=ws-beta&window=week&from=2026-08-01T00%3A00%3A00Z&to=2026-09-01T00%3A00%3A00%2B02%3A00',
      '/control/v1/spend/settlements?requestId=req-9&limit=7&since=2026-09-10T08%3A30%3A00Z',
      '/control/v1/spend/settlements?scopeKind=org',
    ]);
    // The request is masking context: a short keyId (below the response-alias floor) echoed in a scope id is masked only because it was asked.
    f.reply({ object: 'subject_limits', subject: { keyId: 'kQ7' }, effective: { scope: { kind: 'member', id: 'kQ7' }, window: 'day', remaining: null, resetsAt: null },
      budgets: [], rateLimits: [], spend: { day: null, week: null, month: null, total: null }, ledger });
    assert.deepEqual(success(await invoke(['spend', 'subject', '--key-id', 'kQ7', '--json=subject,effective'], f.env)),
      { subject: { keyId: '█' }, effective: { scope: { kind: 'member', id: '█' }, window: 'day', remaining: null, resetsAt: null } });
    f.requests.splice(-2);
    for (const args of [['spend', 'subject'], ['spend', 'subject', '--key-id', 'a', '--user-id', 'b'], ['spend', 'series', '--workspace-id', 'a', '--scope-kind', 'org'],
      ['spend', 'subject', '--scope-kind', 'org', '--scope-id', 'org_default'], ['spend', 'subject', '--scope-kind', 'user'],
      ['spend', 'subject', '--scope-id', 'usr_x'], ['spend', 'subject', '--request-id', 'req-9'], ['spend', 'series', '--request-id', 'req-9'],
      ['spend', 'settlements', '--key-id', 'a', '--request-id', 'b'], ['spend', 'settlements', '--key-id', 'a', '--limit', '0'],
      // --limit is also the budgets usd flag: a negative settlements limit is refused either way.
      ['spend', 'settlements', '--key-id', 'a', '--limit', '-5'], ['spend', 'settlements', '--key-id', 'a', '--limit=-5'],
      ['spend', 'series', '--key-id', 'a', '--window', 'total'], ['spend', 'series', '--key-id', 'a', '--from', 'yesterday']]) {
      refused(await invoke(args, f.env), 2, args.join(' '));
    }
    assert.equal(f.requests.length, 5);
  } finally { await f.close(); }
});

test('usage reads send every filter, never a CSV format, and keep page, money and directory metadata', async () => {
  const f = await fixture();
  try {
    const extra = { private: 'sentinel-private' };
    const row = { name: 'synthetic-model', calls: 5, inputTokens: 10, outputTokens: 4, nonCachedInputTokens: 8, cachedInputTokens: 2,
      cacheCreationInputTokens: 1, reasoningOutputTokens: 3, totalTokens: 14, costUsd: 0.125,
      coverage: { calls: 5, usageReported: 4, costReported: 3, errored: 1, ...extra }, ...extra };
    const summary = { calls: 9, inputTokens: 20, outputTokens: 6, nonCachedInputTokens: 15, cachedInputTokens: 5, cacheCreationInputTokens: 2,
      reasoningOutputTokens: 4, totalTokens: 26, costUsd: 0.5, coverage: { calls: 9, usageReported: 8, costReported: 7, errored: 2 }, ...extra };
    const directory = { keys: { 'key-e': { name: 'Build', state: 'active', ...extra } }, users: {}, workspaces: { ws_g: { name: null, state: 'deleted' } }, ...extra };
    f.reply({ object: 'list', data: [row], page: { next: null, hasMore: false, limit: 1, ...extra }, groupBy: 'model',
      summary, window: { since: '2026-09-01T00:00:00.000Z', until: null, ...extra }, money: 'raw', directory, ...extra });
    const report = success(await bin(['usage', 'report', '--group-by', 'model', '--since', '2026-09-01T00:00:00Z', '--until', '2026-09-02T00:00:00Z',
      '--status', 'error', '--provider', 'prov-a', '--model', 'synthetic/model:x', '--agent', 'agent-b', '--project', 'proj-c', '--tag', 'tag-d',
      '--search', 'two words', '--key-id', 'key-e', '--user-id', 'usr_f', '--workspace-id', 'ws_g', '--request-id', 'req-h', '--sessions', 'sourced', '--json'], f.env));
    // The keyId=key-e filter is a secret-named request value, so the directory id key-e is masked (accepted over-masking).
    assert.deepEqual(report, {
      rows: [{ name: 'synthetic-model', calls: 5, inputTokens: 10, outputTokens: 4, nonCachedInputTokens: 8, cachedInputTokens: 2, cacheCreationInputTokens: 1,
        reasoningOutputTokens: 3, totalTokens: 14, costUsd: 0.125, coverage: { calls: 5, usageReported: 4, costReported: 3, errored: 1 } }],
      page: { next: null, hasMore: false, limit: 1 }, groupBy: 'model',
      summary: { calls: 9, inputTokens: 20, outputTokens: 6, nonCachedInputTokens: 15, cachedInputTokens: 5, cacheCreationInputTokens: 2,
        reasoningOutputTokens: 4, totalTokens: 26, costUsd: 0.5, coverage: { calls: 9, usageReported: 8, costReported: 7, errored: 2 } },
      window: { since: '2026-09-01T00:00:00.000Z', until: null }, money: 'raw',
      directory: { keys: { '█': { name: 'Build', state: 'active' } }, users: {}, workspaces: { ws_g: { name: null, state: 'deleted' } } } });
    const point = (base: number) => ({ calls: base + 6, usageReported: base + 5, costReported: base + 4, errored: base + 1, rejected: base + 2,
      inputTokens: base + 50, outputTokens: base + 20, nonCachedInputTokens: base + 41, cachedInputTokens: base + 9, cacheCreationInputTokens: base + 3,
      reasoningOutputTokens: base + 7, totalTokens: base + 70, ...extra });
    f.reply({ object: 'usage_series', apiVersion: 'v1', interval: 'hour', window: { since: '2026-09-01T00:00:00.000Z', until: '2026-09-01T02:00:00.000Z', ...extra },
      buckets: ['2026-09-01T00:00:00.000Z', '2026-09-01T01:00:00.000Z'], groupBy: 'key', rankBy: 'calls', top: 5,
      series: [{ name: 'key-e', totals: point(100), points: [{ ...point(0), bucket: '2026-09-01T01:00:00.000Z' }], ...extra }], summary: point(200),
      money: 'hidden', directory, ...extra });
    const series = success(await invoke(['usage', 'series', '--interval', 'hour', '--since', '2026-09-01T00:00:00Z', '--group-by', 'key',
      '--rank-by', 'costUsd', '--top', '5', '--provider', 'prov-a', '--json'], f.env));
    assert.deepEqual(series, { interval: 'hour', window: { since: '2026-09-01T00:00:00.000Z', until: '2026-09-01T02:00:00.000Z' },
      buckets: ['2026-09-01T00:00:00.000Z', '2026-09-01T01:00:00.000Z'], groupBy: 'key', rankBy: 'calls', top: 5,
      series: [{ name: 'key-e',
        totals: { calls: 106, usageReported: 105, costReported: 104, errored: 101, rejected: 102, inputTokens: 150, outputTokens: 120, nonCachedInputTokens: 141,
          cachedInputTokens: 109, cacheCreationInputTokens: 103, reasoningOutputTokens: 107, totalTokens: 170 },
        points: [{ calls: 6, usageReported: 5, costReported: 4, errored: 1, rejected: 2, inputTokens: 50, outputTokens: 20, nonCachedInputTokens: 41,
          cachedInputTokens: 9, cacheCreationInputTokens: 3, reasoningOutputTokens: 7, totalTokens: 70, bucket: '2026-09-01T01:00:00.000Z' }] }],
      summary: { calls: 206, usageReported: 205, costReported: 204, errored: 201, rejected: 202, inputTokens: 250, outputTokens: 220, nonCachedInputTokens: 241,
        cachedInputTokens: 209, cacheCreationInputTokens: 203, reasoningOutputTokens: 207, totalTokens: 270 },
      money: 'hidden', directory: { keys: { 'key-e': { name: 'Build', state: 'active' } }, users: {}, workspaces: { ws_g: { name: null, state: 'deleted' } } } });
    assert.deepEqual(f.requests.map((r) => r.path), [
      '/observability/v1/usage?groupBy=model&since=2026-09-01T00%3A00%3A00Z&until=2026-09-02T00%3A00%3A00Z&status=error&provider=prov-a&model=synthetic%2Fmodel%3Ax&agent=agent-b&project=proj-c&tag=tag-d&search=two+words&keyId=key-e&userId=usr_f&workspaceId=ws_g&requestId=req-h&sessions=sourced',
      '/observability/v1/usage/series?interval=hour&since=2026-09-01T00%3A00%3A00Z&groupBy=key&rankBy=costUsd&top=5&provider=prov-a',
    ]);
    for (const args of [['usage', 'report'], ['usage', 'report', '--group-by', 'model', '--format', 'csv'], ['usage', 'series', '--interval', 'hour'],
      ['usage', 'series', '--since', '2026-09-01T00:00:00Z'], ['usage', 'report', '--group-by', 'agent', '--sessions', 'all']]) {
      refused(await invoke(args, f.env), 2, args.join(' '));
    }
    assert.equal(f.requests.length, 2);
  } finally { await f.close(); }
});

test('a legacy usage reply that ignored attribution filters is refused, not printed as filtered totals', async () => {
  const f = await fixture();
  try {
    const totals = { calls: 4, inputTokens: 9, outputTokens: 3, nonCachedInputTokens: 7, cachedInputTokens: 2, cacheCreationInputTokens: 0,
      reasoningOutputTokens: 1, totalTokens: 12, costUsd: 0.25 };
    // User management off: no money, directory or coverage in the reply.
    f.reply({ object: 'list', data: [{ name: 'agent-b', ...totals, unpricedCalls: 1 }], page: { next: null, hasMore: false, limit: 1 }, groupBy: 'agent',
      summary: totals, window: { since: null, until: null } });
    for (const filter of [['--key-id', 'key-sentinel-value'], ['--user-id', 'usr_sentinel-value'], ['--workspace-id', 'ws-sentinel-value'],
      ['--request-id', 'req-sentinel-value'], ['--sessions', 'grouped']]) {
      const result = await bin(['usage', 'report', '--group-by', 'agent', ...filter, '--json'], f.env);
      assert.equal(refused(result, 7, filter[0]!, 'sentinel-value'), 'FILTER_UNSUPPORTED');
      assert.match(JSON.parse(result.stderr).error.hint, /ignored the attribution filters/u);
    }
    assert.deepEqual(success(await invoke(['usage', 'report', '--group-by', 'agent', '--provider', 'prov-a', '--json'], f.env)), {
      rows: [{ name: 'agent-b', calls: 4, inputTokens: 9, outputTokens: 3, nonCachedInputTokens: 7, cachedInputTokens: 2, cacheCreationInputTokens: 0,
        reasoningOutputTokens: 1, totalTokens: 12, costUsd: 0.25, unpricedCalls: 1 }],
      page: { next: null, hasMore: false, limit: 1 }, groupBy: 'agent',
      summary: { calls: 4, inputTokens: 9, outputTokens: 3, nonCachedInputTokens: 7, cachedInputTokens: 2, cacheCreationInputTokens: 0,
        reasoningOutputTokens: 1, totalTokens: 12, costUsd: 0.25 },
      window: { since: null, until: null }, money: null, directory: null });
    assert.equal(f.requests.length, 6);
    assert.match((await invoke(['usage', 'report', '--help'], {})).stdout, /--key-id[^\n]*user management/u);
    assert.match((await invoke(['usage', 'series', '--help'], {})).stdout, /--sessions[^\n]*user management/u);
  } finally { await f.close(); }
});

test('a usage reply too large to mask safely is refused with its own code and nothing shown', async () => {
  const f = await fixture();
  try {
    const zero = { calls: 0, inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0, totalTokens: 0 };
    const usage = (size: number) => {
      const ids = Array.from({ length: size }, (_, index) => `key-${String(index).padStart(4, '0')}`);
      return { object: 'list', data: ids.map((name) => ({ name, ...zero })), page: { next: null, hasMore: false, limit: size }, groupBy: 'key',
        summary: zero, window: { since: null, until: null }, money: 'raw',
        directory: { keys: Object.fromEntries(ids.map((id, index) => [id, { name: `Service key named ${index}`, state: 'active' }])), users: {}, workspaces: {} } };
    };
    f.reply(usage(500));
    const result = await invoke(['usage', 'report', '--group-by', 'key', '--json'], f.env);
    assert.equal(refused(result, 7, 'mask limit', 'key-0', 'Service key named'), 'OUTPUT_MASK_LIMIT');
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.hint, 'The gateway reply was too large to mask safely, so nothing is shown.');
    assert.match(error.fix, /--since\/--until.*--workspace-id.*coarser --group-by/u);
    assert.doesNotMatch(error.fix, /--limit|page/u);
    f.reply({ ...usage(500), object: 'usage_series', apiVersion: 'v1', interval: 'hour', window: { since: '2026-09-01T00:00:00.000Z', until: '2026-09-01T01:00:00.000Z' },
      buckets: ['2026-09-01T00:00:00.000Z'], rankBy: 'calls', top: 20, series: [], summary: { ...zero, usageReported: 0, costReported: 0, errored: 0, rejected: 0 } });
    assert.equal(refused(await invoke(['usage', 'series', '--interval', 'hour', '--since', '2026-09-01T00:00:00Z', '--group-by', 'key', '--json'], f.env), 7,
      'series mask limit', 'key-0', 'Service key named'), 'OUTPUT_MASK_LIMIT');
    // Control: a small reply of the same shape is shown; directory names under the key-named field are response aliases (accepted over-masking).
    f.reply(usage(3));
    const shown = success(await invoke(['usage', 'report', '--group-by', 'key', '--json=rows,directory'], f.env));
    assert.deepEqual([shown.rows.map((row: { name: string }) => row.name), shown.directory.keys], [['key-0000', 'key-0001', 'key-0002'],
      { 'key-0000': { name: '█', state: 'active' }, 'key-0001': { name: '█', state: 'active' }, 'key-0002': { name: '█', state: 'active' } }]);
    assert.match((await invoke(['usage', 'report', '--help'], {})).stdout, /exceed the masker's safety limits and are refused rather than shown partially/u);
    assert.equal(f.requests.length, 3);
  } finally { await f.close(); }
});

test('a credential anywhere inside a public input is refused before preview or request, never echoed', async () => {
  const f = await fixture();
  try {
    const credential = 'tokedex_ik_synthetic-placeholder-mid';
    const dry = { ...f.env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: '/unavailable/profile' };
    const writes = [
      ['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1', '--note', `see ${credential} here`],
      ['budgets', 'create', '--target-kind', 'key', '--target-id', `key-${credential}`, '--window', 'day', '--limit', '1'],
      ['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--within-workspace', `ws-${credential}`, '--window', 'day', '--limit', '1'],
      ['budgets', 'edit', '--id', BUD, '--note', `note ${credential}`],
      ['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant', '--idempotency-key', `retry-${credential}`],
    ];
    for (const args of writes) {
      refused(await bin([...args, '--dry-run', '--json'], dry), 2, `dry ${args[1]}`, 'synthetic-placeholder');
      refused(await invoke([...args, '--json'], f.env), 2, args[1]!, 'synthetic-placeholder');
    }
    for (const args of [['budgets', 'list', '--target-id', `x-${credential}`], ['usage', 'report', '--group-by', 'tag', '--search', `find ${credential}`],
      ['spend', 'subject', '--key-id', `k-${credential}`]]) {
      refused(await invoke([...args, '--json'], f.env), 2, args.join(' '), 'synthetic-placeholder');
    }
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('gateway refusals map to exit codes without body echo, never retried', async () => {
  const f = await fixture();
  try {
    for (const [status, exit, args] of [
      [403, 4, ['budgets', 'list']], [404, 5, ['budgets', 'view', '--id', BUD]], [409, 6, ['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1']],
      [403, 4, ['budgets', 'adjust', '--id', BUD, '--amount', '-1', '--reason-code', 'refund']], [409, 6, ['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant', '--idempotency-key', 'k1']],
      [404, 5, ['spend', 'subject', '--user-id', 'usr_x']], [403, 4, ['usage', 'report', '--group-by', 'user']],
    ] as const) {
      f.reply({ error: { code: 'sentinel-private', message: `sentinel-private ${bearer}` } }, status);
      refused(await invoke([...args], f.env), exit, args.join(' '));
    }
    assert.equal(f.requests.length, 7);
  } finally { await f.close(); }
});

test('malformed replies are invalid reads, and applied-but-unreadable for accepted writes', async () => {
  const f = await fixture();
  try {
    // Structurally complete records, each with one bad nested value or a reply that is not what was asked.
    const other = 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y4';
    const subject = { object: 'subject_limits', subject: { userId: 'usr_q' }, effective: null, budgets: [], rateLimits: [],
      spend: { day: null, week: null, month: null, total: null }, ledger };
    const series = { object: 'series', scope: { kind: 'user', id: 'usr_q' }, window: 'day',
      points: [{ windowStart: '2026-09-01T00:00:00.000Z', spent: usd('0.100000'), calls: 1, unpricedCalls: 0, estimatedCalls: 0, inputTokens: 2, outputTokens: 3 }] };
    const members = { object: 'list', budgetId: BUD, window: 'day', windowStart: null, resetsAt: null,
      data: [{ scope: { kind: 'key', id: 'key-gamma' }, spent: null, remaining: null, state: 'ok', calls: 1 }] };
    const settlement = { id: 'req-9:0', kind: 'attempt', requestId: 'req-9', admittedAt: null, settledAt: null, cost: null, pricing: 'none',
      provider: null, model: null, deploymentId: null, priceSource: null, priceVersion: null, usage: null };
    const totals = { calls: 1, usageReported: 1, costReported: 1, errored: 0, rejected: 0, inputTokens: 2, outputTokens: 3, nonCachedInputTokens: 2,
      cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 5 };
    const usageSeries = { object: 'usage_series', interval: 'hour', window: { since: '2026-09-01T00:00:00.000Z', until: '2026-09-01T01:00:00.000Z' },
      buckets: ['2026-09-01T00:00:00.000Z'], groupBy: null, rankBy: 'calls', top: 20, summary: totals,
      series: [{ name: 'all', totals, points: [{ ...totals, bucket: '2026-09-01T00:00:00.000Z' }] }] };
    const rollup = { object: 'list', data: [], groupBy: 'tag', summary: { calls: 0, inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0,
      cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }, window: { since: null, until: null } };
    const ok: [unknown, string[]][] = [[subject, ['spend', 'subject', '--user-id', 'usr_q']], [series, ['spend', 'series', '--user-id', 'usr_q']],
      [members, ['budgets', 'members', '--id', BUD]], [{ object: 'list', data: [settlement] }, ['spend', 'settlements', '--user-id', 'usr_q']],
      [usageSeries, ['usage', 'series', '--interval', 'hour', '--since', '2026-09-01T00:00:00Z']],
      [{ ...rollup, page: { next: null, hasMore: false, limit: 0 } }, ['usage', 'report', '--group-by', 'tag']],
      // The org selector resolves to the gateway's one org scope id.
      [{ ...subject, subject: { orgId: 'org_default' } }, ['spend', 'subject', '--scope-kind', 'org']],
      [{ ...series, scope: { kind: 'org', id: 'org_default' } }, ['spend', 'series', '--scope-kind', 'org']]];
    // Controls: each base record is accepted as is.
    for (const [reply, args] of ok) { f.reply(reply); success(await invoke([...args, '--json'], f.env)); }
    const bad = (label: string, reply: unknown, args: readonly string[]) => [label, reply, args] as const;
    for (const [label, reply, args] of [
      bad('money number', { object: 'list', data: [{ ...view, limit: { amount: 12.5, currency: 'USD' } }], ledger }, ['budgets', 'list']),
      bad('money currency', { ...view, limit: { amount: '12.5', currency: 'EUR' } }, ['budgets', 'view', '--id', BUD]),
      bad('ledger pending', { object: 'list', data: [], ledger: { ...ledger, pending: '3' } }, ['budgets', 'list']),
      bad('series time', { ...series, points: [{ windowStart: 'not-a-time' }] }, ['spend', 'series', '--user-id', 'usr_q']),
      bad('usage rows', { object: 'list', data: 'rows' }, ['usage', 'report', '--group-by', 'tag']),
      // Budget records: the gateway's target alternatives, policy enums and the asked id.
      bad('key target without id', { object: 'list', data: [{ ...view, target: { kind: 'key' } }], ledger }, ['budgets', 'list']),
      bad('each target without member', { ...view, target: { kind: 'each' } }, ['budgets', 'view', '--id', BUD]),
      bad('each target of users', { ...view, target: { kind: 'each', member: 'user' } }, ['budgets', 'view', '--id', BUD]),
      bad('org target with id', { ...view, target: { kind: 'org', id: 'x', member: 'key' } }, ['budgets', 'view', '--id', BUD]),
      bad('key target with within', { ...view, target: { kind: 'key', id: 'key-alpha', within: { kind: 'workspace', id: 'ws-beta' } } }, ['budgets', 'view', '--id', BUD]),
      bad('empty target id', { ...view, target: { kind: 'workspace', id: '' } }, ['budgets', 'view', '--id', BUD]),
      bad('within extra field', { ...view, target: { kind: 'user', id: 'usr_q', within: { kind: 'workspace', id: 'ws-beta', name: 'x' } } }, ['budgets', 'view', '--id', BUD]),
      bad('unknownPrice', { ...view, unknownPrice: 'maybe' }, ['budgets', 'view', '--id', BUD]),
      bad('onLimit', { ...view, onLimit: 'block' }, ['budgets', 'view', '--id', BUD]),
      bad('counting', { ...view, counting: 'forever' }, ['budgets', 'view', '--id', BUD]),
      bad('progress state', { ...view, progress: { ...view.progress, state: 'red' } }, ['budgets', 'view', '--id', BUD]),
      bad('view of another budget', { ...view, id: other }, ['budgets', 'view', '--id', BUD]),
      bad('members of another budget', { ...members, budgetId: other }, ['budgets', 'members', '--id', BUD]),
      bad('member empty scope', { ...members, data: [{ ...members.data[0], scope: { kind: '', id: '' } }] }, ['budgets', 'members', '--id', BUD]),
      bad('member empty state', { ...members, data: [{ ...members.data[0], state: '' }] }, ['budgets', 'members', '--id', BUD]),
      // Spend records: the asked subject and scope, the gateway's scope kinds, non-empty ids.
      bad('subject with no id', { ...subject, subject: {} }, ['spend', 'subject', '--user-id', 'usr_q']),
      bad('subject of another user', { ...subject, subject: { userId: 'usr_r' } }, ['spend', 'subject', '--user-id', 'usr_q']),
      bad('subject id under another kind', { ...subject, subject: { workspaceId: 'usr_q' } }, ['spend', 'subject', '--user-id', 'usr_q']),
      bad('subject of a key not asked', { ...subject, subject: { keyId: 'key-beta', userId: 'usr_q' } }, ['spend', 'subject', '--key-id', 'key-alpha']),
      bad('org subject not the org', { ...subject, subject: { workspaceId: 'ws-beta' } }, ['spend', 'subject', '--scope-kind', 'org']),
      bad('subject empty id', { ...subject, subject: { userId: 'usr_q', workspaceId: '' } }, ['spend', 'subject', '--user-id', 'usr_q']),
      bad('subject rate scope kind', { ...subject, rateLimits: [{ scope: { kind: 'team', id: 'x' }, perMinute: 1, burst: 1, enforcement: 'replica' }] },
        ['spend', 'subject', '--user-id', 'usr_q']),
      bad('series of the org for a user', { ...series, scope: { kind: 'org', id: 'org_default' } }, ['spend', 'series', '--user-id', 'usr_q']),
      bad('series of another workspace', { ...series, scope: { kind: 'workspace', id: 'ws-other' } }, ['spend', 'series', '--scope-kind', 'workspace', '--scope-id', 'ws-beta']),
      bad('series point calls', { ...series, points: [{ ...series.points[0], calls: '1' }] }, ['spend', 'series', '--user-id', 'usr_q']),
      bad('settlement empty id', { object: 'list', data: [{ ...settlement, id: '' }] }, ['spend', 'settlements', '--user-id', 'usr_q']),
      bad('settlement kind', { object: 'list', data: [{ ...settlement, kind: 'refund' }] }, ['spend', 'settlements', '--user-id', 'usr_q']),
      bad('settlement usage tokens', { object: 'list', data: [{ ...settlement, usage: { inputTokens: -1 } }] }, ['spend', 'settlements', '--user-id', 'usr_q']),
      // Usage: an unpaginated rollup, and series records.
      bad('usage cursor', { ...rollup, page: { next: 'cursor-1', hasMore: false, limit: 0 } }, ['usage', 'report', '--group-by', 'tag']),
      bad('usage hasMore', { ...rollup, page: { next: null, hasMore: true, limit: 0 } }, ['usage', 'report', '--group-by', 'tag']),
      bad('usage cursor and hasMore', { ...rollup, page: { next: 'cursor-1', hasMore: true, limit: 0 } }, ['usage', 'report', '--group-by', 'tag']),
      bad('usage page limit', { ...rollup, page: { next: null, hasMore: false, limit: '0' } }, ['usage', 'report', '--group-by', 'tag']),
      bad('usage series bucket', { ...usageSeries, series: [{ ...usageSeries.series[0], points: [{ ...totals, bucket: 'soon' }] }] },
        ['usage', 'series', '--interval', 'hour', '--since', '2026-09-01T00:00:00Z']),
      bad('usage series totals', { ...usageSeries, summary: { ...totals, rejected: 1.5 } }, ['usage', 'series', '--interval', 'hour', '--since', '2026-09-01T00:00:00Z']),
    ]) {
      f.reply(reply);
      assert.equal(refused(await invoke([...args, '--json'], f.env), 7, label), 'INVALID_RESPONSE', label);
    }
    for (const [reply, args] of [
      [{ object: 'list', data: [{ ...view, limit: { amount: 12.5, currency: 'USD' } }], ledger }, ['budgets', 'list']],
      [{ ...view, limit: { amount: '12.5', currency: 'EUR' } }, ['budgets', 'view', '--id', BUD]],
      [{ object: 'list', data: [], ledger: { ...ledger, pending: '3' } }, ['budgets', 'list']],
      [{ object: 'series', scope: { kind: 'org', id: 'org_default' }, window: 'day', points: [{ windowStart: 'not-a-time' }] }, ['spend', 'series', '--scope-kind', 'org']],
      [{ object: 'list', data: 'rows' }, ['usage', 'report', '--group-by', 'tag']],
    ] as const) {
      f.reply(reply);
      assert.equal(refused(await invoke([...args], f.env), 7, args.join(' ')), 'INVALID_RESPONSE');
    }
    for (const [reply, args] of [
      [{ object: 'budget' }, ['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1']],
      [{ object: 'budget', id: BUD, deleted: false }, ['budgets', 'remove', '--id', BUD]],
      [{ object: 'budget', id: 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y4', deleted: true }, ['budgets', 'remove', '--id', BUD]],
      [{ object: 'budget_adjustment', id: 'adj:1', budgetId: BUD, scope: { kind: 'org', id: 'org_default' }, window: 'day', amount: -1, reasonCode: 'grant' },
        ['budgets', 'adjust', '--id', BUD, '--amount', '-1', '--reason-code', 'grant']],
      ['not json', ['budgets', 'edit', '--id', BUD, '--limit', '2']],
      [{ ...view, target: { kind: 'key' } }, ['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1']],
      [{ ...view, counting: 'forever' }, ['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1']],
      [{ ...view, unknownPrice: 'maybe' }, ['budgets', 'edit', '--id', BUD, '--limit', '2']],
      [{ ...view, id: 'bud_01K2M3N4P5Q6R7S8T9V0W1X2Y4' }, ['budgets', 'edit', '--id', BUD, '--limit', '2']],
      [{ object: 'budget_adjustment', id: 'adj:1', budgetId: BUD, scope: { kind: '', id: '' }, window: 'day', amount: usd('1.000000'), reasonCode: 'grant' },
        ['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant']],
      [{ object: 'budget_adjustment', id: 'adj:1', budgetId: BUD, scope: { kind: 'key', id: '' }, window: 'day', amount: usd('1.000000'), reasonCode: 'grant' },
        ['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant']],
      [{ object: 'budget_adjustment', id: '', budgetId: BUD, scope: { kind: 'key', id: 'key-alpha' }, window: 'day', amount: usd('1.000000'), reasonCode: 'grant' },
        ['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant']],
    ] as const) {
      if (typeof reply === 'string') f.raw(reply); else f.reply(reply, 201);
      const result = await invoke([...args], f.env);
      assert.equal(refused(result, 1, args.join(' ')), 'CHANGE_APPLIED_RESPONSE_INVALID');
      // An unparseable body fails in the transport; every readable reply fails in the projection.
      assert.match(JSON.parse(result.stderr).error.fix, typeof reply === 'string' ? /^Inspect gateway state before repeating any write;/u
        : /^Inspect gateway state before repeating the write\./u, args.join(' '));
    }
  } finally { await f.close(); }
});

test('reply strings and gateway keys carrying credentials are masked whole, and masked-key collisions fail closed', async () => {
  const f = await fixture();
  try {
    // Synthetic placeholders in the tokedex_<family>_ shape, not real tokens.
    const credential = (label: string) => `tokedex_mk_synthetic-placeholder-${label}`;
    f.reply({ ...view, note: `Cap ${credential('note')}` });
    assert.equal(success(await bin(['budgets', 'view', '--id', BUD, '--json'], f.env), 'synthetic-placeholder').budget.note, '█');
    f.reply({ ...view, note: credential('created') }, 201);
    assert.equal(success(await invoke(['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1', '--json'], f.env), 'synthetic-placeholder').budget.note, '█');
    f.reply({ object: 'list', data: [{ id: 'req-9:0', kind: 'attempt', requestId: 'req-9', admittedAt: null, settledAt: null, cost: null, pricing: 'none',
      provider: null, model: credential('model'), deploymentId: null, priceSource: null, priceVersion: null, usage: null }] });
    const settlement = success(await invoke(['spend', 'settlements', '--key-id', 'key-alpha', '--json'], f.env), 'synthetic-placeholder').settlements[0];
    assert.deepEqual([settlement.model, settlement.requestId], ['█', 'req-9']);
    const zero = { calls: 0, inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0, totalTokens: 0 };
    const usage = (keys: Record<string, unknown>) => ({ object: 'list', data: [], page: { next: null, hasMore: false, limit: 0 }, groupBy: 'key',
      summary: zero, window: { since: null, until: null }, money: 'raw', directory: { keys, users: {}, workspaces: {} } });
    f.reply(usage({ 'key-e': { name: credential('directory'), state: 'active' }, [credential('id')]: { name: 'Build', state: 'active' } }));
    assert.deepEqual(success(await invoke(['usage', 'report', '--group-by', 'key', '--json=directory'], f.env), 'synthetic-placeholder').directory,
      { keys: { 'key-e': { name: '█', state: 'active' }, '█': { name: 'Build', state: 'active' } }, users: {}, workspaces: {} });
    f.reply(usage({ [credential('one')]: { name: null, state: 'deleted' }, [credential('two')]: { name: null, state: 'deleted' } }));
    const collided = await invoke(['usage', 'report', '--group-by', 'key', '--json'], f.env);
    assert.equal(refused(collided, 7, 'collision', 'synthetic-placeholder'), 'INVALID_RESPONSE');
    assert.equal(JSON.parse(collided.stderr).error.hint, 'The gateway reply has names that would display identically once masked, so nothing is shown.');
  } finally { await f.close(); }
});

test('a secret learned from context in one reply field is masked bare in every other field', async () => {
  const f = await fixture();
  try {
    const row = (provider: string, bare: Record<string, string>) => ({ id: 'req-9:0', kind: 'attempt', requestId: 'req-9', admittedAt: null, settledAt: null,
      cost: null, pricing: 'none', provider, model: 'synthetic-model', deploymentId: null, priceSource: null, priceVersion: null, usage: null, ...bare });
    // Each context is completed with the tuple's own obviously synthetic value at runtime.
    for (const [context, field, value] of [['see https://x.test/?token=', 'priceSource', 'synthetic-link-alias'],
      ['secret: ', 'priceVersion', 'synthetic-assign-alias'], ['Authorization Bearer ', 'deploymentId', 'synthetic-bearer-alias']] as const) {
      f.reply({ object: 'list', data: [row(`${context}${value}`, { [field]: value })] });
      const settlement = success(await invoke(['spend', 'settlements', '--key-id', 'key-alpha', '--json'], f.env), value).settlements[0];
      assert.deepEqual([settlement.provider, settlement[field], settlement.requestId, settlement.model], ['█', '█', 'req-9', 'synthetic-model'], field);
    }
    const noted = 'synthetic-note-alias';
    f.reply({ ...view, note: `password=${noted}`, target: { kind: 'key', id: noted } });
    const viewed = success(await bin(['budgets', 'view', '--id', BUD, '--json'], f.env), noted).budget;
    assert.deepEqual([viewed.note, viewed.target, viewed.id, viewed.counting], ['█', { kind: 'key', id: '█' }, BUD, 'window']);
    // Control: public ids and an ordinary note are not over-masked.
    f.reply({ ...view, note: 'Quarterly cap for build agents' });
    assert.deepEqual(success(await invoke(['budgets', 'view', '--id', BUD, '--json'], f.env)).budget, { ...shown, note: 'Quarterly cap for build agents' });
    // A note another client stored can teach an output field name as an alias. The CLI's own field
    // names are fixed and never masked, so no field is renamed or dropped; values are masked as ever.
    const owned = 'Owner key: budget';
    f.reply({ object: 'list', data: [{ ...view, note: owned }], ledger });
    assert.deepEqual(success(await invoke(['budgets', 'list', '--json'], f.env)), { budgets: [{ ...shown, note: '█' }],
      ledger: { mode: 'embedded', state: 'ok', pending: 3, lastSyncAt: null, rateLimits: 'replica' } });
    f.reply({ ...view, note: owned });
    assert.deepEqual(success(await bin(['budgets', 'view', '--id', BUD, '--json'], f.env)), { budget: { ...shown, note: '█' } });
    assert.deepEqual(success(await invoke(['budgets', 'view', '--id', BUD, '--json=budget'], f.env)), { budget: { ...shown, note: '█' } });
    assert.deepEqual(success(await invoke(['budgets', 'edit', '--id', BUD, '--limit', '6', '--json'], f.env)), { budget: { ...shown, note: '█' }, preview: null });
    f.reply({ ...view, note: 'token: limit' });
    assert.deepEqual(success(await invoke(['budgets', 'view', '--id', BUD, '--json'], f.env)), { budget: { ...shown, note: '█' } });
    // Field names of eight or more characters, which a reply-learned alias would otherwise reach.
    f.reply({ object: 'list', data: [{ ...view, note: 'Owner key: progress' }], ledger });
    assert.deepEqual(success(await invoke(['budgets', 'list', '--json'], f.env)).budgets, [{ ...shown, note: '█' }]);
    for (const note of ['Owner key: progress', 'token: alertThresholds', 'secret: overridesDefaults']) {
      f.reply({ ...view, note });
      assert.deepEqual(success(await invoke(['budgets', 'view', '--id', BUD, '--json'], f.env)), { budget: { ...shown, note: '█' } }, note);
    }
    // A reply-learned alias shorter than eight characters masks only in place, so `window` stays shown elsewhere.
    f.reply({ ...view, note: 'key: window' });
    assert.deepEqual(success(await invoke(['budgets', 'view', '--id', BUD, '--json'], f.env)), { budget: { ...shown, note: '█' } });
    // An adjust reply that teaches `adjustment` without echoing the sent key.
    f.reply({ object: 'budget_adjustment', id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key-alpha' }, window: 'month', amount: usd('1.000000'),
      reasonCode: 'grant', detail: 'key=adjustment' }, 201);
    const adjusted = { id: 'adj:7d1f', budgetId: BUD, scope: { kind: 'key', id: 'key-alpha' }, window: 'month', amount: { amount: '1.000000', currency: 'USD' }, reasonCode: 'grant' };
    const adjust = ['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant', '--idempotency-key', 'retry-2'];
    assert.deepEqual(success(await bin([...adjust, '--json'], f.env)), { adjustment: adjusted, preview: null });
    assert.deepEqual(success(await invoke([...adjust, '--json=adjustment'], f.env)), { adjustment: adjusted });
  } finally { await f.close(); }
});

test('a secret the projection drops from the raw reply still masks its bare echo in a projected field', async () => {
  const f = await fixture();
  try {
    // Dropped secret-named field, echoed bare in the note.
    const dropped = 'synthetic-dropped-alias';
    f.reply({ ...view, note: dropped, extensions: { token: dropped } });
    const viewed = success(await bin(['budgets', 'view', '--id', BUD, '--json'], f.env), dropped).budget;
    assert.deepEqual([viewed.note, viewed.id, viewed.counting], ['█', BUD, 'window']);
    // Dropped link and assignment text, echoed bare in settlement fields.
    const droppedLink = 'synthetic-dropped-link'; const droppedAssigned = 'synthetic-dropped-assigned';
    f.reply({ object: 'list', debug: `retry https://x.test/?token=${droppedLink} or password=${droppedAssigned}`, data: [{ id: 'req-9:0', kind: 'attempt', requestId: 'req-9',
      admittedAt: null, settledAt: null, cost: null, pricing: 'none', provider: 'prov-a', model: 'synthetic-model', deploymentId: null,
      priceSource: droppedLink, priceVersion: droppedAssigned, usage: null }] });
    const settlement = success(await invoke(['spend', 'settlements', '--key-id', 'key-alpha', '--json'], f.env), droppedLink, droppedAssigned).settlements[0];
    assert.deepEqual([settlement.priceSource, settlement.priceVersion, settlement.provider, settlement.model], ['█', '█', 'prov-a', 'synthetic-model']);
    // A dropped write reply field: the accepted write still prints only masked values.
    const written = 'synthetic-written-alias';
    f.reply({ ...view, note: written, secret: written }, 201);
    assert.equal(success(await invoke(['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1', '--json'], f.env), written).budget.note, '█');
  } finally { await f.close(); }
});

test('a dry-run preview is masked: a token-shaped host never reaches stdout or stderr', async () => {
  const f = await fixture();
  try {
    const host = 'https://tokedex_ik_x_y.example.test';
    const result = await bin(['budgets', 'remove', '--id', BUD, '--host', host, '--dry-run', '--json'],
      { ...f.env, TOKEDEX_TOKEN: undefined, TOKEDEX_HOST: undefined, XDG_CONFIG_HOME: '/unavailable/profile' });
    const data = success(result, 'tokedex_ik_x_y');
    assert.ok(!result.stderr.includes('tokedex_ik_x_y'));
    assert.deepEqual(data.preview.request, { action: 'remove-budget', id: BUD, profile: 'default', origin: '█' });
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});

test('a value that could hide a credential is refused with a hint naming why; benign text is accepted', async () => {
  const f = await fixture();
  try {
    const dry = { ...f.env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: '/unavailable/profile' };
    const create = (note: string) => ['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1', '--note', note, '--dry-run', '--json'];
    for (const note of ['Alert at 80% of plan', 'Rotate api_key=later', 'Ops secret: rotate', 'See #reset', 'Bearer abc123']) {
      const result = await bin(create(note), dry);
      refused(result, 2, note, note);
      const error = JSON.parse(result.stderr).error;
      assert.equal(error.hint, 'A public input was refused because it could hide a credential.');
      assert.match(error.fix, /a percent sign, bare or written %25 \(which decodes to %\), or an escape that is not valid UTF-8; name: value or name=value where the name contains token, secret, password, key, credential, authorization or cookie; a #, \? or & directly before such a name, or before reset or invite, with or without =; or #reset or #invite/u);
    }
    // The wording names forms the check always refused: %25, and #, ? or & before a secret-sounding name without =.
    for (const note of ['Cap 100%25', 'See #token-rotation', 'R&D?key', 'a?reset']) refused(await bin(create(note), dry), 2, note, note);
    for (const note of ['Budget for Q3 (aa_router)', 'Owner: platform']) {
      assert.equal(success(await invoke(create(note), dry)).preview.request.note, note);
    }
    assert.equal(f.requests.length, 0);
    assert.match((await invoke(['budgets', 'create', '--help'], {})).stdout, /--note[^\n]*refused locally if it could hide a credential: a percent sign, bare or written %25 \(which decodes to %\)[^\n]*a #, \? or & directly before such a name/u);
    assert.match((await invoke(['usage', 'series', '--help'], {})).stdout, /--key-id[^\n]*serves no usage series/u);
  } finally { await f.close(); }
});

// Every byte of the text, percent-encoded: decoded by the masker's two rounds, never by a credential parser.
const encodeAll = (text: string) => [...Buffer.from(text)].map((byte) => `%${byte.toString(16).padStart(2, '0').toUpperCase()}`).join('');

test('reply leakage: complete tokens as values and names, encoded echoes, token links and masker limits', async () => {
  const f = await fixture(); const keys = await mkdtemp(join(tmpdir(), 'cli-leak-'));
  try {
    const token = mintAccessToken('mk', 0).token;
    // 1. A complete credential as a value and as a gateway-supplied name.
    f.reply({ object: 'list', data: [{ id: 'req-9:0', kind: 'attempt', requestId: 'req-9', admittedAt: null, settledAt: null, cost: null, pricing: 'none',
      provider: token, model: 'synthetic-model', deploymentId: null, priceSource: null, priceVersion: null, usage: { [token]: 4, inputTokens: 3 } }] });
    assert.deepEqual(success(await invoke(['spend', 'settlements', '--key-id', 'key-alpha', '--json'], f.env), token).settlements[0],
      { id: 'req-9:0', kind: 'attempt', requestId: 'req-9', admittedAt: null, settledAt: null, cost: null, pricing: 'none', provider: '█',
        model: 'synthetic-model', deploymentId: null, priceSource: null, priceVersion: null, usage: { '█': 4, inputTokens: 3 } });
    // 2. The known bearer percent-encoded once and twice.
    const once = encodeAll(bearer); const twice = once.replaceAll('%', '%25');
    for (const echo of [once, twice]) {
      f.reply({ ...view, note: `Echo ${echo}` });
      assert.equal(success(await invoke(['budgets', 'view', '--id', BUD, '--json'], f.env), once, twice).budget.note, '█');
    }
    // 3. Token links in directory names (a usage cursor is refused outright: the rollup is unpaginated).
    const zero = { calls: 0, inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
    f.reply({ object: 'list', data: [], page: { next: null, hasMore: false, limit: 0 }, groupBy: 'key', summary: zero, window: { since: null, until: null }, money: 'raw',
      directory: { keys: { 'key-e': { name: 'Join https://gateway.example.test/#reset', state: 'active' } }, users: { usr_q: { name: 'See /observability/v1/usage?token=synthetic-link-value', state: 'active' } }, workspaces: {} } });
    const usage = success(await invoke(['usage', 'report', '--group-by', 'key', '--json=page,directory'], f.env), 'synthetic-link-value', '#reset');
    assert.deepEqual(usage, { page: { next: null, hasMore: false, limit: 0 },
      directory: { keys: { 'key-e': { name: '█', state: 'active' } }, users: { usr_q: { name: '█', state: 'active' } }, workspaces: {} } });
    // 4. A masker limit fails the whole reply closed: a read and an accepted write.
    // Reply fragments shorter than eight characters teach no alias, and 1100 longer ones exceed a 4096-character
    // note, so they sit in a raw field the projection drops: the whole reply is still masked.
    const crowded = `#reset ${Array.from({ length: 1100 }, (_, index) => `fragment-${index}`).join('&')}`;
    f.reply({ ...view, debug: crowded });
    const limitRead = await invoke(['budgets', 'view', '--id', BUD, '--json'], f.env);
    assert.equal(refused(limitRead, 7, 'limit read', '#reset'), 'OUTPUT_MASK_LIMIT');
    // budgets view has no window, filter or grouping flags, so its fix names none.
    assert.doesNotMatch(JSON.parse(limitRead.stderr).error.fix, /--/u);
    f.reply({ ...view, debug: crowded }, 201);
    const limitWrite = await invoke(['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1', '--json'], f.env);
    assert.equal(refused(limitWrite, 1, 'limit write', '#reset'), 'CHANGE_APPLIED_RESPONSE_INVALID');
    assert.equal(JSON.parse(limitWrite.stderr).error.hint, 'The gateway accepted the write, but its response was too large to mask safely, so nothing is shown.');
    // 2, for limits: the inference key percent-encoded once and twice.
    const ik = mintAccessToken('ik', 0);
    const path = await keyFile(keys, 'ik.key', ik.token);
    const ikOnce = encodeAll(ik.token);
    f.reply({ ...limitsReply(ik.keyId), key_id: ikOnce, rate_limits: [{ scope: ikOnce.replaceAll('%', '%25'), requests_per_minute: 1, remaining: 1, reset_ms: 1 }] });
    const limited = await bin(['limits', '--key-file', path, '--json=keyId,rateLimits'], { ...f.env, TOKEDEX_TOKEN: undefined });
    assert.deepEqual(success(limited, ik.token, ikOnce), { keyId: '█', rateLimits: [{ scope: '█', requests_per_minute: 1, remaining: 1, reset_ms: 1 }] });
    assert.ok(!limited.stderr.includes(ik.token));
  } finally { await f.close(); await rm(keys, { recursive: true, force: true }); }
});

test('every write dry-run previews requested values with no request, profile read, credential or file', async () => {
  const f = await fixture(); const locked = await mkdtemp(join(tmpdir(), 'cli-locked-'));
  try {
    // An unreadable profile root: a dry-run that opened custody would fail.
    await chmod(locked, 0o000);
    const env = { ...f.env, TOKEDEX_TOKEN: undefined, XDG_CONFIG_HOME: locked };
    const requested = { profile: 'default', origin: f.host };
    // keys.ts preview()'s envelope, written out: spend builds its own, so both must stay exactly this.
    const order = ['applied', 'authoritative', 'basis', 'request', 'diff', 'limitations'];
    const envelope = { applied: false, authoritative: false, basis: 'unavailable', diff: { before: null, after: null },
      limitations: ['Requested changes only; current state, permissions and gateway adjustments are unobserved.',
        'No gateway request, provider credential input or profile read, file creation or lock was performed.'] };
    for (const [args, request] of [
      [['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--within-workspace', 'ws-beta', '--window', 'week', '--limit', '12.5',
        '--alert-threshold', '40', '--alert-threshold', '90'], { action: 'create-budget', target: { kind: 'user', id: 'usr_q', within: { kind: 'workspace', id: 'ws-beta' } },
        window: 'week', limit: '12.5', alertThresholds: [40, 90] }],
      [['budgets', 'edit', '--id', BUD, '--clear-note', '--limit', '4'], { action: 'edit-budget', id: BUD, limit: '4', note: null }],
      [['budgets', 'remove', '--id', BUD], { action: 'remove-budget', id: BUD }],
      [['budgets', 'adjust', '--id', BUD, '--amount', '-2.5', '--reason-code', 'refund', '--idempotency-key', 'retry-1'],
        { action: 'adjust-budget', id: BUD, amount: '-2.5', reasonCode: 'refund', idempotencyKey: 'retry-1' }],
    ] as const) {
      const { preview } = success(await bin([...args, '--dry-run', '--json'], env));
      const { request: shownRequest, ...rest } = preview as Record<string, unknown>;
      assert.deepEqual([Object.keys(preview), rest, shownRequest], [order, envelope, { ...request, ...requested }], args.join(' '));
    }
    // Neutral input, where spend's and main's preview contracts agree, under a named profile: the same envelope and metadata.
    const named = ['--profile', 'ops-synthetic', '--dry-run', '--json'];
    const edit = success(await bin(['budgets', 'edit', '--id', BUD, '--note', 'Quarterly cap', ...named], env)).preview;
    assert.deepEqual([Object.keys(edit), edit], [order, { ...envelope, request: { action: 'edit-budget', id: BUD, note: 'Quarterly cap', profile: 'ops-synthetic', origin: f.host } }]);
    const { request: keyRequest, ...keyEnvelope } = success(await bin(['api-keys', 'create', '--name', 'synthetic-name', '--all-models', ...named], env)).preview;
    assert.deepEqual([Object.keys({ ...keyEnvelope, request: keyRequest }).sort(), keyEnvelope, keyRequest.profile, keyRequest.origin],
      [[...order].sort(), envelope, 'ops-synthetic', f.host]);
    // With the bearer set, the public Idempotency-Key is still shown as given, however short.
    const tokened = { ...env, TOKEDEX_TOKEN: bearer };
    const adjust = ['budgets', 'adjust', '--id', BUD, '--amount', '1', '--reason-code', 'grant'];
    for (const key of ['retry-1', 'id', 'a']) {
      assert.equal(success(await bin([...adjust, '--idempotency-key', key, '--dry-run', '--json'], tokened)).preview.request.idempotencyKey, key, key);
    }
    // Inputs carrying the bearer, a value derived from it, a credential prefix or secret-shaped text are refused before any
    // preview, never echoed; no previewed value can carry the bearer to the masker, so none prints as █ here.
    const prefixed = ['tokedex_ik_', 'tokedex_mk_', 'tokedex_ss_', 'tokedex_iv_', 'tokedex_rs_', 'tokedex_vk_'].flatMap((prefix) => [`${prefix}synthetic-placeholder`, `retry-${prefix}synthetic-placeholder`]);
    for (const args of [...[bearer, `retry-${bearer}`, encodeAll(bearer), ...prefixed].map((key) => [...adjust, '--idempotency-key', key]),
      ['budgets', 'edit', '--id', BUD, '--note', `Cap ${bearer} now`], ['budgets', 'edit', '--id', BUD, '--note', '["synthetic\\u002dadmin\\u002dbearer"]'],
      ['budgets', 'edit', '--id', BUD, '--note', 'Cap tokedex_mk_synthetic-placeholder-note'], ['budgets', 'edit', '--id', BUD, '--note', 'password=synthetic-hidden-value']]) {
      refused(await bin([...args, '--dry-run', '--json'], tokened), 2, args.join(' '), 'synthetic-placeholder', 'synthetic-hidden-value', encodeAll(bearer));
    }
    // The bearer in use as the key of a real write is refused before dispatch too.
    refused(await bin([...adjust, '--idempotency-key', bearer, '--json'], { ...f.env, XDG_CONFIG_HOME: locked }), 2, 'bearer key write');
    // A profile name is previewed metadata too: one carrying a credential is refused, never echoed.
    refused(await bin(['budgets', 'remove', '--id', BUD, '--profile', 'tokedex_mk_synthetic-profile', '--dry-run', '--json'], tokened), 2, 'credential profile', 'tokedex_mk_');
    refused(await bin(['budgets', 'remove', '--id', BUD, '--dry-run', '--json'], { ...tokened, TOKEDEX_PROFILE: bearer }), 2, 'bearer profile');
    refused(await invoke(['budgets', 'create', '--target-kind', 'key', '--target-id', bearer, '--window', 'day', '--limit', '1', '--dry-run'],
      { ...env, TOKEDEX_TOKEN: bearer }), 2, 'bearer in dry-run');
    assert.equal(f.requests.length, 0); assert.deepEqual(await readdir(f.directory), []);
    await chmod(locked, 0o700); assert.deepEqual(await readdir(locked), []);
  } finally { await chmod(locked, 0o700); await rm(locked, { recursive: true, force: true }); await f.close(); }
});

test('write jq filters preflight before any request', async () => {
  const f = await fixture();
  try {
    for (const args of [['budgets', 'create', '--target-kind', 'user', '--target-id', 'usr_q', '--window', 'day', '--limit', '1'], ['budgets', 'edit', '--id', BUD, '--limit', '1'],
      ['budgets', 'remove', '--id', BUD], ['budgets', 'adjust', '--id', BUD, '--amount', '-1', '--reason-code', 'refund']]) {
      refused(await bin([...args, '--json', '--jq', 'bad('], f.env), 2, args.join(' '));
    }
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});

const limitsReply = (keyId: string) => ({ object: 'limits', key_id: keyId,
  budgets: [{ scope: 'key', window: 'day', applies_via: 'explicit', resets_at: '2026-09-16T00:00:00.000Z', exhausted: false,
    limit_usd: '2.000000', spent_usd: '0.500000', remaining_usd: '1.500000' }, { scope: 'org', window: 'month', applies_via: 'default', resets_at: null, exhausted: true }],
  rate_limits: [{ scope: 'key', requests_per_minute: 60, remaining: 59, reset_ms: 1000 }] });

async function keyFile(directory: string, name: string, text: string, mode = 0o600) {
  const path = join(directory, name); await writeFile(path, text, { mode }); await chmod(path, mode); return path;
}

test('limits reads only an explicit inference key from a protected file or stdin, never the admin bearer or profile', async () => {
  const f = await fixture(); const keys = await mkdtemp(join(tmpdir(), 'cli-limits-'));
  try {
    const ik = mintAccessToken('ik', 0); const other = mintAccessToken('ik', 1);
    const env = { ...f.env, XDG_CONFIG_HOME: '/unavailable/profile' };
    f.reply(limitsReply(ik.keyId));
    const path = await keyFile(keys, 'ik.key', `${ik.token}\n`);
    const data = success(await bin(['limits', '--key-file', path, '--json'], env), ik.token);
    // The raw key_id is secret-named, so the key's public id is masked (accepted over-masking).
    assert.deepEqual(data, { keyId: '█', budgets: [{ scope: 'key', window: 'day', applies_via: 'explicit', resets_at: '2026-09-16T00:00:00.000Z',
      exhausted: false, limit_usd: '2.000000', spent_usd: '0.500000', remaining_usd: '1.500000' },
    { scope: 'org', window: 'month', applies_via: 'default', resets_at: null, exhausted: true }],
    rateLimits: [{ scope: 'key', requests_per_minute: 60, remaining: 59, reset_ms: 1000 }] });
    // A reply echoing the key is masked; the host comes from --host alone here.
    f.reply({ ...limitsReply(other.keyId), key_id: other.token });
    const masked = success(await bin(['limits', '--key-stdin', '--json=keyId', '--host', f.host], { ...env, TOKEDEX_HOST: undefined }, `${other.token}\n`), other.token);
    assert.deepEqual(masked, { keyId: '█' });
    assert.deepEqual(f.requests.map((r) => [r.method, r.path, r.authorization, r.apiKey]), [
      ['GET', '/v1/limits', `Bearer ${ik.token}`, undefined], ['GET', '/v1/limits', `Bearer ${other.token}`, undefined]]);
    // Model budgets name their public model id after the scope; two that differ only in model stay distinct,
    // and budgets without a model (key, org) are accepted as before.
    const base = limitsReply(ik.keyId);
    const modelBudget = (model: unknown) => ({ scope: 'model', model, window: 'week', applies_via: 'explicit', resets_at: null, exhausted: false });
    f.reply({ ...base, budgets: [...base.budgets, modelBudget('synthetic-vendor/model-a'), modelBudget('synthetic-vendor/model-b:free')] });
    assert.deepEqual(success(await bin(['limits', '--key-file', path, '--json=budgets'], env), ik.token), { budgets: [
      { scope: 'key', window: 'day', applies_via: 'explicit', resets_at: '2026-09-16T00:00:00.000Z', exhausted: false,
        limit_usd: '2.000000', spent_usd: '0.500000', remaining_usd: '1.500000' },
      { scope: 'org', window: 'month', applies_via: 'default', resets_at: null, exhausted: true },
      { scope: 'model', model: 'synthetic-vendor/model-a', window: 'week', applies_via: 'explicit', resets_at: null, exhausted: false },
      { scope: 'model', model: 'synthetic-vendor/model-b:free', window: 'week', applies_via: 'explicit', resets_at: null, exhausted: false }] });
    // Structurally complete limits records with one bad nested value are invalid reads.
    for (const [label, reply] of [['empty key id', { ...base, key_id: '' }],
      ['empty model', { ...base, budgets: [modelBudget('')] }], ['numeric model', { ...base, budgets: [modelBudget(7)] }],
      ['null model', { ...base, budgets: [modelBudget(null)] }],
      ['budget exhausted', { ...base, budgets: [{ ...base.budgets[0], exhausted: 'no' }] }],
      ['budget amount', { ...base, budgets: [{ ...base.budgets[0], spent_usd: 0.5 }] }],
      ['empty rate scope', { ...base, rate_limits: [{ ...base.rate_limits[0], scope: '' }] }]] as const) {
      f.reply(reply);
      assert.equal(refused(await bin(['limits', '--key-file', path, '--json'], env), 7, label, ik.token), 'INVALID_RESPONSE', label);
    }
    assert.deepEqual((await readdir(keys)).sort(), ['ik.key']);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); await rm(keys, { recursive: true, force: true }); }
});

test('limits refuses wrong families, invalid key input and hosts locally; gateway refusals stay masked', async () => {
  const f = await fixture(); const keys = await mkdtemp(join(tmpdir(), 'cli-limits-'));
  try {
    const env = { ...f.env, XDG_CONFIG_HOME: '/unavailable/profile' };
    const ik = mintAccessToken('ik', 0).token;
    const secrets = [ik];
    for (const family of ['mk', 'ss', 'iv', 'rs'] as const) {
      const token = mintAccessToken(family, 0).token; secrets.push(token);
      refused(await bin(['limits', '--key-file', await keyFile(keys, `${family}.key`, token), '--json'], env), 3, family, token);
      refused(await bin(['limits', '--key-stdin'], env, token), 3, `${family} stdin`, token);
    }
    for (const [label, text] of [['opaque', 'synthetic-opaque-master-credential'], ['admin', bearer], ['truncated', ik.slice(0, -1)],
      ['vk-shape', 'tokedex_vk_short_secret'], ['vk', mintToken(0).token], ['prefixed', `x${ik}`]] as const) {
      refused(await bin(['limits', '--key-file', await keyFile(keys, `${label}.key`, text)], env), 3, label, text);
    }
    for (const [label, text, mode] of [['empty', '', 0o600], ['blank', ' \n', 0o600], ['two-lines', `${ik}\n\n`, 0o600], ['inner-space', `${ik} x`, 0o600],
      ['oversize', 'a'.repeat(9000), 0o600], ['mode', ik, 0o644]] as const) {
      const result = await bin(['limits', '--key-file', await keyFile(keys, `${label}.input`, text, mode)], env);
      assert.notEqual(result.code, 0, label); assert.equal(result.stdout, '', label); assert.ok(!result.stderr.includes(ik), label);
    }
    await symlink(join(keys, 'mk.key'), join(keys, 'link.key'));
    for (const args of [['--key-file', join(keys, 'link.key')], ['--key-file', join(keys, 'missing.key')], [], ['--key-file', join(keys, 'mk.key'), '--key-stdin']]) {
      const result = await bin(['limits', ...args], env, ik);
      assert.notEqual(result.code, 0, args.join(' ')); assert.equal(result.stdout, ''); assert.ok(!result.stderr.includes(ik));
    }
    const stdinEmpty = await bin(['limits', '--key-stdin'], env, '');
    assert.notEqual(stdinEmpty.code, 0);
    const good = await keyFile(keys, 'good.key', ik);
    refused(await bin(['limits', '--key-file', good], { ...env, TOKEDEX_HOST: undefined }), 2, 'no host', ik);
    refused(await bin(['limits', '--key-file', good, '--host', 'http://gateway.example.test'], env), 2, 'plain http', ik);
    assert.equal(f.requests.length, 0);
    for (const [status, exit] of [[401, 3], [403, 4], [404, 5]] as const) {
      f.reply({ error: { message: `sentinel-private ${ik}` } }, status);
      const result = await bin(['limits', '--key-file', good, '--json'], env);
      refused(result, exit, `status ${status}`, ...secrets);
      if (status === 401) {
        const error = JSON.parse(result.stderr).error;
        assert.equal(error.code, 'AUTHENTICATION_FAILED');
        assert.match(`${error.hint} ${error.fix}`, /inference key[\s\S]*admin login does not apply/u);
        assert.doesNotMatch(`${error.hint} ${error.fix}`, /log in again/u);
      }
    }
    assert.deepEqual(f.requests.map((r) => r.authorization), [`Bearer ${ik}`, `Bearer ${ik}`, `Bearer ${ik}`]);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); await rm(keys, { recursive: true, force: true }); }
});

test('help states authorization facts and bash completes the new value kinds', async () => {
  const help = async (args: string[]) => (await invoke([...args, '--help'], {})).stdout;
  assert.match(await help(['budgets', 'adjust']), /install-wide[\s\S]*negative amount credits spend[\s\S]*Idempotency-Key/u);
  assert.match(await help(['budgets', 'members']), /only `each`/u);
  assert.match(await help(['limits']), /API key[\s\S]*never[\s\S]*TOKEDEX_TOKEN[\s\S]*user management/u);
  assert.match(await help(['usage', 'report']), /CSV is not supported/u);
  for (const args of [['budgets'], ['usage'], ['spend'], ['spend', 'settlements'], ['usage', 'series'], ['budgets', 'list']]) {
    assert.equal((await invoke([...args, '--help', '--json=usage'], {})).code, 0);
  }
  const script = (await invoke(['completion', 'bash'], {})).stdout;
  for (const { words, current, expected, absent } of [
    { words: 'tokedex budgets adjust --amount -2.5 --reason-code ""', current: 6, expected: ['correction', 'grant', 'refund'], absent: [] },
    { words: 'tokedex budgets create --window ""', current: 4, expected: ['day', 'week', 'month', 'total'], absent: [] },
    { words: 'tokedex spend series --window ""', current: 4, expected: ['day', 'week', 'month'], absent: ['total'] },
    { words: 'tokedex usage series --interval ""', current: 4, expected: ['minute', 'hour', 'day'], absent: [] },
    { words: 'tokedex budgets adjust --amount -2.5 ""', current: 5, expected: ['--reason-code', '--idempotency-key'], absent: [] },
    { words: 'tokedex ""', current: 1, expected: ['budgets', 'usage', 'spend', 'limits'], absent: [] },
  ]) {
    const result = spawnSync('bash', ['--noprofile', '--norc'], { encoding: 'utf8', input:
      `${script}\nCOMP_WORDS=(${words}); COMP_CWORD=${current}; _tokedex_complete; printf '%s\\n' "\${COMPREPLY[@]}"\n` });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n');
    for (const word of expected) assert.ok(lines.includes(word), `${words}: ${result.stdout}`);
    for (const word of absent) assert.ok(!lines.includes(word), `${words}: ${result.stdout}`);
  }
});

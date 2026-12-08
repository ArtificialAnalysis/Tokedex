import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { readProfile, saveProfile } from './profiles.js';
import { walkCommands } from './schema.js';

type Result = { code: number | null; stdout: string; stderr: string };
type Body = Record<string, unknown>;
type Recorded = { method: string; path: string; body: unknown; status: number };

const bearer = 'synthetic-cli-workspaces-bearer';

// stdin stays open: a command that read it would stall instead of finishing.
async function binary(args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<Result> {
  const child = spawn(process.execPath, [new URL('../bin.mjs', import.meta.url).pathname, ...args], {
    env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000,
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const code = await new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  child.stdin.destroy();
  return { code, stdout, stderr };
}
function errorCode(result: Result): string {
  assert.equal(result.stdout, '', result.stdout);
  return String((JSON.parse(result.stderr) as { error: { code: string } }).error.code);
}
function data(result: Result): Body {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  return (JSON.parse(result.stdout) as { data: Body }).data;
}
async function listen(server: Server): Promise<{ origin: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { origin: `http://127.0.0.1:${address.port}`,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); } };
}
/** Answers with the configured status and JSON body, recording each request. */
async function stub() {
  const received: Recorded[] = [];
  let status = 200; let reply: unknown = {};
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
      const raw = Buffer.concat(chunks).toString('utf8');
      received.push({ method: request.method!, path: request.url!, body: raw ? JSON.parse(raw) as unknown : null, status });
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply));
    })();
  });
  return { ...await listen(server), received, reply: (value: unknown, code = 200) => { reply = value; status = code; } };
}

const workspaceCommands = [...walkCommands()].filter(({ path }) => path[0] === 'workspaces' && path.length > 1);
const implemented = workspaceCommands.filter(({ node }) => node.operation?.availability === 'implemented');
const writes = implemented.filter(({ node }) => node.operation?.effect === 'write');



const view = (extra: Body = {}): Body => ({
  object: 'workspace', id: 'ws_synthetic', slug: 'synthetic', name: 'Synthetic', purpose: null, tags: [], status: 'active',
  statusChangedAt: null, statusReason: null, isDefault: false, policyRevision: 1,
  counts: { activeKeys: 0, people: 0, nonCompliant: 0, expiringSoon: 0 }, delegatedTo: [],
  modelAccess: { mode: 'all', listed: null, restricted: 0, providersOff: 0 }, guardrail: {}, rules: {}, budget: null,
  keyBudgetDefault: null, spend: null, access: { manage: true }, effective: { keyRpmMax: { value: null, source: null } }, ...extra,
});
let deep: Body = {};
for (let depth = 0; depth < 40; depth++) deep = { nested: deep };

test('replies are masked jointly with the request and the whole raw reply, and fail closed', async () => {
  const server = await stub();
  const env = { TOKEDEX_HOST: server.origin, TOKEDEX_TOKEN: bearer, HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' };
  try {
    // Echoes of the bearer, a registered credential prefix and secrets held only in dropped fields all print as █.
    server.reply(view({ name: `Team ${bearer}`, slug: 'tokedex_ik_synthetic-credential', purpose: 'dropped-secret-value',
      tags: ['note-secret-tag-value'], token: 'dropped-secret-value', secretNote: 'note-secret-tag-value',
      access: { apiKey: 'access-held-key-value' }, statusReason: 'reason access-held-key-value' }));
    const shown = data(await binary(['workspaces', 'show', '--id', 'ws_synthetic', '--json'], env));
    const workspace = shown.workspace as Body;
    assert.equal(workspace.name, '█'); assert.equal(workspace.slug, '█'); assert.equal(workspace.purpose, '█');
    assert.deepEqual(workspace.tags, ['█']); assert.equal(workspace.statusReason, '█');
    assert.equal(workspace.id, 'ws_synthetic', 'innocent values survive');
    assert.deepEqual(Object.keys(workspace).filter((name) => /secret|token|access$|effective/u.test(name)), [], 'dropped fields are not output');
    // A list projects neutral names: keyBudgetDefault and counts survive under their public names.
    server.reply({ object: 'list', data: [view({ keyBudgetDefault: { window: 'month', limit: '5.00' } })] });
    const listed = (data(await binary(['workspaces', 'list', '--json'], env)).workspaces as Body[])[0]!;
    assert.deepEqual(listed.keyBudgetDefault, { window: 'month', limit: '5.00' });
    assert.deepEqual(listed.counts, { activeKeys: 0, people: 0, nonCompliant: 0, expiringSoon: 0 });
    // A write: the masked echo of a dropped secret stays masked after acceptance.
    server.reply(view({ name: 'Renamed dropped-secret-value', token: 'dropped-secret-value' }));
    const edited = data(await binary(['workspaces', 'edit', '--id', 'ws_synthetic', '--name', 'Renamed', '--json'], env));
    assert.equal((edited.workspace as Body).name, '█'); assert.equal(edited.preview, null);
    assert.doesNotMatch(JSON.stringify(server.received), /█/u);
    // A one-character value sent under a key-like request name, absent from the raw reply except in a kept leaf,
    // still masks that leaf when the value is not structurally public: the request is its only alias source.
    const tier = { workspace: view({ name: 'Tier 5' }), review: null };
    assert.deepEqual(JSON.stringify(tier).match(/5/gu), ['5']);
    server.reply(tier);
    const tiered = data(await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', '{"keyRpmMax":"5"}', '--json'], env));
    assert.deepEqual((server.received.at(-1)!.body as Body).guardrail, { keyRpmMax: '5' });
    assert.equal((tiered.workspace as Body).name, '█'); assert.equal((tiered.workspace as Body).id, 'ws_synthetic');
    // A budget setting in the gateway's own shape is public, so its limit teaches no alias and the echo prints;
    // the bearer echoed in that same leaf still masks.
    server.reply(tier);
    const budgetTier = data(await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--key-budget-default', '{"window":"month","limit":"5"}', '--json'], env));
    assert.deepEqual((server.received.at(-1)!.body as Body).keyBudgetDefault, { window: 'month', limit: '5' });
    assert.equal((budgetTier.workspace as Body).name, 'Tier 5');
    server.reply({ workspace: view({ name: `Tier 5 ${bearer}` }), review: null });
    assert.equal((data(await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--key-budget-default', '{"window":"month","limit":"5"}', '--json'], env)).workspace as Body).name, '█');

    // A read that cannot be masked within the limits, or is malformed, refuses with no values.
    server.reply(view({ extra: deep }));
    let result = await binary(['workspaces', 'show', '--id', 'ws_synthetic', '--json'], env);
    assert.equal(result.code, 7); assert.equal(errorCode(result), 'OUTPUT_MASK_LIMIT');
    server.reply(view({ slug: undefined }));
    result = await binary(['workspaces', 'show', '--id', 'ws_synthetic', '--json'], env);
    assert.equal(result.code, 7); assert.equal(errorCode(result), 'INVALID_RESPONSE');
    server.reply({ object: 'spend_report', data: 'not rows' });
    result = await binary(['workspaces', 'spend-report', '--json'], env);
    assert.equal(result.code, 7); assert.equal(errorCode(result), 'INVALID_RESPONSE');
    // The key preview never applies anything, so its failures are read failures.
    server.reply({ object: 'key_preview', allowed: true });
    result = await binary(['workspaces', 'key-preview', '--id', 'ws_synthetic', '--json'], env);
    assert.equal(result.code, 7); assert.equal(errorCode(result), 'INVALID_RESPONSE');
    // An accepted write whose reply fails either way reports the change as applied.
    for (const reply of [view({ extra: deep }), view({ slug: undefined }), { workspace: view(), review: null }]) {
      server.reply(reply);
      result = await binary(['workspaces', 'edit', '--id', 'ws_synthetic', '--name', 'Renamed', '--json'], env);
      assert.equal(result.code, 1, result.stderr); assert.equal(errorCode(result), 'CHANGE_APPLIED_RESPONSE_INVALID');
    }
    server.reply({ workspace: view(), review: { object: 'not_a_review' } });
    result = await binary(['workspaces', 'pause', '--id', 'ws_synthetic', '--json'], env);
    assert.equal(result.code, 1); assert.equal(errorCode(result), 'CHANGE_APPLIED_RESPONSE_INVALID');
    // A guardrail change's reply must be { workspace, review } that projects and masks.
    for (const reply of [view(), { workspace: view({ slug: undefined }), review: null }, { workspace: view({ extra: deep }), review: null }]) {
      server.reply(reply);
      result = await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', '{"maxKeyLifetimeDays":30}', '--json'], env);
      assert.equal(result.code, 1, result.stderr); assert.equal(errorCode(result), 'CHANGE_APPLIED_RESPONSE_INVALID');
    }
    // A gateway refusal never shows its body.
    server.reply({ error: { code: 'review_required', message: `leak ${bearer}`, review: { digest: 'sha256:leak' } } }, 409);
    result = await binary(['workspaces', 'pause', '--id', 'ws_synthetic', '--json'], env);
    assert.equal(result.code, 6); assert.equal(errorCode(result), 'REVIEW_REQUIRED');
    assert.doesNotMatch(result.stderr, /leak|sha256/u);
    // A create has no --acknowledge, yet the gateway can refuse it as stale when its state moves under the review.
    server.reply({ error: { code: 'review_stale', message: `leak ${bearer}`, review: { digest: 'sha256:leak' } } }, 409);
    result = await binary(['workspaces', 'create', '--name', 'Synthetic', '--json'], env);
    assert.equal(result.code, 6); assert.equal(errorCode(result), 'REVIEW_STALE');
    assert.doesNotMatch(result.stderr, /leak|sha256|--acknowledge/u);
    const sent = server.received.length;

    // Local input is refused before any request.
    for (const args of [['workspaces', 'show', '--id', '../ws'], ['workspaces', 'show', '--id', 'tokedex_ik_synthetic'],
      ['workspaces', 'create', '--name', `Named ${bearer}`], ['workspaces', 'create', '--name', 'tokedex_mk_synthetic'],
      ['workspaces', 'create', '--name', 'Synthetic', '--tags', '{"not":"a list"}'],
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', '["not an object"]'],
      ['workspaces', 'rules', 'set', '--id', 'ws_synthetic', '--rules', '{"models":["tokedex_ik_synthetic"]}'],
      ['workspaces', 'edit', '--id', 'ws_synthetic'], ['workspaces', 'keys', 'provenance', '--id', 'ws_synthetic', '--key-id', 'a/b'],
      ['workspaces', 'spend-report', '--id', 'ws synthetic']]) {
      for (const flags of [[], ['--dry-run']]) {
        const refused = await binary([...args, ...flags, '--json'], env);
        assert.equal(refused.code, 2, `${args.join(' ')}: ${refused.stderr}`); assert.equal(errorCode(refused), 'USAGE');
        assert.doesNotMatch(refused.stderr, new RegExp(bearer, 'u'));
      }
    }
    assert.equal(server.received.length, sent);
  } finally { await server.close(); }
});

const dryRuns: Record<string, string[]> = {
  'workspaces create': ['--name', 'Synthetic', '--slug', 'synthetic', '--purpose', 'project', '--tags', '["a"]',
    '--guardrail', '{"maxKeyLifetimeDays":30}', '--rules', '{"keyBudgetMax":{"window":"week","limit":"2.50"}}', '--budget', '{"window":"month","limit":"1.00"}',
    '--key-budget-default', '{"window":"day","limit":"0.50"}'],
  'workspaces edit': ['--id', 'ws_synthetic', '--name', 'Renamed'],
  'workspaces guardrail set': ['--id', 'ws_synthetic', '--budget', '{"window":"month","limit":"1.00"}', '--clamp-expiry-days', '7', '--acknowledge', 'sha256:00'],
  'workspaces rules set': ['--id', 'ws_synthetic', '--rules', '{"maxKeyLifetimeDays":30}', '--key-budget-default', '{"window":"day","limit":"0.50"}'],
  'workspaces pause': ['--id', 'ws_synthetic', '--reason', 'maintenance', '--acknowledge', 'sha256:00'],
  'workspaces resume': ['--id', 'ws_synthetic'],
  'workspaces archive': ['--id', 'ws_synthetic', '--acknowledge', 'sha256:00'],
  'workspaces restore': ['--id', 'ws_synthetic'],
  'workspaces idp-bindings add': ['--id', 'ws_synthetic', '--provider', 'idp_synthetic', '--group', 'engineering', '--role', 'developer'],
  'workspaces idp-bindings remove': ['--id', 'ws_synthetic', '--provider', 'idp_synthetic', '--group', 'engineering'],
  'workspaces idp-bindings set': ['--id', 'ws_synthetic', '--bindings', '[]'],
};

test('every write dry-run previews locally without a request, profile, credential, stdin or file', async () => {
  assert.deepEqual(writes.map(({ path }) => path.join(' ')).sort(), Object.keys(dryRuns).sort());
  const server = await stub();
  const config = await mkdtemp(join(tmpdir(), 'cli-workspaces-dry-'));
  // An unsafe profile root: any command that opens saved custody fails on it.
  const unsafe = join(config, 'unsafe');
  await mkdir(join(unsafe, 'tokedex'), { recursive: true });
  await chmod(join(unsafe, 'tokedex'), 0o777);
  try {
    for (const root of [unsafe, join(config, 'missing')]) {
      const env = { TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: root };
      const control = await binary(['workspaces', 'list', '--json'], env);
      assert.notEqual(control.code, 0);
      assert.match(errorCode(control), /^PROFILE_|^CREDENTIAL_REQUIRED$/u);
      for (const [command, args] of Object.entries(dryRuns)) {
        const preview = data(await binary([...command.split(' '), ...args, '--dry-run', '--json'], env)).preview as Body;
        assert.equal(preview.applied, false); assert.equal(preview.authoritative, false);
        const request = preview.request as Body;
        assert.equal(request.action, command.replaceAll(' ', '.'));
        assert.match(String(request.path), /^\/control\/v1\/(?:workspaces(?:\/ws_synthetic(?:\/[a-z]+)?)?|staged-changes)$/u);
        assert.equal(request.origin, server.origin);
      }
    }
    // Only supplied options are previewed, under the gateway's wire names.
    const env = { TOKEDEX_HOST: server.origin, TOKEDEX_TOKEN: bearer, HOME: config, XDG_CONFIG_HOME: unsafe };
    const preview = data(await binary(['workspaces', 'guardrail', 'set', ...dryRuns['workspaces guardrail set']!, '--dry-run', '--json'], env)).preview as Body;
    assert.deepEqual(preview.request, { action: 'workspaces.guardrail.set', method: 'PUT', path: '/control/v1/workspaces/ws_synthetic/guardrail',
      body: { budget: { window: 'month', limit: '1.00' }, remediation: { clampExpiryDays: 7 }, acknowledge: 'sha256:00' }, profile: 'default', origin: server.origin });
    const paused = data(await binary(['workspaces', 'pause', '--id', 'ws_synthetic', '--reason', 'maintenance', '--dry-run', '--json'], env)).preview as Body;
    assert.deepEqual((paused.request as Body).body, { reason: 'maintenance' });
    assert.equal(server.received.length, 0);
    assert.deepEqual(await readdir(join(unsafe, 'tokedex')), []);
    assert.deepEqual((await readdir(config)).sort(), ['unsafe']);
  } finally { await server.close(); await rm(config, { recursive: true, force: true }); }
});

test('public CLI reaches an assembled disposable gateway for every workspaces route', async () => {
  const { accessHarness, mintManagementKey, MASTER_TOKEN, DEFAULT_WORKSPACE_ID, bearer: gatewayBearer } =
    await import('../../gateway/src/access/control-plane.fixtures.js');
  const harness = await accessHarness({ dashboardAssets: { html: '<!doctype html><title>Synthetic dashboard</title>' } });
  const directory = await mkdtemp(join(tmpdir(), 'cli-workspaces-gateway-'));
  const requests: Recorded[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
      const body = Buffer.concat(chunks).toString('utf8');
      const response = await harness.request(req.url!, { method: req.method!, headers: {
        authorization: req.headers.authorization ?? '', 'content-type': 'application/json' }, ...(body ? { body } : {}) });
      const raw = await response.text();
      requests.push({ method: req.method!, path: req.url!, body: body ? JSON.parse(body) as unknown : null, status: response.status });
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' }); res.end(raw);
    })();
  });
  const { origin, close } = await listen(server);
  const env = { TOKEDEX_HOST: origin, TOKEDEX_TOKEN: MASTER_TOKEN, HOME: directory, XDG_CONFIG_HOME: directory };
  const cli = (...args: string[]) => binary([...args, '--json'], env);
  /** The help's pointer: the gateway's review of exactly this change for this credential, through the public api command. */
  const reviewThroughApi = async (token: string, method: string, path: string, fields: readonly string[] = []) => {
    const result = await binary(['api', method, `${path}?dryRun=true`, ...fields.flatMap((field) => ['--field', field]), '--json'], { ...env, TOKEDEX_TOKEN: token });
    assert.equal(last().path, `${path}?dryRun=true`);
    const body = (data(result).response as Body).body as { object: string; review: Body };
    assert.equal(body.object, 'access_review_preview');
    assert.equal(body.review.requiresAcknowledgment, true);
    assert.match(String(body.review.digest), /^sha256:[0-9a-f]{64}$/u, 'the api command prints the digest unmasked');
    return { review: body.review, digest: String(body.review.digest), output: result.stdout };
  };
  const digest = async (method: string, path: string, fields: readonly string[] = []) => (await reviewThroughApi(MASTER_TOKEN, method, path, fields)).digest;
  const last = () => requests.at(-1)!;
  // Minted first: a mint moves the store, which would make a digest taken before it stale.
  const manager = await mintManagementKey(harness, [{ permissions: ['workspaces.read', 'workspaces.manage'], scope: {} }]);
  try {
    const templates = data(await cli('workspaces', 'templates')).templates as Body[];
    const direct = await (await harness.request('/control/v1/templates', { headers: gatewayBearer(MASTER_TOKEN) })).json() as { data: Body[] };
    assert.deepEqual(templates.map((entry) => entry.id), direct.data.map((entry) => entry.id));
    assert.ok(templates.length > 0); assert.equal(last().path, '/control/v1/templates');
    const workspaceTemplate = direct.data.find((entry) => entry.kind === 'workspace')!;

    // Create, then find it by its slug: the create reply's id is the one the list prints, though its first-key suggestion names it under a key-like name.
    const created = data(await cli('workspaces', 'create', '--name', 'Synthetic Research', '--slug', 'synthetic-research',
      '--purpose', 'project', '--tags', '["alpha","beta"]', '--budget', '{"window":"month","limit":"100.00"}'));
    assert.deepEqual(last().body, { name: 'Synthetic Research', slug: 'synthetic-research', purpose: 'project', tags: ['alpha', 'beta'],
      budget: { window: 'month', limit: '100.00' } });
    assert.equal(last().status, 201); assert.equal(created.preview, null);
    // The slug is never reused: a second create names that cause, not a bare conflict.
    const taken = await cli('workspaces', 'create', '--name', 'Synthetic Research');
    assert.equal(taken.code, 6); assert.equal(errorCode(taken), 'SLUG_TAKEN'); assert.equal(last().status, 409);
    assert.match(JSON.parse(taken.stderr).error.fix, /--slug/u); assert.doesNotMatch(taken.stderr, /synthetic-research|never reused;/u);
    assert.equal((created.workspace as Body).slug, 'synthetic-research');
    const listed = data(await cli('workspaces', 'list')).workspaces as Body[];
    assert.equal(last().path, '/control/v1/workspaces');
    const id = String(listed.find((entry) => entry.slug === 'synthetic-research')!.id);
    assert.match(id, /^ws_/u);
    assert.equal((created.workspace as Body).id, id);
    const show = async () => (data(await cli('workspaces', 'show', '--id', id)).workspace as Body);
    let workspace = await show();
    assert.equal(last().path, `/control/v1/workspaces/${id}`);
    assert.deepEqual([workspace.name, workspace.purpose, workspace.tags, workspace.status], ['Synthetic Research', 'project', ['alpha', 'beta'], 'active']);
    assert.deepEqual(workspace.budget, { window: 'month', limit: '100.00' });

    // Edit sends only what was supplied.
    data(await cli('workspaces', 'edit', '--id', id, '--name', 'Renamed Research'));
    assert.deepEqual(last(), { method: 'PATCH', path: `/control/v1/workspaces/${id}`, body: { name: 'Renamed Research' }, status: 200 });
    workspace = await show();
    assert.deepEqual([workspace.name, workspace.slug, workspace.purpose, workspace.tags], ['Renamed Research', 'synthetic-research', 'project', ['alpha', 'beta']]);

    // A guardrail that narrows no key needs no acknowledgement; omitted parts stay unchanged.
    const raised = data(await cli('workspaces', 'guardrail', 'set', '--id', id, '--guardrail', '{"maxKeyLifetimeDays":90}'));
    assert.deepEqual(last().body, { guardrail: { maxKeyLifetimeDays: 90 } });
    assert.equal((raised.review as Body).requiresAcknowledgment, false);
    assert.equal((raised.review as Body).kind, '█', 'the limit the guardrail now sets carries source guardrail under a key-like name');
    workspace = await show();
    assert.equal((workspace.guardrail as Body).maxKeyLifetimeDays, 90);
    assert.deepEqual(workspace.budget, { window: 'month', limit: '100.00' });
    // Lowering the budget reduces access: refused without the digest, with nothing applied.
    const lower = { budget: { window: 'month', limit: '50.00' } };
    const refused = await cli('workspaces', 'guardrail', 'set', '--id', id, '--budget', JSON.stringify(lower.budget));
    assert.equal(refused.code, 6); assert.equal(errorCode(refused), 'REVIEW_REQUIRED'); assert.equal(last().status, 409);
    assert.deepEqual((await show()).budget, { window: 'month', limit: '100.00' });
    const guardrailDigest = await digest('PUT', `/control/v1/workspaces/${id}/guardrail`, ['budget[window]=month', 'budget[limit]=50.00']);
    const lowered = data(await cli('workspaces', 'guardrail', 'set', '--id', id, '--budget', JSON.stringify(lower.budget), '--acknowledge', guardrailDigest));
    assert.deepEqual(last().body, { ...lower, acknowledge: guardrailDigest });
    assert.equal((lowered.review as Body).digest, guardrailDigest);
    assert.equal(((lowered.review as Body).counts as Body).budgetsLowered, 1);
    assert.deepEqual((await show()).budget, { window: 'month', limit: '50.00' });

    // Rules, with a remediation choice the gateway validates.
    const rules = data(await cli('workspaces', 'rules', 'set', '--id', id, '--rules', '{"maxKeyLifetimeDays":30}', '--clamp-expiry-days', '7'));
    assert.deepEqual(last().body, { rules: { maxKeyLifetimeDays: 30 }, remediation: { clampExpiryDays: 7 } });
    assert.equal((rules.workspace as Body).id, id);
    assert.equal(((await show()).rules as Body).maxKeyLifetimeDays, 30);
    const badClamp = await cli('workspaces', 'rules', 'set', '--id', id, '--rules', '{"maxKeyLifetimeDays":30}', '--clamp-expiry-days', '2');
    assert.equal(badClamp.code, 2, 'the gateway, not the CLI, validates the remediation');

    // Pause always needs the digest. The CLI names the --acknowledge step its help documents; no digest or review is surfaced, nothing applied.
    const pausePath = `/control/v1/workspaces/${id}/pause`;
    const pauseRefused = await cli('workspaces', 'pause', '--id', id, '--reason', 'maintenance-window');
    assert.equal(pauseRefused.code, 6); assert.equal(errorCode(pauseRefused), 'REVIEW_REQUIRED');
    assert.deepEqual(last(), { method: 'POST', path: pausePath, body: { reason: 'maintenance-window' }, status: 409 });
    assert.match(JSON.parse(pauseRefused.stderr).error.fix, /dryRun=true.*--acknowledge <digest>/u);
    assert.doesNotMatch(pauseRefused.stdout + pauseRefused.stderr, /sha256:|review_required|access_review|keysSuspended|send its digest/u);
    assert.equal((await show()).status, 'active');
    // The gateway itself returns the review with the same refusal, for the same bearer.
    const directPause = await harness.request(pausePath, { method: 'POST', headers: gatewayBearer(MASTER_TOKEN), body: JSON.stringify({ reason: 'maintenance-window' }) });
    assert.equal(directPause.status, 409);
    const refusal = await directPause.json() as { error: { code: string; review: { digest: string } } };
    assert.equal(refusal.error.code, 'review_required'); assert.match(refusal.error.review.digest, /^sha256:[0-9a-f]{64}$/u);
    assert.equal((await show()).status, 'active');
    // The help's api pointer gives that same digest.
    const staleDigest = await digest('POST', pausePath, ['reason=maintenance-window']);
    assert.equal(staleDigest, refusal.error.review.digest);
    // A store change in between makes it stale: refused, nothing applied.
    data(await cli('workspaces', 'edit', '--id', id, '--name', 'Paused Research'));
    const stale = await cli('workspaces', 'pause', '--id', id, '--reason', 'maintenance-window', '--acknowledge', staleDigest);
    assert.equal(stale.code, 6); assert.equal(errorCode(stale), 'REVIEW_STALE'); assert.equal(last().status, 409);
    assert.doesNotMatch(stale.stderr, /sha256:|something changed/u);
    assert.equal((await show()).status, 'active');
    // A digest another credential obtained for the identical request does not match this bearer's review.
    const foreignDigest = (await reviewThroughApi(manager.token, 'POST', pausePath, ['reason=maintenance-window'])).digest;
    const pauseDigest = await digest('POST', pausePath, ['reason=maintenance-window']);
    assert.notEqual(foreignDigest, pauseDigest);
    const foreign = await cli('workspaces', 'pause', '--id', id, '--reason', 'maintenance-window', '--acknowledge', foreignDigest);
    assert.equal(foreign.code, 6); assert.equal(errorCode(foreign), 'REVIEW_STALE');
    assert.equal((await show()).status, 'active');
    // Without the reason the body differs, so the review and its digest differ too.
    assert.notEqual(await digest('POST', pausePath), pauseDigest);
    const sentBefore = requests.length;
    const paused = data(await cli('workspaces', 'pause', '--id', id, '--reason', 'maintenance-window', '--acknowledge', pauseDigest));
    assert.deepEqual(last().body, { reason: 'maintenance-window', acknowledge: pauseDigest });
    assert.deepEqual([(paused.workspace as Body).status, (paused.workspace as Body).statusReason], ['paused', 'maintenance-window']);
    assert.equal((paused.review as Body).digest, pauseDigest);
    assert.equal(requests.length, sentBefore + 1, 'one request, no retry');
    assert.deepEqual([(await show()).status, (await show()).statusReason], ['paused', 'maintenance-window']);
    const again = data(await cli('workspaces', 'pause', '--id', id));
    assert.equal(again.review, null, 'pausing a paused workspace changes nothing');
    const pausedAvailability = data(await cli('workspaces', 'availability', '--id', id));
    assert.equal(pausedAvailability.workspaceStatus, 'paused');
    assert.ok((pausedAvailability.models as Body[]).length > 0);
    assert.ok((pausedAvailability.models as Body[]).every((model) => model.status === 'workspace_paused'));

    const resumed = data(await cli('workspaces', 'resume', '--id', id));
    assert.deepEqual(last(), { method: 'POST', path: `/control/v1/workspaces/${id}/resume`, body: {}, status: 200 });
    assert.deepEqual([(resumed.workspace as Body).status, (resumed.workspace as Body).statusReason], ['active', null]);
    assert.equal(Object.hasOwn(resumed, 'review'), false);

    // Archive needs the digest; archived workspaces are listed only with all or archived.
    assert.equal((await cli('workspaces', 'archive', '--id', id)).code, 6);
    assert.equal((await show()).status, 'active');
    const archiveDigest = await digest('POST', `/control/v1/workspaces/${id}/archive`);
    const archived = data(await cli('workspaces', 'archive', '--id', id, '--acknowledge', archiveDigest));
    assert.equal((archived.workspace as Body).status, 'archived'); assert.equal((archived.review as Body).digest, archiveDigest);
    const archivedAgain = data(await cli('workspaces', 'archive', '--id', id));
    assert.equal(archivedAgain.review, null); assert.equal((archivedAgain.workspace as Body).status, 'archived');
    const ids = async (...filter: string[]) => (data(await cli('workspaces', 'list', ...filter)).workspaces as Body[]).map((entry) => entry.id);
    assert.ok(!(await ids()).includes(id));
    assert.ok((await ids('--status', 'all')).includes(id)); assert.equal(last().path, '/control/v1/workspaces?status=all');
    assert.deepEqual(await ids('--status', 'archived'), [id]);
    assert.ok(!(await ids('--status', 'active')).includes(id));
    assert.equal((await cli('workspaces', 'list', '--status', 'sleeping')).code, 2, 'the gateway validates the status filter');
    const restored = data(await cli('workspaces', 'restore', '--id', id));
    assert.deepEqual(last(), { method: 'POST', path: `/control/v1/workspaces/${id}/restore`, body: {}, status: 200 });
    assert.equal((restored.workspace as Body).status, 'active');
    assert.ok((await ids()).includes(id));

    // Key previews: allowed with policy adjustments, refused by the mint's own checks; --dry-run still asks.
    const before = requests.length;
    const allowed = data(await cli('workspaces', 'key-preview', '--id', id, '--owner', 'workspace', '--template-id', String(workspaceTemplate.id), '--expires-in', 'never', '--dry-run'));
    assert.equal(requests.length, before + 1);
    assert.deepEqual(last().body, { templateId: workspaceTemplate.id, owner: 'workspace', expiresIn: 'never' });
    assert.equal(allowed.allowed, true); assert.equal(allowed.refusal, null);
    assert.equal(((allowed.draft as Body).owner as Body).kind, 'service');
    assert.equal((allowed.draft as Body).templateId, workspaceTemplate.id);
    assert.ok((allowed.adjustments as Body[]).some((adjustment) => adjustment.field === 'expiresAt'), 'the 30-day rules clamp the lifetime');
    const refusedPreview = data(await cli('workspaces', 'key-preview', '--id', id, '--owner', 'workspace', '--allowed-model', 'synthetic-unserved-model'));
    assert.equal(refusedPreview.allowed, false); assert.equal(refusedPreview.draft, null);
    assert.equal((refusedPreview.refusal as Body).code, 'unknown_model');

    // Provenance of a key minted directly on the gateway.
    const minted = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: gatewayBearer(MASTER_TOKEN), body: JSON.stringify({
      name: 'synthetic-provenance', owner: { kind: 'service', workspaceId: DEFAULT_WORKSPACE_ID }, allowedModels: null,
      extension: { templateId: workspaceTemplate.id } }) });
    assert.equal(minted.status, 201);
    const keyId = String(((await minted.json()) as Body).id);
    const provenance = data(await cli('workspaces', 'keys', 'provenance', '--id', DEFAULT_WORKSPACE_ID, '--key-id', keyId)).provenance as Body;
    assert.equal(last().path, `/control/v1/workspaces/${DEFAULT_WORKSPACE_ID}/keys/${keyId}/provenance`);
    assert.equal(provenance.name, 'synthetic-provenance');
    assert.equal((provenance.template as Body).id, workspaceTemplate.id);
    assert.equal(typeof provenance.policyChangedSince, 'boolean');
    assert.equal((await cli('workspaces', 'keys', 'provenance', '--id', id, '--key-id', keyId)).code, 5, 'a key in another workspace is not found');

    const availability = data(await cli('workspaces', 'availability', '--id', DEFAULT_WORKSPACE_ID));
    const directAvailability = await (await harness.request(`/control/v1/workspaces/${DEFAULT_WORKSPACE_ID}/availability`, { headers: gatewayBearer(MASTER_TOKEN) })).json() as { models: Body[]; providers: Body[] };
    assert.equal(availability.workspaceId, DEFAULT_WORKSPACE_ID); assert.equal(availability.workspaceStatus, 'active');
    assert.deepEqual((availability.models as Body[]).map((model) => [model.id, model.status]), directAvailability.models.map((model) => [model.id, model.status]));
    assert.equal((availability.providers as Body[]).length, directAvailability.providers.length);

    // --id selects the workspace route; without it the organisation's.
    const period = new Date(harness.now).toISOString().slice(0, 7);
    const all = data(await cli('workspaces', 'spend-report'));
    assert.equal(last().path, '/control/v1/workspaces/spend-report'); assert.equal(all.groupBy, 'workspace');
    const one = data(await cli('workspaces', 'spend-report', '--id', DEFAULT_WORKSPACE_ID, '--period', period, '--group-by', 'model'));
    assert.equal(last().path, `/control/v1/workspaces/${DEFAULT_WORKSPACE_ID}/spend-report?period=${period}&groupBy=model`);
    assert.deepEqual([one.period, one.groupBy, (one.total as Body).kind], [period, 'model', 'total']);
    assert.equal(data(await cli('workspaces', 'spend-report', '--id', DEFAULT_WORKSPACE_ID)).groupBy, 'key');
    assert.equal((await cli('workspaces', 'spend-report', '--id', DEFAULT_WORKSPACE_ID, '--group-by', 'workspace')).code, 2);
    assert.equal((await cli('workspaces', 'spend-report', '--group-by', 'key', '--key-id', keyId)).code, 2, 'the gateway enforces keyId with groupBy=model');

    // A review naming a workspace's keys: their summaries (public key id, name and workspace id) print by gateway contract, and no credential text appears.
    data(await cli('workspaces', 'create', '--name', 'Keyed Research', '--slug', 'keyed-research'));
    const keyedId = String((data(await cli('workspaces', 'list')).workspaces as Body[]).find((entry) => entry.slug === 'keyed-research')!.id);
    const keyed = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: gatewayBearer(MASTER_TOKEN), body: JSON.stringify({
      name: 'synthetic-keyed-service', owner: { kind: 'service', workspaceId: keyedId }, allowedModels: null }) });
    assert.equal(keyed.status, 201);
    const keyedKey = await keyed.json() as { id: string; token: string };
    assert.match(keyedKey.token, /^tokedex_ik_/u);
    const keyedReview = await reviewThroughApi(MASTER_TOKEN, 'POST', `/control/v1/workspaces/${keyedId}/pause`);
    assert.deepEqual(keyedReview.review.keysSuspended, [{ keyId: keyedKey.id, name: 'synthetic-keyed-service', workspaceId: keyedId }]);
    assert.equal(keyedReview.review.target, keyedId);
    const keyedPaused = await cli('workspaces', 'pause', '--id', keyedId, '--acknowledge', keyedReview.digest);
    const keyedData = data(keyedPaused);
    assert.equal((keyedData.workspace as Body).status, 'paused');
    assert.equal((keyedData.workspace as Body).id, keyedId);
    assert.equal((keyedData.review as Body).target, keyedId);
    assert.equal((keyedData.review as Body).digest, keyedReview.digest);
    assert.equal(((keyedData.review as Body).counts as Body).keysSuspended, 1);
    for (const output of [keyedReview.output, keyedPaused.stdout]) {
      for (const secret of [MASTER_TOKEN, manager.token, keyedKey.token, 'tokedex_ik_', 'tokedex_mk_']) assert.ok(!output.includes(secret), secret);
    }
    assert.equal((data(await cli('workspaces', 'show', '--id', keyedId)).workspace as Body).status, 'paused');

    // Budget objects under key-like wire names reach the gateway as objects.
    const keyBudget = (limit: string) => ({ window: 'month', limit });
    data(await cli('workspaces', 'create', '--name', 'Budgeted Research', '--slug', 'budgeted-research',
      '--key-budget-default', JSON.stringify(keyBudget('10.00')), '--guardrail', JSON.stringify({ keyBudgetMax: keyBudget('20.00') })));
    assert.deepEqual(last().body, { name: 'Budgeted Research', slug: 'budgeted-research', guardrail: { keyBudgetMax: keyBudget('20.00') }, keyBudgetDefault: keyBudget('10.00') });
    const budgetedId = String((data(await cli('workspaces', 'list')).workspaces as Body[]).find((entry) => entry.slug === 'budgeted-research')!.id);
    const budgeted = async () => data(await cli('workspaces', 'show', '--id', budgetedId)).workspace as Body;
    assert.deepEqual([((await budgeted()).guardrail as Body).keyBudgetMax, (await budgeted()).keyBudgetDefault], [keyBudget('20.00'), keyBudget('10.00')]);
    data(await cli('workspaces', 'guardrail', 'set', '--id', budgetedId, '--guardrail', JSON.stringify({ keyBudgetMax: keyBudget('30.00') })));
    assert.deepEqual(last(), { method: 'PUT', path: `/control/v1/workspaces/${budgetedId}/guardrail`, body: { guardrail: { keyBudgetMax: keyBudget('30.00') } }, status: 200 });
    assert.deepEqual(((await budgeted()).guardrail as Body).keyBudgetMax, keyBudget('30.00'));
    data(await cli('workspaces', 'rules', 'set', '--id', budgetedId, '--key-budget-default', JSON.stringify(keyBudget('15.00'))));
    assert.deepEqual(last(), { method: 'PUT', path: `/control/v1/workspaces/${budgetedId}/rules`, body: { keyBudgetDefault: keyBudget('15.00') }, status: 200 });
    assert.deepEqual((await budgeted()).keyBudgetDefault, keyBudget('15.00'));

    // Only a person's own access token stages a binding change, and only a stepped-up session applies one directly.
    const staged = await cli('workspaces', 'idp-bindings', 'set', '--id', id, '--bindings', '[]', '--no-browser');
    assert.equal(staged.code, 4); assert.equal(errorCode(staged), 'FORBIDDEN');
    assert.deepEqual(last(), { method: 'POST', path: '/control/v1/staged-changes', body: { op: 'idp_bindings', edits: [{ workspaceId: id, bindings: [] }] }, status: 403 });
    const bindings = await harness.request(`/control/v1/workspaces/${id}/idp-bindings`, { method: 'PUT', headers: gatewayBearer(MASTER_TOKEN), body: JSON.stringify({ bindings: [] }) });
    assert.equal(bindings.status, 403);
    assert.equal(((await bindings.json()) as { error: { code: string } }).error.code, 'session_required');

    // The real gate, not the CLI, enforces workspaces.manage.
    const reader = await mintManagementKey(harness, [{ permissions: ['workspaces.read'], scope: {} }]);
    const readerEnv = { ...env, TOKEDEX_TOKEN: reader.token };
    assert.ok((data(await binary(['workspaces', 'list', '--json'], readerEnv)).workspaces as Body[]).some((entry) => entry.id === id));
    const forbidden = await binary(['workspaces', 'pause', '--id', id, '--reason', 'synthetic', '--json'], readerEnv);
    assert.equal(forbidden.code, 4); assert.equal(errorCode(forbidden), 'FORBIDDEN');
    assert.deepEqual(last(), { method: 'POST', path: `/control/v1/workspaces/${id}/pause`, body: { reason: 'synthetic' }, status: 403 });
    assert.equal((await show()).status, 'active');
    assert.equal(harness.upstream.calls, 0, 'no inference calls');
  } finally {
    await close(); await harness.close(); await rm(directory, { recursive: true, force: true });
  }
});

test('a real write whose request cannot be masked refuses before sending anything', async () => {
  const server = await stub();
  const env = { TOKEDEX_HOST: server.origin, TOKEDEX_TOKEN: bearer, HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' };
  try {
    // Only gateway field names may be keys, so the depth comes from nested arrays.
    let nested: unknown = 'synthetic-model-a';
    for (let depth = 0; depth < 40; depth++) nested = [nested];
    const result = await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', JSON.stringify({ models: nested }), '--json'], env);
    assert.equal(result.code, 7, result.stderr); assert.equal(errorCode(result), 'OUTPUT_MASK_LIMIT');
    assert.match(result.stderr, /nothing was sent/u);
    assert.equal(server.received.length, 0);
  } finally { await server.close(); }
});

// Gateway-shaped replies with a distinct value in every kept leaf; none of the strings is long enough under a key-like name to become an alias.
const detailView = {
  object: 'workspace', id: 'ws_projection', slug: 'projection-slug', name: 'Projection Name', purpose: 'team', tags: ['tag-one', 'tag-two'],
  status: 'paused', statusChangedAt: '2026-02-03T04:05:06.000Z', statusReason: 'Projection reason', isDefault: false, policyRevision: 11,
  counts: { activeKeys: 3, people: 4, nonCompliant: 6, expiringSoon: 7 }, delegatedTo: ['Delegate One'],
  modelAccess: { mode: 'listed', listed: 2, restricted: 8, providersOff: 9 },
  guardrail: { models: ['synthetic-model-a', 'synthetic-model-b'], providers: ['synthetic-provider-a', 'synthetic-provider-b'], maxKeyLifetimeDays: 12, keyRpmMax: 13, keyBudgetMax: { window: 'week', limit: '2.25' } },
  rules: { providers: ['synthetic-provider-b'], maxKeyLifetimeDays: 14, keyRpmMax: 15 },
  effective: { models: { value: ['synthetic-model-a'], source: 'org' }, maxKeyLifetimeDays: { value: 12, source: 'org' }, keyRpmMax: { value: 13, source: 'org' },
    keyBudgetMax: [{ value: { window: 'week', limit: '2.25' }, source: 'org' }] },
  budget: { window: 'month', limit: '15.50' }, keyBudgetDefault: { window: 'day', limit: '1.75' },
  idpBindings: [{ providerId: 'idp-one', group: 'Group One', role: 'developer', budget: { window: 'month', limit: '50.00' }, pushed: false },
    { providerId: 'idp-two', group: 'Group Two', role: 'viewer' }],
  access: { manage: true, editRules: true, editBindings: true, mintKeys: false, readSpend: true, readWorkspaceSpend: true,
    mintOwnKeys: true, readKeys: true, readPeople: true, invite: false },
};
const publicDetail = {
  id: 'ws_projection', slug: 'projection-slug', name: 'Projection Name', purpose: 'team', tags: ['tag-one', 'tag-two'], status: 'paused',
  statusChangedAt: '2026-02-03T04:05:06.000Z', statusReason: 'Projection reason', isDefault: false, policyRevision: 11,
  counts: { activeKeys: 3, people: 4, nonCompliant: 6, expiringSoon: 7 }, delegatedTo: ['Delegate One'],
  modelAccess: { mode: 'listed', listed: 2, restricted: 8, providersOff: 9 },
  guardrail: { models: ['synthetic-model-a', 'synthetic-model-b'], providers: ['synthetic-provider-a', 'synthetic-provider-b'], maxKeyLifetimeDays: 12, keyRpmMax: 13, keyBudgetMax: { window: 'week', limit: '2.25' } },
  rules: { models: null, providers: ['synthetic-provider-b'], maxKeyLifetimeDays: 14, keyRpmMax: 15, keyBudgetMax: null },
  budget: { window: 'month', limit: '15.50' }, keyBudgetDefault: { window: 'day', limit: '1.75' },
  idpBindings: [{ providerId: 'idp-one', group: 'Group One', role: 'developer', budget: { window: 'month', limit: '50.00' }, pushed: false },
    { providerId: 'idp-two', group: 'Group Two', role: 'viewer', budget: null, pushed: null }], spend: null,
};
const workspaceSpend = { spent: '3.21', calls: 17, limit: '15.50', percent: 20 };
const reviewReply = { object: 'access_review', kind: 'workspace.guardrail', target: 'ws_projection', baseRevision: 21, changes: [], keysLosingModels: [],
  keysSuspended: [], limitsLowered: [], nonCompliant: [], remediationEffects: [], budgetsLowered: [], newlyNonCompliant: [], remediation: null, widening: [],
  bindingsNarrowed: [], providersNarrowed: [], details: null,
  counts: { changes: 31, keysLosingModels: 32, keysSuspended: 33, limitsLowered: 34, budgetsLowered: 35, nonCompliant: 36, newlyNonCompliant: 37,
    widening: 38, bindingsNarrowed: 39, providersNarrowed: 40 },
  requiresAcknowledgment: true, digest: `sha256:${'0123456789abcdef'.repeat(4)}` };
const { object: _review, changes: _changes, keysLosingModels: _losing, keysSuspended: _suspended, limitsLowered: _limits, nonCompliant: _nonCompliant,
  remediationEffects: _effects, budgetsLowered: _budgets, newlyNonCompliant: _newly, remediation: _remediation, widening: _widening,
  bindingsNarrowed: _bindings, providersNarrowed: _providers, details: _details, ...publicReview } = reviewReply;
const templateReply = { object: 'key_template', id: 'tpl_projection', slug: 'projection-template', name: 'Projection Template', description: 'Projection description',
  kind: 'workspace', lifetimeDays: 41, budget: { window: 'total', limit: '42.00' }, rpm: 43, asksHeldBy: true, seeded: true };
const { object: _template, ...publicTemplate } = templateReply;
const spendRow = (keyKind: string | null) => ({ group: 'kid1', kind: 'line', name: 'kname1', workspaceId: 'ws_projection', workspaceSlug: 'projection-slug',
  workspaceName: 'Projection Name', keyId: 'kid1', keyName: 'kname1', keyKind, userId: 'usr_row', person: 'Row Person', heldBy: 'Row Holder', model: null,
  calls: 91, unpricedCalls: 92, estimatedCalls: 93, inputTokens: 94, cachedInputTokens: 95, outputTokens: 96, costUsd: '1.111111', previousCostUsd: '2.222222',
  daily: ['0.100000', '0.200000'] });
const totalRow = { group: 'total', kind: 'total', name: 'Total', workspaceId: null, workspaceSlug: null, workspaceName: null, keyId: null, keyName: null, keyKind: null,
  userId: null, person: null, heldBy: null, model: null, calls: 101, unpricedCalls: 102, estimatedCalls: 103, inputTokens: 104, cachedInputTokens: 105,
  outputTokens: 106, costUsd: '3.333333', previousCostUsd: null, daily: ['0.300000', '0.400000'] };
const spendReply = (rows: readonly Body[], extra: Body = {}) => ({ object: 'spend_report', period: '2026-09', periodStart: '2026-09-01T00:00:00.000Z',
  periodEnd: '2026-10-01T00:00:00.000Z', current: true, groupBy: 'key', keyId: null, modelIds: null, days: ['2026-09-01', '2026-09-02'],
  compare: { period: '2026-08', from: '2026-08-01T00:00:00.000Z', to: '2026-08-03T00:00:00.000Z', likeForLike: true }, data: rows, total: totalRow,
  projectedCostUsd: '9.876543', coverage: { calls: 81, pricedCalls: 82, unpricedCalls: 83, estimatedCalls: 84 }, ...extra });
const publicRow = (row: Body) => {
  const { keyId: _id, keyName: _name, ...rest } = row;
  return rest;
};

test('every reply leaf reaches its public name unchanged', async () => {
  const server = await stub();
  const env = { TOKEDEX_HOST: server.origin, TOKEDEX_TOKEN: bearer, HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' };
  const run = async (args: string[], reply: unknown) => { server.reply(reply); return data(await binary([...args, '--json'], env)); };
  try {
    assert.deepEqual(await run(['workspaces', 'show', '--id', 'ws_projection'], { ...detailView, spend: workspaceSpend }), { workspace: { ...publicDetail, spend: workspaceSpend } });
    const { guardrail: _g, rules: _r, effective: _e, budget: _b, keyBudgetDefault: _k, idpBindings: _i, access: _a, ...listView } = detailView;
    assert.deepEqual(await run(['workspaces', 'list'], { object: 'list', data: [{ ...listView, counts: { activeKeys: 3, people: 4 }, spend: workspaceSpend }] }),
      { workspaces: [{ ...publicDetail, counts: { activeKeys: 3, people: 4, nonCompliant: null, expiringSoon: null }, guardrail: null, rules: null,
        budget: null, keyBudgetDefault: null, idpBindings: null, spend: workspaceSpend }] });
    assert.deepEqual(await run(['workspaces', 'guardrail', 'set', '--id', 'ws_projection', '--guardrail', '{"maxKeyLifetimeDays":12}'],
      { workspace: detailView, review: reviewReply }), { workspace: publicDetail, review: publicReview, preview: null });
    assert.deepEqual(await run(['workspaces', 'templates'], { object: 'list', data: [{ ...templateReply, usedBy: 44 }] }), { templates: [{ ...publicTemplate, usedBy: 44 }] });
    assert.deepEqual(await run(['workspaces', 'availability', '--id', 'ws_projection'], {
      object: 'workspace_availability', workspaceId: 'ws_projection', workspaceStatus: 'active',
      modelAccess: { mode: 'listed', listed: ['synthetic-model-a'], source: 'rules' },
      models: [{ id: 'synthetic-model-a', kind: 'group', providers: ['synthetic-provider-a', 'synthetic-provider-b'], status: 'available', restricted: false,
        providersOff: ['synthetic-provider-b'], prices: [{ provider: 'synthetic-provider-a', model: 'synthetic-upstream-a', price: { input: '0.11', output: '0.22', cachedInput: '0.33' }, free: false }] },
      { id: 'synthetic-model-b', kind: 'custom', providers: [], status: 'not_listed', restricted: true, providersOff: [] }],
      providers: [{ id: 'synthetic-provider-a', displayName: 'Synthetic A', status: 'connected', models: 51, callableModels: 52 }],
    }), {
      workspaceId: 'ws_projection', workspaceStatus: 'active', modelAccess: { mode: 'listed', listed: ['synthetic-model-a'], source: 'rules' },
      models: [{ id: 'synthetic-model-a', kind: 'group', providers: ['synthetic-provider-a', 'synthetic-provider-b'], status: 'available', restricted: false,
        providersOff: ['synthetic-provider-b'], prices: [{ provider: 'synthetic-provider-a', model: 'synthetic-upstream-a', free: false,
          price: { input: '0.11', output: '0.22', cachedInput: '0.33', cacheWrite: null } }] },
      { id: 'synthetic-model-b', kind: 'custom', providers: [], status: 'not_listed', restricted: true, providersOff: [], prices: null }],
      providers: [{ id: 'synthetic-provider-a', displayName: 'Synthetic A', status: 'connected', models: 51, callableModels: 52 }],
    });
    const adjustments = [{ field: 'limits.rpm', from: 65, to: 64, reason: 'Projection rpm reason' },
      { field: 'allowedModels', from: ['synthetic-model-a', 'synthetic-model-b'], to: ['synthetic-model-a'], reason: 'Projection model reason' },
      { field: 'expiresAt', from: null, to: '2026-03-04T05:06:07.000Z', reason: 'Projection expiry reason' }];
    assert.deepEqual(await run(['workspaces', 'key-preview', '--id', 'ws_projection'], { object: 'key_preview', allowed: true, template: templateReply,
      effective: detailView.effective, adjustments,
      draft: { owner: { kind: 'personal', userId: 'usr_projection', workspaceId: 'ws_projection' }, allowedModels: ['synthetic-model-a'],
        expiresAt: '2026-03-04T05:06:07.000Z', limits: { rpm: 62 }, extension: { templateId: 'tpl_projection' } }, holderAccessEndsAt: '2026-05-06T07:08:09.000Z' }), {
      allowed: true, refusal: null, template: publicTemplate, adjustments, holderAccessEndsAt: '2026-05-06T07:08:09.000Z',
      draft: { owner: { kind: 'personal', userId: 'usr_projection', workspaceId: 'ws_projection' }, allowedModels: ['synthetic-model-a'],
        expiresAt: '2026-03-04T05:06:07.000Z', rpm: 62, templateId: 'tpl_projection' } });
    assert.deepEqual(await run(['workspaces', 'key-preview', '--id', 'ws_projection'], { object: 'key_preview', allowed: false,
      refusal: { code: 'synthetic_refusal', message: 'Projection refusal', param: 'rpm' }, effective: detailView.effective }), {
      allowed: false, refusal: { code: 'synthetic_refusal', message: 'Projection refusal', param: 'rpm' }, template: null, draft: null, adjustments: [], holderAccessEndsAt: null });
    const provenance = { name: 'Projection Key', createdAt: '2026-06-07T08:09:10.000Z', createdBy: { kind: 'user', id: 'usr_creator', name: 'Creator Name' },
      authority: 'workspace_admin', template: { id: 'tpl_projection', slug: 'projection-template', name: 'Projection Template' },
      rulesRevision: { org: 71, workspace: 72 }, currentRulesRevision: { org: 73, workspace: 74 }, policyChangedSince: true };
    assert.deepEqual(await run(['workspaces', 'keys', 'provenance', '--id', 'ws_projection', '--key-id', 'key0007'],
      { object: 'key_provenance', keyId: 'key0007', ...provenance }), { provenance });
    const report = await run(['workspaces', 'spend-report', '--id', 'ws_projection'], spendReply([spendRow('workspace')]));
    assert.equal(server.received.at(-1)!.path, '/control/v1/workspaces/ws_projection/spend-report');
    const { object: _object, keyId: _keyId, data: _data, total: _total, ...head } = spendReply([]);
    assert.deepEqual(report, { ...head, rows: [publicRow(spendRow('workspace'))], total: publicRow(totalRow) });
  } finally { await server.close(); }
});

test('key-grouped spend reports print personal and workspace key rows, without key ids or names, and mask echoed secrets in their leaves', async () => {
  const server = await stub();
  const env = { TOKEDEX_HOST: server.origin, TOKEDEX_TOKEN: bearer, HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' };
  const ikEcho = 'tokedex_ik_SYNTHETICECHOBODY0000000000';
  const echoes = { name: ikEcho, workspaceName: `Team ${bearer}`, person: `Person ${bearer}`, heldBy: `Held ${ikEcho}` };
  const masked = { name: '█', workspaceName: '█', person: '█', heldBy: '█' };
  const drill = { group: 'synthetic/upstream', name: 'synthetic/upstream', model: 'synthetic/upstream' };
  const drillHead = { groupBy: 'model', keyId: 'kid1', modelIds: 'billed' };
  try {
    for (const { args, path, rows, extra, kinds } of [
      { args: ['--id', 'ws_projection'], path: '/control/v1/workspaces/ws_projection/spend-report', rows: [spendRow('workspace')], extra: {}, kinds: ['workspace'] },
      { args: ['--group-by', 'key'], path: '/control/v1/workspaces/spend-report?groupBy=key', rows: [spendRow('personal'), spendRow('workspace')], extra: {},
        kinds: ['personal', 'workspace'] },
      { args: ['--id', 'ws_projection', '--group-by', 'model', '--key-id', 'kid1'], path: '/control/v1/workspaces/ws_projection/spend-report?groupBy=model&keyId=kid1',
        rows: [{ ...spendRow('workspace'), ...drill }], extra: drillHead, kinds: ['workspace'] },
    ]) {
      const { object: _object, keyId: _keyId, data: _data, total: _total, ...head } = spendReply([], extra);
      for (const [reply, expected] of [[rows, rows.map(publicRow)], [rows.map((row) => ({ ...row, ...echoes })), rows.map((row) => ({ ...publicRow(row), ...masked }))]] as const) {
        server.reply(spendReply(reply, extra));
        const result = await binary(['workspaces', 'spend-report', ...args, '--json'], env);
        assert.equal(server.received.at(-1)!.path, path);
        assert.doesNotMatch(result.stdout + result.stderr, new RegExp(`${bearer}|tokedex_ik_|SYNTHETICECHOBODY`, 'u'));
        const report = data(result);
        assert.deepEqual(report, { ...head, rows: expected, total: publicRow(totalRow) });
        assert.deepEqual((report.rows as Body[]).map((row) => row.keyKind), kinds);
        for (const row of [...report.rows as Body[], report.total as Body]) assert.ok(!('keyId' in row) && !('keyName' in row), JSON.stringify(row));
      }
    }
  } finally { await server.close(); }
});

test('a credential typed as a JSON object key is refused before any request, with or without --dry-run', async () => {
  const server = await stub();
  const env = { TOKEDEX_HOST: server.origin, TOKEDEX_TOKEN: bearer, HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' };
  try {
    for (const args of [
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', '{"keyRpmMax":60,"models":{"tokedex_ik_nested-key-name":1}}'],
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', `{"${bearer}":1,"keyRpmMax":60}`],
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--key-budget-default', `{"window":"month","limit":"1.00","${bearer}":"x"}`],
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--budget', '{"window":"month","extra":{"tokedex_mk_nested-key-name":"x"}}'],
      ['workspaces', 'rules', 'set', '--id', 'ws_synthetic', '--rules', `{"keyBudgetMax":{"window":"month","${bearer}":"1.00"}}`],
      ['workspaces', 'create', '--name', 'Synthetic', '--rules', '{"tokedex_ik_top-key-name":true}'],
      // A credential later in a key: only the gateway's field names pass.
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', '{"models":{"x tokedex_ik_SYNTHMIDSECRET":1}}'],
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', '{"note-tokedex_mk_SYNTHMIDSECRET":1}'],
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--budget', '{"window":"month","limit":"1.00","pre tokedex_ik_SYNTHMIDSECRET":1}'],
      ['workspaces', 'rules', 'set', '--id', 'ws_synthetic', '--rules', '{"Bearer SYNTHMIDSECRET":1}'],
      // An object beneath nested arrays is walked too.
      ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', '{"models":[[{"tokedex_ik_x":1}]]}'],
    ]) {
      for (const flags of [[], ['--dry-run']]) {
        const refused = await binary([...args, ...flags, '--json'], env);
        assert.equal(refused.code, 2, `${args.join(' ')} ${flags.join(' ')}: ${refused.stdout}${refused.stderr}`);
        assert.equal(errorCode(refused), 'USAGE');
        for (const output of [refused.stdout, refused.stderr]) {
          assert.doesNotMatch(output, /tokedex_ik_|tokedex_mk_|nested-key-name|top-key-name|SYNTHMIDSECRET|Bearer/u);
          assert.equal(output.includes(bearer), false);
        }
      }
    }
    // A bearer equal to a gateway field name passes the field check and is still refused as the bearer, inside arrays too.
    for (const [fieldBearer, guardrail] of [['maxKeyLifetimeDays', '{"maxKeyLifetimeDays":30}'], ['window', '{"keyBudgetMax":[{"window":"month"}]}']] as const) {
      for (const flags of [[], ['--dry-run']]) {
        const refused = await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', guardrail, ...flags, '--json'],
          { ...env, TOKEDEX_TOKEN: fieldBearer });
        assert.equal(refused.code, 2, `${guardrail} ${flags.join(' ')}: ${refused.stdout}${refused.stderr}`); assert.equal(errorCode(refused), 'USAGE');
        assert.match(refused.stderr, /must not contain credentials/u);
        assert.equal((refused.stdout + refused.stderr).includes(fieldBearer), false);
      }
    }
    assert.equal(server.received.length, 0);
  } finally { await server.close(); }
  // A bearer kept only in a protected profile cannot be compared during a dry-run, so only the gateway's field names pass.
  const stored = 'StoredDeltaBearerSentinel777';
  const saved = await stub();
  const home = await mkdtemp(join(tmpdir(), 'cli-workspaces-saved-'));
  try {
    const profileEnv = { HOME: home, XDG_CONFIG_HOME: home };
    saveProfile(profileEnv, 'default', { version: 1, kind: 'bearer', origin: saved.origin, token: stored });
    assert.equal(readProfile(profileEnv, 'default')?.token, stored);
    saved.reply({ object: 'list', data: [] });
    assert.deepEqual(data(await binary(['workspaces', 'list', '--json'], profileEnv)), { workspaces: [] });
    assert.equal(saved.received.length, 1, 'the saved profile reaches the gateway');
    const key = `{"${stored}":1}`; const cap = `{"window":"month","limit":"1.00","${stored}":"x"}`;
    const create = ['workspaces', 'create', '--name', 'Synthetic'];
    const guardrail = ['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic'];
    const rules = ['workspaces', 'rules', 'set', '--id', 'ws_synthetic'];
    for (const args of [
      [...create, '--guardrail', key], [...create, '--rules', key], [...create, '--budget', cap], [...create, '--key-budget-default', cap],
      [...guardrail, '--guardrail', key], [...guardrail, '--budget', cap], [...guardrail, '--key-budget-default', cap],
      [...guardrail, '--guardrail', `{"keyBudgetMax":{"window":"month","${stored}":"1.00"}}`], [...guardrail, '--guardrail', `{"models":[[{"${stored}":1}]]}`],
      [...rules, '--rules', key], [...rules, '--key-budget-default', cap],
    ]) {
      for (const flags of [[], ['--dry-run']]) {
        const refused = await binary([...args, ...flags, '--json'], profileEnv);
        assert.equal(refused.code, 2, `${args.join(' ')} ${flags.join(' ')}: ${refused.stdout}${refused.stderr}`);
        assert.equal(errorCode(refused), 'USAGE');
        assert.equal((refused.stdout + refused.stderr).includes(stored), false);
      }
    }
    assert.equal(saved.received.length, 1);
  } finally { await saved.close(); await rm(home, { recursive: true, force: true }); }
  // The refusal comes before any profile access: a profile root that any read trips over stays untouched.
  const dry = await dryRunEnvironment();
  try {
    for (const guardrail of ['{"models":{"tokedex_ik_nested-key-name":1}}', `{"${stored}":1}`, `{"models":[[{"${stored}":1}]]}`]) {
      for (const flags of [[], ['--dry-run']]) {
        const refused = await binary(['workspaces', 'create', '--name', 'Synthetic', '--guardrail', guardrail, ...flags, '--json'], dry.env);
        assert.equal(refused.code, 2, refused.stderr); assert.equal(errorCode(refused), 'USAGE');
        assert.doesNotMatch(refused.stdout + refused.stderr, /tokedex_ik_|nested-key-name|StoredDelta/u);
      }
    }
    await dry.untouched();
  } finally { await dry.close(); }
});


/** A stub, an unsafe profile root that any profile read trips over, and an environment without a bearer. */
async function dryRunEnvironment() {
  const server = await stub();
  const config = await mkdtemp(join(tmpdir(), 'cli-workspaces-budget-dry-'));
  const unsafe = join(config, 'unsafe');
  await mkdir(join(unsafe, 'tokedex'), { recursive: true });
  await chmod(join(unsafe, 'tokedex'), 0o777);
  return { server, env: { TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: unsafe },
    untouched: async () => {
      assert.equal(server.received.length, 0);
      assert.deepEqual(await readdir(join(unsafe, 'tokedex')), []);
      assert.deepEqual(await readdir(config), ['unsafe']);
    },
    close: async () => { await server.close(); await rm(config, { recursive: true, force: true }); } };
}

test('dry-runs preview real budget objects under key-like names without any request or profile read', async () => {
  const dry = await dryRunEnvironment();
  const decimal = '{"window":"month","limit":"5.00"}'; const whole = '{"window":"week","limit":"5"}';
  try {
    const control = await binary(['workspaces', 'list', '--json'], dry.env);
    assert.match(errorCode(control), /^PROFILE_/u, 'a command that reads the profile fails on this root');
    for (const [args, layers] of [
      [['workspaces', 'create', '--name', 'Synthetic', '--key-budget-default', decimal, '--guardrail', `{"keyBudgetMax":${whole}}`, '--rules', `{"keyBudgetMax":${decimal}}`], ['guardrail', 'rules']],
      [['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--key-budget-default', whole, '--guardrail', `{"keyBudgetMax":${decimal}}`], ['guardrail']],
      [['workspaces', 'rules', 'set', '--id', 'ws_synthetic', '--key-budget-default', decimal, '--rules', `{"keyBudgetMax":${whole}}`], ['rules']],
    ] as const) {
      const result = await binary([...args, '--dry-run', '--json'], dry.env);
      const preview = data(result).preview as Body;
      assert.equal(preview.applied, false);
      const body = (preview.request as Body).body as Body;
      // Values under key-like names stay masked; the preview keeps their place as text.
      assert.equal(body.keyBudgetDefault, '█', args.join(' '));
      for (const layer of layers) assert.deepEqual(body[layer], { keyBudgetMax: '█' }, `${args.join(' ')} ${layer}`);
    }
    await dry.untouched();
  } finally { await dry.close(); }
});

test('dry-run previews show a layer\'s number and null limits, and keep strings under key-like names masked', async () => {
  const dry = await dryRunEnvironment();
  const preview = async (...args: string[]) =>
    ((data(await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', ...args, '--dry-run', '--json'], dry.env)).preview as Body).request as Body).body as Body;
  try {
    assert.deepEqual(await preview('--guardrail', '{"models":["synthetic-model-a"],"maxKeyLifetimeDays":30,"keyRpmMax":60}'),
      { guardrail: { models: ['synthetic-model-a'], maxKeyLifetimeDays: 30, keyRpmMax: 60 } });
    assert.deepEqual(await preview('--guardrail', '{"keyRpmMax":"sixty-a-minute","maxKeyLifetimeDays":null}'), { guardrail: { keyRpmMax: '█', maxKeyLifetimeDays: null } });
    // A neutral preview name is no gateway field, so a layer cannot hold it beside the key-like leaf.
    const collision = await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--guardrail', '{"keyRpmMax":60,"rpmMax":61}', '--dry-run', '--json'], dry.env);
    assert.equal(collision.code, 2); assert.equal(errorCode(collision), 'USAGE');
    await dry.untouched();
  } finally { await dry.close(); }
});

test('a dry-run preview that cannot be masked refuses as a preview, with nothing sent', async () => {
  const dry = await dryRunEnvironment();
  try {
    let nested: unknown = 'synthetic-model-a';
    for (let depth = 0; depth < 40; depth++) nested = [nested];
    const result = await binary(['workspaces', 'rules', 'set', '--id', 'ws_synthetic', '--rules', JSON.stringify({ models: nested }), '--dry-run', '--json'], dry.env);
    assert.equal(result.code, 7); assert.equal(errorCode(result), 'OUTPUT_MASK_LIMIT');
    assert.match(result.stderr, /dry-run preview could not be masked/u);
    assert.doesNotMatch(result.stderr, /response|gateway state/u);
    await dry.untouched();
  } finally { await dry.close(); }
});

test('the request and the bearer protect write and read output, and reply shapes keep their path', async () => {
  const server = await stub();
  const env = { TOKEDEX_HOST: server.origin, TOKEDEX_TOKEN: bearer, HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' };
  try {
    // An accepted write's reply that echoes the bearer prints it as █.
    server.reply(view({ name: `Team ${bearer}` }));
    assert.equal((data(await binary(['workspaces', 'edit', '--id', 'ws_synthetic', '--name', 'Team', '--json'], env)).workspace as Body).name, '█');
    // A value sent under a key-like request name in no public shape masks its echo in a kept leaf.
    server.reply({ workspace: view({ name: 'Budget 7.77' }), review: reviewReply });
    const budgeted = data(await binary(['workspaces', 'guardrail', 'set', '--id', 'ws_synthetic', '--key-budget-default', '{"window":"fortnight","limit":"7.77"}', '--json'], env));
    assert.equal((budgeted.workspace as Body).name, '█');
    // So does a read's query value under a key-like name.
    server.reply(spendReply([{ ...spendRow('workspace'), person: 'Echo kid0777' }], { groupBy: 'model' }));
    const report = data(await binary(['workspaces', 'spend-report', '--id', 'ws_projection', '--group-by', 'model', '--key-id', 'kid0777', '--json'], env));
    assert.equal(server.received.at(-1)!.path, '/control/v1/workspaces/ws_projection/spend-report?groupBy=model&keyId=kid0777');
    assert.equal((report.rows as Body[])[0]!.person, '█');
    // A pause reply must carry its review: a plain workspace view is an invalid reply to an applied change.
    server.reply(view());
    let result = await binary(['workspaces', 'pause', '--id', 'ws_synthetic', '--json'], env);
    assert.equal(result.code, 1); assert.equal(errorCode(result), 'CHANGE_APPLIED_RESPONSE_INVALID');
    // A key summary in the gateway's own shape is public, so a key named like a review field teaches no alias.
    server.reply({ workspace: view(), review: { ...reviewReply, keysSuspended: [{ keyId: 'kid1', name: 'remediation', workspaceId: 'ws_synthetic' }] } });
    assert.equal(((data(await binary(['workspaces', 'pause', '--id', 'ws_synthetic', '--json'], env)).review as Body).counts as Body).keysSuspended, 33);
    // In any other shape its name is learned and collapses the raw reply's remediation names into one: applied, but unprintable.
    server.reply({ workspace: view(), review: { ...reviewReply, keysSuspended: [{ keyId: 'kid1', name: 'remediation', workspaceId: 'ws_synthetic', note: 'x' }] } });
    result = await binary(['workspaces', 'pause', '--id', 'ws_synthetic', '--json'], env);
    assert.equal(result.code, 1); assert.equal(errorCode(result), 'CHANGE_APPLIED_RESPONSE_INVALID');
    // The key preview saves nothing, so a gateway failure is a failed read, never a possibly applied write.
    server.reply({ error: { code: 'synthetic' } }, 500);
    result = await binary(['workspaces', 'key-preview', '--id', 'ws_synthetic', '--owner', 'workspace', '--json'], env);
    assert.equal(result.code, 7); assert.equal(errorCode(result), 'GATEWAY_UNAVAILABLE');
    assert.doesNotMatch(result.stderr, /write outcome/u);
    const sent = server.received.length;
    // A route id carrying the bearer or a credential prefix is refused before any request.
    for (const id of [bearer, 'tokedex_mk_synthetic']) {
      result = await binary(['workspaces', 'show', '--id', id, '--json'], env);
      assert.equal(result.code, 2); assert.equal(errorCode(result), 'USAGE');
      assert.doesNotMatch(result.stderr, new RegExp(bearer, 'u'));
    }
    assert.equal(server.received.length, sent);
  } finally { await server.close(); }
});

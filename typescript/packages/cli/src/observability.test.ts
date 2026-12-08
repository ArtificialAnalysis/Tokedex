import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it, test } from 'vitest';
import { MASTER_AUTH, accessHarness, mintManagementKey } from '../../gateway/src/access/control-plane.fixtures.js';
import type { AccessHarness } from '../../gateway/src/access/control-plane.fixtures.js';
import { ROUTE_TABLE } from '../../gateway/src/access/route-table.js';
import { BASE62_ALPHABET, formatAccessToken } from '../../gateway/src/auth/access-token.js';
import { tooLongMarker } from './observability.js';
import { maskedValue } from './output-mask.js';
import { walkCommands } from './schema.js';

type Result = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };
type Body = Record<string, unknown>;

const bin = new URL('../bin.mjs', import.meta.url).pathname;
const bearer = 'synthetic-obs-bearer-value';
const delay = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The public binary as a running process, for streams: lines arrive while it runs. */
function start(args: readonly string[], env: Readonly<Record<string, string | undefined>>) {
  const child: ChildProcess = spawn(process.execPath, [bin, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const guard = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);
  const done = new Promise<Result>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => { clearTimeout(guard); resolve({ code, signal, stdout, stderr }); });
  });
  const lines = () => stdout.split('\n').slice(0, -1);
  return {
    child, done, lines,
    async waitFor(predicate: (lines: string[]) => boolean, ms = 8000): Promise<string[]> {
      for (const deadline = Date.now() + ms; Date.now() < deadline; await delay(20)) if (predicate(lines())) return lines();
      throw new Error(`timed out waiting for output; stdout=${stdout} stderr=${stderr}`);
    },
  };
}
async function binary(args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<Result> {
  return start(args, env).done;
}
function errorCode(result: Result): string {
  return String((JSON.parse(result.stderr) as { error: { code: string } }).error.code);
}
function data(result: Result): Body {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
  return (JSON.parse(result.stdout) as { data: Body }).data;
}
function streamed(line: string): Body {
  const envelope = JSON.parse(line) as Body;
  assert.equal(envelope['schemaVersion'], 'tokedex.cli.v1'); assert.equal(envelope['command'], 'audit stream');
  assert.equal(line, JSON.stringify(envelope), 'compact');
  return envelope['data'] as Body;
}
async function eventually(check: () => boolean, ms = 4000): Promise<void> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await delay(20)) if (check()) return;
  assert.fail('condition not reached');
}

async function listen(server: Server): Promise<{ origin: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { origin: `http://127.0.0.1:${address.port}`,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); } };
}

// --- schema --------------------------------------------------------------------

const ownRoutes = ['GET /observability/v1/traces', 'GET /observability/v1/traces/:id', 'GET /observability/v1/calls',
  'GET /control/v1/events', 'GET /control/v1/events/:eventId', 'GET /control/v1/events/stream'];
// The gateway status commands and the observability switch moved into these namespaces; gateway-info.test.ts covers them.
const movedHere = ['audit status', 'observability set', 'observability status'];
const namespaceCommands = [...walkCommands()].filter(({ path, node }) => ['observability', 'audit'].includes(path[0] ?? '') && node.operation !== null);
const ownCommands = namespaceCommands.filter(({ path }) => !movedHere.includes(path.join(' ')));

test('each new command names exactly one bearer-reachable gateway route, together exactly the six', () => {
  assert.deepEqual(namespaceCommands.filter(({ path }) => movedHere.includes(path.join(' '))).map(({ path }) => path.join(' ')).sort(), movedHere);
  const rows = new Map(ROUTE_TABLE.map((row) => [`${row.method} ${row.pattern}`, row]));
  const routes = ownCommands.map(({ node, path }) => {
    const operation = node.operation!;
    assert.deepEqual([operation.effect, operation.target, operation.availability], ['read', 'http', 'implemented'], path.join(' '));
    assert.ok(operation.http.kind === 'fixed' && operation.http.routes.length === 1, path.join(' '));
    const route = operation.http.routes[0]!;
    const row = rows.get(route);
    assert.ok(row, route);
    assert.ok(!(row.guard !== undefined && 'sessionOnly' in row.guard && row.guard.sessionOnly === true), `${route} is session-only`);
    return route;
  });
  assert.deepEqual(routes.sort(), [...ownRoutes].sort());
  assert.deepEqual(ownCommands.map(({ path }) => path.join(' ')).sort(), ['audit list', 'audit show', 'audit stream', 'observability calls list', 'observability traces list', 'observability traces show']);
});

// --- frame bound ---------------------------------------------------------------------


// --- zero dispatch -------------------------------------------------------------------

/** Counts every request; anything reaching it is a failure of the caller. */
async function countingServer() {
  let count = 0;
  const server = createServer((request, response) => { count += 1; request.resume(); response.writeHead(500); response.end(); });
  return { ...await listen(server), requests: () => count };
}

describe('refused input, help and completion send nothing and create nothing', () => {
  let server: Awaited<ReturnType<typeof countingServer>>;
  let config: string;
  beforeAll(async () => { server = await countingServer(); config = await mkdtemp(join(tmpdir(), 'cli-obs-zero-')); });
  afterAll(async () => { await server.close(); await rm(config, { recursive: true, force: true }); });

  it('refuses invalid or credential-looking filters, ids and cursors with exit 2 and no echo', async () => {
    const env = { TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: config };
    const cases: string[][] = [
      ['observability', 'traces', 'list', '--search', 'tokedex_ik_SYNTHETICLEAK'], ['observability', 'traces', 'list', '--tag', `x${bearer}x`], ['observability', 'traces', 'list', '--model', 'a\u0001b'],
      ['observability', 'traces', 'list', '--provider', 'p'.repeat(513)], ['observability', 'traces', 'list', '--cursor', 'not a cursor'], ['observability', 'traces', 'list', '--cursor', 'tokedex_mk_SYNTHETICLEAK'],
      ['observability', 'traces', 'list', '--limit', '0'], ['observability', 'traces', 'list', '--since', 'yesterday'], ['observability', 'traces', 'list', '--sessions', 'all'],
      ['observability', 'traces', 'show', '--id', 'has space'], ['observability', 'traces', 'show', '--id', 'x'.repeat(513)], ['observability', 'traces', 'show', '--id', 'tokedex_vk_SYNTHETICLEAK'],
      ['observability', 'traces', 'show', '--id', bearer],
      ['observability', 'calls', 'list', '--kind', 'other'], ['observability', 'calls', 'list', '--key-id', 'tokedex_ik_SYNTHETICLEAK'], ['observability', 'calls', 'list', '--sessions', 'grouped'],
      ['audit', 'list', '--event-type', 'Not-A-Type'], ['audit', 'list', '--action', 'tokedex_ik_x'], ['audit', 'list', '--outcome', 'done'],
      ['audit', 'list', '--resource-id', 'tokedex_rs_SYNTHETICLEAK'], ['audit', 'show', '--id', 'tokedex_iv_SYNTHETICLEAK'],
      ['audit', 'list', '--event-type', 'control.x_tokedex_ik_syntheticleak'], ['audit', 'list', '--action', 'x.tokedex_mk_syntheticleak'],
      ['audit', 'list', '--resource-type', 'x_tokedex_ss_syntheticleak'], ['audit', 'list', '--operation-id', 'x-tokedex_vk_SYNTHETICLEAK'],
      ['observability', 'traces', 'list', '--tag', 'x-tokedex_ik_SYNTHETICLEAK'], ['observability', 'calls', 'list', '--search', 'x tokedex_iv_SYNTHETICLEAK'],
      ['audit', 'stream', '--cursor', 'tokedex_ss_SYNTHETICLEAK'], ['audit', 'stream', '--cursor', '$'], ['audit', 'stream', '--idle-timeout', '0'],
      ['audit', 'stream', '--idle-timeout', '3601'], ['audit', 'stream', '--max-events', '0'],
      ['audit', 'stream', '--json', '--jq', '.'], ['audit', 'stream', '--json=bogus'], ['observability', 'traces', 'list', '--json=bogus'],
    ];
    const results = await Promise.all(cases.map((args) => binary([...args, '--json'], env)));
    results.forEach((result, index) => {
      assert.equal(result.code, 2, `${cases[index]!.join(' ')}: ${result.stderr}`);
      assert.equal(errorCode(result), 'USAGE'); assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /syntheticleak|synthetic-obs-bearer|has space|not a cursor/iu);
    });
    // --jq on the stream is refused before any profile read: no token and no host is needed.
    const jq = await binary(['audit', 'stream', '--json', '--jq', '.'], { HOME: join(config, 'missing'), XDG_CONFIG_HOME: join(config, 'missing') });
    assert.equal(jq.code, 2); assert.match(JSON.parse(jq.stderr).error.fix, /jq -c/u);
    assert.equal(server.requests(), 0);
    assert.deepEqual(await readdir(config), []);
  });

  it('refuses the old root traces, calls and events paths as unknown commands', async () => {
    const env = { TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: server.origin, HOME: config, XDG_CONFIG_HOME: config };
    for (const args of [['traces', 'list'], ['calls', 'list'], ['events', 'list'], ['events', 'stream']]) {
      const result = await binary([...args, '--json'], env);
      assert.equal(result.code, 2, result.stderr); assert.equal(result.stdout, '');
      assert.deepEqual(JSON.parse(result.stderr), { error: { code: 'USAGE', hint: 'Unknown command or extra argument.',
        fix: 'Run tokedex <command> --help for accepted input.' } });
    }
    assert.equal(server.requests(), 0);
    assert.deepEqual(await readdir(config), []);
  });

});

// --- synthetic JSON replies --------------------------------------------------------

/** Answers every request with the configured JSON reply, recording each path. */
async function stubGateway() {
  const paths: string[] = [];
  let status = 200; let reply: unknown = {}; let type = 'application/json';
  const server = createServer((request, response) => {
    paths.push(request.url ?? ''); request.resume();
    response.writeHead(status, { 'content-type': type }); response.end(JSON.stringify(reply));
  });
  return { ...await listen(server), paths, reply: (body: unknown, code = 200, contentType = 'application/json') => { reply = body; status = code; type = contentType; } };
}

const eventRecord = (n: number, extra: Body = {}): Body => ({
  schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1, eventId: `evt-synthetic-${n}`, journalId: 'jrn-synthetic',
  sequence: n, occurredAt: '2026-09-29T12:00:00.000Z', recordedAt: '2026-09-29T12:00:01.000Z', category: 'audit', severity: 'info',
  source: 'control_http', node: { nodeId: 'node-synthetic', replicaId: 'replica-synthetic', cellId: null, region: null },
  scope: { tenantId: null, workspaceId: null }, actor: { kind: 'user', id: 'usr-synthetic', authMethod: 'bearer', credentialId: 'cred-synthetic-withheld' },
  correlation: { operationId: `op-synthetic-${n}` },
  data: { action: 'provider.create', outcome: 'committed', changedFields: ['enabled'], unknownSyntheticField: 'synthetic-unknown-withheld' }, ...extra,
});
const projectedEvent = (n: number): Body => ({
  schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1, eventId: `evt-synthetic-${n}`, journalId: 'jrn-synthetic',
  sequence: n, occurredAt: '2026-09-29T12:00:00.000Z', recordedAt: '2026-09-29T12:00:01.000Z', category: 'audit', severity: 'info',
  source: 'control_http', node: { nodeId: 'node-synthetic', replicaId: 'replica-synthetic', cellId: null, region: null },
  scope: { tenantId: null, workspaceId: null }, actor: { kind: 'user', id: 'usr-synthetic', authMethod: 'bearer' },
  correlation: { operationId: `op-synthetic-${n}`, requestId: null, correlationId: null, causationEventId: null },
  resource: null, revisions: null,
  data: [{ field: 'action', value: 'provider.create' }, { field: 'outcome', value: 'committed' }, { field: 'changedFields', value: ['enabled'] }],
});
// Five kinds of secret, each in a projected field; the last is learned only from a dropped secret-named field.
const leakingEvent = (n: number) => eventRecord(n, {
  resource: { type: 'provider_deployment', id: bearer },
  correlation: { operationId: 'op-synthetic-mask', requestId: 'tokedex_ik_SYNTHETICCREDENTIAL', correlationId: 'Bearer synthetic-inline-bearer',
    causationEventId: 'synthetic-dropped-alias' },
  data: { action: 'provider.create', reasonCode: 'password=synthetic-password', idempotencyKeyHash: 'synthetic-dropped-alias' },
});
const leaks = /synthetic-obs-bearer-value|SYNTHETICCREDENTIAL|synthetic-inline-bearer|synthetic-password|synthetic-dropped-alias|cred-synthetic-withheld|synthetic-unknown-withheld/u;
function assertMaskedEvent(event: Body): void {
  assert.deepEqual(event['resource'], { type: 'provider_deployment', id: maskedValue });
  assert.deepEqual(event['correlation'], { operationId: 'op-synthetic-mask', requestId: maskedValue, correlationId: maskedValue, causationEventId: maskedValue });
  assert.deepEqual(event['data'], [{ field: 'action', value: 'provider.create' }, { field: 'reasonCode', value: maskedValue }]);
}
let deep: unknown = 'synthetic-leaf';
for (let level = 0; level < 40; level++) deep = [deep];

const startedAt = '2026-09-29T10:00:00.000Z';
const traceRecord = (id: string, extra: Body = {}): Body => ({
  id, traceId: null, title: 'synthetic title', status: 'ok', agentName: null, endpoint: '/v1/chat/completions', providers: ['synthetic-provider'],
  keyHash: null, keyLabel: null, tags: [], startedAt, endedAt: null, responseTimeMs: 5, callCount: 1, toolCalls: 0, errors: 0,
  inputTokens: 3, outputTokens: 2, nonCachedInputTokens: 3, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 5,
  costUsd: 0.5, ...extra,
});
const tokenValues = { inputTokens: 3, outputTokens: 2, nonCachedInputTokens: 3, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 5 };
const traceSummary = { trajectories: 1, errorTrajectories: 0, spans: 1, ...tokenValues, costUsd: 0.5 };

describe('finite replies are projected, masked and fail closed', () => {
  let stub: Awaited<ReturnType<typeof stubGateway>>;
  let config: string;
  const env = () => ({ TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: stub.origin, HOME: config, XDG_CONFIG_HOME: config });
  async function send(args: readonly string[], body: unknown, status = 200, type = 'application/json'): Promise<Result> {
    stub.reply(body, status, type);
    const before = stub.paths.length;
    const result = await binary(args.some((arg) => arg.startsWith('--json')) ? args : [...args, '--json'], env());
    assert.equal(stub.paths.length, before + 1, 'exactly one request');
    assert.doesNotMatch(result.stdout + result.stderr, leaks);
    return result;
  }
  beforeAll(async () => { stub = await stubGateway(); config = await mkdtemp(join(tmpdir(), 'cli-obs-finite-')); });
  afterAll(async () => { await stub.close(); await rm(config, { recursive: true, force: true }); });



  it('withholds a cursor too long to pass back, keeps hasMore and the rows, and refuses the marker as --cursor', async () => {
    const long = 'A'.repeat(3000);
    const page = { object: 'list', data: [traceRecord('trace-a')], page: { next: long, hasMore: true, limit: 1 }, summary: traceSummary, money: 'raw' };
    const listed = data(await send(['observability', 'traces', 'list'], page));
    assert.deepEqual([listed['nextCursor'], listed['hasMore'], (listed['traces'] as Body[])[0]!['id']], [tooLongMarker, true, 'trace-a']);
    const events = data(await send(['audit', 'list'], { object: 'list', data: [eventRecord(1)], page: { next: long, hasMore: true, limit: 1, earliest: long } }));
    assert.deepEqual([events['nextCursor'], events['earliest'], events['hasMore'], (events['events'] as Body[]).length], [tooLongMarker, tooLongMarker, true, 1]);
    // A cursor that is not base64url still fails closed.
    const bad = await send(['observability', 'traces', 'list'], { ...page, page: { next: `${long}!`, hasMore: true, limit: 1 } });
    assert.equal(bad.code, 7); assert.equal(errorCode(bad), 'INVALID_RESPONSE');
    const before = stub.paths.length;
    for (const args of [['observability', 'traces', 'list'], ['observability', 'calls', 'list'], ['audit', 'list']]) {
      const refused = await binary([...args, `--cursor=${tooLongMarker}`, '--json'], env());
      assert.equal(refused.code, 2, refused.stderr); assert.equal(errorCode(refused), 'USAGE');
    }
    assert.equal(stub.paths.length, before);
  });


  it('shows sanitised bounded requested models on refused requests and sends the model list filter', async () => {
    const expected = `invented-missing-${'😀'.repeat(111)}`;
    const refusal = { id: 'missing', trajectoryId: 'trace-a', kind: 'gateway_request_outcome', provider: null, model: null,
      requestedModel: `invented-\u0000\n\u001b\u0085missing-${'😀'.repeat(200)}`, agentName: null, endpoint: 'chat_completions', status: 'error',
      keyLabel: null, startedAt, endedAt: null, durationMs: 1, finishReason: null, tags: [], ...tokenValues, costUsd: 0,
      requestSummary: null, toolCallNames: [], error: { httpStatus: 404, code: 'model_not_found', type: 'compiled_gateway', retryable: false } };
    const shown = data(await send(['observability', 'traces', 'show', '--id', 'trace-a'], { ...traceRecord('trace-a'), calls: [refusal], events: [], captureText: false }));
    assert.equal(((shown['trace'] as Body)['calls'] as Body[])[0]!['requestedModel'], expected);
    const listed = data(await send(['observability', 'calls', 'list', '--model', expected, '--kind', 'gateway_request_outcome'], {
      object: 'list', data: [{ ...refusal, keyId: null, userId: null, workspaceId: null, principalKind: null, usageReported: false, costReported: false }],
      page: { next: null, hasMore: false, limit: 50 }, summary: { calls: 0, ...tokenValues, costUsd: 0, coverage: { calls: 0, usageReported: 0, costReported: 0, errored: 0 } }, directory: { keys: {}, users: {}, workspaces: {} },
    }));
    assert.equal((listed['calls'] as Body[])[0]!['requestedModel'], expected);
    const query = new URL(stub.paths.at(-1)!, 'https://synthetic.invalid').searchParams;
    assert.equal(query.get('model'), expected);
    assert.equal(query.get('kind'), 'gateway_request_outcome');
  });

  it('masks a dropped secret-named value wherever a projected field echoes it', async () => {
    const reply = { ...traceRecord('trace/synthetic:a', { keyHash: 'synthetic-dropped-alias', title: 'synthetic-dropped-alias' }), captureText: false, calls: [], events: [], money: 'raw' };
    const shown = data(await send(['observability', 'traces', 'show', '--id', 'trace/synthetic:a'], reply));
    assert.equal(stub.paths.at(-1), '/observability/v1/traces/trace%2Fsynthetic%3Aa');
    assert.equal((shown['trace'] as Body)['title'], maskedValue);
    assert.equal(shown['textWithheld'], false);
  });



  it('prints gateway key ids, labels and directory entries in clear, and masks a secret under the same fields', async () => {
    const idA = '01JSYNTHABC0000000000000A1'; const idB = '01JSYNTHABC0000000000000B2';
    // A synthetic 43-character base64url value, shaped like a real secret; built at runtime so no literal sits in source.
    const opaque = createHash('sha256').update('synthetic-obs-opaque-id').digest('base64url');
    const callRecord = (extra: Body = {}): Body => ({ id: 'call-a', kind: 'provider_call', status: 'ok', error: null, trajectoryId: 'trace-a', startedAt,
      endedAt: null, durationMs: 3, endpoint: '/v1/chat/completions', provider: 'synthetic-provider', model: 'synthetic-model', finishReason: 'stop',
      tags: ['R&D team'], keyId: idA, userId: 'usr-synthetic', workspaceId: 'ws-synthetic', principalKind: 'personal', ...tokenValues, costUsd: 0.5,
      usageReported: true, costReported: true, ...extra });
    const callPage = (rows: Body[], keys: Body) => ({ object: 'list', data: rows, page: { next: null, hasMore: false, limit: 50 }, money: 'raw',
      summary: { calls: rows.length, coverage: { calls: rows.length, usageReported: rows.length, costReported: rows.length, errored: 0 }, ...tokenValues, costUsd: 0.5 },
      directory: { keys, users: {}, workspaces: {} } });
    const tracePage = (rows: Body[]) => ({ object: 'list', data: rows, page: { next: null, hasMore: false, limit: 50 },
      summary: { ...traceSummary, unpricedCalls: 0 }, money: 'raw' });
    const keyIds = (listed: Body) => (listed['calls'] as Body[]).map((row) => [row['keyId'], row['tags']]);
    const labels = (listed: Body) => (listed['traces'] as Body[]).map((row) => [row['keyLabel'], row['title']]);

    const listed = data(await send(['observability', 'calls', 'list'], callPage([callRecord(), callRecord({ id: 'call-b', keyId: idB })],
      { [idA]: { name: 'Build bot', state: 'active' }, [idB]: { name: null, state: 'disabled' } })));
    assert.deepEqual(keyIds(listed), [[idA, ['R&D team']], [idB, ['R&D team']]]);
    assert.deepEqual((listed['directory'] as Body)['keys'], [{ id: idA, name: 'Build bot', state: 'active' }, { id: idB, name: null, state: 'disabled' }]);
    // A key id filter beside another filter leaves a value containing & in clear.
    const filtered = data(await send(['observability', 'calls', 'list', '--key-id', idA, '--kind', 'provider_call'],
      callPage([callRecord()], { [idA]: { name: 'Build bot', state: 'active' } })));
    assert.equal(stub.paths.at(-1), `/observability/v1/calls?kind=provider_call&keyId=${idA}`);
    assert.deepEqual(keyIds(filtered), [[idA, ['R&D team']]]);
    const traced = data(await send(['observability', 'traces', 'list', '--key-id', idA, '--model', 'synthetic-model'], tracePage([
      traceRecord('trace-a', { keyLabel: 'virtual key a1b2c3', title: 'synthetic R&D title' }), traceRecord('trace-b', { keyLabel: 'master key' }),
      traceRecord('trace-c', { keyLabel: idA })])));
    assert.deepEqual(labels(traced), [['virtual key a1b2c3', 'synthetic R&D title'], ['master key', 'synthetic title'], [idA, 'synthetic title']]);

    // The same fields holding a secret mask it and its echoes; & still stays clear.
    const secretFilter = data(await send(['observability', 'calls', 'list', '--key-id', opaque, '--kind', 'provider_call'],
      callPage([callRecord({ keyId: opaque })], { [opaque]: { name: 'Build bot', state: 'active' } })));
    assert.deepEqual(keyIds(secretFilter), [[maskedValue, ['R&D team']]]);
    assert.deepEqual((secretFilter['directory'] as Body)['keys'], [{ id: maskedValue, name: maskedValue, state: 'active' }]);
    const secretRows = data(await send(['observability', 'calls', 'list'], callPage([callRecord({ keyId: opaque, tags: [`echo ${opaque}`] }),
      callRecord({ id: 'call-b', keyId: `tokedex_vk_${idA}_${opaque}` })], { [opaque]: { name: null, state: 'active' } })));
    assert.deepEqual(keyIds(secretRows), [[maskedValue, [maskedValue]], [maskedValue, ['R&D team']]]);
    assert.deepEqual((secretRows['directory'] as Body)['keys'], [{ id: maskedValue, name: null, state: 'active' }]);
    const secretLabel = data(await send(['observability', 'traces', 'list'], tracePage([traceRecord('trace-a', { keyLabel: opaque, title: `echo ${opaque}` })])));
    assert.deepEqual(labels(secretLabel), [[maskedValue, maskedValue]]);
  });

  it('projects control events and masks the five kinds of secret', async () => {
    const page = (data: unknown[], next: unknown = null, earliest: unknown = 'EARLIEST') => ({ object: 'list', data, page: { next, hasMore: next !== null, limit: 50, earliest } });
    assert.deepEqual(data(await send(['audit', 'list', '--category', 'audit', '--event-type', 'control.change.completed'], page([eventRecord(1)], 'NEXT'))),
      { events: [projectedEvent(1)], hasMore: true, nextCursor: 'NEXT', earliest: 'EARLIEST' });
    assert.equal(stub.paths.at(-1), '/control/v1/events?category=audit&eventType=control.change.completed');
    assert.deepEqual(data(await send(['audit', 'show', '--id', 'evt-synthetic-1', '--json=event'], eventRecord(1))), { event: projectedEvent(1) });
    assertMaskedEvent(data(await send(['audit', 'show', '--id', 'evt-synthetic-9'], leakingEvent(9)))['event'] as Body);
    assertMaskedEvent((data(await send(['audit', 'list'], page([leakingEvent(9)])))['events'] as Body[])[0]!);
  });

  it('keeps the staged change an approved batch applied, and the data of the approval events', async () => {
    const stagedId = 'stg_SYNTHETICstagedChange0';
    const budget = { window: 'month', limitNanoUsd: 50_000_000_000 };
    const staged = { id: stagedId, by: { keyId: '01M83N53FRJSNFAN03N49RBKSZ' }, workspaceIds: ['ws_synthetic'], edits: [
      { workspaceId: 'ws_synthetic', change: 'changed', providerId: 'idp_synthetic', group: 'engineering', role: 'developer', budget, before: { role: 'viewer' } },
      { workspaceId: 'ws_synthetic', change: 'removed', providerId: 'idp_synthetic', group: 'contractors', role: 'viewer' },
    ] };
    const applied = data(await send(['audit', 'show', '--id', 'evt-synthetic-1'], eventRecord(1, { data: { action: 'workspace.idp_bindings_update', outcome: 'committed', staged } })));
    assert.deepEqual(((applied['event'] as Body)['data'] as Body[]).at(-1), { field: 'staged', value: { ...staged, edits: [
      { ...staged.edits[0], before: { role: 'viewer', budget: null } }, { ...staged.edits[1], budget: null, before: null },
    ] } });
    const requested = data(await send(['audit', 'show', '--id', 'evt-synthetic-2'], eventRecord(2, { eventType: 'control.approval.requested', resource: { type: 'staged_change', id: stagedId },
      data: { stagedId, operation: 'idp_bindings', workspaceIds: ['ws_synthetic'], editCount: 2, keyId: '01M83N53FRJSNFAN03N49RBKSZ' } })));
    assert.deepEqual((requested['event'] as Body)['data'], [{ field: 'stagedId', value: stagedId }, { field: 'operation', value: 'idp_bindings' },
      { field: 'workspaceIds', value: ['ws_synthetic'] }, { field: 'editCount', value: 2 }, { field: 'keyId', value: '01M83N53FRJSNFAN03N49RBKSZ' }]);
    const resolved = data(await send(['audit', 'show', '--id', 'evt-synthetic-3'], eventRecord(3, { eventType: 'control.approval.resolved', resource: { type: 'staged_change', id: stagedId },
      data: { stagedId, operation: 'idp_bindings', outcome: 'applied', keyId: '01M83N53FRJSNFAN03N49RBKSZ' } })));
    assert.deepEqual((resolved['event'] as Body)['data'], [{ field: 'outcome', value: 'applied' }, { field: 'stagedId', value: stagedId },
      { field: 'operation', value: 'idp_bindings' }, { field: 'keyId', value: '01M83N53FRJSNFAN03N49RBKSZ' }]);
  });

  it('refuses a cursor masking would change, malformed replies, mask limits and gateway refusals', async () => {
    const page = (next: unknown, earliest: unknown = null, extra: Body = {}) => ({ object: 'list', data: [eventRecord(1)], page: { next, hasMore: true, limit: 50, earliest }, ...extra });
    for (const reply of [page(bearer), page(null, bearer), page('tokedex_ik_SYNTHETICCREDENTIAL'), page('bad cursor'), { ...page(null), object: 'other' },
      { ...page(null), data: [{ ...eventRecord(1), sequence: -1 }] }, { ...page(null), data: [{ ...eventRecord(1), eventType: 'Bad' }] },
      { ...page(null), data: [{ ...eventRecord(1), data: { action: { nested: 'object' } } }] }]) {
      const result = await send(['audit', 'list'], reply);
      assert.equal(result.code, 7, JSON.stringify(reply)); assert.equal(errorCode(result), 'INVALID_RESPONSE'); assert.equal(result.stdout, '');
    }
    for (const args of [['audit', 'list'], ['observability', 'traces', 'list']]) {
      const reply = args[0] === 'audit' ? page(null, null, { syntheticDeep: deep })
        : { object: 'list', data: [], page: { next: null, hasMore: false, limit: 50 }, summary: traceSummary, syntheticDeep: deep };
      const limited = await send(args, reply);
      assert.equal(limited.code, 7); assert.equal(errorCode(limited), 'OUTPUT_MASK_LIMIT'); assert.match(limited.stderr, /--limit/u);
    }
    const expired = await send(['audit', 'list', '--cursor', 'STALE'], { error: { message: 'synthetic-gateway-message', code: 'CursorExpired' }, earliest: 'SYNTHETICEARLIEST' }, 410);
    assert.equal(expired.code, 6); assert.equal(errorCode(expired), 'CURSOR_EXPIRED');
    assert.doesNotMatch(expired.stderr, /SYNTHETICEARLIEST|synthetic-gateway-message/u); assert.match(expired.stderr, /without --cursor/u);
    // Existing commands keep their status mapping for the same reply.
    for (const args of [['api', 'GET', '/control/v1/events?cursor=STALE'], ['alerts', 'list']]) {
      const unchanged = await send(args, { error: { message: 'synthetic-gateway-message', code: 'CursorExpired' }, earliest: 'SYNTHETICEARLIEST' }, 410);
      assert.equal(unchanged.code, 7, unchanged.stderr); assert.equal(errorCode(unchanged), 'GATEWAY_UNAVAILABLE');
    }
    const missing = await send(['observability', 'calls', 'list'], { error: { message: 'not found', code: 'not_found' } }, 404);
    assert.equal(missing.code, 5); assert.equal(errorCode(missing), 'NOT_FOUND');
  });
});

// --- synthetic event streams ----------------------------------------------------

/** One event-stream server per test: `script` writes the reply; every request and connection close is recorded. */
async function sseServer(script: (response: ServerResponse, request: IncomingMessage) => Promise<void> | void) {
  const requests: { path: string; accept: string | undefined; authorization: string | undefined; cookie: string | undefined }[] = [];
  let closes = 0;
  const server = createServer((request, response) => {
    requests.push({ path: request.url ?? '', accept: request.headers.accept, authorization: request.headers.authorization, cookie: request.headers.cookie });
    response.on('close', () => { closes += 1; });
    void Promise.resolve(script(response, request)).catch(() => {});
  });
  return { ...await listen(server), requests, closes: () => closes };
}
const head = (response: ServerResponse) => { response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' }); response.flushHeaders(); };
const frame = (n: number, record: Body = eventRecord(n), id = `C${n}`) => `id: ${id}\ndata: ${JSON.stringify(record)}\n\n`;

describe('audit stream against synthetic event-stream servers', () => {
  let config: string;
  const servers: { close: () => Promise<void> }[] = [];
  const env = (origin: string) => ({ TOKEDEX_TOKEN: bearer, TOKEDEX_HOST: origin, HOME: config, XDG_CONFIG_HOME: config });
  async function serve(script: Parameters<typeof sseServer>[0]) {
    const server = await sseServer(script); servers.push(server); return server;
  }
  beforeAll(async () => { config = await mkdtemp(join(tmpdir(), 'cli-obs-sse-')); });
  afterAll(async () => { await Promise.all(servers.map((server) => server.close())); await rm(config, { recursive: true, force: true }); });

  it('parses CRLF, CR and LF framing, joins data lines, drops comments and never prints a partial frame', async () => {
    const server = await serve(async (response) => {
      head(response);
      const [first, second] = [JSON.stringify(eventRecord(1)), JSON.stringify(eventRecord(2))];
      const split = first.indexOf(',"eventVersion"');
      response.write(': heartbeat\r\n\r\nretry: 10\r\nevent: synthetic\r\n');
      response.write(`id: C1\r\ndata: ${first.slice(0, split)}\r`);
      await delay(30);
      response.write(`\ndata: ${first.slice(split)}\r\n\r\n`);
      await delay(30);
      response.write(`: heartbeat\rid: C2\rdata:${second}\r\r`);
      response.write(`id: C3\ndata: ${JSON.stringify(eventRecord(3))}\n`);
      await delay(30);
      response.end();
    });
    const result = await binary(['audit', 'stream'], env(server.origin));
    assert.equal(result.code, 7, result.stderr); assert.equal(errorCode(result), 'STREAM_CLOSED');
    assert.match(result.stderr, /--cursor/u); assert.doesNotMatch(result.stderr, /C2/u);
    assert.ok(result.stdout.endsWith('\n'));
    const lines = result.stdout.split('\n').slice(0, -1).map(streamed);
    assert.deepEqual(lines, [{ event: projectedEvent(1), cursor: 'C1' }, { event: projectedEvent(2), cursor: 'C2' }]);
    assert.doesNotMatch(result.stdout, /heartbeat|evt-synthetic-3/u);
    assert.deepEqual(server.requests, [{ path: '/control/v1/events/stream', accept: 'text/event-stream', authorization: `Bearer ${bearer}`, cookie: undefined }]);
  });

  it('sends the resume cursor and applies --json field selection per line, with or without --json', async () => {
    const server = await serve((response) => { head(response); response.write(frame(4) + frame(5)); });
    const plain = await binary(['audit', 'stream', '--cursor', '-dash_led', '--max-events', '2'], env(server.origin));
    assert.equal(plain.code, 0, plain.stderr);
    const selected = await binary(['audit', 'stream', '--max-events', '2', '--json=cursor'], env(server.origin));
    assert.equal(selected.code, 0, selected.stderr);
    assert.deepEqual(selected.stdout.split('\n').slice(0, -1).map(streamed), [{ cursor: 'C4' }, { cursor: 'C5' }]);
    const full = await binary(['audit', 'stream', '--max-events', '2', '--json'], env(server.origin));
    assert.equal(full.stdout, plain.stdout);
    assert.equal(server.requests[0]!.path, '/control/v1/events/stream?cursor=-dash_led');
  });

  it('masks every frame with its whole raw record and stops on a mask limit without printing that frame', async () => {
    const server = await serve((response) => {
      head(response);
      response.write(frame(8) + frame(9, leakingEvent(9)) + frame(10, eventRecord(10, { syntheticDeep: deep })) + frame(11));
    });
    const result = await binary(['audit', 'stream'], env(server.origin));
    assert.doesNotMatch(result.stdout + result.stderr, leaks);
    assert.equal(result.code, 7); assert.equal(errorCode(result), 'OUTPUT_MASK_LIMIT');
    const lines = result.stdout.split('\n').slice(0, -1).map(streamed);
    assert.deepEqual(lines.map((line) => line['cursor']), ['C8', 'C9']);
    assertMaskedEvent(lines[1]!['event'] as Body);
    assert.doesNotMatch(result.stdout, /evt-synthetic-1[01]/u);
  });

  it('stops with OUTPUT_MASK_LIMIT once the session tracks more token bodies than the secret-count limit, rather than forget one', async () => {
    // Synthetic v2 tokens in a field the projection drops: each frame's are learned, and tracked for the rest of the session.
    const token = (n: number) => formatAccessToken('ik', '01JD8X3K9QW8R5T2V7N4M6PABC',
      Array.from(createHash('sha512').update(`synthetic-stream-cap-${n}`).digest().subarray(0, 43), (byte) => BASE62_ALPHABET[byte % 62]).join(''));
    const issued = (from: number) => eventRecord(from, { data: { action: 'provider.create', unknownSyntheticField: Array.from({ length: 600 }, (_, n) => `issued ${token(from + n)}`) } });
    const server = await serve((response) => { head(response); response.write(frame(1, issued(1)) + frame(2, issued(1000)) + frame(3)); });
    const result = await binary(['audit', 'stream'], env(server.origin));
    assert.equal(result.code, 7, result.stderr); assert.equal(errorCode(result), 'OUTPUT_MASK_LIMIT');
    assert.deepEqual(result.stdout.split('\n').slice(0, -1).map((line) => streamed(line)['cursor']), ['C1']);
    // Each frame alone stays within the limit.
    const alone = await binary(['audit', 'stream', '--max-events', '1'], env((await serve((response) => { head(response); response.write(frame(2, issued(1000))); })).origin));
    assert.equal(alone.code, 0, alone.stderr);
  });

  it('refuses a frame whose cursor masking would change, a bad frame and an oversize frame, keeping earlier lines', async () => {
    for (const [tail, code] of [[frame(2, eventRecord(2), bearer), 'INVALID_RESPONSE'], [`data: ${JSON.stringify(eventRecord(2))}\n\n`, 'INVALID_RESPONSE'],
      ['id: C2\ndata: {not json\n\n', 'INVALID_RESPONSE'], [frame(2, { ...eventRecord(2), journalId: 7 }), 'INVALID_RESPONSE'],
      [`id: C2\ndata: ${'x'.repeat(1024 * 1024 + 16)}`, 'RESPONSE_TOO_LARGE']] as const) {
      const server = await serve((response) => { head(response); response.write(frame(1)); response.write(tail); });
      const result = await binary(['audit', 'stream'], env(server.origin));
      assert.equal(result.code, 7, result.stderr); assert.equal(errorCode(result), code);
      assert.deepEqual(result.stdout.split('\n').slice(0, -1).map((line) => streamed(line)['cursor']), ['C1']);
      assert.doesNotMatch(result.stdout + result.stderr, leaks);
      await eventually(() => server.closes() === 1);
    }
  });

  it('refuses a frame that is not strict UTF-8', async () => {
    const text = frame(2);
    const at = text.indexOf('evt-synthetic-2') + 'evt-synthetic-'.length;
    const server = await serve(async (response) => {
      head(response); response.write(frame(1)); await delay(50);
      response.end(Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from([0xff]), Buffer.from(text.slice(at))]));
    });
    const result = await binary(['audit', 'stream'], env(server.origin));
    assert.equal(result.code, 7, result.stderr); assert.equal(errorCode(result), 'INVALID_RESPONSE');
    assert.doesNotMatch(result.stdout, /evt-synthetic-2|C2/u);
  });

  /** One valid comment-padded frame of exactly `total` wire bytes, its blank-line terminator included. */
  const sized = (total: number, end: string) => {
    const body = `id: C1${end}data: ${JSON.stringify(eventRecord(1))}${end}`;
    return `:${'x'.repeat(total - 1 - 2 * end.length - Buffer.byteLength(body))}${end}${body}${end}`;
  };

  it('refuses a CRLF frame one byte over 1 MiB, also when its final CR and LF arrive apart', async () => {
    const over = sized(1024 * 1024 + 1, '\r\n');
    assert.equal(Buffer.byteLength(over), 1024 * 1024 + 1);
    for (const writes of [[over], [over.slice(0, -1), '\n']]) {
      const server = await serve(async (response) => {
        head(response);
        for (const [index, write] of writes.entries()) { if (index > 0) await delay(300); response.write(write); }
      });
      const result = await binary(['audit', 'stream', '--max-events', '1'], env(server.origin));
      assert.equal(result.code, 7, result.stderr); assert.equal(errorCode(result), 'RESPONSE_TOO_LARGE'); assert.equal(result.stdout, '');
      await eventually(() => server.closes() === 1);
    }
  });

  it('a blank line\'s LF counts toward the frame it ends, never the next one', async () => {
    const exact = sized(1024 * 1024, '\n');
    assert.equal(Buffer.byteLength(exact), 1024 * 1024);
    for (const writes of [[': heartbeat\r\n\r\n', exact], [': heartbeat\r\n\r', `\n${exact}`]]) {
      const server = await serve(async (response) => {
        head(response);
        for (const [index, write] of writes.entries()) { if (index > 0) await delay(300); response.write(write); }
      });
      const result = await binary(['audit', 'stream', '--max-events', '1'], env(server.origin));
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.stdout.split('\n').slice(0, -1).map((line) => streamed(line)['cursor']), ['C1']);
      await eventually(() => server.closes() === 1);
    }
  });


  it('maps a wrong content type, gateway failure, redirect and expired cursor before any line', async () => {
    const cases = [
      [(response: ServerResponse) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(eventRecord(1))); }, 7, 'INVALID_RESPONSE'],
      [(response: ServerResponse) => { response.writeHead(503); response.end(); }, 7, 'GATEWAY_UNAVAILABLE'],
      [(response: ServerResponse) => { response.writeHead(302, { location: 'http://127.0.0.1:9/elsewhere' }); response.end(); }, 7, 'REDIRECT_REFUSED'],
      [(response: ServerResponse) => { response.writeHead(410, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'synthetic-gateway-message', code: 'CursorExpired' }, earliest: 'SYNTHETICEARLIEST' })); }, 6, 'CURSOR_EXPIRED'],
    ] as const;
    for (const [script, exit, code] of cases) {
      const server = await serve(script);
      const result = await binary(['audit', 'stream', '--cursor', 'C1'], env(server.origin));
      assert.equal(result.code, exit, result.stderr); assert.equal(errorCode(result), code); assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /SYNTHETICEARLIEST|synthetic-gateway-message|elsewhere/u);
      assert.equal(server.requests.length, 1);
      // A stream is a read: a gateway failure never suggests an unknown write outcome.
      if (code === 'GATEWAY_UNAVAILABLE') {
        assert.match(result.stderr, /Check gateway availability or rate limits/u); assert.doesNotMatch(result.stderr, /write outcome may be unknown/u);
      }
    }
  });

  it('heartbeats keep a quiet stream open; silence past --idle-timeout stops it and closes the connection', async () => {
    const server = await serve(async (response) => {
      head(response);
      for (let beat = 0; beat < 6; beat++) { response.write(': heartbeat\n\n'); await delay(400); }
      response.write(frame(1));
    });
    const result = await binary(['audit', 'stream', '--idle-timeout', '1'], env(server.origin));
    assert.equal(result.code, 7, result.stderr); assert.equal(errorCode(result), 'STREAM_IDLE_TIMEOUT');
    assert.deepEqual(result.stdout.split('\n').slice(0, -1).map((line) => streamed(line)['cursor']), ['C1']);
    await eventually(() => server.closes() === 1);
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    it(`${signal} stops with exit 0, no partial line, and closes the connection`, async () => {
      const server = await serve((response) => { head(response); response.write(frame(1)); });
      const run = start(['audit', 'stream'], env(server.origin));
      await run.waitFor((lines) => lines.length === 1);
      run.child.kill(signal);
      const result = await run.done;
      assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
      assert.equal(result.stdout, `${result.stdout.split('\n')[0]!}\n`);
      await eventually(() => server.closes() === 1);
    });
  }





  /** The binary with stdout on `stdout`: a file descriptor, or a pipe this test never reads. */
  function raw(args: readonly string[], origin: string, stdout: number | 'pipe') {
    const child = spawn(process.execPath, [bin, ...args], { env: { PATH: process.env.PATH, ...env(origin) }, stdio: ['ignore', stdout, 'pipe'] });
    let stderr = '';
    child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const done = new Promise<Result>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => { resolve({ code, signal, stdout: '', stderr }); });
    });
    /** The result, or SIGKILL and a failure if it takes longer than `ms`. */
    const within = async (ms: number): Promise<Result> => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, ms);
      const result = await done;
      clearTimeout(timer);
      assert.notEqual(result.signal, 'SIGKILL', `still running after ${ms} ms`);
      return result;
    };
    return { child, within };
  }

  // Needs /dev/full, which Linux has and macOS lacks.
  it.skipIf(!existsSync('/dev/full'))('reports any stdout write failure other than a closed consumer', async () => {
    const server = await serve((response) => { head(response); response.write(frame(1) + frame(2)); });
    const full = openSync('/dev/full', 'w');
    try {
      const result = await raw(['audit', 'stream'], server.origin, full).within(8000);
      assert.equal(result.code, 1, result.stderr); assert.equal(errorCode(result), 'OUTPUT_WRITE_FAILED');
      assert.match(result.stderr, /--cursor/u); assert.doesNotMatch(result.stderr, /C1|C2|evt-synthetic/u);
    } finally { closeSync(full); }
    await eventually(() => server.closes() === 1);
  });

  it('reports a write failure on a read-only stdout, on any platform', async () => {
    const server = await serve((response) => { head(response); response.write(frame(1) + frame(2)); });
    const file = join(config, 'read-only-stdout');
    await writeFile(file, '');
    const readOnly = openSync(file, 'r');
    try {
      const result = await raw(['audit', 'stream'], server.origin, readOnly).within(8000);
      assert.equal(result.code, 1, result.stderr); assert.equal(errorCode(result), 'OUTPUT_WRITE_FAILED');
    } finally { closeSync(readOnly); await rm(file); }
    await eventually(() => server.closes() === 1);
  });

  it('the idle timeout wins over a chunk that arrives as it fires', async () => {
    // The preload fires the CLI's idle timer after a body chunk is read and before the read resumes.
    const preload = join(config, 'idle-race.mjs');
    await writeFile(preload, `const real = globalThis.setTimeout; let pending = null;
globalThis.setTimeout = function (fn, ms, ...rest) { if (ms === 7000) pending = fn; return real(fn, ms, ...rest); };
const read = ReadableStreamDefaultReader.prototype.read;
ReadableStreamDefaultReader.prototype.read = async function (...args) {
  const result = await read.apply(this, args);
  if (pending !== null && !result.done) { const fire = pending; pending = null; fire(); }
  return result;
};
`);
    const server = await serve((response) => { head(response); response.write(frame(1)); });
    try {
      const child = spawn(process.execPath, ['--import', preload, bin, 'audit', 'stream', '--max-events', '1', '--idle-timeout', '7'],
        { env: { PATH: process.env.PATH, ...env(server.origin) }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      const code = await new Promise<number | null>((resolve) => { child.on('close', resolve); });
      assert.equal(stdout, '');
      assert.equal(code, 7, stderr); assert.equal(errorCode({ code, signal: null, stdout, stderr }), 'STREAM_IDLE_TIMEOUT');
    } finally { await rm(preload); }
    await eventually(() => server.closes() === 1);
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    it(`${signal} stops promptly with exit 0 while a line waits for an unread stdout`, async () => {
      let blocked = false;
      const server = await serve(async (response) => {
        head(response);
        for (let n = 1; n < 100_000 && !response.destroyed; n++) {
          if (response.write(frame(n))) continue;
          blocked = true;
          await new Promise((resolve) => { response.once('drain', resolve); response.once('close', resolve); });
          blocked = false;
        }
      });
      const run = raw(['audit', 'stream'], server.origin, 'pipe');
      run.child.stdout!.pause();
      await eventually(() => blocked, 15_000);
      run.child.kill(signal);
      const result = await run.within(3000);
      assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null); assert.equal(result.stderr, '');
      await eventually(() => server.closes() === 1);
    });
  }

  it('SIGINT while connecting stops with exit 0 and closes the connection', async () => {
    const server = await serve(() => { /* never sends headers */ });
    const run = raw(['audit', 'stream'], server.origin, 'pipe');
    await eventually(() => server.requests.length === 1);
    run.child.kill('SIGINT');
    const result = await run.within(2000);
    assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null); assert.equal(result.stderr, '');
    await eventually(() => server.closes() === 1);
  });
});

// --- the assembled gateway ------------------------------------------------------
describe('audit stream counts a known bearer\'s body positions across the whole session, against an assembled loopback gateway', () => {
  let h: AccessHarness;
  let gateway: Awaited<ReturnType<typeof streamingGateway>>;
  let config: string;
  let reader = '';
  let body = '';
  // The most body positions a v2 token may show with 128 bits unseen, its CRC-32 checksum counted as known.
  const v2Limit = 43 - Math.ceil((128 + 32) / Math.log2(62));
  const stream = async (args: readonly string[]) => {
    const result = await start(['audit', 'stream', ...args], { TOKEDEX_TOKEN: reader, TOKEDEX_HOST: gateway.origin, HOME: config, XDG_CONFIG_HOME: config }).done;
    assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
    return result.stdout.split('\n').slice(0, -1).map(streamed);
  };
  // The gateway journals each binding set with the caller-chosen binding name as the event's resource id.
  const bind = async (name: string) => {
    const reply = await h.request(`/control/keys/${name}`, { method: 'PUT', headers: { ...MASTER_AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'synthetic-placeholder-value' }) });
    assert.equal(reply.status, 200, await reply.text());
  };
  const bindings = (lines: Body[]) => lines.map((line) => line['event'] as Body)
    .filter((event) => (event['resource'] as Body | null)?.['type'] === 'credential_binding')
    .map((event) => [event['eventType'], (event['resource'] as Body)['id']]);

  beforeAll(async () => {
    config = await mkdtemp(join(tmpdir(), 'cli-obs-exposure-'));
    h = await accessHarness({ dashboardAssets: { html: '<!doctype html>' } });
    gateway = await streamingGateway(h);
    reader = (await mintManagementKey(h, [{ permissions: ['audit.read'], scope: {} }])).token;
    body = /^tokedex_mk_[0-9A-HJKMNP-TV-Z]{26}_([0-9A-Za-z]{43})[0-9A-Za-z]{6}$/u.exec(reader)?.[1] ?? '';
    assert.equal(body.length, 43, 'a v2 management token');
  });
  afterAll(async () => {
    await gateway.close();
    await h.close();
    await rm(config, { recursive: true, force: true });
  });

  it('prints a frame within the limit, masks a later one past it, prints repeats of printed positions and never forgets masked ones', async () => {
    const [head, tail] = [body.slice(0, v2Limit), body.slice(43 - v2Limit)];
    // Seven-character pieces are shorter than the shortest counted fragment, so they print: a documented residual.
    const pieces = Array.from({ length: 6 }, (_, k) => body.slice(16 + k, 23 + k));
    const order = [head, tail, head, tail, ...pieces];
    for (const name of order) await bind(name);
    const events = (await h.journal()).length;
    const lines = await stream(['--max-events', String(events)]);
    assert.equal(lines.length, events);
    const shown = bindings(lines);
    const expected = order.map((name, index) => index % 2 === 1 && index < 4 ? maskedValue : name);
    assert.deepEqual(shown.map(([, id]) => id), expected.flatMap((id) => [id, id]));
    assert.deepEqual(shown.map(([type]) => type), order.flatMap(() => ['control.change.requested', 'control.change.completed']));
    // A new session starts with nothing printed: from just before the first tail event, the tail prints.
    const before = lines[lines.findIndex((line) => ((line['event'] as Body)['resource'] as Body | null)?.['id'] === maskedValue) - 1]!['cursor'] as string;
    assert.deepEqual(bindings(await stream([`--cursor=${before}`, '--max-events', '2'])).map(([, id]) => id), [tail, tail]);
  });
});


interface Received { method: string; path: string; authorization: string | undefined; cookie: string | undefined }

/**
 * The assembled gateway root on loopback. Reply bodies are piped chunk by
 * chunk as the harness produces them, and a client that disconnects cancels
 * the reply body, which is counted.
 */
async function streamingGateway(h: AccessHarness) {
  const received: Received[] = [];
  let cancelled = 0;
  const server = createServer((request, response) => {
    void (async () => {
      for await (const _chunk of request) { /* GET bodies are empty */ }
      received.push({ method: request.method ?? '', path: request.url ?? '', authorization: request.headers.authorization, cookie: request.headers.cookie });
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (name !== 'host' && typeof value === 'string') headers.set(name, value);
      const reply = await h.request(request.url ?? '/', { method: request.method ?? 'GET', headers });
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.flushHeaders();
      if (reply.body === null) { response.end(); return; }
      const reader = reply.body.getReader();
      let finished = false;
      response.on('close', () => { if (!finished) { cancelled += 1; void reader.cancel().catch(() => {}); } });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!response.write(value)) await new Promise((resolve) => { response.once('drain', resolve); response.once('close', resolve); });
      }
      finished = true;
      response.end();
    })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  return { ...await listen(server), received, cancelled: () => cancelled };
}

type StoredCalls = Parameters<AccessHarness['traces']['recordBatch']>[0];
const storedCall = {
  kind: 'provider_call', otelTraceId: null, endpoint: '/v1/chat/completions', agentName: 'synthetic-agent', projectId: null, projectName: null,
  provider: 'synthetic-provider', model: 'synthetic-model', status: 'ok', keyHash: null, keyLabel: null, endedAt: null, durationMs: 7, finishReason: 'stop',
  usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, costUsd: 0.25 },
  requestShape: null, toolCalls: 0, toolCallNames: [], tags: ['synthetic-tag'], error: null, captureText: false, requestJson: null, responseJson: null, events: [],
} as const;
const seeded: StoredCalls = [
  { ...storedCall, requestId: 'req-synthetic-plain', trajectoryId: 'trace-synthetic-plain', title: 'synthetic plain', startedAt: '2026-09-29T10:00:00.000Z' },
  { ...storedCall, requestId: 'req-synthetic-captured', trajectoryId: 'trace-synthetic-captured', title: 'synthetic captured', startedAt: '2026-09-29T11:00:00.000Z',
    status: 'error', error: { httpStatus: 429, code: 'synthetic_code', type: 'synthetic_type', retryable: true, message: 'synthetic-captured-error-text' },
    captureText: true, requestJson: '{"messages":[{"content":"synthetic-captured-prompt-text"}]}', responseJson: '{"output":"synthetic-captured-response-text"}',
    events: [{ at: '2026-09-29T11:00:00.500Z', stage: 'request', provider: 'synthetic-provider', model: 'synthetic-model', dataJson: '{"note":"synthetic-captured-event-text"}' }] },
];
/** A cursor naming another journal, in the gateway's cursor encoding with the empty filter set's fingerprint. */
function foreignCursor(): string {
  const filterHash = createHash('sha256').update(JSON.stringify(['', '', '', '', '', '', '', '', '', ''])).digest('hex').slice(0, 16);
  return Buffer.from(JSON.stringify({ v: 1, j: 'jrn-synthetic-foreign', s: 1, f: filterHash }), 'utf8').toString('base64url');
}

describe('traces, calls and control events through the binary against an assembled loopback gateway', () => {
  let h: AccessHarness;
  let gateway: Awaited<ReturnType<typeof streamingGateway>>;
  let config: string;
  const tokens = { reader: '', blind: '' };
  const as = (token: string, args: readonly string[]) => start([...args, '--json'], { TOKEDEX_TOKEN: token, TOKEDEX_HOST: gateway.origin, HOME: config, XDG_CONFIG_HOME: config });
  async function ok(args: readonly string[], path: string): Promise<Body> {
    const before = gateway.received.length;
    const result = await as(tokens.reader, args).done;
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(`${tokens.reader}|${tokens.blind}`, 'u'));
    assert.deepEqual(gateway.received.slice(before), [{ method: 'GET', path, authorization: `Bearer ${tokens.reader}`, cookie: undefined }]);
    return data(result);
  }
  const sequenceOf = (line: string) => (streamed(line)['event'] as Body)['sequence'] as number;
  const latest = async () => (await h.journal()).at(-1)!['sequence'] as number;

  beforeAll(async () => {
    config = await mkdtemp(join(tmpdir(), 'cli-obs-gateway-'));
    h = await accessHarness({ dashboardAssets: { html: '<!doctype html>' }, captureText: true });
    gateway = await streamingGateway(h);
    tokens.reader = (await mintManagementKey(h, [{ permissions: ['traces.read', 'usage.read', 'audit.read'], scope: {} }])).token;
    tokens.blind = (await mintManagementKey(h, [{ permissions: ['status.read'], scope: {} }])).token;
    await h.traces.recordBatch(seeded);
  });
  afterAll(async () => {
    await gateway.close();
    await h.close();
    await rm(config, { recursive: true, force: true });
  });



  it('lists and shows control events, pages them, and refuses a foreign cursor as expired', async () => {
    const first = await ok(['audit', 'list', '--limit', '2'], '/control/v1/events?limit=2');
    const events = first['events'] as Body[];
    assert.equal(events.length, 2); assert.equal(first['hasMore'], true);
    assert.ok((events[0]!['sequence'] as number) > (events[1]!['sequence'] as number));
    const cursor = String(first['nextCursor']);
    const second = await ok(['audit', 'list', '--limit', '2', `--cursor=${cursor}`], `/control/v1/events?limit=2&cursor=${cursor}`);
    assert.ok(((second['events'] as Body[])[0]!['sequence'] as number) < (events[1]!['sequence'] as number));
    const id = String(events[0]!['eventId']);
    const shown = await ok(['audit', 'show', '--id', id], `/control/v1/events/${id}`);
    assert.deepEqual(shown['event'], events[0]);
    const audit = await ok(['audit', 'list', '--action', 'management_key.create', '--limit', '1'], '/control/v1/events?action=management_key.create&limit=1');
    assert.deepEqual(((audit['events'] as Body[])[0]!['data'] as Body[]).find((entry) => entry['field'] === 'action'), { field: 'action', value: 'management_key.create' });
    const expired = await as(tokens.reader, ['audit', 'list', `--cursor=${foreignCursor()}`]).done;
    assert.equal(expired.code, 6, expired.stderr); assert.equal(errorCode(expired), 'CURSOR_EXPIRED');
  });

  it('refuses a reader without the permission (exit 4) and an unknown bearer (exit 3)', async () => {
    for (const args of [['observability', 'traces', 'list'], ['observability', 'calls', 'list'], ['audit', 'list'], ['audit', 'stream']]) {
      const forbidden = await as(tokens.blind, args).done;
      assert.equal(forbidden.code, 4, `${args.join(' ')}: ${forbidden.stderr}`); assert.equal(errorCode(forbidden), 'FORBIDDEN');
      const unknown = await as('synthetic-unknown-bearer', args).done;
      assert.equal(unknown.code, 3, `${args.join(' ')}: ${unknown.stderr}`); assert.equal(errorCode(unknown), 'AUTHENTICATION_FAILED');
    }
  });

  it('streams the backfill, then a change made while open, and resumes after the last printed cursor', async () => {
    const backfilled = await latest();
    const cancelledBefore = gateway.cancelled();
    const stream = as(tokens.reader, ['audit', 'stream']);
    await stream.waitFor((lines) => lines.some((line) => sequenceOf(line) === backfilled));
    assert.equal(gateway.received.at(-1)!.path, '/control/v1/events/stream');
    // A control write while the stream is open journals events the stream then follows.
    await mintManagementKey(h, [{ permissions: ['status.read'], scope: {} }]);
    const live = await stream.waitFor((lines) => lines.some((line) => sequenceOf(line) > backfilled &&
      ((streamed(line)['event'] as Body)['data'] as Body[]).some((entry) => entry['value'] === 'management_key.create')));
    stream.child.kill('SIGINT');
    const stopped = await stream.done;
    assert.equal(stopped.code, 0, stopped.stderr);
    await eventually(() => gateway.cancelled() === cancelledBefore + 1);
    const sequences = live.map(sequenceOf);
    assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));

    const last = streamed(live.at(-1)!)['cursor'] as string;
    const lastSequence = sequences.at(-1)!;
    await mintManagementKey(h, [{ permissions: ['status.read'], scope: {} }]);
    const resumed = await as(tokens.reader, ['audit', 'stream', `--cursor=${last}`, '--max-events', '2']).done;
    assert.equal(resumed.code, 0, resumed.stderr);
    const after = resumed.stdout.split('\n').slice(0, -1).map(sequenceOf);
    assert.equal(after.length, 2);
    assert.ok(after.every((sequence) => sequence > lastSequence), JSON.stringify({ after, lastSequence }));
    await eventually(() => gateway.cancelled() === cancelledBefore + 2);

    const expired = await as(tokens.reader, ['audit', 'stream', `--cursor=${foreignCursor()}`]).done;
    assert.equal(expired.code, 6, expired.stderr); assert.equal(errorCode(expired), 'CURSOR_EXPIRED'); assert.equal(expired.stdout, '');
  });

  // Last two in this suite: they add traces the earlier tests do not count.

});

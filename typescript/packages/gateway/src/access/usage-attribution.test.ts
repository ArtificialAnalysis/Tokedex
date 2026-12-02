// Usage attribution with user management on, end to end over the assembled
// standalone root.
//
// The write path: every `/v1` call is attributed to the inference key that
// authenticated it, and to nothing a caller sends; a refusal
// is attributed only when the refused key was identified. The read path: the
// attributed reports (group-bys, filters, series, calls, CSV, coverage and
// names), each held to the reader's reach span by span, with amounts shown
// as the workspaces `redactMoney` allows.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { AccessStore, StoredCall } from '@tokedex/ports';
import { mintAccessToken } from '../auth/access-token.js';
import { CALL_LIST_CSV_COLUMNS, USAGE_ROLLUP_CSV_COLUMNS } from '../dashboard/client.js';
import { requestSessionOf, sessionNamespaceOf } from '../observability/request-context.js';
import { servedModel } from './workspaces/workspaces.fixtures.js';
import {
  PROJECT_VIEWER,
  PROJECT_WORKSPACE,
  DEFAULT_WORKSPACE_ID,
  MASTER_AUTH,
  MASTER_TOKEN,
  MEMBER_USER,
  OTHER_MEMBER,
  T0,
  assignmentEntity,
  bearer,
  accessHarness,
  mintManagementKey,
  seedIdentity,
  signIn,
  workspaceEntity,
  type AccessHarness,
  accessModels,
} from './control-plane.fixtures.js';

/** A model outside a key's scope, which the gateway checks before it resolves anything. */
const OUT_OF_SCOPE = 'a-model-this-key-may-not-use';

/** A key of the project workspace, as the master key mints one. */
const PROJECT_KEY = { kind: 'service', workspaceId: PROJECT_WORKSPACE } as const;
/** A second project's workspace. */
const BRAVO = 'ws_01J9ZX0000000000000000CAB9';

type Body = Record<string, unknown>;

async function post(harness: AccessHarness, path: string, body: unknown): Promise<Body> {
  const response = await harness.request(path, { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify(body) });
  const parsed = (await response.json()) as Body;
  assert.ok(response.status === 200 || response.status === 201, `${path}: ${response.status} ${JSON.stringify(parsed)}`);
  return parsed;
}

async function mint(harness: AccessHarness, name: string, owner?: unknown): Promise<{ readonly id: string; readonly token: string }> {
  const body = await post(harness, '/control/v1/inference-keys', { name, allowedModels: [accessModels(harness.installed).model], ...(owner === undefined ? {} : { owner }) });
  return { id: String(body['id']), token: String(body['token']) };
}

/** A person's own key in `workspaceId`, minted from their own session. */
async function mintOwn(harness: AccessHarness, userId: `usr_${string}`, workspaceId: string, name: string): Promise<{ readonly id: string }> {
  const response = await harness.request('/control/v1/inference-keys', {
    method: 'POST',
    headers: await signIn(harness, userId),
    body: JSON.stringify({ name, allowedModels: [accessModels(harness.installed).model], owner: { kind: 'personal', userId, workspaceId } }),
  });
  const body = (await response.json()) as Body;
  assert.equal(response.status, 201, JSON.stringify(body));
  return { id: String(body['id']) };
}

async function read(harness: AccessHarness, path: string, headers: Record<string, string> = MASTER_AUTH): Promise<{ readonly status: number; readonly body: Body }> {
  const response = await harness.request(path, { headers });
  return { status: response.status, body: (await response.json()) as Body };
}

function rows(body: Body): readonly Body[] {
  return body['data'] as Body[];
}

function infer(harness: AccessHarness, token: string, model: string, headers: Record<string, string> = {}): Promise<Response> {
  return harness.request('/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
}

function attributionOf(row: Body): Body {
  return { keyId: row['keyId'], userId: row['userId'], workspaceId: row['workspaceId'], principalKind: row['principalKind'] };
}

/**
 * The default people and the project workspace, with its viewer; a second
 * project, Bravo; and a developer in each: Mo in the first, Noor in Bravo.
 */
async function seedProjects(store: AccessStore): Promise<void> {
  await seedIdentity(store, { projectViewer: true });
  await store.commit(randomUUID(), [
    { op: 'put_entity', entity: workspaceEntity(BRAVO, 'Bravo'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA07', MEMBER_USER, 'workspace_developer', { workspaceId: PROJECT_WORKSPACE }), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA08', OTHER_MEMBER, 'workspace_developer', { workspaceId: BRAVO }), expectedRevision: null },
  ]);
}

describe('usage attribution: the write path', () => {
  let harness: AccessHarness;

  beforeAll(async () => {
    harness = await accessHarness({ record: true });
  });

  afterAll(async () => {
    await harness.close();
  });


  it('attributes a refusal to the key it identified, and never to one it could not', async () => {
    const disabled = await mint(harness, 'disabled');
    await post(harness, `/control/v1/inference-keys/${disabled.id}/disable`, {});
    const scoped = await mint(harness, 'scoped', PROJECT_KEY);
    const disabledRefusal = await infer(harness, disabled.token, accessModels(harness.installed).model, { 'x-tokedex-trajectory-id': 'refused-disabled' });
    assert.equal(disabledRefusal.status, 403);
    assert.equal((await infer(harness, scoped.token, OUT_OF_SCOPE, { 'x-tokedex-trajectory-id': 'refused-model' })).status, 403);
    const stranger = mintAccessToken('ik', T0).token;
    const unknownRefusal = await infer(harness, stranger, accessModels(harness.installed).model, { 'x-tokedex-trajectory-id': 'refused-unknown', 'x-tokedex-key-id': scoped.id });
    assert.equal(unknownRefusal.status, 401);
    harness.flushTraces();

    const outcomes = rows((await read(harness, '/observability/v1/calls?kind=gateway_request_outcome')).body);
    const byTrajectory = new Map(outcomes.map((row) => [row['trajectoryId'], row]));
    // A call refused while it authenticated names no trace: it is filed under the id its response returns.
    assert.deepEqual(['refused-disabled', 'refused-unknown'].filter((trajectoryId) => byTrajectory.has(trajectoryId)), []);
    const disabledRow = byTrajectory.get(disabledRefusal.headers.get('x-tokedex-request-id'));
    // A key minted for no one lands in the Default workspace.
    assert.deepEqual(attributionOf(disabledRow!), { keyId: disabled.id, userId: null, workspaceId: DEFAULT_WORKSPACE_ID, principalKind: 'none' });
    assert.deepEqual(disabledRow!['error'], { httpStatus: 403, code: 'permission_denied', type: 'compiled_gateway', retryable: false });
    assert.deepEqual(attributionOf(byTrajectory.get(sessionOf(scoped.id, 'refused-model'))!), { keyId: scoped.id, userId: null, workspaceId: PROJECT_WORKSPACE, principalKind: 'service' });
    // A secret that matched no key identifies nobody, whatever its headers say.
    const unknown = byTrajectory.get(unknownRefusal.headers.get('x-tokedex-request-id'));
    assert.deepEqual(attributionOf(unknown!), { keyId: null, userId: null, workspaceId: null, principalKind: null });
  });

  it('attributes a budget refusal to the key it refused, with the limit\'s own status and code', async () => {
    // A dollar a token: the upstream's one token in and one out cost $2, past the $1 budget.
    await post(harness, '/control/v1/pricing/overrides', { provider: servedModel(harness.installed).provider, model: servedModel(harness.installed).upstream, price: { input: '1000000', output: '1000000' } });
    const budgeted = await mint(harness, 'budgeted', PROJECT_KEY);
    await post(harness, '/control/v1/budgets', { target: { kind: 'key', id: budgeted.id }, window: 'day', limit: '1' });
    assert.equal((await infer(harness, budgeted.token, accessModels(harness.installed).model, { 'x-tokedex-trajectory-id': 'budget-spent' })).status, 200);
    assert.equal((await infer(harness, budgeted.token, accessModels(harness.installed).model, { 'x-tokedex-trajectory-id': 'budget-refused' })).status, 402);
    harness.flushTraces();

    const outcomes = rows((await read(harness, '/observability/v1/calls?kind=gateway_request_outcome')).body);
    const refused = outcomes.find((row) => row['trajectoryId'] === sessionOf(budgeted.id, 'budget-refused'));
    assert.deepEqual(attributionOf(refused!), { keyId: budgeted.id, userId: null, workspaceId: PROJECT_WORKSPACE, principalKind: 'service' });
    assert.deepEqual(refused!['error'], { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false });
  });
});

/** The session a project key's request naming `trajectory` is filed under. */
function sessionOf(keyId: string, trajectory: string): string {
  return requestSessionOf((name) => (name === 'x-tokedex-trajectory-id' ? trajectory : undefined), sessionNamespaceOf({ keyId, workspaceId: PROJECT_WORKSPACE, principalKind: 'service' }, undefined))!.id;
}

// ── Reports ──────────────────────────────────────────────────────────────────

const NO_USAGE: StoredCall['usage'] = { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null, reasoningOutputTokens: null, costUsd: null };

function usage(costUsd: number | null): StoredCall['usage'] {
  return { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, costUsd };
}

function span(fields: Partial<StoredCall> & Pick<StoredCall, 'requestId' | 'trajectoryId' | 'startedAt'>): StoredCall {
  return {
    kind: 'provider_call', otelTraceId: null, title: 'agent', endpoint: 'chat_completions', agentName: 'agent', projectId: null, projectName: null,
    provider: 'openai', model: 'gpt-4o-mini', status: 'ok', keyHash: null, keyLabel: null, endedAt: fields.startedAt, durationMs: 10, finishReason: 'stop',
    usage: usage(0), requestShape: null, toolCalls: 0, toolCallNames: [], tags: [], error: null, captureText: false, requestJson: null, responseJson: null, events: [],
    ...fields,
  };
}

function refusal(fields: Partial<StoredCall> & Pick<StoredCall, 'requestId' | 'trajectoryId' | 'startedAt'>): StoredCall {
  return span({
    kind: 'gateway_request_outcome', title: 'Gateway request rejected', agentName: null, provider: null, model: null, status: 'error', finishReason: null, usage: NO_USAGE,
    error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false, message: null },
    ...fields,
  });
}

const AT = (time: string) => `2026-09-29T${time}.000Z`;

/** Every `costUsd` a response carries, at any depth. */
function amounts(value: unknown, into: number[] = []): number[] {
  if (Array.isArray(value)) for (const entry of value) amounts(entry, into);
  else if (value !== null && typeof value === 'object') {
    for (const [field, entry] of Object.entries(value)) {
      if (field === 'costUsd' && typeof entry === 'number') into.push(entry);
      else amounts(entry, into);
    }
  }
  return into;
}

function near(actual: unknown, expected: number): boolean {
  return typeof actual === 'number' && Math.abs(actual - expected) < 1e-9;
}

describe('usage attribution: sessions', () => {
  let harness: AccessHarness;
  let keyA: { readonly id: string };
  let keyB: { readonly id: string };

  beforeAll(async () => {
    harness = await accessHarness({ seed: seedProjects });
    keyA = await mintOwn(harness, MEMBER_USER, PROJECT_WORKSPACE, 'alpha key');
    keyB = await mintOwn(harness, OTHER_MEMBER, BRAVO, 'bravo key');
    const a = { keyId: keyA.id, userId: MEMBER_USER, workspaceId: PROJECT_WORKSPACE, principalKind: 'personal' as const };
    const b = { keyId: keyB.id, userId: OTHER_MEMBER, workspaceId: BRAVO, principalKind: 'personal' as const };
    // Both keys' Claude Code sessions carry the same client id, and are two sessions.
    const claude = (keyId: string) => ({ trajectoryId: requestSessionOf((name) => (name === 'x-claude-code-session-id' ? 'cc-1' : undefined), keyId)!.id, sessionSource: 'claude-code', clientTrajectoryId: 'cc-1' });
    await harness.traces.recordBatch([
      span({ ...a, ...claude(keyA.id), requestId: 'a1', startedAt: AT('10:00:00'), usage: usage(0.4) }),
      span({ ...a, ...claude(keyA.id), requestId: 'a2', startedAt: AT('10:01:00'), usage: usage(0.6) }),
      span({ ...b, ...claude(keyB.id), requestId: 'b1', startedAt: AT('10:02:00'), usage: usage(1.6) }),
      span({ ...a, requestId: 'a3', trajectoryId: 'ungrouped', startedAt: AT('10:03:00'), usage: usage(0.1) }),
    ]);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('lists a member only its own sessions, each with its own totals, and finds one by the id its client gave it', async () => {
    const member = await signIn(harness, MEMBER_USER);
    const list = await read(harness, '/observability/v1/traces', member);
    assert.equal(list.status, 200);
    const sessions = rows(list.body);
    assert.deepEqual(sessions.map((trace) => [trace['sessionSource'], trace['clientTrajectoryId'], trace['callCount']]), [['claude-code', 'cc-1', 2]]);
    assert.equal(JSON.stringify(list.body).includes(keyB.id), false);
    const found = rows((await read(harness, '/observability/v1/traces?search=cc-1', member)).body);
    assert.deepEqual(found.map((trace) => trace['id']), [sessions[0]!['id']]);
  });


  it('lists the master key every session, and a session filter keeps only grouped ones', async () => {
    const all = rows((await read(harness, '/observability/v1/traces')).body);
    assert.equal(all.length, 3);
    const grouped = rows((await read(harness, '/observability/v1/traces?sessions=sourced')).body);
    assert.deepEqual(grouped.map((trace) => trace['clientTrajectoryId']), ['cc-1', 'cc-1']);
    assert.equal((await harness.request('/observability/v1/traces?sessions=nonsense', { headers: MASTER_AUTH })).status, 400);
  });

  it('finds one call by the request id its response returned, for its owner only', async () => {
    const member = await signIn(harness, MEMBER_USER);
    assert.deepEqual(rows((await read(harness, '/observability/v1/calls?requestId=a2', member)).body).map((row) => row['id']), ['a2']);
    assert.deepEqual(rows((await read(harness, '/observability/v1/calls?requestId=b1', member)).body), []);
    assert.deepEqual(rows((await read(harness, '/observability/v1/calls?requestId=a', member)).body), [], 'an exact match, never a prefix');
  });

  it('lets an install-wide trace reader without usage.read list calls and find one by its request id', async () => {
    const traces = await mintManagementKey(harness, [{ permissions: ['traces.read'], scope: {} }]);
    const list = await read(harness, '/observability/v1/calls', bearer(traces.token));
    assert.equal(list.status, 200);
    assert.deepEqual(rows(list.body).map((row) => row['id']).sort(), ['a1', 'a2', 'a3', 'b1']);
    assert.deepEqual(rows((await read(harness, '/observability/v1/calls?requestId=b1', bearer(traces.token))).body).map((row) => row['id']), ['b1']);
  });


  it('never lists a member a session another person\'s call later joined, as an older gateway still running can file one', async () => {
    const id = requestSessionOf((name) => (name === 'x-claude-code-session-id' ? 'late-collision' : undefined), keyA.id)!.id;
    await harness.traces.recordBatch([span({ keyId: keyA.id, userId: MEMBER_USER, workspaceId: PROJECT_WORKSPACE, principalKind: 'personal', requestId: 'a-late', trajectoryId: id, sessionSource: 'claude-code', clientTrajectoryId: 'late-collision', startedAt: AT('12:00:00') })]);
    const member = await signIn(harness, MEMBER_USER);
    assert.equal(rows((await read(harness, '/observability/v1/traces?search=late-collision', member)).body).length, 1);
    // An older gateway takes a raw trajectory id, so Bob can name Alice's session.
    await harness.traces.recordBatch([span({ keyId: keyB.id, userId: OTHER_MEMBER, workspaceId: BRAVO, principalKind: 'personal', requestId: 'b-late', trajectoryId: id, projectName: 'BOB_LATE_PRIVATE', startedAt: AT('12:01:00'), usage: usage(42) })]);
    const listed = await read(harness, '/observability/v1/traces?search=late-collision', member);
    assert.deepEqual(rows(listed.body), [], 'a session holding another person\'s call is an install-wide read');
    assert.equal(JSON.stringify((await read(harness, '/observability/v1/traces', member)).body).includes('BOB_LATE_PRIVATE'), false);
    const detail = (await read(harness, `/observability/v1/traces/${encodeURIComponent(id)}`, member)).body;
    assert.deepEqual([detail['callCount'], 'clientTrajectoryId' in detail], [1, false], 'the detail shows the member\'s call alone, without the session\'s metadata');
    assert.deepEqual(rows((await read(harness, '/observability/v1/calls?requestId=a-late', member)).body).map((row) => row['id']), ['a-late']);
  });


});

const CAUSE = { causeClass: 'TypeError', check: 'replay:assertVisibleTurn', fingerprint: '0123456789abcdef' } as const;

describe('usage attribution: reports', () => {
  let harness: AccessHarness;
  let keyA: { readonly id: string };
  let keyB: { readonly id: string };

  beforeAll(async () => {
    harness = await accessHarness({ seed: seedProjects });
    keyA = await mintOwn(harness, MEMBER_USER, PROJECT_WORKSPACE, 'alpha key');
    keyB = await mintOwn(harness, OTHER_MEMBER, BRAVO, 'bravo key');
    const a = { keyId: keyA.id, userId: MEMBER_USER, workspaceId: PROJECT_WORKSPACE, principalKind: 'personal' as const };
    const b = { keyId: keyB.id, userId: OTHER_MEMBER, workspaceId: BRAVO, principalKind: 'personal' as const };
    await harness.traces.recordBatch([
      // Before user management: a legacy key's label, no attribution.
      span({ requestId: 'u1', trajectoryId: 'before', startedAt: AT('09:00:00'), keyLabel: 'virtual key abc123', usage: usage(3.2) }),
      // Two principals share one trajectory id, which the caller chooses.
      span({ ...a, requestId: 'a1', trajectoryId: 'shared', startedAt: AT('10:05:00'), agentName: '=cmd|calc', usage: usage(0.4),
        events: [{ at: AT('10:05:00'), stage: 'completion', provider: 'openai', model: 'gpt-4o-mini', dataJson: null }] }),
      span({ ...b, requestId: 'b1', trajectoryId: 'shared', startedAt: AT('10:10:00'), agentName: 'bravo agent', usage: usage(1.6),
        events: [{ at: AT('10:10:00'), stage: 'completion', provider: 'openai', model: 'gpt-4o-mini', dataJson: null }] }),
      span({ ...a, requestId: 'a2', trajectoryId: 'alpha-only', startedAt: AT('10:20:00'), status: 'error', finishReason: null, usage: usage(0.8),
        error: { httpStatus: 500, code: 'internal_error', type: 'server_error', retryable: true, message: 'boom', ...CAUSE } }),
      refusal({ ...a, requestId: 'r1', trajectoryId: 'shared', startedAt: AT('10:30:00') }),
      span({ ...b, requestId: 'b2', trajectoryId: 'bravo-only', startedAt: AT('11:15:00'), model: 'gpt-4o', usage: usage(1.6) }),
      // Priced by nobody: tokens, no cost.
      span({ ...a, requestId: 'a3', trajectoryId: 'alpha-only', startedAt: AT('11:40:00'), usage: usage(null) }),
    ]);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('groups usage by person, workspace and key id, with coverage, and names what it groups as it is called now', async () => {
    const byUser = await read(harness, '/observability/v1/usage?groupBy=user');
    assert.equal(byUser.status, 200);
    assert.equal(byUser.body['money'], 'raw');
    assert.deepEqual(rows(byUser.body).map((row) => [row['name'], row['calls']]), [[MEMBER_USER, 3], [OTHER_MEMBER, 2], ['__unattributed__', 1]]);
    assert.deepEqual(rows(byUser.body)[0]!['coverage'], { calls: 3, usageReported: 3, costReported: 2, errored: 1 });
    assert.deepEqual((byUser.body['summary'] as Body)['coverage'], { calls: 6, usageReported: 6, costReported: 5, errored: 1 });
    assert.deepEqual((byUser.body['directory'] as Body)['users'], { [MEMBER_USER]: { name: 'Mo', state: 'active' }, [OTHER_MEMBER]: { name: 'Noor', state: 'active' } });

    const byWorkspace = await read(harness, '/observability/v1/usage?groupBy=workspace');
    assert.deepEqual(rows(byWorkspace.body).map((row) => row['name']), [PROJECT_WORKSPACE, BRAVO, '__unattributed__']);
    assert.deepEqual((byWorkspace.body['directory'] as Body)['workspaces'], { [PROJECT_WORKSPACE]: { name: 'Project', state: 'active' }, [BRAVO]: { name: 'Bravo', state: 'active' } });

    await harness.request(`/control/v1/inference-keys/${keyA.id}`, { method: 'PATCH', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ name: 'alpha, renamed' }) });
    await post(harness, `/control/v1/inference-keys/${keyB.id}/revoke`, {});
    const byKey = await read(harness, '/observability/v1/usage?groupBy=key');
    assert.deepEqual(rows(byKey.body).map((row) => row['name']), [keyA.id, keyB.id, 'virtual key abc123']);
    assert.deepEqual((byKey.body['directory'] as Body)['keys'], {
      [keyA.id]: { name: 'alpha, renamed', state: 'active' },
      [keyB.id]: { name: 'bravo key', state: 'revoked' },
    }, 'names are read now, and a legacy label is never looked up');

    const filtered = async (query: string) => rows((await read(harness, `/observability/v1/usage?groupBy=model&${query}`)).body).map((row) => [row['name'], row['calls']]);
    assert.deepEqual(await filtered(`keyId=${keyB.id}`), [['gpt-4o', 1], ['gpt-4o-mini', 1]]);
    assert.deepEqual(await filtered(`userId=${MEMBER_USER}`), [['gpt-4o-mini', 3]]);
    assert.deepEqual(await filtered(`workspaceId=${BRAVO}`), [['gpt-4o', 1], ['gpt-4o-mini', 1]]);
  });


  it('lists calls newest first behind a cursor, never with an error message', async () => {
    const first = await read(harness, '/observability/v1/calls?limit=2');
    assert.deepEqual(rows(first.body).map((row) => row['id']), ['a3', 'b2']);
    const next = (first.body['page'] as Body)['next'] as string;
    const second = await read(harness, `/observability/v1/calls?limit=10&cursor=${encodeURIComponent(next)}`);
    assert.deepEqual(rows(second.body).map((row) => row['id']), ['r1', 'a2', 'b1', 'a1', 'u1']);
    const errored = rows(second.body).find((row) => row['id'] === 'a2')!;
    assert.deepEqual(errored['error'], { httpStatus: 500, code: 'internal_error', type: 'server_error', retryable: true, ...CAUSE });
    // Where it was thrown names gateway source: the key's own member reads the error without it.
    const member = await signIn(harness, MEMBER_USER);
    const own = rows((await read(harness, '/observability/v1/calls?limit=50', member)).body).find((row) => row['id'] === 'a2')!;
    assert.deepEqual(own['error'], { httpStatus: 500, code: 'internal_error', type: 'server_error', retryable: true });
    const detail = (await read(harness, '/observability/v1/traces/alpha-only', member)).body;
    assert.deepEqual((detail['calls'] as Body[])[0]?.['error'], { httpStatus: 500, code: 'internal_error', type: 'server_error', retryable: true });
    assert.equal((await harness.request(`/observability/v1/calls?keyId=${keyA.id}&cursor=${encodeURIComponent(next)}`, { headers: MASTER_AUTH })).status, 400, 'a cursor is bound to its filters');
  });

  it('exports CSV from the server: a named, uncached download whose cells cannot run as formulas', async () => {
    const response = await harness.request(`/observability/v1/usage?groupBy=agent&since=${AT('00:00:00')}&format=csv`, { headers: MASTER_AUTH });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="usage-agent-2026-09-29.csv"');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const lines = (await response.text()).split('\n');
    assert.equal(lines[0], USAGE_ROLLUP_CSV_COLUMNS.join(','));
    assert.ok(lines.some((line) => line.startsWith(`"'=cmd|calc",`)), 'a formula leader is neutralised');

    const calls = await harness.request('/observability/v1/calls?format=csv&limit=2', { headers: MASTER_AUTH });
    assert.equal(calls.headers.get('content-disposition'), 'attachment; filename="calls-all.csv"');
    assert.ok(calls.headers.get('x-tokedex-next-cursor'), 'an export past its bound says where the rest begins');
    assert.equal((await calls.text()).split('\n')[0], CALL_LIST_CSV_COLUMNS.join(','));
    // A caller never names the file: a window is read as an instant, named by its UTC day.
    const injected = await harness.request(`/observability/v1/usage?groupBy=agent&since=${encodeURIComponent('x"; filename="evil.sh')}&format=csv`, { headers: MASTER_AUTH });
    assert.equal(injected.status, 400);
    assert.equal(injected.headers.get('content-disposition'), null);
    const offset = await harness.request(`/observability/v1/usage?groupBy=agent&since=${encodeURIComponent('2026-09-29T02:00:00+05:00')}&format=csv`, { headers: MASTER_AUTH });
    assert.equal(offset.headers.get('content-disposition'), 'attachment; filename="usage-agent-2026-09-28.csv"');
    assert.equal((await harness.request('/observability/v1/usage?groupBy=agent&format=xml', { headers: MASTER_AUTH })).status, 400);
  });

  it('viewer-reads-cost: a workspace viewer reads its own workspace\'s cost as it is, and none of another\'s', async () => {
    const viewer = await signIn(harness, PROJECT_VIEWER);
    // Costs of Bravo's and the unattributed spans, and of every sum that takes them in; none may reach the viewer.
    const foreign = [1.6, 3.2, 2.0, 2.8, 4.4, 4.8, 7.6];
    const reads = [
      '/observability/v1/usage?groupBy=key',
      '/observability/v1/usage?groupBy=model',
      '/observability/v1/usage?groupBy=user',
      `/observability/v1/usage/series?interval=hour&since=${AT('09:00:00')}&until=${AT('12:00:00')}&groupBy=key&rankBy=costUsd`,
      '/observability/v1/calls',
      '/observability/v1/traces/shared',
      '/observability/v1/traces/alpha-only',
    ];
    for (const path of reads) {
      const { status, body } = await read(harness, path, viewer);
      assert.equal(status, 200, `${path}: ${JSON.stringify(body)}`);
      assert.equal(body['money'], 'raw', path);
      const shown = amounts(body);
      assert.ok(shown.length > 0, `${path} shows amounts`);
      for (const amount of shown) assert.ok(!foreign.some((cost) => near(amount, cost)), `${path} shows another workspace's cost ${amount}`);
    }
    // 0.4 and 0.8, as they cost.
    const byKey = await read(harness, '/observability/v1/usage?groupBy=key', viewer);
    assert.deepEqual(rows(byKey.body).map((row) => row['name']), [keyA.id]);
    assert.ok(near(rows(byKey.body)[0]!['costUsd'], 1.2));
    const calls = rows((await read(harness, '/observability/v1/calls', viewer)).body);
    assert.deepEqual(calls.map((row) => row['id']), ['a3', 'r1', 'a2', 'a1']);
    assert.ok(near(calls.find((row) => row['id'] === 'a1')!['costUsd'], 0.4));
    for (const path of ['/observability/v1/usage?groupBy=key&format=csv', '/observability/v1/calls?format=csv']) {
      const csv = await (await harness.request(path, { headers: viewer })).text();
      assert.equal(csv.split(/[,\n]/).includes('1.6'), false, `${path} carries Bravo's cost`);
    }
  });


  it('shows a scoped reader only its own spans, even in a trajectory it shares with another principal', async () => {
    const viewer = await signIn(harness, PROJECT_VIEWER);
    const shared = await read(harness, '/observability/v1/traces/shared', viewer);
    assert.equal(shared.status, 200);
    assert.deepEqual((shared.body['calls'] as Body[]).map((call) => call['id']), ['a1', 'r1']);
    assert.deepEqual((shared.body['events'] as Body[]).map((event) => event['requestId']), ['a1']);
    assert.deepEqual([shared.body['callCount'], shared.body['errors'], shared.body['title'], shared.body['captureText']], [2, 1, '=cmd|calc', false]);
    assert.ok(near(shared.body['costUsd'], 0.4), 'the totals are recomputed from its own spans');
    assert.equal(JSON.stringify(shared.body).includes('bravo'), false, 'nothing of the other principal\'s span');

    // A trace of none of its spans is the 404 an unknown trace gets.
    const theirs = await harness.request('/observability/v1/traces/bravo-only', { headers: viewer });
    const unknown = await harness.request('/observability/v1/traces/bravo-only-not-a-trace', { headers: viewer });
    assert.deepEqual([theirs.status, unknown.status], [404, 404]);
    assert.deepEqual(await theirs.json(), { error: { message: 'no trace with id "bravo-only"', type: 'invalid_request_error', code: 'NotFound' } });

    // A scoped reader lists only sessions the gateway grouped by one key; a
    // trajectory two principals share, or one from before sessions, is not one.
    const list = await read(harness, '/observability/v1/traces', viewer);
    assert.deepEqual([list.status, rows(list.body)], [200, []]);
    // A filter outside the reach reads as no calls, not as a refusal.
    const outside = await read(harness, `/observability/v1/calls?keyId=${keyB.id}`, viewer);
    assert.deepEqual([outside.status, rows(outside.body)], [200, []]);
  });

  it('reads a conjunctive scope as disjoint pieces, counting no call twice, and refuses one too fine to answer', async () => {
    const summaryCalls = async (token: string) => ((await read(harness, '/observability/v1/usage?groupBy=key', bearer(token))).body['summary'] as Body)['calls'];
    const byWorkspace = await mintManagementKey(harness, [{ permissions: ['usage.read'], scope: { workspaceIds: [BRAVO] } }]);
    assert.deepEqual(rows((await read(harness, '/observability/v1/usage?groupBy=key', bearer(byWorkspace.token))).body).map((row) => row['name']), [keyB.id]);

    // Mo's calls in either workspace: two (workspace, person) cells.
    const cells = await mintManagementKey(harness, [{ permissions: ['usage.read'], scope: { workspaceIds: [PROJECT_WORKSPACE, BRAVO], userIds: [MEMBER_USER] } }]);
    assert.equal(await summaryCalls(cells.token), 3);
    // A person anywhere, beside a cell of another person: every call once.
    const mixed = await mintManagementKey(harness, [
      { permissions: ['usage.read'], scope: { userIds: [OTHER_MEMBER] } },
      { permissions: ['usage.read'], scope: { workspaceIds: [PROJECT_WORKSPACE, BRAVO], userIds: [MEMBER_USER, OTHER_MEMBER] } },
    ]);
    assert.equal(await summaryCalls(mixed.token), 5);
    const mixedCalls = rows((await read(harness, '/observability/v1/calls', bearer(mixed.token))).body).map((row) => row['id']);
    assert.deepEqual(mixedCalls, ['a3', 'b2', 'r1', 'a2', 'b1', 'a1']);

    const wide = await mintManagementKey(harness, [{
      permissions: ['usage.read'],
      scope: {
        workspaceIds: Array.from({ length: 9 }, (_, index) => `ws_01J9ZX00000000000000000W0${index + 1}`),
        userIds: Array.from({ length: 8 }, (_, index) => `usr_01J9ZX00000000000000000S0${index + 1}`),
      },
    }]);
    assert.equal((await harness.request('/observability/v1/usage?groupBy=key', { headers: bearer(wide.token) })).status, 403);
  });

});

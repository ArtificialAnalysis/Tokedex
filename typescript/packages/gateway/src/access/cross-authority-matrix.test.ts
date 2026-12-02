// The negative cross-authority matrix: every credential against every
// plane, over the assembled standalone root.
//
// Each plane accepts exactly its own authority: `/v1`
// inference keys, `/control` and
// `/observability` management principals (the master key, management keys and
// sessions), the ingest route its write-only token, and `/auth/v1/config` and
// the leak report nobody in particular. Everything else is refused, and the
// refusals themselves are held to their rules: on `/v1` one byte-identical
// 401 per route before a secret matches (the master key's own words aside),
// and after it only the key's own state as a 403; on the control plane an
// inference key's prefix earns a hint, and everything else one 401. Every cell is a real request; the table is
// the specification.
//
// Columns: A `POST /v1/chat/completions` (with the `x-api-key` and
// `x-goog-api-key` carriers too), B `GET /v1/models`, C the operator inventory
// (`GET /v1/compiled/groups`), D `GET /control/status`,
// E `POST /control/v1/inference-keys`, F `GET /control/v1/events`,
// G `GET /observability/v1/usage`, H `POST /observability/v1/traces` (ingest),
// I `GET /auth/v1/config`, and beside them M `GET /control/v1/me` and
// L `POST /v1/keys/report-compromised`.
//
// A `tokedex_vk_` key seeded in the store configuration is no inference key
// here: store mode reads only access records, so it is refused as any stranger.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { mintAccessToken, mintAccessTokenFor } from '../auth/access-token.js';
import { OPERATOR_INVENTORY_REFUSAL } from '../auth/access-types.js';
import { MASTER_KEY_ON_V1_REFUSAL } from '../auth/authenticate.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { INFERENCE_KEY_ON_CONTROL, INVALID_CONTROL_CREDENTIAL } from './control-gate.js';
import {
  ADMIN_USER,
  ENV,
  INGEST_TOKEN,
  MASTER_TOKEN,
  ORIGIN,
  T0,
  bearer,
  accessHarness,
  signIn,
  type AccessHarness,
  type UpstreamLog,
  workspaceEntity,
  accessModels,
} from './control-plane.fixtures.js';

const HOUR = 3_600_000;
const PAUSED_WORKSPACE = 'ws_01J9ZX0000000000000000CAB2';

// ── Columns ──────────────────────────────────────────────────────────────────

type Column = 'A' | 'A_x' | 'A_goog' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'M' | 'L';

const DATA_COLUMNS: ReadonlySet<Column> = new Set(['A', 'A_x', 'A_goog', 'B', 'C']);

interface ColumnSpec {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: unknown;
  /** The header a bearer credential rides in; `authorization` as `Bearer <token>` otherwise. */
  readonly carrier?: 'x-api-key' | 'x-goog-api-key';
}

// Every key here may use accessModels().model, a Gemini group served on every wire.
const COLUMNS: ReadonlyMap<Column, ColumnSpec> = new Map<Column, ColumnSpec>([
  ['A', { method: 'POST', path: '/v1/chat/completions', body: { model: accessModels().model, messages: [{ role: 'user', content: 'hi' }] } }],
  ['A_x', { method: 'POST', path: '/v1/messages', body: { model: accessModels().model, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, carrier: 'x-api-key' }],
  ['A_goog', { method: 'POST', path: `/v1/models/${accessModels().model}:generateContent`, body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, carrier: 'x-goog-api-key' }],
  ['B', { method: 'GET', path: '/v1/models' }],
  ['C', { method: 'GET', path: '/v1/compiled/groups' }],
  ['D', { method: 'GET', path: '/control/status' }],
  ['E', { method: 'POST', path: '/control/v1/inference-keys', body: { name: 'matrix', allowedModels: [accessModels().model] } }],
  ['F', { method: 'GET', path: '/control/v1/events' }],
  ['G', { method: 'GET', path: '/observability/v1/usage?groupBy=model' }],
  ['H', { method: 'POST', path: '/observability/v1/traces', body: { resourceSpans: [] } }],
  ['I', { method: 'GET', path: '/auth/v1/config' }],
  ['M', { method: 'GET', path: '/control/v1/me' }],
  ['L', { method: 'POST', path: '/v1/keys/report-compromised', body: { token: 'not a token' } }],
]);

// ── Cells ────────────────────────────────────────────────────────────────────

interface Cell {
  readonly status: number;
  /** Text the body must carry: an error code or message (case-insensitive). */
  readonly detail?: string;
  /** A `/v1/models` listing: every id it names is this model. */
  readonly only?: string;
}

const cell = (status: number, detail?: string): Cell => (detail === undefined ? { status } : { status, detail });

const MISSING = 'missing Authorization header';
const INGEST_REQUIRED = 'observability ingest requires the ingest token';

type Row = Readonly<Partial<Record<Column, Cell>>>;

/** A row with every column set to one cell, then overridden. */
function row(fill: Cell, overrides: Row = {}): Row {
  const all: Partial<Record<Column, Cell>> = {};
  for (const column of ['A', 'A_x', 'A_goog', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'M', 'L'] as const) all[column] = fill;
  return { ...all, ...overrides };
}

/** What a request with no credential at all is told on each plane. */
function uncredentialed(): Row {
  // The data plane answers a missing credential as it answers a wrong one.
  const data = cell(401);
  return { ...row(cell(401, MISSING), { A: data, A_x: data, A_goog: data, B: data, C: data }), I: cell(200), L: cell(202) };
}

// ── Credentials ──────────────────────────────────────────────────────────────

type Credential =
  | { readonly kind: 'bearer'; readonly token: string }
  /** Browser headers, sent on every column: a session cookie, and on a signed-in page its CSRF token and origin. */
  | { readonly kind: 'headers'; readonly headers: Readonly<Record<string, string>> }
  | { readonly kind: 'none' };

interface MatrixRow {
  readonly name: string;
  readonly credential: Credential;
  readonly cells: Row;
}

function headersFor(credential: Credential, spec: ColumnSpec): Record<string, string> {
  const headers: Record<string, string> = spec.body === undefined ? {} : { 'content-type': 'application/json' };
  if (credential.kind === 'headers') return { ...headers, ...credential.headers };
  if (credential.kind === 'bearer') {
    if (spec.carrier === undefined) headers['authorization'] = `Bearer ${credential.token}`;
    else headers[spec.carrier] = credential.token;
  }
  return headers;
}

// ── Running a matrix ─────────────────────────────────────────────────────────

interface Observed {
  readonly row: string;
  readonly column: Column;
  readonly expected: Cell;
  readonly status: number;
  readonly text: string;
}

async function run(
  target: { request(path: string, init?: RequestInit): Promise<Response>; readonly upstream: UpstreamLog },
  rows: readonly MatrixRow[],
): Promise<readonly Observed[]> {
  const observed: Observed[] = [];
  const problems: string[] = [];
  for (const matrixRow of rows) {
    for (const [column, spec] of COLUMNS) {
      const expected = matrixRow.cells[column];
      if (expected === undefined) throw new Error(`${matrixRow.name} has no cell for column ${column}`);
      const calls = target.upstream.calls;
      const response = await target.request(spec.path, {
        method: spec.method,
        headers: headersFor(matrixRow.credential, spec),
        ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
      });
      const text = await response.text();
      observed.push({ row: matrixRow.name, column, expected, status: response.status, text });
      const at = `${matrixRow.name} × ${column} (${spec.method} ${spec.path})`;
      if (response.status !== expected.status) {
        problems.push(`${at}: expected ${expected.status}, got ${response.status} ${text.slice(0, 200)}`);
        continue;
      }
      if (expected.detail !== undefined && !text.toLowerCase().includes(expected.detail.toLowerCase())) {
        problems.push(`${at}: expected the body to carry "${expected.detail}", got ${text.slice(0, 200)}`);
      }
      if (expected.only !== undefined) {
        const ids = ((JSON.parse(text) as { data: { id: string }[] }).data).map((entry) => entry.id);
        if (ids.length === 0 || ids.some((id) => id !== expected.only)) problems.push(`${at}: expected a listing of ${expected.only} alone, got ${ids.join(', ')}`);
      }
      if (DATA_COLUMNS.has(column) && expected.status >= 400 && target.upstream.calls !== calls) problems.push(`${at}: a refused request reached the provider`);
    }
  }
  assert.deepEqual(problems, [], `\n${problems.join('\n')}`);
  return observed;
}

/**
 * Every refusal with the same expectation on the same route is the same
 * bytes, whichever credential earned it: before a secret matches, no failure
 * says why it failed, so none is an oracle for another.
 */
function assertIdenticalRefusals(observed: readonly Observed[]): void {
  const groups = new Map<string, Map<string, string[]>>();
  for (const entry of observed) {
    if (entry.status !== 401) continue;
    const key = `${entry.column} ${entry.status} ${entry.expected.detail ?? ''}`;
    const bodies = groups.get(key) ?? new Map<string, string[]>();
    bodies.set(entry.text, [...(bodies.get(entry.text) ?? []), entry.row]);
    groups.set(key, bodies);
  }
  const split = [...groups].filter(([, bodies]) => bodies.size > 1).map(([key, bodies]) => `${key}: ${[...bodies].map(([text, rows]) => `${rows.join(', ')} → ${text}`).join(' | ')}`);
  assert.deepEqual(split, [], 'a 401 differs by credential');
}

// ── Rows ─────────────────────────────────────────────────────────────────────

interface Minted {
  readonly id: string;
  readonly token: string;
}

async function post(harness: AccessHarness, path: string, body: unknown, token = MASTER_TOKEN): Promise<Record<string, unknown>> {
  const response = await harness.request(path, { method: 'POST', headers: bearer(token), body: JSON.stringify(body) });
  const parsed = (await response.json()) as Record<string, unknown>;
  assert.ok(response.status === 200 || response.status === 201, `${path}: ${response.status} ${JSON.stringify(parsed)}`);
  return parsed;
}

async function mintInference(harness: AccessHarness, extra: Record<string, unknown> = {}): Promise<Minted> {
  const body = await post(harness, '/control/v1/inference-keys', { name: 'matrix', allowedModels: [accessModels().model], ...extra });
  return { id: String(body['id']), token: String(body['token']) };
}

async function exchange(harness: AccessHarness, credential: string): Promise<{ readonly cookie: Record<string, string>; readonly page: Record<string, string> }> {
  const response = await harness.request('/auth/v1/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ credential }) });
  assert.equal(response.status, 200, await response.clone().text());
  const cookie = { cookie: response.headers.get('set-cookie')!.split(';')[0]! };
  const csrf = String(((await response.json()) as Record<string, unknown>)['csrfToken']);
  return { cookie, page: { ...cookie, 'x-tokedex-csrf': csrf, origin: ORIGIN } };
}

/**
 * A workspace written straight to the store, as its own routes would write
 * it (pausing through its route is a reviewed change, beside this matrix's
 * point), then read back.
 */
async function setWorkspace(harness: AccessHarness, id: string, status: 'active' | 'paused'): Promise<void> {
  const existing = await harness.store.getEntity('workspaces', 'workspace', id);
  await harness.store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(id, 'Suspended Ltd', { status }), expectedRevision: existing?.recordRevision ?? null }]);
  const service = harness.runtime.service;
  await service.serialiser.run(() => service.refreshUnserialized());
}

async function matrixRows(harness: AccessHarness, storeVirtualToken: string): Promise<readonly MatrixRow[]> {
  // Two hours ago: a key rotated with an hour's grace, whose old secret has
  // now ended, and a key that expired an hour ago.
  harness.now = T0 - 2 * HOUR;
  const ended = await mintInference(harness);
  await post(harness, `/control/v1/inference-keys/${ended.id}/rotate`, { grace: '1h' });
  const expired = await mintInference(harness, { expiresAt: new Date(T0 - HOUR).toISOString() });
  harness.now = T0;

  const active = await mintInference(harness);
  const rotating = await mintInference(harness);
  await post(harness, `/control/v1/inference-keys/${rotating.id}/rotate`, { grace: '1h' });
  const disabled = await mintInference(harness);
  await post(harness, `/control/v1/inference-keys/${disabled.id}/disable`, {});
  const revoked = await mintInference(harness);
  await post(harness, `/control/v1/inference-keys/${revoked.id}/revoke`, {});
  await setWorkspace(harness, PAUSED_WORKSPACE, 'active');
  const suspended = await mintInference(harness, { owner: { kind: 'service', userId: null, workspaceId: PAUSED_WORKSPACE } });
  await setWorkspace(harness, PAUSED_WORKSPACE, 'paused');

  // Org-level admin keys, in no workspace.
  const owner = { kind: 'none', userId: null, workspaceId: null };
  const admin = await post(harness, '/control/v1/management-keys', { name: 'matrix admin', preset: 'admin', owner });
  const viewer = await post(harness, '/control/v1/management-keys', { name: 'matrix viewer', preset: 'viewer', owner });
  const masterSession = await exchange(harness, MASTER_TOKEN);
  const keySession = await exchange(harness, String(admin['token']));
  const userPage = await signIn(harness, ADMIN_USER);

  const badChecksum = `${active.token.slice(0, -1)}${active.token.endsWith('A') ? 'B' : 'A'}`;
  const listing: Cell = { status: 200, only: accessModels().model };

  const management: Row = row(cell(401), { D: cell(200), E: cell(201), F: cell(200), G: cell(200), H: cell(401, INGEST_REQUIRED), I: cell(200), M: cell(200), L: cell(202) });
  const served: Row = row(cell(401, INFERENCE_KEY_ON_CONTROL), { A: cell(200), A_x: cell(200), A_goog: cell(200), B: listing, C: cell(403, OPERATOR_INVENTORY_REFUSAL), H: cell(401, INGEST_REQUIRED), I: cell(200), L: cell(202) });
  const denied = (code: string): Row => row(cell(401, INFERENCE_KEY_ON_CONTROL), { A: cell(403, code), A_x: cell(403, code), A_goog: cell(403, code), B: cell(403, code), C: cell(403, code), H: cell(401, INGEST_REQUIRED), I: cell(200), L: cell(202) });
  const unmatched: Row = row(cell(401, INFERENCE_KEY_ON_CONTROL), { A: cell(401), A_x: cell(401), A_goog: cell(401), B: cell(401), C: cell(401), H: cell(401, INGEST_REQUIRED), I: cell(200), L: cell(202) });
  const stranger = (h: Cell): Row => row(cell(401, INVALID_CONTROL_CREDENTIAL), { A: cell(401), A_x: cell(401), A_goog: cell(401), B: cell(401), C: cell(401), H: h, I: cell(200), L: cell(202) });
  // A cookie is never read by the data plane or the ingest route: they see no credential at all.
  const cookie = (e: Cell): Row => ({ ...uncredentialed(), D: cell(200), E: e, F: cell(200), G: cell(200), M: cell(200) });

  return [
    // The data plane refuses the master key in words of its own: only its holder can earn them.
    { name: 'master key', credential: { kind: 'bearer', token: MASTER_TOKEN }, cells: { ...management, ...Object.fromEntries([...DATA_COLUMNS].map((column) => [column, cell(401, MASTER_KEY_ON_V1_REFUSAL)])) } },
    { name: 'tokedex_mk_ admin preset', credential: { kind: 'bearer', token: String(admin['token']) }, cells: management },
    { name: 'tokedex_mk_ viewer preset', credential: { kind: 'bearer', token: String(viewer['token']) }, cells: { ...management, E: cell(403, 'permission_denied'), F: cell(403, 'permission_denied') } },
    { name: 'tokedex_ik_ active', credential: { kind: 'bearer', token: active.token }, cells: served },
    { name: 'tokedex_ik_ old secret inside grace', credential: { kind: 'bearer', token: rotating.token }, cells: served },
    { name: 'tokedex_ik_ disabled', credential: { kind: 'bearer', token: disabled.token }, cells: denied('key_disabled') },
    { name: 'tokedex_ik_ expired', credential: { kind: 'bearer', token: expired.token }, cells: denied('key_expired') },
    { name: 'tokedex_ik_ workspace paused', credential: { kind: 'bearer', token: suspended.token }, cells: denied('key_suspended') },
    { name: 'tokedex_ik_ revoked', credential: { kind: 'bearer', token: revoked.token }, cells: unmatched },
    { name: 'tokedex_ik_ old secret, grace ended', credential: { kind: 'bearer', token: ended.token }, cells: unmatched },
    { name: 'tokedex_ik_ unknown id', credential: { kind: 'bearer', token: mintAccessToken('ik', 0).token }, cells: unmatched },
    { name: 'tokedex_ik_ bad checksum', credential: { kind: 'bearer', token: badChecksum }, cells: unmatched },
    { name: 'tokedex_ik_ wrong secret', credential: { kind: 'bearer', token: mintAccessTokenFor('ik', active.id).token }, cells: unmatched },
    { name: 'tokedex_vk_ in the store config', credential: { kind: 'bearer', token: storeVirtualToken }, cells: stranger(cell(401, INGEST_REQUIRED)) },
    { name: 'master session cookie, no CSRF token', credential: { kind: 'headers', headers: { ...masterSession.cookie, origin: ORIGIN } }, cells: cookie(cell(403, 'csrf_failed')) },
    { name: 'master session cookie with its CSRF token', credential: { kind: 'headers', headers: masterSession.page }, cells: cookie(cell(201)) },
    { name: 'management-key session cookie with its CSRF token', credential: { kind: 'headers', headers: keySession.page }, cells: cookie(cell(201)) },
    { name: 'user session cookie with its CSRF token', credential: { kind: 'headers', headers: { cookie: userPage['cookie']!, 'x-tokedex-csrf': userPage['x-tokedex-csrf']!, origin: ORIGIN } }, cells: cookie(cell(201)) },
    { name: 'ingest token', credential: { kind: 'bearer', token: INGEST_TOKEN }, cells: stranger(cell(200)) },
    { name: 'provider credential value', credential: { kind: 'bearer', token: String(ENV['OPENAI_API_KEY']) }, cells: stranger(cell(401, INGEST_REQUIRED)) },
    { name: 'no credential', credential: { kind: 'none' }, cells: uncredentialed() },
  ];
}

describe('cross-authority matrix', () => {
  it('each plane accepts only its own authority, and refuses the rest by the rules', async () => {
    const legacy = mintVirtualKey(undefined, ENV);
    const harness = await accessHarness({ virtualKeys: [{ ...legacy.entry, allowedModels: [accessModels().model] }] });
    try {
      const rows = await matrixRows(harness, legacy.token);
      const observed = await run(harness, rows);
      assertIdenticalRefusals(observed);
      assert.ok(harness.upstream.calls > 0, 'the served cells really reached the provider');
    } finally {
      await harness.close();
    }
  });
});

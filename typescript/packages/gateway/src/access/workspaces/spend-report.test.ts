// The Spend report: every grouping adds up to the same anchor total, with one
// `other` row for what no row holds; a month's daily series, its comparison
// with the previous month (none once that month is past what the ledger
// keeps) and its projection; the drill into one key; and a tidy CSV that adds
// up to the nano-dollar. The report reads the ledger alone, here an in-memory
// spend store, and then the route over the assembled root, where config
// virtual keys are rows only for an install-wide key reader.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createInMemorySpendStore, type SpendSettlement, type SpendStore } from '@tokedex/ports';
import { mintVirtualKey } from '../../auth/virtual-key-verifier.js';
import { ORG_SCOPE_ID, RAW_MONEY, type AccessKeyRecord, type SpendReader, type SpendScope } from '../contract/index.js';
import { DEFAULT_WORKSPACE_ID, defaultWorkspace, type WorkspaceRecord } from './model.js';
import { SPEND_REPORT_GROUPS, parseSpendReportQuery, spendReport, spendReportCsv, spendReportFilename, spendReportJson, type SpendReportGroup, type SpendReportInput } from './spend-report.js';

type Body = Record<string, unknown>;

const DAY = 86_400_000;
const OCT = Date.UTC(2026, 9, 1);
const SEP = Date.UTC(2026, 8, 1);
/** Mid-afternoon on the 13th of October. */
const NOW = OCT + 12 * DAY + 15 * 3_600_000;

const PLATFORM = 'ws_01J9ZX000000000000000PLAT1';
const ANN = 'usr_01J9ZX00000000000000000ANN';

const WORKSPACES = new Map<string, WorkspaceRecord>([
  [DEFAULT_WORKSPACE_ID, defaultWorkspace()],
  [PLATFORM, { ...defaultWorkspace(), slug: 'platform', name: 'Platform', purpose: 'project' }],
]);

/** An inference key record with the owner and name a test gives it. */
function key(keyId: string, name: string, owner: AccessKeyRecord['owner'], tags: readonly string[] = []): AccessKeyRecord {
  return {
    keyId, type: 'inference', name, description: null, status: 'active', owner,
    createdAt: 0, createdBy: { kind: 'operator', id: null }, updatedAt: 0, expiresAt: null, disabledAt: null, revokedAt: null, revokedReason: null,
    allowedModels: null, allowedProviders: null, grants: null, preset: null, limits: { rpm: null }, tags: [...tags], extensions: {},
    secrets: [{ generation: 0, format: 'v2', verifier: 'hmac1:v1:0', createdAt: 0, notAfter: null, retiredAt: null }],
    heldBy: null, recordRevision: 0,
  };
}

const CLAUDE_CODE = key('KEYCLAUDECODE', 'claude-code', { kind: 'personal', userId: ANN, workspaceId: PLATFORM });
const CI = key('KEYCI', '=ci', { kind: 'service', userId: null, workspaceId: PLATFORM });
const LAPTOP = key('KEYLAPTOP', 'laptop', { kind: 'personal', userId: ANN, workspaceId: DEFAULT_WORKSPACE_ID });
const PLAYGROUND = key('KEYPLAYGROUND', 'playground', { kind: 'personal', userId: ANN, workspaceId: null }, ['playground']);
const BUILD = key('KEYBUILD', 'build', { kind: 'service', userId: null, workspaceId: DEFAULT_WORKSPACE_ID });

const CLAUDE = { provider: 'anthropic', model: 'claude-sonnet-4-5' } as const;
const GPT = { provider: 'openai', model: 'gpt-5' } as const;
/** The public model ids the calls named, which each billed as one of the above. */
const LARK = 'acme/lark-2';
const WREN = 'acme/wren-1';

let serial = 0;

/**
 * One attempt, charged to the key, its holder, its workspace and the org, and
 * to the public model it named in that workspace and across the org, as the gate charges one.
 */
function attempt(at: number, held: AccessKeyRecord | { readonly keyId: string; readonly owner: AccessKeyRecord['owner'] }, usd: number, extra: Partial<SpendSettlement> = {}, model?: string): SpendSettlement {
  serial += 1;
  const scopes: SpendScope[] = [{ kind: 'key', id: held.keyId }];
  if (held.owner.kind === 'personal' && held.owner.userId !== null) scopes.push({ kind: 'user', id: held.owner.userId });
  if (held.owner.workspaceId !== null) scopes.push({ kind: 'workspace', id: held.owner.workspaceId });
  scopes.push({ kind: 'org', id: ORG_SCOPE_ID });
  if (model !== undefined) {
    if (held.owner.workspaceId !== null) scopes.push({ kind: 'model', id: `${held.owner.workspaceId}:${model}` });
    scopes.push({ kind: 'model', id: `${ORG_SCOPE_ID}:${model}` });
  }
  return { settlementId: `req${serial}:0`, kind: 'attempt', admittedAt: at, settledAt: at, scopes, costNanoUsd: Math.round(usd * 1e9), pricing: 'priced', usage: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 5 }, ...extra };
}

/**
 * October to the 13th: $6.75 over six calls. Platform's claude-code $3 and
 * ci $2 (estimated), a removed key's call that named no model and has no
 * price, the Default workspace's laptop $1 and a config virtual key $0.50, and a
 * Playground key $0.25 in no workspace. September: claude-code $4 on the
 * 3rd and $10 on the 20th. A -$5 credit on Platform's monthly budget.
 */
async function ledger(): Promise<SpendStore> {
  const store = createInMemorySpendStore({ now: () => NOW });
  await store.apply([
    attempt(OCT + DAY, CLAUDE_CODE, 3, CLAUDE, LARK),
    attempt(OCT + 4 * DAY, CI, 2, { ...GPT, pricing: 'estimated' }, WREN),
    attempt(OCT + 4 * DAY, LAPTOP, 1, CLAUDE, LARK),
    attempt(OCT + 5 * DAY, BUILD, 0.5, GPT, WREN),
    attempt(OCT + 6 * DAY, PLAYGROUND, 0.25, CLAUDE, LARK),
    attempt(OCT + 7 * DAY, { keyId: 'KEYREMOVED', owner: { kind: 'service', userId: null, workspaceId: PLATFORM } }, 0, { pricing: 'unpriced' }),
    attempt(SEP + 2 * DAY, CLAUDE_CODE, 4, CLAUDE, LARK),
    attempt(SEP + 19 * DAY, CLAUDE_CODE, 10, CLAUDE, LARK),
    { settlementId: 'adj:credit', kind: 'adjustment', admittedAt: OCT + 2 * DAY, settledAt: OCT + 2 * DAY, scopes: [{ kind: 'workspace', id: PLATFORM }], windows: ['month'], costNanoUsd: -5e9, pricing: 'none', reasonCode: 'grant' },
  ]);
  return store;
}

interface ReaderReach {
  readonly org?: boolean;
  /** False for a reader of no workspace's own counters, as a developer reads only their own keys' spend. */
  readonly workspaces?: boolean;
  /** The only keys it reads, when not every one. */
  readonly keys?: readonly string[];
}

/** A spend reader over the store: every scope raw that `reach` lets it read, the org's and every workspace's and key's unless it says otherwise. */
function readerOver(store: SpendStore, reach: ReaderReach = {}): SpendReader {
  const reads = (scope: SpendScope) => {
    switch (scope.kind) {
      case 'org':
        return reach.org !== false;
      case 'workspace':
        return reach.workspaces !== false;
      case 'key':
        return reach.keys === undefined || reach.keys.includes(scope.id);
      case 'member':
      case 'user':
      case 'model':
        return true;
    }
  };
  return {
    money: () => RAW_MONEY,
    reads,
    counters: async (request) => (await store.counters(request)).filter((row) => reads(row.scope)),
    modelCounters: async (request) => (await store.modelCounters(request)).filter((row) => reads(row.scope)),
    budgets: async () => [],
  };
}

type ReportQuery = { readonly groupBy: SpendReportGroup; readonly period?: string; readonly keyId?: string; readonly single?: string; readonly now?: number } & ReaderReach;

function reportInput(store: SpendStore, query: ReportQuery): SpendReportInput {
  const now = query.now ?? NOW;
  const route = query.single === undefined ? 'org' : 'workspace';
  const params = new URLSearchParams({ groupBy: query.groupBy, ...(query.period === undefined ? {} : { period: query.period }), ...(query.keyId === undefined ? {} : { keyId: query.keyId }) });
  return {
    ...parseSpendReportQuery(params, now, route),
    reader: readerOver(store, query),
    now,
    single: query.single,
    workspaces: query.single === undefined ? WORKSPACES : new Map([[query.single, WORKSPACES.get(query.single)!]]),
    keys: [CLAUDE_CODE, CI, LAPTOP, PLAYGROUND, BUILD],
    people: new Map([[ANN, 'Ann']]),
  };
}

async function report(store: SpendStore, query: ReportQuery): Promise<Body> {
  return spendReportJson(await spendReport(reportInput(store, query))) as Body;
}

/** The CSV's rows as cells by column; no cell these tests write holds a comma. */
function csvRows(csv: string): readonly Readonly<Record<string, string>>[] {
  const [header, ...body] = csv.trimEnd().split('\n');
  const columns = header!.split(',');
  return body.map((line) => Object.fromEntries(line.split(',').map((cell, index) => [columns[index]!, cell])));
}

/** A nine-place amount, as nano-USD. */
function nano(amount: string): number {
  assert.match(amount, /^\d+\.\d{9}$/);
  return Number(amount.replace('.', ''));
}

function rows(body: Body): readonly Body[] {
  return body['data'] as Body[];
}

/** Name, cost and calls of each row, in the report's order. */
function lines(body: Body): readonly (readonly [unknown, unknown, unknown])[] {
  return rows(body).map((row) => [row['name'], row['costUsd'], row['calls']] as const);
}

function sum(body: Body, field: string): number {
  return rows(body).reduce((total, row) => total + Number(row[field]), 0);
}

describe('spend report: totals reconcile', () => {
  it('adds every org grouping up to the org\'s own total, with one other row for what no row holds', async () => {
    const store = await ledger();
    const byWorkspace = await report(store, { groupBy: 'workspace' });
    assert.deepEqual(lines(byWorkspace), [['Platform', '5.000000', 3], ['Default', '1.500000', 2], ['Outside workspaces', '0.250000', 1]], 'the Playground key is in no workspace');
    assert.deepEqual(rows(byWorkspace).map((row) => row['kind']), ['line', 'line', 'other']);
    const byKey = await report(store, { groupBy: 'key' });
    assert.deepEqual(lines(byKey), [['claude-code', '3.000000', 1], ['=ci', '2.000000', 1], ['laptop', '1.000000', 1], [BUILD.name, '0.500000', 1], ['Other keys', '0.250000', 2]]);
    const build = rows(byKey).find((row) => row['keyId'] === BUILD.keyId)!;
    assert.deepEqual([build['keyKind'], build['workspaceName']], ['workspace', 'Default']);
    const claudeCode = rows(byKey)[0]!;
    assert.deepEqual([claudeCode['keyKind'], claudeCode['workspaceName'], claudeCode['userId'], claudeCode['person']], ['personal', 'Platform', ANN, 'Ann']);
    const byPerson = await report(store, { groupBy: 'person' });
    assert.deepEqual(lines(byPerson), [['Ann', '4.000000', 2], ['Workspace keys · Platform', '2.000000', 1], ['Workspace keys · Default', '0.500000', 1], ['Other keys', '0.250000', 2]], 'a person is one row across workspaces');
    // A reader of the whole org reads one row per public model the calls named.
    const byModel = await report(store, { groupBy: 'model' });
    assert.deepEqual(lines(byModel), [[LARK, '4.250000', 3], [WREN, '2.500000', 2], ['Model not reported', '0.000000', 1]]);
    assert.equal(byModel['modelIds'], 'public');
    assert.equal(byKey['modelIds'], null);

    for (const body of [byWorkspace, byKey, byPerson, byModel]) {
      const total = body['total'] as Body;
      assert.deepEqual([total['kind'], total['name'], total['costUsd'], total['calls'], total['unpricedCalls'], total['estimatedCalls']], ['total', 'Total', '6.750000', 6, 1, 1], String(body['groupBy']));
      assert.equal(sum(body, 'costUsd').toFixed(6), '6.750000', `${String(body['groupBy'])}: the rows add up to the total`);
      assert.equal(sum(body, 'calls'), 6);
      assert.deepEqual(body['coverage'], { calls: 6, pricedCalls: 5, unpricedCalls: 1, estimatedCalls: 1 }, 'coverage is the same in every view');
    }
  });



  it('moves no row and no total for an adjustment to a key\'s day budget: a credit or a correction changes only what the budget has left', async () => {
    const store = await ledger();
    const queries: readonly ReportQuery[] = [
      ...SPEND_REPORT_GROUPS.map((groupBy) => ({ groupBy })),
      ...(['key', 'person', 'model'] as const).map((groupBy) => ({ groupBy, single: PLATFORM })),
      { groupBy: 'model', keyId: CLAUDE_CODE.keyId },
      { groupBy: 'model', keyId: CI.keyId },
    ];
    const before = await Promise.all(queries.map((query) => report(store, query)));
    // What `POST /control/v1/budgets/:id/adjustments` settles: the key's own counter, in the budget's window alone.
    const adjustment = (id: string, held: AccessKeyRecord, at: number, usd: number, reasonCode: 'refund' | 'correction'): SpendSettlement => ({
      settlementId: id, kind: 'adjustment', admittedAt: at, settledAt: at, scopes: [{ kind: 'key', id: held.keyId }], windows: ['day'], costNanoUsd: Math.round(usd * 1e9), pricing: 'none', reasonCode,
    });
    await store.apply([adjustment('adj:refund', CLAUDE_CODE, OCT + DAY, -1, 'refund'), adjustment('adj:correction', CI, OCT + 4 * DAY, 3, 'correction')]);
    const day = await store.counters({ scopeKind: 'key', window: 'day', from: OCT + DAY, to: OCT + DAY, scopeIds: [CLAUDE_CODE.keyId] });
    assert.equal(day[0]?.spentNanoUsd, 2e9, 'sanity: the credit is in the key\'s day counter');

    const after = await Promise.all(queries.map((query) => report(store, query)));
    queries.forEach((query, index) => assert.deepEqual(after[index], before[index], JSON.stringify(query)));
    const drilled = await report(store, { groupBy: 'model', keyId: CLAUDE_CODE.keyId });
    // A key's own models are those its provider billed: no counter holds a key's spend by public model.
    assert.deepEqual([lines(drilled), (drilled['total'] as Body)['costUsd'], drilled['modelIds']], [[['anthropic/claude-sonnet-4-5', '3.000000', 1]], '3.000000', 'billed']);
    const csv = csvRows(spendReportCsv(await spendReport(reportInput(store, { groupBy: 'model', keyId: CI.keyId }))));
    assert.deepEqual(csv.map((row) => [row['name'], row['cost_usd']]), [['openai/gpt-5', '2.000000000']], 'the drill\'s CSV adds up to its $2 total');
  });

  it('adds a workspace whose own counters the reader may not read up to the keys it reads there, so no row or total shows anyone else\'s spend', async () => {
    const store = await ledger();
    // A developer of Platform who holds claude-code, and of the Default workspace, where they hold no key.
    const developer = { org: false, workspaces: false, keys: [CLAUDE_CODE.keyId] } as const;
    for (const groupBy of SPEND_REPORT_GROUPS) {
      const body = await report(store, { groupBy, ...developer });
      assert.deepEqual([(body['total'] as Body)['costUsd'], (body['total'] as Body)['calls']], ['3.000000', 1], groupBy);
      assert.ok(rows(body).every((row) => row['kind'] === 'line'), `${groupBy}: no other row, as the total holds nothing the rows do not`);
    }
    assert.deepEqual(lines(await report(store, { groupBy: 'workspace', ...developer })), [['Platform', '3.000000', 1]]);
    assert.deepEqual(lines(await report(store, { groupBy: 'key', ...developer })), [['claude-code', '3.000000', 1]]);
    assert.deepEqual(lines(await report(store, { groupBy: 'person', ...developer })), [['Ann', '3.000000', 1]]);
    const theirModels = await report(store, { groupBy: 'model', ...developer });
    assert.deepEqual([lines(theirModels), theirModels['modelIds']], [[['anthropic/claude-sonnet-4-5', '3.000000', 1]], 'billed'], 'everyone\'s spend on a model is not theirs to read: their keys\' billed models');
    const single = await report(store, { groupBy: 'key', single: PLATFORM, ...developer });
    assert.deepEqual([lines(single), (single['total'] as Body)['costUsd']], [[['claude-code', '3.000000', 1]], '3.000000'], 'not Platform\'s own $5');
    assert.equal((single['total'] as Body)['previousCostUsd'], '4.000000');
    const inDefault = await report(store, { groupBy: 'key', single: DEFAULT_WORKSPACE_ID, ...developer });
    assert.deepEqual([rows(inDefault), (inDefault['total'] as Body)['costUsd']], [[], '0.000000'], 'no key of theirs in Default');
  });


  it('leaves unpriced and estimated calls to the total and coverage in the model grouping, as model counters do not count them', async () => {
    const store = createInMemorySpendStore({ now: () => NOW });
    await store.apply([
      ...[1, 2, 3].map(() => attempt(OCT + DAY, CLAUDE_CODE, 0, { ...CLAUDE, pricing: 'unpriced' }, LARK)),
      ...[1, 2].map(() => attempt(OCT + 2 * DAY, CI, 1, { ...GPT, pricing: 'estimated' }, WREN)),
      attempt(OCT + 3 * DAY, CI, 0.5),
    ]);
    const counts = (body: Body) => [...rows(body), body['total'] as Body].map((row) => [row['name'], row['calls'], row['unpricedCalls'], row['estimatedCalls']]);
    const byKey = await report(store, { groupBy: 'key' });
    assert.deepEqual(counts(byKey), [['=ci', 3, 0, 2], ['claude-code', 3, 3, 0], ['Total', 6, 3, 2]], 'key counters split them');
    for (const query of [{ groupBy: 'model' }, { groupBy: 'model', single: PLATFORM }] as const) {
      const byModel = await report(store, query);
      assert.deepEqual(counts(byModel), [
        [WREN, 2, null, null],
        [LARK, 3, null, null],
        ['Model not reported', 1, null, null],
        ['Total', 6, 3, 2],
      ], 'not the other row\'s either: its one call was priced');
      assert.deepEqual(byModel['coverage'], byKey['coverage']);
      assert.deepEqual(byModel['coverage'], { calls: 6, pricedCalls: 3, unpricedCalls: 3, estimatedCalls: 2 });
    }
    const drilled = await report(store, { groupBy: 'model', keyId: CLAUDE_CODE.keyId });
    assert.deepEqual(counts(drilled), [['anthropic/claude-sonnet-4-5', 3, null, null], ['Total', 3, 3, 0]]);
    const csv = csvRows(spendReportCsv(await spendReport(reportInput(store, { groupBy: 'model' }))));
    assert.deepEqual(csv.map((row) => [row['name'], row['model'], row['calls'], row['unpriced_calls'], row['estimated_calls']]), [[WREN, WREN, '2', '', ''], [LARK, LARK, '3', '', ''], ['Model not reported', '', '1', '', '']]);
  });
});

describe('spend report: days, comparison and projection', () => {
  it('covers the month through today, day by day, and compares with the same days of the month before', async () => {
    const body = await report(await ledger(), { groupBy: 'workspace' });
    assert.deepEqual([body['period'], body['periodStart'], body['periodEnd'], body['current']], ['2026-10', '2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', true]);
    const days = body['days'] as string[];
    assert.deepEqual([days.length, days[0], days.at(-1)], [13, '2026-10-01', '2026-10-13']);
    assert.deepEqual(body['compare'], { period: '2026-09', from: '2026-09-01T00:00:00.000Z', to: '2026-09-14T00:00:00.000Z', likeForLike: true });
    const platform = rows(body)[0]!;
    assert.deepEqual(platform['daily'], ['0.000000', '3.000000', '0.000000', '0.000000', '2.000000', ...Array(8).fill('0.000000')]);
    assert.equal(platform['previousCostUsd'], '4.000000', 'September 1-13 only: the $10 on the 20th is past the like-for-like window');
    assert.equal(rows(body)[1]!['previousCostUsd'], null, 'Default spent nothing then');
    assert.equal(rows(body)[2]!['previousCostUsd'], null, 'nor did anything outside workspaces');
    assert.equal((body['total'] as Body)['previousCostUsd'], '4.000000');
    assert.equal(((body['total'] as Body)['daily'] as string[])[6], '0.250000');
    assert.equal((rows(body)[2]!['daily'] as string[])[6], '0.250000', 'the other row has its days too');
  });

  it('projects the month linearly from day 3, and only for the current month', async () => {
    const store = await ledger();
    // $6.75 in 12.625 days, over 31.
    assert.equal((await report(store, { groupBy: 'workspace' }))['projectedCostUsd'], '16.574257');
    assert.equal((await report(store, { groupBy: 'workspace', now: OCT + DAY + 3_600_000 }))['projectedCostUsd'], null, 'on day 2 there is too little to go on');
    const closed = await report(store, { groupBy: 'workspace', period: '2026-09' });
    assert.deepEqual([closed['current'], closed['projectedCostUsd'], (closed['days'] as string[]).length], [false, null, 30]);
    assert.deepEqual(closed['compare'], { period: '2026-08', from: '2026-08-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z', likeForLike: false }, 'a closed month compares with the whole month before');
    assert.deepEqual(lines(closed), [['Platform', '14.000000', 2]]);
    assert.equal((closed['total'] as Body)['previousCostUsd'], null, 'No spend in August');
  });

  it('compares with nothing once the previous month starts before the 400 days the ledger keeps', async () => {
    // The 31st: the ledger has pruned day counters before 2025-09-26, so September 2025 is only partly there.
    const late = Date.UTC(2026, 9, 31, 15);
    const store = createInMemorySpendStore({ now: () => late });
    await store.apply([
      attempt(Date.UTC(2025, 8, 10), CLAUDE_CODE, 10, CLAUDE),
      attempt(Date.UTC(2025, 8, 28), CLAUDE_CODE, 1, CLAUDE),
      attempt(Date.UTC(2025, 9, 15), CLAUDE_CODE, 5, CLAUDE),
      attempt(Date.UTC(2025, 9, 20), CI, 2, GPT),
    ]);
    await store.prune({ settlementsBefore: late - 35 * DAY, unpricedSettlementsBefore: late - 400 * DAY, dayCountersBefore: late - 400 * DAY });
    for (const groupBy of ['workspace', 'key', 'model'] as const) {
      const oldest = await report(store, { groupBy, period: '2025-10', now: late });
      assert.equal(oldest['compare'], null, groupBy);
      assert.deepEqual([...rows(oldest), oldest['total'] as Body].map((row) => row['previousCostUsd']), [...rows(oldest).map(() => null), null], `${groupBy}: not $1 against $5, nor new`);
      assert.equal((oldest['total'] as Body)['costUsd'], '7.000000');
    }
    const next = await report(store, { groupBy: 'workspace', period: '2025-11', now: late });
    assert.deepEqual([(next['compare'] as Body)['period'], (next['total'] as Body)['previousCostUsd']], ['2025-10', '7.000000'], 'October 2025 is whole, so the month after compares with it');
  });
});

describe('spend report: one key\'s models', () => {

  it('answers 404 for a key outside the route\'s reach', async () => {
    const store = await ledger();
    for (const [keyId, single] of [[PLAYGROUND.keyId, undefined], ['KEYUNKNOWN', undefined], [LAPTOP.keyId, PLATFORM]] as const) {
      await assert.rejects(report(store, { groupBy: 'model', keyId, ...(single === undefined ? {} : { single }) }), { code: 'not_found' }, keyId);
    }
  });

  it('answers the same 404 for a key in reach that the reader may not read, never a report with no rows', async () => {
    const store = await ledger();
    for (const workspaces of [true, false]) {
      const reach = { keys: [CLAUDE_CODE.keyId], workspaces };
      for (const route of [{}, { single: PLATFORM }]) {
        await assert.rejects(report(store, { groupBy: 'model', keyId: CI.keyId, ...route, ...reach }), { code: 'not_found' }, `${JSON.stringify(route)} ${String(workspaces)}`);
        const own = await report(store, { groupBy: 'model', keyId: CLAUDE_CODE.keyId, ...route, ...reach });
        assert.equal((own['total'] as Body)['costUsd'], '3.000000');
      }
    }
  });
});

describe('spend report: CSV', () => {
  it('holds the line rows and the other row only, so a column sums to the total', async () => {
    const store = await ledger();
    const input: SpendReportInput = {
      ...parseSpendReportQuery(new URLSearchParams({ groupBy: 'key' }), NOW, 'org'),
      reader: readerOver(store), now: NOW, single: undefined, workspaces: WORKSPACES, keys: [CLAUDE_CODE, CI, LAPTOP, PLAYGROUND, BUILD], people: new Map([[ANN, 'Ann']]),
    };
    const built = await spendReport(input);
    const csv = spendReportCsv(built);
    const [header, ...body] = csv.trimEnd().split('\n');
    assert.equal(header, 'period,name,workspace_id,workspace_slug,workspace_name,key_id,key_name,key_kind,person,held_by,model,calls,unpriced_calls,estimated_calls,input_tokens,cached_input_tokens,output_tokens,cost_usd,previous_cost_usd');
    assert.equal(body.length, 5, 'four keys and the other row; no total or coverage');
    const column = header!.split(',').indexOf('cost_usd');
    assert.equal(body.reduce((total, line) => total + nano(line.split(',')[column]!), 0), 6_750_000_000);
    assert.ok(body.some((line) => line.includes(`"'=ci"`)), 'a key name never becomes a formula');
    assert.equal(spendReportFilename(built, undefined), 'spend_all-workspaces_2026-10_by-key.csv');
    assert.equal(spendReportFilename(built, 'platform'), 'spend_platform_2026-10_by-key.csv');
  });

});

describe('spend report: query', () => {

  it('keeps thirteen months, none of them yet to begin, and refuses a grouping or drill-down it has no rows for', () => {
    assert.equal(parseSpendReportQuery(new URLSearchParams({ period: '2025-10' }), NOW, 'org').period.label, '2025-10');
    for (const [params, route, param] of [
      [{ period: '2025-08' }, 'org', 'period'],
      [{ period: '2026-13' }, 'org', 'period'],
      [{ period: '2026-11' }, 'org', 'period'],
      [{ groupBy: 'reference' }, 'org', 'groupBy'],
      [{ groupBy: 'workspace' }, 'workspace', 'groupBy'],
      [{ groupBy: 'key', keyId: 'KEYCI' }, 'org', 'keyId'],
      [{ keyId: 'KEYCI' }, 'workspace', 'keyId'],
    ] as const) {
      assert.throws(() => parseSpendReportQuery(new URLSearchParams(params), NOW, route), (error: { details?: { param?: string } }) => error.details?.param === param, JSON.stringify(params));
    }
  });
});

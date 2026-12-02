import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { AccessKeyRecord } from './contract/index.js';
import { keyView, listKeyPage, parseKeyListQuery, type KeyUsageView } from './key-views.js';

const NOW = Date.parse('2026-09-29T00:00:00.000Z');
const ALL = { kind: 'all' } as const;

function key(keyId: string): AccessKeyRecord {
  return {
    keyId,
    type: 'inference',
    name: keyId.slice(-4),
    description: null,
    status: 'active',
    owner: { kind: 'none', userId: null, workspaceId: null },
    createdAt: 0,
    createdBy: { kind: 'master_key', id: null },
    updatedAt: 0,
    expiresAt: null,
    disabledAt: null,
    revokedAt: null,
    revokedReason: null,
    allowedModels: null,
    allowedProviders: null,
    grants: null,
    preset: null,
    limits: { rpm: null },
    tags: [],
    extensions: {},
    secrets: [],
    heldBy: null,
    recordRevision: 1,
  };
}

// Ids in no particular order, so a page is found by selection, not by the order records arrive in.
const IDS = Array.from({ length: 23 }, (_, index) => `01J9ZX00000000000000000${String((index * 7) % 23).padStart(3, '0')}`);
const RECORDS = IDS.map(key);

describe('key wire inputs and projections', () => {
  it('keeps first query values, empty defaults, unknown names and numeric-string acceptance', () => {
    const parse = (query: string) => parseKeyListQuery(new URLSearchParams(query), 'synthetic-user');
    assert.deepEqual(parse('status=&limit=&includePlayground=&outsideLimits=&owner=&heldBy=&workspaceId=&tag=&q=&expiring=&idle=&cursor=&unknown=ignored'), {
      filters: { includePlayground: false }, limit: 50, cursor: undefined,
    });
    for (const limit of ['2', '02', '2.0', '2e0', '0x2', '%202%20']) assert.equal(parse(`limit=${limit}`).limit, 2);
    assert.equal(parse('limit=2&limit=invalid').limit, 2);
    assert.equal(parse('limit=&limit=2').limit, 50);
    assert.deepEqual(parse('status=active&status=invalid').filters.status, ['active']);
    assert.equal(parse('includePlayground=false&includePlayground=true').filters.includePlayground, false);
    assert.deepEqual(parse('owner=self&heldBy=self&workspaceId=synthetic-workspace&tag=Example&q=EXAMPLE&expiring=7d&idle=12h&outsideLimits=true&cursor=opaque'), {
      filters: { ownerUserId: 'synthetic-user', heldByUserId: 'synthetic-user', workspaceId: 'synthetic-workspace', tag: 'Example', q: 'example', expiringWithinMs: 604_800_000, idleForMs: 43_200_000, outsideLimits: true, includePlayground: false },
      limit: 50, cursor: 'opaque',
    });
  });


  it('projects both policies and legacy secret metadata without verifiers or normalized dates', () => {
    for (const type of ['inference', 'management'] as const) {
      const record: AccessKeyRecord = {
        ...key(IDS[0]!), type, extensions: { synthetic: { value: ['example', null] } },
        secrets: [{ generation: 0, format: 'v1', verifier: 'synthetic-verifier-not-a-secret', createdAt: 0, notAfter: null, retiredAt: null }],
      };
      const body = keyView(record, [{ generation: 0, lastUsedAt: new Date(NOW).toISOString() }], NOW);
      assert.equal(body.object, `${type}_key`);
      assert.equal(body.legacyFormat, true);
      assert.equal(body.preview, `tokedex_vk_${record.keyId}_…`);
      assert.equal(body.createdAt, new Date(0).toISOString());
      assert.equal(body.lastUsedAt, new Date(NOW).toISOString());
      assert.deepEqual(body.extensions, record.extensions);
      assert.deepEqual(body.secrets, [{ generation: 0, state: 'current', format: 'v1', createdAt: new Date(0).toISOString(), notAfter: null, retiredAt: null, lastUsedAt: new Date(NOW).toISOString() }]);
      assert.equal('allowedModels' in body, type === 'inference');
      assert.equal('grants' in body, type === 'management');
      assert.equal('preset' in body, type === 'management');
      assert.equal('token' in body, false);
      assert.doesNotMatch(JSON.stringify(body), /synthetic-verifier-not-a-secret|"verifier"/u);
    }
  });
});

async function everyPage(limit: number, extra: string, lastUse: (keyIds: readonly string[]) => Promise<ReadonlyMap<string, readonly KeyUsageView[]>>) {
  const pages: (readonly string[])[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams(`limit=${limit}${extra}${cursor === null ? '' : `&cursor=${cursor}`}`);
    const page = await listKeyPage(RECORDS, 'inference', ALL, parseKeyListQuery(params, null), NOW, lastUse, () => false);
    pages.push(page.records.map((record) => record.keyId));
    cursor = page.next;
  } while (cursor !== null);
  return pages;
}

describe('the key directory page', () => {

  it('hands back the last-use read the idle filter made, so the page is not read again', async () => {
    const used = new Set(IDS.filter((_, index) => index % 3 === 0));
    const reads: (readonly string[])[] = [];
    const lastUse = async (keyIds: readonly string[]) => {
      reads.push(keyIds);
      return new Map(keyIds.filter((keyId) => used.has(keyId)).map((keyId) => [keyId, [{ generation: 0, lastUsedAt: new Date(NOW).toISOString() }]] as const));
    };
    const pages = await everyPage(4, '&idle=1d', lastUse);
    assert.deepEqual(pages.flat(), IDS.filter((keyId) => !used.has(keyId)).sort().reverse());
    assert.equal(reads.length, pages.length, 'one read per page');

    const first = await listKeyPage(RECORDS, 'inference', ALL, parseKeyListQuery(new URLSearchParams('limit=4&idle=1d'), null), NOW, lastUse, () => false);
    assert.ok(first.usage !== undefined);
    for (const record of first.records) assert.deepEqual(first.usage.get(record.keyId) ?? [], []);
  });

  it('lists only the keys the policy question says outlive their workspace, and only when asked', async () => {
    const outside = IDS[5]!;
    const askedOf = (record: AccessKeyRecord) => record.keyId === outside;
    const filtered = await listKeyPage(RECORDS, 'inference', ALL, parseKeyListQuery(new URLSearchParams('outsideLimits=true'), null), NOW, async () => new Map(), askedOf);
    assert.deepEqual(filtered.records.map((record) => record.keyId), [outside]);
    for (const off of ['outsideLimits=false', '']) {
      const page = await listKeyPage(RECORDS, 'inference', ALL, parseKeyListQuery(new URLSearchParams(off), null), NOW, async () => new Map(), askedOf);
      assert.equal(page.records.length, IDS.length, off);
    }
    assert.throws(() => parseKeyListQuery(new URLSearchParams('outsideLimits=yes'), null), { code: 'validation_failed', details: { param: 'outsideLimits' } });
  });
});

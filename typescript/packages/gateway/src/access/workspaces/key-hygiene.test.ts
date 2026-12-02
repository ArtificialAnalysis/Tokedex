// The Overview's key figures, held to the key list's filters that open them:
// "Outside the policy" is the API keys that outlive their workspace's longest
// key life (`outsideLimits=true`), and "Expiring in 7 days" the API keys that
// expire within a week (`expiring=7d`), a workspace admin key's expiry left to
// the Automation tab. The filter narrows what a reader may list, never widens it.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { AccessHarness } from '../control-plane.fixtures.js';
import { DAN, DAY_MS, T0, as, mint, ok, refusal, reviewThenApply, setUpNorthwind, workspacesHarness, type Api, type Body, type Northwind } from './workspaces.fixtures.js';

const LIVE = 'status=active,disabled,awaiting_pickup';

describe("a workspace's key figures and the lists they open", () => {
  let harness: AccessHarness;
  let nw: Northwind;
  let dan: Api;
  const keys: Record<string, string> = {};

  const listed = async (reader: Api, query: string): Promise<{ readonly ids: readonly string[]; readonly next: string | null }> => {
    const page = await ok(await reader.get(`/control/v1/inference-keys?workspaceId=${nw.search}&${query}`));
    return { ids: (page['data'] as Body[]).map((key) => String(key['id'])).sort(), next: ((page['page'] as Body)['next'] as string | null) ?? null };
  };

  beforeAll(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
    dan = await as(harness, DAN);
    const service = { kind: 'service', workspaceId: nw.search };
    keys['never'] = (await mint(nw.priya, { name: 'search-forever', owner: service, expiresIn: 'never' })).id;
    keys['quarter'] = (await mint(nw.priya, { name: 'search-quarter', owner: service, expiresIn: '90d' })).id;
    keys['tomorrow'] = (await mint(nw.priya, { name: 'search-tomorrow', owner: service, expiresIn: '1d' })).id;
    keys['twentyDays'] = (await mint(nw.priya, { name: 'search-twenty-days', owner: service, expiresAt: new Date(T0 + 20 * DAY_MS).toISOString() })).id;
    keys['dan'] = (await mint(dan, { name: 'dan-laptop', owner: { kind: 'personal', userId: DAN, workspaceId: nw.search }, expiresIn: '90d' })).id;
    // A workspace admin key that expires tomorrow: the Automation tab's, not the Keys tab's.
    await ok(await nw.priya.post('/control/v1/management-keys', { name: 'search-ci', preset: 'workspace-key-manager', scope: { workspaceIds: [nw.search] }, owner: { kind: 'service', workspaceId: nw.search }, expiresIn: '1d' }), 201);
    // Acknowledged, not shortened: the keys that outlive 30 days stay as they are, outside it.
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.search}/rules${query}`, { rules: { maxKeyLifetimeDays: 30 }, ...extra }));
  });

  afterAll(async () => {
    await harness.close();
  });


  it('counts expiring in 7 days only the API keys, exactly as the expiring filter lists them', async () => {
    const counts = (await ok(await nw.priya.get(`/control/v1/workspaces/${nw.search}`)))['counts'] as Body;
    const expiring = await listed(nw.priya, `expiring=7d&${LIVE}`);
    assert.deepEqual(expiring.ids, [keys['tomorrow']]);
    assert.equal(counts['expiringSoon'], 1, 'the admin key that expires tomorrow is left out');
    assert.equal(counts['expiringSoon'], expiring.ids.length);
  });

  it('lists a developer only their own keys outside the policy', async () => {
    assert.deepEqual((await listed(dan, `outsideLimits=true&owner=self&${LIVE}`)).ids, [keys['dan']]);
    assert.deepEqual((await listed(dan, `outsideLimits=true&${LIVE}`)).ids, [keys['dan']], 'the filter never widens what they may list');
  });


  it('refuses a cursor from a filtered page under other filters', async () => {
    const first = await listed(nw.priya, `outsideLimits=true&${LIVE}&limit=1`);
    assert.ok(first.next !== null);
    const replayed = await refusal(await nw.priya.get(`/control/v1/inference-keys?workspaceId=${nw.search}&${LIVE}&limit=1&cursor=${encodeURIComponent(first.next)}`));
    assert.deepEqual([replayed.status, replayed.code], [400, 'invalid_cursor']);
  });
});

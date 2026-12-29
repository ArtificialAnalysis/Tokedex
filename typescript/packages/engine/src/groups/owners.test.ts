import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CompiledPublicGroup } from './approved-groups.js';
import { Owners } from './owners.js';

const group = (name: string) => ({ name }) as unknown as CompiledPublicGroup;

describe('Owners', () => {
  const own = group('own');
  const foreign = group('foreign');
  const router = { part: 'router part' };
  const owner = { part: 'owner part' };
  const owners = new Owners(router, { owner, tenantId: 'owner-tenant', groups: new Set([foreign]) });

  it('answers with the owner for its Groups and tenant, and with the router for the rest', () => {
    assert.deepEqual([owners.ofGroup(own), owners.ofGroup(foreign)], [router, owner]);
    assert.deepEqual([owners.ofTenant('router-tenant'), owners.ofTenant('owner-tenant')], [router, owner]);
    assert.deepEqual([owners.isForeign(own), owners.isForeign(foreign)], [false, true]);
    assert.deepEqual(owners.foreignGroups(), [foreign]);
  });

  it('keeps both sides when it is cut down to one piece', () => {
    const parts = owners.map((side) => side.part);
    assert.deepEqual([parts.ofGroup(own), parts.ofGroup(foreign)], ['router part', 'owner part']);
    assert.deepEqual([parts.ofTenant('router-tenant'), parts.ofTenant('owner-tenant')], ['router part', 'owner part']);
    assert.equal(parts.isForeign(foreign), true);
  });

  it('serves everything itself with no foreign side', () => {
    const alone = new Owners(router, undefined);
    assert.equal(alone.ofGroup(foreign), router);
    assert.equal(alone.map((side) => side.part).ofGroup(foreign), 'router part');
    assert.deepEqual(alone.foreignGroups(), []);
  });
});

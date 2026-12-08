// The foundation's `/control/v1` routes: discovery, the
// inference-key, management-key and playground-key lifecycles, who may do
// each, and what the journal records about it. Driven through the assembled
// root, so every request meets the single gate first, and the gateway
// authenticates `/v1` from the same snapshot the routes change.

import assert from 'node:assert/strict';
import { afterAll as after, afterEach, beforeAll as before, beforeEach, describe, it } from 'vitest';
import {
  ADMIN_USER,
  PROJECT_VIEWER,
  PROJECT_WORKSPACE,
  DEFAULT_WORKSPACE_ID,
  MASTER_AUTH,
  MASTER_TOKEN,
  MEMBER_USER,
  T0,
  bearer,
  accessHarness,
  mintManagementKey,
  personalOwner,
  seedIdentity,
  signIn,
  type AccessHarness,
  accessModels,
} from './control-plane.fixtures.js';
import { PLAYGROUND_BUDGET_NANO_USD, SHOWN_ONCE } from './control-api.js';

type Body = Record<string, unknown>;

async function call(harness: AccessHarness, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ readonly status: number; readonly body: Body; readonly headers: Headers }> {
  const response = await harness.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body), headers: response.headers };
}

function code(result: { readonly body: Body }): string | undefined {
  return (result.body['error'] as { code?: string } | undefined)?.code;
}

async function models(harness: AccessHarness, token: string): Promise<number> {
  const response = await harness.request('/v1/models', { headers: { authorization: `Bearer ${token}` } });
  await response.arrayBuffer();
  return response.status;
}

/** The change events for one resource id, oldest first. */
async function changes(harness: AccessHarness, id: string): Promise<readonly Body[]> {
  return (await harness.journal()).filter((record) => record['eventType'] === 'control.change.requested' && (record['resource'] as { id?: string } | undefined)?.id === id);
}

const MASTER = bearer(MASTER_TOKEN);


describe('control API: discovery', () => {
  it('publishes the provider name and declared price for a provider-hosted route', async () => {
    const declaration = { publicModelId: 'team/provider-details', provider: 'openai', upstreamModelId: 'unlisted-provider-details', protocol: 'openai.chat-completions' };
    const harness = await accessHarness({ customModels: [declaration] });
    try {
      const base = '/control/compiled/custom-models';
      const path = `${base}/${encodeURIComponent(declaration.publicModelId)}`;
      const listed = await call(harness, 'GET', base, MASTER_AUTH);
      assert.equal(listed.status, 200);
      const [stored] = listed.body['customModels'] as Body[];
      assert.equal(stored?.['price'], undefined);
      const edit = (revision: unknown, body: Body) => call(harness, 'PUT', path, MASTER_AUTH, { revision, declaration: body });
      const readDeployment = async () => {
        const inventory = await call(harness, 'GET', '/control/v1/catalogue/groups', MASTER_AUTH);
        assert.equal(inventory.status, 200);
        const routes = inventory.body['unreviewed'] as { publicModelId: string; clientDialectId: string; deploymentIds: string[] }[];
        const route = routes.find(({ publicModelId, clientDialectId }) => publicModelId === declaration.publicModelId && clientDialectId === declaration.protocol);
        assert.ok(route, 'the hosted route is in the inventory');
        return (inventory.body['deployments'] as Body[]).find((deployment) => route.deploymentIds.includes(deployment['deploymentId'] as string));
      };
      const unpriced = await readDeployment();
      assert.equal(unpriced?.['providerName'], 'OpenAI');
      assert.equal(unpriced?.['price'], undefined);

      const withInputs = { ...declaration, inputs: ['image'] };
      const stillUnpriced = await edit(stored?.['revision'], withInputs);
      assert.equal(stillUnpriced.status, 200, JSON.stringify(stillUnpriced.body));
      assert.deepEqual(stillUnpriced.body['inputs'], ['image']);
      assert.equal(stillUnpriced.body['price'], undefined);

      const price = { input: '4', output: '5' };
      const updated = await edit(stillUnpriced.body['revision'], { ...withInputs, price });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      const rates = (await readDeployment())?.['price'] as Body | undefined;
      assert.deepEqual({ input: rates?.['input'], output: rates?.['output'] }, price);

      for (const replacement of [withInputs, { ...withInputs, price: { input: '4' } }]) {
        const refused = await edit(updated.body['revision'], replacement);
        assert.deepEqual([refused.status, code(refused)], [400, 'invalid_custom_models']);
      }
      const free = await edit(updated.body['revision'], { ...withInputs, price: { free: true } });
      assert.equal(free.status, 200, JSON.stringify(free.body));
      assert.deepEqual(free.body['price'], { free: true });
      const removeFree = await edit(free.body['revision'], withInputs);
      assert.deepEqual([removeFree.status, code(removeFree)], [400, 'invalid_custom_models']);
    } finally {
      await harness.close();
    }
  });

  it('requires an explicit price for each new provider, even when an override or another member has a price', async () => {
    const harness = await accessHarness({ customModels: [] });
    try {
      const path = '/control/compiled/custom-models';
      const first = { publicModelId: 'team/priced-route', provider: 'openai', upstreamModelId: 'unlisted-priced-primary', protocol: 'openai.chat-completions' };
      const backup = { publicModelId: first.publicModelId, provider: 'google', upstreamModelId: 'unlisted-priced-backup', protocol: 'google.generate-content' };
      const rates = { input: '1', output: '2' };
      for (const { provider, upstreamModelId } of [first, backup]) {
        const override = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER_AUTH, { provider, model: upstreamModelId, price: rates });
        assert.equal(override.status, 201, JSON.stringify(override.body));
      }
      const add = (declaration: Body) => call(harness, 'POST', path, MASTER_AUTH, declaration);
      const withoutPrice = await add(first);
      assert.deepEqual([withoutPrice.status, code(withoutPrice)], [400, 'invalid_custom_models']);
      assert.match(JSON.stringify(withoutPrice.body), /price is required for this provider/u);
      assert.deepEqual((await call(harness, 'GET', path, MASTER_AUTH)).body['customModels'], []);
      const paid = await add({ ...first, price: rates });
      assert.equal(paid.status, 201, JSON.stringify(paid.body));
      const withoutMemberPrice = await add(backup);
      assert.deepEqual([withoutMemberPrice.status, code(withoutMemberPrice)], [400, 'invalid_custom_models']);
      const free = await add({ ...backup, price: { free: true } });
      assert.equal(free.status, 201, JSON.stringify(free.body));
      const models = (await call(harness, 'GET', path, MASTER_AUTH)).body['customModels'] as Body[];
      assert.deepEqual(models.map((row) => [row['publicModelId'], row['provider'], row['price']]),
        [[first.publicModelId, first.provider, rates], [first.publicModelId, backup.provider, { free: true }]]);
    } finally {
      await harness.close();
    }
  });


  it('tells the permissions held install-wide apart from those held somewhere, as the unscoped-only lists judge them', async () => {
    const harness = await accessHarness({ seed: (store) => seedIdentity(store, { projectViewer: true }) });
    try {
      const held = async (auth: Record<string, string>) => {
        const me = await call(harness, 'GET', '/control/v1/me', auth);
        assert.equal(me.status, 200);
        return { anywhere: me.body['permissions'] as string[], install: me.body['installPermissions'] as string[] };
      };
      const master = await held(MASTER_AUTH);
      assert.deepEqual(master.install, master.anywhere, 'the master key holds every permission install-wide');

      // A workspace viewer reads its workspace's audit trail, never the audit log.
      const viewer = await signIn(harness, PROJECT_VIEWER);
      const scoped = await held(viewer);
      assert.ok(scoped.anywhere.includes('audit.read'));
      assert.deepEqual(scoped.install, ['catalogue.read'], 'the baseline alone');
      assert.equal((await call(harness, 'GET', '/control/v1/events', viewer)).status, 403);
      const owner = await held(await signIn(harness, ADMIN_USER));
      assert.ok(owner.install.includes('audit.read') && owner.install.includes('traces.read'));

      const key = await mintManagementKey(harness, [
        { permissions: ['audit.read'], scope: {} },
        { permissions: ['traces.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } },
      ]);
      assert.deepEqual(await held(bearer(key.token)), { anywhere: ['audit.read', 'catalogue.read', 'traces.read'], install: ['audit.read', 'catalogue.read'] });
      assert.equal((await call(harness, 'GET', '/control/v1/events', bearer(key.token))).status, 200);
    } finally {
      await harness.close();
    }
  });
});

describe('control API: inference keys', () => {
  let harness: AccessHarness;
  beforeEach(async () => {
    harness = await accessHarness();
  });
  afterEach(async () => {
    await harness.close();
  });

  async function mint(headers: Record<string, string>, body: Body = {}): Promise<{ readonly status: number; readonly body: Body; readonly headers: Headers }> {
    return call(harness, 'POST', '/control/v1/inference-keys', headers, { name: 'ci', allowedModels: [accessModels().model], ...body });
  }



  it('creates, reads, patches and clears provider scopes without widening omitted fields', async () => {
    const provider = harness.catalogue()!.providerIds![0]!;
    const selected = await mint(MASTER, { allowedProviders: [provider] });
    assert.equal(selected.status, 201);
    assert.deepEqual(selected.body['allowedProviders'], [provider]);
    const path = `/control/v1/inference-keys/${selected.body['id']}`;
    assert.deepEqual((await call(harness, 'GET', path, MASTER_AUTH)).body['allowedProviders'], [provider]);
    assert.deepEqual((await call(harness, 'PATCH', path, MASTER, { name: 'renamed' })).body['allowedProviders'], [provider]);
    assert.equal((await call(harness, 'PATCH', path, MASTER, { allowedProviders: null })).body['allowedProviders'], null);
    for (const allowedProviders of [[], [provider, provider], ['nonexistent-fixture-provider'], ['not a provider'], 'all']) {
      assert.equal((await mint(MASTER, { allowedProviders })).status, 400);
      assert.equal((await call(harness, 'PATCH', path, MASTER, { allowedProviders })).status, 400);
    }
    assert.equal((await mint(MASTER)).body['allowedProviders'], null);
    assert.equal((await mint(MASTER, { allowedProviders: null })).body['allowedProviders'], null);
  });

  it('lists with filters and a keyset cursor, and refuses a cursor from other filters', async () => {
    const member = await signIn(harness, MEMBER_USER);
    // Key ids order by their minting millisecond, so each mint gets its own.
    const own = await mint(member, { name: 'mine', owner: personalOwner(MEMBER_USER) });
    harness.now += 1;
    await mint(MASTER, { name: 'unowned-1' });
    harness.now += 1;
    await mint(MASTER, { name: 'unowned-2', expiresIn: '1d' });

    const all = await call(harness, 'GET', '/control/v1/inference-keys', MASTER_AUTH);
    assert.deepEqual((all.body['data'] as Body[]).map((key) => key['name']), ['unowned-2', 'unowned-1', 'mine']);

    const first = await call(harness, 'GET', '/control/v1/inference-keys?limit=2', MASTER_AUTH);
    const page = first.body['page'] as { next: string; hasMore: boolean };
    assert.equal(page.hasMore, true);
    const second = await call(harness, 'GET', `/control/v1/inference-keys?limit=2&cursor=${page.next}`, MASTER_AUTH);
    assert.deepEqual((second.body['data'] as Body[]).map((key) => key['name']), ['mine']);
    assert.equal((second.body['page'] as { hasMore: boolean }).hasMore, false);
    assert.equal(code(await call(harness, 'GET', `/control/v1/inference-keys?limit=2&tag=x&cursor=${page.next}`, MASTER_AUTH)), 'invalid_cursor');

    const expiring = await call(harness, 'GET', '/control/v1/inference-keys?expiring=7d', MASTER_AUTH);
    assert.deepEqual((expiring.body['data'] as Body[]).map((key) => key['name']), ['unowned-2']);
    const idle = await call(harness, 'GET', '/control/v1/inference-keys?idle=30d', MASTER_AUTH);
    assert.equal((idle.body['data'] as Body[]).length, 3, 'never used is idle');
    const held = await call(harness, 'GET', `/control/v1/inference-keys?heldBy=${MEMBER_USER}`, MASTER_AUTH);
    assert.deepEqual((held.body['data'] as Body[]).map((key) => key['id']), [own.body['id']]);

    // A member's list is filtered to what it may read, and `owner=self` names it.
    const mine = await call(harness, 'GET', '/control/v1/inference-keys', member);
    assert.deepEqual((mine.body['data'] as Body[]).map((key) => key['name']), ['mine']);
    assert.deepEqual((await call(harness, 'GET', '/control/v1/inference-keys?owner=self', member)).body['data'], mine.body['data']);
    assert.equal(code(await call(harness, 'GET', '/control/v1/inference-keys?idle=forever', MASTER_AUTH)), 'validation_failed');
  });

  it('updates metadata, only ever shortens expiry, and answers a no-op without an event', async () => {
    const minted = await mint(MASTER, { expiresIn: '30d' });
    const id = String(minted.body['id']);
    const renamed = await call(harness, 'PATCH', `/control/v1/inference-keys/${id}`, MASTER, { name: 'renamed', allowedModels: [accessModels().otherModel] });
    assert.equal(renamed.status, 200);
    assert.deepEqual([renamed.body['name'], renamed.body['allowedModels']], ['renamed', [accessModels().otherModel]]);
    const later = await call(harness, 'PATCH', `/control/v1/inference-keys/${id}`, MASTER, { expiresAt: new Date(T0 + 60 * 86_400_000).toISOString() });
    assert.equal(code(later), 'invalid_transition');
    const events = (await changes(harness, id)).length;
    assert.equal((await call(harness, 'PATCH', `/control/v1/inference-keys/${id}`, MASTER, { name: 'renamed' })).status, 200);
    assert.equal((await changes(harness, id)).length, events, 'a patch that changes nothing is not journaled');
  });


  it('rotates under the same key id with a grace window, and refuses a second rotation while it lasts', async () => {
    const minted = await mint(MASTER);
    const id = String(minted.body['id']);
    const first = String(minted.body['token']);
    const rotated = await call(harness, 'POST', `/control/v1/inference-keys/${id}/rotate`, MASTER, { grace: '1h' });
    assert.equal(rotated.status, 201);
    assert.equal(rotated.body['id'], id);
    assert.equal(rotated.headers.get('pragma'), 'no-cache');
    const second = String(rotated.body['token']);
    assert.ok(second.startsWith(`tokedex_ik_${id}_`) && second !== first);
    assert.deepEqual(rotated.body['rotated'], { generation: 1, previousGeneration: 0, previousNotAfter: new Date(T0 + 3_600_000).toISOString() });
    assert.deepEqual([await models(harness, first), await models(harness, second)], [200, 200]);
    assert.equal(code(await call(harness, 'POST', `/control/v1/inference-keys/${id}/rotate`, MASTER, {})), 'rotation_in_progress');

    harness.now = T0 + 3_600_000;
    assert.deepEqual([await models(harness, first), await models(harness, second)], [401, 200], 'the old secret ends with its grace');
    // An ended grace needs no ending: the rotation retires it.
    const third = await call(harness, 'POST', `/control/v1/inference-keys/${id}/rotate`, MASTER, { grace: '24h' });
    assert.equal(third.status, 201, JSON.stringify(third.body));
    assert.deepEqual([await models(harness, second), await models(harness, String(third.body['token']))], [200, 200]);

    // Ending the previous grace early is explicit.
    const fourth = await call(harness, 'POST', `/control/v1/inference-keys/${id}/rotate`, MASTER, { grace: 'now', endPreviousGrace: true });
    assert.equal(fourth.status, 201, JSON.stringify(fourth.body));
    assert.deepEqual([await models(harness, second), await models(harness, String(third.body['token'])), await models(harness, String(fourth.body['token']))], [401, 401, 200]);

    const fifth = await call(harness, 'POST', `/control/v1/inference-keys/${id}/rotate`, MASTER, { grace: '1h' });
    const retired = await call(harness, 'POST', `/control/v1/inference-keys/${id}/secrets/3/retire`, MASTER);
    assert.equal(retired.status, 200);
    assert.deepEqual([await models(harness, String(fourth.body['token'])), await models(harness, String(fifth.body['token']))], [401, 200], 'retiring the superseded secret ends it now');
    assert.equal(code(await call(harness, 'POST', `/control/v1/inference-keys/${id}/secrets/4/retire`, MASTER)), 'invalid_transition', 'the current secret is ended by revoking');
    assert.deepEqual((retired.body['secrets'] as Body[]).map((secret) => secret['state']), ['retired', 'retired', 'retired', 'retired', 'current']);
  });

  it('revokes for good, and purges only a revoked key', async () => {
    const minted = await mint(MASTER);
    const id = String(minted.body['id']);
    assert.equal(code(await call(harness, 'DELETE', `/control/v1/inference-keys/${id}`, MASTER)), 'invalid_transition');
    const revoked = await call(harness, 'POST', `/control/v1/inference-keys/${id}/revoke`, MASTER, { reason: 'compromised' });
    assert.deepEqual([revoked.body['status'], revoked.body['revokedReason'], revoked.body['propagation']], ['revoked', 'compromised', { boundMs: 0 }]);
    assert.equal(await models(harness, String(minted.body['token'])), 401);
    for (const action of ['enable', 'rotate', 'disable']) {
      assert.equal(code(await call(harness, 'POST', `/control/v1/inference-keys/${id}/${action}`, MASTER, {})), 'key_revoked', action);
    }
    assert.equal(code(await call(harness, 'PATCH', `/control/v1/inference-keys/${id}`, MASTER, { name: 'back' })), 'key_revoked');
    assert.equal((await call(harness, 'POST', `/control/v1/inference-keys/${id}/revoke`, MASTER, {})).status, 200, 'revoking again is a no-op');
    const purged = await call(harness, 'DELETE', `/control/v1/inference-keys/${id}`, MASTER);
    assert.deepEqual(purged.body, { object: 'inference_key', id, deleted: true });
    assert.equal((await call(harness, 'GET', `/control/v1/inference-keys/${id}`, MASTER_AUTH)).status, 404);
  });





  it('says whether a revocation ended the key\'s budget from the model it commits on, not the one its request read', async () => {
    const service = harness.runtime.service as { mutate: typeof harness.runtime.service.mutate };
    const ownBudgets = (id: string) => harness.runtime.service.model().limitsRecords.budgets.filter((budget) => budget.target.kind === 'key' && budget.target.id === id);
    const revocations = async (id: string) => (await harness.journal())
      .filter((record) => (record['resource'] as { id?: string } | undefined)?.id === id && (record['data'] as Body)['action'] === 'inference_key.revoke')
      .map((record) => (record['data'] as Body)['changedFields']);
    // Sends each request once the one before has joined the access
    // serialiser, held meanwhile, so every handler reads the model before any
    // of them commits; then lets them commit, in that order.
    const queued = async (steps: readonly { readonly action: string; readonly send: () => Promise<{ readonly status: number }> }[]) => {
      const mutate = service.mutate;
      let joined: (action: string) => void = () => undefined;
      service.mutate = (actor, mutation, options) => {
        const result = mutate(actor, mutation, options);
        joined(mutation.action);
        return result;
      };
      let held: Promise<void> | undefined;
      const release = await new Promise<() => void>((started) => {
        held = harness.runtime.service.serialiser.run(() => new Promise<void>((resolve) => started(resolve)));
      });
      try {
        const sent: Promise<{ readonly status: number }>[] = [];
        for (const step of steps) {
          const arrived = new Promise<void>((resolve) => { joined = (action) => { if (action === step.action) resolve(); }; });
          const response = step.send();
          sent.push(response);
          await Promise.race([arrived, response]);
        }
        release();
        await held;
        return (await Promise.all(sent)).map((result) => result.status);
      } finally {
        release();
        service.mutate = mutate;
      }
    };

    const plain = String((await mint(MASTER, { extension: { templateId: 'production-service' } })).body['id']);
    assert.deepEqual(await queued([
      { action: 'budget.create', send: () => call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'key', id: plain }, window: 'month', limit: '3' }) },
      { action: 'inference_key.revoke', send: () => call(harness, 'POST', `/control/v1/inference-keys/${plain}/revoke`, MASTER, {}) },
    ]), [201, 200]);
    assert.deepEqual(ownBudgets(plain), [], 'the revocation ended the budget committed ahead of it');
    assert.deepEqual(await revocations(plain), [
      ['status', 'secretGeneration', 'budgetLimit'],
      ['status', 'secretGeneration', 'budgetLimit'],
    ], 'and says so, though its request saw no budget');

    const templated = String((await mint(MASTER, { extension: { templateId: 'coding-agent' } })).body['id']);
    const [budget] = ownBudgets(templated);
    assert.ok(budget !== undefined, 'the template sets one');
    assert.deepEqual(await queued([
      { action: 'budget.delete', send: () => call(harness, 'DELETE', `/control/v1/budgets/${budget.budgetId}`, MASTER) },
      { action: 'inference_key.revoke', send: () => call(harness, 'POST', `/control/v1/inference-keys/${templated}/revoke`, MASTER, {}) },
    ]), [200, 200]);
    assert.deepEqual(await revocations(templated), [
      ['status', 'secretGeneration'],
      ['status', 'secretGeneration'],
    ], 'a budget deleted ahead of the revocation is not one it ended, though its request saw it');
  });

});

describe('control API: management keys', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });


  it('never lets a narrower key take over or revive a wider one', async () => {
    const admin = await call(harness, 'POST', '/control/v1/management-keys', MASTER, { name: 'root', preset: 'admin' });
    const adminId = String(admin.body['id']);
    const narrow = await mintManagementKey(harness, [{ permissions: ['management_keys.read', 'management_keys.manage'], scope: {} }]);
    const byNarrow = bearer(narrow.token);

    // A rotation would reveal a secret carrying every grant of the admin key.
    assert.equal(code(await call(harness, 'POST', `/control/v1/management-keys/${adminId}/rotate`, byNarrow, { grace: 'now' })), 'grant_not_permitted');
    // Refused past the gate, it is journaled as the narrow key's rejected change.
    const attempt = (await changes(harness, adminId)).at(-1)!;
    assert.deepEqual([(attempt['actor'] as Body)['id'], (attempt['data'] as Body)['action']], [narrow.keyId, 'management_key.rotate']);
    const outcome = (await harness.journal()).find((record) => record['eventType'] === 'control.change.completed' && (record['correlation'] as Body)['operationId'] === (attempt['correlation'] as Body)['operationId']);
    assert.equal((outcome?.['data'] as Body | undefined)?.['outcome'], 'rejected');
    assert.equal((await call(harness, 'GET', '/control/v1/me', bearer(String(admin.body['token'])))).status, 200, 'the admin key still works');

    // Nor may it bring back a key the master key disabled.
    assert.equal((await call(harness, 'POST', `/control/v1/management-keys/${adminId}/disable`, MASTER)).status, 200);
    assert.equal(code(await call(harness, 'POST', `/control/v1/management-keys/${adminId}/enable`, byNarrow)), 'grant_not_permitted');
    assert.equal((await call(harness, 'GET', '/control/v1/me', bearer(String(admin.body['token'])))).status, 401);

    // A key within its own grants is still its to rotate.
    const reader = await call(harness, 'POST', '/control/v1/management-keys', byNarrow, { name: 'reader', grants: [{ permissions: ['management_keys.read'], scope: {} }] });
    assert.equal(reader.status, 201, JSON.stringify(reader.body));
    const rotated = await call(harness, 'POST', `/control/v1/management-keys/${reader.body['id']}/rotate`, byNarrow, { grace: 'now' });
    assert.equal(rotated.status, 201, JSON.stringify(rotated.body));
  });

  it('mints a personal access token only in its owner\'s own session, and never for anyone else', async () => {
    const member = await signIn(harness, MEMBER_USER);
    const admin = await signIn(harness, ADMIN_USER);
    const grants = [{ permissions: ['inference_keys.read'], scope: { workspaceIds: [DEFAULT_WORKSPACE_ID], self: true } }];
    // The master key and every bearer are not a person's session.
    assert.equal(code(await call(harness, 'POST', '/control/v1/management-keys', MASTER, { name: 'pat', personal: true, grants, expiresIn: '30d' })), 'permission_denied');
    // A body naming someone's personal owner fits no case.
    for (const headers of [MASTER, admin]) {
      assert.equal(code(await call(harness, 'POST', '/control/v1/management-keys', headers, { name: 'as mo', grants, owner: { kind: 'personal', userId: MEMBER_USER, workspaceId: null } })), 'validation_failed');
      assert.equal(code(await call(harness, 'POST', '/control/v1/management-keys', headers, { name: 'as mo', grants, personal: true, owner: { kind: 'personal', userId: MEMBER_USER, workspaceId: null } })), 'validation_failed');
    }
    assert.equal(code(await call(harness, 'POST', '/control/v1/management-keys', member, { name: 'pat', personal: true, grants, expiresIn: '1y' })), 'validation_failed', 'within 90 days');
    // Nor with none: nothing picks an expiry for its owner.
    const forever = await call(harness, 'POST', '/control/v1/management-keys', member, { name: 'forever', personal: true, grants });
    assert.deepEqual([code(forever), (forever.body['error'] as Body)['param']], ['validation_failed', 'expiresAt'], 'a personal access token must expire');

    const minted = await call(harness, 'POST', '/control/v1/management-keys', member, { name: 'pat', personal: true, grants, expiresIn: '30d' });
    assert.equal(minted.status, 201);
    assert.deepEqual(minted.body['owner'], { kind: 'personal', userId: MEMBER_USER, workspaceId: null });
    const id = String(minted.body['id']);
    // Its owner's session only: not the master key, not the token itself.
    assert.equal(code(await call(harness, 'POST', `/control/v1/management-keys/${id}/rotate`, MASTER, {})), 'personal_token_requires_own_session');
    assert.equal(code(await call(harness, 'POST', `/control/v1/management-keys/${id}/rotate`, bearer(String(minted.body['token'])), {})), 'permission_denied');
    const rotated = await call(harness, 'POST', `/control/v1/management-keys/${id}/rotate`, member, { grace: 'now' });
    assert.equal(rotated.status, 201, JSON.stringify(rotated.body));
    const listed = await call(harness, 'GET', '/control/v1/management-keys?owner=self&status=active', member);
    assert.deepEqual((listed.body['data'] as Body[]).map((key) => key['id']), [id]);
  });

  it('keeps idp_bindings.stage on a person\'s own access tokens: a shared key neither expands to it nor stores it', async () => {
    const holds = (body: Body) => (body['grants'] as { permissions: string[] }[]).some((statement) => statement.permissions.includes('idp_bindings.stage'));
    const shared = await call(harness, 'POST', '/control/v1/management-keys', MASTER, { name: 'shared admin', preset: 'admin' });
    assert.equal(shared.status, 201, JSON.stringify(shared.body));
    assert.equal(holds(shared.body), false, 'every_storable skips it for a shared key');
    const explicit = await call(harness, 'POST', '/control/v1/management-keys', MASTER, { name: 'stager', grants: [{ permissions: ['idp_bindings.stage'], scope: {} }] });
    assert.deepEqual([code(explicit), (explicit.body['error'] as Body)['param']], ['invalid_capability', 'grants[0].permissions[0]']);
    const patched = await call(harness, 'PATCH', `/control/v1/management-keys/${shared.body['id']}`, MASTER, { grants: [{ permissions: ['idp_bindings.stage'], scope: {} }] });
    assert.equal(code(patched), 'invalid_capability');

    const personal = await call(harness, 'POST', '/control/v1/management-keys', await signIn(harness, ADMIN_USER), { name: 'cli', personal: true, preset: 'admin', expiresIn: '1d' });
    assert.equal(personal.status, 201, JSON.stringify(personal.body));
    assert.equal(holds(personal.body), true, 'a personal access token holds it');
  });

  it('counts only a person\'s usable tokens against their cap, so expired ones never use it up', async () => {
    const fresh = await accessHarness();
    try {
      const grants = [{ permissions: ['usage.read'], scope: { workspaceIds: [DEFAULT_WORKSPACE_ID], self: true } }];
      const mint = async (name: string) => call(fresh, 'POST', '/control/v1/management-keys', await signIn(fresh, MEMBER_USER), { name, personal: true, expiresIn: '1d', grants });
      for (let index = 0; index < 10; index += 1) assert.equal((await mint(`cli ${index}`)).status, 201);
      assert.equal(code(await mint('one too many')), 'permission_denied', 'ten usable tokens are the cap');
      fresh.now += 2 * 86_400_000;
      const after = await mint('after expiry');
      assert.equal(after.status, 201, JSON.stringify(after.body));
    } finally {
      await fresh.close();
    }
  });
});

describe('control API: playground keys', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('mints short-lived keys from a session, at most three live per session, charged to their creator', async () => {
    // A member: `playground.use` alone mints a playground key, and no key in
    // a workspace where they hold no role.
    const person = await signIn(harness, MEMBER_USER);
    const first = await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: 'ws_default', allowedModels: [accessModels().model] });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.headers.get('pragma'), 'no-cache');
    assert.equal(first.body['expiresAt'], new Date(T0 + 3_600_000).toISOString());
    assert.deepEqual(first.body['budget'], { limitNanoUsd: PLAYGROUND_BUDGET_NANO_USD, window: 'day', chargedTo: MEMBER_USER });
    assert.deepEqual((first.body['owner'] as Body)['userId'], MEMBER_USER);
    assert.equal(code(await call(harness, 'POST', '/control/v1/inference-keys', person, { name: 'outside', allowedModels: null, owner: { kind: 'personal', userId: MEMBER_USER, workspaceId: PROJECT_WORKSPACE } })), 'permission_denied');
    assert.equal(await models(harness, String(first.body['token'])), 200);
    assert.equal(code(await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: 'ws_default', allowedModels: [accessModels().model], ttlSeconds: 7200 })), 'validation_failed');
    for (let index = 0; index < 2; index += 1) {
      harness.now += 1;
      assert.equal((await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: 'ws_default', allowedModels: [accessModels().model] })).status, 201);
    }
    // A fourth makes room by revoking the session's oldest, so a reload never
    // locks the Playground out.
    harness.now += 1;
    const fourth = await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: 'ws_default', allowedModels: [accessModels().model] });
    assert.equal(fourth.status, 201, JSON.stringify(fourth.body));
    assert.equal(await models(harness, String(first.body['token'])), 401, 'the oldest no longer authenticates');
    assert.equal(await models(harness, String(fourth.body['token'])), 200);
    // Another session has its own three.
    assert.equal((await call(harness, 'POST', '/control/v1/playground-keys', await signIn(harness, MEMBER_USER), { workspaceId: 'ws_default', allowedModels: [accessModels().model] })).status, 201);

    // Hidden from the directory unless asked for.
    const admin = await signIn(harness, ADMIN_USER);
    const listed = await call(harness, 'GET', '/control/v1/inference-keys', admin);
    assert.deepEqual(listed.body['data'], []);
    const all = (await call(harness, 'GET', '/control/v1/inference-keys?includePlayground=true', admin)).body['data'] as Body[];
    assert.deepEqual(all.map((key) => key['status']).sort(), ['active', 'active', 'active', 'active', 'revoked']);
    // Playground keys expire with their hour.
    harness.now = T0 + 3_600_000 + 3;
    assert.equal(await models(harness, String(fourth.body['token'])), 403);
  });

  it('names every model the gateway knows when the mint names none, without a catalogue read', async () => {
    harness.now = T0;
    const person = await signIn(harness, MEMBER_USER);
    const minted = await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: 'ws_default' });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    const named = minted.body['allowedModels'] as string[];
    assert.ok(Array.isArray(named) && named.includes(accessModels().model) && named.includes(accessModels().otherModel), 'a list, never unrestricted');
    assert.equal(await models(harness, String(minted.body['token'])), 200);
  });



  it('makes a playground key in the workspace the Playground is in, and only one open and running', async () => {
    harness.now = T0;
    const person = await signIn(harness, MEMBER_USER);
    const minted = await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: 'ws_default', allowedModels: [accessModels().model] });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    assert.deepEqual(minted.body['owner'], { kind: 'personal', userId: MEMBER_USER, workspaceId: 'ws_default' });
    assert.equal(code(await call(harness, 'POST', '/control/v1/playground-keys', person, { allowedModels: [accessModels().model] })), 'validation_failed', 'a workspace is required');
    assert.equal(code(await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: 'ws_01J9ZX0000000000000000ZZZ9', allowedModels: [accessModels().model] })), 'unknown_workspace');
    assert.equal(code(await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: PROJECT_WORKSPACE, allowedModels: [accessModels().model] })), 'holder_cannot_hold_keys', 'no role there');
  });


  it('ties a playground key to its session: reserved tags, the session\'s own creator, and every way a session ends', async () => {
    harness.now = T0;
    const person = await signIn(harness, ADMIN_USER);
    const minted = await call(harness, 'POST', '/control/v1/playground-keys', person, { workspaceId: 'ws_default', allowedModels: [accessModels().model] });
    assert.equal(minted.status, 201);
    const sessionTag = (minted.body['tags'] as string[]).find((tag) => tag.startsWith('ses:'))!;

    // Nobody else writes the tags that tie a key to a session.
    for (const tags of [['playground'], [sessionTag], ['ses:01j9zx0000000000000000abcd']]) {
      assert.equal(code(await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'posing', allowedModels: null, tags })), 'validation_failed', tags.join());
    }
    const plain = await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'plain', allowedModels: null });
    assert.equal(code(await call(harness, 'PATCH', `/control/v1/inference-keys/${plain.body['id']}`, MASTER, { tags: [sessionTag] })), 'validation_failed');
    // And a playground key keeps them whatever a patch says.
    const patched = await call(harness, 'PATCH', `/control/v1/inference-keys/${minted.body['id']}`, person, { tags: ['mine'] });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.deepEqual(patched.body['tags'], ['playground', sessionTag, 'mine']);

    // Ending the session some other way than signing out ends its keys too.
    const sessions = await call(harness, 'GET', '/control/v1/sessions', person);
    const id = (sessions.body['data'] as { id: string; current: boolean }[]).find((view) => view.current)!.id;
    assert.equal((await call(harness, 'DELETE', `/control/v1/sessions/${id}`, person)).status, 200);
    assert.equal((await call(harness, 'GET', `/control/v1/inference-keys/${minted.body['id']}`, MASTER)).body['status'], 'revoked');
    assert.equal((await call(harness, 'GET', `/control/v1/inference-keys/${plain.body['id']}`, MASTER)).body['status'], 'active');

    // A break-glass session idles out in fifteen minutes, and its key with it.
    const master = await signIn(harness, null);
    const short = await call(harness, 'POST', '/control/v1/playground-keys', master, { workspaceId: 'ws_default', allowedModels: [accessModels().model] });
    assert.equal(short.status, 201);
    assert.equal(short.body['expiresAt'], new Date(T0 + 15 * 60_000).toISOString());
  });


});

describe('control API: where a key lands and what it may become', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('authorizes a mint that names no workspace in the Default one, where it lands', async () => {
    // Mo develops in the Default workspace only: a workspace-scoped grant.
    const mo = await signIn(harness, MEMBER_USER);
    const own = await call(harness, 'POST', '/control/v1/inference-keys', mo, { name: 'laptop', allowedModels: null });
    assert.equal(own.status, 201, JSON.stringify(own.body));
    assert.deepEqual(own.body['owner'], { kind: 'personal', userId: MEMBER_USER, workspaceId: DEFAULT_WORKSPACE_ID });
    const event = (await changes(harness, String(own.body['id']))).at(-1)!;
    assert.equal((event['scope'] as Body)['workspaceId'], DEFAULT_WORKSPACE_ID, 'and the change is journaled where it landed');

    const inDefault = await mintManagementKey(harness, [{ permissions: ['inference_keys.manage', 'inference_keys.read'], scope: { workspaceIds: [DEFAULT_WORKSPACE_ID] } }]);
    const unowned = await call(harness, 'POST', '/control/v1/inference-keys', bearer(inDefault.token), { name: 'ci', allowedModels: null });
    assert.equal(unowned.status, 201, JSON.stringify(unowned.body));
    assert.deepEqual(unowned.body['owner'], { kind: 'none', userId: null, workspaceId: DEFAULT_WORKSPACE_ID });
    const elsewhere = await mintManagementKey(harness, [{ permissions: ['inference_keys.manage', 'inference_keys.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }]);
    assert.equal(code(await call(harness, 'POST', '/control/v1/inference-keys', bearer(elsewhere.token), { name: 'ci', allowedModels: null })), 'permission_denied', 'not by a key scoped to another workspace');
  });


  it('refuses an owner on a patch: a key never moves between workspaces or holders by an update', async () => {
    const minted = await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'service', allowedModels: null });
    const path = `/control/v1/inference-keys/${minted.body['id']}`;
    for (const owner of [minted.body['owner'], { kind: 'none', userId: null, workspaceId: PROJECT_WORKSPACE }]) {
      const moved = await call(harness, 'PATCH', path, MASTER, { owner });
      assert.equal(code(moved), 'validation_failed', JSON.stringify(moved.body));
    }
    assert.deepEqual((await call(harness, 'GET', path, MASTER, undefined)).body['owner'], minted.body['owner']);
  });
});

describe('control API: a shown-once token survives a failed read after its commit', () => {
  let harness: AccessHarness;
  let read: AccessHarness['store']['usage']['read'];
  before(async () => {
    harness = await accessHarness();
    read = harness.store.usage.read;
  });
  afterEach(() => {
    (harness.store.usage as { read: typeof read }).read = read;
  });
  after(async () => {
    await harness.close();
  });

  it('returns a rotated key\'s new token though last use cannot be read once the rotation has landed', async () => {
    const minted = await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'rotated', allowedModels: null });
    const keyId = String(minted.body['id']);
    const rotated = () => (harness.runtime.service.model().records.get(keyId)?.secrets.length ?? 0) > 1;
    (harness.store.usage as { read: typeof read }).read = async (keyIds) => {
      if (rotated()) throw new Error('the usage table is unreachable');
      return read(keyIds);
    };
    const rotation = await call(harness, 'POST', `/control/v1/inference-keys/${keyId}/rotate`, MASTER, { grace: 'now' });
    assert.equal(rotation.status, 201, JSON.stringify(rotation.body));
    assert.ok(rotated());
    assert.equal(rotation.body['shownOnce'], SHOWN_ONCE);
    assert.equal(await models(harness, String(rotation.body['token'])), 200, 'the only working secret was handed back');
    assert.equal(code(await call(harness, 'GET', `/control/v1/inference-keys/${keyId}`, MASTER)), 'access_store_unavailable', 'a read of last use after the commit would have failed the reply');
  });

  it('returns a picked-up key\'s first token without reading last use', async () => {
    const offer = await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'for mo', allowedModels: null, owner: personalOwner(MEMBER_USER), secretless: true });
    assert.equal(offer.status, 201, JSON.stringify(offer.body));
    (harness.store.usage as { read: typeof read }).read = async () => {
      throw new Error('the usage table is unreachable');
    };
    const picked = await call(harness, 'POST', `/control/v1/inference-keys/${offer.body['id']}/pickup`, await signIn(harness, MEMBER_USER));
    assert.equal(picked.status, 201, JSON.stringify(picked.body));
    assert.equal(await models(harness, String(picked.body['token'])), 200);
    assert.equal(code(await call(harness, 'GET', `/control/v1/inference-keys/${offer.body['id']}`, MASTER)), 'access_store_unavailable', 'a read of last use would have failed the reply');
  });
});

// Every workspaces route over the assembled standalone root: who may call
// it, what a scoped principal outside a workspace gets (the 404 an unknown id
// gets), the review protocol (dry run, `review_required`, `review_stale`, the
// digest as the event's correlation, a change another replica's commit
// overtook), and the escalations it must refuse: a workspace admin reaching
// past its workspace, raising a budget, binding a group above its own role, a
// bearer key rebinding groups, or a policy file carrying a secret.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, afterEach, beforeAll as before, beforeEach, describe, it } from 'vitest';
import { STEP_UP_WINDOW_MS, countHolderKeys } from '../contract/index.js';
import { PLANE_ENV, accessHarness, accessReplica, bearer, holdNextCommit, mintManagementKey, signIn, workspaceEntity, type AccessHarness } from '../control-plane.fixtures.js';
import { GOOD_PASSWORD, JSON_POST, journaled } from '../identity/identity.fixtures.js';
import { DEVELOPER_MAX_KEYS } from './roles.js';
import {
  BOB,
  DAN,
  ERIN,
  FRANK,
  GRACE,
  otherModel,
  PRIYA,
  servedModel,
  TARIQ,
  api,
  as,
  infer,
  master,
  mint,
  ok,
  priceEveryCall,
  refusal,
  reviewThenApply,
  seedNorthwind,
  setUpNorthwind,
  workspacesHarness,
  type Api,
  type Body,
  type Northwind,
} from './workspaces.fixtures.js';

const UNKNOWN_WORKSPACE = 'ws_01J9ZX000000000000000N0NE1';


describe('workspaces routes', () => {
  let dir: string;
  let harness: AccessHarness;
  let nw: Northwind;
  let tariq: Api;
  let erin: Api;
  let frank: Api;
  let dan: Api;

  before(async () => {
    // The providers the bindings name, one keeping its roles in sync at every
    // sign-in and one granting them once; nobody signs in through either
    // here, so their issuers are never fetched.
    dir = mkdtempSync(join(tmpdir(), 'aa-ws-routes-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [
        { id: 'okta', displayName: 'Okta', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none', roleMapping: { sync: 'on_login' } },
        { id: 'entra', displayName: 'Entra', issuer: 'https://entra.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none', roleMapping: { sync: 'initial' } },
      ],
    }));
    harness = await workspacesHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file } });
    nw = await setUpNorthwind(harness);
    tariq = await as(harness, TARIQ);
    erin = await as(harness, ERIN);
    frank = await as(harness, FRANK);
    dan = await as(harness, DAN);
  });

  after(async () => {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('GET /workspaces', () => {
    it('lists every workspace to the org, the Default one first, and only a scoped reader\'s own to them', async () => {
      const all = (await ok(await nw.priya.get('/control/v1/workspaces')))['data'] as Body[];
      assert.deepEqual(all.map((entry) => entry['name']), ['Default', ...['Search', 'Support', 'Sandbox'].sort((left, right) => (all.find((entry) => entry['name'] === left)!['id'] as string) < (all.find((entry) => entry['name'] === right)!['id'] as string) ? -1 : 1)]);
      assert.equal(all[0]?.['isDefault'], true);
      const mine = (await ok(await tariq.get('/control/v1/workspaces')))['data'] as Body[];
      assert.deepEqual(mine.map((entry) => entry['id']), [nw.support]);
      assert.equal(((await ok(await erin.get('/control/v1/workspaces')))['data'] as Body[]).length, 4, 'an org viewer reads them all');
    });

    it('refuses someone who holds no role at all', async () => {
      assert.equal((await frank.get('/control/v1/workspaces')).status, 403);
    });

    it('serves a workspace-scoped admin key its own workspace only', async () => {
      const key = await mintManagementKey(harness, [{ permissions: ['workspaces.read'], scope: { workspaceIds: [nw.support] } }], { kind: 'service', userId: null, workspaceId: nw.support });
      const listed = (await ok(await api(harness, bearer(key.token)).get('/control/v1/workspaces')))['data'] as Body[];
      assert.deepEqual(listed.map((entry) => entry['id']), [nw.support]);
    });
  });

  describe('POST /workspaces', () => {

    it('is the org\'s: a workspace admin and an org viewer are refused', async () => {
      assert.equal((await refusal(await tariq.post('/control/v1/workspaces', { name: 'Rogue' }))).status, 403);
      assert.equal((await refusal(await erin.post('/control/v1/workspaces', { name: 'Rogue' }))).status, 403);
    });

    it('never reuses a slug, refuses a guardrail wider than the org, and takes no identity-provider bindings', async () => {
      assert.deepEqual([(await refusal(await nw.priya.post('/control/v1/workspaces', { name: 'Search' }))).code], ['slug_taken']);
      await ok(await nw.priya.put('/control/v1/policy', { policy: { models: [servedModel().model, otherModel()] } }));
      const wider = await refusal(await nw.priya.post('/control/v1/workspaces', { name: 'Wide', guardrail: { models: [servedModel().model, 'gpt-5'] } }));
      assert.deepEqual([wider.status, wider.code, (wider.body['error'] as Body)['param']], [400, 'policy_widens_parent', 'workspaces.wide.guardrail.models[1]']);
      const bound = await refusal(await nw.priya.post('/control/v1/workspaces', { name: 'Bound', idpBindings: [] }));
      assert.equal(bound.status, 400, 'bindings are a stepped-up session\'s, through their own route');
      await ok(await nw.priya.put('/control/v1/policy', { policy: {} }));
    });
  });

  describe('GET /workspaces/:id', () => {


    it('says whether the reader reads spend there, as its spend report decides, and whether it is the workspace\'s own, which tells a viewer from a developer who may not mint', async () => {
      /** `readSpend`, `readWorkspaceSpend` and `mintKeys`, and the workspace report's status. */
      const spend = async (reader: Api, workspaceId: string) => {
        const access = (await ok(await reader.get(`/control/v1/workspaces/${workspaceId}`)))['access'] as Body;
        return [access['readSpend'], access['readWorkspaceSpend'], access['mintKeys'], (await reader.get(`/control/v1/workspaces/${workspaceId}/spend-report`)).status];
      };
      assert.deepEqual(await spend(tariq, nw.support), [true, true, true, 200], 'an admin');
      assert.deepEqual(await spend(dan, nw.search), [true, false, false, 200], 'a developer reads their own keys\' spend, not the workspace\'s, and mints only their own keys');

      const roles = (assignments: readonly Body[]) => nw.priya.put(`/control/v1/users/${DAN}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: nw.search } }, ...assignments] });
      await ok(await roles([{ role: 'workspace_viewer', scope: { workspaceId: nw.support } }]));
      try {
        assert.deepEqual(await spend(dan, nw.support), [true, true, false, 200], 'a viewer');
      } finally {
        await ok(await roles([]));
      }
    });

    it('shows its people and administrators only to readers of its people, and its bindings only to who may change them', async () => {
      const path = `/control/v1/workspaces/${nw.support}`;
      const bound = { providerId: 'okta', group: 'support-devs', role: 'developer' };
      const bind = (bindings: readonly Body[]) => reviewThenApply((query, extra) => nw.priya.put(`${path}/idp-bindings${query}`, { bindings, ...extra }));
      const roles = (assignments: readonly Body[]) => nw.priya.put(`/control/v1/users/${DAN}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: nw.search } }, ...assignments] });
      await bind([bound]);
      await ok(await roles([{ role: 'workspace_viewer', scope: { workspaceId: nw.support } }]));
      try {
        const seen = async (reader: Api) => {
          const detail = await ok(await reader.get(path));
          return { bindings: detail['idpBindings'] ?? 'absent', admins: detail['delegatedTo'], people: (detail['counts'] as Body)['people'] };
        };
        // Tariq, Grace and Dan.
        const people = 3;
        assert.deepEqual(await seen(await as(harness, GRACE)), { bindings: 'absent', admins: [], people: 0 }, 'a developer');
        assert.deepEqual(await seen(dan), { bindings: 'absent', admins: [], people: 0 }, 'a workspace viewer');
        assert.deepEqual(await seen(erin), { bindings: 'absent', admins: ['Tariq'], people }, 'an org viewer reads people, and changes no binding');
        assert.deepEqual(await seen(tariq), { bindings: [bound], admins: ['Tariq'], people }, 'its admin');
        assert.deepEqual(await seen(nw.priya), { bindings: [bound], admins: ['Tariq'], people }, 'the org');
      } finally {
        await ok(await roles([]));
        await bind([]);
      }
    });
  });


  describe('PATCH /workspaces/:id', () => {
    it('renames a workspace but never changes its slug, so no slug is given up to be taken again', async () => {
      const renamed = await ok(await nw.priya.patch('/control/v1/workspaces/ws_default', { name: 'My projects' }));
      assert.equal(renamed['name'], 'My projects');
      await ok(await nw.priya.patch('/control/v1/workspaces/ws_default', { name: 'Default' }));
      const alpha = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Alpha', slug: 'alpha' }), 201))['id']);
      for (const workspaceId of ['ws_default', alpha]) {
        const moved = await refusal(await nw.priya.patch(`/control/v1/workspaces/${workspaceId}`, { slug: 'renamed' }));
        assert.deepEqual([moved.status, moved.code, moved.body['error']], [400, 'validation_failed', { message: 'a workspace keeps the slug it was created with; rename it instead', type: 'invalid_request_error', code: 'validation_failed', param: 'slug' }]);
      }
      assert.equal((await ok(await nw.priya.patch(`/control/v1/workspaces/${alpha}`, { slug: 'alpha', name: 'Alpha one' })))['slug'], 'alpha', 'its own slug, sent back, is no change');
      assert.equal((await refusal(await nw.priya.post('/control/v1/workspaces', { name: 'Alpha two', slug: 'alpha' }))).code, 'slug_taken');
      await reviewThenApply((query, extra) => nw.priya.post(`/control/v1/workspaces/${alpha}/archive${query}`, extra));
      assert.equal((await refusal(await nw.priya.post('/control/v1/workspaces', { name: 'Alpha three', slug: 'alpha' }))).code, 'slug_taken', 'an archived workspace keeps its slug too');
    });


    it('is the org\'s', async () => {
      assert.equal((await tariq.patch(`/control/v1/workspaces/${nw.support}`, { name: 'Mine now' })).status, 403);
    });
  });

  describe('PUT /workspaces/:id/guardrail (reviewed)', () => {
    it('reviews a reduction: a dry run writes nothing, no acknowledgement is 409 review_required, a wrong one review_stale', async () => {
      const key = await mint(nw.priya, { name: 'search-prod', owner: { kind: 'service', workspaceId: nw.search }, allowedModels: [servedModel().model, otherModel()] });
      const revision = harness.runtime.service.model().revision;
      const path = `/control/v1/workspaces/${nw.search}/guardrail`;
      const preview = await ok(await nw.priya.put(`${path}?dryRun=true`, { guardrail: { models: [servedModel().model] } }));
      const review = preview['review'] as Body;
      assert.deepEqual((review['keysLosingModels'] as Body[]).map((entry) => [entry['keyId'], entry['after']]), [[key.id, [servedModel().model]]]);
      assert.equal(review['requiresAcknowledgment'], true);
      assert.equal(harness.runtime.service.model().revision, revision, 'a dry run writes nothing');

      const unacknowledged = await refusal(await nw.priya.put(path, { guardrail: { models: [servedModel().model] } }));
      assert.deepEqual([unacknowledged.status, unacknowledged.code], [409, 'review_required']);
      assert.equal(((unacknowledged.body['error'] as Body)['review'] as Body)['digest'], review['digest']);
      assert.match(String((unacknowledged.body['error'] as Body)['message']), /^this change reduces access:/u);
      const wrong = await refusal(await nw.priya.put(path, { guardrail: { models: [servedModel().model] }, acknowledge: `sha256:${'0'.repeat(64)}` }));
      assert.deepEqual([wrong.status, wrong.code], [409, 'review_stale']);
      assert.equal(harness.runtime.service.model().revision, revision, 'nothing was written');

      const applied = await ok(await nw.priya.put(path, { guardrail: { models: [servedModel().model] }, acknowledge: review['digest'] }));
      assert.deepEqual(((applied['workspace'] as Body)['guardrail'] as Body)['models'], [servedModel().model]);
      const events = await journaled(harness, (record) => (record['data'] as Body | undefined)?.['action'] === 'workspace.guardrail_update' && (record['correlation'] as Body | undefined)?.['correlationId'] === review['digest']);
      assert.ok(events.length > 0, 'the event carries the review digest');
    });


    it('keeps a review valid while it is read: the clock moving within the day does not stale it, remediation included', async () => {
      const key = await mint(nw.priya, { name: 'long-lived', owner: { kind: 'service', workspaceId: nw.sandbox } });
      const path = `/control/v1/workspaces/${nw.sandbox}/guardrail`;
      const body = { guardrail: { maxKeyLifetimeDays: 30 }, remediation: { clampExpiryDays: 7 } };
      const review = (await ok(await nw.priya.put(`${path}?dryRun=true`, body)))['review'] as Body;
      const effect = (review['remediationEffects'] as Body[]).find((entry) => entry['keyId'] === key.id);
      assert.ok(effect !== undefined, 'the never-expiring key would be shortened');
      harness.now += 2 * 3_600_000;
      try {
        await ok(await nw.priya.put(path, { ...body, acknowledge: review['digest'] }));
        assert.equal(new Date(harness.runtime.service.model().records.get(key.id)!.expiresAt!).toISOString(), effect['shortenedTo']);
        await reviewThenApply((query, extra) => nw.priya.put(`${path}${query}`, { guardrail: {}, ...extra }));
      } finally {
        // The later tests' sessions stepped up at the start.
        harness.now -= 2 * 3_600_000;
      }
    });

  });

  describe('PUT /workspaces/:id/rules (the workspace\'s own, tighten-only)', () => {

    it('refuses rules looser than the guardrail and the org, naming the path', async () => {
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.support}/guardrail${query}`, { guardrail: { maxKeyLifetimeDays: 90 }, ...extra }));
      const wider = await refusal(await tariq.put(`/control/v1/workspaces/${nw.support}/rules`, { rules: { maxKeyLifetimeDays: 365 } }));
      assert.deepEqual([wider.status, wider.code, (wider.body['error'] as Body)['param']], [400, 'policy_widens_parent', 'workspaces.support.rules.maxKeyLifetimeDays']);
    });



    it('judges only what a change writes: an org that tightens past a guardrail leaves other edits alone', async () => {
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { policy: { maxKeyLifetimeDays: 30 }, ...extra }));
      const created = await nw.priya.post('/control/v1/workspaces', { name: 'Unrelated' });
      assert.equal(created.status, 201, 'Support\'s 90-day guardrail is redundant now, not an error');
      const detail = await ok(await tariq.get(`/control/v1/workspaces/${nw.support}`));
      assert.deepEqual((detail['effective'] as Body)['maxKeyLifetimeDays'], { value: 30, source: 'org' });
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { policy: {}, ...extra }));
    });
  });

  describe('pause and resume', () => {
    it('pauses only after a review, refuses new keys and rotation while paused, and still revokes', async () => {
      const initech = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Initech', purpose: 'project' }), 201))['id']);
      const key = await mint(nw.priya, { name: 'initech-app', owner: { kind: 'service', workspaceId: initech } });
      const spare = await mint(nw.priya, { name: 'initech-spare', owner: { kind: 'service', workspaceId: initech } });
      const path = `/control/v1/workspaces/${initech}/pause`;
      const preview = (await ok(await nw.priya.post(`${path}?dryRun=true`, { reason: 'security review' })))['review'] as Body;
      assert.deepEqual((preview['keysSuspended'] as Body[]).map((entry) => entry['keyId']).sort(), [key.id, spare.id].sort());
      assert.equal((await refusal(await nw.priya.post(path, { reason: 'security review' }))).code, 'review_required');
      const paused = await ok(await nw.priya.post(path, { reason: 'security review', acknowledge: preview['digest'] }));
      assert.deepEqual([(paused['workspace'] as Body)['status'], (paused['workspace'] as Body)['statusReason']], ['paused', 'security review']);
      assert.equal((await refusal(await nw.priya.post('/control/v1/inference-keys', { name: 'more', owner: { kind: 'service', workspaceId: initech }, allowedModels: null }))).code, 'workspace_paused');
      assert.equal((await refusal(await nw.priya.post(`/control/v1/inference-keys/${key.id}/rotate`, {}))).code, 'workspace_paused');
      await ok(await nw.priya.post(`/control/v1/inference-keys/${spare.id}/revoke`, {}));
      assert.equal((await tariq.post(`/control/v1/workspaces/${initech}/resume`, {})).status, 403, 'pausing and resuming are the org\'s');
      const dry = await ok(await nw.priya.post(`/control/v1/workspaces/${initech}/resume?dryRun=true`, {}));
      assert.equal(dry['object'], 'access_review_preview');
      assert.equal((await ok(await nw.priya.get(`/control/v1/workspaces/${initech}`)))['status'], 'paused', 'a dry run resumes nothing');
      const resumed = await ok(await nw.priya.post(`/control/v1/workspaces/${initech}/resume`, {}));
      assert.equal(resumed['status'], 'active');
    });

    it('refuses a resume body with unknown fields or that is not an object, paused or not', async () => {
      const lumon = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Lumon', purpose: 'project' }), 201))['id']);
      const resume = `/control/v1/workspaces/${lumon}/resume`;
      const refused = async (body: unknown) => {
        const { status, code, body: reply } = await refusal(await nw.priya.post(resume, body));
        return [status, code, (reply['error'] as Body)['param']];
      };
      assert.deepEqual(await refused({ reason: 'back to work' }), [400, 'validation_failed', 'reason'], 'an active workspace');
      assert.deepEqual(await refused(['acknowledge']), [400, 'validation_failed', 'body']);
      const pause = `/control/v1/workspaces/${lumon}/pause`;
      const preview = (await ok(await nw.priya.post(`${pause}?dryRun=true`, {})))['review'] as Body;
      await ok(await nw.priya.post(pause, { acknowledge: preview['digest'] }));
      assert.deepEqual(await refused({ reason: 'back to work' }), [400, 'validation_failed', 'reason'], 'a paused workspace');
      assert.equal((await ok(await nw.priya.get(`/control/v1/workspaces/${lumon}`)))['status'], 'paused', 'a refused resume changes nothing');
    });
  });

  describe('archive and restore', () => {
    /** What each committed event of this action on the workspace says it changed. */
    const changedFields = async (action: string, workspaceId: string) => (await journaled(harness, (record) => record['eventType'] === 'control.change.completed' && (record['data'] as Body)['action'] === action && (record['resource'] as Body)['id'] === workspaceId))
      .map((record) => (record['data'] as Body)['changedFields']);

    it('refuses a workspace that still holds keys, and the Default one', async () => {
      const busy = await refusal(await nw.priya.post(`/control/v1/workspaces/${nw.search}/archive`, {}));
      assert.equal(busy.code, 'workspace_not_empty');
      assert.equal((await refusal(await nw.priya.post('/control/v1/workspaces/ws_default/archive', {}))).code, 'default_workspace_protected');
    });

    it('archives an empty workspace after a review naming who loses access and which admin keys go', async () => {
      const temp = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Temp' }), 201))['id']);
      await ok(await nw.priya.put(`/control/v1/users/${FRANK}/role-assignments`, { assignments: [{ role: 'workspace_viewer', scope: { workspaceId: temp } }] }));
      const automation = await mintManagementKey(harness, [{ permissions: ['workspaces.read'], scope: { workspaceIds: [temp] } }], { kind: 'service', userId: null, workspaceId: temp });
      const { review } = await reviewThenApply((query, extra) => nw.priya.post(`/control/v1/workspaces/${temp}/archive${query}`, extra));
      const details = review['details'] as Body;
      assert.deepEqual((details['peopleLosingAccess'] as Body[]).map((entry) => entry['userId']), [FRANK]);
      assert.deepEqual((details['adminKeysRevoked'] as Body[]).map((entry) => entry['keyId']), [automation.keyId]);
      assert.equal(harness.runtime.service.model().records.get(automation.keyId)?.status, 'revoked');
      assert.equal((await api(harness, bearer(automation.token)).get('/control/v1/workspaces')).status, 401);
      assert.ok(!(harness.runtime.service.model().identity.assignments.get(FRANK) ?? []).some((assignment) => assignment.scope.workspaceId === temp));
      assert.equal((await refusal(await nw.priya.post('/control/v1/inference-keys', { name: 'late', owner: { kind: 'service', workspaceId: temp }, allowedModels: null }))).code, 'unknown_workspace');
      const dry = await ok(await nw.priya.post(`/control/v1/workspaces/${temp}/restore?dryRun=true`, {}));
      assert.equal(dry['object'], 'access_review_preview');
      assert.equal((await ok(await nw.priya.get(`/control/v1/workspaces/${temp}`)))['status'], 'archived', 'a dry run restores nothing');
      const restored = await ok(await nw.priya.post(`/control/v1/workspaces/${temp}/restore`, {}));
      assert.equal(restored['status'], 'active');
      assert.deepEqual(await changedFields('workspace.archive', temp), [['workspaceStatus', 'idpBindings', 'roleAssignments']], 'the archive removed a role');
      assert.deepEqual(await changedFields('workspace.restore', temp), [['workspaceStatus']], 'the restore found none to remove');
    });


    /** The roles a person holds in a workspace, as the model has them. */
    const rolesIn = (userId: string, workspaceId: string) => (harness.runtime.service.model().identity.assignments.get(userId) ?? []).filter((assignment) => assignment.scope.workspaceId === workspaceId).map((assignment) => assignment.role);
    const archive = (caller: Api, workspaceId: string) => reviewThenApply((query, extra) => caller.post(`/control/v1/workspaces/${workspaceId}/archive${query}`, extra));
    const inviteToken = (url: unknown) => String(url).slice(String(url).indexOf('#invite=') + '#invite='.length);
    const acceptInvite = (url: unknown, email: string) => harness.request('/auth/v1/invites/accept', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token: inviteToken(url), displayName: 'Sam Rivera', password: GOOD_PASSWORD, email }) });
    const inspectInvite = (url: unknown) => harness.request('/auth/v1/invites/inspect', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token: inviteToken(url) }) });
    const inviteStatuses = async (caller: Api, ids: readonly unknown[]) => ((await ok(await caller.get('/control/v1/invites')))['data'] as Body[]).filter((entry) => ids.includes(entry['id'])).map((entry) => [entry['id'], entry['status']]).sort();
    const invitesInto = async (caller: Api, workspaceId: string) => ((await ok(await caller.get('/control/v1/invites')))['data'] as Body[]).filter((entry) => (entry['target'] as Body)['workspaceId'] === workspaceId).map((entry) => [entry['id'], entry['status']]).sort();

    it('refuses a role in an archived workspace, or in one that never existed, to every writer, so a restore has none to bring back', async () => {
      const lab = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Lab' }), 201))['id']);
      await archive(nw.priya, lab);
      // A role there grants nothing, so the subset rule and the admin-grade
      // gate have nothing to judge: an Owner, a key holding only
      // users.manage and the Owner's session too old to step up are all
      // refused for the workspace alone.
      const narrow = await mintManagementKey(harness, [{ permissions: ['users.read', 'users.manage'], scope: {} }]);
      const stale = api(harness, await signIn(harness, PRIYA, harness.now - STEP_UP_WINDOW_MS - 1));
      for (const writer of [nw.priya, api(harness, bearer(narrow.token)), stale]) {
        const refused = await refusal(await writer.put(`/control/v1/users/${FRANK}/role-assignments`, { assignments: [{ role: 'workspace_admin', scope: { workspaceId: lab } }] }));
        assert.deepEqual([refused.status, refused.code, (refused.body['error'] as Body)['param']], [409, 'workspace_archived', 'scope.workspaceId']);
      }
      const ghost = await refusal(await nw.priya.put(`/control/v1/users/${FRANK}/role-assignments`, { assignments: [{ role: 'workspace_viewer', scope: { workspaceId: UNKNOWN_WORKSPACE } }] }));
      assert.deepEqual([ghost.status, ghost.code, (ghost.body['error'] as Body)['param']], [400, 'unknown_workspace', 'scope.workspaceId']);
      assert.deepEqual([...rolesIn(FRANK, lab), ...rolesIn(FRANK, UNKNOWN_WORKSPACE)], []);

      const restored = await ok(await nw.priya.post(`/control/v1/workspaces/${lab}/restore`, {}));
      assert.equal((restored['counts'] as Body)['people'], 0);
    });

    it('keeps a leaked admin key from minting a workspace admin by archiving a workspace, assigning into it and restoring it', async () => {
      const minted = await ok(await master(harness).post('/control/v1/management-keys', { name: 'leaked admin', preset: 'admin', owner: { kind: 'none', userId: null, workspaceId: null } }), 201);
      const key = api(harness, bearer(String(minted['token'])));
      const shadow = String((await ok(await key.post('/control/v1/workspaces', { name: 'Shadow' }), 201))['id']);
      // In an open workspace, an admin-grade role is refused outright to a key.
      const inOpen = await refusal(await key.put(`/control/v1/users/${FRANK}/role-assignments`, { assignments: [{ role: 'workspace_admin', scope: { workspaceId: shadow } }] }));
      assert.deepEqual([inOpen.status, inOpen.code], [403, 'session_required']);
      await archive(key, shadow);
      const inArchived = await refusal(await key.put(`/control/v1/users/${FRANK}/role-assignments`, { assignments: [{ role: 'workspace_admin', scope: { workspaceId: shadow } }] }));
      assert.deepEqual([inArchived.status, inArchived.code], [409, 'workspace_archived']);
      const restored = await ok(await key.post(`/control/v1/workspaces/${shadow}/restore`, {}));
      assert.equal((restored['counts'] as Body)['people'], 0);
      assert.deepEqual(rolesIn(FRANK, shadow), []);
      const me = await ok(await (await as(harness, FRANK)).get('/control/v1/me'));
      assert.equal((me['grants'] as Body[]).some((grant) => JSON.stringify((grant['scope'] as Body)['workspaceIds']) === JSON.stringify([shadow])), false, 'Frank holds nothing there');
    });

    it('revokes the invites into an archived workspace and lists them in its review, an invitee\'s address only to whoever reads its people; a restore brings none back', async () => {
      const priya = await as(harness, PRIYA);
      const lab = String((await ok(await priya.post('/control/v1/workspaces', { name: 'Invites lab' }), 201))['id']);
      const admin = await ok(await priya.post('/control/v1/invites', { email: 'sam@example.test', target: { workspaceId: lab, role: 'admin' } }), 201);
      const developer = await ok(await priya.post('/control/v1/invites', { target: { workspaceId: lab, role: 'developer' } }), 201);
      const elsewhere = await ok(await priya.post('/control/v1/invites', { target: { workspaceId: nw.support, role: 'viewer' } }), 201);
      const revoked = [
        { inviteId: admin['id'], targetLabel: 'Admin of Invites lab', email: 'sam@example.test' },
        { inviteId: developer['id'], targetLabel: 'Developer of Invites lab', email: null },
      ].sort((left, right) => (String(left.inviteId) < String(right.inviteId) ? -1 : 1));

      // A key that may archive but not read people sees which invites go, not who they were for.
      const archiver = await mintManagementKey(harness, [{ permissions: ['workspaces.read', 'workspaces.manage'], scope: {} }]);
      const keyPreview = await ok(await api(harness, bearer(archiver.token)).post(`/control/v1/workspaces/${lab}/archive?dryRun=true`, {}));
      assert.deepEqual(((keyPreview['review'] as Body)['details'] as Body)['invitesRevoked'], revoked.map((entry) => ({ ...entry, email: null })));

      const { review } = await archive(priya, lab);
      assert.deepEqual((review['details'] as Body)['invitesRevoked'], revoked);
      assert.deepEqual(await inviteStatuses(priya, [admin['id'], developer['id'], elsewhere['id']]), [[admin['id'], 'revoked'], [developer['id'], 'revoked'], [elsewhere['id'], 'pending']].sort());
      for (const response of [await inspectInvite(developer['url']), await acceptInvite(admin['url'], 'sam@example.test')]) {
        assert.deepEqual([response.status, (await refusal(response)).code], [410, 'invite_revoked']);
      }

      await ok(await priya.post(`/control/v1/workspaces/${lab}/restore`, {}));
      const late = await acceptInvite(admin['url'], 'sam@example.test');
      assert.deepEqual([late.status, (await refusal(late)).code], [410, 'invite_revoked']);
      assert.equal([...harness.runtime.service.model().identity.users.values()].some((user) => user.email === 'sam@example.test'), false);
    });

    it('leaves an invite into the workspace that has already expired out of the archive: not listed, not revoked, still expired', async () => {
      const lab = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Lapsed lab' }), 201))['id']);
      const lapsed = await ok(await nw.priya.post('/control/v1/invites', { target: { workspaceId: lab, role: 'developer' }, expiresInHours: 1 }), 201);
      harness.now += 2 * 3_600_000;
      try {
        const priya = await as(harness, PRIYA);
        const live = await ok(await priya.post('/control/v1/invites', { target: { workspaceId: lab, role: 'viewer' } }), 201);
        const { review } = await archive(priya, lab);
        assert.deepEqual(((review['details'] as Body)['invitesRevoked'] as Body[]).map((entry) => entry['inviteId']), [live['id']]);
        assert.deepEqual(await invitesInto(priya, lab), [[lapsed['id'], 'expired'], [live['id'], 'revoked']].sort());
      } finally {
        harness.now -= 2 * 3_600_000;
      }
    });

    it('refuses an invite into a workspace that is no longer open even when the archive missed it, and a restore revokes it', async () => {
      const priya = await as(harness, PRIYA);
      const lab = String((await ok(await priya.post('/control/v1/workspaces', { name: 'Escaped lab' }), 201))['id']);
      const created = await ok(await priya.post('/control/v1/invites', { target: { workspaceId: lab, role: 'developer' } }), 201);
      await archive(priya, lab);
      // Put back as pending: an invite written while the archive was in
      // flight, or before archives revoked invites.
      const stored = (await harness.store.getEntity('identity', 'invite', String(created['id'])))!;
      const { recordRevision, ...entity } = stored;
      await harness.store.commit(randomUUID(), [{ op: 'put_entity', entity: { ...entity, status: 'pending' }, expectedRevision: recordRevision }]);
      const service = harness.runtime.service;
      await service.serialiser.run(() => service.refreshUnserialized());
      for (const response of [await inspectInvite(created['url']), await acceptInvite(created['url'], 'kim@example.test')]) {
        const refused = await refusal(response);
        assert.deepEqual([response.status, refused.code, (refused.body['error'] as Body)['message']], [410, 'invite_revoked', 'the workspace this invite is for was archived']);
      }
      // Listed as what it is, revoked, and not among the pending ones, though the store still marks it pending.
      assert.deepEqual(await inviteStatuses(priya, [created['id']]), [[created['id'], 'revoked']]);
      const pending = ((await ok(await priya.get('/control/v1/invites?status=pending')))['data'] as Body[]).map((entry) => entry['id']);
      assert.equal(pending.includes(created['id']), false);
      const revoked = ((await ok(await priya.get('/control/v1/invites?status=revoked')))['data'] as Body[]).map((entry) => entry['id']);
      assert.equal(revoked.includes(created['id']), true);
      await ok(await priya.post(`/control/v1/workspaces/${lab}/restore`, {}));
      assert.deepEqual(await inviteStatuses(priya, [created['id']]), [[created['id'], 'revoked']]);
      assert.equal((await acceptInvite(created['url'], 'kim@example.test')).status, 410);
      assert.equal([...harness.runtime.service.model().identity.users.values()].some((user) => user.email === 'kim@example.test'), false);
    });

    it('refuses, as revoked, an invite whose workspace is archived after its accept was checked and before it commits', async () => {
      const priya = await as(harness, PRIYA);
      const lab = String((await ok(await priya.post('/control/v1/workspaces', { name: 'Racing lab' }), 201))['id']);
      const created = await ok(await priya.post('/control/v1/invites', { target: { workspaceId: lab, role: 'developer' } }), 201);
      // The accept waits for the serialiser while the archive commits, and
      // the invite escapes its revocation.
      const service = harness.runtime.service as { mutate: typeof harness.runtime.service.mutate };
      const mutate = service.mutate;
      let raced = false;
      service.mutate = async (actor, mutation, options) => {
        if (mutation.action === 'invite.accept' && !raced) {
          raced = true;
          await archive(priya, lab);
          const { recordRevision, ...entity } = (await harness.store.getEntity('identity', 'invite', String(created['id'])))!;
          await harness.store.commit(randomUUID(), [{ op: 'put_entity', entity: { ...entity, status: 'pending' }, expectedRevision: recordRevision }]);
          await harness.runtime.service.serialiser.run(() => harness.runtime.service.refreshUnserialized());
        }
        return mutate(actor, mutation, options);
      };
      const response = await (async () => {
        try {
          return await acceptInvite(created['url'], 'lee@example.test');
        } finally {
          service.mutate = mutate;
        }
      })();
      assert.ok(raced, 'the archive landed between the check and the commit');
      const refused = await refusal(response);
      assert.deepEqual([response.status, refused.code, (refused.body['error'] as Body)['message']], [410, 'invite_revoked', 'the workspace this invite is for was archived']);
      assert.equal([...harness.runtime.service.model().identity.users.values()].some((user) => user.email === 'lee@example.test'), false);
    });

    it('refuses to regenerate an expired admin invite into a workspace archived while the regenerate waits to commit', async () => {
      const lab = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Regenerated lab' }), 201))['id']);
      const lapsed = await ok(await nw.priya.post('/control/v1/invites', { email: 'ada@example.test', target: { workspaceId: lab, role: 'admin' }, expiresInHours: 1 }), 201);
      harness.now += 2 * 3_600_000;
      // The archive leaves the expired invite alone, and authorizing the
      // regenerate again over the archive takes its admin grade from the
      // stored invite without reading its target: writing the new invite is
      // the first step to meet the archived workspace.
      const service = harness.runtime.service as { mutate: typeof harness.runtime.service.mutate };
      const mutate = service.mutate;
      try {
        const priya = await as(harness, PRIYA);
        let raced = false;
        service.mutate = async (actor, mutation, options) => {
          if (mutation.action === 'invite.create' && !raced) {
            raced = true;
            await archive(priya, lab);
          }
          return mutate(actor, mutation, options);
        };
        const refused = await refusal(await priya.post(`/control/v1/invites/${String(lapsed['id'])}/regenerate`, {}));
        assert.ok(raced, 'the archive landed while the regenerate waited');
        assert.deepEqual([refused.status, refused.code], [409, 'workspace_archived']);
        assert.deepEqual(await invitesInto(priya, lab), [[lapsed['id'], 'expired']]);
      } finally {
        service.mutate = mutate;
        harness.now -= 2 * 3_600_000;
      }
    });


  });

  describe('PUT /workspaces/:id/idp-bindings', () => {
    const bindings = (role: string) => ({ bindings: [{ providerId: 'okta', group: 'support-leads', role }] });

    it('is a person\'s stepped-up session only: a bearer key, even the master key, is refused', async () => {
      assert.equal((await refusal(await master(harness).put(`/control/v1/workspaces/${nw.support}/idp-bindings`, bindings('admin')))).code, 'session_required');
      const stale = api(harness, await signIn(harness, PRIYA, harness.now - STEP_UP_WINDOW_MS - 1));
      assert.equal((await refusal(await stale.put(`/control/v1/workspaces/${nw.support}/idp-bindings`, bindings('admin')))).code, 'reauthentication_required');
    });

    it('asks for an acknowledgement of a binding that only widens access without saying it reduces access', async () => {
      const preview = (await ok(await nw.priya.put(`/control/v1/workspaces/${nw.support}/idp-bindings?dryRun=true`, bindings('viewer'))))['review'] as Body;
      assert.deepEqual([(preview['widening'] as Body[]).length > 0, preview['bindingsNarrowed'], preview['requiresAcknowledgment']], [true, [], true]);
      const refused = await refusal(await nw.priya.put(`/control/v1/workspaces/${nw.support}/idp-bindings`, bindings('viewer')));
      assert.deepEqual([refused.status, refused.code, (refused.body['error'] as Body)['message']],
        [409, 'review_required', 'this kind of change is always reviewed: review it, then send its digest as acknowledge']);
    });




    it('refuses a developer, and every workspace admin once the org locks bindings', async () => {
      assert.equal((await dan.put(`/control/v1/workspaces/${nw.search}/idp-bindings`, bindings('viewer'))).status, 403);
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { lockIdpBindings: true, ...extra }));
      assert.equal((await tariq.put(`/control/v1/workspaces/${nw.support}/idp-bindings`, bindings('viewer'))).status, 403);
      await ok(await nw.priya.put('/control/v1/policy', { lockIdpBindings: false }));
    });
  });

  describe('POST /workspaces/:id/key-preview', () => {

    it('answers a key the policy refuses with the mint\'s refusal as its own reply, not as an error', async () => {
      const orgModels = (models: readonly string[] | null) => reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { policy: models === null ? {} : { models }, ...extra }));
      await orgModels([servedModel().model]);
      try {
        const preview = await ok(await tariq.post(`/control/v1/workspaces/${nw.support}/key-preview`, { allowedModels: [otherModel()] }), 200);
        assert.equal(preview['allowed'], false);
        assert.deepEqual(preview['refusal'], { code: 'exceeds_policy', message: `none of these models is allowed in Support: ${servedModel().model}`, param: 'allowedModels' });
        assert.equal(typeof preview['effective'], 'object');
      } finally {
        await orgModels(null);
      }
    });

    it('refuses what the mint refuses, as the mint does: a rate above the maximum, and an empty, unknown or repeated model list', async () => {
      const drafts: readonly { readonly allowedModels: readonly string[] | null; readonly rpm: number | null }[] = [
        { allowedModels: null, rpm: 1_000_001 },
        { allowedModels: [], rpm: null },
        { allowedModels: ['no-such-model'], rpm: null },
        { allowedModels: [servedModel().model, servedModel().model], rpm: null },
      ];
      for (const draft of drafts) {
        const preview = await ok(await nw.priya.post(`/control/v1/workspaces/${nw.search}/key-preview`, { owner: 'workspace', ...draft }), 200);
        const minted = await refusal(await nw.priya.post('/control/v1/inference-keys', { name: 'refused', owner: { kind: 'service', workspaceId: nw.search }, allowedModels: draft.allowedModels, limits: { rpm: draft.rpm } }));
        const refused = preview['refusal'] as Body | undefined;
        const mintError = minted.body['error'] as Body;
        assert.equal(preview['allowed'], false, JSON.stringify(draft));
        assert.deepEqual([refused?.['code'], refused?.['param']], [mintError['code'], mintError['param']], `the preview refuses ${JSON.stringify(draft)} as the mint does`);
      }
      const fits = await ok(await nw.priya.post(`/control/v1/workspaces/${nw.search}/key-preview`, { owner: 'workspace', allowedModels: [servedModel().model], rpm: 1_000_000 }), 200);
      assert.equal(fits['allowed'], true, 'the maximum itself is allowed');
    });


    it('refuses a key past its holder\'s cap with the mint\'s own refusal, and allows it again once one is revoked', async () => {
      const grace = await as(harness, GRACE);
      const owner = { kind: 'personal', userId: GRACE, workspaceId: nw.support } as const;
      const held = countHolderKeys(harness.runtime.service.model().records.values(), { keyId: '', type: 'inference', owner }, harness.now);
      const seeded: string[] = [];
      const preview = async () => ok(await grace.post(`/control/v1/workspaces/${nw.support}/key-preview`, { templateId: 'coding-agent', expiresIn: 'never' }), 200);
      try {
        for (let index = held; index < DEVELOPER_MAX_KEYS; index += 1) seeded.push((await mint(grace, { name: `grace-${index}`, owner, expiresIn: 'never' })).id);
        const capped = { code: 'permission_denied', message: `this account may hold at most ${DEVELOPER_MAX_KEYS} keys of its own; revoke one first` };
        const refused = await preview();
        assert.deepEqual([refused['allowed'], refused['refusal']], [false, capped]);
        const minted = await refusal(await grace.post('/control/v1/inference-keys', { name: 'one-too-many', allowedModels: null, owner, expiresIn: 'never' }));
        assert.deepEqual([minted.status, minted.code, (minted.body['error'] as Body)['message']], [403, capped.code, capped.message], 'the mint refuses it as the preview said');
        await ok(await grace.post(`/control/v1/inference-keys/${seeded.pop()}/revoke`, {}));
        assert.equal((await preview())['allowed'], true, 'a revoked key holds no place');
      } finally {
        for (const keyId of seeded) await ok(await grace.post(`/control/v1/inference-keys/${keyId}/revoke`, {}));
      }
    });


    it('refuses a preview wherever the mint is refused, with the mint\'s 403', async () => {
      const denied = (refused: { readonly status: number; readonly code: string; readonly body: Body }) => [refused.status, refused.code, (refused.body['error'] as Body)['permission']];
      const workspaceKey = await refusal(await dan.post(`/control/v1/workspaces/${nw.search}/key-preview`, { owner: 'workspace' }));
      const workspaceMint = await refusal(await dan.post('/control/v1/inference-keys', { name: 'x', allowedModels: null, owner: { kind: 'service', workspaceId: nw.search } }));
      assert.deepEqual(denied(workspaceKey), [403, 'permission_denied', 'inference_keys.manage'], 'a developer previews no workspace key');
      assert.deepEqual(denied(workspaceMint), denied(workspaceKey));
      const outside = await refusal(await dan.post(`/control/v1/workspaces/${nw.support}/key-preview`, {}));
      const unknown = await refusal(await dan.post(`/control/v1/workspaces/${UNKNOWN_WORKSPACE}/key-preview`, {}));
      assert.deepEqual(denied(outside), [403, 'permission_denied', 'inference_keys.manage']);
      assert.deepEqual(outside.body, unknown.body);
    });
  });



  describe('policy files', () => {
    const plan = (caller: Api, document: string) => caller.post('/control/v1/policy/plan', { document });
    const exported = async () => (await nw.priya.get('/control/v1/policy/export')).text();


    it('is planned and applied from a person\'s session only', async () => {
      assert.equal((await refusal(await plan(master(harness), 'version: 1\norg: {}\n'))).code, 'session_required');
      const key = await mintManagementKey(harness, [{ permissions: ['workspaces.read', 'workspaces.manage'], scope: {} }], { kind: 'none', userId: null, workspaceId: null });
      assert.equal((await refusal(await plan(api(harness, bearer(key.token)), 'version: 1\norg: {}\n'))).status, 403, 'policy.apply cannot be held by a key');
      assert.equal((await tariq.post('/control/v1/policy/plan', { document: 'version: 1\norg: {}\n' })).status, 403);
    });

    it('refuses unknown fields, secrets, prototype keys, alias bombs, duplicate keys and oversize files, with the line and column', async () => {
      const secret = await refusal(await plan(nw.priya, 'version: 1\norg:\n  policy: {}\nworkspaces:\n  - slug: acme2\n    name: Acme\n    token: tokedex_ik_nope\n'));
      assert.deepEqual([secret.code, (secret.body['error'] as Body)['line'], (secret.body['error'] as Body)['path']], ['policy_file_invalid', 7, 'workspaces[0].token']);
      assert.match(String((secret.body['error'] as Body)['message']), /never carry secrets/);
      const billed = await refusal(await plan(nw.priya, 'version: 1\norg:\n  policy: {}\nworkspaces:\n  - slug: acme2\n    name: Acme\n    billing: { reference: PO-1 }\n'));
      assert.deepEqual([billed.code, (billed.body['error'] as Body)['path']], ['policy_file_invalid', 'workspaces[0].billing'], 'a workspace carries no billing');
      assert.equal((await refusal(await plan(nw.priya, 'version: 1\norg:\n  policy: {}\nworkspaces:\n  - slug: acme2\n    name: Acme\n    purpose: client\n'))).code, 'policy_file_invalid', 'client is no purpose');
      assert.equal((await refusal(await plan(nw.priya, 'version: 1\norg:\n  __proto__: { policy: {} }\n'))).code, 'policy_file_invalid');
      const letters = 'abcdefghijklmn';
      const bomb = ['a: &a [x, x, x, x, x, x, x, x, x, x]', ...Array.from({ length: 12 }, (_, index) => `${letters[index + 1]}: &${letters[index + 1]} [*${letters[index]}, *${letters[index]}, *${letters[index]}, *${letters[index]}, *${letters[index]}]`)].join('\n');
      assert.equal((await refusal(await plan(nw.priya, bomb))).code, 'policy_file_invalid');
      assert.equal((await refusal(await plan(nw.priya, 'version: 1\nversion: 1\n'))).code, 'policy_file_invalid', 'duplicate keys');
      assert.equal((await refusal(await plan(nw.priya, `version: 1\n# ${'x'.repeat(600 * 1024)}\n`))).code, 'policy_file_invalid', 'size cap');
    });

    it('gives an archived workspace no new binding, as its own route gives it none, and keeps one it already holds', async () => {
      const attic = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Attic' }), 201))['id']);
      await reviewThenApply((query, extra) => nw.priya.post(`/control/v1/workspaces/${attic}/archive${query}`, extra));
      const binding = { providerId: 'okta', group: 'attic-leads', role: 'admin' } as const;
      assert.equal((await refusal(await nw.priya.put(`/control/v1/workspaces/${attic}/idp-bindings`, { bindings: [binding] }))).code, 'workspace_archived');
      const current = await exported();
      const text = current.replace(/(slug: attic\n(?:.*\n)*?\s+idpBindings: )\[\]/, `$1[{ providerId: okta, group: attic-leads, role: admin }]`);
      assert.notEqual(text, current, 'the edit landed');
      const refused = await refusal(await plan(nw.priya, text));
      assert.equal(refused.code, 'policy_file_invalid');
      assert.match(String((refused.body['error'] as Body)['path']), /^workspaces\[\d+\]\.idpBindings\[0\]$/);
      // One archived before this rule, holding a binding a file gave it then,
      // is exported with it, and the export still plans as no change.
      await harness.store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity('ws_01J9ZX0000000000000000DRMT', 'Dormant', { status: 'archived', idpBindings: [binding] }), expectedRevision: null }]);
      const service = harness.runtime.service;
      await service.serialiser.run(() => service.refreshUnserialized());
      const held = await exported();
      assert.match(held, /group: attic-leads/);
      assert.deepEqual((await ok(await plan(nw.priya, held)))['summary'], { create: 0, change: 0, remove: 0 });
      // Its role spelled as the role id, the binding is the one it holds.
      const file = await ok(await nw.priya.get('/control/v1/policy/export?format=json'));
      const dormant = (file['workspaces'] as Body[]).find((workspace) => workspace['name'] === 'Dormant')!;
      const at = `workspaces[${(file['workspaces'] as Body[]).indexOf(dormant)}].idpBindings`;
      const planned = (bindings: readonly Body[]) => {
        dormant['idpBindings'] = bindings;
        return plan(nw.priya, JSON.stringify(file));
      };
      assert.deepEqual((await ok(await planned([{ ...binding, role: 'workspace_admin' }])))['summary'], { create: 0, change: 0, remove: 0 });
      // A binding it does not hold is refused where the file has it, though it sorts first.
      const added = await refusal(await planned([{ ...binding, role: 'workspace_admin' }, { providerId: 'okta', group: 'aaa-leads', role: 'viewer' }]));
      assert.deepEqual([added.code, (added.body['error'] as Body)['path']], ['policy_file_invalid', `${at}[1]`]);
      // So is a new role for the group it binds.
      const changed = await refusal(await planned([{ ...binding, role: 'viewer' }]));
      assert.deepEqual([changed.code, (changed.body['error'] as Body)['path']], ['policy_file_invalid', `${at}[0]`]);
    });

    it('refuses a binding to an unconfigured provider with its line and column', async () => {
      const refused = await refusal(await plan(nw.priya, 'version: 1\norg:\n  policy: {}\nworkspaces:\n  - slug: acme3\n    name: Acme\n    idpBindings:\n      - { providerId: gone, group: x, role: viewer }\n'));
      const error = refused.body['error'] as Body;
      assert.deepEqual([refused.code, error['line'], error['column'], error['path']], ['policy_file_invalid', 8, 23, 'workspaces[0].idpBindings[0].providerId']);
    });

    it('plans a change with its access impact and applies it only against a fresh digest, all or nothing', async () => {
      const current = await exported();
      const text = current.replace(/(slug: sandbox\n(?:.*\n)*?\s+guardrail: )\{\}/, '$1{ models: [fast] }');
      assert.notEqual(text, current, 'the edit landed');
      const document = `${text}  - slug: acme\n    name: Acme\n    purpose: project\n    idpBindings:\n      - { providerId: okta, group: acme-leads, role: admin }\n`;
      const planned = await ok(await plan(nw.priya, document));
      assert.deepEqual(planned['summary'], { create: 1, change: 1, remove: 0 });
      const review = planned['review'] as Body;
      assert.ok((review['widening'] as Body[]).some((entry) => entry['group'] === 'acme-leads'), 'a new binding is flagged as widening');
      assert.equal((await refusal(await nw.priya.post('/control/v1/policy/apply', { document }))).code, 'validation_failed', 'a file is applied only with its digest');
      const dry = await ok(await nw.priya.post('/control/v1/policy/apply?dryRun=true', { document }));
      assert.deepEqual([dry['object'], (dry['review'] as Body)['digest']], ['access_review_preview', review['digest']], 'a dry run needs no digest, and its review is the plan\'s');
      assert.ok(!((await ok(await nw.priya.get('/control/v1/workspaces')))['data'] as Body[]).some((entry) => entry['name'] === 'Acme'), 'and applies nothing');
      await ok(await nw.priya.patch(`/control/v1/workspaces/${nw.sandbox}`, { tags: ['moved'] }));
      assert.equal((await refusal(await nw.priya.post('/control/v1/policy/apply', { document, acknowledge: review['digest'] }))).code, 'review_stale');
      const again = (await ok(await plan(nw.priya, document)))['review'] as Body;
      const applied = await ok(await nw.priya.post('/control/v1/policy/apply', { document, acknowledge: again['digest'] }));
      assert.equal(applied['applied'], 3);
      const names = ((await ok(await nw.priya.get('/control/v1/workspaces')))['data'] as Body[]).map((entry) => entry['name']);
      assert.ok(names.includes('Acme'));
      assert.deepEqual((await ok(await plan(nw.priya, await exported())))['summary'], { create: 0, change: 0, remove: 0 });
    });
  });

  describe('personal access tokens from presets', () => {
    // What the dashboard offers a member: a preset where their roles hold all of it.
    const token = (caller: Api, preset: string, scope?: Body) => caller.post('/control/v1/management-keys', { name: `my ${preset}`, personal: true, preset, expiresIn: '30d', ...(scope === undefined ? {} : { scope }) });


    it('are minted from a workspace preset where the member holds all of it: a developer\'s own keys, an admin\'s whole workspace', async () => {
      assert.equal((await refusal(await token(dan, 'workspace-key-manager', { workspaceIds: [nw.search] }))).code, 'grant_not_permitted', 'a developer holds Search\'s keys for themself only');
      const own = await ok(await token(dan, 'workspace-key-manager', { workspaceIds: [nw.search], userIds: [DAN] }), 201);
      assert.deepEqual(own['preset'], 'workspace-key-manager');
      const admin = await ok(await token(tariq, 'workspace-admin', { workspaceIds: [nw.support] }), 201);
      assert.equal((await refusal(await token(tariq, 'workspace-admin', { workspaceIds: [nw.search] }))).code, 'grant_not_permitted', 'not a workspace they do not run');
      await ok(await dan.post(`/control/v1/management-keys/${String(own['id'])}/revoke`, {}));
      await ok(await tariq.post(`/control/v1/management-keys/${String(admin['id'])}/revoke`, {}));
    });


    it('are minted from an install-wide preset by an org viewer, who holds it all install-wide', async () => {
      const viewer = await ok(await token(erin, 'viewer'), 201);
      await ok(await erin.post(`/control/v1/management-keys/${String(viewer['id'])}/revoke`, {}));
    });
  });

  describe('templates and budgets', () => {

    it('keeps org and workspace budgets and per-key defaults to the policy routes, and a key\'s own budget to the org', async () => {
      const refused = await refusal(await nw.priya.post('/control/v1/budgets', { target: { kind: 'workspace', id: nw.support }, window: 'month', limit: '10.00' }));
      assert.deepEqual([refused.status, refused.code], [409, 'managed_by_workspace_policy']);
      assert.equal((await refusal(await nw.priya.post('/control/v1/budgets', { target: { kind: 'org' }, window: 'month', limit: '10.00' }))).code, 'managed_by_workspace_policy');
      const key = await mint(nw.priya, { name: 'budgeted', owner: { kind: 'service', workspaceId: nw.support } });
      await ok(await api(harness, await signIn(harness, BOB)).post('/control/v1/budgets', { target: { kind: 'key', id: key.id }, window: 'month', limit: '30.00' }), 201);
      assert.equal((await tariq.post('/control/v1/budgets', { target: { kind: 'key', id: key.id }, window: 'week', limit: '1.00' })).status, 403, 'a workspace admin\'s budgets.manage reaches no key\'s budget');
    });


    it('lets a key\'s holder and its workspace read the budget it was minted with, and no one else', async () => {
      const grace = await as(harness, GRACE);
      const own = await mint(dan, { name: 'dan-agent', owner: { kind: 'personal', userId: DAN, workspaceId: nw.search }, extension: { templateId: 'coding-agent' } });
      const held = await mint(tariq, { name: 'support-contractor', owner: { kind: 'service', workspaceId: nw.support }, extension: { templateId: 'contractor' } });
      const listed = async (caller: Api, keyId: string) => ((await ok(await caller.get(`/control/v1/budgets?targetKind=key&targetId=${keyId}`)))['data'] as Body[]).map((budget) => budget['id']);
      const [ownBudget] = await listed(nw.priya, own.id);
      const [heldBudget] = await listed(nw.priya, held.id);
      assert.ok(ownBudget !== undefined && heldBudget !== undefined);
      const read = async (caller: Api, budgetId: unknown) => (await caller.get(`/control/v1/budgets/${String(budgetId)}`)).status;
      try {
        // All read before either key is revoked, since a revocation ends the key's own budget.
        assert.deepEqual(await listed(dan, own.id), [ownBudget], 'a developer reads their own key\'s budget');
        assert.equal(await read(dan, ownBudget), 200);
        const subject = await ok(await dan.get(`/control/v1/spend/subject?keyId=${own.id}`));
        const row = (subject['budgets'] as Body[]).find((budget) => budget['budgetId'] === ownBudget);
        assert.deepEqual([(row?.['scope'] as Body | undefined)?.['kind'], (row?.['limit'] as Body | undefined)?.['amount']], ['key', '500.000000'], 'and sees it in the key\'s own limits');
        assert.deepEqual(await listed(tariq, held.id), [heldBudget], 'a workspace admin reads its workspace key\'s budget');
        assert.equal(await read(tariq, heldBudget), 200);
        for (const [keyId, budgetId] of [[own.id, ownBudget], [held.id, heldBudget]] as const) {
          assert.deepEqual(await listed(grace, keyId), [], 'a developer of the same workspace reads neither a colleague\'s key\'s nor a workspace key\'s');
          assert.equal(await read(grace, budgetId), 404);
          assert.deepEqual(await listed(erin, keyId), [budgetId], 'an org viewer reads every one');
          assert.equal(await read(erin, budgetId), 200);
        }
        assert.equal(await read(dan, heldBudget), 404, 'nor anyone outside the key\'s workspace');
        assert.equal(await read(tariq, ownBudget), 404);
        for (const [caller, budgetId, refused] of [[dan, ownBudget, 403], [tariq, heldBudget, 404]] as const) {
          assert.equal((await caller.patch(`/control/v1/budgets/${String(budgetId)}`, { limit: '500.00' })).status, refused, 'reading it is not writing it');
          assert.equal((await caller.delete(`/control/v1/budgets/${String(budgetId)}`)).status, refused);
        }
      } finally {
        for (const id of [own.id, held.id]) await ok(await nw.priya.post(`/control/v1/inference-keys/${id}/revoke`, {}));
      }
    });
  });

  describe('escalations', () => {
    it('a workspace admin cannot mint an admin key broader or longer-lived than itself, or one for another workspace', async () => {
      const own = await ok(await tariq.post('/control/v1/management-keys', { name: 'support-ci', preset: 'workspace-key-manager', scope: { workspaceIds: [nw.support] }, owner: { kind: 'service', workspaceId: nw.support }, expiresIn: 'never' }), 201);
      assert.deepEqual((own['adjustments'] as Body[]).map((entry) => entry['field']), ['expiresAt'], 'an admin key a workspace owns expires');
      assert.equal((await refusal(await tariq.post('/control/v1/management-keys', { name: 'wide', preset: 'viewer', owner: { kind: 'none' } }))).status, 403);
      const elsewhere = await refusal(await tariq.post('/control/v1/management-keys', { name: 'x', preset: 'workspace-key-manager', scope: { workspaceIds: [nw.search] }, owner: { kind: 'service', workspaceId: nw.search } }));
      assert.equal(elsewhere.status, 403);
      const manager = api(harness, bearer(String(own['token'])));
      assert.equal((await refusal(await manager.post('/control/v1/management-keys', { name: 'up', preset: 'workspace-admin', scope: { workspaceIds: [nw.support] }, owner: { kind: 'service', workspaceId: nw.support } }))).status, 403);
    });


    it('a workspace admin changes roles only inside its workspace, never promotes past itself, and cannot reach an outsider', async () => {
      assert.equal((await tariq.put(`/control/v1/users/${DAN}/role-assignments`, { assignments: [{ role: 'workspace_viewer', scope: { workspaceId: nw.support } }] })).status, 404, 'Dan is not in Support');
      assert.equal((await tariq.put(`/control/v1/users/${GRACE}/role-assignments`, { assignments: [{ role: 'admin' }] })).status, 403);
      await ok(await tariq.put(`/control/v1/users/${GRACE}/role-assignments`, { assignments: [{ role: 'workspace_admin', scope: { workspaceId: nw.support } }] }));
      const people = ((await ok(await tariq.get('/control/v1/users')))['data'] as Body[]).map((entry) => entry['id']);
      assert.deepEqual([...people].sort(), [GRACE, TARIQ].sort(), 'a workspace admin reads only its own people');
      await ok(await nw.priya.put(`/control/v1/users/${GRACE}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: nw.search } }, { role: 'workspace_developer', scope: { workspaceId: nw.support } }] }));
    });


    it('an admin\'s refused promotion of someone past itself leaves a rejected change in the audit log, and changes nothing', async () => {
      const bob = await as(harness, BOB);
      const before = harness.runtime.service.model().identity.assignments.get(DAN);
      const refused = await refusal(await bob.put(`/control/v1/users/${DAN}/role-assignments`, { assignments: [{ role: 'owner' }] }));
      assert.deepEqual([refused.status, refused.code], [403, 'grant_not_permitted'], 'refused inside the change, past the gate');
      const attempt = await journaled(harness, (record) => record['eventType'] === 'control.change.requested' && (record['data'] as Body)['action'] === 'user.roles_set' && (record['actor'] as Body)['id'] === BOB);
      const operations = new Set(attempt.map((record) => (record['correlation'] as Body)['operationId']));
      const outcomes = await journaled(harness, (record) => record['eventType'] === 'control.change.completed' && operations.has((record['correlation'] as Body)['operationId']));
      assert.deepEqual(outcomes.map((record) => (record['data'] as Body)['outcome']), ['rejected']);
      assert.equal(harness.runtime.service.model().identity.assignments.get(DAN), before);
    });

  });

});

// The report over calls that cost something: two developers of Search spend
// $2 each on a key of their own. A developer's report is their own keys'
// alone, and a budget adjustment moves what a budget has left, never a row
// or the total.
describe('the spend report over priced calls', () => {
  const MODEL_ROW = `${servedModel().provider}/${servedModel().upstream}`;
  let harness: AccessHarness;
  let nw: Northwind;
  let dan: Api;
  let danKey: string;
  let graceKey: string;

  before(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
    await priceEveryCall(harness);
    dan = await as(harness, DAN);
    const grace = await as(harness, GRACE);
    const own = await mint(dan, { name: 'dan-laptop', owner: { kind: 'personal', userId: DAN, workspaceId: nw.search } });
    const theirs = await mint(grace, { name: 'grace-laptop', owner: { kind: 'personal', userId: GRACE, workspaceId: nw.search } });
    danKey = own.id;
    graceKey = theirs.id;
    for (const token of [own.token, theirs.token]) assert.equal((await infer(harness, token, servedModel().model)).status, 200);
  });

  after(async () => {
    await harness.close();
  });

  /** Name, kind, cost and calls of each row, then the total's cost and calls. */
  const shape = (report: Body) => [
    (report['data'] as Body[]).map((row) => [row['name'], row['kind'], row['costUsd'], row['calls']]),
    [(report['total'] as Body)['costUsd'], (report['total'] as Body)['calls']],
  ];



  it('gives a developer no amount for the workspace\'s own spend in its view or the list, where their Spend tab is their own keys\'', async () => {
    const unread = { spent: null, calls: null, limit: null, percent: null };
    assert.deepEqual((await ok(await dan.get(`/control/v1/workspaces/${nw.search}`)))['spend'], unread, 'not $0.00');
    const listed = ((await ok(await dan.get('/control/v1/workspaces')))['data'] as Body[]).find((entry) => entry['id'] === nw.search);
    assert.deepEqual(listed?.['spend'], unread, 'and in the list');
    assert.deepEqual((await ok(await nw.priya.get(`/control/v1/workspaces/${nw.search}`)))['spend'], { spent: '4.00', calls: 2, limit: null, percent: null }, 'a reader of the workspace\'s spend');
  });

  it('keeps a credit or a correction on a key\'s day budget out of the report: every grouping and the CSV still add up to the total', async () => {
    const operator = master(harness);
    const workspace = `/control/v1/workspaces/${nw.search}/spend-report`;
    const views = [`${workspace}?groupBy=key`, `${workspace}?groupBy=model&keyId=${danKey}`, `${workspace}?groupBy=model&keyId=${graceKey}`, '/control/v1/workspaces/spend-report?groupBy=person'];
    const before = await Promise.all(views.map(async (view) => shape(await ok(await operator.get(view)))));
    const adjust = async (keyId: string, amount: string, reasonCode: string) => {
      const budget = await ok(await operator.post('/control/v1/budgets', { target: { kind: 'key', id: keyId }, window: 'day', limit: '10' }), 201);
      await ok(await operator.post(`/control/v1/budgets/${String(budget['id'])}/adjustments`, { amount, reasonCode }), 201);
    };
    await adjust(danKey, '-1', 'refund');
    await adjust(graceKey, '3', 'correction');
    const subject = await ok(await operator.get(`/control/v1/spend/subject?keyId=${danKey}`));
    assert.deepEqual((subject['spend'] as Body)['day'], { amount: '1.000000', currency: 'USD' }, 'the credit is what the budget has left');

    const after = await Promise.all(views.map(async (view) => shape(await ok(await operator.get(view)))));
    assert.deepEqual(after, before);
    assert.deepEqual(after[0], [[['dan-laptop', 'line', '2.000000', 1], ['grace-laptop', 'line', '2.000000', 1]], ['4.000000', 2]], 'no "Other keys" row');
    assert.deepEqual(after[1], [[[MODEL_ROW, 'line', '2.000000', 1]], ['2.000000', 1]]);
    const csv = await (await operator.get(`${workspace}?groupBy=model&keyId=${danKey}&format=csv`)).text();
    const [header, ...body] = csv.trimEnd().split('\n');
    const column = header!.split(',').indexOf('cost_usd');
    assert.deepEqual(body.map((line) => line.split(',')[column]), ['2.000000000'], 'the drill\'s CSV adds up to its $2 total');
  });
});

// A binding to a provider the providers file no longer configures stays as it
// was stored: a PUT may send it back unchanged beside its other bindings, but
// never change it. The store holds one from before the provider went.
describe('PUT /workspaces/:id/idp-bindings over a binding to a provider since removed', () => {
  const LEGACY = 'ws_01J9ZX0000000000000000KEPT';
  const held = { providerId: 'gone', group: 'g', role: 'viewer' } as const;
  const path = `/control/v1/workspaces/${LEGACY}/idp-bindings`;
  let dir: string;
  let harness: AccessHarness;
  let priya: Api;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aa-ws-held-binding-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({ providers: [{ id: 'okta', displayName: 'Okta', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none' }] }));
    harness = await accessHarness({
      planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file },
      seed: async (store) => {
        await seedNorthwind(store);
        await store.commit(randomUUID(), [{ op: 'put_entity', entity: workspaceEntity(LEGACY, 'Legacy', { idpBindings: [held] }), expectedRevision: null }]);
      },
    });
    priya = await as(harness, PRIYA);
  });

  after(async () => {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const bindings = async () => (await ok(await priya.get(`/control/v1/workspaces/${LEGACY}`)))['idpBindings'];

  it('refuses the held binding with its role changed, even on a dry run, and writes nothing', async () => {
    const revision = harness.runtime.service.model().revision;
    for (const query of ['?dryRun=true', '']) {
      for (const role of ['developer', 'admin']) {
        const refused = await refusal(await priya.put(`${path}${query}`, { bindings: [{ ...held, role }] }));
        assert.deepEqual([refused.status, refused.code, (refused.body['error'] as Body)['param']], [400, 'validation_failed', 'bindings[0].providerId'], `${role}${query}`);
      }
    }
    assert.equal(harness.runtime.service.model().revision, revision);
    assert.deepEqual(await bindings(), [held]);
  });


  it('plans the export, the held binding in it, as no change', async () => {
    const exported = await (await priya.get('/control/v1/policy/export')).text();
    assert.match(exported, /providerId: gone/);
    const plan = await ok(await priya.post('/control/v1/policy/plan', { document: exported }));
    assert.deepEqual(plan['summary'], { create: 0, change: 0, remove: 0 });
    // A policy file is applied only with its plan's digest, so even a plan
    // that changes nothing asks for it.
    assert.equal((plan['review'] as Body)['requiresAcknowledgment'], true);
  });
});

describe('reviewed changes across replicas', () => {
  let r1: AccessHarness;
  let r2: AccessHarness;
  let nw: Northwind;
  let priyaOnR2: Api;

  before(async () => {
    r1 = await workspacesHarness({ shared: true });
    nw = await setUpNorthwind(r1);
    r2 = await accessReplica(r1);
    priyaOnR2 = await as(r2, PRIYA);
  });

  after(async () => {
    await r2.close();
    await r1.close();
  });

  it('refuses an acknowledgement as review_stale when another replica mints a key before the change commits, and remediates it once reviewed again', async () => {
    const path = `/control/v1/workspaces/${nw.sandbox}/guardrail`;
    const change = { guardrail: { maxKeyLifetimeDays: 30 }, remediation: { clampExpiryDays: 7 } };
    const review = (await ok(await nw.priya.put(`${path}?dryRun=true`, change)))['review'] as Body;
    assert.deepEqual(review['remediationEffects'], [], 'no key to shorten when reviewed');
    // The change is planned on r1, on the review, and held there.
    const hold = holdNextCommit(r1);
    const applying = nw.priya.put(path, { ...change, acknowledge: review['digest'] });
    await hold.planned;
    const key = await mint(priyaOnR2, { name: 'minted-elsewhere', owner: { kind: 'service', workspaceId: nw.sandbox } });
    hold.release();
    const stale = await refusal(await applying);
    assert.deepEqual([stale.status, stale.code], [409, 'review_stale']);
    const fresh = (stale.body['error'] as Body)['review'] as Body;
    assert.deepEqual((fresh['remediationEffects'] as Body[]).map((entry) => entry['keyId']), [key.id], 'the fresh review shortens the key minted elsewhere');
    assert.equal(r1.runtime.service.model().snapshot.workspaces.workspaces.get(nw.sandbox)?.guardrail.maxKeyLifetimeDays ?? null, null, 'nothing was written');

    await ok(await nw.priya.put(path, { ...change, acknowledge: fresh['digest'] }));
    assert.notEqual(r1.runtime.service.model().records.get(key.id)?.expiresAt, null, 'shortened, as reviewed');
  });

  it('creates a workspace when another replica commits between its plan and its commit', async () => {
    const hold = holdNextCommit(r1);
    const creating = nw.priya.post('/control/v1/workspaces', { name: 'Overtaken' });
    await hold.planned;
    const key = await mint(priyaOnR2, { name: 'overtaking', owner: { kind: 'service', workspaceId: nw.sandbox } });
    hold.release();
    const created = String((await ok(await creating, 201))['id']);
    const model = r1.runtime.service.model();
    assert.equal(model.snapshot.workspaces.workspaces.get(created)?.name, 'Overtaken', 'planned again on the newer state, and created');
    assert.ok(model.records.has(key.id));
  });


  it('refuses a raise of a workspace\'s per-key default as review_stale when its caller loses the org role on another replica before it commits', async () => {
    const support = `/control/v1/workspaces/${nw.support}`;
    await reviewThenApply((query, extra) => nw.priya.put(`${support}/guardrail${query}`, { keyBudgetDefault: { window: 'month', limit: '40.00' }, ...extra }));
    await ok(await nw.priya.put(`/control/v1/users/${TARIQ}/role-assignments`, { assignments: [{ role: 'admin' }, { role: 'workspace_admin', scope: { workspaceId: nw.support } }] }));
    const tariq = await as(r1, TARIQ);
    const raise = { keyBudgetDefault: { window: 'month', limit: '100.00' } };
    // As an org Admin, the raise needs no acknowledgement.
    assert.equal(((await ok(await tariq.put(`${support}/rules?dryRun=true`, raise)))['review'] as Body)['requiresAcknowledgment'], false);

    const hold = holdNextCommit(r1);
    const raising = tariq.put(`${support}/rules`, raise);
    await hold.planned;
    // Still the workspace's admin, so the gate lets them in again; no
    // longer the org's, so the route's lower-only rule now holds them.
    await ok(await priyaOnR2.put(`/control/v1/users/${TARIQ}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_admin', scope: { workspaceId: nw.support } }] }));
    hold.release();
    const stale = await refusal(await raising);
    assert.deepEqual([stale.status, stale.code], [409, 'review_stale']);
    assert.deepEqual((await ok(await nw.priya.get(support)))['keyBudgetDefault'], { window: 'month', limit: '40.00' }, 'nothing was written');

    const again = await refusal(await tariq.put(`${support}/rules`, raise));
    assert.deepEqual([again.status, again.code], [403, 'budget_ceiling_exceeded'], 'asked again, the route refuses the raise');
  });

});

// A change to one workspace is reviewed over that workspace's keys alone: its
// review names no key in another workspace, even one that workspace's own
// rules flag, and its remediation shortens none there. The org policy and a
// policy file are still reviewed over every workspace's keys.
describe('reviews of a workspace change, over that workspace\'s keys only', () => {
  const lifetime = { rules: { maxKeyLifetimeDays: 30 }, remediation: { clampExpiryDays: 7 } };
  let dir: string;
  let harness: AccessHarness;
  let nw: Northwind;
  let tariq: Api;
  let searchKey: { readonly id: string };
  let supportKey: { readonly id: string };
  const keyIds = (review: Body, field: string) => (review[field] as Body[]).map((entry) => String(entry['keyId'])).sort();

  beforeEach(async () => {
    // A provider a binding may name; nobody signs in through it.
    dir = mkdtempSync(join(tmpdir(), 'aa-ws-review-scope-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({ providers: [{ id: 'okta', displayName: 'Okta', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none' }] }));
    harness = await workspacesHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file } });
    nw = await setUpNorthwind(harness);
    tariq = await as(harness, TARIQ);
    // Search's own one-day lifetime, applied without remediation, flags its
    // never-expiring key and leaves it working; Support has a key of its own.
    searchKey = await mint(nw.priya, { name: 'search-pipeline', owner: { kind: 'service', workspaceId: nw.search } });
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.search}/rules${query}`, { rules: { maxKeyLifetimeDays: 1 }, ...extra }));
    supportKey = await mint(tariq, { name: 'support-bot', owner: { kind: 'service', workspaceId: nw.support } });
  });

  afterEach(async () => {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('names no key in another workspace to a workspace admin, on a dry run or in a refusal', async () => {
    assert.equal((await tariq.get(`/control/v1/inference-keys/${searchKey.id}`)).status, 404, 'Tariq cannot read the Search key');
    const preview = (await ok(await tariq.put(`/control/v1/workspaces/${nw.support}/rules?dryRun=true`, { rules: {}, remediation: { clampExpiryDays: 1 } })))['review'] as Body;
    assert.deepEqual([preview['changes'], keyIds(preview, 'nonCompliant'), keyIds(preview, 'remediationEffects')], [[], [], []]);
    const refused = await refusal(await tariq.put(`/control/v1/workspaces/${nw.support}/rules`, { rules: { keyRpmMax: 500 } }));
    assert.deepEqual([refused.status, refused.code], [409, 'review_required']);
    for (const shown of [JSON.stringify(preview), JSON.stringify(refused.body)]) {
      assert.ok(!shown.includes(searchKey.id) && !shown.includes('search-pipeline'), 'the Search key is never named');
    }
  });



  it('reviews a change on every one of a workspace\'s routes over that workspace\'s keys', async () => {
    const support = `/control/v1/workspaces/${nw.support}`;
    const sandbox = `/control/v1/workspaces/${nw.sandbox}`;
    const reviews = new Map<string, Body>();
    const preview = async (route: string, response: Promise<Response>) => reviews.set(route, (await ok(await response))['review'] as Body);
    await preview('create', nw.priya.post('/control/v1/workspaces?dryRun=true', { name: 'Scratch' }));
    await preview('rename', nw.priya.patch(`${support}?dryRun=true`, { name: 'Customer Support' }));
    await preview('guardrail', nw.priya.put(`${support}/guardrail?dryRun=true`, { guardrail: { maxKeyLifetimeDays: 30 }, remediation: { clampExpiryDays: 7 } }));
    await preview('rules', nw.priya.put(`${support}/rules?dryRun=true`, lifetime));
    await preview('bindings', nw.priya.put(`${support}/idp-bindings?dryRun=true`, { bindings: [{ providerId: 'okta', group: 'support-leads', role: 'viewer' }] }));
    await preview('pause', nw.priya.post(`${support}/pause?dryRun=true`, {}));
    await reviewThenApply((query, extra) => nw.priya.post(`${support}/pause${query}`, extra));
    await preview('resume', nw.priya.post(`${support}/resume?dryRun=true`, {}));
    // Sandbox holds no key, so it can be archived.
    await preview('archive', nw.priya.post(`${sandbox}/archive?dryRun=true`, {}));
    await reviewThenApply((query, extra) => nw.priya.post(`${sandbox}/archive${query}`, extra));
    await preview('restore', nw.priya.post(`${sandbox}/restore?dryRun=true`, {}));

    for (const [route, review] of reviews) assert.ok(!JSON.stringify(review).includes(searchKey.id), `the ${route} review names no Search key`);
    assert.deepEqual(['guardrail', 'rules'].map((route) => keyIds(reviews.get(route)!, 'remediationEffects')), [[supportKey.id], [supportKey.id]], 'Support\'s own key is still reviewed');
    assert.deepEqual(keyIds(reviews.get('pause')!, 'keysSuspended'), [supportKey.id]);
  });

});

// Only the layer a change writes is judged against what is above it now, each
// of a workspace's guardrail, rules and per-key default on its own: a layer
// that something above has since tightened past is redundant, not wrong, and
// no edit of another layer is refused over it.
describe('judging only the layer a change writes', () => {
  let harness: AccessHarness;
  let nw: Northwind;
  let tariq: Api;
  const param = (refused: { readonly body: Body }) => (refused.body['error'] as Body)['param'];

  beforeEach(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
    tariq = await as(harness, TARIQ);
  });

  afterEach(async () => {
    await harness.close();
  });


  it('judges only the fields a write changes: a rate saved beside a list the guardrail has since narrowed past is not refused', async () => {
    const rules = `/control/v1/workspaces/${nw.sandbox}/rules`;
    await reviewThenApply((query, extra) => nw.priya.put(`${rules}${query}`, { rules: { models: [servedModel().model, otherModel()] }, ...extra }));
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.sandbox}/guardrail${query}`, { guardrail: { models: [servedModel().model] }, ...extra }));
    // The rules go back whole, as a form sends them: their list as it stands, with a rate beside it.
    await reviewThenApply((query, extra) => nw.priya.put(`${rules}${query}`, { rules: { models: [servedModel().model, otherModel()], keyRpmMax: 30 }, ...extra }));
    const detail = await ok(await nw.priya.get(`/control/v1/workspaces/${nw.sandbox}`));
    assert.deepEqual([(detail['rules'] as Body)['keyRpmMax'], detail['modelsAboveRules']], [30, [servedModel().model]], 'and the detail says what the list may choose from now');
    const changed = await refusal(await nw.priya.put(rules, { rules: { models: [otherModel()], keyRpmMax: 30 } }));
    assert.deepEqual([changed.status, changed.code, param(changed)], [400, 'policy_widens_parent', 'workspaces.sandbox.rules.models[0]'], 'a list the write changes is judged');
  });


  it('judges a workspace\'s per-key default only when a change writes it', async () => {
    const guardrail = `/control/v1/workspaces/${nw.support}/guardrail`;
    const rules = `/control/v1/workspaces/${nw.support}/rules`;
    await reviewThenApply((query, extra) => nw.priya.put(`${guardrail}${query}`, { keyBudgetDefault: { window: 'month', limit: '40.00' }, ...extra }));
    // A cap lowered past the default leaves it as it is, as a lowered org cap leaves a workspace's default.
    await reviewThenApply((query, extra) => nw.priya.put(`${guardrail}${query}`, { guardrail: { keyBudgetMax: { window: 'month', limit: '30.00' } }, ...extra }));
    assert.deepEqual((await ok(await tariq.get(`/control/v1/workspaces/${nw.support}`)))['keyBudgetDefault'], { window: 'month', limit: '40.00' });

    const over = await refusal(await tariq.put(rules, { keyBudgetDefault: { window: 'month', limit: '35.00' } }));
    assert.deepEqual([over.status, over.code, param(over)], [400, 'exceeds_policy', 'workspaces.support.keyBudgetDefault'], 'once written, it is held under the cap');
    await reviewThenApply((query, extra) => tariq.put(`${rules}${query}`, { keyBudgetDefault: { window: 'month', limit: '30.00' }, ...extra }));
  });

  it('holds the organisation\'s own per-key default under its cap on every write to the org policy, while a policy file judges it only when it changes it', async () => {
    const cap = (limit: string) => ({ keyBudgetMax: { window: 'month', limit } });
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { keyBudgetDefault: { window: 'month', limit: '40.00' }, ...extra }));
    const lowered = await refusal(await nw.priya.put('/control/v1/policy?dryRun=true', { policy: cap('30.00') }));
    assert.deepEqual([lowered.status, lowered.code, param(lowered)], [400, 'exceeds_policy', 'keyBudgetDefault'], 'the org route cannot lower the cap past the default it leaves as it is');
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { policy: cap('30.00'), keyBudgetDefault: { window: 'month', limit: '30.00' }, ...extra }));

    const file = await ok(await nw.priya.get('/control/v1/policy/export?format=json'));
    (file['org'] as Body)['policy'] = cap('20.00');
    const document = JSON.stringify(file);
    const planned = await ok(await nw.priya.post('/control/v1/policy/plan', { document }));
    await ok(await nw.priya.post('/control/v1/policy/apply', { document, acknowledge: (planned['review'] as Body)['digest'] }));
    assert.deepEqual((await ok(await nw.priya.get('/control/v1/policy')))['keyBudgetDefault'], { window: 'month', limit: '30.00' }, 'a file lowering only the cap leaves the default above it');

    const budget = { budget: { window: 'month', limit: '1000.00' } };
    const unfit = await refusal(await nw.priya.put('/control/v1/policy?dryRun=true', budget));
    assert.deepEqual([unfit.status, unfit.code, param(unfit)], [400, 'exceeds_policy', 'keyBudgetDefault'], 'the org route then asks for the default to fit, whatever else it writes');
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { ...budget, keyBudgetDefault: { window: 'month', limit: '20.00' }, ...extra }));
  });
});

// Nothing moves an expired invite out of pending, so an install that has sent
// many holds its live invites past the first page of the store's listing.
describe('archive and restore past a page of pending invites', () => {
  let harness: AccessHarness;

  before(async () => {
    harness = await workspacesHarness();
  });

  after(async () => {
    await harness.close();
  });

  it('revokes an invite into the workspace that sorts after a thousand older ones, so it is refused after a restore', async () => {
    const priya = await as(harness, PRIYA);
    const lab = String((await ok(await priya.post('/control/v1/workspaces', { name: 'Lab' }), 201))['id']);
    const elsewhere = await ok(await priya.post('/control/v1/invites', { target: { role: 'member' } }), 201);
    // A thousand never-accepted invites, each sorting before any sent today.
    const { recordRevision: _revision, ...older } = (await harness.store.getEntity('identity', 'invite', String(elsewhere['id'])))!;
    for (let batch = 0; batch < 10; batch += 1) {
      await harness.store.commit(randomUUID(), Array.from({ length: 100 }, (_, index) => ({ op: 'put_entity' as const, entity: { ...older, id: `inv_${String(batch * 100 + index).padStart(26, '0')}` }, expectedRevision: null })));
    }
    const invited = await ok(await priya.post('/control/v1/invites', { email: 'sam@example.test', target: { workspaceId: lab, role: 'admin' } }), 201);

    const { review } = await reviewThenApply((query, extra) => priya.post(`/control/v1/workspaces/${lab}/archive${query}`, extra));
    assert.deepEqual(((review['details'] as Body)['invitesRevoked'] as Body[]).map((entry) => entry['inviteId']), [invited['id']]);
    assert.equal((await harness.store.getEntity('identity', 'invite', String(invited['id'])))?.status, 'revoked');
    await ok(await priya.post(`/control/v1/workspaces/${lab}/restore`, {}));
    const url = String(invited['url']);
    const accepted = await harness.request('/auth/v1/invites/accept', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token: url.slice(url.indexOf('#invite=') + '#invite='.length), displayName: 'Sam Rivera', password: GOOD_PASSWORD }) });
    assert.deepEqual([accepted.status, (await refusal(accepted)).code], [410, 'invite_revoked']);
    assert.equal([...harness.runtime.service.model().identity.users.values()].some((user) => user.email === 'sam@example.test'), false);
  });
});

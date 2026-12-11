// Staging identity-provider binding changes with a person's own access token:
// who may stage, what a stage checks, the five slots and the hourly count, and
// who reads or ends a staged change.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { AuditUnavailableError } from '../../control-plane/mutation-coordinator.js';
import {
  ADMIN_USER,
  MEMBER_USER,
  PLANE_ENV,
  PROJECT_WORKSPACE,
  accessHarness,
  accessModels,
  accessReplica,
  assignmentEntity,
  bearer,
  mintManagementKey,
  seedIdentity,
  signIn,
  workspaceEntity,
  type AccessHarness,
} from '../control-plane.fixtures.js';
import { FOUNDATION_ROUTE_ROWS } from '../contract/routes.js';
import { json } from './identity.fixtures.js';

const OPS_WORKSPACE = 'ws_01J9ZX0000000000000000DPS1';
const STAGE = '/control/v1/staged-changes';
type Body = Record<string, unknown>;

describe('staged identity-provider binding changes', () => {
  let harness: AccessHarness;
  let dir: string;
  let ada: Record<string, string>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aa-staged-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({ providers: [{ id: 'okta', displayName: 'Okta', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none' }] }));
    harness = await accessHarness({
      planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file },
      shared: true,
      seed: async (store) => {
        await seedIdentity(store);
        await store.commit(randomUUID(), [{
          op: 'put_entity',
          entity: workspaceEntity(OPS_WORKSPACE, 'Ops', { idpBindings: [
            { providerId: 'okta', group: 'ops-admins', role: 'admin', budget: { window: 'month', limitNanoUsd: 50_000_000_000 } },
            { providerId: 'okta', group: 'ops-viewers', role: 'viewer' },
          ] }),
          expectedRevision: null,
        }, {
          // Mo manages the project workspace's bindings too: another person who could approve, were it his.
          op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA07', MEMBER_USER, 'workspace_admin', { workspaceId: PROJECT_WORKSPACE }), expectedRevision: null,
        }]);
      },
    });
    ada = await signIn(harness, ADMIN_USER);
  });
  afterEach(async () => {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function pat(scope: Body = {}, permissions: readonly string[] = ['idp_bindings.stage']): Promise<{ readonly id: string; readonly token: string }> {
    const reply = await harness.request('/control/v1/management-keys', { method: 'POST', headers: ada, body: JSON.stringify({ name: 'cli', personal: true, expiresIn: '30d', grants: [{ permissions, scope }] }) });
    const minted = await json(reply);
    assert.equal(reply.status, 201, JSON.stringify(minted));
    return { id: String(minted['id']), token: String(minted['token']) };
  }
  const stage = (token: string, edits: readonly Body[]) => harness.request(STAGE, { method: 'POST', headers: bearer(token), body: JSON.stringify({ op: 'idp_bindings', edits }) });
  const addTo = (workspaceId: string, group: string, role = 'viewer'): Body => ({ workspaceId, add: [{ providerId: 'okta', group, role }] });
  async function staged(token: string, edits: readonly Body[] = [addTo(PROJECT_WORKSPACE, 'eng')]): Promise<string> {
    const reply = await stage(token, edits);
    const body = await json(reply);
    assert.equal(reply.status, 201, JSON.stringify(body));
    return String(body['id']);
  }
  const refusal = async (reply: Response) => {
    const body = await json(reply);
    return { status: reply.status, code: (body['error'] as Body | undefined)?.['code'] ?? body['code'], body };
  };
  const bindingsOf = (workspaceId: string) => harness.runtime.service.model().snapshot.workspaces.workspaces.get(workspaceId)?.idpBindings;
  const approvals = async () => (await harness.journal()).filter((record) => String(record['eventType']).startsWith('control.approval.'));
  const slotRecords = async () => harness.store.ephemeral.listByParent('staged_change', 'change', ADMIN_USER, new Date(harness.now).toISOString(), 20);

  it('stages an add for approval and changes nothing before it, journaling who staged it', async () => {
    const token = await pat();
    const before = bindingsOf(PROJECT_WORKSPACE);
    const reply = await stage(token.token, [addTo(PROJECT_WORKSPACE, 'eng')]);
    const body = await json(reply);
    assert.equal(reply.status, 201, JSON.stringify(body));
    assert.match(String(body['id']), /^stg_[A-Za-z0-9_-]{22}$/u);
    assert.match(String(body['userCode']), /^[A-Z]{4}-[A-Z]{4}$/u);
    assert.equal(body['approvalUrl'], 'http://gateway.test/approve');
    assert.equal(body['expiresIn'], 600);
    assert.deepEqual(bindingsOf(PROJECT_WORKSPACE), before, 'nothing is bound before approval');
    const [requested] = await approvals();
    assert.equal(requested?.['eventType'], 'control.approval.requested');
    assert.deepEqual(requested?.['data'], { stagedId: body['id'], operation: 'idp_bindings', workspaceIds: [PROJECT_WORKSPACE], editCount: 1, keyId: token.id });
    const wait = await json(await harness.request(`${STAGE}/${String(body['id'])}`, { headers: bearer(token.token) }));
    assert.equal(wait['state'], 'pending');
  });

  it('refuses a token without idp_bindings.stage, and answers 404 for a workspace outside its scope', async () => {
    const narrow = await pat({}, ['workspaces.read']);
    assert.equal((await refusal(await stage(narrow.token, [addTo(PROJECT_WORKSPACE, 'eng')]))).status, 403);
    const shared = await mintManagementKey(harness, [{ permissions: ['workspaces.read'], scope: {} }]);
    assert.equal((await stage(shared.token, [addTo(PROJECT_WORKSPACE, 'eng')])).status, 403, 'a shared key never stages');
    const scoped = await pat({ workspaceIds: [OPS_WORKSPACE] });
    const outside = await refusal(await stage(scoped.token, [addTo(PROJECT_WORKSPACE, 'eng')]));
    assert.deepEqual([outside.status, outside.code], [404, 'not_found']);
  });

  it('answers 404 for the whole batch when one workspace is outside the token\'s scope, and stages nothing', async () => {
    const scoped = await pat({ workspaceIds: [OPS_WORKSPACE] });
    const reply = await refusal(await stage(scoped.token, [addTo(OPS_WORKSPACE, 'eng'), addTo(PROJECT_WORKSPACE, 'eng')]));
    assert.deepEqual([reply.status, reply.code], [404, 'not_found']);
    assert.ok(!JSON.stringify(reply.body).includes(PROJECT_WORKSPACE), 'the refusal names no workspace');
    assert.deepEqual(await slotRecords(), []);
    assert.deepEqual(await approvals(), []);
  });

  it('lets no sibling token of the same person read or cancel a change', async () => {
    const token = await pat();
    const sibling = await pat();
    const id = await staged(token.token);
    assert.equal((await harness.request(`${STAGE}/${id}`, { headers: bearer(sibling.token) })).status, 404);
    assert.equal((await harness.request(`${STAGE}/${id}`, { method: 'DELETE', headers: bearer(sibling.token) })).status, 404);
    const cancelled = await json(await harness.request(`${STAGE}/${id}`, { method: 'DELETE', headers: bearer(token.token) }));
    assert.equal(cancelled['state'], 'cancelled');
    assert.equal((await json(await harness.request(`${STAGE}/${id}`, { headers: bearer(token.token) })))['state'], 'cancelled', 'the stager still reads how it ended');
  });

  it('voids a pending change when the token that staged it is revoked', async () => {
    const token = await pat();
    const id = await staged(token.token);
    const revoked = await harness.request(`/control/v1/management-keys/${token.id}/revoke`, { method: 'POST', headers: ada, body: '{}' });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    assert.equal((await harness.request(`${STAGE}/${id}`, { method: 'DELETE', headers: ada })).status, 404, 'the person has nothing left to deny');
    assert.deepEqual(await slotRecords(), []);
  });

  it('fills five slots with concurrent stages and refuses the sixth, which journals nothing; a slot frees when a change ends', async () => {
    const token = await pat();
    const replies = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((group) => stage(token.token, [addTo(PROJECT_WORKSPACE, group)])));
    assert.deepEqual(replies.map((reply) => reply.status), [201, 201, 201, 201, 201]);
    const sixth = await refusal(await stage(token.token, [addTo(PROJECT_WORKSPACE, 'f')]));
    assert.deepEqual([sixth.status, sixth.code], [429, 'too_many_staged_changes']);
    assert.equal((await approvals()).length, 5);
    const first = String((await json(replies[0]!))['id']);
    assert.equal((await harness.request(`${STAGE}/${first}`, { method: 'DELETE', headers: bearer(token.token) })).status, 200);
    assert.equal((await stage(token.token, [addTo(PROJECT_WORKSPACE, 'f')])).status, 201);
  });

  it('gives two changes that used one slot different staged ids in the audit', async () => {
    const token = await pat();
    const first = await staged(token.token);
    await harness.request(`${STAGE}/${first}`, { method: 'DELETE', headers: bearer(token.token) });
    const second = await staged(token.token);
    assert.notEqual(first, second);
    const requested = (await approvals()).filter((record) => record['eventType'] === 'control.approval.requested').map((record) => (record['data'] as Body)['stagedId']);
    assert.deepEqual(requested, [first, second]);
    assert.deepEqual((await slotRecords()).map((record) => record.id), [`${ADMIN_USER}.1`]);
  });

  it('refuses the twenty-first stage in an hour with rate_limited, journaling nothing', async () => {
    const token = await pat();
    for (let index = 0; index < 20; index += 1) {
      const id = await staged(token.token, [addTo(PROJECT_WORKSPACE, `g${index}`)]);
      await harness.request(`${STAGE}/${id}`, { method: 'DELETE', headers: bearer(token.token) });
    }
    const journaled = (await approvals()).length;
    const refused = await refusal(await stage(token.token, [addTo(PROJECT_WORKSPACE, 'one-more')]));
    assert.deepEqual([refused.status, refused.code], [429, 'rate_limited']);
    assert.equal((await approvals()).length, journaled);
  });

  it('refuses a stage whose request the journal cannot record, and claims no slot', async () => {
    const token = await pat();
    harness.coordinator.recordSecurityEvent = async () => {
      throw new AuditUnavailableError('journal_degraded');
    };
    const refused = await refusal(await stage(token.token, [addTo(PROJECT_WORKSPACE, 'eng')]));
    assert.deepEqual([refused.status, refused.code], [503, 'AuditUnavailable']);
    assert.deepEqual(await slotRecords(), []);
  });

  it('refuses a batch over the cap with its counts', async () => {
    const token = await pat();
    const eleven = Array.from({ length: 11 }, (_, index) => addTo(`ws_01J9ZX00000000000000000${String(index).padStart(3, '0')}`, 'eng'));
    const wide = await refusal(await stage(token.token, eleven));
    assert.deepEqual([wide.status, wide.code, (wide.body['error'] as Body)['workspaces'], (wide.body['error'] as Body)['maxWorkspaces']], [400, 'batch_too_large', 11, 10]);
    const add = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({ providerId: 'okta', group: `${prefix}${index}`, role: 'viewer' }));
    const deep = await refusal(await stage(token.token, [{ workspaceId: PROJECT_WORKSPACE, add: add('p', 26) }, { workspaceId: OPS_WORKSPACE, add: add('o', 25) }]));
    assert.deepEqual([deep.status, deep.code, (deep.body['error'] as Body)['edits'], (deep.body['error'] as Body)['maxEdits']], [400, 'batch_too_large', 51, 50]);
  });

  it('refuses a remove of a binding the workspace does not hold with no_change and its index', async () => {
    const token = await pat();
    const refused = await refusal(await stage(token.token, [addTo(PROJECT_WORKSPACE, 'eng'), { workspaceId: OPS_WORKSPACE, remove: [{ providerId: 'okta', group: 'ops-admins' }, { providerId: 'okta', group: 'nobody' }] }]));
    assert.deepEqual([refused.status, refused.code, (refused.body['error'] as Body)['param']], [409, 'no_change', 'edits[1].remove[1]']);
  });

  it('refuses an edit that adds and removes nothing with no_change, alone and beside a real edit', async () => {
    const token = await pat();
    const alone = await refusal(await stage(token.token, [{ workspaceId: PROJECT_WORKSPACE, add: [] }]));
    assert.deepEqual([alone.status, alone.code, (alone.body['error'] as Body)['param']], [409, 'no_change', 'edits[0]']);
    const beside = await refusal(await stage(token.token, [addTo(PROJECT_WORKSPACE, 'eng'), { workspaceId: OPS_WORKSPACE, add: [], remove: [] }]));
    assert.deepEqual([beside.status, beside.code, (beside.body['error'] as Body)['param']], [409, 'no_change', 'edits[1]']);
    assert.deepEqual(await slotRecords(), []);
  });

  it('refuses a format character and every edit that leaves an Admin binding new, and stages each edit that only takes Admin away', async () => {
    const token = await pat();
    const budget = { window: 'month', limit: '50.00' };
    const code = async (edit: Body) => (await refusal(await stage(token.token, [edit]))).code;
    assert.equal(await code(addTo(PROJECT_WORKSPACE, 'eng‮admins')), 'validation_failed');
    assert.equal(await code(addTo(PROJECT_WORKSPACE, 'eng', 'admin')), 'permission_denied', 'added as Admin');
    assert.equal(await code({ workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'ops-viewers', role: 'admin' }] }), 'permission_denied', 'changed to Admin');
    assert.equal(await code({ workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'ops-admins', role: 'admin', budget: { window: 'month', limit: '60.00' } }] }), 'permission_denied', 'an Admin binding\'s budget changed');
    assert.equal(await code({ workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'ops-admins', role: 'admin' }] }), 'permission_denied', 'an Admin binding\'s budget removed');
    const ops = await pat();
    assert.equal((await stage(ops.token, [{ workspaceId: PROJECT_WORKSPACE, bindings: [{ providerId: 'okta', group: 'eng', role: 'viewer' }] }, { workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'eng', role: 'developer', budget }] }])).status, 201, 'an add beside an Admin binding');
    assert.equal((await stage(ops.token, [{ workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'ops-admins', role: 'developer', budget }] }])).status, 201, 'Admin lowered to Developer');
    assert.equal((await stage(ops.token, [{ workspaceId: OPS_WORKSPACE, remove: [{ providerId: 'okta', group: 'ops-admins' }] }])).status, 201, 'an Admin binding removed');
  });

  // ── Approving in the dashboard ───────────────────────────────────────────

  const post = (path: string, headers: Record<string, string>, body: Body) => harness.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  async function stagedWithCode(token: string, edits: readonly Body[] = [addTo(PROJECT_WORKSPACE, 'eng')]): Promise<{ readonly id: string; readonly code: string }> {
    const reply = await stage(token, edits);
    const body = await json(reply);
    assert.equal(reply.status, 201, JSON.stringify(body));
    return { id: String(body['id']), code: String(body['userCode']) };
  }
  const preview = (session: Record<string, string>, change: { readonly id: string; readonly code: string }) => post(`${STAGE}/${change.id}/preview`, session, { userCode: change.code });
  async function digestOf(session: Record<string, string>, change: { readonly id: string; readonly code: string }): Promise<string> {
    const reply = await preview(session, change);
    const body = await json(reply);
    assert.equal(reply.status, 200, JSON.stringify(body));
    assert.equal(body['refusal'], null, JSON.stringify(body['refusal']));
    return String((body['review'] as Body)['digest']);
  }
  const approve = (session: Record<string, string>, change: { readonly id: string; readonly code: string }, reviewDigest: string) => post(`${STAGE}/${change.id}/approve`, session, { userCode: change.code, reviewDigest });
  /** A sign-in a second from now: after any preview so far. */
  async function freshSignIn(as: `usr_${string}` = ADMIN_USER, on: AccessHarness = harness): Promise<Record<string, string>> {
    on.now += 1000;
    return signIn(on, as);
  }
  const stateOf = async (token: string, id: string) => json(await harness.request(`${STAGE}/${id}`, { headers: bearer(token) }));
  /** A commit elsewhere in the document: a binding on the Default workspace, through the dashboard's PUT. */
  async function commitElsewhere(group: string): Promise<void> {
    const path = '/control/v1/workspaces/ws_default/idp-bindings';
    const bindings = [{ providerId: 'okta', group, role: 'viewer' }];
    const previewed = await json(await harness.request(`${path}?dryRun=true`, { method: 'PUT', headers: ada, body: JSON.stringify({ bindings }) }));
    const applied = await harness.request(path, { method: 'PUT', headers: ada, body: JSON.stringify({ bindings, acknowledge: (previewed['review'] as Body)['digest'] }) });
    assert.equal(applied.status, 200, await applied.clone().text());
  }
  /** The committed changes that applied a staged change. */
  const stagedChanges = async () => (await harness.journal()).filter((record) => record['eventType'] === 'control.change.completed' && (record['data'] as Body)['staged'] !== undefined);
  const groupsOf = (workspaceId: string) => (bindingsOf(workspaceId) ?? []).map((binding) => `${binding.group}:${binding.role}`).sort();

  it('applies a staged add once its person approves it, and the token reads applied', async () => {
    const token = await pat();
    const change = await stagedWithCode(token.token);
    const digest = await digestOf(ada, change);
    const approved = await json(await approve(await freshSignIn(), change, digest));
    assert.equal(approved['state'], 'applied', JSON.stringify(approved));
    assert.deepEqual(groupsOf(PROJECT_WORKSPACE), ['eng:viewer']);
    assert.equal((await stateOf(token.token, change.id))['state'], 'applied');
    const resolved = (await approvals()).find((record) => record['eventType'] === 'control.approval.resolved');
    assert.deepEqual(resolved?.['data'], { stagedId: change.id, operation: 'idp_bindings', outcome: 'applied', keyId: token.id });
    const [committed] = await stagedChanges();
    assert.deepEqual([(committed?.['actor'] as Body)['id'], (committed?.['actor'] as Body)['authMethod']], [ADMIN_USER, 'session'], 'the approver');
    assert.deepEqual(((committed?.['data'] as Body)['staged'] as Body)['by'], { keyId: token.id });
  });

  it('writes nothing on a deny, and journals it install-wide with the staging token\'s key id', async () => {
    const token = await pat();
    const change = await stagedWithCode(token.token);
    const revision = (await harness.store.revision()).revision;
    assert.equal((await json(await harness.request(`${STAGE}/${change.id}`, { method: 'DELETE', headers: ada })))['state'], 'denied');
    assert.equal((await harness.store.revision()).revision, revision);
    assert.deepEqual(await stagedChanges(), []);
    const resolved = (await approvals()).find((record) => record['eventType'] === 'control.approval.resolved');
    assert.deepEqual([resolved?.['scope'], (resolved?.['actor'] as Body)['id'], resolved?.['data']], [
      { tenantId: null, workspaceId: null }, ADMIN_USER, { stagedId: change.id, operation: 'idp_bindings', outcome: 'denied', keyId: token.id },
    ]);
  });

  it('lists a pending change to its person\'s session without its code, and refuses to stage from a session', async () => {
    const change = await stagedWithCode((await pat()).token);
    const listed = await harness.request(STAGE, { headers: ada });
    const text = await listed.text();
    assert.equal(listed.status, 200, text);
    assert.deepEqual((JSON.parse(text) as { data: Body[] }).data.map((entry) => entry['id']), [change.id]);
    for (const form of [change.code, change.code.replace('-', '')]) assert.ok(!text.includes(form), `the code is only in the terminal: ${form}`);
    const fromSession = await refusal(await harness.request(STAGE, { method: 'POST', headers: ada, body: JSON.stringify({ op: 'idp_bindings', edits: [addTo(PROJECT_WORKSPACE, 'eng')] }) }));
    assert.equal(fromSession.status, 403, JSON.stringify(fromSession.body));
  });

  it('answers "absent" to another person\'s session, which can neither preview, approve nor deny the change', async () => {
    const change = await stagedWithCode((await pat()).token);
    const mo = await signIn(harness, MEMBER_USER);
    assert.equal((await preview(mo, change)).status, 404);
    assert.equal((await approve(await freshSignIn(MEMBER_USER), change, 'sha256:any')).status, 404);
    assert.equal((await harness.request(`${STAGE}/${change.id}`, { method: 'DELETE', headers: mo })).status, 404);
    assert.equal((await preview(ada, { ...change, code: 'BCDF-GHJK' })).status, 404, 'a wrong code is absent too');
  });

  it('approves only on a sign-in strictly after the first right-code preview', async () => {
    const change = await stagedWithCode((await pat()).token);
    const early = await freshSignIn();
    const refusedBeforePreview = await refusal(await approve(early, change, 'sha256:any'));
    assert.deepEqual([refusedBeforePreview.status, refusedBeforePreview.code], [403, 'reauthentication_required'], 'no approve before any preview');
    const sameMoment = await signIn(harness, ADMIN_USER);
    const digest = await digestOf(sameMoment, change);
    const acceptedAt = harness.now;
    harness.now += 1000;
    await digestOf(ada, change);
    const slot = (await slotRecords())[0]!;
    assert.equal(slot.body['codeAcceptedAt'], acceptedAt, 'a second preview leaves codeAcceptedAt unchanged');
    assert.equal((await refusal(await approve(sameMoment, change, digest))).code, 'reauthentication_required', 'a sign-in at the moment of the preview is not after it');
    assert.equal((await json(await approve(await freshSignIn(), change, digest)))['state'], 'applied');
  });

  it('keeps a sibling token\'s change when a token waits or cancels on a replica that has not yet seen the sibling', async () => {
    const replica = await accessReplica(harness, { planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: join(dir, 'providers.json') } });
    try {
      const first = await pat();
      const waited = await staged(first.token, [addTo(PROJECT_WORKSPACE, 'eng')]);
      const cancelled = await staged(first.token, [addTo(PROJECT_WORKSPACE, 'ops')]);
      replica.now = harness.now;
      await replica.runtime.replication?.poll();
      // Each sibling is minted and stages after the replica last caught up.
      const sibling = await pat();
      const kept = await staged(sibling.token, [addTo(OPS_WORKSPACE, 'eng')]);
      assert.equal((await replica.request(`${STAGE}/${waited}`, { headers: bearer(first.token) })).status, 200);
      assert.equal((await stateOf(sibling.token, kept))['state'], 'pending', 'after a wait');
      const later = await pat();
      const keptToo = await staged(later.token, [addTo(OPS_WORKSPACE, 'ops')]);
      assert.equal((await replica.request(`${STAGE}/${cancelled}`, { method: 'DELETE', headers: bearer(first.token) })).status, 200);
      assert.equal((await stateOf(later.token, keptToo))['state'], 'pending', 'after a cancel');
    } finally {
      await replica.close();
    }
  });

  it('neither previews nor approves a change in a workspace whose bindings its person no longer manages, though they still view it', async () => {
    await harness.store.commit(randomUUID(), [
      { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA08', MEMBER_USER, 'workspace_viewer', { workspaceId: OPS_WORKSPACE }), expectedRevision: null },
      { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA09', MEMBER_USER, 'workspace_admin', { workspaceId: OPS_WORKSPACE }, harness.now + 3 * 60_000), expectedRevision: null },
    ]);
    await harness.runtime.replication?.poll();
    const mo = await signIn(harness, MEMBER_USER);
    const minted = await json(await harness.request('/control/v1/management-keys', { method: 'POST', headers: mo, body: JSON.stringify({
      name: 'cli', personal: true, expiresIn: '30d', grants: [{ permissions: ['idp_bindings.stage'], scope: { workspaceIds: [OPS_WORKSPACE] } }],
    }) }));
    const token = String(minted['token']);
    const change = await stagedWithCode(token, [addTo(OPS_WORKSPACE, 'eng')]);
    const digest = await digestOf(mo, change);
    harness.now += 4 * 60_000;
    const later = await freshSignIn(MEMBER_USER);
    const shown = await json(await preview(later, change));
    assert.deepEqual([shown['review'], (shown['refusal'] as Body | null)?.['code']], [null, 'permission_denied'], JSON.stringify(shown));
    const refused = await refusal(await approve(later, change, digest));
    assert.deepEqual([refused.status, refused.code], [403, 'permission_denied']);
    assert.equal((await stateOf(token, change.id))['state'], 'pending');
    assert.deepEqual(groupsOf(OPS_WORKSPACE), ['ops-admins:admin', 'ops-viewers:viewer']);
  });

  it('commits one of two changes staged on one base, approved on two replicas, and makes the other stale', async () => {
    const token = await pat();
    const replica = await accessReplica(harness, { planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: join(dir, 'providers.json') } });
    try {
      const first = await stagedWithCode(token.token, [addTo(PROJECT_WORKSPACE, 'eng')]);
      const second = await stagedWithCode(token.token, [addTo(PROJECT_WORKSPACE, 'ops')]);
      replica.now = harness.now;
      const firstDigest = await digestOf(ada, first);
      const secondDigest = await digestOf(await signIn(replica, ADMIN_USER), second);
      assert.equal((await json(await approve(await freshSignIn(), first, firstDigest)))['state'], 'applied');
      replica.now = harness.now + 1000;
      const late = await replica.request(`${STAGE}/${second.id}/approve`, { method: 'POST', headers: await signIn(replica, ADMIN_USER), body: JSON.stringify({ userCode: second.code, reviewDigest: secondDigest }) });
      assert.deepEqual([late.status, (await refusal(late)).code], [409, 'staged_change_stale']);
      assert.equal((await stateOf(token.token, second.id))['state'], 'stale');
      assert.deepEqual(groupsOf(PROJECT_WORKSPACE), ['eng:viewer']);
    } finally {
      await replica.close();
    }
  });

  it('settles a commit whose reply was lost as applied, through the nonce it committed under', async () => {
    const token = await pat();
    const change = await stagedWithCode(token.token);
    const digest = await digestOf(ada, change);
    const store = harness.store as { commit: AccessHarness['store']['commit'] };
    const commit = store.commit;
    store.commit = async (...args) => {
      store.commit = commit;
      await commit(...args);
      throw new Error('the reply was lost');
    };
    const approved = await approve(await freshSignIn(), change, digest);
    assert.equal(approved.status, 200, await approved.clone().text());
    assert.equal((await stateOf(token.token, change.id))['state'], 'applied');
    await harness.runtime.replication?.poll();
    assert.deepEqual(groupsOf(PROJECT_WORKSPACE), ['eng:viewer']);
  });

  it('reports applied after a crash that followed the commit, past the change\'s deadline', async () => {
    const token = await pat();
    const change = await stagedWithCode(token.token);
    const digest = await digestOf(ada, change);
    const ephemeral = harness.store.ephemeral as { replace: AccessHarness['store']['ephemeral']['replace'] };
    const replace = ephemeral.replace;
    ephemeral.replace = async () => {
      ephemeral.replace = replace;
      throw new Error('the gateway stopped');
    };
    harness.now += 9 * 60_000;
    assert.equal((await approve(await signIn(harness, ADMIN_USER), change, digest)).status, 500);
    harness.now += 2 * 60_000;
    assert.equal((await stateOf(token.token, change.id))['state'], 'applied');
  });

  it('needs no recent sign-in to preview or deny, and a recent one to approve', async () => {
    const stale = await signIn(harness, ADMIN_USER, harness.now - 20 * 60_000);
    const token = await pat();
    const kept = await stagedWithCode(token.token, [addTo(PROJECT_WORKSPACE, 'eng')]);
    const denied = await stagedWithCode(token.token, [addTo(PROJECT_WORKSPACE, 'ops')]);
    assert.equal((await preview(stale, kept)).status, 200);
    assert.equal((await json(await harness.request(`${STAGE}/${denied.id}`, { method: 'DELETE', headers: stale })))['state'], 'denied');
    const guards = new Map(FOUNDATION_ROUTE_ROWS.filter((row) => row.pattern.startsWith(STAGE)).map((row) => [`${row.method} ${row.pattern}`, row.guard === undefined || 'byBody' in row.guard ? undefined : row.guard.stepUp]));
    assert.deepEqual(Object.fromEntries(guards), {
      [`POST ${STAGE}`]: undefined,
      [`GET ${STAGE}`]: undefined,
      [`POST ${STAGE}/:stagedId/preview`]: undefined,
      [`POST ${STAGE}/:stagedId/approve`]: 'always',
      [`GET ${STAGE}/:stagedId`]: undefined,
      [`DELETE ${STAGE}/:stagedId`]: undefined,
    });
  });

  it('applies a batch over two workspaces in one commit', async () => {
    const change = await stagedWithCode((await pat()).token, [addTo(PROJECT_WORKSPACE, 'eng'), addTo(OPS_WORKSPACE, 'eng', 'developer')]);
    const digest = await digestOf(ada, change);
    const session = await freshSignIn();
    const revision = (await harness.store.revision()).revision;
    assert.equal((await json(await approve(session, change, digest)))['state'], 'applied');
    assert.equal((await harness.store.revision()).revision, revision + 1, 'one commit');
    assert.deepEqual([groupsOf(PROJECT_WORKSPACE), groupsOf(OPS_WORKSPACE)], [['eng:viewer'], ['eng:developer', 'ops-admins:admin', 'ops-viewers:viewer']]);
    const events = await stagedChanges();
    assert.equal(events.length, 1, 'one event for the batch');
    assert.deepEqual([events[0]!['scope'], events[0]!['resource']], [{ tenantId: null, workspaceId: null }, { type: 'staged_change', id: change.id }]);
    const staged = (events[0]!['data'] as Body)['staged'] as Body;
    assert.deepEqual([staged['id'], staged['workspaceIds'], staged['edits']], [change.id, [PROJECT_WORKSPACE, OPS_WORKSPACE], [
      { workspaceId: PROJECT_WORKSPACE, change: 'added', providerId: 'okta', group: 'eng', role: 'viewer' },
      { workspaceId: OPS_WORKSPACE, change: 'added', providerId: 'okta', group: 'eng', role: 'developer' },
    ]]);
  });

  it('shows a held budget in fractions of a cent exactly, keeps it when a staged edit leaves it alone, and refuses one a staged edit sets', async () => {
    const path = `/control/v1/workspaces/${OPS_WORKSPACE}/idp-bindings`;
    const held = [
      { providerId: 'okta', group: 'ops-admins', role: 'admin', budget: { window: 'month', limit: '50.00' } },
      { providerId: 'okta', group: 'ops-viewers', role: 'viewer', budget: { window: 'month', limit: '50.009' } },
    ];
    const previewed = await json(await harness.request(`${path}?dryRun=true`, { method: 'PUT', headers: ada, body: JSON.stringify({ bindings: held }) }));
    assert.equal((await harness.request(path, { method: 'PUT', headers: ada, body: JSON.stringify({ bindings: held, acknowledge: (previewed['review'] as Body)['digest'] }) })).status, 200);
    const token = await pat();
    const fraction = await refusal(await stage(token.token, [{ workspaceId: PROJECT_WORKSPACE, add: [{ providerId: 'okta', group: 'eng', role: 'viewer', budget: { window: 'month', limit: '0.009' } }] }]));
    assert.deepEqual([fraction.status, fraction.code, (fraction.body['error'] as Body)['param']], [400, 'validation_failed', 'edits[0]']);
    const rounded = await stagedWithCode(token.token, [{ workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'ops-viewers', role: 'viewer', budget: { window: 'month', limit: '50.00' } }] }]);
    const [shown] = (await json(await preview(ada, rounded)))['edits'] as Body[];
    const limitOf = (list: unknown) => ((list as Body[]).find((binding) => binding['group'] === 'ops-viewers')?.['budget'] as Body)['limit'];
    assert.deepEqual([limitOf(shown?.['before']), limitOf(shown?.['bindings'])], ['50.009', '50.00'], 'the page shows what the cent hides');
    assert.equal((await harness.request(`${STAGE}/${rounded.id}`, { method: 'DELETE', headers: bearer(token.token) })).status, 200);
    const change = await stagedWithCode(token.token, [addTo(OPS_WORKSPACE, 'eng')]);
    const digest = await digestOf(ada, change);
    const outcome = await json(await approve(await freshSignIn(), change, digest));
    assert.equal(outcome['state'], 'applied', JSON.stringify(outcome));
    assert.equal(bindingsOf(OPS_WORKSPACE)?.find((binding) => binding.group === 'ops-viewers')?.budget?.limitNanoUsd, 50_009_000_000);
    const [committed] = await stagedChanges();
    assert.deepEqual((((committed?.['data'] as Body)['staged'] as Body)['edits'] as Body[]).map((edit) => edit['group']), ['eng'], 'the one edit the page showed');
    // As tdx keeps a budget: read the workspace, then stage a role change that carries the budget it shows.
    const read = (await json(await harness.request(`/control/v1/workspaces/${OPS_WORKSPACE}`, { headers: ada })))['idpBindings'] as Body[];
    const kept = read.find((binding) => binding['group'] === 'ops-viewers')?.['budget'];
    assert.deepEqual(kept, { window: 'month', limit: '50.009' }, 'the workspace shows the budget exactly');
    const promote = await stagedWithCode(token.token, [{ workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'ops-viewers', role: 'developer', budget: kept }] }]);
    const promoteDigest = await digestOf(ada, promote);
    const promoted = await json(await approve(await freshSignIn(), promote, promoteDigest));
    assert.equal(promoted['state'], 'applied', JSON.stringify(promoted));
    const after = bindingsOf(OPS_WORKSPACE)?.find((binding) => binding.group === 'ops-viewers');
    assert.deepEqual([after?.role, after?.budget?.limitNanoUsd], ['developer', 50_009_000_000]);
  });

  it('previews each workspace of a batch with its slug, the bindings it holds now and the bindings it would hold', async () => {
    const change = await stagedWithCode((await pat()).token, [addTo(PROJECT_WORKSPACE, 'eng'), { workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'ops-viewers', role: 'developer' }] }]);
    const shown = await json(await preview(ada, change));
    assert.equal(shown['refusal'], null, JSON.stringify(shown['refusal']));
    const [project, ops] = shown['edits'] as Body[];
    assert.deepEqual(project, { workspaceId: PROJECT_WORKSPACE, name: 'Project', slug: 'project', before: [], bindings: [{ providerId: 'okta', group: 'eng', role: 'viewer' }] });
    assert.deepEqual([ops?.['slug'], ops?.['before'], ops?.['bindings']], ['ops', [
      { providerId: 'okta', group: 'ops-admins', role: 'admin', budget: { window: 'month', limit: '50.00' } },
      { providerId: 'okta', group: 'ops-viewers', role: 'viewer' },
    ], [
      { providerId: 'okta', group: 'ops-admins', role: 'admin', budget: { window: 'month', limit: '50.00' } },
      { providerId: 'okta', group: 'ops-viewers', role: 'developer' },
    ]]);
  });

  it('journals a one-workspace staged batch install-wide, and the dashboard\'s own edit in its workspace', async () => {
    const change = await stagedWithCode((await pat()).token, [{ workspaceId: OPS_WORKSPACE, add: [{ providerId: 'okta', group: 'ops-viewers', role: 'developer' }] }]);
    const digest = await digestOf(ada, change);
    assert.equal((await json(await approve(await freshSignIn(), change, digest)))['state'], 'applied');
    const [batch] = await stagedChanges();
    assert.deepEqual(batch?.['scope'], { tenantId: null, workspaceId: null });
    assert.deepEqual(((batch?.['data'] as Body)['staged'] as Body)['edits'], [{ workspaceId: OPS_WORKSPACE, change: 'changed', providerId: 'okta', group: 'ops-viewers', role: 'developer', before: { role: 'viewer' } }]);
    await commitElsewhere('direct');
    const direct = (await harness.journal()).filter((record) => record['eventType'] === 'control.change.completed' && (record['data'] as Body)['action'] === 'workspace.idp_bindings_update').at(-1);
    assert.deepEqual([direct?.['scope'], (direct?.['data'] as Body)['staged']], [{ tenantId: null, workspaceId: 'ws_default' }, undefined]);
  });

  it('makes a batch stale, before any review, when its second workspace moved after staging, and changes neither', async () => {
    const token = await pat();
    const change = await stagedWithCode(token.token, [addTo(PROJECT_WORKSPACE, 'eng'), addTo(OPS_WORKSPACE, 'eng')]);
    const path = `/control/v1/workspaces/${OPS_WORKSPACE}/idp-bindings`;
    const moved = [{ providerId: 'okta', group: 'ops-admins', role: 'admin', budget: { window: 'month', limit: '50.00' } }];
    const previewed = await json(await harness.request(`${path}?dryRun=true`, { method: 'PUT', headers: ada, body: JSON.stringify({ bindings: moved }) }));
    assert.equal((await harness.request(path, { method: 'PUT', headers: ada, body: JSON.stringify({ bindings: moved, acknowledge: (previewed['review'] as Body)['digest'] }) })).status, 200);
    const shown = await json(await preview(ada, change));
    assert.deepEqual([shown['review'], (shown['refusal'] as Body)['code']], [null, 'staged_change_stale']);
    const refused = await refusal(await approve(await freshSignIn(), change, 'sha256:not-a-review'));
    assert.deepEqual([refused.status, refused.code, (refused.body['error'] as Body)['workspaces']], [409, 'staged_change_stale', [OPS_WORKSPACE]]);
    assert.equal((await stateOf(token.token, change.id))['state'], 'stale');
    assert.deepEqual([groupsOf(PROJECT_WORKSPACE), groupsOf(OPS_WORKSPACE)], [[], ['ops-admins:admin']]);
  });

  it('refuses a query string on preview and approve, and an approve without a review digest, writing nothing', async () => {
    const change = await stagedWithCode((await pat()).token);
    const withQuery = await refusal(await harness.request(`${STAGE}/${change.id}/preview?dryRun=true`, { method: 'POST', headers: ada, body: JSON.stringify({ userCode: change.code }) }));
    assert.deepEqual([withQuery.status, (withQuery.body['error'] as Body)['param']], [400, 'query']);
    const digest = await digestOf(ada, change);
    const session = await freshSignIn();
    const approveQuery = await harness.request(`${STAGE}/${change.id}/approve?dryRun=false`, { method: 'POST', headers: session, body: JSON.stringify({ userCode: change.code, reviewDigest: digest }) });
    assert.equal(approveQuery.status, 400);
    const noDigest = await refusal(await post(`${STAGE}/${change.id}/approve`, session, { userCode: change.code }));
    assert.deepEqual([noDigest.status, (noDigest.body['error'] as Body)['param']], [400, 'reviewDigest']);
    assert.deepEqual(groupsOf(PROJECT_WORKSPACE), []);
    assert.equal((await slotRecords())[0]?.body['state'], 'pending');
  });

  it('sends a change back to waiting on review_stale, and commits the next approve under a new nonce', async () => {
    const change = await stagedWithCode((await pat()).token);
    const firstDigest = await digestOf(ada, change);
    const session = await freshSignIn();
    const nonces: string[] = [];
    const ephemeral = harness.store.ephemeral as { compareAndSet: AccessHarness['store']['ephemeral']['compareAndSet'] };
    const compareAndSet = ephemeral.compareAndSet;
    ephemeral.compareAndSet = async (namespace, kind, id, version, next, expiresAt) => {
      if (next?.body['state'] === 'applying') nonces.push(String(next.body['nonce']));
      return compareAndSet(namespace, kind, id, version, next, expiresAt);
    };
    const store = harness.store as { commit: AccessHarness['store']['commit'] };
    const commit = store.commit;
    const committed: string[] = [];
    store.commit = async (nonce, ...rest) => {
      committed.push(nonce);
      return commit(nonce, ...rest);
    };
    try {
      await commitElsewhere('elsewhere');
      const stale = await refusal(await approve(session, change, firstDigest));
      assert.deepEqual([stale.status, stale.code], [409, 'review_stale']);
      assert.equal((await slotRecords())[0]?.body['state'], 'pending');
      const secondDigest = await digestOf(ada, change);
      assert.equal((await json(await approve(session, change, secondDigest)))['state'], 'applied', 'a retry on the same sign-in goes on');
    } finally {
      ephemeral.compareAndSet = compareAndSet;
      store.commit = commit;
    }
    assert.equal(nonces.length, 2);
    assert.notEqual(nonces[0], nonces[1]);
    assert.equal(committed.at(-1), nonces[1]);
    assert.ok(!committed.includes(nonces[0]!), 'nothing committed under the first nonce');
  });

  it('spends one sign-in on one change: a second change needs a new sign-in', async () => {
    const token = await pat();
    const first = await stagedWithCode(token.token, [addTo(PROJECT_WORKSPACE, 'eng')]);
    const second = await stagedWithCode(token.token, [addTo(OPS_WORKSPACE, 'eng')]);
    const firstDigest = await digestOf(ada, first);
    await digestOf(ada, second);
    const session = await freshSignIn();
    assert.equal((await json(await approve(session, first, firstDigest)))['state'], 'applied');
    const secondDigest = await digestOf(ada, second);
    const spent = await refusal(await approve(session, second, secondDigest));
    assert.deepEqual([spent.status, spent.code], [403, 'reauthentication_required']);
    assert.equal((await stateOf(token.token, second.id))['state'], 'pending');
    assert.equal((await json(await approve(await freshSignIn(), second, secondDigest)))['state'], 'applied');
  });

  it('names no key outside the batch\'s workspaces in its review', async () => {
    const minted = await json(await post('/control/v1/inference-keys', ada, { name: 'ops-pipeline', allowedModels: [accessModels().model], owner: { kind: 'service', workspaceId: OPS_WORKSPACE } }));
    const rules = `/control/v1/workspaces/${OPS_WORKSPACE}/rules`;
    const lifetime = { rules: { maxKeyLifetimeDays: 1 } };
    const previewed = await json(await harness.request(`${rules}?dryRun=true`, { method: 'PUT', headers: ada, body: JSON.stringify(lifetime) }));
    assert.equal((await harness.request(rules, { method: 'PUT', headers: ada, body: JSON.stringify({ ...lifetime, acknowledge: (previewed['review'] as Body)['digest'] }) })).status, 200);
    const change = await stagedWithCode((await pat()).token, [addTo(PROJECT_WORKSPACE, 'eng')]);
    const shown = JSON.stringify(await json(await preview(ada, change)));
    assert.ok(!shown.includes(String(minted['id'])) && !shown.includes('ops-pipeline'), shown);
  });

  it('leaves the document revision unchanged on a preview', async () => {
    const change = await stagedWithCode((await pat()).token);
    const revision = (await harness.store.revision()).revision;
    await digestOf(ada, change);
    assert.equal((await harness.store.revision()).revision, revision);
  });

  it('shows the refusal when a provider was removed after staging, and approving ends the change refused', async () => {
    const token = await pat();
    const change = await stagedWithCode(token.token);
    const other = join(dir, 'other-providers.json');
    writeFileSync(other, JSON.stringify({ providers: [{ id: 'entra', displayName: 'Entra', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none' }] }));
    const replica = await accessReplica(harness, { planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: other } });
    try {
      replica.now = harness.now;
      const page = await signIn(replica, ADMIN_USER);
      const shown = await json(await replica.request(`${STAGE}/${change.id}/preview`, { method: 'POST', headers: page, body: JSON.stringify({ userCode: change.code }) }));
      assert.deepEqual([shown['review'], (shown['refusal'] as Body)['code']], [null, 'validation_failed']);
      replica.now += 1000;
      const refused = await replica.request(`${STAGE}/${change.id}/approve`, { method: 'POST', headers: await signIn(replica, ADMIN_USER), body: JSON.stringify({ userCode: change.code, reviewDigest: 'sha256:none' }) });
      assert.equal(refused.status, 400);
      harness.now = replica.now;
      assert.deepEqual(await stateOf(token.token, change.id), { object: 'staged_change', id: change.id, state: 'refused', errorCode: 'validation_failed' });
    } finally {
      await replica.close();
    }
  });

  it('ends a change as stale at its fourth review_stale, which frees its slot', async () => {
    const token = await pat();
    const change = await stagedWithCode(token.token);
    const digest = await digestOf(ada, change);
    const session = await freshSignIn();
    await commitElsewhere('elsewhere');
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      assert.equal((await refusal(await approve(session, change, digest))).code, 'review_stale');
      assert.equal((await stateOf(token.token, change.id))['state'], attempt < 4 ? 'pending' : 'stale');
    }
    assert.deepEqual(await slotRecords(), []);
  });
});

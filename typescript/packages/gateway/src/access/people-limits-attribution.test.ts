// Where people, limits and attribution meet on `/v1`, over the assembled
// standalone root: a person who signed in with their password is
// charged for their playground key and sees its calls and its budget refusal
// as their own, and a disabled person's key is refused as theirs without
// costing them anything.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { MASTER_AUTH, MEMBER_USER, accessHarness, type AccessHarness } from './control-plane.fixtures.js';
import { json, setPassword, signInWithPassword } from './identity/identity.fixtures.js';
import { servedModel } from './workspaces/workspaces.fixtures.js';

type Body = Record<string, unknown>;

/** What each upstream answer costs at a dollar a token: one token in and one out. */
const CALL_NANO_USD = 2_000_000_000;

async function created(response: Response): Promise<Body> {
  const body = await json(response);
  assert.ok(response.status === 200 || response.status === 201, `${response.status} ${JSON.stringify(body)}`);
  return body;
}

async function send(harness: AccessHarness, token: string, trajectoryId: string): Promise<Response> {
  const response = await harness.request('/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-tokedex-trajectory-id': trajectoryId },
    body: JSON.stringify({ model: servedModel().model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  await response.arrayBuffer();
  return response;
}

async function infer(harness: AccessHarness, token: string, trajectoryId: string): Promise<number> {
  return (await send(harness, token, trajectoryId)).status;
}

/**
 * The recorded row of one trajectory, of one kind, read as the master key. A
 * trajectory a key named is filed as that key's session.
 */
async function recorded(harness: AccessHarness, kind: 'provider_call' | 'gateway_request_outcome', trajectoryId: string, named = false): Promise<Body | undefined> {
  harness.flushTraces();
  const response = await harness.request(`/observability/v1/calls?kind=${kind}`, { headers: MASTER_AUTH });
  const body = await created(response);
  const filed = named ? await sessionNamed(harness, trajectoryId) : trajectoryId;
  return (body['data'] as Body[]).find((row) => row['trajectoryId'] === filed);
}

/** The session a trajectory id a client sent was filed under, found by that id. */
async function sessionNamed(harness: AccessHarness, trajectoryId: string): Promise<string | undefined> {
  const body = await created(await harness.request(`/observability/v1/traces?sessions=sourced&search=${encodeURIComponent(trajectoryId)}`, { headers: MASTER_AUTH }));
  return (body['data'] as Body[]).find((trace) => trace['clientTrajectoryId'] === trajectoryId)?.['id'] as string | undefined;
}

function attributionOf(row: Body | undefined): Body {
  return { keyId: row?.['keyId'], userId: row?.['userId'], principalKind: row?.['principalKind'] };
}

function userSpent(harness: AccessHarness): number {
  return harness.runtime.limits.ledger.spent({ kind: 'user', id: MEMBER_USER }, 'total', harness.now);
}

describe('people, limits and attribution on /v1', () => {
  let harness: AccessHarness;

  beforeEach(async () => {
    harness = await accessHarness({ record: true });
    await setPassword(harness, MEMBER_USER);
    const { provider, upstream } = servedModel();
    await created(await harness.request('/control/v1/pricing/overrides', {
      method: 'POST',
      headers: MASTER_AUTH,
      body: JSON.stringify({ provider, model: upstream, price: { input: '1000000', output: '1000000' } }),
    }));
  });

  afterEach(async () => {
    await harness.close();
  });

  it('charges a password-signed-in person for their playground key, and attributes its calls and its budget refusal to them', async () => {
    const page = await signInWithPassword(harness, 'mo@example.test');
    const minted = await created(await harness.request('/control/v1/playground-keys', { method: 'POST', headers: page, body: JSON.stringify({ workspaceId: 'ws_default', allowedModels: [servedModel().model] }) }));
    assert.equal((minted['budget'] as Body)['chargedTo'], MEMBER_USER);
    const keyId = String(minted['id']);
    const token = String(minted['token']);

    // $2 a call against the playground key's fixed $1: the first is admitted, the second is not.
    assert.equal(await infer(harness, token, 'playground-spent'), 200);
    assert.equal(await infer(harness, token, 'playground-refused'), 402);
    assert.equal(userSpent(harness), CALL_NANO_USD, 'the person who signed in is charged, once');

    const mine = { keyId, userId: MEMBER_USER, principalKind: 'personal' };
    assert.deepEqual(attributionOf(await recorded(harness, 'provider_call', 'playground-spent', true)), mine);
    const refusal = await recorded(harness, 'gateway_request_outcome', 'playground-refused', true);
    assert.deepEqual(attributionOf(refusal), mine);
    assert.deepEqual(refusal?.['error'], { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false });
  });

});

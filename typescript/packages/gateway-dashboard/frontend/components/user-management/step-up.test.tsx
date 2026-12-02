import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { RequestSpec } from '../../../src/client.js';
import { closeReveal, controlRequests, parseProfile } from '../../../src/user-management/shared.js';
import type { AuthMethodView } from '../../../src/user-management/shared-dto.js';
import { HttpError } from '../gateway.js';
import { retryAfterStepUp, runChange, stepUpMethods } from './step-up.js';

const STALE = new HttpError(403, 'this action needs a recent sign-in', 'reauthentication_required');

/** A gateway that asks for a fresh sign-in until the person has confirmed it is them. */
function gateway() {
  const sent: string[] = [];
  let confirmed = false;
  return {
    sent,
    confirm: async () => {
      sent.push('confirmed');
      confirmed = true;
    },
    request: async (spec: RequestSpec) => {
      sent.push(`${spec.method} ${spec.url}`);
      if (!confirmed) throw STALE;
      return {};
    },
  };
}

describe('step-up', () => {

  it('asks nothing for any other refusal, and a cancelled confirmation is the change\'s error', async () => {
    let asked = 0;
    const denied = new HttpError(403, 'not allowed', 'permission_denied');
    await assert.rejects(retryAfterStepUp(() => Promise.reject(denied), async () => void (asked += 1)), denied);
    assert.equal(asked, 0);
    const cancelled = new Error('Cancelled: the change needs you to confirm it is you.');
    await assert.rejects(retryAfterStepUp(() => Promise.reject(STALE), () => Promise.reject(cancelled)), cancelled);
  });

  it("steps up every change a button runs, ending one of a person's sessions among them", async () => {
    // `useAction` runs a change through here: a button needs no `withStepUp` of its own.
    const { sent, confirm, request } = gateway();
    const um = { withStepUp: <T,>(run: () => Promise<T>) => retryAfterStepUp(run, confirm) };
    await runChange(um, () => request(controlRequests.endUserSession('usr_a', 'ses_1')));
    assert.deepEqual(sent, ['DELETE /control/v1/users/usr_a/sessions/ses_1', 'confirmed', 'DELETE /control/v1/users/usr_a/sessions/ses_1']);
    // A gateway without user management has no step-up to ask for.
    const plain: string[] = [];
    await runChange(null, async () => void plain.push('ran'));
    assert.deepEqual(plain, ['ran']);
  });

  it("saves a new admin key's note once the person confirms, where the sign-in lapsed while the key was shown", async () => {
    // The reveal dialog sends its note this way, so Done is not refused for good.
    const { sent, confirm, request } = gateway();
    const um = { withStepUp: <T,>(run: () => Promise<T>) => retryAfterStepUp(run, confirm) };
    const outcome: string[] = [];
    await closeReveal((spec) => runChange(um, () => request(spec)), { type: 'management', id: 'mk_1', description: null }, 'the CI vault', {
      keepOpen: (message) => void outcome.push(`open: ${message}`),
      close: () => void outcome.push('closed'),
    });
    assert.deepEqual(sent, ['PATCH /control/v1/management-keys/mk_1', 'confirmed', 'PATCH /control/v1/management-keys/mk_1']);
    assert.deepEqual(outcome, ['closed']);
  });

  describe('how a person can confirm it is them', () => {
    const corp = { type: 'oidc', id: 'corp', displayName: 'Corp SSO' } as const;
    const social = { type: 'oidc', id: 'social', displayName: 'Social Login' } as const;
    const methods: readonly AuthMethodView[] = [{ type: 'password', breakGlassOnly: false, minLength: 8 }, corp, social];
    /** The profile as the gateway sends it, read the way the dialog reads it. */
    const person = (stepUpByPassword: boolean, identities: readonly { readonly providerId: string; readonly status: string }[]) =>
      parseProfile({
        object: 'profile',
        kind: 'user',
        user: {
          id: 'usr_a',
          email: 'a@example.test',
          displayName: 'A',
          status: 'active',
          identities: identities.map((identity, index) => ({ id: `idn_${index}`, issuerHost: 'idp.example.test', linkedAt: null, ...identity })),
        },
        hasPassword: true,
        mayHoldPassword: stepUpByPassword,
        stepUpByPassword,
        stepUpUntil: null,
      });

    it('keeps the password, and every provider, for a person whose password works', () => {
      assert.deepEqual(stepUpMethods(person(true, []), methods), { password: true, providers: [corp, social] });
    });

    it('offers only the configured providers a person without a working password is linked to', () => {
      const linked = person(false, [{ providerId: 'social', status: 'linked' }, { providerId: 'corp', status: 'deprovisioned' }, { providerId: 'retired', status: 'linked' }]);
      assert.deepEqual(stepUpMethods(linked, methods), { password: false, providers: [social] });
      assert.deepEqual(stepUpMethods(person(false, [{ providerId: 'retired', status: 'linked' }]), methods), { password: false, providers: [] });
    });

  });
});

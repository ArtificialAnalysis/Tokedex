// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseAuthFragment } from '../../../src/user-management/shared.js';
import type { PrincipalSummary, SessionView } from '../../../src/user-management/shared-dto.js';
import { ReturnNoticeBanner, returnNoticeAfter, returnNoticeFrom, type ReturnNotice } from './return-notice.js';
import { STEP_UP_PENDING_KEY, clearStepUpPending, rememberStepUpPending, takeStepUpPending, type PendingStepUpStorage } from './step-up.js';

const NOW = Date.UTC(2026, 10, 14, 9, 0, 0);
const iso = (at: number) => new Date(at).toISOString();
const person = (id: string): PrincipalSummary => ({ kind: 'user', id, name: id, breakGlass: false });
const ADA = person('usr_ada');
const BEA = person('usr_bea');

function session(id: string, stepUpUntil: string | null): SessionView {
  return {
    id, kind: 'user', method: 'oidc', createdAt: iso(NOW - 3_600_000), authenticatedAt: iso(NOW - 3_600_000), lastSeenAt: iso(NOW),
    idleExpiresAt: iso(NOW + 3_600_000), absoluteExpiresAt: iso(NOW + 7_200_000), stepUpUntil, client: { agent: null, ipPrefix: null }, current: true,
  };
}

/** A tab's sessionStorage, which outlives the page load the provider's round trip makes. */
function tabStorage(): PendingStepUpStorage & { readonly has: () => boolean } {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    has: () => items.has(STEP_UP_PENDING_KEY),
  };
}

/** Ada's stale session ses_ada (its step-up window long closed) leaves for Corp SSO from the dialog. */
const ADA_BEFORE = iso(NOW - 3_000_000);
function leaveFromAda(storage: PendingStepUpStorage): void {
  rememberStepUpPending({ sessionId: 'ses_ada', principalKind: 'user', principalId: ADA.id, provider: 'Corp SSO', stepUpUntil: ADA_BEFORE, startedAt: NOW - 30_000 }, storage);
}

/** The next page load: what arrived, read once, and the session the load restored. */
function arrive(storage: PendingStepUpStorage, hash: string, principal: PrincipalSummary, restored: SessionView): ReturnNotice | null {
  return returnNoticeFrom(parseAuthFragment(hash), takeStepUpPending(storage), { principal, session: restored }, NOW);
}

describe('the notice a step-up round trip comes back with', () => {
  it("says it is confirmed only to the session that left, once the gateway really did step it up", () => {
    const storage = tabStorage();
    leaveFromAda(storage);
    const notice = arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', iso(NOW + 600_000)));
    assert.equal(notice?.text, "Confirmed it's you. Make the change again.");
    assert.equal(notice?.sessionId, 'ses_ada');
    assert.equal(storage.has(), false, 'read once');
  });

  it('says nothing to another person whose cookie came back from the provider, and forgets the round trip', () => {
    const storage = tabStorage();
    leaveFromAda(storage);
    assert.equal(arrive(storage, '#step_up=confirmed', BEA, session('ses_bea', iso(NOW + 600_000))), null);
    assert.equal(storage.has(), false);
    assert.equal(arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', iso(NOW + 600_000))), null, 'nothing is left for a later load');
  });

  it('says nothing to the same person in another session', () => {
    const storage = tabStorage();
    leaveFromAda(storage);
    assert.equal(arrive(storage, '#step_up=confirmed', ADA, session('ses_ada_other_tab', iso(NOW + 600_000))), null);
  });

  it('says nothing when the session was not stepped up meanwhile: its window unchanged, or already closed', () => {
    for (const [why, until] of [['unchanged', ADA_BEFORE], ['closed', iso(NOW - 1)], ['none', null]] as const) {
      const storage = tabStorage();
      leaveFromAda(storage);
      assert.equal(arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', until)), null, why);
    }
    // A session that was already stepped up when it left is not confirmed by coming back the same.
    const storage = tabStorage();
    rememberStepUpPending({ sessionId: 'ses_ada', principalKind: 'user', principalId: ADA.id, provider: 'Corp SSO', stepUpUntil: iso(NOW + 300_000), startedAt: NOW - 30_000 }, storage);
    assert.equal(arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', iso(NOW + 300_000))), null);
  });

  it('says why a step-up was refused to the session that asked, naming its provider, and to nobody else', () => {
    const storage = tabStorage();
    leaveFromAda(storage);
    const refused = arrive(storage, '#auth_error=reauth_auth_time_missing', ADA, session('ses_ada', ADA_BEFORE));
    assert.equal(refused?.error, true);
    assert.match(refused?.text ?? '', /^Corp SSO did not say when you last signed in/);
    leaveFromAda(storage);
    assert.equal(arrive(storage, '#auth_error=reauth_auth_time_missing', BEA, session('ses_bea', null)), null);
    // A refusal the round trip did not name its provider in reads without it.
    leaveFromAda(storage);
    assert.doesNotMatch(arrive(storage, '#auth_error=sso_no_role', ADA, session('ses_ada', ADA_BEFORE))?.text ?? '', /Corp SSO/);
  });

  it('says nothing of a fragment no step-up of this session left for: a hand-made one, or a link or test sign-in', () => {
    const storage = tabStorage();
    assert.equal(arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', iso(NOW + 600_000))), null);
    assert.equal(arrive(storage, '#auth_error=sso_account_exists', ADA, session('ses_ada', ADA_BEFORE)), null);
    storage.setItem(STEP_UP_PENDING_KEY, '{"sessionId":"ses_ada"}');
    assert.equal(arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', iso(NOW + 600_000))), null, 'a record it cannot read');
    assert.equal(storage.has(), false);
  });

  it('forgets the round trip at sign-out, so a later load says nothing', () => {
    const storage = tabStorage();
    leaveFromAda(storage);
    clearStepUpPending(storage);
    assert.equal(storage.has(), false);
    assert.equal(arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', iso(NOW + 600_000))), null);
  });

  it('is said only to its session: not after it ends, nor to a re-entry, nor to someone else adopted in place', () => {
    const storage = tabStorage();
    leaveFromAda(storage);
    const notice = arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', iso(NOW + 600_000)));
    assert.notEqual(notice, null);
    assert.equal(returnNoticeAfter(notice, { kind: 'ended' }), null);
    assert.equal(returnNoticeAfter(notice, { kind: 'dismissed' }), null);
    // Expired, then signed in again as the same person: a new session.
    assert.equal(returnNoticeAfter(notice, { kind: 'established', sessionId: 'ses_ada_again' }), null);
    assert.equal(returnNoticeAfter(notice, { kind: 'established', sessionId: null }), null);
    assert.equal(returnNoticeAfter(notice, { kind: 'established', sessionId: 'ses_ada' }), notice);
    assert.equal(returnNoticeAfter(notice, { kind: 'adopted', principal: BEA }), null);
    assert.equal(returnNoticeAfter(notice, { kind: 'adopted', principal: ADA }), notice);
    assert.equal(returnNoticeAfter(notice, { kind: 'adopted', principal: null }), notice);
  });

  it('renders as a banner a person can dismiss', () => {
    const storage = tabStorage();
    leaveFromAda(storage);
    const confirmed = arrive(storage, '#step_up=confirmed', ADA, session('ses_ada', iso(NOW + 600_000)))!;
    assert.match(
      renderToStaticMarkup(<ReturnNoticeBanner notice={confirmed} onDismiss={() => undefined} />),
      /^<div class="master-key-banner ok" role="status">Confirmed it&#x27;s you\. Make the change again\. <button type="button" class="link-button">Dismiss<\/button><\/div>$/,
    );
    leaveFromAda(storage);
    const refused = arrive(storage, '#auth_error=reauth_auth_time_stale', ADA, session('ses_ada', ADA_BEFORE))!;
    assert.match(renderToStaticMarkup(<ReturnNoticeBanner notice={refused} onDismiss={() => undefined} />), /^<div class="master-key-banner" role="alert">Corp SSO says you last signed in there too long ago/);
  });
});

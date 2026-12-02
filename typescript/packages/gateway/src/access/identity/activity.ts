// When each person last signed in, and how: operational facts kept in the
// ephemeral store (`identity/user_activity/<usr_…>`, 400 days), so signing in
// never writes an audited revision.
//
// Two of them carry authority. `ssoIdentities` notes, per linked identity
// (`identityLinkUniqueKey`), the last sign-in through it at an authoritative
// provider: a personal access token held by an IdP-linked person works only
// while EVERY such identity of theirs signed in recently (`SSO_FRESHNESS_MS`),
// so removing someone at any authoritative identity provider ends their
// tokens within a fortnight even without SCIM, however many other identities
// they linked and keep using. `lastSsoSignInAt` is the latest of them, shown
// on the profile. And `failedSinceLastSignIn` is shown at the next sign-in,
// so a person learns someone tried their account.

import type { EphemeralStore } from '@tokedex/ports';
import { iso, type UserId } from '../contract/index.js';

export const USER_ACTIVITY_KIND = 'user_activity';
const NAMESPACE = 'identity';
const RETENTION_MS = 400 * 24 * 60 * 60_000;

export interface UserActivity {
  readonly lastSignInAt: number | null;
  readonly lastSignInMethod: string | null;
  /** The last sign-in through an authoritative identity provider. */
  readonly lastSsoSignInAt: number | null;
  /** The last sign-in through each identity at an authoritative provider, by `identityLinkUniqueKey`. */
  readonly ssoIdentities: Readonly<Record<string, number>>;
  readonly failedSinceLastSignIn: number;
}

/** Identities noted per person: far more than anyone links, and the record stays small. */
const MAX_NOTED_IDENTITIES = 16;

const EMPTY: UserActivity = { lastSignInAt: null, lastSignInMethod: null, lastSsoSignInAt: null, ssoIdentities: {}, failedSinceLastSignIn: 0 };

function orNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function notedIdentities(value: unknown): Readonly<Record<string, number>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const noted: Record<string, number> = {};
  for (const [identity, at] of Object.entries(value)) {
    const ms = orNull(at);
    if (ms !== null) noted[identity] = ms;
  }
  return noted;
}

/** Note a sign-in through `identity`, keeping the most recent identities within the bound. */
function withIdentity(noted: Readonly<Record<string, number>>, identity: string, at: number): Readonly<Record<string, number>> {
  const entries = Object.entries({ ...noted, [identity]: at }).sort(([, left], [, right]) => right - left);
  return Object.fromEntries(entries.slice(0, MAX_NOTED_IDENTITIES));
}

export interface UserActivityStore {
  read(userId: string): Promise<UserActivity>;
  /** A successful sign-in; returns the failures it clears, to show once. */
  signedIn(userId: UserId, method: string, options: { readonly authoritativeSso: boolean; readonly identity?: string }): Promise<number>;
  failed(userId: UserId): Promise<void>;
}

export function createUserActivityStore(ephemeral: EphemeralStore, now: () => number): UserActivityStore {
  async function load(userId: string): Promise<{ readonly activity: UserActivity; readonly version: number | null }> {
    const record = await ephemeral.get(NAMESPACE, USER_ACTIVITY_KIND, userId, iso(now()));
    if (record === undefined) return { activity: EMPTY, version: null };
    const body = record.body as Record<string, unknown>;
    return {
      activity: {
        lastSignInAt: orNull(body['lastSignInAt']),
        lastSignInMethod: typeof body['lastSignInMethod'] === 'string' ? body['lastSignInMethod'] : null,
        lastSsoSignInAt: orNull(body['lastSsoSignInAt']),
        ssoIdentities: notedIdentities(body['ssoIdentities']),
        failedSinceLastSignIn: orNull(body['failedSinceLastSignIn']) ?? 0,
      },
      version: record.version,
    };
  }

  /**
   * Read-modify-write, retried a few times. Activity never refuses a sign-in,
   * but a note that could not be written is thrown, never dropped: the
   * caller says so, since a lost SSO note stops the person's tokens.
   */
  async function update(userId: string, change: (activity: UserActivity) => UserActivity): Promise<UserActivity> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { activity, version } = await load(userId);
      const next = change(activity);
      const draft = { namespace: NAMESPACE, kind: USER_ACTIVITY_KIND, id: userId, parentId: null, body: { ...next }, expiresAt: iso(now() + RETENTION_MS) };
      const written = version === null ? (await ephemeral.putIfAbsent(draft)) !== undefined : await ephemeral.compareAndSet(NAMESPACE, USER_ACTIVITY_KIND, userId, version, draft);
      if (written) return activity;
    }
    throw new Error(`the activity record of ${userId} kept changing under four attempts to write it`);
  }

  return {
    read: async (userId) => (await load(userId)).activity,
    async signedIn(userId, method, options) {
      const at = now();
      const before = await update(userId, (activity) => ({
        lastSignInAt: at,
        lastSignInMethod: method,
        lastSsoSignInAt: options.authoritativeSso ? at : activity.lastSsoSignInAt,
        ssoIdentities: options.authoritativeSso && options.identity !== undefined ? withIdentity(activity.ssoIdentities, options.identity, at) : activity.ssoIdentities,
        failedSinceLastSignIn: 0,
      }));
      return before.failedSinceLastSignIn;
    },
    async failed(userId) {
      await update(userId, (activity) => ({ ...activity, failedSinceLastSignIn: activity.failedSinceLastSignIn + 1 }));
    },
  };
}

// One SSO round trip, from `start` to `callback`, held in two halves that
// must both be presented:
//
//   - a sealed `SameSite=Lax` cookie (AES-256-GCM under a subkey of the
//     verifier root, bound to this store) carrying the transaction id. Lax,
//     because the callback is a top-level navigation back from the provider,
//     which a Strict cookie would not ride; sealed, so a browser can neither
//     read nor forge it;
//   - a single-use ephemeral record, keyed by the transaction id's digest,
//     holding what the round trip is for: the provider, state, nonce, PKCE
//     verifier, intent, the user and session it is bound to, the invite it
//     accepts and where to return. The callback consumes it with a
//     compare-and-set to nothing, so a replayed callback finds nothing.
//
// The binding lives on the server: the cookie proves the browser started the
// round trip, and the record says what it may do. A `link`, `reauth` or
// `test` that comes back can only ever act on the session that started it.

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { EphemeralStore } from '@tokedex/ports';
import { iso, type UserId } from '../../contract/index.js';

export const OIDC_TX_KIND = 'oidc_tx';
export const OIDC_TX_TTL_MS = 10 * 60_000;
export const OIDC_TX_COOKIE_PATH = '/auth/v1/oidc/';
const NAMESPACE = 'identity';

export type OidcIntent = 'login' | 'invite' | 'bootstrap' | 'reauth' | 'link' | 'test';

export interface OidcTransaction {
  readonly providerId: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly intent: OidcIntent;
  /** The user a session-bound intent acts for. */
  readonly userId: UserId | null;
  /** The session (`ses_…`) a session-bound intent was started from. */
  readonly sessionId: string | null;
  readonly inviteId: string | null;
  readonly returnTo: string;
  readonly startedAt: number;
}

export function oidcTxKey(root: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(root, 'hex'), Buffer.alloc(0), 'tokedex/identity/oidc-tx/v1', 32));
}

function recordId(txId: string): string {
  return createHash('sha256').update(txId, 'utf8').digest('base64url');
}

interface Sealed {
  readonly txId: string;
  readonly providerId: string;
  readonly exp: number;
}

export function sealTransactionCookie(key: Buffer, storeId: string, payload: Sealed): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(storeId, 'utf8'));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** The cookie's contents, or undefined when it was not sealed here, was altered, or is past its time. */
export function openTransactionCookie(key: Buffer, storeId: string, value: string, now: number): Sealed | undefined {
  try {
    const raw = Buffer.from(value, 'base64url');
    if (raw.length < 29) return undefined;
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(storeId, 'utf8'));
    decipher.setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as unknown;
    if (typeof payload !== 'object' || payload === null) return undefined;
    const { txId, providerId, exp } = payload as Record<string, unknown>;
    if (typeof txId !== 'string' || typeof providerId !== 'string' || typeof exp !== 'number' || now >= exp) return undefined;
    return { txId, providerId, exp };
  } catch {
    return undefined;
  }
}

export interface TransactionStore {
  /** Record a transaction; returns the id the sealed cookie carries. */
  begin(transaction: OidcTransaction, now: number): Promise<string>;
  /** Consume it: exactly one caller gets it back. */
  consume(txId: string, now: number): Promise<OidcTransaction | undefined>;
}

function parseTransaction(body: Readonly<Record<string, unknown>>): OidcTransaction | undefined {
  const text = (field: string): string | null | undefined => {
    const value = body[field];
    return value === null ? null : typeof value === 'string' ? value : undefined;
  };
  const providerId = text('providerId');
  const state = text('state');
  const nonce = text('nonce');
  const codeVerifier = text('codeVerifier');
  const intent = text('intent');
  const returnTo = text('returnTo');
  const startedAt = body['startedAt'];
  if (typeof providerId !== 'string' || typeof state !== 'string' || typeof nonce !== 'string' || typeof codeVerifier !== 'string' || typeof returnTo !== 'string') return undefined;
  if (!['login', 'invite', 'bootstrap', 'reauth', 'link', 'test'].includes(intent ?? '') || typeof startedAt !== 'number') return undefined;
  const userId = text('userId');
  const sessionId = text('sessionId');
  const inviteId = text('inviteId');
  if (userId === undefined || sessionId === undefined || inviteId === undefined) return undefined;
  return { providerId, state, nonce, codeVerifier, intent: intent as OidcIntent, userId: userId as UserId | null, sessionId, inviteId, returnTo, startedAt };
}

export function createTransactionStore(ephemeral: EphemeralStore): TransactionStore {
  return {
    async begin(transaction, now) {
      const txId = randomBytes(32).toString('base64url');
      // A session-bound round trip is listed under its session, so ending the
      // session can find it; the others belong to nobody yet.
      const parentId = transaction.sessionId === null ? null : transaction.sessionId;
      const stored = await ephemeral.putIfAbsent({
        namespace: NAMESPACE,
        kind: OIDC_TX_KIND,
        id: recordId(txId),
        parentId,
        body: { ...transaction },
        expiresAt: iso(now + OIDC_TX_TTL_MS),
      });
      if (stored === undefined) throw new Error('an SSO transaction id collided with a live one');
      return txId;
    },
    async consume(txId, now) {
      const id = recordId(txId);
      const record = await ephemeral.get(NAMESPACE, OIDC_TX_KIND, id, iso(now));
      if (record === undefined) return undefined;
      if (!(await ephemeral.compareAndSet(NAMESPACE, OIDC_TX_KIND, id, record.version, null))) return undefined;
      return parseTransaction(record.body as Readonly<Record<string, unknown>>);
    },
  };
}

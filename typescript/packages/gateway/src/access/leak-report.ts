// `POST /v1/keys/report-compromised`: whoever holds a key's live secret may
// kill it, without an account.
//
// Possession is the authority. A scanner, a colleague or the holder posts the
// token; when it is an inference or management key and matches one of that
// key's live secrets, the system actor, acting on the report, revokes the key
// as compromised: terminal, every generation. The revocation is journaled as
// the key's own revoke event with the `leak_reported` reason, and neither the
// event nor the operator log carries the token. Whoever could have misused
// the key can only destroy it.
//
// No oracle. A well-shaped report is answered 202 before anything about the
// token is looked at: the checksum, the key lookup, the one HMAC and the
// revocation all run after the reply, so neither the body nor the time it
// takes says whether the token was live, or whether its key exists.
//
// It is mounted on the standalone root beside the data plane, and only with
// user management on; the gateway's app does not know it exists. A replica
// judges a report against its own snapshot, at most one poll behind the store.
//
// A matched report is never let go in silence. The revocation is a
// control-plane mutation like any other, so it follows the audit mode: in
// `local-required` a journal that cannot append refuses it, as it refuses an
// administrator's. A matched key whose revocation is refused is kept, by key
// id (never the token, which proved possession once and is not needed
// again), in the access store's ephemeral records, and retried with a
// growing delay until it is revoked, the key is gone, or a week has passed
// and it is given up; any replica, when it boots, picks the pending reports
// up too. The outage that refuses the revocation may refuse that record as
// well (the access store is down): the replica then holds the report in
// memory, retries it the same way, and stores it once the store answers, so
// a restart before then loses it, as the line logged when it is held says.
// A retry that fails, however it fails, schedules the next while anything is
// pending. Each refusal, and each report given up, is logged naming the key,
// that it is still live, and why, and what would let it through.

import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { EnvSource } from '@tokedex/engine';
import type { EphemeralRecord } from '@tokedex/ports';
import { matchKeySecret } from '../auth/access-token.js';
import { readBoundedBody } from '../bounded-body.js';
import { AccessApiError, describeError, iso } from './contract/index.js';
import type { AuthLimiter } from './identity/auth-limiter.js';
import type { AccessService } from './service.js';

export const REPORT_COMPROMISED_PATH = '/v1/keys/report-compromised';

/** A report is a token in a small JSON object; anything larger is not one. */
export const LEAK_REPORT_MAX_BODY_BYTES = 4096;

export const LEAK_REPORT_RECEIVED = { object: 'compromise_report', status: 'received' } as const;

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** Where a matched report waits while its revocation is refused. */
export const PENDING_LEAK_NAMESPACE = 'access';
export const PENDING_LEAK_KIND = 'leak_report';
const PENDING_PARENT = 'pending';
/** A report is retried this long; the key's own log line says so if it gives up. */
export const PENDING_LEAK_TTL_MS = 7 * 24 * 3_600_000;
/**
 * How long a stored report outlives its week: long enough for a retry, on any
 * replica, to find it due and log that it is given up, where the store would
 * otherwise let it lapse with no line at all.
 */
export const PENDING_LEAK_KEPT_PAST_TTL_MS = 24 * 3_600_000;
export const LEAK_RETRY_FIRST_MS = 1_000;
export const LEAK_RETRY_MAX_MS = 60_000;

export interface LeakReportOptions {
  readonly service: AccessService;
  /** The env the verifier root resolves under: the one the gateway authenticates with. */
  readonly env: EnvSource;
  /** Its own instance of the per-address limit, never the sign-in limiter's windows. */
  readonly limiter: AuthLimiter;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  /** Test seam: when a retry runs, in place of an unref'd timer; `run` settles when the retry has. */
  readonly retryAfter?: (ms: number, run: () => Promise<void>) => void;
}

export interface LeakReportPlane {
  /** Serves the one route, at its absolute path. */
  readonly app: Hono;
  /** Resolves once every report accepted so far has been acted on; the reply never waits for it. */
  settled(): Promise<void>;
  /**
   * Retry every pending report now; resolves when each has been tried once.
   * The plane calls it at boot, for reports another replica, or this one
   * before a restart, could not act on. A store that cannot be read or
   * cleared is logged, not thrown, and leaves the next retry scheduled.
   */
  retryPending(): Promise<void>;
}

interface MatchedKey {
  readonly keyId: string;
  readonly family: 'inference_key' | 'management_key';
  readonly workspaceId: string | null;
}

/** A matched key whose revocation was refused, and when it was reported. */
interface HeldReport {
  readonly live: MatchedKey;
  readonly reportedAt: number;
}

function labelOf(live: MatchedKey): string {
  return live.family === 'inference_key' ? 'inference key' : 'management key';
}

function v1Error(type: string, code: string, message: string) {
  return { error: { message, type, code } };
}

/** The reported token, or undefined when the body is not a small JSON object with a string `token`. */
async function reportedToken(c: Context): Promise<string | undefined> {
  const bytes = await readBoundedBody(c.req.raw, LEAK_REPORT_MAX_BODY_BYTES);
  if (bytes === undefined) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const token = (body as Record<string, unknown>)['token'];
  return typeof token === 'string' ? token : undefined;
}

export function createLeakReportPlane(options: LeakReportOptions): LeakReportPlane {
  const { service, env, limiter } = options;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const pending = new Set<Promise<void>>();
  // Reports of one live token that arrive together revoke it once.
  const revoking = new Set<string>();
  const ephemeral = service.store.ephemeral;
  // Reports the store would not take either: retried from here, and stored
  // as soon as it answers, so a restart or another replica can carry them on.
  const unstored = new Map<string, HeldReport>();
  const retryAfter = options.retryAfter ?? ((ms: number, run: () => Promise<void>) => setTimeout(() => void run(), ms).unref());
  let retryDelay = 0;
  let retryScheduled = false;

  /** The key a live secret of which this token is, or undefined: one HMAC at most, and none for noise. */
  function liveKeyOf(token: string): MatchedKey | undefined {
    // Session, invite and reset secrets are revoked by id on
    // the control plane; a report of one is answered the same and ignored. A
    // secret whose grace has ended no longer authenticates, so it proves no
    // hold on the key either. Its state does not matter: a disabled or
    // suspended key's leaked secret is still revoked.
    const matched = matchKeySecret(token, service.snapshot().keys, ['ik', 'mk'], env, clock());
    if (matched === undefined) return undefined;
    const { key, family } = matched;
    return { keyId: key.keyId, family: family === 'ik' ? 'inference_key' : 'management_key', workspaceId: key.owner.workspaceId };
  }

  /** Revoke a key a report matched; false when the revocation was refused and must be tried again. */
  async function revoke(live: MatchedKey): Promise<boolean> {
    const label = labelOf(live);
    try {
      await service.mutate({ kind: 'system', leakReport: true }, {
        action: `${live.family}.revoke`,
        resource: { type: live.family, id: live.keyId },
        scope: { workspaceId: live.workspaceId },
        changedFields: ['status', 'secretGeneration'],
        reasonCode: 'leak_reported',
        plan: (tx) => tx.keys.revoke(live.keyId, 'compromised'),
      }, { source: 'runtime', requestId: randomUUID() });
      warn(`[tokedex] ${label} ${live.keyId} was revoked: one of its live secrets was reported at POST ${REPORT_COMPROMISED_PATH}`);
      return true;
    } catch (error) {
      // Revoked meanwhile, or purged: nothing is left to do.
      if (error instanceof AccessApiError && (error.code === 'key_revoked' || error.code === 'not_found')) return true;
      warn(`[tokedex] a leak report matched ${label} ${live.keyId}, but its revocation was refused (${describeError(error)}), so the key is still live; the report is kept and retried until the key is revoked. While the control audit journal cannot append in local-required mode, no key can be revoked, here or on the control plane: restore the journal, or restart with TOKEDEX_CONTROL_JOURNAL_MODE=local-best-effort to revoke unaudited.`);
      return false;
    }
  }

  /** One try at a pending report's key; undefined while a report of it is being acted on already. */
  async function attempt(live: MatchedKey): Promise<boolean | undefined> {
    if (revoking.has(live.keyId)) return undefined;
    revoking.add(live.keyId);
    try {
      return await revoke(live);
    } finally {
      revoking.delete(live.keyId);
    }
  }

  /** Keep a refused report in the store, or here while the store refuses it too. */
  async function keep(report: HeldReport): Promise<void> {
    const { live, reportedAt } = report;
    try {
      await ephemeral.put({
        namespace: PENDING_LEAK_NAMESPACE,
        kind: PENDING_LEAK_KIND,
        id: live.keyId,
        parentId: PENDING_PARENT,
        body: { family: live.family, workspaceId: live.workspaceId, reportedAt },
        expiresAt: iso(reportedAt + PENDING_LEAK_TTL_MS + PENDING_LEAK_KEPT_PAST_TTL_MS),
      });
      unstored.delete(live.keyId);
    } catch (error) {
      if (!unstored.has(live.keyId)) {
        warn(`[tokedex] ${labelOf(live)} ${live.keyId} is still live, and the leak report against it could not be stored either (${describeError(error)}); this replica holds it and retries it until the key is revoked, and stores it once the access store answers. If this replica stops first the report is lost: revoke the key on the control plane.`);
      }
      unstored.set(live.keyId, report);
    }
  }

  function scheduleRetry(): void {
    if (retryScheduled) return;
    retryScheduled = true;
    retryDelay = retryDelay === 0 ? LEAK_RETRY_FIRST_MS : Math.min(retryDelay * 2, LEAK_RETRY_MAX_MS);
    retryAfter(retryDelay, async () => {
      retryScheduled = false;
      await retryPending().catch((error: unknown) => warn(`[tokedex] a retry of pending leak reports failed (${describeError(error)}); the keys they name are still live, and are tried again shortly`));
    });
  }

  function pendingReport(record: EphemeralRecord): HeldReport | undefined {
    const family = record.body['family'];
    const workspaceId = record.body['workspaceId'];
    const reportedAt = record.body['reportedAt'];
    if ((family !== 'inference_key' && family !== 'management_key') || (workspaceId !== null && typeof workspaceId !== 'string') || !Number.isSafeInteger(reportedAt)) return undefined;
    return { live: { keyId: record.id, family, workspaceId }, reportedAt: reportedAt as number };
  }

  /** A report retried for its whole week is given up, with a line saying its key is still live. */
  function weekIsUp(report: HeldReport, now: number): boolean {
    return now >= report.reportedAt + PENDING_LEAK_TTL_MS;
  }

  function warnGivenUp(live: MatchedKey): void {
    warn(`[tokedex] ${labelOf(live)} ${live.keyId} is still live: the leak report against it was retried for a week and is given up. Revoke the key on the control plane.`);
  }

  /** One try at every pending report; true while any is left. */
  async function retryPass(): Promise<boolean> {
    let left = false;
    let records: readonly EphemeralRecord[] = [];
    const now = clock();
    try {
      records = await ephemeral.listByParent(PENDING_LEAK_NAMESPACE, PENDING_LEAK_KIND, PENDING_PARENT, iso(now), 1000);
    } catch (error) {
      left = true;
      warn(`[tokedex] pending leak reports could not be read (${describeError(error)}); the keys they name are still live until a later retry reads them`);
    }
    for (const record of records) {
      const report = pendingReport(record);
      let givenUp: HeldReport | undefined;
      if (report !== undefined) {
        // The store holds this one, so this replica need not.
        unstored.delete(report.live.keyId);
        if (weekIsUp(report, now)) givenUp = report;
        else if ((await attempt(report.live)) !== true) {
          left = true;
          continue;
        }
      }
      try {
        const cleared = await ephemeral.compareAndSet(PENDING_LEAK_NAMESPACE, PENDING_LEAK_KIND, record.id, record.version, null);
        // Logged by the replica whose clear took, so once however many read it.
        if (givenUp !== undefined && cleared) warnGivenUp(givenUp.live);
      } catch (error) {
        left = true;
        warn(`[tokedex] a settled leak report for key ${record.id} could not be cleared from the access store (${describeError(error)}); a later retry clears it`);
      }
    }
    for (const report of [...unstored.values()]) {
      if (weekIsUp(report, now)) {
        unstored.delete(report.live.keyId);
        warnGivenUp(report.live);
        continue;
      }
      const { live } = report;
      const done = await attempt(live);
      if (done === true) unstored.delete(live.keyId);
      else if (done === false) {
        left = true;
        await keep(report);
      }
    }
    return left || unstored.size > 0;
  }

  async function retryPending(): Promise<void> {
    let left = true;
    try {
      left = await retryPass();
    } finally {
      // Whatever the pass hit, the next one is on the timer while anything is left.
      if (left) scheduleRetry();
      else retryDelay = 0;
    }
  }

  async function act(token: string): Promise<void> {
    const live = liveKeyOf(token);
    if (live === undefined) return;
    const done = await attempt(live);
    if (done === undefined) return;
    if (done) {
      unstored.delete(live.keyId);
      return;
    }
    await keep({ live, reportedAt: clock() });
    scheduleRetry();
  }

  function schedule(token: string): void {
    // After the reply: nothing about the token is judged while the caller waits.
    const job = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => act(token))
      .catch((error: unknown) => warn(`[tokedex] a leak report could not be checked: ${describeError(error)}`))
      .finally(() => pending.delete(job));
    pending.add(job);
  }

  const app = new Hono();
  app.post(REPORT_COMPROMISED_PATH, async (c) => {
    const admitted = limiter.admit(c, REPORT_COMPROMISED_PATH);
    if (!admitted.allowed) {
      return c.json(v1Error('rate_limit_error', 'rate_limited', 'too many leak reports from this address; try again shortly'), 429, { ...NO_STORE, 'Retry-After': String(admitted.retryAfterSeconds) });
    }
    const token = await reportedToken(c);
    if (token === undefined) return c.json(v1Error('invalid_request_error', 'invalid_request', 'the body must be a JSON object with a string "token"'), 400, NO_STORE);
    schedule(token);
    return c.json(LEAK_REPORT_RECEIVED, 202, NO_STORE);
  });

  return {
    app,
    async settled() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
    retryPending,
  };
}

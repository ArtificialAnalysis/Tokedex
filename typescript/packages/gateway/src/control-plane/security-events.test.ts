// Security events through the coordinator: a sign-in, a revoked session and a
// denial, journaled under the coordinator's mode, with denials coalesced so an
// unauthenticated flood cannot evict the journal's real history, and a refused
// principal named in its own windows.

import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it, vi, onTestFinished } from 'vitest';
import { assertNoForbiddenDataKeys, validateControlEvent } from '@tokedex/gateway-dashboard/control-events';
import { createInMemoryAuditJournal, type AuditJournal } from '@tokedex/ports';
import { DENIAL_COALESCE_WINDOW_MS } from '../access/contract/audit.js';
import { openControlEventJournal } from './journal/control-event-journal.js';
import { AuditUnavailableError, createMutationCoordinator, type CoordinatorActor, type SecurityEvent } from './mutation-coordinator.js';

const USER = 'usr_01J9ZX000000000000000000A1';
const SESSION = 'ses_01J9ZX000000000000000000S1';
const OTHER_SESSION = 'ses_01J9ZX000000000000000000S2';
const SESSION_USER: CoordinatorActor = { kind: 'user', publicId: USER, credentialId: SESSION, authMethod: 'session' };
const START = Date.parse('2026-09-29T10:00:00.000Z');

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-security-events-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// The same append-boundary gate the coordinator gives its own file journal.
function validatingJournal(): AuditJournal {
  return createInMemoryAuditJournal({
    validate: (record) => {
      const result = validateControlEvent(record);
      if (!result.ok) throw new Error(`invalid control event: ${result.errors.join('; ')}`);
      assertNoForbiddenDataKeys(record['data']);
    },
  });
}

function clock(): { readonly now: () => Date; advance(ms: number): void } {
  let at = START;
  return { now: () => new Date(at), advance: (ms) => { at += ms; } };
}

async function records(journal: AuditJournal): Promise<Record<string, any>[]> {
  return (await journal.readAll()).map((entry) => entry.record as Record<string, any>);
}

type Denial = Extract<SecurityEvent, { eventType: 'control.auth.denied' }>;

function denial(routeTemplate = '/auth/v1/session', reasonCode: Denial['reasonCode'] = 'invalid_credentials'): Denial {
  return { eventType: 'control.auth.denied', source: 'control_http', routeTemplate, reasonCode };
}

describe('security events: sign-ins and revoked sessions', () => {
  it('journals a sign-in with its actor, credential and method, and nothing about the person', async () => {
    const journal = validatingJournal();
    const coord = createMutationCoordinator({ journal, mode: 'local-required' });
    await coord.recordSecurityEvent({ eventType: 'control.auth.succeeded', source: 'control_http', actor: SESSION_USER, method: 'oidc', providerId: 'okta', requestId: 'req-1' });
    const [event] = await records(journal);
    assert.equal(event!.eventType, 'control.auth.succeeded');
    assert.equal(event!.category, 'audit');
    assert.deepEqual(event!.actor, { kind: 'user', id: USER, authMethod: 'session', credentialId: SESSION });
    assert.deepEqual(event!.data, { method: 'oidc', providerId: 'okta' });
    assert.equal(event!.correlation.requestId, 'req-1');
    assert.equal(event!.resource, undefined);
    await coord.close();
  });

  it('journals a revoked session as its resource, with who ended it and why', async () => {
    const journal = validatingJournal();
    const coord = createMutationCoordinator({ journal, mode: 'local-required' });
    await coord.recordSecurityEvent({ eventType: 'control.session.revoked', source: 'control_http', actor: SESSION_USER, sessionId: OTHER_SESSION, reasonCode: 'admin' });
    const [event] = await records(journal);
    assert.deepEqual(event!.resource, { type: 'session', id: OTHER_SESSION });
    assert.deepEqual(event!.data, { reasonCode: 'admin' });
    assert.equal(event!.actor.id, USER);
    await coord.close();
  });

  it('journals a staged change\'s request and resolution install-wide, naming the change, its workspaces and its token', async () => {
    const journal = validatingJournal();
    const coord = createMutationCoordinator({ journal, mode: 'local-required' });
    const stagedId = 'stg_AAAAAAAAAAAAAAAAAAAAAA';
    const keyId = '01J9ZX000000000000000000K1';
    const token: CoordinatorActor = { kind: 'user', publicId: USER, credentialId: keyId, authMethod: 'bearer' };
    await coord.recordSecurityEvent({ eventType: 'control.approval.requested', source: 'control_http', actor: token, data: { stagedId, operation: 'idp_bindings', workspaceIds: ['ws_default'], editCount: 2, keyId } });
    await coord.recordSecurityEvent({ eventType: 'control.approval.resolved', source: 'control_http', actor: SESSION_USER, data: { stagedId, operation: 'idp_bindings', outcome: 'denied', keyId } });
    const [requested, resolved] = await records(journal);
    assert.deepEqual(requested!.scope, { tenantId: null, workspaceId: null });
    assert.deepEqual(requested!.resource, { type: 'staged_change', id: stagedId });
    assert.deepEqual(requested!.data, { stagedId, operation: 'idp_bindings', workspaceIds: ['ws_default'], editCount: 2, keyId });
    assert.deepEqual(resolved!.data, { stagedId, operation: 'idp_bindings', outcome: 'denied', keyId });
    assert.equal(resolved!.actor.credentialId, SESSION);
    await assert.rejects(coord.recordSecurityEvent({ eventType: 'control.approval.resolved', source: 'control_http', actor: SESSION_USER, data: { stagedId: 'usr_1.1', operation: 'idp_bindings', outcome: 'denied', keyId } }), TypeError);
    await coord.close();
  });

  it('refuses a malformed session id or actor before journaling anything', async () => {
    const journal = validatingJournal();
    const coord = createMutationCoordinator({ journal, mode: 'local-required' });
    await assert.rejects(coord.recordSecurityEvent({ eventType: 'control.session.revoked', source: 'control_http', actor: SESSION_USER, sessionId: 'sess-1', reasonCode: 'self' }), TypeError);
    await assert.rejects(coord.recordSecurityEvent({ eventType: 'control.auth.succeeded', source: 'control_http', actor: { ...SESSION_USER, publicId: 'priya@example.com' }, method: 'password' }), TypeError);
    await assert.rejects(coord.recordSecurityEvent({ eventType: 'control.auth.succeeded', source: 'control_http', actor: { kind: 'user', publicId: USER, authMethod: 'session' }, method: 'password' }), TypeError);
    assert.deepEqual(await records(journal), []);
    await coord.close();
  });

  it('follows the journal mode: local-required fails closed, best-effort warns, off records nothing', async () => {
    const broken = (): AuditJournal => {
      const journal = createInMemoryAuditJournal();
      void journal.close();
      return journal;
    };
    const signIn: SecurityEvent = { eventType: 'control.auth.succeeded', source: 'control_http', actor: SESSION_USER, method: 'password' };
    const lost: string[] = [];
    const required = createMutationCoordinator({ journal: broken(), mode: 'local-required', warn: (message) => lost.push(message) });
    await assert.rejects(required.recordSecurityEvent(signIn), (error: unknown) => error instanceof AuditUnavailableError && error.reasonCode === 'journal_degraded');
    await assert.rejects(required.recordSecurityEvent(denial()), AuditUnavailableError);

    const warnings: string[] = [];
    const bestEffort = createMutationCoordinator({ journal: broken(), mode: 'local-best-effort', warn: (message) => warnings.push(message) });
    await bestEffort.recordSecurityEvent(signIn);
    assert.equal(warnings.length, 1);

    const off = createMutationCoordinator({ mode: 'off' });
    await off.recordSecurityEvent(signIn);
    await off.recordSecurityEvent(denial());
    await Promise.all([required.close(), bestEffort.close(), off.close()]);
    assert.equal(lost.length, 1, 'the refused denial was counted, and its count could not be journaled at shutdown either');
  });

  it('validates at the file journal boundary too', async () => {
    const coord = createMutationCoordinator({ journalDir: join(root, 'file', 'events'), mode: 'local-required' });
    await coord.recordSecurityEvent({ eventType: 'control.auth.succeeded', source: 'control_http', actor: { kind: 'master_key', principal: 'hmac1:v1:ab', authMethod: 'bearer' }, method: 'master_key' });
    await coord.recordSecurityEvent(denial());
    await coord.close();
    const reopened = openControlEventJournal({ dir: join(root, 'file', 'events') });
    try {
      const events = reopened.readAll().map((entry) => entry.record as Record<string, any>);
      assert.deepEqual(events.map((event) => event.eventType), ['control.auth.succeeded', 'control.auth.denied']);
      assert.match(events[0]!.actor.id, /^[0-9a-f]{64}$/, 'the master key is fingerprinted, as on a mutation');
      for (const event of events) assert.ok(validateControlEvent(event).ok);
    } finally {
      reopened.close();
    }
  });
});

describe('security events: denials are coalesced globally until someone is known', () => {
  it('auth-denied-flood-bounded: N unique emails in a minute cost at most two events', async () => {
    const journal = validatingJournal();
    const time = clock();
    const coord = createMutationCoordinator({ journal, mode: 'local-required', now: time.now });
    const N = 5_000;
    for (let index = 0; index < N; index += 1) {
      // A sign-in form's subject changes on every request. The input has no
      // field for it, so whatever a caller attaches never reaches the journal.
      const flooded: Denial & { readonly email: string } = { ...denial(), email: `victim-${index}@example.com` };
      await coord.recordSecurityEvent(flooded);
      time.advance(10);
    }
    assert.equal((await records(journal)).length, 1, 'inside the window only the leading denial is journaled');
    await coord.close();
    const events = await records(journal);
    assert.equal(events.length, 2, 'the leading denial and one summary');
    assert.deepEqual(events.map((event) => event.data.count), [1, N - 1]);
    assert.equal(events.reduce((sum, event) => sum + event.data.count, 0), N, 'the counts sum to the denials');
    assert.equal(events[0]!.data.firstAt, new Date(START).toISOString());
    assert.equal(events[1]!.data.firstAt, new Date(START + 10).toISOString());
    assert.equal(events[1]!.data.lastAt, new Date(START + (N - 1) * 10).toISOString());
    for (const event of events) {
      assert.deepEqual(event.actor, { kind: 'system', id: null, authMethod: 'none' }, 'a denial names no actor');
      assert.equal(event.data.routeTemplate, '/auth/v1/session');
      assert.equal(event.severity, 'warning');
    }
    assert.ok(!JSON.stringify(events).includes('example.com'), 'no email reaches the journal');
  });

  it('stays bounded per window over a sustained flood, and per (route, reason)', async () => {
    const journal = validatingJournal();
    const time = clock();
    const coord = createMutationCoordinator({ journal, mode: 'local-required', now: time.now });
    const minutes = 3;
    const pairs = [denial(), denial('/auth/v1/session', 'throttled'), denial('/control/v1/users/:userId', 'csrf_failed')];
    let sent = 0;
    for (let at = 0; at < minutes * DENIAL_COALESCE_WINDOW_MS; at += 20) {
      for (const pair of pairs) {
        await coord.recordSecurityEvent(pair);
        sent += 1;
      }
      time.advance(20);
    }
    await coord.close();
    const events = await records(journal);
    const k = 2 * pairs.length;
    for (let minute = 0; minute < minutes; minute += 1) {
      const from = START + minute * DENIAL_COALESCE_WINDOW_MS;
      const inWindow = events.filter((event) => {
        const at = Date.parse(event.occurredAt);
        return at >= from && at < from + DENIAL_COALESCE_WINDOW_MS;
      });
      assert.ok(inWindow.length <= k, `minute ${minute}: ${inWindow.length} events for ${pairs.length} (route, reason) pairs`);
    }
    assert.equal(events.length, minutes * k);
    assert.equal(events.reduce((sum, event) => sum + event.data.count, 0), sent);
  });

  it('journals a window\'s count when its timer fires, with no later denial or shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // node:test put its mock timers back after each case; so does this.
    onTestFinished(() => { vi.useRealTimers(); });
    try {
      const journal = validatingJournal();
      const time = clock();
      const coord = createMutationCoordinator({ journal, mode: 'local-required', now: time.now });
      for (let index = 0; index < 3; index += 1) {
        await coord.recordSecurityEvent(denial());
        time.advance(1_000);
      }
      assert.equal((await records(journal)).length, 1);
      vi.advanceTimersByTime(DENIAL_COALESCE_WINDOW_MS);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual((await records(journal)).map((event) => event.data.count), [1, 2]);
      await coord.close();
      assert.equal((await records(journal)).length, 2, 'nothing is left to flush');
    } finally {
      vi.useRealTimers();
    }
  });



  it('retries a timer\'s summary that could not be journaled, in a window of its own', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // node:test put its mock timers back after each case; so does this.
    onTestFinished(() => { vi.useRealTimers(); });
    try {
      let refuse = false;
      const inner = validatingJournal();
      const journal: AuditJournal = {
        ...inner,
        append: async (record) => {
          if (refuse) throw new Error('database unreachable');
          return inner.append(record);
        },
      };
      const time = clock();
      const coord = createMutationCoordinator({ journal, mode: 'local-required', now: time.now, warn: () => undefined });
      await coord.recordSecurityEvent(denial());
      await coord.recordSecurityEvent(denial());
      refuse = true;
      vi.advanceTimersByTime(DENIAL_COALESCE_WINDOW_MS);
      await new Promise((resolve) => setImmediate(resolve));
      refuse = false;
      vi.advanceTimersByTime(DENIAL_COALESCE_WINDOW_MS);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual((await records(inner)).map((event) => event.data.count), [1, 1]);
      await coord.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes only a route template from the route table and one of the gate\'s reasons', async () => {
    const journal = createInMemoryAuditJournal();
    const coord = createMutationCoordinator({ journal, mode: 'local-required' });
    await coord.recordSecurityEvent(denial('/control/v1/users/:userId', 'permission_denied'));
    await coord.recordSecurityEvent(denial('/control/v1/workspaces/:workspaceId', 'permission_denied'));
    // A template is one the table declares, not merely one shaped like it.
    for (const routeTemplate of ['/auth/v1/reset/alice@example.com', '/control/v1/users/usr_01J9ZX000000000000000000A1', '/control/v1/*', '/control/v1/workspaces/alice@example.com', '/control/v1/nothing-here', '/control/v1/workspaces/:workspaceId/elsewhere']) {
      await assert.rejects(coord.recordSecurityEvent(denial(routeTemplate)), TypeError, routeTemplate);
    }
    await assert.rejects(coord.recordSecurityEvent(denial('/auth/v1/session', 'wrong password for alice@example.com' as Denial['reasonCode'])), TypeError);
    await coord.close();
    const events = await records(journal);
    assert.deepEqual(events.map((event) => event.data.routeTemplate), ['/control/v1/users/:userId', '/control/v1/workspaces/:workspaceId']);
    assert.ok(!JSON.stringify(events).includes('example.com'));
  });

  it('names a refused principal, coalescing per principal and apart from the anonymous count', async () => {
    const journal = validatingJournal();
    const time = clock();
    const coord = createMutationCoordinator({ journal, mode: 'local-required', now: time.now });
    const probing: CoordinatorActor = { kind: 'management_key', publicId: '01J9ZX00000000000000000MK1', authMethod: 'bearer' };
    const other: CoordinatorActor = { kind: 'management_key', publicId: '01J9ZX00000000000000000MK2', authMethod: 'bearer' };
    const refused = (actor?: CoordinatorActor): Denial => ({ ...denial('/control/keys', 'permission_denied'), ...(actor === undefined ? {} : { actor }) });
    for (let index = 0; index < 3; index += 1) {
      await coord.recordSecurityEvent(refused(probing));
      time.advance(10);
    }
    await coord.recordSecurityEvent(refused(other));
    await coord.recordSecurityEvent(refused(SESSION_USER));
    await coord.recordSecurityEvent(refused());
    await coord.close();
    const events = await records(journal);
    const counts = (id: string | null) => events.filter((event) => event.actor.id === id).map((event) => event.data.count);
    assert.deepEqual(counts(probing.publicId!), [1, 2], 'the probing key\'s own leading denial and summary');
    assert.deepEqual(counts(other.publicId!), [1]);
    assert.deepEqual(events.find((event) => event.actor.id === USER)?.actor, { kind: 'user', id: USER, authMethod: 'session', credentialId: SESSION });
    assert.deepEqual(events.filter((event) => event.actor.kind === 'system').map((event) => event.data.count), [1], 'the anonymous count is its own');
    await assert.rejects(coord.recordSecurityEvent(refused({ kind: 'user', publicId: 'alice@example.com', authMethod: 'session' })), TypeError);
  });
});

describe('security events: actors meet the journal validator whatever journal is open', () => {
  const KEY = '01J9ZX00000000000000000MK1';
  const TOKEN = '01J9ZX000000000000000000PT';
  const actors: readonly CoordinatorActor[] = [
    SESSION_USER,
    { kind: 'user', publicId: USER, credentialId: TOKEN, authMethod: 'bearer' },
    { kind: 'management_key', publicId: KEY, authMethod: 'bearer' },
    { kind: 'management_key', publicId: KEY, credentialId: SESSION, authMethod: 'session' },
    // No principal: the in-memory journal's fingerprint is not the file
    // journal's, and the actor's id is not what this compares.
    { kind: 'master_key', authMethod: 'bearer' },
    { kind: 'master_key', credentialId: SESSION, authMethod: 'session' },
    { kind: 'operator', authMethod: 'none' },
    { kind: 'system', authMethod: 'none' },
    // Refused by the validator: a bare key id is a user's personal token, a
    // bearer, and an operator or the system carries no credential.
    { kind: 'management_key', publicId: KEY, credentialId: TOKEN, authMethod: 'bearer' },
    { kind: 'master_key', credentialId: TOKEN, authMethod: 'bearer' },
    { kind: 'user', publicId: USER, credentialId: TOKEN, authMethod: 'none' },
    { kind: 'operator', credentialId: SESSION, authMethod: 'session' },
    { kind: 'system', credentialId: TOKEN, authMethod: 'none' },
  ];

  it('refuses on an unvalidated journal exactly the actors the validating one refuses', async () => {
    for (const actor of actors) {
      const event: SecurityEvent = { eventType: 'control.auth.succeeded', source: 'control_http', actor, method: 'password' };
      const validating = createMutationCoordinator({ journal: validatingJournal(), mode: 'local-required' });
      const unvalidated = createMutationCoordinator({ journal: createInMemoryAuditJournal(), mode: 'local-required' });
      const outcome = async (coord: typeof validating) => {
        try {
          await coord.recordSecurityEvent(event);
          return 'journaled';
        } catch (error) {
          return error instanceof TypeError ? 'refused' : `failed: ${String(error)}`;
        } finally {
          await coord.close();
        }
      };
      const [onValidating, onUnvalidated] = [await outcome(validating), await outcome(unvalidated)];
      assert.equal(onUnvalidated, onValidating, JSON.stringify(actor));
      assert.notEqual(onValidating.startsWith('failed'), true, `${JSON.stringify(actor)} reached the journal and failed its validator`);
    }
  });
});

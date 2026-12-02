import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { computeVerifier } from '../auth/credential-verifier.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { GatewayError } from '@tokedex/engine';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import type { GatewayConfig } from '../config/types.js';
import { storeRevisionIdentity, type StoreState } from '../config/store-state.js';
import { openControlEventJournal } from './journal/control-event-journal.js';
import { fingerprintWithInstallKey } from '../fingerprint-key.js';
import { conformanceKey } from '@tokedex/ports/conformance';
import { AccessRecordConflictError, AccessUniqueConflictError, createInMemoryAccessStore, type AccessStore } from '@tokedex/ports';
import { mintInferenceKey, workspacesService } from '../access/access.fixtures.js';
import { auditActorFor, type ControlPrincipal, type SessionVia } from '../access/contract/principals.js';
import {
  AuditDisabledError,
  AuditUnavailableError,
  accessBeforeRevision,
  accessCandidateRevision,
  createMutationCoordinator,
  revisionHash,
  revisionInput,
  type AccessCommitLog,
  type CoordinatorActor,
  type MutationDescriptor,
  type MutationRun,
  type ReconcileSources,
} from './mutation-coordinator.js';
import { ROOT_ENV } from '../test-env.fixtures.js';

let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-coord-'));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});

let counter = 0;
function freshDir(): string {
  counter += 1;
  return join(root, `c${counter}`, 'events');
}

const DESCRIPTOR: MutationDescriptor = {
  action: 'provider.create',
  source: 'control_http',
  actor: { kind: 'master_key', principal: 'master-secret', authMethod: 'bearer' },
  resource: { type: 'provider_deployment', id: 'fast' },
  changedFields: ['modelId'],
  beforeRevision: 'rev-before',
  candidateRevision: 'rev-candidate',
};

function spyRun(order: string[]): MutationRun<{ ok: true }> {
  return {
    prepare: () => {
      order.push('prepare');
      return { ok: true };
    },
    persist: async () => {
      order.push('persist');
    },
    activate: () => {
      order.push('activate');
    },
  };
}

describe('mutation coordinator: successful mutation', () => {
  it('journals intent then terminal(committed), joined by one operationId, around the seam', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      const order: string[] = [];
      await coord.runMutation(DESCRIPTOR, spyRun(order));
      assert.deepEqual(order, ['prepare', 'persist', 'activate'], 'seam ran in order');

      const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
      assert.equal(events.length, 2);
      assert.equal(events[0]!.eventType, 'control.change.requested');
      assert.equal(events[1]!.eventType, 'control.change.completed');
      assert.equal(events[1]!.data.outcome, 'committed');
      // One operationId spans both stages.
      assert.equal(events[0]!.correlation.operationId, events[1]!.correlation.operationId);
      // Revisions rode the events, secret-free.
      assert.equal(events[0]!.revisions.before, 'rev-before');
      assert.equal(events[0]!.revisions.candidate, 'rev-candidate');
    } finally {
      await coord.close();
    }
  });

  it('carries a gateway requestId on every attempt it is given, and omits it for callers with no request', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      // Two attempts of ONE request (a gateway retry), then a caller with no
      // incoming request (CLI, wizard, runtime startup).
      await coord.runMutation({ ...DESCRIPTOR, requestId: 'req-one' }, spyRun([]));
      await coord.runMutation({ ...DESCRIPTOR, requestId: 'req-one' }, spyRun([]));
      await coord.runMutation(DESCRIPTOR, spyRun([]));
      const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
      assert.equal(events.length, 6);
      const [first, second, local] = [events.slice(0, 2), events.slice(2, 4), events.slice(4, 6)];
      for (const pair of [first, second]) {
        assert.deepEqual(pair.map((e) => e.correlation.requestId), ['req-one', 'req-one']);
        assert.equal(pair[0]!.correlation.operationId, pair[1]!.correlation.operationId);
      }
      assert.notEqual(first[0]!.correlation.operationId, second[0]!.correlation.operationId, 'each attempt is its own operation');
      for (const event of local) {
        assert.deepEqual(Object.keys(event.correlation), ['operationId'], 'no request id is fabricated without a request');
      }
    } finally {
      await coord.close();
    }
  });

  it('fingerprints the actor principal — never the raw secret', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      await coord.runMutation(DESCRIPTOR, spyRun([]));
      const intent = (await coord.journal!.readAll())[0]!.record as Record<string, any>;
      assert.notEqual(intent.actor.id, 'master-secret', 'raw principal never stored');
      assert.match(intent.actor.id, /^[0-9a-f]{64}$/, 'actor.id is an HMAC fingerprint');
      assert.equal(intent.actor.kind, 'master_key');
    } finally {
      await coord.close();
    }
  });
});

describe('mutation coordinator: local-required fail-closed (intent durable BEFORE mutation)', () => {
  it('refuses the mutation with AuditUnavailableError when the journal cannot record intent — and never mutates', async () => {
    const dir = freshDir();
    // Hold the exclusive writer lock so the coordinator's journal is in conflict.
    const holder = openControlEventJournal({ dir });
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      const order: string[] = [];
      await assert.rejects(() => coord.runMutation(DESCRIPTOR, spyRun(order)), AuditUnavailableError);
      assert.deepEqual(order, [], 'the mutation seam NEVER ran — no unaudited change');
    } finally {
      await coord.close();
      holder.close();
    }
  });
});

describe('mutation coordinator: local-best-effort', () => {
  it('proceeds with the mutation (warns) when intent cannot be journalled', async () => {
    const dir = freshDir();
    const holder = openControlEventJournal({ dir });
    let warned = 0;
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-best-effort', warn: () => (warned += 1) });
    try {
      const order: string[] = [];
      await coord.runMutation(DESCRIPTOR, spyRun(order));
      assert.deepEqual(order, ['prepare', 'persist', 'activate'], 'mutation proceeds unaudited');
      assert.ok(warned > 0, 'the audit failure is surfaced as a warning');
    } finally {
      await coord.close();
      holder.close();
    }
  });
});

describe('mutation coordinator: off mode is read-only by policy (QA-F1)', () => {
  it('opens no journal and REJECTS mutations with AuditDisabledError (nothing runs)', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'off' });
    try {
      assert.equal(coord.journal, undefined, 'off mode opens no journal');
      const order: string[] = [];
      await assert.rejects(
        () => coord.runMutation(DESCRIPTOR, spyRun(order)),
        (err: unknown) => err instanceof AuditDisabledError && err.reasonCode === 'audit_disabled'
      );
      assert.deepEqual(order, [], 'no prepare/persist/activate — the mutation never ran');
    } finally {
      await coord.close();
    }
  });

  // With no journal open the coordinator used to fall back to a bare
  // sha256 of the actor principal. An unsalted digest of a live key is
  // offline-verifiable, so the fallback now HMACs under the same install-local
  // `fingerprint.key` the journal uses.
  it('still fingerprints the actor principal with a KEYED digest, never a bare sha256', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'off' });
    try {
      assert.equal(coord.journal, undefined, 'off mode opens no journal — this is the fallback path');
      const principal = 'sk-master-secret';
      const fp = coord.fingerprint(principal);
      assert.notEqual(fp, createHash('sha256').update(principal).digest('hex'), 'regressed to a bare sha256');
      assert.equal(fp, fingerprintWithInstallKey(principal), 'must use the install-local key');
      // Shape and the secret-free guarantee are unchanged: full-length hex, no secret.
      assert.match(fp, /^[a-f0-9]{64}$/);
      assert.equal(fp.includes(principal), false);
      assert.equal(coord.fingerprint(''), '', 'empty input still means "no actor"');
    } finally {
      await coord.close();
    }
  });

  it('reports mutationReady=false and unsafeOverride=true in status', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'off' });
    try {
      const status = coord.controlStatus();
      assert.equal(status.mode, 'off');
      assert.equal(status.mutationReady, false);
      assert.equal(status.unsafeOverride, true);
    } finally {
      await coord.close();
    }
  });
});

describe('mutation coordinator: off mode + allowUnauditedMutations break-glass (QA-F1)', () => {
  it('runs the mutation UNAUDITED (no events) and warns loudly at startup', async () => {
    const warnings: string[] = [];
    const coord = createMutationCoordinator({
      journalDir: freshDir(),
      mode: 'off',
      allowUnauditedMutations: true,
      warn: (m) => warnings.push(m),
    });
    try {
      assert.equal(coord.journal, undefined, 'still no journal');
      assert.ok(
        warnings.some((w) => /UNAUDITED/.test(w) && /break-glass/i.test(w)),
        'a loud startup warning is emitted'
      );
      const order: string[] = [];
      await coord.runMutation(DESCRIPTOR, spyRun(order));
      assert.deepEqual(order, ['prepare', 'persist', 'activate'], 'the mutation proceeds unaudited');
    } finally {
      await coord.close();
    }
  });

  it('status reports mutationReady=true (mutations accepted) but unsafeOverride stays true', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'off', allowUnauditedMutations: true, warn: () => {} });
    try {
      const status = coord.controlStatus();
      assert.equal(status.mutationReady, true);
      assert.equal(status.unsafeOverride, true);
    } finally {
      await coord.close();
    }
  });

  it('the override is IGNORED outside off mode (local-required still audits normally)', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required', allowUnauditedMutations: true });
    try {
      const order: string[] = [];
      await coord.runMutation(DESCRIPTOR, spyRun(order));
      assert.deepEqual(order, ['prepare', 'persist', 'activate']);
      assert.equal((await coord.journal!.readAll()).length, 2, 'intent + terminal journalled — audit still happens');
    } finally {
      await coord.close();
    }
  });
});

describe('mutation coordinator: a change no operator requested', () => {
  it('records its reason on the committed terminal only, and a failure\'s own reason over it', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      const leak: MutationDescriptor = {
        action: 'inference_key.revoke',
        source: 'runtime',
        actor: { kind: 'system', authMethod: 'none' },
        resource: { type: 'inference_key', id: '01J9ZX0000000000000000ABCD' },
        changedFields: ['status'],
        reasonCode: 'leak_reported',
      };
      await coord.runMutation(leak, spyRun([]));
      await assert.rejects(() => coord.runMutation(leak, { prepare: () => { throw new Error('refused'); }, persist: async () => undefined, activate: () => undefined }), /refused/);
      const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
      assert.deepEqual(events.map((event) => [event.eventType, event.data.outcome, event.data.reasonCode]), [
        ['control.change.requested', undefined, undefined],
        ['control.change.completed', 'committed', 'leak_reported'],
        ['control.change.requested', undefined, undefined],
        ['control.change.completed', 'rejected', 'validation_failed'],
      ]);
    } finally {
      await coord.close();
    }
  });
});

describe('mutation coordinator: failure outcomes', () => {
  it('a prepare (validation) failure → terminal rejected, and re-throws; activate never runs', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      const order: string[] = [];
      const failing: MutationRun<unknown> = {
        prepare: () => {
          throw new Error('invalid config');
        },
        persist: async () => { order.push('persist'); },
        activate: () => order.push('activate'),
      };
      await assert.rejects(() => coord.runMutation(DESCRIPTOR, failing), /invalid config/);
      assert.deepEqual(order, [], 'neither persist nor activate ran');
      const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
      assert.equal(events[1]!.data.outcome, 'rejected');
    } finally {
      await coord.close();
    }
  });

  it('a persist failure → terminal failed, re-throws; activate never runs (no live change)', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      const order: string[] = [];
      const failing: MutationRun<unknown> = {
        prepare: () => ({}),
        persist: async () => {
          throw new Error('disk full');
        },
        activate: () => order.push('activate'),
      };
      await assert.rejects(() => coord.runMutation(DESCRIPTOR, failing), /disk full/);
      assert.deepEqual(order, [], 'activate never ran — the running gateway is unchanged');
      const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
      assert.equal(events[1]!.data.outcome, 'failed');
      assert.equal(events[1]!.data.reasonCode, 'persist_failed', 'ordinary I/O failures retain their established audit classification');
    } finally {
      await coord.close();
    }
  });

  it('records a refused CAS as write_conflict without activating its candidate', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      const order: string[] = [];
      const refused: MutationRun<unknown> = {
        prepare: () => ({}),
        persist: async () => { throw new GatewayError('Conflict', 'durable state changed concurrently'); },
        activate: () => order.push('activate'),
      };
      await assert.rejects(() => coord.runMutation(DESCRIPTOR, refused), /durable state changed concurrently/);
      assert.deepEqual(order, [], 'a refused candidate is never activated');
      const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
      assert.equal(events[1]!.data.outcome, 'failed');
      assert.equal(events[1]!.data.reasonCode, 'write_conflict');
    } finally {
      await coord.close();
    }
  });

  it('records an access-store commit that lost its race as write_conflict too, never as a storage fault', async () => {
    for (const lost of [new AccessRecordConflictError('key/ik_x'), new AccessUniqueConflictError('access', 'workspace', 'slug:x')]) {
      const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
      try {
        const refused: MutationRun<unknown> = { prepare: () => ({}), persist: async () => { throw lost; }, activate: () => undefined };
        await assert.rejects(() => coord.runMutation(DESCRIPTOR, refused), lost.constructor as new () => Error);
        const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
        assert.deepEqual([events[1]!.data.outcome, events[1]!.data.reasonCode], ['failed', 'write_conflict'], lost.name);
      } finally {
        await coord.close();
      }
    }
  });

  it('journals each access-store race the service lost as write_conflict, and the retry that landed as committed', async () => {
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      const store = createInMemoryAccessStore();
      let race = false;
      const racing: AccessStore = {
        ...store,
        commit: async (nonce, ops, options) => {
          if (race) {
            race = false;
            throw new AccessRecordConflictError('key/ik_x');
          }
          return store.commit(nonce, ops, options);
        },
      };
      const { service } = await workspacesService({ store: racing, coordinator: coord });
      race = true;
      await mintInferenceKey(service);
      const terminals = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>).filter((e) => e.eventType === 'control.change.completed' && e.data.action === 'inference_key.create');
      assert.deepEqual(terminals.map((e) => [e.data.outcome, e.data.reasonCode ?? null]), [['failed', 'write_conflict'], ['committed', null]]);
    } finally {
      await coord.close();
    }
  });
});

describe('revisionHash', () => {
  const base: GatewayConfig = {

    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('secret-a', ROOT_ENV)},
  };

  it('is secret-free: the master key does not affect the hash', () => {
    const withOtherKey: GatewayConfig = { ...base, server: { ...base.server, masterKeyVerifier: computeMasterKeyVerifier('secret-b', ROOT_ENV)} };
    assert.equal(revisionHash(base), revisionHash(withOtherKey), 'master key excluded from the revision hash');
  });

  it('changes when the config content changes', () => {
    const changed: GatewayConfig = { ...base, upstreamErrorMessages: false };
    assert.notEqual(revisionHash(base), revisionHash(changed));
  });

  it('is stable regardless of property order', () => {
    const reordered: GatewayConfig = { server: { masterKeyVerifier: computeMasterKeyVerifier('secret-a', ROOT_ENV), port: 0 }, } as GatewayConfig;
    assert.equal(revisionHash(base), revisionHash(reordered));
  });

  // The case the property tests were NAMED for but never covered: a config that
  // actually HAS virtual keys. Every assertion below once failed —
  // the raw bearer tokens were going straight into the digest.
  describe('with virtual keys', () => {
    // Real minted entries: `keyId` + `verifier`, with the token
    // held here so the "no secret reaches the digest" assertions have something
    // real to look for. The plaintext-`key` shape they used to use no longer
    // exists in the type OR the store.
    const alpha = mintVirtualKey(undefined, ROOT_ENV);
    const beta = mintVirtualKey(undefined, ROOT_ENV);
    const withKeys: GatewayConfig = {
      ...base,
      virtualKeys: [{ ...alpha.entry, allowedModels: ['fast'] }, beta.entry],
    };

    it('does not put a virtual-key token or verifier into the hashed input', () => {
      const serialized = JSON.stringify(revisionInput(withKeys));
      for (const secret of [alpha.token, beta.token, alpha.entry.verifier, beta.entry.verifier, 'secret-a']) {
        assert.equal(serialized.includes(secret), false, `${secret} reached the revision digest`);
      }
    });

    it('is unchanged when only the secret half rotates under the same keyId', () => {
      // The documented consequence of being secret-free AND comparable across
      // installs: nothing non-secret about the entry changed, so the revision
      // cannot move. `reconcile` refuses to guess in this case (tested below).
      const rotated: GatewayConfig = {
        ...withKeys,
        virtualKeys: [
          { keyId: alpha.entry.keyId, verifier: computeVerifier('a-different-token', ROOT_ENV), allowedModels: ['fast'] },
          beta.entry,
        ],
      };
      assert.equal(revisionHash(withKeys), revisionHash(rotated));
    });

    it('changes when a key is added, removed, reordered, or re-scoped', () => {
      const added: GatewayConfig = { ...withKeys, virtualKeys: [...withKeys.virtualKeys!, mintVirtualKey(undefined, ROOT_ENV).entry] };
      const removed: GatewayConfig = { ...withKeys, virtualKeys: [withKeys.virtualKeys![0]!] };
      const reordered: GatewayConfig = { ...withKeys, virtualKeys: [withKeys.virtualKeys![1]!, withKeys.virtualKeys![0]!] };
      const rescoped: GatewayConfig = {
        ...withKeys,
        virtualKeys: [{ ...alpha.entry, allowedModels: ['fast', 'smart'] }, withKeys.virtualKeys![1]!],
      };
      for (const [label, config] of [
        ['added', added],
        ['removed', removed],
        ['reordered', reordered],
        ['rescoped', rescoped],
      ] as const) {
        assert.notEqual(revisionHash(withKeys), revisionHash(config), `${label} must move the revision`);
      }
    });

    it('tracks a rotation, because every entry carries a public key id', () => {
      // keyId is public by design, so a rotation that mints a new one moves the
      // revision — and the secret half still never enters the digest. This was
      // conditional ("once tokens carry…") while the legacy shape existed; verifier-only
      // keys make it unconditional, because there is no other shape.
      const one = mintVirtualKey(undefined, ROOT_ENV);
      const two = mintVirtualKey(undefined, ROOT_ENV);
      const v1: GatewayConfig = { ...base, virtualKeys: [one.entry] };
      const v2: GatewayConfig = { ...base, virtualKeys: [two.entry] };
      assert.notEqual(revisionHash(v1), revisionHash(v2));
      const serialized = JSON.stringify(revisionInput(v1));
      assert.equal(serialized.includes(one.token), false);
      assert.equal(serialized.includes(one.entry.keyId), true, 'the public key id is what identifies the entry');
    });

    it('leaves a config without virtual keys hashing exactly as before', () => {
      // No behaviour change for the common case: only vk-bearing configs move.
      assert.equal(revisionHash(base), revisionHash({ ...base }));
    });
  });
});

describe('mutation coordinator: startup reconciliation of incomplete intents', () => {
  const cfgA: GatewayConfig = {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('m', ROOT_ENV)} };
  const cfgB: GatewayConfig = { ...cfgA, upstreamErrorMessages: true };
  const cfgC: GatewayConfig = { ...cfgA, upstreamErrorMessages: false };
  const hashA = revisionHash(cfgA);
  const hashB = revisionHash(cfgB);

  function intentRecord(opId: string, revisions: Record<string, string>, action = 'provider.create'): Record<string, unknown> {
    return {
      schemaVersion: 1, eventType: 'control.change.requested', eventVersion: 1, eventId: `evt-${opId}`,
      occurredAt: '2026-07-18T00:00:00.000Z', category: 'audit', severity: 'info', source: 'control_http',
      node: { nodeId: 'n', replicaId: 'r', cellId: null, region: null }, scope: { tenantId: null, workspaceId: null },
      actor: { kind: 'master_key', id: 'fp', authMethod: 'bearer' }, correlation: { operationId: opId },
      resource: { type: 'provider_deployment', id: 'fast' }, revisions, data: { action },
    };
  }

  function seed(dir: string, records: ReadonlyArray<Record<string, unknown>>): void {
    const j = openControlEventJournal({ dir });
    for (const r of records) j.append(r);
    j.close();
  }

  async function reconciledResolution(dir: string, durable: GatewayConfig): Promise<{ resolution: string; priorEventId: unknown; opId: unknown; count: number }> {
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      const count = (await coord.reconcile({ config: durable } satisfies StoreState)).reconciled;
      const rec = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>).find((r) => r.eventType === 'control.change.reconciled');
      return { resolution: rec?.data?.resolution, priorEventId: rec?.data?.priorEventId, opId: rec?.correlation?.operationId, count };
    } finally {
      await coord.close();
    }
  }

  it('durable === candidate → committed', async () => {
    const dir = freshDir();
    seed(dir, [intentRecord('op1', { before: hashA, candidate: hashB })]);
    const r = await reconciledResolution(dir, cfgB);
    assert.equal(r.count, 1);
    assert.equal(r.resolution, 'committed');
    assert.equal(r.priorEventId, 'evt-op1');
    assert.equal(r.opId, 'op1', 'reconciled event joins the original operationId');
  });

  it('durable === before → not_committed', async () => {
    const dir = freshDir();
    seed(dir, [intentRecord('op2', { before: hashA, candidate: hashB })]);
    assert.equal((await reconciledResolution(dir, cfgA)).resolution, 'not_committed');
  });

  it('durable matches neither → unknown (never guesses)', async () => {
    const dir = freshDir();
    seed(dir, [intentRecord('op3', { before: hashA, candidate: hashB })]);
    assert.equal((await reconciledResolution(dir, cfgC)).resolution, 'unknown');
  });

  it('refuses to guess when before and candidate are the same revision', async () => {
    // A mutation the revision cannot see (rotating an opaque virtual-key token —
    // see `revisionHash`) records before === candidate. Matching the durable
    // revision then proves nothing about whether the write landed, so
    // `committed` would be a coin flip dressed up as a fact.
    const dir = freshDir();
    seed(dir, [intentRecord('op-same', { before: hashA, candidate: hashA })]);
    assert.equal((await reconciledResolution(dir, cfgA)).resolution, 'unknown');
  });

  it('an intent that already has a terminal is NOT reconciled', async () => {
    const dir = freshDir();
    seed(dir, [
      intentRecord('done', { before: hashA, candidate: hashB }),
      { schemaVersion: 1, eventType: 'control.change.completed', eventVersion: 1, eventId: 'term-done', occurredAt: '2026-07-18T00:00:02.000Z', category: 'audit', severity: 'info', source: 'control_http', node: { nodeId: 'n', replicaId: 'r', cellId: null, region: null }, scope: { tenantId: null, workspaceId: null }, actor: { kind: 'master_key', id: 'fp', authMethod: 'bearer' }, correlation: { operationId: 'done' }, data: { action: 'provider.create', outcome: 'committed' } },
    ]);
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      assert.equal((await coord.reconcile({ config: cfgB })).reconciled, 0, 'completed operation is left alone');
    } finally {
      await coord.close();
    }
  });

  it('is idempotent — a second reconcile does nothing', async () => {
    const dir = freshDir();
    seed(dir, [intentRecord('op4', { before: hashA, candidate: hashB })]);
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      assert.equal((await coord.reconcile({ config: cfgB })).reconciled, 1);
      assert.equal((await coord.reconcile({ config: cfgB })).reconciled, 0, 'already reconciled');
    } finally {
      await coord.close();
    }
  });

  it('marks a same-generation sibling as not committed, never as the winning candidate', async () => {
    const before: StoreState = {
      config: cfgA,
      storeGeneration: 7,
      storePublicationId: '11111111-1111-4111-8111-111111111111',
    };
    const losingCandidate: StoreState = {
      config: cfgB,
      storeGeneration: 8,
      storePublicationId: '22222222-2222-4222-8222-222222222222',
    };
    const winningSibling: StoreState = {
      config: cfgC,
      storeGeneration: 8,
      storePublicationId: '33333333-3333-4333-8333-333333333333',
    };
    const dir = freshDir();
    seed(dir, [intentRecord('op-sibling', {
      before: storeRevisionIdentity(before),
      candidate: storeRevisionIdentity(losingCandidate),
    })]);
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      assert.equal((await coord.reconcile(winningSibling)).reconciled, 1);
      const records = await coord.journal!.readAll();
      const resolution = (records.map((entry) => entry.record as Record<string, any>)
        .find((record) => record.eventType === 'control.change.reconciled'))?.data?.resolution;
      assert.equal(resolution, 'not_committed');
    } finally {
      await coord.close();
    }
  });

  it('reconciles a crash around the first v2 publication from a historical store exactly', async () => {
    const before: StoreState = { config: cfgA, storeGeneration: 0 };
    const candidate: StoreState = {
      config: cfgB,
      storeGeneration: 1,
      storePublicationId: '11111111-1111-4111-8111-111111111111',
    };
    const sibling: StoreState = {
      config: cfgC,
      storeGeneration: 1,
      storePublicationId: '22222222-2222-4222-8222-222222222222',
    };
    const later: StoreState = {
      config: cfgC,
      storeGeneration: 2,
      storePublicationId: '33333333-3333-4333-8333-333333333333',
    };
    const revisions = { before: storeRevisionIdentity(before), candidate: storeRevisionIdentity(candidate) };
    for (const [label, durable, expected] of [
      ['crash after persist', candidate, 'committed'],
      ['crash before persist', before, 'not_committed'],
      ['same-generation CAS winner', sibling, 'not_committed'],
      ['later generation without history', later, 'unknown'],
    ] as const) {
      const dir = freshDir();
      seed(dir, [intentRecord(`op-upgrade-${label}`, revisions)]);
      const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
      try {
        assert.equal((await coord.reconcile(durable)).reconciled, 1, label);
        const resolution = (await coord.journal!.readAll())
          .map((entry) => entry.record as Record<string, any>)
          .find((record) => record.eventType === 'control.change.reconciled')?.data?.resolution;
        assert.equal(resolution, expected, label);
      } finally {
        await coord.close();
      }
    }
  });

  it('reconciles a crash around config.initialize only for the exact initial publication', async () => {
    const candidate: StoreState = {
      config: cfgA,
      storeGeneration: 0,
      storePublicationId: '44444444-4444-4444-8444-444444444444',
    };
    const sibling: StoreState = {
      config: cfgB,
      storeGeneration: 0,
      storePublicationId: '55555555-5555-4555-8555-555555555555',
    };
    const later: StoreState = {
      config: cfgC,
      storeGeneration: 1,
      storePublicationId: '66666666-6666-4666-8666-666666666666',
    };
    for (const [label, durable, expected] of [
      ['crash after create', candidate, 'committed'],
      ['crash before create', undefined, 'not_committed'],
      ['competing initial CAS winner', sibling, 'not_committed'],
      ['later generation without history', later, 'unknown'],
    ] as const) {
      const dir = freshDir();
      seed(dir, [intentRecord(`op-init-${label}`, { candidate: storeRevisionIdentity(candidate) }, 'config.initialize')]);
      const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
      try {
        assert.equal((await coord.reconcile(durable)).reconciled, 1, label);
        const resolution = (await coord.journal!.readAll())
          .map((entry) => entry.record as Record<string, any>)
          .find((record) => record.eventType === 'control.change.reconciled')?.data?.resolution;
        assert.equal(resolution, expected, label);
      } finally {
        await coord.close();
      }
    }
  });

  it('reconciles an unreadable catalogue rebuild only from its exact durable candidate', async () => {
    const candidate: StoreState = { config: cfgA, storeGeneration: 8,
      storePublicationId: '88888888-8888-4888-8888-888888888888' };
    const sibling = { ...candidate, storePublicationId: '99999999-9999-4999-8999-999999999999' };
    const later = { ...sibling, storeGeneration: 9 };
    const rebuild = { type: 'config', id: 'catalogue.rebuild' };
    for (const [label, durable, resource, action, expected] of [
      ['exact candidate', candidate, rebuild, 'catalogue.release.apply', 'committed'],
      ['no readable durable state', undefined, rebuild, 'catalogue.release.apply', 'unknown'],
      ['sibling publication', sibling, rebuild, 'catalogue.release.apply', 'unknown'],
      ['later publication', later, rebuild, 'catalogue.release.apply', 'unknown'],
      ['ordinary apply', candidate, { type: 'config', id: 'catalogue.update' }, 'catalogue.release.apply', 'unknown'],
      ['other resource type', candidate, { type: 'provider_deployment', id: 'catalogue.rebuild' }, 'catalogue.release.apply', 'unknown'],
      ['other action', candidate, rebuild, 'provider.create', 'unknown'],
    ] as const) {
      const dir = freshDir();
      seed(dir, [{ ...intentRecord(`op-rebuild-${label}`, { candidate: storeRevisionIdentity(candidate) }, action), resource }]);
      const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
      try {
        assert.equal((await coord.reconcile(durable)).reconciled, 1, label);
        const resolution = (await coord.journal!.readAll())
          .map((entry) => entry.record as Record<string, any>)
          .find((record) => record.eventType === 'control.change.reconciled')?.data?.resolution;
        assert.equal(resolution, expected, label);
        assert.equal((await coord.reconcile(durable)).reconciled, 0, 'reconciliation is idempotent');
      } finally { await coord.close(); }
    }
  });

  it('leaves malformed, skipped, and regressed revision transitions unknown', async () => {
    const before: StoreState = {
      config: cfgA,
      storeGeneration: 7,
      storePublicationId: '77777777-7777-4777-8777-777777777777',
    };
    const durable: StoreState = {
      config: cfgB,
      storeGeneration: 8,
      storePublicationId: '88888888-8888-4888-8888-888888888888',
    };
    const malformed = [
      { before: storeRevisionIdentity(before), candidate: 'store-state.v2:9:99999999-9999-4999-8999-999999999999' },
      { before: storeRevisionIdentity(before), candidate: 'store-state.v2:6:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { candidate: storeRevisionIdentity(durable) },
    ];
    for (const [index, revisions] of malformed.entries()) {
      const dir = freshDir();
      seed(dir, [intentRecord(`op-malformed-${index}`, revisions)]);
      const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
      try {
        await coord.reconcile(durable);
        const resolution = (await coord.journal!.readAll())
          .map((entry) => entry.record as Record<string, any>)
          .find((record) => record.eventType === 'control.change.reconciled')?.data?.resolution;
        assert.equal(resolution, 'unknown');
      } finally {
        await coord.close();
      }
    }
  });

  it('leaves a later durable generation unknown and never trusts a generation-only v1 intent', async () => {
    const before: StoreState = {
      config: cfgA,
      storeGeneration: 7,
      storePublicationId: '11111111-1111-4111-8111-111111111111',
    };
    const candidate: StoreState = {
      config: cfgB,
      storeGeneration: 8,
      storePublicationId: '22222222-2222-4222-8222-222222222222',
    };
    const later: StoreState = {
      config: cfgC,
      storeGeneration: 9,
      storePublicationId: '44444444-4444-4444-8444-444444444444',
    };
    const dir = freshDir();
    seed(dir, [
      intentRecord('op-later', { before: storeRevisionIdentity(before), candidate: storeRevisionIdentity(candidate) }),
      intentRecord('op-v1', { before: 'store-state.v1:7', candidate: 'store-state.v1:8' }),
    ]);
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      assert.equal((await coord.reconcile(later)).reconciled, 2);
      const resolutions = (await coord.journal!.readAll())
        .map((entry) => entry.record as Record<string, any>)
        .filter((record) => record.eventType === 'control.change.reconciled')
        .map((record) => record.data.resolution);
      assert.deepEqual(resolutions, ['unknown', 'unknown']);
    } finally {
      await coord.close();
    }
  });
});

describe('revisionHash: v2 entries contribute their real keyId', () => {
  // VERIFIED, NOT ASSUMED. The Python port had this wrong — it derived the keyId
  // by parsing the legacy `tokedex_vk_…` token, so a v2 entry (which has no `key`)
  // collapsed to its positional index and a rotation did not move the hash. TS
  // reads `entry.keyId` first and is correct, but "it reads correct" is the same
  // assumption that hid the Python bug for a week, so it is pinned here.
  const base: GatewayConfig = {

    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('secret-a', ROOT_ENV)},
  };
  const withKeys = (virtualKeys: NonNullable<GatewayConfig['virtualKeys']>): GatewayConfig => ({
    ...base,
    virtualKeys,
  });

  it('uses the keyId FIELD, not a positional index', () => {
    const config = withKeys([{ keyId: '01AAAAAAAAAAAAAAAAAAAAAAAA', verifier: `hmac1:v1:${'0'.repeat(64)}` }]);
    assert.deepEqual(revisionInput(config)['virtualKeys'], [{ keyId: '01AAAAAAAAAAAAAAAAAAAAAAAA' }]);
  });

  it('moves the revision when a v2 key is rotated', () => {
    // The property the docstring used to call impossible "full stop".
    const before = withKeys([{ keyId: '01AAAAAAAAAAAAAAAAAAAAAAAA', verifier: `hmac1:v1:${'0'.repeat(64)}` }]);
    const after = withKeys([{ keyId: '01BBBBBBBBBBBBBBBBBBBBBBBB', verifier: `hmac1:v1:${'1'.repeat(64)}` }]);
    assert.notEqual(revisionHash(before), revisionHash(after));
  });

  it('keeps a secret-only rotation invisible', () => {
    // The other half, still true — re-minting the secret under the SAME keyId
    // changes nothing public, so the revision cannot move. The previous version
    // of this case made the point with two opaque legacy keys; verifier-only keys removed that
    // shape, and the property survives it unchanged because it was never about
    // the shape.
    //
    // DO NOT HARMONISE THIS WITH THE ROTATION TEST ABOVE. The two are
    // deliberately contradictory — one says a rotation moves the revision, this
    // one says it does not — and the contradiction IS the property: what moves
    // the hash is the public id changing, not the secret changing. A reader who
    // makes them agree destroys that with nothing else failing.
    const keyId = mintVirtualKey(undefined, ROOT_ENV).entry.keyId;
    const before = withKeys([{ keyId, verifier: computeVerifier('opaque-secret-one', ROOT_ENV) }]);
    const after = withKeys([{ keyId, verifier: computeVerifier('opaque-secret-two', ROOT_ENV) }]);
    assert.equal(revisionHash(before), revisionHash(after));
  });

  it('lets no secret material into the digest input', () => {
    // PRECONDITION for the rotation test: a "fix" that made rotation visible by
    // hashing the verifier would satisfy it and reintroduce the original defect.
    const config = withKeys([
      { keyId: '01AAAAAAAAAAAAAAAAAAAAAAAA', verifier: `hmac1:v1:${'f'.repeat(64)}` },
    ]);
    const rendered = JSON.stringify(revisionInput(config));
    assert.equal(rendered.includes('hmac1:v1:'), false, 'the verifier is not identity');
    assert.equal(rendered.includes('01AAAAAAAAAAAAAAAAAAAAAAAA'), true, 'the public id IS identity');
  });

});

describe('mutation coordinator: User Management actors and scope', () => {
  const KEY_ID = '01J9ZX00000000000000000MK1';
  const USER_ID = 'usr_01J9ZX000000000000000000A1';
  const SESSION_ID = 'ses_01J9ZX000000000000000000S1';
  const TOKEN_ID = '01J9ZX000000000000000000PT';

  async function journaled(descriptor: MutationDescriptor): Promise<Record<string, any>[]> {
    // The file journal validates every append, so each event below also passes
    // the tightened control-event validator.
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      await coord.runMutation(descriptor, spyRun([]));
      return (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
    } finally {
      await coord.close();
    }
  }

  it('records a management key and a user by their public ids, verbatim', async () => {
    const [keyIntent] = await journaled({ ...DESCRIPTOR, actor: { kind: 'management_key', publicId: KEY_ID, authMethod: 'bearer' } });
    assert.deepEqual(keyIntent!.actor, { kind: 'management_key', id: KEY_ID, authMethod: 'bearer' });
    const [sessionIntent] = await journaled({ ...DESCRIPTOR, actor: { kind: 'user', publicId: USER_ID, credentialId: SESSION_ID, authMethod: 'session' } });
    assert.deepEqual(sessionIntent!.actor, { kind: 'user', id: USER_ID, authMethod: 'session', credentialId: SESSION_ID });
    const [tokenIntent] = await journaled({ ...DESCRIPTOR, actor: { kind: 'user', publicId: USER_ID, credentialId: TOKEN_ID, authMethod: 'bearer' } });
    assert.deepEqual(tokenIntent!.actor, { kind: 'user', id: USER_ID, authMethod: 'bearer', credentialId: TOKEN_ID });
  });

  it('still fingerprints the master key, and names the session it signed in with', async () => {
    const [intent] = await journaled({ ...DESCRIPTOR, actor: { kind: 'master_key', principal: 'master-secret', credentialId: SESSION_ID, authMethod: 'session' } });
    assert.match(intent!.actor.id, /^[0-9a-f]{64}$/);
    assert.equal(intent!.actor.credentialId, SESSION_ID);
  });

  it('leaves the master-key, operator and system shapes exactly as they were', async () => {
    for (const actor of [DESCRIPTOR.actor, { kind: 'operator', authMethod: 'none' }, { kind: 'system', authMethod: 'none' }] as const) {
      const events = await journaled({ ...DESCRIPTOR, actor });
      for (const event of events) {
        assert.deepEqual(Object.keys(event.actor), ['kind', 'id', 'authMethod']);
        assert.deepEqual(event.scope, { tenantId: null, workspaceId: null });
      }
    }
  });

  it('puts a scoped change in its workspace, on the intent and the terminal', async () => {
    const events = await journaled({ ...DESCRIPTOR, scope: { workspaceId: 'ws_01J9ZX000000000000000000W1' } });
    assert.equal(events.length, 2);
    for (const event of events) assert.deepEqual(event.scope, { tenantId: null, workspaceId: 'ws_01J9ZX000000000000000000W1' });
  });

  it('refuses an actor whose public id or credential is malformed, before anything runs', async () => {
    const bad: CoordinatorActor[] = [
      { kind: 'management_key', publicId: USER_ID, authMethod: 'bearer' },
      { kind: 'management_key', authMethod: 'bearer' },
      { kind: 'user', publicId: KEY_ID, authMethod: 'bearer' },
      { kind: 'user', publicId: 'priya@example.com', authMethod: 'none' },
      { kind: 'user', publicId: USER_ID, principal: 'secret', authMethod: 'bearer' },
      { kind: 'master_key', principal: 'm', publicId: KEY_ID, authMethod: 'bearer' },
      { kind: 'user', publicId: USER_ID, credentialId: 'tok_1', authMethod: 'bearer' },
      { kind: 'user', publicId: USER_ID, authMethod: 'session' },
      { kind: 'management_key', publicId: KEY_ID, credentialId: SESSION_ID, authMethod: 'bearer' },
    ];
    const coord = createMutationCoordinator({ journalDir: freshDir(), mode: 'local-required' });
    try {
      for (const actor of bad) {
        const order: string[] = [];
        await assert.rejects(coord.runMutation({ ...DESCRIPTOR, actor }, spyRun(order)), TypeError, JSON.stringify(actor));
        assert.deepEqual(order, [], 'nothing ran');
      }
      assert.deepEqual(await coord.journal!.readAll(), [], 'nothing was journaled');
    } finally {
      await coord.close();
    }
  });

  it('takes every actor the access contract maps a principal to', async () => {
    const session: SessionVia = { method: 'session', sessionId: SESSION_ID, csrfToken: 'c', authenticatedAt: 0, credentialBinding: { kind: 'user', authEpoch: 1 } };
    const principals: ControlPrincipal[] = [
      { kind: 'master', breakGlass: true, credentialFingerprint: 'hmac1:v1:ab', via: { method: 'bearer' } },
      { kind: 'master', breakGlass: true, credentialFingerprint: 'hmac1:v1:ab', via: session },
      { kind: 'management_key', keyId: KEY_ID, generation: 1, owner: { kind: 'service', userId: 'svc_01J9ZX000000000000000000P1', workspaceId: null }, grants: [], via: { method: 'bearer' } },
      { kind: 'user', userId: USER_ID, displayName: 'Priya', grants: [], via: session },
      { kind: 'user', userId: USER_ID, displayName: 'Priya', grants: [], via: { method: 'pat', keyId: TOKEN_ID, generation: 0 } },
    ];
    for (const principal of principals) {
      // Compile time: the contract's actor is the coordinator's actor.
      const actor: CoordinatorActor = auditActorFor(principal);
      const [intent] = await journaled({ ...DESCRIPTOR, actor });
      assert.equal(intent!.actor.kind, actor.kind);
    }
  });
});

describe('mutation coordinator: access-store reconciliation by commit nonce', () => {
  function accessIntent(opId: string, revisions: Record<string, string>): Record<string, unknown> {
    return {
      schemaVersion: 1, eventType: 'control.change.requested', eventVersion: 1, eventId: `evt-${opId}`,
      occurredAt: '2026-09-29T00:00:00.000Z', category: 'audit', severity: 'info', source: 'control_http',
      node: { nodeId: 'n', replicaId: 'r', cellId: null, region: null }, scope: { tenantId: null, workspaceId: 'ws_01J9ZX000000000000000000W1' },
      actor: { kind: 'management_key', id: '01J9ZX00000000000000000MK1', authMethod: 'bearer' }, correlation: { operationId: opId },
      resource: { type: 'inference_key', id: conformanceKey().keyId }, revisions, data: { action: 'inference_key.create' },
    };
  }

  function seed(dir: string, records: ReadonlyArray<Record<string, unknown>>): void {
    const journal = openControlEventJournal({ dir });
    for (const record of records) journal.append(record);
    journal.close();
  }

  async function reconciled(dir: string, access: AccessCommitLog | undefined, durable?: StoreState): Promise<Record<string, Record<string, any>>> {
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      await coord.reconcile(durable, access === undefined ? undefined : { access });
      const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>);
      return Object.fromEntries(events.filter((e) => e.eventType === 'control.change.reconciled').map((e) => [e.correlation.operationId, e]));
    } finally {
      await coord.close();
    }
  }

  async function storeWithCommit(nonce: string): Promise<{ readonly log: AccessCommitLog; readonly storeId: string }> {
    const store = createInMemoryAccessStore();
    const { storeId } = await store.commit(nonce, [{ op: 'put_key', key: conformanceKey(), expectedRevision: null }]);
    return { storeId, log: { storeId, committed: (candidate) => store.committed(candidate) } };
  }

  it('resolves exactly from the store\'s commit log: landed, not landed', async () => {
    const { log, storeId } = await storeWithCommit('nonce-landed');
    const dir = freshDir();
    seed(dir, [
      accessIntent('op-landed', { before: accessBeforeRevision(storeId, 0), candidate: accessCandidateRevision(storeId, 'nonce-landed') }),
      accessIntent('op-lost', { before: accessBeforeRevision(storeId, 1), candidate: accessCandidateRevision(storeId, 'nonce-lost') }),
    ]);
    const byOp = await reconciled(dir, log);
    assert.equal(byOp['op-landed']!.data.resolution, 'committed');
    assert.equal(byOp['op-lost']!.data.resolution, 'not_committed');
    for (const event of Object.values(byOp)) {
      assert.equal('observedDurableRevision' in event.data, false, 'the config store observed nothing about an access change');
      assert.deepEqual(event.scope, { tenantId: null, workspaceId: 'ws_01J9ZX000000000000000000W1' }, 'the orphan stays in its workspace');
      assert.equal(event.data.action, 'inference_key.create');
    }
  });

  function adjustmentIntent(storeId: string, opId: string, settlementId: string): Record<string, unknown> {
    return {
      ...accessIntent(opId, { before: accessBeforeRevision(storeId, 0), candidate: accessCandidateRevision(storeId, `nonce-${opId}`) }),
      correlation: { operationId: opId, correlationId: settlementId },
      resource: { type: 'budget', id: 'bud_01J9ZX000000000000000000B1' },
      data: { action: 'budget.adjust' },
    };
  }

  it('resolves a budget adjustment by whether the ledger holds the settlement its intent names, which no access commit records', async () => {
    const { log, storeId } = await storeWithCommit('nonce-landed');
    const dir = freshDir();
    seed(dir, [adjustmentIntent(storeId, 'op-written', 'adj:written'), adjustmentIntent(storeId, 'op-lost', 'adj:lost')]);
    const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required' });
    try {
      await coord.reconcile(undefined, { access: log, adjustments: { settled: async (settlementId) => settlementId === 'adj:written' } });
      const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>).filter((e) => e.eventType === 'control.change.reconciled');
      assert.deepEqual(Object.fromEntries(events.map((e) => [e.correlation.operationId, e.data.resolution])), { 'op-written': 'committed', 'op-lost': 'not_committed' });
    } finally {
      await coord.close();
    }
  });

  it('is unknown when the access store is another store', async () => {
    const { log, storeId } = await storeWithCommit('nonce-landed');
    const dir = freshDir();
    seed(dir, [accessIntent('op', { before: accessBeforeRevision(storeId, 0), candidate: accessCandidateRevision(storeId, 'nonce-landed') })]);
    assert.equal((await reconciled(dir, { ...log, storeId: '00000000-0000-4000-8000-000000000000' }))['op']!.data.resolution, 'unknown');
  });

  it('leaves an intent open, and says so, while its store cannot answer: a later boot asks again', async () => {
    const { log, storeId } = await storeWithCommit('nonce-landed');
    const dir = freshDir();
    seed(dir, [
      accessIntent('op-access', { before: accessBeforeRevision(storeId, 0), candidate: accessCandidateRevision(storeId, 'nonce-landed') }),
      adjustmentIntent(storeId, 'op-adjust', 'adj:written'),
    ]);
    const boot = async (sources: ReconcileSources, warnings: string[] = []) => {
      const coord = createMutationCoordinator({ journalDir: dir, mode: 'local-required', warn: (message) => warnings.push(message) });
      try {
        const { reconciled: count } = await coord.reconcile(undefined, sources);
        const events = (await coord.journal!.readAll()).map((e) => e.record as Record<string, any>).filter((e) => e.eventType === 'control.change.reconciled');
        return { count, resolutions: Object.fromEntries(events.map((e) => [e.correlation.operationId, e.data.resolution])) };
      } finally {
        await coord.close();
      }
    };

    const warnings: string[] = [];
    const down = await boot({
      access: { storeId, committed: async () => { throw new Error('connection reset'); } },
      adjustments: { settled: async () => { throw new Error('statement timeout'); } },
    }, warnings);
    assert.deepEqual(down, { count: 0, resolutions: {} }, 'a read error is no answer, so nothing is closed as unknown');
    for (const opId of ['op-access', 'op-adjust']) {
      assert.ok(warnings.some((line) => line.includes(opId) && /left open/.test(line)), `the operator hears ${opId} was left open: ${JSON.stringify(warnings)}`);
    }

    const up = await boot({ access: log, adjustments: { settled: async (settlementId) => settlementId === 'adj:written' } });
    assert.deepEqual(up, { count: 2, resolutions: { 'op-access': 'committed', 'op-adjust': 'committed' } });
  });

  it('leaves an access intent open while User Management is off, for a boot with it on to answer exactly', async () => {
    const { log, storeId } = await storeWithCommit('nonce-landed');
    const dir = freshDir();
    seed(dir, [accessIntent('op', { before: accessBeforeRevision(storeId, 0), candidate: accessCandidateRevision(storeId, 'nonce-landed') })]);
    assert.deepEqual(await reconciled(dir, undefined), {}, 'a boot without it journals nothing about it');
    assert.deepEqual(await reconciled(dir, undefined), {}, 'nor does the next one');
    assert.equal((await reconciled(dir, log))['op']!.data.resolution, 'committed');
  });

  it('is unknown for an access candidate whose before names another store or no revision', async () => {
    const { log, storeId } = await storeWithCommit('nonce-landed');
    const candidate = accessCandidateRevision(storeId, 'nonce-landed');
    for (const before of [accessBeforeRevision('11111111-1111-4111-8111-111111111111', 0), `access.v1:${storeId}:x`, 'store-state.v2:1:11111111-1111-4111-8111-111111111111']) {
      const dir = freshDir();
      seed(dir, [accessIntent('op', { before, candidate })]);
      assert.equal((await reconciled(dir, log))['op']!.data.resolution, 'unknown', before);
    }
  });

  it('leaves store-state intents on their own path beside access intents', async () => {
    const cfgA: GatewayConfig = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('m', ROOT_ENV) } };
    const cfgB: GatewayConfig = { ...cfgA, upstreamErrorMessages: true };
    const { log, storeId } = await storeWithCommit('nonce-landed');
    const dir = freshDir();
    seed(dir, [
      { ...accessIntent('op-config', { before: revisionHash(cfgA), candidate: revisionHash(cfgB) }), scope: { tenantId: null, workspaceId: null }, data: { action: 'provider.create' } },
      accessIntent('op-access', { before: accessBeforeRevision(storeId, 0), candidate: accessCandidateRevision(storeId, 'nonce-landed') }),
    ]);
    const byOp = await reconciled(dir, log, { config: cfgB });
    assert.equal(byOp['op-config']!.data.resolution, 'committed');
    assert.equal(byOp['op-config']!.data.observedDurableRevision, revisionHash(cfgB));
    assert.equal(byOp['op-access']!.data.resolution, 'committed');
  });

  it('builds identities reconciliation can read, and refuses ones it could not', () => {
    assert.equal(accessBeforeRevision('7a1c2f0e-5b1d-4c7a-9e2f-0d4b6a8c1e3f', 41), 'access.v1:7a1c2f0e-5b1d-4c7a-9e2f-0d4b6a8c1e3f:41');
    assert.equal(accessCandidateRevision('7a1c2f0e-5b1d-4c7a-9e2f-0d4b6a8c1e3f', 'n:1'), 'access.v1:7a1c2f0e-5b1d-4c7a-9e2f-0d4b6a8c1e3f:n:1');
    assert.throws(() => accessBeforeRevision('a:b', 0), RangeError);
    assert.throws(() => accessBeforeRevision('store', -1), RangeError);
    assert.throws(() => accessCandidateRevision('store', ''), RangeError);
  });
});

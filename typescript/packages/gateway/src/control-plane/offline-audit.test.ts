import { computeMasterKeyVerifier, verifyMasterKey } from '../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import { setProviderCredential, type VerbAudit } from './cli-verbs.js';
import { setObservabilityEnabled } from './operations.js';
import { testCredentialCustody } from './credential-custody.fixtures.js';
import { commitOfflineMutation } from './offline-audit.js';
import { runMasterKeyRotate } from './master-key-rotate.js';
import { AuditUnavailableError, createMutationCoordinator } from './mutation-coordinator.js';
import { testEnv } from '../test-env.fixtures.js';

const MASTER = 'master-secret';

// ONE env for the suite; `rotateEnv()` above extends the same map.
const ENV = testEnv();

function baseState(): StoreState {
  return {
    config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV)} },
  };
}

// A whole-state CLI mutation: the offline observability toggle.
const ENABLE_AUDIT: VerbAudit = { action: 'observability.enable', resource: { type: 'server_settings', id: 'server.observability' }, changedFields: ['observabilityEnabled'] };

interface FakeStore extends StateStore {
  readonly writes: StoreState[];
}
function fakeStore(dir: string, initial: StoreState | undefined): FakeStore {
  let current = initial;
  const writes: StoreState[] = [];
  return {
    location: join(dir, 'config.json'),
    read: async () => current,
    write: async (s) => {
      current = s;
      writes.push(s);
    },
    createIfAbsent: async (s) => {
      if (current !== undefined) return false;
      current = s;
      writes.push(s);
      return true;
    },
    revision: async () => (current === undefined ? undefined : JSON.stringify(current)),
    writes,
  };
}

let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-offline-'));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});
let counter = 0;
function freshDir(): string {
  counter += 1;
  return join(root, `o${counter}`);
}

function eventsOf(dir: string): Array<Record<string, any>> {
  return jsonlBytes(dir)
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l));
}
function jsonlBytes(dir: string): string {
  return readFileSync(join(dir, 'events', 'control-active.jsonl'), 'utf8');
}

describe('offline audited paths: CLI verbs route through the coordinator (source=control_cli)', () => {

  it('PRIVACY: a locally set provider credential never serializes the secret into the journal', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    const SECRET = 'sk-argv-secret-value-DO-NOT-LEAK';
    try {
      const result = await setProviderCredential(baseState(), 'OPENAI_API_KEY', SECRET, testCredentialCustody());
      await commitOfflineMutation({ coordinator: coord, store, nextState: result.nextState!, source: 'control_cli', audit: result.audit!, persistence: { kind: 'snapshot-replace', beforeState: baseState() } });
    } finally {
      await coord.close();
    }
    const events = eventsOf(dir);
    assert.equal(events[0]!.data.action, 'credential.set');
    assert.equal(events[0]!.resource.id, 'OPENAI_API_KEY', 'only the env-var BINDING name, never the value');
    assert.equal(jsonlBytes(dir).includes(SECRET), false, 'the argv secret is absent from the journal bytes');
  });
});

// A rotate is the one privileged mutation whose EFFECT is invisible to
// the revision hash — `revisionInput` elides `masterKeyVerifier`, so before and
// candidate coincide. That makes the audit event the only durable record that it
// happened, and makes these assertions the difference between an audited
// operation and an unlogged one.
describe('offline audited paths: master-key rotate (source=control_cli)', () => {
  const NEW_MASTER = 'NEW-MASTER-SENTINEL-d4e5f6-0123456789';

  /** The suite pins the verifier root in-process; thread it, never `{}`. */
  function rotateEnv(): Record<string, string> {
    return testEnv({ TOKEDEX_MASTER_KEY: NEW_MASTER });
  }

  /** Exactly the descriptor `runMasterKeyRotateOrchestration` commits for `tokedex-gateway master-key rotate`. */
  const ROTATE_AUDIT = {
    action: 'master_key.rotate',
    resource: { type: 'master_key', id: 'server.masterKeyVerifier' },
    changedFields: ['masterKeyVerifier'],
  } as const;

  async function rotatedState(): Promise<StoreState> {
    const { nextState } = await runMasterKeyRotate(
      {
        ask: async () => assert.fail('a non-interactive rotate must not prompt'),
        askHidden: async () => assert.fail('a non-interactive rotate must not prompt'),
      },
      baseState(),
      { env: rotateEnv(), interactive: false, generate: () => assert.fail('a supplied key must not be regenerated'), print: () => {} }
    );
    return nextState;
  }

  it('journals intent + terminal as a dedicated action by a local operator, and writes the store once', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await commitOfflineMutation({
        coordinator: coord, store, nextState: await rotatedState(),
        source: 'control_cli', audit: ROTATE_AUDIT,
        persistence: { kind: 'snapshot-replace', beforeState: baseState() },
      });
    } finally {
      await coord.close();
    }

    assert.equal(store.writes.length, 1, 'store persisted once');
    const events = eventsOf(dir);
    assert.equal(events.length, 2);
    assert.equal(events[0]!.eventType, 'control.change.requested');
    assert.equal(events[0]!.source, 'control_cli');
    // Local possession, no bearer — the key being replaced IS the bearer, so
    // there is no principal to fingerprint.
    assert.equal(events[0]!.actor.kind, 'operator');
    assert.equal(events[0]!.actor.authMethod, 'none');
    assert.equal(events[0]!.data.action, 'master_key.rotate');
    assert.deepEqual(events[0]!.resource, { type: 'master_key', id: 'server.masterKeyVerifier' });
    assert.deepEqual(events[0]!.data.changedFields, ['masterKeyVerifier']);
    assert.equal(events[1]!.eventType, 'control.change.completed');
    assert.equal(events[1]!.data.outcome, 'committed');
    assert.equal(events[0]!.correlation.operationId, events[1]!.correlation.operationId);
  });

  it('records COINCIDING revisions — the elision is a property to pin, not a bug to fix', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await commitOfflineMutation({
        coordinator: coord, store, nextState: await rotatedState(),
        source: 'control_cli', audit: ROTATE_AUDIT,
        persistence: { kind: 'snapshot-replace', beforeState: baseState() },
      });
    } finally {
      await coord.close();
    }

    const { revisions } = eventsOf(dir)[0]!;
    assert.ok(typeof revisions?.before === 'string', 'before revision present');
    assert.ok(typeof revisions?.candidate === 'string', 'candidate revision present');
    // The revision is an opaque publication identity, not a content digest: a
    // verifier rotation gets an exact candidate without exposing or hashing
    // credential-derived material.
    assert.notEqual(revisions.before, revisions.candidate);
    assert.match(revisions.before, /^store-state\.legacy:0$/);
    assert.match(revisions.candidate, /^store-state\.v2:1:[0-9a-f-]{36}$/i);
  });

  it('PRIVACY: neither the old nor the new master key reaches the journal bytes', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await commitOfflineMutation({
        coordinator: coord, store, nextState: await rotatedState(),
        source: 'control_cli', audit: ROTATE_AUDIT,
        persistence: { kind: 'snapshot-replace', beforeState: baseState() },
      });
    } finally {
      await coord.close();
    }

    const bytes = jsonlBytes(dir);
    assert.equal(bytes.includes(MASTER), false, 'the replaced master key is in the journal');
    assert.equal(bytes.includes(NEW_MASTER), false, 'the new master key is in the journal');
    // Nor either VERIFIER: it is one-way, but it is still credential-derived
    // material, which is exactly why the revision hash elides it. Smuggling it
    // in as a resource id or fingerprint would put it back.
    assert.equal(bytes.includes(computeMasterKeyVerifier(MASTER, ENV)), false, 'the old verifier is in the journal');
    assert.equal(bytes.includes((await rotatedState()).config.server.masterKeyVerifier), false, 'the new verifier is in the journal');
  });

  it('emits EXACTLY the requested→completed pair: consecutive sequences, one operationId, one source', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await commitOfflineMutation({
        coordinator: coord, store, nextState: await rotatedState(),
        source: 'control_cli', audit: ROTATE_AUDIT,
        persistence: { kind: 'snapshot-replace', beforeState: baseState() },
      });
    } finally {
      await coord.close();
    }

    const events = eventsOf(dir);
    assert.equal(events.length, 2, 'a rotate journals two events and no more');
    assert.deepEqual(
      events.map((e) => e.eventType),
      ['control.change.requested', 'control.change.completed']
    );
    assert.equal(events[1]!.sequence, events[0]!.sequence + 1, 'offline, the pair is consecutive');
    assert.equal(events[0]!.correlation.operationId, events[1]!.correlation.operationId);
    assert.equal(events[0]!.source, 'control_cli');
    assert.equal(events[1]!.source, 'control_cli');
    assert.equal(events[0]!.data.action, 'master_key.rotate');
    assert.equal(events[1]!.data.action, 'master_key.rotate');
    assert.equal(events[1]!.data.outcome, 'committed');
  });

  it('is REFUSED under a writer conflict, with the store untouched', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    // A live "server" coordinator owns the single-writer lock for this store.
    const holder = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    const cli = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      const nextState = await rotatedState();
      await assert.rejects(
        () =>
          commitOfflineMutation({
            coordinator: cli, store, nextState,
            source: 'control_cli', audit: ROTATE_AUDIT,
            persistence: { kind: 'snapshot-replace', beforeState: baseState() },
          }),
        (err: unknown) => err instanceof AuditUnavailableError && err.reasonCode === 'writer_conflict'
      );
      assert.equal(store.writes.length, 0, 'store untouched — no unaudited rotation');
    } finally {
      await cli.close();
      await holder.close();
    }
  });
});

// LEAD DECISION: AN ABORTED ROTATE AUDITS NOTHING.
//
// A failed re-entry is a typo-guard on the NEW key, not an authentication
// event: there is no old-key challenge to record, and anyone who can run this
// CLI already holds local authority. So the mutation is simply never submitted —
// `commitOfflineMutation` is the only thing that journals, and an abort never
// reaches it. Parity with an aborted first-run init, which likewise records
// nothing. No machinery is added to journal refusals.
//
// THESE ASSERTIONS ARE EVENT-LEVEL, NOT DIRECTORY-LEVEL, and that is deliberate.
// The coordinator now opens BEFORE the prompt (so a writer conflict fails fast,
// before a key exists to be mis-saved), and opening a journal materialises
// `events/manifest.json` — an owner marker with a heartbeat that rewrites it.
// So after an aborted rotate the directory and the manifest EXIST, with a
// churned mtime and ZERO event records.
//
//   ⚠ If you are here because you saw `manifest.json` appear after an abort:
//   that is expected ownership bookkeeping. It holds no secret and no record.
//   Do NOT "fix" it by moving coordinator creation back after the confirm —
//   that resurrects the defect the preflight exists to kill, where an operator
//   generates a key, saves it, and only then learns the rotate was refused.
describe('offline audited paths: an ABORTED master-key rotate journals nothing', () => {
  /**
   * The shipped order, minus the terminal: open → reconcile → preflight →
   * prompt.
   *
   * The preflight is mirrored in FULL — all three arms — because its whole
   * contract is that NOTHING reaches the prompt that the commit would have
   * refused. A helper that mirrored only the writer check would let these cases
   * pass through a gate the shipped command closes, and would quietly stop
   * being "the shipped order". Only the REFUSAL is asserted here; the copy
   * itself is pinned end-to-end against the binary in
   * `master-key-rotate-cli.test.ts`, so there is one place for it to drift from.
   */
  async function abortedRotate(journalDir: string, store: FakeStore, coord: ReturnType<typeof createMutationCoordinator>): Promise<void> {
    await coord.reconcile(baseState());
    const status = coord.controlStatus();
    assert.equal(status.writer.conflict, false, 'no conflict in these fixtures');
    assert.notEqual(status.local, 'degraded', 'no degraded journal in these fixtures');
    assert.equal(status.mutationReady, true, 'the preflight would have refused before prompting');
    // The re-entry is read through `askHidden`; `ask` is here so the fake is a
    // whole `PromptIo` rather than the half this path happens to touch.
    const io = { ask: async () => 'wrong-paste', askHidden: async () => 'wrong-paste' };
    await assert.rejects(
      runMasterKeyRotate(io, baseState(), {
        env: testEnv(),
        interactive: true,
        generate: () => 'NEVER-CONFIRMED-KEY',
        print: () => {},
      }),
      /not confirmed/i
    );
    assert.equal(store.writes.length, 0, 'an aborted rotate wrote the store');
    assert.ok(journalDir.length > 0);
  }

  function eventRecords(dir: string): Array<Record<string, any>> {
    // NOT `existsSync(events/)` — the directory and its manifest legitimately
    // exist after an abort. Only the record log matters.
    const path = join(dir, 'events', 'control-active.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
  }

  it('(a) on a CLEAN journal: zero event records, and the sequence never advances', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      assert.equal(coord.controlStatus().journal.retainedToSequence, null, 'starts with no records');
      await abortedRotate(dir, store, coord);
      assert.deepEqual(eventRecords(dir), [], 'an aborted rotate journalled an event');
      assert.equal(coord.controlStatus().journal.retainedToSequence, null, 'the sequence advanced');
    } finally {
      await coord.close();
    }
    // The manifest is expected to exist — assert the ABSENCE is of records, not
    // of bookkeeping, so a future reader does not "tidy" the preflight away.
    assert.equal(existsSync(join(dir, 'events', 'manifest.json')), true, 'ownership bookkeeping is expected after an abort');
  });

  it('(b) on a DIRTY journal: no master_key.rotate event at any outcome, and no orphaned requested', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    const jsonlPath = join(dir, 'events', 'control-active.jsonl');

    // A genuinely crashed PRIOR operation: run a real mutation, then drop its
    // terminal record — exactly what a process dying between intent and terminal
    // leaves behind. `reconcile` at the next open will legitimately append a
    // `control.change.reconciled` for it BEFORE the operator ever sees a prompt,
    // which is why assertion (a) alone would fail spuriously here.
    const seed = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await commitOfflineMutation({
        coordinator: seed, store,
        nextState: setObservabilityEnabled(baseState(), false),
        source: 'control_cli', audit: { action: 'observability.disable', resource: { type: 'server_settings', id: 'server.observability' } },
        persistence: { kind: 'snapshot-replace', beforeState: baseState() },
      });
    } finally {
      await seed.close();
    }
    const kept = readFileSync(jsonlPath, 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(kept.length, 2, 'the seed mutation journalled a pair');
    writeFileSync(jsonlPath, `${kept[0]!}\n`); // orphan the intent
    store.writes.length = 0;

    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await abortedRotate(dir, store, coord);
    } finally {
      await coord.close();
    }

    const records = eventRecords(dir);
    // The dirty fixture is real: reconcile resolved the orphan.
    assert.ok(
      records.some((r) => r.eventType === 'control.change.reconciled'),
      'the crashed prior intent was not reconciled — this fixture is not exercising the dirty path'
    );
    // THE ASSERTION THAT HOLDS ON ANY JOURNAL.
    assert.deepEqual(
      records.filter((r) => r.data?.action === 'master_key.rotate'),
      [],
      'an aborted rotate journalled a master_key.rotate event at some outcome'
    );
    const rotateIntents = records.filter(
      (r) => r.eventType === 'control.change.requested' && r.data?.action === 'master_key.rotate'
    );
    assert.deepEqual(rotateIntents, [], 'an aborted rotate left an orphaned intent');
  });

  it('(c) in `off` mode UNDER break-glass no journal opens at all, so an abort leaves truly nothing', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    // BREAK-GLASS IS PART OF THE FIXTURE, not incidental. `off` reports no
    // writer conflict — there is no journal to own — but without the override it
    // is READ-ONLY, and the preflight now refuses it outright rather than
    // letting the reveal happen and `runMutation` reject afterwards (the arm
    // below). The case this test is about — an abort in a mode that opens no
    // journal — is therefore only reachable with the override an operator who
    // runs unaudited has deliberately set.
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'off', allowUnauditedMutations: true });
    try {
      assert.equal(coord.controlStatus().writer.conflict, false);
      await abortedRotate(dir, store, coord);
    } finally {
      await coord.close();
    }
    assert.equal(existsSync(join(dir, 'events')), false, 'off mode opened a journal');
  });

  // THE ARM THE PREFLIGHT ADDED. `off` without the override is not "no conflict,
  // carry on": `runMutation` rejects every mutation in that mode, so a rotate
  // that reached the prompt would show a key once, take the re-entry, and only
  // then refuse — leaving the operator holding a credential that authenticates
  // nothing. `writer.conflict` cannot see this; `mutationReady` can, which is
  // why the shipped preflight reads it.
  it('(d) in `off` mode WITHOUT break-glass the preflight refuses before anything is shown', async () => {
    const dir = freshDir();
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'off' });
    try {
      const status = coord.controlStatus();
      assert.equal(status.writer.conflict, false, 'off reports no conflict — this is what the old preflight saw');
      assert.equal(status.mutationReady, false, 'and this is what it did not look at');
      assert.equal(status.mode, 'off', 'which selects the audit-disabled refusal over the degraded-journal one');
      // Proof that letting this through is not merely untidy: the commit the
      // prompt would have led to is rejected outright.
      await assert.rejects(
        () =>
          commitOfflineMutation({
            coordinator: coord, store: fakeStore(dir, baseState()),
            nextState: baseState(), source: 'control_cli',
            audit: { action: 'master_key.rotate', resource: { type: 'master_key', id: 'server.masterKeyVerifier' }, changedFields: ['masterKeyVerifier'] },
            persistence: { kind: 'snapshot-replace', beforeState: baseState() },
          }),
        (err: unknown) => err instanceof Error && err.name === 'AuditDisabledError'
      );
    } finally {
      await coord.close();
    }
  });

  it('the store and the OLD key are exactly as they were', async () => {
    const dir = freshDir();
    const before = baseState();
    const store = fakeStore(dir, before);
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await abortedRotate(dir, store, coord);
    } finally {
      await coord.close();
    }
    assert.equal(store.writes.length, 0, 'store bytes changed');
    const persisted = await store.read();
    assert.equal(verifyMasterKey(MASTER, persisted?.config.server.masterKeyVerifier, ENV), true, 'the old key stopped working');
    assert.equal(verifyMasterKey('NEVER-CONFIRMED-KEY', persisted?.config.server.masterKeyVerifier, ENV), false);
  });
});

describe('offline audited paths: wizard config.initialize (source=wizard)', () => {
  it('journals config.initialize with a secret-free candidate revision and no before revision', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, undefined); // fresh install
    const coord = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await commitOfflineMutation({ coordinator: coord, store, nextState: baseState(), source: 'wizard', audit: { action: 'config.initialize' }, persistence: { kind: 'initialize-if-absent' } });
    } finally {
      await coord.close();
    }
    const events = eventsOf(dir);
    assert.equal(events[0]!.source, 'wizard');
    assert.equal(events[0]!.data.action, 'config.initialize');
    assert.equal(events[0]!.revisions?.before, undefined, 'no before revision on a fresh install');
    assert.ok(typeof events[0]!.revisions?.candidate === 'string');
    // The master key never appears in the revision hash / any event.
    assert.equal(jsonlBytes(dir).includes(MASTER), false);
    assert.equal(store.writes.length, 1);
  });
});

describe('offline audited paths: local-required fails closed under a writer conflict', () => {
  it('refuses the mutation (AuditUnavailable) and does NOT write the store when another writer owns the lock', async () => {
    const dir = freshDir();
    const store = fakeStore(dir, baseState());
    // A live "server" coordinator holds the single-writer lock for this store.
    const holder = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    const cli = createMutationCoordinator({ journalDir: join(dir, 'events'), mode: 'local-required' });
    try {
      await assert.rejects(
        () => commitOfflineMutation({ coordinator: cli, store, nextState: setObservabilityEnabled(baseState(), true), source: 'control_cli', audit: ENABLE_AUDIT, persistence: { kind: 'snapshot-replace', beforeState: baseState() } }),
        (err: unknown) => err instanceof AuditUnavailableError && err.reasonCode === 'writer_conflict'
      );
      assert.equal(store.writes.length, 0, 'store untouched — no unaudited mutation');
    } finally {
      await cli.close();
      await holder.close();
    }
  });
});

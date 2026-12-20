// Approving a pending catalogue review from the recovery listener: who may, what they must send, what is written,
// and that the loopback Host a port-forward uses is admitted by recovery alone.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { Hono } from 'hono';
import { createInMemoryAccessStore, createInMemoryAuditJournal, type AccessStore } from '@tokedex/ports';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { workspacesComposition } from '../access/access.fixtures.js';
import { createAccessControlPlane } from '../access/control-plane.js';
import { accessHarness, assignmentEntity, bearer, issueSession, mintManagementKey, MASTER_TOKEN, MASTER_VERIFIER, OTHER_MEMBER, seedIdentity, sessionHeaders, TEST_PASSWORD_PEPPER, TEST_SCRYPT, userSubject, ADMIN_USER, MEMBER_USER } from '../access/control-plane.fixtures.js';
import { bootAccessAuthority, startAccessRuntime } from '../access/runtime.js';
import { STEP_UP_WINDOW_MS } from '../access/contract/principals.js';
import { runAdministration, type AdminIo } from '../admin-cli/run.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import { inspectOperatorDeclarations } from '../compiled/operator/declarations.js';
import { testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { models, without } from '../config/catalogue-upgrade.fixtures.js';
import { COOLDOWN, leastBusyAuthoring } from '../config/retired-catalogue-shapes.fixtures.js';
import { predecessorStore } from '../config/predecessor-store.fixtures.js';
import { createSplitConfigStore, CatalogueOutOfSync, assertCatalogueStartupSettings, recoverySignInEnabled } from '../config/split-store.js';
import { createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { computeMasterKeyVerifier, verifyMasterKey } from '../auth/master-key.js';
import { createBackendsFromEnv, type Backends } from './backends.js';
import { createCatalogueApproval, recoveryNotice, recoveryMasterKeyVerifier, recoverySignInSteps, serveCatalogueRecovery } from './catalogue-approval.js';
import { createCatalogueRecoveryApp, readCatalogueForStartup } from './catalogue-recovery.js';

const PUBLIC = 'https://gateway.example';
/** Where a port-forward reaches the recovery listener: its sign-in answers loopback names only. */
const LOCAL = 'http://localhost:4000';
const T0 = Date.UTC(2026, 11, 5, 12);

function savedModel(publicModelId: string) {
  const model = {
    publicModelId, baseUrl: 'https://synthetic.test:8000', upstreamModelId: 'synthetic-upstream',
    protocol: 'openai.chat-completions', credential: { environment: 'AA_OPERATOR_KEY_SYNTHETIC' }, price: { free: true },
  };
  const admission = inspectOperatorDeclarations([model], {
    policy: { allowPrivateNetworkOrigins: false }, reservedCredentialNames: new Set(), custody: true,
  });
  assert.deepEqual(admission.disabled, [], 'the saved model must be valid before the new catalogue claims its ID');
  return model;
}

/** An earlier store and its recovery, stopped for review over a disabled alias or a conflicting custom model. */
async function stopped(seeded?: AccessStore, options: { readonly collision?: boolean; readonly shared?: boolean; readonly journalMode?: string } = {}) {
  const { full, single } = models();
  const aliases = { sourceEdits: {}, addresses: { [single.clientDialectId]: { 'synthetic-alias': { target: { sourceGroupId: single.groupId }, replaces: null } } } };
  const f = options.collision === true
    ? await predecessorStore(without(full, [single.groupId]), { customModels: [savedModel(single.publicModelId)] })
    : await predecessorStore(full, { current: testAuthorityOver(without(full, [single.groupId])), aliases });
  const journal = createInMemoryAuditJournal();
  const access = seeded ?? createInMemoryAccessStore({ now: () => T0 });
  if (seeded === undefined) await seedIdentity(access);
  // An Admin holds catalogue.manage but not identity.manage.
  if (seeded === undefined) await access.commit(randomUUID(), [{ op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA09', OTHER_MEMBER, 'admin'), expectedRevision: null }]);
  const env = { ...f.env, TOKEDEX_PUBLIC_URL: PUBLIC, TOKEDEX_PASSWORD_PEPPER: TEST_PASSWORD_PEPPER };
  const backends = (store = f.open(), accessStore: AccessStore = access) => ({
    configStore: store,
    openAccess: async () => ({ ...workspacesComposition(accessStore), backend: 'embedded', spillDir: undefined }),
    openAccessForReview: async () => ({ store: accessStore, close: async () => {} }),
    contract: { configShared: options.shared === true, configPollIntervalMs: options.shared === true ? 3_600_000 : 0 },
  }) as unknown as Backends;
  const coordinator = (mode = options.journalMode) => createControlCoordinatorFromEnv(mode === undefined ? env : { ...env, TOKEDEX_CONTROL_JOURNAL_MODE: mode }, f.documents.location, { journal });
  const refusal = await readCatalogueForStartup(f.open(), () => coordinator(undefined), async () => []).then(() => assert.fail('the upgrade needs review'), (error: unknown) => error);
  assert.ok(refusal instanceof CatalogueOutOfSync && refusal.pending !== undefined);
  const before = await f.documents.read();
  let now = T0;
  const open = async (store = f.open()) => {
    const warnings: string[] = [];
    const approvalCoordinator = coordinator();
    const approval = await createCatalogueApproval({ backends: backends(store), env, masterKeyVerifier: MASTER_VERIFIER,
      pending: { ...refusal.pending!, reasons: refusal.reasons }, coordinator: approvalCoordinator, now: () => now, warn: (line) => warnings.push(line),
      plane: { identity: { scrypt: TEST_SCRYPT, sleep: async () => undefined }, alerts: { keyWrapper: () => new InMemoryKeyWrapper() } } });
    onTestFinished(() => approval.close());
    return { approval, warnings, coordinator: approvalCoordinator, app: createCatalogueRecoveryApp(refusal.recovery, refusal.pending, approval.app) };
  };
  return { f, env, journal, access, refusal, before, open, backends, coordinator, tick: (ms: number) => { now += ms; }, installedDigest: authoringDigest(without(full, [single.groupId])) };
}

const json = (headers: Record<string, string>, body: unknown) => ({ method: 'POST', headers, body: JSON.stringify(body) });

test('the Owner sees a catalogue addition that disables a saved model without exposing its configuration', async () => {
  const run = await stopped(undefined, { collision: true });
  const { approval, app } = await run.open();
  const owner = sessionHeaders(await issueSession(approval.plane, userSubject(approval.plane, ADMIN_USER), 'password', T0), LOCAL);
  const review = await app.request(`${LOCAL}/recovery/v1/review`, { headers: { cookie: owner['cookie']! } });
  assert.equal(review.status, 200);
  assert.equal(review.headers.get('cache-control'), 'no-store');
  const shown = await review.json() as { impact: NonNullable<CatalogueOutOfSync['pending']>['impact'] };
  const id = models().single.publicModelId;
  assert.equal(shown.impact.conflicts.length, 1);
  const conflict = shown.impact.conflicts[0]!;
  assert.equal(conflict.id, id);
  assert.equal(conflict.shadowed, true);
  assert.equal(conflict.protocol, 'openai.chat-completions');
  assert.ok(conflict.incoming.length > 0 && conflict.incoming.every((line) => line.includes(id)));
  assert.ok(shown.impact.counts && shown.impact.counts.added > 0);
  assert.ok(shown.impact.models.some((model) => model.change === 'added' && model.line.includes(id)));
  assert.doesNotMatch(JSON.stringify(shown), /synthetic\.test|synthetic-upstream|AA_OPERATOR_KEY_SYNTHETIC|keyScopes/u);
  const page = await (await app.request(LOCAL)).text();
  assert.ok(!page.includes(id) && !page.includes(run.refusal.pending!.reviewDigest));
  assert.match(page, /id="conflicts".*id="impact"/su);
  assert.match(page, /Compare models/u);
  assert.match(page, /id="stopped"/u);
  assert.match(page, /Startup was requested.*cannot verify health/su);
  assert.deepEqual(await run.f.documents.read(), run.before);
});

test('a valid review with an unknown comparison retains its exact approval and reports no invented counts', async () => {
  const { full } = models();
  const old = leastBusyAuthoring(full, { ...COOLDOWN, cooldownMs: 30001 }).authoring;
  const f = await predecessorStore(old, { current: testAuthorityOver(full) });
  const before = await f.documents.read();
  const review = await f.store.prepareCatalogueReplacement([]);
  const inspection = await f.open().inspectCatalogueStartup?.([]);
  assert.ok(inspection?.kind === 'refused' && inspection.refusal?.pending);
  assert.equal(inspection.refusal.pending.reviewDigest, review.review.reviewDigest);
  assert.equal(inspection.refusal.pending.impact.counts, null);
  assert.match(inspection.refusal.message, /Model changes unknown/u);
  assert.deepEqual(await f.documents.read(), before);
});

test('a recognised predecessor without a preview can be retried by an Owner but cannot be approved', async () => {
  const run = await stopped();
  let failed = true;
  const store = createSplitConfigStore(run.f.documents, run.env, {
    ...run.f.installed,
    admit(...args) {
      if (failed) throw new Error('synthetic-private-failure');
      return run.f.installed.admit(...args);
    },
  });
  const refusal = await readCatalogueForStartup(store, () => run.coordinator(), async () => [])
    .then(() => assert.fail('expected a failed review'), (error: unknown) => error);
  assert.ok(refusal instanceof CatalogueOutOfSync);
  assert.equal(refusal.recovery, 'approval-required');
  assert.equal(refusal.pending, undefined);
  const check = JSON.parse(await runAdminCommand(['check'], run.backends(store), run.env, run.f.current)) as Record<string, unknown>;
  assert.equal(check['outcome'], 'refused');
  assert.equal(check['changes'], false);
  assert.ok(!('reviewDigest' in check));
  let output = '';
  const io = { env: run.env, stdout: { write: (line: string) => { output += line; } }, stderr: { write: () => assert.fail('check should report a refusal') } } as unknown as AdminIo;
  const code = await runAdministration(['catalogue', 'check'], io, async () => ({
    adminOperations: { 'catalogue.check': async () => ({ ok: true, data: { check } }) },
  }));
  assert.equal(code, 11);
  assert.match(output, /could not prepare a catalogue review/u);
  assert.match(output, /unchanged.*Keep the current release/u);
  assert.doesNotMatch(output, /unavailable|stop this instance|--acknowledge|synthetic-private-failure/iu);
  assert.deepEqual(await run.f.documents.read(), run.before);
  assert.equal(run.f.backups.size, 0);
  assert.match(refusal.message, /could not prepare a catalogue review/u);
  assert.match(recoveryNotice(refusal, true), /retry the review/u);
  assert.doesNotMatch(recoveryNotice(refusal, false), /Sign in|Open the review|command above/u);
  assert.match(recoveryNotice(run.refusal, true), /Open the review/u);
  assert.doesNotMatch(refusal.message, /synthetic-private-failure|--acknowledge|<reviewDigest>|catalogue rebuild/u);
  const coordinator = run.coordinator();
  const approval = await createCatalogueApproval({ backends: run.backends(store), env: run.env, masterKeyVerifier: MASTER_VERIFIER,
    pending: undefined, coordinator, now: () => T0, plane: { identity: { scrypt: TEST_SCRYPT }, alerts: { keyWrapper: () => new InMemoryKeyWrapper() } } });
  onTestFinished(async () => { await approval.close(); await coordinator.close(); });
  const app = createCatalogueRecoveryApp(refusal.recovery, undefined, approval.app);
  const owner = sessionHeaders(await issueSession(approval.plane, userSubject(approval.plane, ADMIN_USER), 'password', T0), LOCAL);
  const view = () => app.request(`${LOCAL}/recovery/v1/review`, { headers: { cookie: owner['cookie']! } });
  assert.equal((await app.request(`${LOCAL}/recovery/v1/review`)).status, 401);
  assert.deepEqual(await (await view()).json(), { unavailable: true });
  const guessed = await app.request(`${LOCAL}/recovery/v1/approve`, json(owner, { reviewDigest: run.refusal.pending!.reviewDigest }));
  assert.equal(guessed.status, 409);
  failed = false;
  const retry = await view();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json() as { reviewDigest: string }).reviewDigest, run.refusal.pending!.reviewDigest);
  assert.deepEqual(await run.f.documents.read(), run.before);
  assert.equal(run.f.backups.size, 0);
});

test('an Owner who signed in recently approves the pending review from the recovery listener, and startup adopts it', async () => {
  const run = await stopped();
  const { approval, app, warnings } = await run.open();
  const owner = sessionHeaders(await issueSession(approval.plane, userSubject(approval.plane, ADMIN_USER), 'password', T0), LOCAL);
  const review = await app.request(`${LOCAL}/recovery/v1/review`, { headers: { cookie: owner['cookie']! } });
  assert.equal(review.status, 200);
  const shown = await review.json() as { reviewDigest: string; changes: string[]; reasons: string[] };
  assert.equal(shown.reviewDigest, run.refusal.pending!.reviewDigest);
  assert.deepEqual(shown.changes, run.refusal.pending!.changes);
  assert.ok(shown.reasons.some((line) => line.startsWith('Alias ')));
  // Another digest is refused before anything is tried, so the review shown can still be approved.
  const other = await app.request(`${LOCAL}/recovery/v1/approve`, json(owner, { reviewDigest: `sha256:${'0'.repeat(64)}` }));
  assert.equal(other.status, 409);
  // Two approvals at once: one applies, the other is refused while it does.
  const [approved, concurrent] = await Promise.all([
    app.request(`${LOCAL}/recovery/v1/approve`, json(owner, { reviewDigest: shown.reviewDigest })),
    app.request(`${LOCAL}/recovery/v1/approve`, json(owner, { reviewDigest: shown.reviewDigest })),
  ]);
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal(concurrent.status, 409);
  assert.equal(((await concurrent.json()) as { error: { code: string } }).error.code, 'write_conflict');
  assert.equal(await approval.restart, 'approved');
  // The approval ends the session: its localhost cookie must not sign in to what serves localhost next.
  assert.match(approved.headers.get('set-cookie') ?? '', /Max-Age=0/u);
  assert.equal((await app.request(`${LOCAL}/recovery/v1/review`, { headers: { cookie: owner['cookie']! } })).status, 401);
  // Applied once: a later approval, from a new session, is refused too.
  const again = sessionHeaders(await issueSession(approval.plane, userSubject(approval.plane, ADMIN_USER), 'password', T0), LOCAL);
  const late = await app.request(`${LOCAL}/recovery/v1/approve`, json(again, { reviewDigest: shown.reviewDigest }));
  assert.equal(((await late.json()) as { error: { code: string } }).error.code, 'write_conflict');
  const stored = JSON.parse((await run.f.documents.read()).catalogue!) as { digest: string };
  assert.equal(stored.digest, run.installedDigest, 'the approved catalogue is stored');
  assert.equal(run.f.backups.get([...run.f.backups.keys()][0]!), run.before.catalogue, 'the replaced catalogue is kept');
  const apply = (await run.journal.readAll()).map((entry) => entry.record as { eventType: string; source: string; actor: { kind: string; id: string | null }; data: { action?: string } })
    .find(({ eventType, data }) => eventType === 'control.change.requested' && data.action === 'catalogue.release.apply');
  assert.equal(apply?.source, 'control_http');
  assert.equal(apply?.actor.kind, 'user', 'the audit names the person who approved it, not a local operator');
  assert.ok(apply?.actor.id);
  assert.ok(await readCatalogueForStartup(run.f.open()), 'startup now reads the approved store');
  const logged = warnings.map((line) => JSON.parse(line) as { event?: string; approvedBy?: string }).find(({ event }) => event === 'catalogue_approved');
  assert.equal(logged?.approvedBy, ADMIN_USER, 'the log names the person who approved it');
});

test('the recovery listener approves nothing for anyone but a recently signed-in Owner sending the review they saw', async () => {
  const run = await stopped();
  const { approval, app, coordinator: approvalCoordinator } = await run.open();
  const digest = run.refusal.pending!.reviewDigest;
  const session = async (userId: typeof ADMIN_USER, at = T0) => sessionHeaders(await issueSession(approval.plane, userSubject(approval.plane, userId), 'password', at), LOCAL);
  const owner = await session(ADMIN_USER);
  const code = async (response: Response) => [response.status, ((await response.json()) as { error: { code: string } }).error.code];
  assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/review`)), [401, 'Unauthorized'], 'no session');
  assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/approve`, json({ 'content-type': 'application/json', origin: LOCAL }, { reviewDigest: digest }))), [401, 'Unauthorized']);
  for (const userId of [MEMBER_USER, OTHER_MEMBER]) {
    assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/review`, { headers: await session(userId) })), [403, 'permission_denied']);
    assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/approve`, json(await session(userId), { reviewDigest: digest }))), [403, 'permission_denied'], `${userId} is not an Owner`);
  }
  const { 'x-tokedex-csrf': _csrf, ...withoutCsrf } = owner;
  assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/approve`, json(withoutCsrf, { reviewDigest: digest }))), [403, 'csrf_failed']);
  assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/approve`, json({ ...owner, origin: 'https://attacker.example' }, { reviewDigest: digest }))), [403, 'csrf_failed']);
  assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/approve`, json(owner, { reviewDigest: `sha256:${'0'.repeat(64)}` }))), [409, 'plan_stale']);
  run.tick(STEP_UP_WINDOW_MS + 1);
  assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/approve`, json(owner, { reviewDigest: digest }))), [403, 'reauthentication_required'], 'a sign-in older than the step-up window');
  // Sign-in only: no single sign-on, invites or resets while stopped.
  const invite = await app.request(`${LOCAL}/auth/v1/invites/accept`, json({ 'content-type': 'application/json', origin: LOCAL }, {}));
  assert.equal(invite.status, 404);
  assert.match(await invite.text(), /not served while the gateway is stopped/u);
  assert.deepEqual(await run.f.documents.read(), run.before, 'nothing was written');
  assert.equal(run.f.backups.size, 0);
  // Each refusal of a signed-in caller is journaled as theirs, as the normal server journals its own (counted, then
  // written when the coordinator closes, as on the normal server).
  await approvalCoordinator.close();
  const denied = (await run.journal.readAll()).map((entry) => entry.record as { eventType: string; data: { reasonCode?: string }; actor?: { kind: string; id: string | null } })
    .filter(({ eventType }) => eventType === 'control.auth.denied');
  for (const reasonCode of ['permission_denied', 'csrf_failed', 'reauthentication_required']) {
    assert.ok(denied.some((event) => event.data.reasonCode === reasonCode && event.actor?.kind === 'user'), `${reasonCode} journaled: ${JSON.stringify(denied)}`);
  }
});

test('an Owner disabled on another replica since this one last read the store approves nothing', async () => {
  const run = await stopped(undefined, { shared: true });
  const { approval, app } = await run.open();
  const owner = sessionHeaders(await issueSession(approval.plane, userSubject(approval.plane, ADMIN_USER), 'password', T0), LOCAL);
  // Another replica disables the Owner; this one has not polled since.
  const { entities } = await run.access.load({ namespaces: ['identity'] });
  const user = entities.find(({ id }) => id === ADMIN_USER)!;
  const { recordRevision, ...stored } = user;
  await run.access.commit(randomUUID(), [{ op: 'put_entity', entity: { ...stored, status: 'disabled', body: { ...stored.body, status: 'disabled' } }, expectedRevision: recordRevision }]);
  const refused = await app.request(`${LOCAL}/recovery/v1/approve`, json(owner, { reviewDigest: run.refusal.pending!.reviewDigest }));
  assert.equal(refused.status, 401, await refused.clone().text());
  assert.deepEqual(await run.f.documents.read(), run.before);
});

test('with auditing off nothing is approved, and the master key is logged by its fingerprint', async () => {
  const off = await stopped(undefined, { journalMode: 'off' });
  const refused = await off.open();
  const master = async (app: Hono) => {
    const signedIn = await app.request(`${LOCAL}/auth/v1/session`, json({ 'content-type': 'application/json', origin: LOCAL }, { credential: MASTER_TOKEN }));
    return { cookie: signedIn.headers.get('set-cookie')!.split(';')[0]!, 'x-tokedex-csrf': ((await signedIn.json()) as { csrfToken: string }).csrfToken,
      'content-type': 'application/json', origin: LOCAL };
  };
  const answer = await refused.app.request(`${LOCAL}/recovery/v1/approve`, json(await master(refused.app), { reviewDigest: off.refusal.pending!.reviewDigest }));
  assert.equal(answer.status, 403, await answer.clone().text());
  assert.equal(((await answer.json()) as { error: { code: string } }).error.code, 'audit_disabled');
  assert.deepEqual(await off.f.documents.read(), off.before);
  const run = await stopped();
  const { app, warnings } = await run.open();
  assert.equal((await app.request(`${LOCAL}/recovery/v1/approve`, json(await master(app), { reviewDigest: run.refusal.pending!.reviewDigest }))).status, 200);
  const logged = warnings.map((line) => JSON.parse(line) as { event?: string; approvedBy?: string; approvedAs?: string }).find(({ event }) => event === 'catalogue_approved');
  assert.equal(logged?.approvedAs, 'master_key');
  assert.equal(logged?.approvedBy, run.coordinator().fingerprint(MASTER_VERIFIER));
  assert.ok(!warnings.join('\n').includes(MASTER_VERIFIER), 'the verifier is never logged');
});

test('a second replica approving a review another replica already applied is refused as stale and restarts', async () => {
  const run = await stopped();
  const first = await run.open();
  const second = await run.open();
  const digest = run.refusal.pending!.reviewDigest;
  const headers = async (approval: typeof first.approval) => sessionHeaders(await issueSession(approval.plane, userSubject(approval.plane, ADMIN_USER), 'password', T0), LOCAL);
  assert.equal((await first.app.request(`${LOCAL}/recovery/v1/approve`, json(await headers(first.approval), { reviewDigest: digest }))).status, 200);
  const applied = await run.f.documents.read();
  const late = await second.app.request(`${LOCAL}/recovery/v1/approve`, json(await headers(second.approval), { reviewDigest: digest }));
  assert.equal(late.status, 409);
  assert.equal(await second.approval.restart, 'stale');
  // Restarting: nothing more is tried on this replica.
  const after = await second.app.request(`${LOCAL}/recovery/v1/approve`, json(await headers(second.approval), { reviewDigest: digest }));
  assert.equal(((await after.json()) as { error: { code: string } }).error.code, 'write_conflict');
  assert.deepEqual(await run.f.documents.read(), applied, 'the second approval wrote nothing');
});

test('the loopback Host a port-forward uses is admitted by the recovery listener only, never by the normal server', async () => {
  const run = await stopped();
  const { app, approval } = await run.open();
  for (const origin of ['http://localhost:4000', 'http://127.0.0.1:4000']) {
    assert.equal((await app.request(`${origin}/recovery/v1/review`)).status, 401, `${origin} reaches recovery's sign-in`);
    assert.equal((await app.request(`${origin}/auth/v1/config`)).status, 200);
  }
  // The public URL too: the stopped gateway's sign-in is reached through a port-forward or on its own machine.
  for (const host of ['http://attacker.example', PUBLIC]) {
    for (const path of ['/auth/v1/config', '/', '/recovery/v1/review']) assert.equal((await app.request(`${host}${path}`)).status, 421, `${host}${path}`);
  }
  // Every other path keeps the recovery listener's own 503, whatever the Host: an API client sees the gateway is stopped.
  const inference = await app.request(`${PUBLIC}/v1/chat/completions`, { method: 'POST' });
  assert.equal(inference.status, 503);
  assert.match(inference.headers.get('content-type') ?? '', /application\/json/u);
  // A cookie a browser keeps on http://localhost, though the public URL is https: no Secure, no __Host- prefix.
  const signedIn = await app.request(`${LOCAL}/auth/v1/session`, json({ 'content-type': 'application/json', origin: LOCAL }, { credential: MASTER_TOKEN }));
  assert.equal(signedIn.status, 200, await signedIn.clone().text());
  const cookie = signedIn.headers.get('set-cookie') ?? '';
  assert.match(cookie, /^tokedex_s_/u);
  assert.doesNotMatch(cookie, /Secure/u);
  const owner = sessionHeaders(await issueSession(approval.plane, userSubject(approval.plane, ADMIN_USER), 'password', T0), LOCAL);
  assert.equal((await app.request('http://attacker.example/recovery/v1/approve', json({ ...owner, origin: 'http://attacker.example' }, { reviewDigest: run.refusal.pending!.reviewDigest }))).status, 421);
  assert.deepEqual(await run.f.documents.read(), run.before);
  const page = await app.request('http://localhost:4000/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'; script-src 'sha256-/u);
  assert.equal((await app.request('http://localhost:4000/healthz')).status, 200);
  assert.equal((await app.request('http://localhost:4000/readyz')).status, 503);
  // The normal server, as the container composes it (bound to 0.0.0.0) under the same public URL.
  const boot = await bootAccessAuthority(workspacesComposition(run.access), T0, { warn: () => undefined });
  const runtime = await startAccessRuntime(boot, { env: run.env, shared: false, pollIntervalMs: 0, warn: () => undefined });
  onTestFinished(() => runtime.close());
  const normal = await createAccessControlPlane(runtime, { masterKeyVerifier: MASTER_VERIFIER, env: run.env, bindHost: '0.0.0.0', catalogue: () => undefined,
    warn: () => undefined, identity: { scrypt: TEST_SCRYPT }, alerts: { keyWrapper: () => new InMemoryKeyWrapper() } });
  assert.equal(normal.guards.hostAllowed(new URL('http://localhost:4000/')), false);
  assert.equal(normal.guards.hostAllowed(new URL(`${PUBLIC}/`)), true);
  const served = new Hono();
  served.use('/auth/*', normal.auth.gate);
  served.route('/auth', normal.auth.app);
  assert.equal((await served.request('http://localhost:4000/auth/v1/config')).status, 421);
  assert.equal((await served.request(`${PUBLIC}/auth/v1/config`)).status, 200);
});

test('the stop message gives the exact port-forward for this pod, and sign-in in recovery can be turned off', () => {
  const pod = { KUBERNETES_SERVICE_HOST: '10.0.0.1', HOSTNAME: 'gateway-7c9d-x2k4p' };
  assert.deepEqual(recoverySignInSteps(4000, { ...pod, POD_NAMESPACE: 'tokedex' }).slice(1),
    ['  kubectl port-forward -n tokedex pod/gateway-7c9d-x2k4p 4000:4000', '  then open http://localhost:4000/']);
  assert.equal(recoverySignInSteps(4000, pod)[1], '  kubectl port-forward pod/gateway-7c9d-x2k4p 4000:4000', 'no namespace set: the current one');
  assert.match(recoverySignInSteps(4000, {}).join('\n'), /open http:\/\/localhost:4000\//u);
  assert.equal(recoverySignInEnabled({}), true);
  assert.equal(recoverySignInEnabled({ TOKEDEX_CATALOGUE_RECOVERY_SIGNIN: 'off' }), false);
  // Refused on every start, not first on the one that stops for review.
  assert.throws(() => assertCatalogueStartupSettings({ TOKEDEX_CATALOGUE_RECOVERY_SIGNIN: 'no' }), /must be on or off/u);
});

test('a management key exchanged for a session is refused as no person, before its permissions are read', async () => {
  const harness = await accessHarness();
  onTestFinished(() => harness.close());
  // identity.manage cannot be held by a key; catalogue.manage can.
  const { token } = await mintManagementKey(harness, [{ permissions: ['catalogue.manage'], scope: {} }]);
  const run = await stopped(harness.store);
  const { app } = await run.open();
  const exchanged = await app.request(`${LOCAL}/auth/v1/session`, json({ 'content-type': 'application/json', origin: LOCAL }, { credential: token }));
  assert.equal(exchanged.status, 200, await exchanged.clone().text());
  const session = { cookie: exchanged.headers.get('set-cookie')!.split(';')[0]!, 'x-tokedex-csrf': ((await exchanged.json()) as { csrfToken: string }).csrfToken,
    'content-type': 'application/json', origin: LOCAL };
  const code = async (response: Response) => [response.status, ((await response.json()) as { error: { code: string } }).error.code];
  assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/review`, { headers: session })), [403, 'session_required']);
  assert.deepEqual(await code(await app.request(`${LOCAL}/recovery/v1/approve`, json(session, { reviewDigest: run.refusal.pending!.reviewDigest }))), [403, 'session_required']);
  assert.equal((await app.request(`${LOCAL}/recovery/v1/review`, { headers: bearer(token) })).status, 401, 'nor as a bearer');
  assert.deepEqual(await run.f.documents.read(), run.before);
});

test('in recovery the master key the deployment sets is the one that signs in, never a key it replaced', () => {
  const env = { TOKEDEX_MASTER_KEY: 'n'.repeat(40) };
  const stored = computeMasterKeyVerifier('o'.repeat(40), env);
  const verifier = recoveryMasterKeyVerifier(env, stored);
  assert.equal(verifyMasterKey('n'.repeat(40), verifier, env), true);
  assert.equal(verifyMasterKey('o'.repeat(40), verifier, env), false, 'the replaced key');
  assert.equal(recoveryMasterKeyVerifier({}, stored), stored, 'none set: the stored key');
  assert.throws(() => recoveryMasterKeyVerifier({ TOKEDEX_MASTER_KEY: 'short' }, stored));
});

test('container recovery offers retry for an unavailable review only when sign-in was composed', async () => {
  const run = await stopped();
  const error = new CatalogueOutOfSync({ location: '/synthetic', storedRevision: 'stored', installedRevision: 'installed',
    ownership: undefined, recovery: 'approval-required', digest: 'synthetic' });
  for (const enabled of [true, false]) {
    const env = { ...run.env, KUBERNETES_SERVICE_HOST: '127.0.0.1', HOSTNAME: 'synthetic-pod',
      TOKEDEX_CATALOGUE_RECOVERY_SIGNIN: enabled ? 'on' : 'off' };
    const backends = { ...run.backends(), accessMigrationPending: async () => undefined, close: async () => {} } as unknown as Backends;
    const recovery = await serveCatalogueRecovery({ port: 0, host: '127.0.0.1', error, backends, env,
      masterKeyVerifier: MASTER_VERIFIER, openCoordinator: () => run.coordinator(), warn: () => {} });
    try {
      assert.equal(recovery.restart !== undefined, enabled);
      assert.doesNotMatch(recovery.message + recovery.notice, /approve it in a browser|command above|--acknowledge/iu);
      if (enabled) {
        assert.match(recovery.message, /Retry the review in a browser/u);
        assert.ok(recovery.message.includes(`kubectl port-forward pod/synthetic-pod ${recovery.listener.port}:${recovery.listener.port}`));
        assert.match(recovery.notice, /retry the review/u);
      } else {
        assert.doesNotMatch(recovery.message + recovery.notice, /port-forward|Sign in above|open http/iu);
      }
    } finally { await recovery.listener.close(); }
  }
  assert.deepEqual(await run.f.documents.read(), run.before);
});

test('only a confirmed older gateway gives a local browser static recovery instructions', async () => {
  const run = await stopped();
  const error = new CatalogueOutOfSync({ location: '/private/store', installedRevision: 'private-installed', storedRevision: 'private-stored',
    ownership: undefined, recovery: 'review', upgradedBy: { backup: 'private-backup', storedCatalogueHash: 'private-hash' } });
  const backends = { ...run.backends(), close: async () => {} } as unknown as Backends;
  const { listener, restart } = await serveCatalogueRecovery({ port: 0, host: '127.0.0.1', error, backends, env: run.env,
    masterKeyVerifier: MASTER_VERIFIER, openCoordinator: () => assert.fail('no approval'), warn: () => {} });
  onTestFinished(() => listener.close());
  assert.equal(restart, undefined);
  const url = `http://127.0.0.1:${listener.port}`;
  const headers = { accept: 'text/html,application/xhtml+xml' };
  const page = await fetch(url, { headers });
  assert.equal(page.status, 503);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/u);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.match(html, /Use the newer gateway/u);
  assert.match(html, /Restore a compatible backup/u);
  assert.match(html, /Your catalogue needs a newer gateway/u);
  assert.match(html, /Copy prompt for your agent/u);
  assert.match(html, /How do you normally start Tokedex\?/u);
  assert.match(html, /Copy check command.*Copy start command/su);
  assert.match(html, /Copy download command/u);
  assert.doesNotMatch(html, /private|<form|href=|src=|<script\s|unsafe-inline/iu);
  const hash = (tag: 'script' | 'style') => {
    const blocks = html.split(`<${tag}>`);
    assert.equal(blocks.length, 2);
    return createHash('sha256').update(blocks[1]!.split(`</${tag}>`)[0]!).digest('base64');
  };
  assert.equal(page.headers.get('content-security-policy'),
    `default-src 'none'; script-src 'sha256-${hash('script')}'; style-src 'sha256-${hash('style')}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
  assert.equal((await fetch(url + '/healthz', { headers })).status, 200);
  const app = createCatalogueRecoveryApp('review', undefined, undefined, true);
  for (const response of [
    await fetch(url), await fetch(url + '/readyz', { headers }), await fetch(url + '/v1/models', { headers }),
    await fetch(url, { method: 'POST', headers }), await app.request(PUBLIC, { headers }),
    await createCatalogueRecoveryApp('review').request(LOCAL, { headers }),
  ]) {
    assert.equal(response.status, 503);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/u);
    assert.doesNotMatch(await response.text(), /private/u);
  }
  assert.deepEqual(await run.f.documents.read(), run.before);
});

test('recovery stays health-only when signing in would migrate the access store', async () => {
  const run = await stopped();
  const warnings: string[] = [];
  let coordinators = 0;
  const backends = { ...run.backends(), accessMigrationPending: async () => 'the access store is not current', close: async () => {} } as unknown as Backends;
  const { listener, restart } = await serveCatalogueRecovery({ port: 0, error: run.refusal as CatalogueOutOfSync, masterKeyVerifier: MASTER_VERIFIER, backends, env: run.env,
    host: '127.0.0.1', openCoordinator: () => { coordinators += 1; return run.coordinator(); }, warn: (line) => warnings.push(line) });
  assert.equal(restart, undefined);
  assert.equal(coordinators, 0, 'no sign-in was composed');
  assert.match(warnings.join('\n'), /recovery sign-in is off: the access store is not current/u);
  assert.equal((await fetch(`http://127.0.0.1:${listener.port}/auth/v1/config`)).status, 503, 'the health-only listener serves no sign-in');
  // Closing again, as a signal during the hand-off to startup would, closes nothing twice.
  await Promise.all([listener.closeListener(), listener.closeListener()]);
  await Promise.all([listener.close(), listener.close()]);
});

test('the embedded access store says it needs migrating without writing, and is current once opened', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokedex-recovery-'));
  const env = { TOKEDEX_PASSWORD_PEPPER: TEST_PASSWORD_PEPPER };
  const fresh = await createBackendsFromEnv(env, { storePath: join(dir, 'config.json') });
  onTestFinished(() => fresh.close());
  assert.match(await fresh.accessMigrationPending() ?? '', /not current/u, 'no access store yet');
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('access')), [], 'checking created nothing');
  await fresh.openAccess();
  await fresh.close();
  const reopened = await createBackendsFromEnv(env, { storePath: join(dir, 'config.json') });
  onTestFinished(() => reopened.close());
  assert.equal(await reopened.accessMigrationPending(), undefined);
  // Each schema the sign-in opens is checked: one a later release migrated is not current either.
  const accessFile = join(dir, 'access.sqlite');
  for (const namespace of ['access', 'limits', 'alerts']) {
    const db = new DatabaseSync(accessFile);
    db.prepare('INSERT INTO aa_migrations (namespace, name, applied_at) VALUES (?, ?, ?)').run(namespace, 'later-release', '2026-12-05T12:00:00Z');
    db.close();
    assert.match(await reopened.accessMigrationPending() ?? '', new RegExp(`the ${namespace} schema is not the one`, 'u'));
    const undo = new DatabaseSync(accessFile);
    undo.prepare('DELETE FROM aa_migrations WHERE name = ?').run('later-release');
    undo.close();
  }
});

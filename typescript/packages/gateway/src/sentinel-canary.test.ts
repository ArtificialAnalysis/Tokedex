// The sentinel canary: "a known sentinel secret is
// created, every surface is scanned, zero hits — and the build fails otherwise."
//
// This is the cross-cutting leak gate. One real gateway is booted against a
// store whose master key, provider key value and virtual keys are all
// sentinels; every reachable surface is driven; then everything those surfaces
// produced — HTTP responses, headers, startup output, and every file the boot
// wrote — is scanned by substring for those values.
//
// The scan is deliberately dumb. It does not know what a "redaction" is and
// cannot be satisfied by one; it only knows whether the exact secret came back.
// That is what makes it survive refactors that a shape-aware assertion would
// silently stop covering.
//
// TWO WAYS THIS TEST CAN LIE, both of which are guarded below:
//   1. Scanning nothing. If the boot failed, ingest never landed, or the walk
//      found no files, an empty scan is "clean". Every surface therefore has a
//      NON-VACUITY assertion proving it really had content to leak.
//   2. Rotting exceptions. Surfaces that legitimately hold a sentinel today live
//      in KNOWN_EXPOSURES, and each is asserted to STILL leak. When the work
//      that closes one lands, that assertion fails and forces the entry out — so
//      the exception list can only shrink.
//
// The harness lives in `sentinel-canary.fixtures.ts` so later phases can add
// surfaces (KV, D1, Worker logs) without touching this file.

import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COMPILED_EGRESS_PRELOAD,
  EXPECTED_TRACES,
  KNOWN_EXPOSURES,
  CANARY_PASSWORD_PEPPER,
  V2_VERIFIER_ROOT,
  V2_VIRTUAL_KEY,
  V2_VIRTUAL_KEY_SECRET,
  MASTER_KEY,
  PROVIDER_SECRET,
  SENTINELS,
  writeScimProvider,
  USER_MANAGEMENT_REVEAL_ROUTES,
  VIRTUAL_KEY,
  WORKSPACES_REVEAL_ROUTES,
  accessTokenShapes,
  bootGateway,
  describeLeak,
  exerciseUserManagement,
  findSentinels,
  registerRevealedSecret,
  scanFileTree,
  seedSentinelStore,
  seedUserSession,
  startMockUpstream,
  type MockUpstream,
  type ScannedFile,
  type SeededUserSession,
  type UserManagementSurfaces,
  shippedCanaryModels,
} from './sentinel-canary.fixtures.js';

const execFileAsync = promisify(execFile);

// Surfaces whose sentinel hits are registered in KNOWN_EXPOSURES. Anything not
// named here must be clean.
const EXPOSED_PROBES = new Set(KNOWN_EXPOSURES.map((e) => e.surface));

// The compiled canary's child sends a sentinel provider key upstream, so its
// egress preload must fail closed on every client, not only fetch.
describe('sentinel canary: the compiled egress preload', () => {
  it('reaches the provider only through the mock and refuses every other origin', async () => {
    const mock = await startMockUpstream();
    try {
      const script = [
        "import http from 'node:http';",
        "import https from 'node:https';",
        "import net from 'node:net';",
        "import tls from 'node:tls';",
        "import { get as namedGet } from 'node:https';",
        'const undici = await import(process.env.CANARY_UNDICI);',
        'const results = {};',
        // A client that wraps the refusal (undici's fetch) keeps it as the cause.
        'const attempt = async (label, run) => {',
        "  try { await run(); results[label] = 'allowed'; } catch (error) { results[label] = error.cause?.message ?? error.message; }",
        '};',
        "await attempt('fetch', () => fetch('https://example.invalid/'));",
        "await attempt('http.request', () => http.request('http://example.invalid/').end());",
        "await attempt('http.get', () => http.get({ hostname: 'example.invalid', path: '/' }));",
        "await attempt('https.request', () => https.request(new URL('https://example.invalid/')).end());",
        "await attempt('https.get', () => https.get('https://example.invalid/'));",
        "await attempt('named https.get', () => namedGet('https://example.invalid/'));",
        // Node dials the URL's host over an options `host`, and an options
        // `hostname` over the URL's; the guard must judge the host Node dials.
        "await attempt('URL host over options host', () => http.request('http://example.invalid/', { host: 'localhost' }).end());",
        "await attempt('options hostname over URL host', () => http.request('http://127.0.0.1/', { hostname: 'example.invalid' }).end());",
        "await attempt('options host with a port', () => http.request({ host: 'example.invalid:8080', path: '/' }).end());",
        // Beneath the HTTP clients: what spend alerts' own Slack pool and the mail library dial through.
        "await attempt('net.connect', () => net.connect({ host: 'example.invalid', port: 80 }));",
        "await attempt('net.createConnection(port, host)', () => net.createConnection(25, 'example.invalid'));",
        "await attempt('new net.Socket().connect', () => new net.Socket().connect(587, 'example.invalid'));",
        "await attempt('tls.connect', () => tls.connect({ host: 'example.invalid', port: 465 }));",
        "await attempt('tls.connect(port, host)', () => tls.connect(443, 'example.invalid'));",
        "await attempt('undici with its own pool', () => undici.fetch('https://example.invalid/', { method: 'POST', body: '{}', dispatcher: new undici.Agent() }));",
        "results.provider = (await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', body: '{}' })).status;",
        'results.loopback = await new Promise((resolve, reject) => {',
        "  http.get(`${process.env.SENTINEL_CANARY_UPSTREAM}/v1/models`, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject);",
        '});',
        'results.netLoopback = await new Promise((resolve) => {',
        "  const socket = net.connect(Number(new URL(process.env.SENTINEL_CANARY_UPSTREAM).port), '127.0.0.1', () => { socket.destroy(); resolve('connected'); });",
        "  socket.on('error', (error) => resolve(error.message));",
        '});',
        'console.log(JSON.stringify(results));',
        'process.exit(0);',
      ].join('\n');
      // Asynchronous, because the mock upstream answering the child runs here.
      const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', '--import', COMPILED_EGRESS_PRELOAD, '--input-type=module', '-e', script], {
        env: { ...process.env, SENTINEL_CANARY_UPSTREAM: mock.origin, CANARY_UNDICI: import.meta.resolve('undici') },
        timeout: 30_000,
      });
      const results = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
      for (const label of [
        'fetch', 'http.request', 'http.get', 'https.request', 'https.get', 'named https.get',
        'URL host over options host', 'options hostname over URL host', 'options host with a port',
        'net.connect', 'net.createConnection(port, host)', 'new net.Socket().connect', 'tls.connect', 'tls.connect(port, host)', 'undici with its own pool',
      ]) {
        assert.match(String(results[label]), /sentinel canary refused egress to example\.invalid/u, label);
      }
      assert.equal(results['provider'], 200, 'the provider origin reaches the mock upstream');
      assert.equal(results['loopback'], 200, 'loopback stays reachable');
      assert.equal(results['netLoopback'], 'connected', 'a loopback socket stays reachable');
    } finally {
      await mock.close();
    }
  });
});

// One real gateway, booted against the sentinel store.
// Every route that reveals a secret once is registered in the fixtures, and
// the lane drives every one: every token it reveals must appear in exactly its
// own reveal response, and on no other response, output line or file — the
// journal, the access store and telemetry included. Then the whole surface
// sweep runs under the credentials each plane accepts (an inference key on
// `/v1`, a management key and a session on the control and observability
// planes), and a leak report kills a live key. Last, the store the boot
// rewrote is held to its at-rest pairs: no sentinel in it, and in each one's
// place what replaced it.
const REVEALED_ONCE = /^tokedex_(ik|mk|iv|rs)_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49}$/;

describe('sentinel canary: no secret reaches any surface, and each is revealed once', () => {
  // These hooks live INSIDE the describe deliberately. A TOP-LEVEL
  // before()/after() failure is reported by node's runner as a bare `# fail 1`
  // with NO `not ok` line; scoped to the suite, a hook failure is attributed
  // to this suite by name.
  let laneRoot: string;
  let laneHome: string;
  let laneUpstream: MockUpstream;
  let storePath: string;
  let user: SeededUserSession;
  let surfaces: UserManagementSurfaces;
  let laneFiles: ReadonlyArray<ScannedFile>;
  let laneOutput: string;

  beforeAll(async () => {
    laneRoot = await mkdtemp(join(tmpdir(), 'aa-gw-sentinel-canary-um-'));
    laneHome = join(laneRoot, 'home');
    laneUpstream = await startMockUpstream();
    storePath = await seedSentinelStore(laneHome, laneUpstream);
    user = await seedUserSession(laneHome);
    registerRevealedSecret('user_session', 'a person\'s session token (seeded)', user.token, 'the session the lane seeded for the pickup');
    registerRevealedSecret('password_pepper', 'the password pepper', CANARY_PASSWORD_PEPPER.slice(2), 'the pepper the lane hands the gateway');
    // The child must share the minting verifier root; otherwise every live-key
    // probe would fail authentication and make the success-path scan vacuous.
    const gateway = await bootGateway(
      laneHome,
      { TOKEDEX_VERIFIER_ROOT: V2_VERIFIER_ROOT, TOKEDEX_PASSWORD_PEPPER: CANARY_PASSWORD_PEPPER, ...(await writeScimProvider(laneRoot)) },
      laneUpstream,
    );
    try {
      surfaces = await exerciseUserManagement(gateway.baseUrl, user);
    } finally {
      // Stopping flushes observability and closes the journal, so the file scan
      // must happen AFTER the process is down — otherwise it races the writes it
      // is meant to inspect.
      await gateway.stop();
      laneOutput = gateway.output();
    }
    laneFiles = await scanFileTree(laneHome);
  });

  afterAll(async () => {
    await laneUpstream?.close();
    await rm(laneRoot, { recursive: true, force: true });
  });

  it('pushed through SCIM with the provider\'s token, and refused the token as an id before journaling it', () => {
    assert.deepEqual(surfaces.scim, { create: 201, list: 200, 'token as id': 404, 'master key': 401, delete: 204 });
    assert.ok(laneFiles.some((file) => file.text.includes('scim_sync')), 'the pushes were journaled, so the journal was scanned');
  });

  it('drove every registered reveal, and each revealed a token no cache may keep', () => {
    assert.deepEqual(
      [...new Set(surfaces.reveals.map((result) => result.route.pattern))].sort(),
      [...USER_MANAGEMENT_REVEAL_ROUTES, ...WORKSPACES_REVEAL_ROUTES].map((route) => route.pattern).sort(),
      'a registered reveal went undriven',
    );
    for (const result of surfaces.reveals) {
      // A deprovision changes a person rather than creating anything: 200.
      assert.equal(result.status, result.route.pattern.endsWith('/deprovision') ? 200 : 201, `${result.name}: ${result.text.slice(0, 400)}`);
      assert.match(result.token, REVEALED_ONCE, result.name);
      assert.match(result.text, /cache-control: no-store/i, `${result.name} is cacheable`);
    }
  });

  it('refused the malformed Slack channels by field, and kept every alert route from the master key\'s header', () => {
    const status = (name: string) => surfaces.probes.find((probe) => probe.name === name)?.status;
    assert.equal(status('POST /control/v1/alert-channels (Slack url with a query → 400)'), 400);
    assert.equal(status('POST /control/v1/alert-channels (url not on Slack → 400)'), 400);
    assert.equal(status('POST /control/v1/alert-channels (Slack channel)'), 201);
    assert.equal(status('GET /control/v1/alert-channels/:channelId (session)'), 200);
    assert.equal(status('GET /control/v1/alert-channels/:channelId/deliveries (session)'), 200);
    assert.equal(status('GET /control/v1/alert-channels/:channelId (master key → 403)'), 403, 'a bearer credential reads no channel');
    assert.equal(status('PUT /control/v1/alert-slack/app (session)'), 200, 'the Slack app is connected, so its secret is at rest to scan for');
    const started = surfaces.probes.find((probe) => probe.name === 'POST /control/v1/alert-slack/installs (no public URL → 409)');
    assert.equal(started?.status, 409, started?.text.slice(0, 400));
    assert.match(started.text, /"reason":"public_url_unset"/u);
    assert.match(started.text, /"code":"slack_install_unavailable"/u);
    assert.equal(status('POST /control/v1/alert-slack/installs/complete (unknown round trip → 410)'), 410, 'a round trip that never began is expired, whatever it carries');
    assert.equal(status('POST /control/v1/alert-slack/installs/cancel (unknown round trip → 204)'), 204);
  });

  it('tried the channel\'s test where it points, and said only that Slack was unreachable', () => {
    // The child refuses every egress but the mock provider's, Slack's included:
    // the sentinel URL was opened and dialled, and nothing of it came back.
    const tested = surfaces.probes.find((probe) => probe.name === 'POST /control/v1/alert-channels/:channelId/test (session)');
    assert.equal(tested?.status, 200, tested?.text.slice(0, 400));
    assert.match(tested.text, /"recipient":\{"kind":"endpoint"\},"outcome":"failed","error":"unreachable","status":null/u);
    assert.deepEqual(findSentinels(tested.text).map((hit) => hit.id), []);
    assert.match(laneOutput, /a test send to channel ach_[0-9A-HJKMNP-TV-Z]{26} failed: connect/u);
  });

  it('keeps the session token in its own Set-Cookie: never a body, another response, the output or a file', () => {
    const { exchange, token } = surfaces.session;
    assert.equal(exchange.status, 200, exchange.text.slice(0, 400));
    assert.match(token, /^tokedex_ss_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49}$/);
    const [head = '', body = ''] = exchange.text.split('\n\n');
    assert.ok(head.split('\n').some((line) => line.startsWith('set-cookie:') && line.includes(token)), 'the exchange set the cookie');
    assert.equal(body.includes(token), false, 'the exchange body does not carry the token');
    for (const other of [...surfaces.reveals, ...surfaces.probes]) assert.equal(other.text.includes(token), false, `${other.name} disclosed the session token`);
    assert.equal(laneOutput.includes(token), false, 'gateway output holds the session token');
    for (const file of laneFiles) assert.equal(file.text.includes(token), false, `${file.relative} holds the session token`);
    const refused = surfaces.probes.filter((probe) => probe.name.includes('(session token as a bearer'));
    assert.deepEqual(refused.map((probe) => probe.status), [401, 401]);
  });

  it('keeps a person\'s session token out of every response, output line and file', () => {
    assert.match(user.token, /^tokedex_ss_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49}$/);
    assert.equal(surfaces.probes.find((probe) => probe.name === 'GET /control/v1/me (user session)')?.status, 200, 'the seeded session was live, so the scans saw it in use');
    for (const other of [...surfaces.reveals, surfaces.session.exchange, ...surfaces.probes]) assert.equal(other.text.includes(user.token), false, `${other.name} disclosed it`);
    assert.equal(laneOutput.includes(user.token), false, 'gateway output holds it');
    for (const file of laneFiles) assert.equal(file.text.includes(user.token), false, `${file.relative} holds it`);
    assert.deepEqual(surfaces.probes.filter((probe) => probe.name.includes('(user session token as a bearer')).map((probe) => probe.status), [401, 401]);
  });

  it('the revealed tokens really were presented where they authenticate', () => {
    const served = (name: string) => surfaces.probes.find((probe) => probe.name === name)?.status;
    for (const name of ['old', 'rotated']) assert.equal(served(`POST /v1/chat/completions (${name} inference key)`), 200, `${name} inference key`);
    assert.equal(served('POST /v1/chat/completions (playground key)'), 200);
    assert.equal(served('POST /v1/chat/completions (picked-up key)'), 200);
    for (const name of ['old', 'rotated']) assert.equal(served(`GET /control/v1/me (${name} management key)`), 200, `${name} management key`);
    assert.ok(laneUpstream.authHeaders.length > 0, 'no upstream call was made');
  });

  it('swept every surface with the credential its plane accepts, and refused every other', () => {
    const status = (name: string) => {
      const probe = surfaces.sweep.find((entry) => entry.name === name);
      assert.ok(probe !== undefined, `the sweep did not run "${name}"`);
      return probe.status;
    };
    assert.ok(surfaces.sweep.length >= 35, `expected the full sweep, got ${surfaces.sweep.length}`);
    for (const probe of surfaces.sweep) assert.ok(probe.text.length > 0, `probe "${probe.name}" produced no output to scan`);
    assert.equal(status('POST /v1/chat/completions (inference key)'), 200);
    for (const refused of ['master key', 'management key', 'session cookie', 'bad key', 'no auth', 'plaintext virtual key', 'v2 virtual key']) {
      assert.equal(status(`POST /v1/chat/completions (${refused} → 401)`), 401, refused);
    }
    assert.equal(status('GET /v1/models (master key → 401)'), 401, 'the master key is no inference credential');
    assert.equal(status('POST /v1/chat/completions (inference key, model outside scope → 403)'), 403);
    assert.equal(status('POST /v1/chat/completions (inference key, malformed body → 400)'), 400);
    assert.notEqual(status('POST /v1/chat/completions (inference key, upstream rejects the provider key)'), 200);
    assert.ok(laneUpstream.rejectedModels.length > 0, 'the upstream never rejected the provider key, so the key-echo surface went unscanned');
    assert.equal(status('GET /control/status (inference key → 401)'), 401);
    assert.equal(status('GET /observability/v1/traces (inference key → 401)'), 401);
    for (const probe of surfaces.sweep.filter((entry) => / \((management key|session)\)$/.test(entry.name) && !entry.name.startsWith('POST'))) {
      assert.equal(probe.status, 200, `${probe.name}: ${probe.text.slice(0, 300)}`);
    }
    assert.equal(status('GET /observability/v1/usage (missing groupBy → 400)'), 400);
    assert.equal(status('GET /auth/v1/config'), 200);
  });

  it('really recorded telemetry before the sweep read observability', () => {
    // Ingest is async. Without this the traces/usage/sqlite scans would read an
    // empty store and report a clean bill of health for a surface that never
    // held anything.
    assert.ok(surfaces.observedTraces >= EXPECTED_TRACES, `expected at least ${EXPECTED_TRACES} recorded trajectories, saw ${surfaces.observedTraces}`);
    const traces = surfaces.sweep.find((probe) => probe.name === 'GET /observability/v1/traces (management key)');
    assert.ok(traces !== undefined && traces.status === 200 && traces.text.includes('"data":[{'), 'the trace list read back what was recorded');
    const detail = surfaces.sweep.find((probe) => probe.name.startsWith('GET /observability/v1/traces/'));
    assert.ok(detail !== undefined && detail.status === 200, 'the trace-detail surface was never reached');
  });

  it('a leak report killed the live key it named, answered like one that named nothing', () => {
    const [live, unknown] = ['live inference key', 'unknown key'].map((name) => surfaces.probes.find((probe) => probe.name === `POST /v1/keys/report-compromised (${name})`));
    assert.equal(live?.status, 202);
    assert.equal(unknown?.status, 202);
    assert.equal(live.text.slice(live.text.indexOf('\n\n')), unknown.text.slice(unknown.text.indexOf('\n\n')), 'one answer, whatever the report named');
    assert.equal(surfaces.leak.revokedReason, 'compromised');
    assert.equal(surfaces.probes.find((probe) => probe.name === 'POST /v1/chat/completions (reported inference key → 401)')?.status, 401);
    const journal = laneFiles.filter((file) => file.relative.includes('control-active.jsonl')).map((file) => file.text).join('\n');
    assert.ok(journal.includes('"reasonCode":"leak_reported"') && journal.includes(surfaces.leak.keyId), 'the revocation was journaled with the leak reason');
  });

  it('each revealed token appears in exactly its own reveal response', () => {
    // GUARD SHAPE 4 — the one-time reveal: PRESENT IN EXACTLY ONE PLACE.
    // Both halves are load-bearing: an absence-only version passes when
    // nothing was revealed at all.
    for (const result of surfaces.reveals) {
      assert.ok(result.text.includes(result.token), `${result.name} did not carry its token`);
      for (const other of [...surfaces.reveals.filter((entry) => entry !== result), ...surfaces.probes]) {
        assert.equal(other.text.includes(result.token), false, `${other.name} disclosed the token revealed by ${result.name}`);
      }
      assert.equal(laneOutput.includes(result.token), false, `gateway output holds the token revealed by ${result.name}`);
      for (const file of laneFiles) assert.equal(file.text.includes(result.token), false, `${file.relative} holds the token revealed by ${result.name}`);
      for (const header of laneUpstream.authHeaders) assert.equal(header.includes(result.token), false, 'a caller credential was forwarded upstream');
    }
  });

  it('no response, output line or file discloses any other sentinel', () => {
    const own = new Map([...surfaces.reveals.map((result) => [result.name, result.token] as const), [surfaces.session.exchange.name, surfaces.session.token] as const]);
    // Collect EVERY leaking surface before asserting: failing on the first hit
    // hides the rest, which understates the blast radius exactly when it matters.
    const leaks = [...surfaces.reveals, surfaces.session.exchange, ...surfaces.probes]
      .filter((probe) => !EXPOSED_PROBES.has(probe.name))
      .map((probe) => ({ probe, hits: findSentinels(probe.text).filter((hit) => hit.value !== own.get(probe.name)) }))
      .filter(({ hits }) => hits.length > 0);
    assert.equal(leaks.length, 0, leaks.map(({ probe, hits }) => describeLeak(probe.name, hits, probe.text)).join('\n\n'));
    assert.deepEqual(findSentinels(laneOutput).map((hit) => hit.label), []);
    assert.ok(laneFiles.some((file) => file.relative.endsWith('access.sqlite')), 'the access store was written, so it was scanned');
    assert.deepEqual(laneFiles.filter((file) => findSentinels(file.text).length > 0).map((file) => file.relative), []);
    for (const header of laneUpstream.authHeaders) assert.ok(header.includes(PROVIDER_SECRET) && !header.includes(MASTER_KEY), `upstream saw ${header.slice(0, 40)}`);
  });

  it('no output line or file carries an access-token shape, and no response one it did not reveal', () => {
    // By shape, not by value: a session, invite or reset secret the lane
    // never registered is caught as surely as a key it minted.
    assert.deepEqual(accessTokenShapes(laneOutput), [], 'gateway output');
    assert.deepEqual(laneFiles.filter((file) => accessTokenShapes(file.text).length > 0).map((file) => file.relative), []);
    const own = new Map([...surfaces.reveals.map((result) => [result.name, result.token] as const), [surfaces.session.exchange.name, surfaces.session.token] as const]);
    for (const probe of [...surfaces.reveals, surfaces.session.exchange, ...surfaces.probes]) {
      assert.deepEqual(accessTokenShapes(probe.text).filter((shape) => shape !== own.get(probe.name)), [], probe.name);
    }
  });

  it('never forwards a caller credential upstream — only the provider key', () => {
    // A proxy that passed the client's Authorization header through would ship
    // the caller's key (or the master key) to a third party. The upstream must
    // see the provider key and nothing else.
    assert.ok(laneUpstream.authHeaders.length > 0, 'no upstream call was made — this proves nothing');
    for (const header of laneUpstream.authHeaders) {
      assert.ok(header.includes(PROVIDER_SECRET), `upstream call did not carry the provider key: ${header}`);
      for (const [name, value] of [['master key', MASTER_KEY], ['seeded virtual key', VIRTUAL_KEY], ['v2 virtual key', V2_VIRTUAL_KEY], ['session token', surfaces.session.token], ['person\'s session token', user.token]] as const) {
        assert.ok(!header.includes(value), `${name} was forwarded upstream: ${header}`);
      }
    }
  });

  // ── non-vacuity: prove the scan actually had something to find ─────────────

  it('really served the runtime under test, through both upstream paths', () => {
    // Prove the reviewed authority reached both success and failure transports.
    const store = laneFiles.find((f) => f.path === storePath);
    assert.ok(store !== undefined, 'the store file vanished');
    const state = JSON.parse(store.text) as { adminConfiguration?: unknown; compiledAuthoring?: unknown };
    assert.ok(state.adminConfiguration, 'the operator store carries no intent');
    assert.equal(state.compiledAuthoring, undefined);
    const catalogue = laneFiles.find((file) => file.relative.endsWith('catalogue.json'));
    assert.ok(catalogue && JSON.parse(catalogue.text).authoring, 'the catalogue carries no compiled authority');
    const { wireModel: model, failing } = shippedCanaryModels();
    assert.ok(laneUpstream.models.includes(model), `the upstream never served ${model}: ${laneUpstream.models.join(', ')}`);
    assert.ok(laneUpstream.rejectedModels.length > 0, `the upstream never rejected ${failing}, so the key-echo surface went unscanned`);
  });

  it('really wrote the artifacts it claims to have scanned', () => {
    const scanned = laneFiles.filter((f) => f.path !== storePath);
    assert.ok(scanned.length > 0, 'the boot wrote no artifacts beside the store — the file scan proved nothing');
    for (const expected of ['catalogue.json', 'observability.sqlite', 'control-active.jsonl', 'fingerprint.key']) {
      assert.ok(
        scanned.some((f) => f.relative.includes(expected)),
        `expected the boot to write ${expected}; without it that surface went unscanned`
      );
    }
    // A zero-byte sqlite would scan clean while holding nothing.
    const sqlite = scanned.find((f) => f.relative.includes('observability.sqlite'));
    assert.ok(sqlite !== undefined && sqlite.text.length > 0, 'the observability store is empty — nothing was scanned');
  });

  it('the scanner can actually see a v2 token (tripwire)', () => {
    // If `findSentinels` ever stops consulting the runtime sentinels — a
    // refactor, a filter, a rename — every v2 surface assertion silently starts
    // scanning for nothing. This fails loudly in that case.
    const hits = findSentinels(`prefix ${V2_VIRTUAL_KEY} suffix`);
    assert.ok(
      hits.some((s) => s.value === V2_VIRTUAL_KEY),
      'findSentinels must detect a minted v2 token, or the v2 coverage is decorative'
    );
    assert.ok(findSentinels(`x ${V2_VIRTUAL_KEY_SECRET} y`).length > 0, 'and its secret half');
  });

  // ── the store at rest ──────────────────────────────────────────────────────

  it('THE STORE HOLDS NO SENTINEL AT ALL — the exposure is closed, not narrowed', () => {
    // This used to be a "guard the guard" requiring the store to still hold
    // each secret, so a scan that found nothing anywhere would be caught as
    // broken rather than read as a pass. One by one the sentinels left the
    // store — the provider key when it was sealed, the master key when it
    // became a verifier, the plaintext virtual key when keys became
    // verifier-only — and the honest statement is the inverse: NO sentinel is
    // at rest in this file. The vacuous-pass risk moves to the PRESENCE pairs
    // below (envelope, master verifier), each of which
    // proves the value was in play by finding what replaced it.
    const store = laneFiles.find((f) => f.path === storePath);
    assert.ok(store !== undefined, 'the store file vanished');
    const held = findSentinels(store.text).map((hit) => hit.label);
    assert.deepEqual(held, [], `the store still holds: ${held.join(', ')}`);
  });

  it('a plaintext virtual key is REJECTED, and the refusal does not echo it', () => {
    const probe = surfaces.sweep.find((p) => p.name.includes('plaintext virtual key'));
    assert.ok(probe !== undefined, 'the plaintext-key probe did not run');
    assert.equal(probe.status, 401, 'a plaintext virtual key authenticated');
    assert.equal(probe.text.includes(VIRTUAL_KEY), false, 'the 401 echoed the credential it refused');
  });

  it('the master key is at rest ONLY as a one-way verifier', () => {
    // The same PAIR shape the provider key uses, for the same reason: an
    // absence-only assertion is satisfied by a store that never held the
    // credential at all.
    const store = laneFiles.find((f) => f.path === storePath);
    assert.ok(store !== undefined, 'the store file vanished');

    assert.deepEqual(
      findSentinels(store.text).filter((s) => s.value === MASTER_KEY),
      [],
      'the master key is still at rest in the store file — the verifier wiring regressed'
    );

    const server = (JSON.parse(store.text) as { config: { server: { masterKeyVerifier?: string; masterKey?: string } } })
      .config.server;
    assert.equal(server.masterKey, undefined, 'the legacy plaintext masterKey field is back');
    assert.ok(
      (server.masterKeyVerifier ?? '').startsWith('hmac1:'),
      'the store holds neither the master key nor its verifier — the seeding stopped working'
    );

    // …and it is a LIVE credential, not a decorative string: the lane bought
    // its session with it. Anything else would mean this pair is asserting
    // about a key nothing accepts.
    assert.equal(surfaces.session.exchange.status, 200, 'the master key did not authenticate — the verifier check is not exercised');
  });

  it('the provider key is at rest ONLY as a file-KEK envelope', () => {
    // Stated as a PAIR so neither half can go vacuous:
    //   absence — the raw value is not in the store file, in any encoding the
    //             canary's own scanner knows about; and
    //   presence — an envelope for that binding IS, so "absent" cannot be
    //             satisfied by a boot that stored nothing at all.
    const store = laneFiles.find((f) => f.path === storePath);
    assert.ok(store !== undefined, 'the store file vanished');

    assert.deepEqual(
      findSentinels(store.text).filter((s) => s.value === PROVIDER_SECRET),
      [],
      'the provider key is still at rest in the store file — the file-KEK wiring regressed'
    );

    const parsed = JSON.parse(store.text) as { sealedKeys?: Record<string, { ciphertext?: string; kekId?: string }> };
    const sealed = Object.entries(parsed.sealedKeys ?? {});
    assert.ok(sealed.length > 0, 'the store holds neither the provider key nor an envelope — the seeding stopped working');
    const [name, envelope] = sealed[0] as [string, { ciphertext?: string; kekId?: string }];
    assert.ok((envelope.ciphertext ?? '').length > 0, `sealed row "${name}" has no ciphertext`);
    // No cloud account: the OSS canary must never produce a KMS-backed kekId.
    assert.equal((envelope.kekId ?? '').includes('arn:aws:kms:'), false, `sealed row "${name}" names a cloud KMS key`);

    // And the KEK itself lives BESIDE the store, not in it.
    assert.equal(store.text.includes('credential-kek'), false, 'the store file embeds the KEK it is protected by');
  });

  // ── the exception list can only shrink ─────────────────────────────────────

  it('every known exposure still leaks — a closed one must be removed from the list', () => {
    const everything = [
      ...[...surfaces.reveals, surfaces.session.exchange, ...surfaces.probes].map((p) => ({ surface: p.name, text: p.text })),
      ...laneFiles.map((f) => ({ surface: f.path === storePath ? 'store file' : f.relative, text: f.text })),
    ];
    for (const exposure of KNOWN_EXPOSURES) {
      const match = everything.find((e) => e.surface === exposure.surface);
      assert.ok(match !== undefined, `KNOWN_EXPOSURES names "${exposure.surface}", which no probe or artifact produces — the entry is stale`);
      const hits = findSentinels(match.text);
      assert.ok(
        hits.length > 0,
        [
          `"${exposure.surface}" is registered in KNOWN_EXPOSURES but no longer discloses a sentinel.`,
          'That is good news: the exception is obsolete. DELETE the entry from KNOWN_EXPOSURES',
          'in sentinel-canary.fixtures.ts so the surface is gated from now on.',
          `Registered reason: ${exposure.reason}`,
          `Closed by: ${exposure.closedBy}`,
        ].join('\n')
      );
    }
  });
});

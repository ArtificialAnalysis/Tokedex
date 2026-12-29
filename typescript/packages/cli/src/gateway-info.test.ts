import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';

// The slash makes the percent-encoded echo differ from the literal bearer.
const bearer = 'synthetic/gateway-info-bearer';
const savedBearer = 'synthetic/saved-profile-bearer';
const time = '2026-01-01T00:00:00.000Z';
const binPath = new URL('../bin.mjs', import.meta.url).pathname;

// Every raw object carries a field no projection may print.
const raw = <T extends object>(value: T) => ({ ...value, rawOnly: 'synthetic-raw-only' });
const writer = { owned: true, conflict: false, ownerNodeId: 'node-synthetic', ownerReplicaId: 'replica-synthetic', ownerLanguage: 'typescript', lastHeartbeatAt: time };
const journal = { journalId: 'journal-synthetic', generation: 2, retainedFromSequence: 1, retainedToSequence: 9, segments: 1, bytes: 512, oldestEventAgeSeconds: 30 };
const queues = { auditQueueDepth: 0, auditQueueCapacity: 64, operationalQueueDepth: 1, operationalQueueCapacity: 128, droppedOperational: 4 };
const exporter = { id: 'exporter-synthetic', origin: 'https://collector.example.test', state: 'backpressure', lagSeconds: 0.5, queueDepth: 7 };
const controlStatus = raw({ object: 'control_status', apiVersion: 1, mode: 'local-required', local: 'on', mutationReady: true, unsafeOverride: false,
  writer: raw(writer), journal: raw(journal), queues: raw(queues), exporters: [raw(exporter)] });
const retention = { maxAgeSeconds: null, maxBytes: null, maxTraces: null, lastPrunedAt: null };
const ingest = { queueDepth: 0, queueCapacity: 0, droppedEvents: 0, degraded: false, lastErrorAt: null };
const storeStatus = raw({ object: 'observability_status', apiVersion: 'v1', state: 'disabled', enabled: false, configEnabled: true, captureText: false,
  traces: 0, spans: 0, oldestStartedAt: null, newestStartedAt: null, storageBytes: null, retention: raw(retention), ingest: raw(ingest) });
const deploymentGroup = { groupId: 'group-synthetic', clientDialectId: 'dialect-synthetic', publicModelId: 'synthetic-public-model', enabled: true, listed: false };
const modelGroup = { modelGroupId: 'model-group-synthetic', publicModelId: 'synthetic-public-model' };
const gatewayStatus = raw({ deploymentGroups: [raw(deploymentGroup)], modelGroups: [raw(modelGroup)], keyNames: ['SYNTHETIC_BINDING_NAME'] });
const methods = [{ type: 'oidc', id: 'idp-synthetic', displayName: 'Synthetic IdP' }, { type: 'password', breakGlassOnly: true, minLength: 14 },
  { type: 'bearer', accepts: ['master_key'] }];
const authConfig = raw({ object: 'auth_config', methods: methods.map(raw), ssoRequired: true, firstRun: false,
  session: raw({ cookie: true, csrfHeader: 'X-Synthetic-Check' }), tokenPrefixes: raw({ inference: 'tokedex_ik_', management: 'tokedex_mk_' }) });
const assignment = { id: 'asg_synthetic', role: 'member', source: 'invite', providerId: null, expiresAt: null, createdAt: time, changeable: false };
const linked = { id: 'link_synthetic', providerId: 'idp-synthetic', issuerHost: 'idp.example.test', linkedAt: time, status: 'linked' };
const personFields = { id: 'usr_synthetic', displayName: 'Synthetic Person', email: 'person@example.test', emailVerified: true, status: 'active',
  statusChangedAt: null, breakGlass: false, via: 'invite', createdAt: time, manageable: false, signInManageable: false, lastSignInAt: time, lastSignInMethod: 'oidc' };
const person = raw({ ...personFields, object: 'user', createdBy: raw({ kind: 'master_key', id: null }),
  assignments: [raw({ ...assignment, scope: { workspaceId: 'ws_synthetic' } })], identities: [raw(linked)] });
const publicPerson = { ...personFields, createdBy: { kind: 'master_key', id: null }, assignments: [{ ...assignment, workspaceId: 'ws_synthetic' }], identities: [linked] };
const userProfile = raw({ object: 'profile', kind: 'user', user: person, hasPassword: true, mayHoldPassword: false, lastSsoSignInAt: time, stepUpUntil: null });
const identity = { id: 'link_synthetic', providerId: 'idp-synthetic', displayName: 'Synthetic IdP', issuerHost: 'idp.example.test', linkedAt: time, authoritative: false };
const identities = raw({ object: 'list', data: [raw(identity)] });
const noProfile = { id: null, accountsExist: null, breakGlass: null, user: null, localSignInSet: null, localSignInAllowed: null,
  lastSsoSignInAt: null, stepUpUntil: null };

const offWriter = { owned: false, conflict: false, ownerNodeId: null, ownerReplicaId: null, ownerLanguage: null, lastHeartbeatAt: null };
const offJournal = { journalId: null, generation: null, retainedFromSequence: null, retainedToSequence: null, segments: 0, bytes: 0, oldestEventAgeSeconds: null };
const offQueues = { auditQueueDepth: 0, auditQueueCapacity: 0, operationalQueueDepth: 0, operationalQueueCapacity: 0, droppedOperational: 0 };

interface Read { args: string[]; method: string; path: string; reply: Record<string, unknown>; output: Record<string, unknown> }
const reads: Read[] = [
  { args: ['audit', 'status'], method: 'GET', path: '/control/v1/status', reply: controlStatus, output: {
    mode: 'local-required', local: 'on', mutationReady: true, unsafeOverride: false, writer, journal, queues, exporters: [exporter] } },
  { args: ['observability', 'status'], method: 'GET', path: '/observability/v1/status', reply: storeStatus, output: {
    state: 'disabled', enabled: false, configEnabled: true, captureText: false, traces: 0, spans: 0, oldestStartedAt: null, newestStartedAt: null,
    storageBytes: null, retention, ingest } },
  { args: ['config', 'show'], method: 'GET', path: '/control/status', reply: gatewayStatus, output: {
    providers: [deploymentGroup], routers: [modelGroup] } },
  { args: ['auth', 'methods'], method: 'GET', path: '/auth/v1/config', reply: authConfig, output: {
    methods, ssoRequired: true, firstRun: false, session: { browserBound: true, antiForgeryHeader: 'X-Synthetic-Check' },
    issuedPrefixes: { inference: 'tokedex_ik_', management: 'tokedex_mk_' } } },
  { args: ['profile', 'show'], method: 'GET', path: '/control/v1/profile', reply: userProfile, output: {
    ...noProfile, kind: 'user', id: 'usr_synthetic', user: publicPerson, localSignInSet: true, localSignInAllowed: false, lastSsoSignInAt: time } },
  { args: ['profile', 'identities'], method: 'GET', path: '/control/v1/profile/identities', reply: identities, output: { identities: [identity] } },
  // A running store omits configEnabled.
  { args: ['observability', 'status'], method: 'GET', path: '/observability/v1/status',
    reply: (({ configEnabled: _omitted, ...live }) => ({ ...live, state: 'ok', enabled: true }))(storeStatus), output: {
      state: 'ok', enabled: true, configEnabled: null, captureText: false, traces: 0, spans: 0, oldestStartedAt: null, newestStartedAt: null,
      storageBytes: null, retention, ingest } },
  // Journal mode off: no journal is open, so every writer and journal id is null.
  { args: ['audit', 'status'], method: 'GET', path: '/control/v1/status', reply: { ...controlStatus, mode: 'off', local: 'off', mutationReady: false,
    unsafeOverride: true, writer: offWriter, journal: offJournal, queues: offQueues, exporters: [] }, output: {
    mode: 'off', local: 'off', mutationReady: false, unsafeOverride: true, writer: offWriter, journal: offJournal, queues: offQueues, exporters: [] } },
];

interface Seen { method: string | undefined; path: string | undefined; authorization: string | undefined; body: unknown }
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'cli-gateway-info-'));
  const requests: Seen[] = [];
  let reply: unknown = {}; let status = 200;
  const server = createServer((req, res) => void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply));
  })());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  return { directory, origin, requests,
    env: { TOKEDEX_HOST: origin, TOKEDEX_TOKEN: bearer, HOME: directory, XDG_CONFIG_HOME: directory, PATH: process.env.PATH },
    reply: (value: unknown, code = 200) => { reply = value; status = code; requests.length = 0; },
    // A protected local connection profile bound to this server.
    saveProfile: async () => {
      await mkdir(join(directory, 'tokedex'), { mode: 0o700 });
      await writeFile(join(directory, 'tokedex', 'default.json'), JSON.stringify({ version: 1, kind: 'bearer', origin, token: savedBearer }), { mode: 0o600 });
    },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); await rm(directory, { recursive: true, force: true }); } };
}

function bin(args: string[], env: Readonly<Record<string, string | undefined>>) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], { env, stdio: 'pipe' });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); }); child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject); child.on('close', (code) => { resolve({ code: code ?? 1, stdout, stderr }); }); child.stdin.end();
  });
}

// Run the public binary in a fresh process whose filesystem reads below
// `directory` are recorded before any command module loads.
async function observedBin(args: string[], env: Readonly<Record<string, string | undefined>>, directory: string) {
  const traceDirectory = await mkdtemp(join(tmpdir(), 'cli-gateway-info-trace-'));
  const trace = join(traceDirectory, 'trace.json');
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const directory = ${JSON.stringify(directory)};
    const names = ['openSync', 'lstatSync', 'statSync', 'readFileSync', 'readdirSync'];
    const original = Object.fromEntries(names.map((name) => [name, fs[name]]));
    const events = [];
    for (const name of names) fs[name] = (path, ...rest) => {
      if (String(path) === directory || String(path).startsWith(directory + '/')) events.push({ operation: name, path: String(path) });
      return original[name](path, ...rest);
    };
    syncBuiltinESMExports();
    try {
      process.argv = [process.execPath, ${JSON.stringify(binPath)}, ...${JSON.stringify(args)}];
      await import(${JSON.stringify(new URL('../bin.mjs', import.meta.url).href)});
    } finally {
      Object.assign(fs, original); syncBuiltinESMExports();
      fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(events));
    }
  `;
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: 'pipe' });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); }); child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('error', reject); child.on('close', (code) => { resolve({ code: code ?? 1, stdout, stderr }); }); child.stdin.end();
    });
    return { ...result, events: JSON.parse(await readFile(trace, 'utf8')) as { operation: string; path: string }[] };
  } finally { await rm(traceDirectory, { recursive: true, force: true }); }
}

function data(result: { code: number; stdout: string; stderr: string }) {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, '');
  assert.ok(!result.stdout.includes(bearer) && !result.stdout.includes(encodeURIComponent(bearer)));
  return (JSON.parse(result.stdout) as { data: Record<string, unknown> }).data;
}
function refusal(result: { code: number; stdout: string; stderr: string }, code: string, exit: number) {
  assert.equal(result.code, exit, result.stderr); assert.equal(result.stdout, '');
  assert.equal((JSON.parse(result.stderr) as { error: { code: string } }).error.code, code);
}
function deep(levels: number): unknown {
  let value: unknown = 'leaf';
  for (let index = 0; index < levels; index++) value = { nested: value };
  return value;
}



test('config show selects providers and routers, and refuses the gateway selector names', async () => {
  const f = await fixture();
  try {
    f.reply(gatewayStatus);
    assert.deepEqual(data(await bin(['config', 'show', '--json=providers'], f.env)), { providers: [deploymentGroup] });
    assert.deepEqual(data(await bin(['config', 'show', '--json=routers'], f.env)), { routers: [modelGroup] });
    assert.equal(f.requests.length, 2);
    f.reply(gatewayStatus);
    for (const name of ['deploymentGroups', 'modelGroups']) refusal(await bin(['config', 'show', `--json=${name}`], f.env), 'USAGE', 2);
    assert.deepEqual(f.requests, []);
  } finally { await f.close(); }
});

test('profile show projects master and management key principals', async () => {
  const f = await fixture();
  try {
    f.reply({ object: 'profile', kind: 'master', accountsExist: false, breakGlass: true });
    assert.deepEqual(data(await bin(['profile', 'show', '--json'], f.env)), { ...noProfile, kind: 'master', accountsExist: false, breakGlass: true });
    f.reply({ object: 'profile', kind: 'management_key', id: 'mgmt-synthetic' });
    assert.deepEqual(data(await bin(['profile', 'show', '--json'], f.env)), { ...noProfile, kind: 'management_key', id: 'mgmt-synthetic' });
  } finally { await f.close(); }
});

test('auth methods reaches the saved local profile origin without sending its credential, which still masks output', async () => {
  const f = await fixture();
  try {
    await f.saveProfile();
    f.reply({ ...authConfig, methods: [{ type: 'oidc', id: 'idp-synthetic', displayName: encodeURIComponent(savedBearer) }] });
    const env = { HOME: f.directory, XDG_CONFIG_HOME: f.directory, PATH: process.env.PATH };
    const result = await bin(['auth', 'methods', '--json=methods'], env);
    assert.deepEqual(data(result), { methods: [{ type: 'oidc', id: 'idp-synthetic', displayName: '█' }] });
    assert.ok(!result.stdout.includes('saved-profile-bearer'));
    assert.deepEqual(f.requests, [{ method: 'GET', path: '/auth/v1/config', authorization: undefined, body: null }]);
  } finally { await f.close(); }
});

test('auth methods with --host or TOKEDEX_HOST reads no local custody, even unsafe custody', async () => {
  const f = await fixture();
  try {
    await f.saveProfile();
    // A world-writable custody directory refuses any profile read.
    await chmod(join(f.directory, 'tokedex'), 0o777);
    const base = { HOME: f.directory, XDG_CONFIG_HOME: f.directory, PATH: process.env.PATH };
    for (const [args, env] of [[['--host', f.origin], base], [[], { ...base, TOKEDEX_HOST: f.origin }]] as const) {
      f.reply(authConfig);
      const result = await observedBin(['auth', 'methods', ...args, '--json'], env, f.directory);
      assert.deepEqual(data(result), reads.find((read) => read.path === '/auth/v1/config')!.output);
      assert.deepEqual(f.requests, [{ method: 'GET', path: '/auth/v1/config', authorization: undefined, body: null }]);
      assert.deepEqual(result.events, []);
    }
    // Control: without a host the same custody is read and refused, and nothing is sent.
    f.reply(authConfig);
    const control = await observedBin(['auth', 'methods', '--json'], base, f.directory);
    refusal(control, 'PROFILE_UNSAFE', 1);
    assert.ok(control.events.length > 0);
    assert.deepEqual(f.requests, []);
  } finally { await f.close(); }
});

test('auth methods masks echoes of TOKEDEX_TOKEN although it is never sent', async () => {
  const f = await fixture();
  try {
    const env = { HOME: f.directory, XDG_CONFIG_HOME: f.directory, PATH: process.env.PATH, TOKEDEX_TOKEN: bearer };
    const echo = (displayName: string) => ({ ...authConfig, methods: [{ type: 'oidc', id: 'idp-synthetic', displayName }] });
    const clean = (result: { stdout: string; stderr: string }) => {
      for (const form of [bearer, encodeURIComponent(bearer)]) assert.ok(!result.stdout.includes(form) && !result.stderr.includes(form));
    };
    f.reply(echo(encodeURIComponent(bearer)));
    const encoded = await bin(['auth', 'methods', '--host', f.origin, '--json=methods'], env);
    clean(encoded);
    assert.deepEqual(data(encoded), { methods: [{ type: 'oidc', id: 'idp-synthetic', displayName: '█' }] });
    assert.deepEqual(f.requests, [{ method: 'GET', path: '/auth/v1/config', authorization: undefined, body: null }]);
    f.reply(echo(`prefix ${bearer}`));
    const literal = await bin(['auth', 'methods', '--host', f.origin, '--json'], env);
    clean(literal);
    refusal(literal, 'INVALID_RESPONSE', 7);
  } finally { await f.close(); }
});

test('auth methods accepts only the gateway issued token prefixes', async () => {
  const f = await fixture();
  try {
    for (const inference of ['tokedex_unknown_', `${bearer}_`, 'tokedex_ik_extra_']) {
      f.reply({ ...authConfig, tokenPrefixes: { inference, management: 'tokedex_mk_' } });
      const result = await bin(['auth', 'methods', '--json'], f.env);
      refusal(result, 'INVALID_RESPONSE', 7);
      assert.ok(!result.stdout.includes(inference));
    }
  } finally { await f.close(); }
});

test('bearer echoes are masked when encoded and refused when literal', async () => {
  const f = await fixture();
  try {
    const echo = (displayName: string) => ({ object: 'list', data: [{ ...identity, displayName }] });
    f.reply(echo(encodeURIComponent(bearer)));
    assert.deepEqual(data(await bin(['profile', 'identities', '--json'], f.env)), { identities: [{ ...identity, displayName: '█' }] });
    f.reply(echo(`prefix ${bearer}`));
    refusal(await bin(['profile', 'identities', '--json'], f.env), 'INVALID_RESPONSE', 7);
  } finally { await f.close(); }
});

test('a secret-named field only in the raw reply masks its echo in every projection', async () => {
  const f = await fixture();
  const secret = 'synthetic-dropped-secret-value';
  const cases: { args: string[]; reply: Record<string, unknown>; masked: (output: Record<string, unknown>) => unknown }[] = [
    { args: ['audit', 'status'], reply: { ...controlStatus, droppedSecret: secret, exporters: [{ ...exporter, origin: secret }] },
      masked: (output) => (output.exporters as { origin: unknown }[])[0]!.origin },
    { args: ['observability', 'status'], reply: { ...storeStatus, droppedSecret: secret, oldestStartedAt: secret }, masked: (output) => output.oldestStartedAt },
    // The gateway's own keyNames are dropped from output but still protect echoes.
    { args: ['config', 'show'], reply: { ...gatewayStatus, deploymentGroups: [{ ...deploymentGroup, groupId: 'SYNTHETIC_BINDING_NAME' }] },
      masked: (output) => (output.providers as { groupId: unknown }[])[0]!.groupId },
    { args: ['auth', 'methods'], reply: { ...authConfig, droppedSecret: secret, methods: [{ type: 'oidc', id: 'idp-synthetic', displayName: secret }] },
      masked: (output) => (output.methods as { displayName: unknown }[])[0]!.displayName },
    { args: ['profile', 'show'], reply: { ...userProfile, droppedSecret: secret, user: { ...person, displayName: secret } },
      masked: (output) => (output.user as { displayName: unknown }).displayName },
    { args: ['profile', 'identities'], reply: { ...identities, droppedSecret: secret, data: [{ ...identity, issuerHost: secret }] },
      masked: (output) => (output.identities as { issuerHost: unknown }[])[0]!.issuerHost },
  ];
  try {
    for (const entry of cases) {
      f.reply(entry.reply);
      const result = await bin([...entry.args, '--json'], f.env);
      assert.equal(entry.masked(data(result)), '█', entry.args.join(' '));
      assert.ok(!result.stdout.includes(secret) && !result.stdout.includes('SYNTHETIC_BINDING_NAME'), entry.args.join(' '));
    }
  } finally { await f.close(); }
});

test('replies too deep or too large to mask fail closed without values', async () => {
  const f = await fixture();
  try {
    for (const read of reads) {
      f.reply({ ...read.reply, extra: deep(40) });
      refusal(await bin([...read.args, '--json'], f.env), 'OUTPUT_MASK_LIMIT', 7);
    }
    f.reply({ ...controlStatus, extra: Array.from({ length: 110_000 }, () => 0) });
    refusal(await bin(['audit', 'status', '--json'], f.env), 'OUTPUT_MASK_LIMIT', 7);
    f.reply({ enabled: true, extra: deep(40) });
    refusal(await bin(['observability', 'set', '--enabled', 'true', '--json'], f.env), 'CHANGE_APPLIED_RESPONSE_INVALID', 1);
    assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});

test('malformed replies are refused', async () => {
  const f = await fixture();
  const malformed: [string[], unknown][] = [
    [['audit', 'status'], { ...controlStatus, mode: 'synthetic-mode' }],
    [['observability', 'status'], { ...storeStatus, traces: -1 }],
    [['config', 'show'], { ...gatewayStatus, keyNames: [7] }],
    [['auth', 'methods'], { ...authConfig, methods: [{ type: 'synthetic-method' }] }],
    [['profile', 'show'], { ...userProfile, kind: 'synthetic-kind' }],
    [['profile', 'show'], { ...userProfile, user: { ...person, object: 'invite' } }],
    [['profile', 'identities'], { object: 'list', data: {} }],
  ];
  try {
    for (const [args, reply] of malformed) {
      f.reply(reply);
      refusal(await bin([...args, '--json'], f.env), 'INVALID_RESPONSE', 7);
    }
    f.reply({ enabled: true });
    refusal(await bin(['observability', 'set', '--enabled', 'false', '--json'], f.env), 'CHANGE_APPLIED_RESPONSE_INVALID', 1);
  } finally { await f.close(); }
});

test('observability set sends exactly its switch; dry-run sends nothing and reads no local custody', async () => {
  const f = await fixture();
  try {
    f.reply({ enabled: false });
    assert.deepEqual(data(await bin(['observability', 'set', '--enabled', 'false', '--json'], f.env)), { enabled: false, preview: null });
    assert.deepEqual(f.requests, [{ method: 'PUT', path: '/control/observability', authorization: `Bearer ${bearer}`, body: { enabled: false } }]);
    await f.saveProfile();
    f.reply({ enabled: true });
    const env = { HOME: f.directory, XDG_CONFIG_HOME: f.directory, PATH: process.env.PATH };
    const result = await observedBin(['observability', 'set', '--enabled', 'true', '--dry-run', '--host', f.origin, '--json'], env, f.directory);
    const preview = data(result).preview as Record<string, unknown>;
    assert.deepEqual({ applied: preview.applied, request: preview.request },
      { applied: false, request: { action: 'set-observability', enabled: true, profile: 'default', origin: f.origin } });
    assert.deepEqual(f.requests, []);
    assert.deepEqual(result.events, []);
    // Control: the same write without --dry-run is traced reading the saved profile it sends.
    const applied = await observedBin(['observability', 'set', '--enabled', 'true', '--host', f.origin, '--json'], env, f.directory);
    assert.deepEqual(data(applied), { enabled: true, preview: null });
    assert.ok(applied.events.some((event) => event.path.endsWith('default.json')));
    assert.deepEqual(f.requests, [{ method: 'PUT', path: '/control/observability', authorization: `Bearer ${savedBearer}`, body: { enabled: true } }]);
  } finally { await f.close(); }
});

test('observability set refuses before sending when its own request cannot be masked', async () => {
  const f = await fixture();
  try {
    f.reply({ enabled: true });
    // A one-character bearer matches the masker's own context names, a limit known before anything is sent.
    const result = await bin(['observability', 'set', '--enabled', 'true', '--profile', 'zz9', '--json'], { ...f.env, TOKEDEX_TOKEN: 'e' });
    refusal(result, 'OUTPUT_MASK_LIMIT', 7);
    assert.match((JSON.parse(result.stderr) as { error: { hint: string } }).error.hint, /nothing was sent/u);
    assert.deepEqual(f.requests, []);
  } finally { await f.close(); }
});

test('session-only profile commands refuse before any read or request, dry-run included', async () => {
  const f = await fixture();
  try {
    await f.saveProfile();
    for (const action of ['create', 'edit', 'password']) for (const extra of [[], ['--dry-run']]) {
      const result = await observedBin(['profile', action, ...extra, '--json'], f.env, f.directory);
      refusal(result, 'SESSION_REQUIRED', 7);
      assert.deepEqual(result.events, [], action);
    }
    assert.deepEqual(f.requests, []);
  } finally { await f.close(); }
});

test('gateway refusals keep the shared HTTP error mapping', async () => {
  const f = await fixture();
  try {
    for (const [status, code, exit] of [[403, 'FORBIDDEN', 4], [401, 'AUTHENTICATION_FAILED', 3], [404, 'NOT_FOUND', 5]] as const) {
      f.reply({ error: { code: 'permission_denied', message: bearer } }, status);
      refusal(await bin(['profile', 'identities', '--json'], f.env), code, exit);
    }
    // The public route keeps the code and exit but never blames a credential it did not send.
    for (const [status, code, exit] of [[401, 'AUTHENTICATION_FAILED', 3], [403, 'FORBIDDEN', 4]] as const) {
      f.reply({ error: { code: 'permission_denied' } }, status);
      const result = await bin(['auth', 'methods', '--json'], f.env);
      refusal(result, code, exit);
      const error = (JSON.parse(result.stderr) as { error: { hint: string; fix: string } }).error;
      assert.doesNotMatch(`${error.hint} ${error.fix}`, /bearer|authorized credential/iu);
      assert.match(error.fix, /No credential was sent/u);
    }
  } finally { await f.close(); }
});

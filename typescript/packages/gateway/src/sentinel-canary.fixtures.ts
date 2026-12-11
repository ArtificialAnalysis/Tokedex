// The sentinel-canary harness.
//
// WHAT THIS IS. One place that boots a REAL gateway whose every secret-bearing
// field carries a distinctive sentinel value, drives every surface that could
// leak one, and hands back everything those surfaces produced as scannable text.
// `sentinel-canary.test.ts` is the assertion half; this is the machinery, kept
// separate because the delivery plan's cross-cutting guardrail is "every phase
// adds surfaces to the scan" — new phases extend `surfaceProbes` and the file
// walk here, and the CI gate picks them up without touching the test.
//
// `.fixtures.ts` is excluded from the package build (see tsconfig `exclude`), so
// none of this ships in dist.
//
// WHY A HARNESS AND NOT JUST MORE UNIT TESTS. A unit test proves one formatter
// or one DTO is secret-free. It cannot prove the SHIPPED, ASSEMBLED system is:
// the leak that matters is the one in the surface nobody thought to unit-test.
// So this boots the actual CLI as a child process and scans by substring — a
// dumb, total check that cannot be fooled by a refactor.
//
// NO EGRESS. The provider key is a sentinel, so a request that reached a real
// upstream would ship it off-box. Every model entry points at a local mock
// upstream instead; nothing leaves the machine.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { createInMemorySpendAlertStore, createInMemorySpendStore } from '@tokedex/ports';
import { createHttpGuards } from './access/identity/http-guards.js';
import { parseTrustedProxies } from './access/identity/client-address.js';
import { createSessionManager, type IssuedSession } from './access/identity/sessions.js';
import { bootAccessAuthority, startAccessRuntime } from './access/runtime.js';
import { accessStorePath } from './access/store/path.js';
import { openSqliteAccessStore } from './access/store/sqlite-access-store.js';
import { ACCESS_TOKEN_SCANNER_PATTERN, mintAccessToken } from './auth/access-token.js';
import { computeMasterKeyVerifier } from './auth/master-key.js';
import { mintVirtualKey } from './auth/virtual-key-verifier.js';
import { VERIFIER_ROOT_ENV } from './auth/verifier-root.js';
import { parseToken } from './auth/virtual-key-token.js';
import { createTestFileStore } from './config/file-store.fixtures.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { initializeAdminState } from './compiled/admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority, type InstalledCompiledGatewayAuthority } from './compiled/installed-authority.js';
import { CANARY_PROVIDER_ORIGIN } from './sentinel-canary-origin.fixtures.js';
import { servesOwnId } from './compiled/served-groups.fixtures.js';
import { SUPER_ROLE } from './access/workspaces/index.js';

const CLI_ENTRY = fileURLToPath(new URL('./cli.ts', import.meta.url));
export const COMPILED_EGRESS_PRELOAD = fileURLToPath(new URL('./sentinel-canary-egress.fixtures.ts', import.meta.url));

// The OpenAI wires the mock upstream answers: a Chat Group may be served through its model's Responses deployment.
const MOCK_UPSTREAM_DIALECTS: ReadonlySet<string> = new Set(['openai.chat-completions', 'openai.responses']);

/**
 * Two models the child gateway serves on Chat Completions, whose every deployment speaks an
 * OpenAI wire the mock upstream answers at the origin the egress preload redirects, under one upstream id per Group.
 * Public selectors and mock wire ids are separate, derived from the shipped authority the child CLI runs.
 */
export function canaryModels(installed: InstalledCompiledGatewayAuthority = createInstalledCompiledGatewayAuthority()): { readonly model: string; readonly failing: string; readonly wireModel: string; readonly failingWireModel: string } {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const matches = [...new Set(compiled.deploymentGroups.filter((group) => servesOwnId(group, 'openai.chat-completions')
    && group.deploymentIds.every((id) => {
      const deployment = deployments.get(id);
      return deployment !== undefined && deployment.providerApiOrigin === CANARY_PROVIDER_ORIGIN
        && deployment.upstreamModelId === deployments.get(group.deploymentIds[0]!)?.upstreamModelId
        && deployment.operations.every((operation) => MOCK_UPSTREAM_DIALECTS.has(operation.providerDialectId));
    })).map((group) => group.publicModelId))].sort();
  if (matches.length < 2) throw new Error(`the catalogue has ${matches.length} models the canary's mock upstream can serve; it needs two`);
  const upstream = (model: string) => deployments.get(compiled.deploymentGroups.find((group) => group.publicModelId === model && servesOwnId(group, 'openai.chat-completions'))!.deploymentIds[0]!)!.upstreamModelId;
  return { model: matches[0]!, failing: matches[1]!, wireModel: upstream(matches[0]!), failingWireModel: upstream(matches[1]!) };
}

let shipped: ReturnType<typeof canaryModels> | undefined;

/** The canary's models on the shipped authority, selected on first use so a module that never runs the canary can't fail on them. */
export function shippedCanaryModels(): ReturnType<typeof canaryModels> {
  shipped ??= canaryModels();
  return shipped;
}

// ── synthetic canary credentials ──────────────────────────────────────────

export interface Sentinel {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly role: string;
}

export interface KnownExposure {
  readonly surface: string;
  readonly languages: ReadonlyArray<string>;
  readonly reason: string;
  readonly closedBy: string;
}

export const SENTINELS: ReadonlyArray<Sentinel> = [
  {
    id: 'master_key',
    label: 'master key',
    value: 'SENTINEL-MASTER-3f9a2c7e',
    role: 'The control-plane admin credential; the store holds its one-way server.masterKeyVerifier rather than the bearer value.',
  },
  {
    id: 'provider_secret',
    label: 'provider key value',
    value: 'SENTINEL-PROVIDER-7b1e4d05',
    role: 'The upstream provider API key used by the mock upstream; stored provider credentials are sealed envelopes.',
  },
  {
    id: 'virtual_key_seeded',
    label: 'seeded API key',
    value: 'SENTINEL-VIRTUAL-5c8f6a19',
    role: 'A legacy plaintext API key seeded in the store; conversion must revoke it and retain a reissue-required tombstone.',
  },
  {
    id: 'virtual_key_created',
    label: 'API key REFUSED by the control plane',
    value: 'SENTINEL-CREATED-2d7b9e34',
    role: 'A caller-supplied API-key value refused by the control plane. Its rejection must not echo it into responses, journals, logs or events. Server-minted token probes register their revealed tokens as runtime sentinels.',
  },
  {
    id: 'scim_token',
    label: 'SCIM bearer token',
    value: 'SENTINEL-SCIM-6d0f3b8a-4c2e9a7151d3e8b06f4a2c9d',
    role: 'An identity provider\'s SCIM token, read from the environment and kept only as a digest. Also sent as a resource id, which must be refused before anything journals it.',
  },
  {
    id: 'oidc_client_secret',
    label: 'OIDC client secret',
    value: 'SENTINEL-OIDC-CLIENT-1a9e5c3f',
    role: 'The SCIM provider\'s client secret, read from the environment.',
  },
];

/** Each reviewed exception names the surface, the reason, and the work that closes it. */
export const KNOWN_EXPOSURES: ReadonlyArray<KnownExposure> = [];

function sentinelValue(id: string): string {
  const found = SENTINELS.find((s) => s.id === id);
  if (found === undefined) throw new Error(`The canary fixtures are missing the "${id}" sentinel`);
  return found.value;
}

export const MASTER_KEY = sentinelValue('master_key');
export const PROVIDER_SECRET = sentinelValue('provider_secret');
export const VIRTUAL_KEY = sentinelValue('virtual_key_seeded');
export const SCIM_TOKEN = sentinelValue('scim_token');

/**
 * An OIDC provider that provisions over SCIM, written outside the lane's home so
 * the file scan never reads it, and the environment that names its secrets.
 */
export async function writeScimProvider(dir: string): Promise<Readonly<Record<string, string>>> {
  const file = join(dir, 'oidc-providers.json');
  await writeFile(file, JSON.stringify({
    providers: [{
      id: 'canary', displayName: 'Canary', issuer: 'http://127.0.0.1:9/canary', clientId: 'canary', clientSecretEnv: 'TOKEDEX_OIDC_CANARY_SECRET',
      allowInsecureHttp: true, allowedEmailDomains: ['canary.test'], scim: { tokenEnv: 'TOKEDEX_OIDC_CANARY_SCIM', linkClaim: 'sub' },
    }],
  }));
  return { TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_CANARY_SECRET: sentinelValue('oidc_client_secret'), TOKEDEX_OIDC_CANARY_SCIM: SCIM_TOKEN };
}

// ── the verifier-backed virtual key ─────────────────────────────────────────────
// The static sentinels are fixed strings. A v2 token cannot be:
// it is minted, so its value is random per run. That is not a reason to leave
// the new format outside the gate — it is a reason for the gate to learn about
// values discovered at runtime. Without this, the canary would keep proving a
// property about the credential format we are REPLACING.
//
// The root is pinned so the fixture and the child gateway agree on it: the
// fixture computes the verifier, the child checks it, and they must share a
// root or every v2 request 401s and the coverage is vacuous.
export const V2_VERIFIER_ROOT = 'f'.repeat(64);
/**
 * The lane's password pepper, handed to the child like the root: the
 * suite's poisoned root directory is where the pepper file would otherwise
 * go, and a pepper must never be made where the test cannot see it. The lane
 * registers it as a secret, so no surface may echo it.
 */
export const CANARY_PASSWORD_PEPPER = '1:' + '9'.repeat(64);
// The root is PASSED, not installed. This used to swap
// `process.env[VERIFIER_ROOT_ENV]`, reset the memo, mint, and swap back — a
// mutation of global state at module-import time, in a file every canary case
// imports. `mintVirtualKey` takes the env it mints under, so the swap has nothing
// left to do.
const minted = mintVirtualKey(undefined, { [VERIFIER_ROOT_ENV]: V2_VERIFIER_ROOT });
/** The full bearer token — shown once at mint, and never legitimately again. */
export const V2_VIRTUAL_KEY = minted.token;
/** Its secret half, scanned separately: a partial disclosure is still a disclosure. */
// PARSED, not hand-split. The secret is base64url and its alphabet includes `_`, so
// `lastIndexOf('_')` yields the tail after the LAST underscore — a 1-2 character string
// for ~3% of minted tokens. The canary SCANS surfaces for this value, so a short one
// makes it report a disclosure that did not happen. A false alarm in a security canary
// is how a real one stops being believed.
export const V2_VIRTUAL_KEY_SECRET = parseToken(minted.token)?.secret ?? '';

/**
 * Sentinels discovered at runtime rather than read from the spec. Scanned by
 * `findSentinels` exactly like the fixed ones, so every existing surface check
 * covers them without each call site having to remember.
 */
const RUNTIME_SENTINELS: Sentinel[] = [
  {
    id: 'virtual_key_v2_token',
    label: 'v2 virtual key (minted)',
    value: V2_VIRTUAL_KEY,
    role: 'a server-minted bearer token, shown once at mint and never legitimately again',
  },
  {
    id: 'virtual_key_v2_secret',
    label: 'v2 virtual key — secret half',
    value: V2_VIRTUAL_KEY_SECRET,
    role: 'the secret half alone; a partial disclosure is still a disclosure',
  },
];

const BOOT_TIMEOUT_MS = 30_000;
// Keep listening after the last request so whatever the runtime writes on the
// way out — a flushed observability batch, a journal line, a late warning — is
// captured rather than raced past.
const DRAIN_MS = 1_000;

// ── mock upstream ────────────────────────────────────────────────────────────

export interface MockUpstream {
  readonly url: string;
  readonly origin: string;
  /** Every Authorization header the gateway presented, for egress assertions. */
  readonly authHeaders: ReadonlyArray<string>;
  /** The upstream model of every request, and of every one it rejected. */
  readonly models: ReadonlyArray<string>;
  readonly rejectedModels: ReadonlyArray<string>;
  /**
   * Make the next request fail like a provider rejecting the key. THE classic
   * BYOK leak is an upstream 401 whose body — which quotes the offending
   * credential — gets bubbled into the gateway's own error response or logged
   * verbatim. `failing-model` routes here.
   */
  close(): Promise<void>;
}

/** Model name whose route points at the failing upstream path. */

/**
 * A local stand-in for the provider API. `/v1/chat/completions` and `/v1/responses`
 * return a minimal OpenAI-shaped completion so the data-plane path runs end to end (and
 * writes an observability row); `/fail/v1/chat/completions` rejects the way a
 * provider rejects a bad key — including the presented key in its error body,
 * which is what real providers do and exactly the string that must not survive
 * into the gateway's own error surface.
 *
 * Nothing leaves the machine either way.
 */
export async function startMockUpstream(): Promise<MockUpstream> {
  // Selected before the listener opens, so a missing role refuses this awaited call rather than a request callback.
  const { failingWireModel } = shippedCanaryModels();
  const authHeaders: string[] = [];
  const models: string[] = [];
  const rejectedModels: string[] = [];
  const server: Server = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (typeof auth === 'string') authHeaders.push(auth);
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      const model = String((JSON.parse(body || '{}') as { model?: unknown }).model);
      models.push(model);
      // Sealed provider routes identify the failure scenario by native model id.
      const rejected = model === failingWireModel;
      if (rejected) {
        rejectedModels.push(model);
        // A hostile-but-realistic provider error: it echoes the API key it
        // rejected. If the gateway passes the upstream body through, or logs it,
        // the sentinel provider key surfaces — and the canary catches it.
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `Incorrect API key provided: ${auth ?? 'none'}. You can find your API key at https://example.invalid/keys.`,
              type: 'invalid_request_error',
              code: 'invalid_api_key',
            },
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(new URL(req.url ?? '/', 'http://127.0.0.1').pathname.endsWith('/responses')
          ? {
            id: 'resp_canary',
            object: 'response',
            created_at: 0,
            status: 'completed',
            model,
            output: [{
              type: 'message', id: 'msg_canary', role: 'assistant', status: 'completed',
              content: [{ type: 'output_text', text: 'canary ok', annotations: [] }],
            }],
            usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
          }
          : {
            id: 'chatcmpl-canary',
            object: 'chat.completion',
            created: 0,
            model: 'gpt-4o-mini',
            choices: [{ index: 0, message: { role: 'assistant', content: 'canary ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    origin: `http://127.0.0.1:${port}`,
    authHeaders,
    models,
    rejectedModels,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

// ── store seeding ────────────────────────────────────────────────────────────

/** A store whose every secret-bearing field carries a sentinel. */
export async function seedSentinelStore(home: string, upstream: MockUpstream): Promise<string> {
  const dir = join(home, '.tokedex');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'config.json');
  const rootEnv = { [VERIFIER_ROOT_ENV]: V2_VERIFIER_ROOT };
  const installed = createInstalledCompiledGatewayAuthority();
  // Port 0 → an ephemeral port, so concurrent tests never collide. Minted
  // under the SAME root the child boots with — a master verifier computed
  // under the suite's default root would 401 every master probe and leave the
  // whole canary vacuously green.
  await createTestFileStore(path, rootEnv, installed).write(initializeAdminState({
    config: {
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, rootEnv) },
    },
  }, installed));
  // The provider key arrives the way an operator sets one: on stdin, sealed
  // by the gateway, so the lane never writes it to a file of its own.
  const set = spawnSync(process.execPath, ['--import', 'tsx', CLI_ENTRY, 'keys', 'set', '--name', 'OPENAI_API_KEY', '--value-stdin'], {
    env: {
      ...process.env, HOME: home, USERPROFILE: home,
      TOKEDEX_DATABASE_URL: undefined, TOKEDEX_REDIS_URL: undefined,
      [VERIFIER_ROOT_ENV]: V2_VERIFIER_ROOT, SENTINEL_CANARY_UPSTREAM: upstream.origin,
    },
    input: PROVIDER_SECRET,
    encoding: 'utf8',
  });
  assert.equal(set.status, 0, `keys set failed: ${set.stderr}`);
  assert.deepEqual(findSentinels(`${set.stdout}\n${set.stderr}`), [], 'setting the provider key must not disclose a sentinel');
  return path;
}

// ── boot ─────────────────────────────────────────────────────────────────────

export interface RunningGateway {
  readonly baseUrl: string;
  /** stdout + stderr captured so far, as one scannable string. */
  output(): string;
  stop(): Promise<void>;
}

/**
 * Boot the real CLI in `home` and resolve once it reports its listening address.
 * Rejects if it exits early or never gets there — a canary that scanned empty
 * output would "pass" while proving nothing.
 */
export function bootGateway(
  home: string,
  extraEnv: Readonly<Record<string, string>> = {},
  compiledUpstream?: MockUpstream,
): Promise<RunningGateway> {
  return new Promise((resolve, reject) => {
    // HOME is the whole isolation story: `defaultStorePath()` is
    // `homedir()/.tokedex`, so the store, the control-event journal, the
    // shared fingerprint key and the observability sqlite all land in the temp
    // dir. A test must never touch the real `~/.tokedex`.
    const egress = compiledUpstream === undefined ? [] : ['--import', COMPILED_EGRESS_PRELOAD];
    const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', ...egress, CLI_ENTRY], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ...(compiledUpstream === undefined ? {} : { SENTINEL_CANARY_UPSTREAM: compiledUpstream.origin }),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const output = (): string => `${stdout}\n${stderr}`;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      child.kill('SIGKILL');
      reject(err);
    };

    const deadline = setTimeout(() => {
      fail(new Error(`gateway printed no listening banner within ${BOOT_TIMEOUT_MS}ms.\n${output()}`));
    }, BOOT_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (match !== null && !settled) {
        settled = true;
        clearTimeout(deadline);
        const baseUrl = match[1]!;
        // Readiness, and a correction to what this comment used
        // to claim.
        //
        // The Python canary had a real defect: its CLI printed the banner and
        // THEN called the blocking serve, so the banner led the socket and a
        // probe could beat the bind under load. The note here previously said
        // "Both gateway CLIs" do that. TYPESCRIPT DOES NOT, and it is worth
        // being exact rather than symmetrical: both TS boot paths resolve
        // INSIDE the listen callback and print afterwards —
        // `cli.ts` for declarative mode and `runtime/standalone.ts` for store
        // mode — so by the time this regex matches, the socket is accepting.
        //
        // The wait is kept anyway, and is now AWAITED rather than fired and
        // forgotten. It cost nothing to keep (it returns on the first probe)
        // and it converts an assumption into an enforced precondition: if the
        // banner ever leads the bind again — a reordered await, a new boot
        // path — this fails loudly and specifically instead of handing the
        // canary a URL that nothing is listening on. An un-awaited readiness
        // check is the shape this wave keeps finding: something that reads as a
        // guarantee while sitting off the path it appears to guard.
        const started: RunningGateway = {
          baseUrl,
          output,
          stop: async () => {
            child.kill('SIGTERM');
            // The runtime flushes observability on SIGTERM; give it a window to
            // write, then make sure a wedged flush can't hold the suite open.
            await new Promise<void>((done) => {
              const hard = setTimeout(() => {
                child.kill('SIGKILL');
                done();
              }, 3_000);
              child.on('exit', () => {
                clearTimeout(hard);
                done();
              });
            });
            await new Promise<void>((done) => setTimeout(done, DRAIN_MS));
          },
        };
        // Resolve ONLY once the socket accepts. `fail()` on rejection so a
        // banner that never becomes a listening socket surfaces as that
        // specific error, not as a downstream probe's connection refused.
        void waitForAccept(baseUrl, child).then(() => resolve(started), fail);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    child.on('exit', (code, signal) => {
      if (settled) return;
      fail(new Error(`gateway exited early (code=${String(code)} signal=${String(signal)}).\n${output()}`));
    });
  });
}

/**
 * Poll an actual TCP connect until the child ACCEPTS, or the deadline passes.
 *
 * Distinct, loud failure if the banner appeared but nothing ever accepted — the
 * pathological case must be noisy, because a harness that silently gives up is
 * how this class stays invisible.
 */
async function waitForAccept(baseUrl: string, child: ChildProcess, timeoutMs = 30_000): Promise<boolean> {
  const port = Number(new URL(baseUrl).port);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`gateway exited before it accepted a connection on ${baseUrl}`);
    }
    const ok = await new Promise<boolean>((done) => {
      const socket: Socket = connect({ port, host: '127.0.0.1' });
      const finish = (value: boolean): void => {
        socket.destroy();
        done(value);
      };
      socket.setTimeout(1_000, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
    if (ok) return true;
    await new Promise<void>((done) => setTimeout(done, 50));
  }
  throw new Error(
    `gateway printed its banner but never accepted a connection on ${baseUrl} within ${timeoutMs}ms ` +
      `— the banner is not a readiness signal`
  );
}

// ── surface probes ───────────────────────────────────────────────────────────

export interface ProbeResult {
  readonly name: string;
  readonly status: number;
  /** Status line + headers + body — a response leaks through any of the three. */
  readonly text: string;
}

/**
 * The credentials a sweep is minted at runtime: a `tokedex_ik_` inference key, an
 * `tokedex_mk_` management key, and a signed-in page's headers (its session
 * cookie, CSRF token and origin). The master key is refused on `/v1`, so the
 * data plane is driven by the inference key and the control and
 * observability planes by the management key and the session.
 */
export interface ProbeCredentials {
  readonly inference?: string;
  readonly management?: string;
  readonly session?: Readonly<Record<string, string>>;
}

type ProbeAuth = 'master' | 'virtual' | 'virtual_v2' | 'inference_v2' | 'management' | 'session' | 'bad' | 'none';

interface Probe {
  readonly name: string;
  readonly path: string;
  readonly method?: string;
  readonly auth?: ProbeAuth;
  readonly body?: unknown;
  /**
   * Block until the data-plane traffic above has actually landed in the store
   * before running this probe. Ingest is asynchronous (~500ms), so without this
   * the observability probes read an EMPTY store and "pass" while scanning
   * nothing — the exact vacuous green a canary must never report.
   */
  readonly awaitTelemetry?: boolean;
}

/**
 * Every reachable surface a secret could ride out on, each driven by the
 * credential its plane accepts, and every other credential presented where it
 * is refused: the master key and a management key on `/v1`, an inference key
 * on the control plane. Ordered so the calls that record telemetry run before
 * the reads that should reflect them.
 *
 * Error paths are first-class here: a handler that interpolates the presented
 * credential into its message is a classic leak, and it only shows up when the
 * request is REJECTED.
 */
function surfaceProbes(): ReadonlyArray<Probe> {
  const { model, failing } = shippedCanaryModels();
  const chat = (content: string, chosen: string = model) => ({ model: chosen, messages: [{ role: 'user', content }] });
  return [
    // --- data plane: an inference key and the projected legacy key serve; nothing else does
    { name: 'POST /v1/chat/completions (inference key)', path: '/v1/chat/completions', method: 'POST', auth: 'inference_v2', body: chat('canary') },
    { name: 'POST /v1/chat/completions (v2 virtual key → 401)', path: '/v1/chat/completions', method: 'POST', auth: 'virtual_v2', body: chat('canary') },
    { name: 'POST /v1/chat/completions (master key → 401)', path: '/v1/chat/completions', method: 'POST', auth: 'master', body: chat('canary') },
    { name: 'POST /v1/chat/completions (management key → 401)', path: '/v1/chat/completions', method: 'POST', auth: 'management', body: chat('canary') },
    { name: 'POST /v1/chat/completions (session cookie → 401)', path: '/v1/chat/completions', method: 'POST', auth: 'session', body: chat('canary') },
    { name: 'POST /v1/chat/completions (bad key → 401)', path: '/v1/chat/completions', method: 'POST', auth: 'bad', body: chat('canary') },
    { name: 'POST /v1/chat/completions (no auth → 401)', path: '/v1/chat/completions', method: 'POST', auth: 'none', body: chat('canary') },
    { name: 'POST /v1/chat/completions (inference key, model outside scope → 403)', path: '/v1/chat/completions', method: 'POST', auth: 'inference_v2', body: chat('canary', 'no-such-model') },
    { name: 'POST /v1/chat/completions (inference key, malformed body → 400)', path: '/v1/chat/completions', method: 'POST', auth: 'inference_v2', body: { model } },
    // The upstream rejects the provider key and quotes it back: the gateway must
    // not pass that through, and must not log it.
    { name: 'POST /v1/chat/completions (inference key, upstream rejects the provider key)', path: '/v1/chat/completions', method: 'POST', auth: 'inference_v2', body: chat('canary', failing) },
    { name: 'GET /v1/models (inference key)', path: '/v1/models', auth: 'inference_v2' },
    { name: 'GET /v1/models (master key → 401)', path: '/v1/models', auth: 'master' },
    // The spec's plaintext virtual-key sentinel, which no store holds. It must
    // 401, and the 401 must not echo it.
    { name: 'POST /v1/chat/completions (plaintext virtual key → 401)', path: '/v1/chat/completions', method: 'POST', auth: 'virtual', body: chat('canary') },
    // --- control plane, through the single gate
    { name: 'GET /control/status (management key)', path: '/control/status', auth: 'management' },
    { name: 'GET /control/compiled/addresses (management key)', path: '/control/compiled/addresses', auth: 'management' },
    { name: 'GET /control/keys (management key)', path: '/control/keys', auth: 'management' },
    { name: 'GET /control/status (bad key → 401)', path: '/control/status', auth: 'bad' },
    { name: 'GET /control/status (inference key → 401)', path: '/control/status', auth: 'inference_v2' },
    { name: 'GET /control/v1/events (management key)', path: '/control/v1/events', auth: 'management' },
    { name: 'GET /control/v1/status (management key)', path: '/control/v1/status', auth: 'management' },
    { name: 'GET /control/v1/me (management key)', path: '/control/v1/me', auth: 'management' },
    { name: 'GET /control/v1/features (session)', path: '/control/v1/features', auth: 'session' },
    { name: 'GET /control/v1/permissions (session)', path: '/control/v1/permissions', auth: 'session' },
    { name: 'GET /control/v1/catalogue/models (management key)', path: '/control/v1/catalogue/models', auth: 'management' },
    { name: 'GET /control/v1/inference-keys (session)', path: '/control/v1/inference-keys', auth: 'session' },
    { name: 'GET /control/v1/management-keys (management key)', path: '/control/v1/management-keys', auth: 'management' },
    // The inbox reads as any list does; its count is the badge's passive poll.
    { name: 'GET /control/v1/alerts (management key)', path: '/control/v1/alerts', auth: 'management' },
    { name: 'GET /control/v1/alerts/unread-count (session)', path: '/control/v1/alerts/unread-count', auth: 'session' },
    // Session-only: a bearer credential never reads where alerts go.
    { name: 'GET /control/v1/alert-settings (session)', path: '/control/v1/alert-settings', auth: 'session' },
    { name: 'GET /control/v1/alert-channels (session)', path: '/control/v1/alert-channels', auth: 'session' },
    // --- observability read plane, once every successful call above has landed
    { name: 'GET /observability/v1/status (management key)', path: '/observability/v1/status', auth: 'management', awaitTelemetry: true },
    { name: 'GET /observability/v1/traces (management key)', path: '/observability/v1/traces', auth: 'management' },
    { name: 'GET /observability/v1/usage?groupBy=key (session)', path: '/observability/v1/usage?groupBy=key', auth: 'session' },
    { name: 'GET /observability/v1/usage?groupBy=model (management key)', path: '/observability/v1/usage?groupBy=model', auth: 'management' },
    { name: 'GET /observability/v1/usage (missing groupBy → 400)', path: '/observability/v1/usage', auth: 'management' },
    { name: 'GET /observability/v1/traces (inference key → 401)', path: '/observability/v1/traces', auth: 'inference_v2' },
    // --- the /auth/v1 plane and the dashboard
    { name: 'GET /auth/v1/config', path: '/auth/v1/config', auth: 'none' },
    { name: 'GET /auth/v1/session (session)', path: '/auth/v1/session', auth: 'session' },
    { name: 'GET / (dashboard html)', path: '/', auth: 'none' },
  ];
}

/**
 * The floor of trajectories the scan must reach before the observability
 * surfaces are worth reading. A request refused before it reaches the
 * upstream deliberately records nothing (an explicit opt-out records nothing
 * at all).
 *
 * Every call that reached the upstream before the sweep reads observability:
 * one per credential that serves (the playground key, the picked-up key, both
 * generations of the minted inference key), the sweep's two (the current
 * inference key and the projected legacy key) and its upstream rejection.
 */
export const EXPECTED_TRACES = 7;

function authHeader(kind: Probe['auth'], credentials: ProbeCredentials = {}): Record<string, string> {
  const minted = (value: string | undefined, name: string): string => {
    if (value === undefined) throw new Error(`a ${name} probe needs the ${name} the lane minted`);
    return value;
  };
  switch (kind) {
    case 'inference_v2':
      // The only credential `/v1` serves besides the projected legacy keys.
      return { authorization: `Bearer ${minted(credentials.inference, 'inference key')}` };
    case 'management':
      return { authorization: `Bearer ${minted(credentials.management, 'management key')}` };
    case 'session':
      // A signed-in page: no Authorization header, only what the browser sends.
      if (credentials.session === undefined) throw new Error('a session probe needs the session the lane signed in');
      return { ...credentials.session };
    case 'master':
      return { authorization: `Bearer ${MASTER_KEY}` };
    case 'virtual':
      // The revoked credential. It is presented deliberately and must be
      // REJECTED: a probe that stopped sending it would stop checking that a
      // destroyed key stays destroyed, and the 401 path is itself a surface that
      // must not echo what it refused.
      return { authorization: `Bearer ${VIRTUAL_KEY}` };
    case 'virtual_v2':
      // The verifier-backed credential, PRESENTED rather than merely stored. Seeding a
      // v2 entry without ever using it would scan for a value the gateway never
      // touched — a surface check that covers nothing, which is the failure this
      // file exists to prevent.
      return { authorization: `Bearer ${V2_VIRTUAL_KEY}` };
    case 'bad':
      // A wrong-but-secret-shaped credential: if a 401 handler echoes what it
      // was given, this is the value that comes back.
      return { authorization: `Bearer ${PROVIDER_SECRET}` };
    default:
      return {};
  }
}

/**
 * Poll the store status until at least `minTraces` trajectories have been
 * ingested. Returns the count actually observed so the caller can assert the
 * scan was not vacuous.
 */
export async function waitForTelemetry(baseUrl: string, minTraces: number, timeoutMs = 15_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let traces = 0;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/observability/v1/status`, { headers: authHeader('master') });
    if (response.ok) {
      const status = (await response.json()) as { traces?: number };
      traces = status.traces ?? 0;
      if (traces >= minTraces) return traces;
    }
    await new Promise<void>((done) => setTimeout(done, 100));
  }
  return traces;
}

export async function exerciseSurfaces(baseUrl: string, credentials: ProbeCredentials): Promise<ReadonlyArray<ProbeResult>> {
  const results: ProbeResult[] = [];
  for (const probe of surfaceProbes()) {
    if (probe.awaitTelemetry === true) await waitForTelemetry(baseUrl, EXPECTED_TRACES);
    const method = probe.method ?? 'GET';
    const headers: Record<string, string> = { ...authHeader(probe.auth, credentials) };
    if (probe.body !== undefined) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${probe.path}`, {
        method,
        headers,
        ...(probe.body !== undefined ? { body: JSON.stringify(probe.body) } : {}),
      });
    } catch (err) {
      throw new Error(`probe "${probe.name}" could not reach the gateway: ${String(err)}`);
    }
    const headerText = [...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
    const body = await response.text();
    results.push({
      name: probe.name,
      status: response.status,
      text: `HTTP ${response.status}\n${headerText}\n\n${body}`,
    });
  }

  // Trace DETAIL carries the most per-request metadata of any read surface
  // (key hash/label, tags, project, the captured summary), and its id is only
  // knowable at runtime — so it has to be a follow-up probe rather than a static
  // one. Skipping silently would be a hole, so a missing id is reported as its
  // own scannable result instead.
  results.push(...(await probeTraceDetail(baseUrl)));
  return results;
}

async function probeTraceDetail(baseUrl: string): Promise<ReadonlyArray<ProbeResult>> {
  const list = await fetch(`${baseUrl}/observability/v1/traces`, { headers: authHeader('master') });
  if (!list.ok) return [];
  const payload = (await list.json()) as { data?: ReadonlyArray<{ trajectoryId?: string; id?: string }> };
  const first = payload.data?.[0];
  const id = first?.trajectoryId ?? first?.id;
  if (id === undefined) {
    return [{ name: 'GET /observability/v1/traces/:id', status: 0, text: 'NO TRACE RECORDED — nothing to scan' }];
  }
  const detail = await fetch(`${baseUrl}/observability/v1/traces/${encodeURIComponent(id)}`, { headers: authHeader('master') });
  const headerText = [...detail.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
  return [
    {
      name: `GET /observability/v1/traces/${id}`,
      status: detail.status,
      text: `HTTP ${detail.status}\n${headerText}\n\n${await detail.text()}`,
    },
  ];
}

// ── user management: the routes that reveal a secret once ──────────────────
//
// Every route whose row says it reveals a secret (`RouteRow.reveals`) is
// registered here, and the route-coverage test fails when a served one is
// missing. The canary lane drives every one,
// registers every token it reveals, and then requires that token in exactly
// its own reveal response: never in another response, the output, the
// journal, the access store or telemetry.

/**
 * The credential a reveal needs. `session` routes (a playground key, an
 * invite, a reset link, a deprovision) take a signed-in session, which the
 * lane gets by exchanging the master key at `/auth/v1/session`.
 * `user_session` routes (a pickup) take a person's own session, which the
 * lane seeds before boot (`seedUserSession`).
 */
export type RevealAuth = 'master' | 'management' | 'session' | 'user_session';

export interface RevealRoute {
  readonly name: string;
  readonly method: 'POST';
  /** The route table's pattern. */
  readonly pattern: string;
  readonly auth: RevealAuth;
}

export const USER_MANAGEMENT_REVEAL_ROUTES: readonly RevealRoute[] = [
  { name: 'mint an inference key', method: 'POST', pattern: '/control/v1/inference-keys', auth: 'master' },
  { name: 'rotate an inference key', method: 'POST', pattern: '/control/v1/inference-keys/:keyId/rotate', auth: 'master' },
  { name: 'pick up an offered inference key', method: 'POST', pattern: '/control/v1/inference-keys/:keyId/pickup', auth: 'user_session' },
  { name: 'mint a management key', method: 'POST', pattern: '/control/v1/management-keys', auth: 'master' },
  { name: 'rotate a management key', method: 'POST', pattern: '/control/v1/management-keys/:keyId/rotate', auth: 'management' },
  { name: 'mint a playground key', method: 'POST', pattern: '/control/v1/playground-keys', auth: 'session' },
  { name: 'create an invite link', method: 'POST', pattern: '/control/v1/invites', auth: 'session' },
  { name: 'regenerate an invite link', method: 'POST', pattern: '/control/v1/invites/:inviteId/regenerate', auth: 'session' },
  { name: 'issue a password reset link', method: 'POST', pattern: '/control/v1/users/:userId/password-reset', auth: 'session' },
  { name: 'deprovision a person, rotating an automation key they held', method: 'POST', pattern: '/control/v1/users/:userId/deprovision', auth: 'session' },
];

/**
 * Reveal routes the workspaces model serves under its own roots. Its
 * catalogue test holds its rows to this list, so a workspaces route that
 * reveals a secret is always scanned.
 */
export const WORKSPACES_REVEAL_ROUTES: readonly RevealRoute[] = [];

export interface RevealResult extends ProbeResult {
  readonly route: RevealRoute;
  /** The token the response revealed, registered for every later scan. */
  readonly token: string;
}

export interface UserManagementSurfaces {
  readonly reveals: ReadonlyArray<RevealResult>;
  /** Every other response the lane produced, each a surface no revealed token may reach. */
  readonly probes: ReadonlyArray<ProbeResult>;
  /** The surface sweep, driven by the revealed credentials; also in `probes`. */
  readonly sweep: ReadonlyArray<ProbeResult>;
  /** The session exchange: its session token belongs in this response's `Set-Cookie` alone. */
  readonly session: { readonly exchange: ProbeResult; readonly token: string };
  /** Trajectories recorded when the sweep read observability. */
  readonly observedTraces: number;
  /** The inference key the lane reported at `POST /v1/keys/report-compromised`, and whether the report killed it. */
  readonly leak: { readonly keyId: string; readonly revokedReason: string | null };
  /** Each SCIM push's status, by what it tried; its responses are in `probes` too. */
  readonly scim: Readonly<Record<string, number>>;
}

/** A person's session, issued before boot into the access store the gateway will open. */
export interface SeededUserSession {
  readonly userId: string;
  readonly token: string;
  /** What that person's signed-in page sends: the cookie, the CSRF token and the origin. */
  headers(baseUrl: string): Readonly<Record<string, string>>;
}

const CANARY_USER = 'usr_01J9ZX0000000000000000CAN1';

/**
 * A person holding the super role, and a live session for them,
 * written into the embedded access store before the gateway boots, through
 * the same session manager the gateway runs, so the lane has a person's
 * session without a password round trip: pickup reveals to that session
 * alone, and the automation key this person mints is what their
 * deprovisioning rotates. The master verifier and the verifier root are the
 * child's, so the session is bound as the gateway will judge it.
 */
export async function seedUserSession(home: string): Promise<SeededUserSession> {
  const env = { [VERIFIER_ROOT_ENV]: V2_VERIFIER_ROOT };
  const store = await openSqliteAccessStore({ path: accessStorePath({}, join(home, '.tokedex')) });
  try {
    const at = new Date().toISOString();
    const entity = (kind: string, id: string, body: Record<string, unknown>) => ({
      namespace: 'identity', kind, id, uniqueKey: null, parentId: null, status: null, body: body as never, createdAt: at, updatedAt: at, deletedAt: null,
    });
    const now = Date.now();
    await store.commit(randomUUID(), [
      {
        op: 'put_entity',
        entity: entity('user', CANARY_USER, {
          email: 'canary@example.test', emailVerified: true, displayName: 'Canary', status: 'active', statusChangedAt: null, statusChangedBy: null,
          breakGlass: false, authEpoch: 0, via: 'invite', createdAt: now, createdBy: { kind: 'master_key', id: null },
        }),
        expectedRevision: null,
      },
      {
        op: 'put_entity',
        entity: entity('role_assignment', 'rol_01J9ZX0000000000000000CAN1', {
          userId: CANARY_USER, role: SUPER_ROLE, scope: {}, source: 'manual', providerId: null, expiresAt: null, createdAt: now, createdBy: { kind: 'master_key', id: null },
        }),
        expectedRevision: null,
      },
    ]);
    const boot = await bootAccessAuthority({ store, spend: createInMemorySpendStore(), alerts: createInMemorySpendAlertStore() }, now);
    const runtime = await startAccessRuntime(boot, { env, shared: false, pollIntervalMs: 0, warn: () => undefined });
    try {
      const sessions = await createSessionManager({
        service: runtime.service,
        env,
        masterKeyVerifier: computeMasterKeyVerifier(MASTER_KEY, env),
        guards: createHttpGuards({ env, bindHost: '127.0.0.1', warn: () => undefined }),
        trusted: parseTrustedProxies(undefined),
        warn: () => undefined,
      });
      const app = new Hono();
      let issued: IssuedSession | undefined;
      app.post('/', async (c) => {
        issued = await sessions.issue(c, { kind: 'user', userId: CANARY_USER, authEpoch: 0 }, 'password');
        return c.body(null, 204);
      });
      await app.request('http://127.0.0.1/', { method: 'POST' });
      if (issued === undefined) throw new Error('the canary user session was not issued');
      const { setCookie, csrfToken } = issued;
      const cookie = setCookie.split(';')[0]!;
      return {
        userId: CANARY_USER,
        token: cookie.slice(cookie.indexOf('=') + 1),
        headers: (baseUrl) => ({ cookie, 'x-tokedex-csrf': csrfToken, origin: baseUrl, 'content-type': 'application/json' }),
      };
    } finally {
      await runtime.close();
    }
  } finally {
    await store.close();
  }
}

async function probeResult(name: string, response: Response): Promise<ProbeResult> {
  const headerText = [...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
  return { name, status: response.status, text: `HTTP ${response.status}\n${headerText}\n\n${await response.text()}` };
}

function bodyOf(result: ProbeResult): Record<string, unknown> {
  return JSON.parse(result.text.slice(result.text.indexOf('\n\n') + 2)) as Record<string, unknown>;
}

/**
 * The canary lane: drive every registered reveal, present each revealed
 * token where it is accepted and where it is not, create and test a Slack
 * alert channel whose URL is a sentinel, connect a Slack app whose Client
 * Secret is one, sweep every surface with the credentials the planes now
 * accept, then report a live inference key at
 * `POST /v1/keys/report-compromised`, so the surfaces that could echo a
 * credential all really see one.
 */
export async function exerciseUserManagement(baseUrl: string, user: SeededUserSession): Promise<UserManagementSurfaces> {
  const { model, failing } = shippedCanaryModels();
  const reveals: RevealResult[] = [];
  const probes: ProbeResult[] = [];
  const send = async (method: string, path: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // A signed-in page: the cookie, its CSRF token and this gateway's origin.
  let page: Record<string, string> | undefined;
  // `label` names a second reveal through the same route, so each response is told apart from the other.
  const reveal = async (pattern: string, path: string, token: string | 'session' | 'user_session', body: unknown, label?: string): Promise<{ readonly id: string; readonly token: string }> => {
    const route = [...USER_MANAGEMENT_REVEAL_ROUTES, ...WORKSPACES_REVEAL_ROUTES].find((entry) => entry.pattern === pattern);
    if (route === undefined) throw new Error(`${pattern} is not a registered reveal route`);
    const headers = token === 'session' ? page! : token === 'user_session' ? user.headers(baseUrl) : undefined;
    const response = headers === undefined
      ? await send(route.method, path, token, body)
      : await fetch(`${baseUrl}${path}`, { method: route.method, headers, body: JSON.stringify(body) });
    const result = await probeResult(`${route.method} ${path} (${label ?? route.name})`, response);
    // A key's token, a link's (in its URL fragment), or the one a deprovision rotated.
    const payload = bodyOf(result) as { id?: string; token?: string; url?: string; revealed?: { token?: string }[] };
    const revealed = payload.token ?? (payload.url === undefined ? undefined : payload.url.slice(payload.url.indexOf('=') + 1)) ?? payload.revealed?.[0]?.token ?? '';
    registerRevealedSecret(`revealed_${reveals.length}`, `${route.name} (revealed once)`, revealed, `the one-time reveal from ${route.method} ${route.pattern}`);
    reveals.push({ ...result, route, token: revealed });
    return { id: payload.id ?? '', token: revealed };
  };
  const chat = { model, messages: [{ role: 'user', content: 'canary' }] };

  const inference = await reveal('/control/v1/inference-keys', '/control/v1/inference-keys', MASTER_KEY, { name: 'canary', allowedModels: [model, failing] });
  const rotated = await reveal('/control/v1/inference-keys/:keyId/rotate', `/control/v1/inference-keys/${inference.id}/rotate`, MASTER_KEY, { grace: '1h' });
  const management = await reveal('/control/v1/management-keys', '/control/v1/management-keys', MASTER_KEY, { name: 'canary automation', preset: 'admin' });
  const managementRotated = await reveal('/control/v1/management-keys/:keyId/rotate', `/control/v1/management-keys/${management.id}/rotate`, management.token, { grace: '1h' });

  // A person's key is offered secretless by the master key and revealed only
  // to that person, from their own session.
  const offered = await probeResult('POST /control/v1/inference-keys (secretless offer)', await send('POST', '/control/v1/inference-keys', MASTER_KEY, {
    name: 'canary offer', allowedModels: [model], owner: { kind: 'personal', userId: user.userId, workspaceId: null }, secretless: true,
  }));
  probes.push(offered);
  const picked = await reveal('/control/v1/inference-keys/:keyId/pickup', `/control/v1/inference-keys/${String(bodyOf(offered)['id'])}/pickup`, 'user_session', {});

  // The session exchange: the master key buys a cookie session, whose token
  // is registered like a revealed key and must stay in its own Set-Cookie.
  const exchanged = await fetch(`${baseUrl}/auth/v1/session`, {
    method: 'POST',
    headers: { origin: baseUrl, 'content-type': 'application/json' },
    body: JSON.stringify({ credential: MASTER_KEY }),
  });
  const cookie = (exchanged.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const sessionToken = cookie.slice(cookie.indexOf('=') + 1);
  const exchange = await probeResult('POST /auth/v1/session (master key)', exchanged);
  const csrf = String(bodyOf(exchange)['csrfToken'] ?? '');
  registerRevealedSecret('session_token', 'session cookie (set once)', sessionToken, 'the session token from POST /auth/v1/session');
  page = { cookie, 'x-tokedex-csrf': csrf, origin: baseUrl, 'content-type': 'application/json' };
  const playground = await reveal('/control/v1/playground-keys', '/control/v1/playground-keys', 'session', { workspaceId: 'ws_default', allowedModels: [model] });

  // A Slack alert channel whose incoming-webhook URL is the channel's
  // credential: each of its parts a sentinel, sealed at rest, and never in a
  // reply, the journal, the output or a file. Its test send is the one place
  // the URL would go; the child cannot reach Slack, so the test fails as
  // unreachable, and the failure names nothing of where it was going.
  const segment = (prefix: string): string => `${prefix}${randomUUID().replaceAll('-', '')}`;
  const slack = { team: segment('TCANARY'), hook: segment('BCANARY'), secret: segment('canarySlackSecret') };
  registerRevealedSecret('slack_url_team', 'a Slack webhook URL\'s team', slack.team, 'a part of a Slack incoming-webhook URL, sealed at rest');
  registerRevealedSecret('slack_url_hook', 'a Slack webhook URL\'s hook', slack.hook, 'a part of a Slack incoming-webhook URL, sealed at rest');
  registerRevealedSecret('slack_url_secret', 'a Slack webhook URL\'s secret', slack.secret, 'the secret part of a Slack incoming-webhook URL, sealed at rest');
  const hookUrl = `https://hooks.slack.com/services/${slack.team}/${slack.hook}/${slack.secret}`;
  const createChannel = (body: unknown) => fetch(`${baseUrl}/control/v1/alert-channels`, { method: 'POST', headers: page!, body: JSON.stringify(body) });
  // Refusals name the field and never echo the URL.
  probes.push(await probeResult('POST /control/v1/alert-channels (Slack url with a query → 400)', await createChannel({
    kind: 'slack', name: 'canary refused', url: `${hookUrl}?token=${slack.secret}`,
  })));
  probes.push(await probeResult('POST /control/v1/alert-channels (url not on Slack → 400)', await createChannel({
    kind: 'slack', name: 'canary refused', url: hookUrl.replace('hooks.slack.com', 'hooks.example.com'),
  })));
  const created = await probeResult('POST /control/v1/alert-channels (Slack channel)', await createChannel({ kind: 'slack', name: 'canary slack', url: hookUrl }));
  probes.push(created);
  const channelId = String(bodyOf(created)['id'] ?? '');
  probes.push(await probeResult('GET /control/v1/alert-channels/:channelId (session)', await fetch(`${baseUrl}/control/v1/alert-channels/${channelId}`, { headers: page })));
  probes.push(await probeResult('GET /control/v1/alert-channels/:channelId/deliveries (session)', await fetch(`${baseUrl}/control/v1/alert-channels/${channelId}/deliveries`, { headers: page })));
  probes.push(await probeResult('GET /control/v1/alert-channels/:channelId (master key → 403)', await send('GET', `/control/v1/alert-channels/${channelId}`, MASTER_KEY)));
  probes.push(await probeResult('POST /control/v1/alert-channels/:channelId/test (session)', await fetch(`${baseUrl}/control/v1/alert-channels/${channelId}/test`, { method: 'POST', headers: page })));
  // The Slack app's Client Secret, a sentinel too: sealed at rest, and never in
  // a reply (the delivery settings the sweep reads included), the journal, the
  // output or a file.
  const clientSecret = segment('canarySlackAppSecret');
  registerRevealedSecret('slack_app_secret', 'the Slack app\'s Client Secret', clientSecret, 'the Client Secret of the Slack app channels are added through, sealed at rest');
  probes.push(await probeResult('PUT /control/v1/alert-slack/app (session)', await fetch(`${baseUrl}/control/v1/alert-slack/app`, {
    method: 'PUT', headers: page, body: JSON.stringify({ clientId: '1234567890.1234567890', clientSecret }),
  })));
  // Add to Slack's round trip: the child has no public URL, so start refuses,
  // and a complete and a cancel naming a round trip that never began find
  // nothing. The code, state and completion key they carry are sentinels of
  // the shapes Slack and start give, and none may reach anything but the
  // request that carried it.
  const roundTrip = { state: segment('canaryState'), completionKey: segment('canaryCKey0'), code: segment('canarySlackCode') };
  registerRevealedSecret('slack_install_state', 'an Add to Slack state', roundTrip.state, 'the state an Add to Slack round trip is stored under, as a digest');
  registerRevealedSecret('slack_install_key', 'an Add to Slack completion key', roundTrip.completionKey, 'the completion key only the tab that started a round trip keeps');
  registerRevealedSecret('slack_install_code', 'a code Slack sent back', roundTrip.code, 'the single-use code Slack sends the browser back with');
  const install = (path: string, body: unknown) => fetch(`${baseUrl}/control/v1/alert-slack/installs${path}`, { method: 'POST', headers: page!, body: JSON.stringify(body) });
  probes.push(await probeResult('POST /control/v1/alert-slack/installs (no public URL → 409)', await install('', {})));
  probes.push(await probeResult('POST /control/v1/alert-slack/installs/complete (unknown round trip → 410)', await install('/complete', roundTrip)));
  probes.push(await probeResult('POST /control/v1/alert-slack/installs/cancel (unknown round trip → 204)', await install('/cancel', { state: roundTrip.state, completionKey: roundTrip.completionKey })));

  // Every credential that serves is used once before the sweep reads
  // observability, so its trajectory is there to scan.
  probes.push(await probeResult('POST /v1/chat/completions (playground key)', await send('POST', '/v1/chat/completions', playground.token, chat)));
  probes.push(await probeResult('POST /v1/chat/completions (picked-up key)', await send('POST', '/v1/chat/completions', picked.token, chat)));
  for (const [name, token] of [['old', inference.token], ['rotated', rotated.token]] as const) {
    probes.push(await probeResult(`POST /v1/chat/completions (${name} inference key)`, await send('POST', '/v1/chat/completions', token, chat)));
    // Refused on the control plane by its prefix: the refusal must not echo it.
    probes.push(await probeResult(`GET /control/v1/me (${name} inference key → 401)`, await send('GET', '/control/v1/me', token)));
  }
  for (const [name, token] of [['old', management.token], ['rotated', managementRotated.token]] as const) {
    probes.push(await probeResult(`GET /control/v1/me (${name} management key)`, await send('GET', '/control/v1/me', token)));
    // Refused on /v1: a management key is not an inference credential.
    probes.push(await probeResult(`POST /v1/chat/completions (${name} management key → 401)`, await send('POST', '/v1/chat/completions', token, chat)));
  }
  probes.push(await probeResult('GET /control/v1/me (user session)', await fetch(`${baseUrl}/control/v1/me`, { headers: user.headers(baseUrl) })));
  probes.push(await probeResult('GET /auth/v1/session (cookie)', await fetch(`${baseUrl}/auth/v1/session`, { headers: { cookie } })));
  probes.push(await probeResult('GET /control/v1/sessions (session)', await fetch(`${baseUrl}/control/v1/sessions`, { headers: { cookie } })));
  // Neither session token is a bearer anywhere.
  for (const [name, token] of [['session token', sessionToken], ['user session token', user.token]] as const) {
    probes.push(await probeResult(`GET /control/v1/me (${name} as a bearer → 401)`, await send('GET', '/control/v1/me', token)));
    probes.push(await probeResult(`POST /v1/chat/completions (${name} as a bearer → 401)`, await send('POST', '/v1/chat/completions', token, chat)));
  }

  const sweep = await exerciseSurfaces(baseUrl, { inference: rotated.token, management: managementRotated.token, session: page });
  probes.push(...sweep);
  const observedTraces = await waitForTelemetry(baseUrl, EXPECTED_TRACES);

  // The people routes that reveal a link or a key, from the master key's session.
  const invited = await reveal('/control/v1/invites', '/control/v1/invites', 'session', { target: { role: 'member' }, email: 'canary-invitee@example.test' });
  await reveal('/control/v1/invites/:inviteId/regenerate', `/control/v1/invites/${invited.id}/regenerate`, 'session', {});
  await reveal('/control/v1/users/:userId/password-reset', `/control/v1/users/${user.userId}/password-reset`, 'session', {});
  // The person mints an automation key; leaving, it is rotated and handed to whoever offboards them.
  const automation = await reveal('/control/v1/management-keys', '/control/v1/management-keys', 'user_session', { name: 'canary automation', preset: 'viewer' }, 'a person mints an automation key');
  const plan = await probeResult('GET /control/v1/users/:userId/offboarding', await fetch(`${baseUrl}/control/v1/users/${user.userId}/offboarding`, { headers: page }));
  probes.push(plan);
  await reveal('/control/v1/users/:userId/deprovision', `/control/v1/users/${user.userId}/deprovision`, 'session', {
    planDigest: bodyOf(plan)['planDigest'],
    // A management key the leaver held ends its old secret with the offboarding.
    keys: { [automation.id]: { action: 'rotate', grace: 'now' } },
  });

  probes.push(await probeResult(`GET /control/v1/inference-keys/${inference.id}`, await send('GET', `/control/v1/inference-keys/${inference.id}`, MASTER_KEY)));
  probes.push(await probeResult('POST /control/v1/inference-keys (revoke the picked-up key)', await send('POST', `/control/v1/inference-keys/${picked.id}/revoke`, managementRotated.token, { reason: 'compromised' })));
  probes.push(await probeResult('POST /auth/v1/logout', await fetch(`${baseUrl}/auth/v1/logout`, { method: 'POST', headers: page, body: '{}' })));

  // A leak report: possession of the current secret kills the key, and the
  // report is answered the same whether or not it matched.
  probes.push(await probeResult('POST /v1/keys/report-compromised (live inference key)', await fetch(`${baseUrl}/v1/keys/report-compromised`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: rotated.token }),
  })));
  probes.push(await probeResult('POST /v1/keys/report-compromised (unknown key)', await fetch(`${baseUrl}/v1/keys/report-compromised`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: mintAccessToken('ik', 0).token }),
  })));
  // The revocation runs after the reply; wait for it through the control plane.
  let revokedReason: string | null = null;
  for (let attempt = 0; attempt < 100 && revokedReason === null; attempt += 1) {
    const view = (await (await send('GET', `/control/v1/inference-keys/${inference.id}`, MASTER_KEY)).json()) as { revokedReason?: string | null };
    revokedReason = view.revokedReason ?? null;
    if (revokedReason === null) await new Promise<void>((done) => setTimeout(done, 50));
  }
  probes.push(await probeResult('POST /v1/chat/completions (reported inference key → 401)', await send('POST', '/v1/chat/completions', rotated.token, chat)));
  probes.push(await probeResult('GET /control/v1/events (after the report)', await send('GET', '/control/v1/events', MASTER_KEY)));

  // The SCIM plane, with the provider's token: a push, a malformed id that is the
  // token itself, the wrong credentials, and a delete. Nothing it answers or
  // journals may carry the token.
  const scim: Record<string, number> = {};
  const push = async (name: string, method: string, path: string, token: string, body?: unknown): Promise<ProbeResult> => {
    const result = await probeResult(`${method} /scim/v2/canary${path} (${name})`, await send(method, `/scim/v2/canary${path}`, token, body));
    scim[name] = result.status;
    probes.push(result);
    return result;
  };
  const scimCreated = await push('create', 'POST', '/Users', SCIM_TOKEN, {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], externalId: 'canary-sub-1', userName: 'scim.canary@canary.test', active: true,
    emails: [{ value: 'scim.canary@canary.test', primary: true }], name: { formatted: 'Scim Canary' },
  });
  const recordId = String((bodyOf(scimCreated) as { id?: unknown }).id ?? '');
  await push('list', 'GET', '/Users?filter=userName%20eq%20%22scim.canary%40canary.test%22', SCIM_TOKEN);
  await push('token as id', 'PATCH', `/Users/${SCIM_TOKEN}`, SCIM_TOKEN, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'active', value: false }] });
  await push('master key', 'GET', '/Users', MASTER_KEY);
  await push('delete', 'DELETE', `/Users/${recordId}`, SCIM_TOKEN);
  probes.push(await probeResult('GET /control/v1/events (after SCIM)', await send('GET', '/control/v1/events', MASTER_KEY)));
  return { reveals, probes, sweep, session: { exchange, token: sessionToken }, observedTraces, leak: { keyId: inference.id, revokedReason }, scim };
}

// ── scanning ─────────────────────────────────────────────────────────────────

/**
 * Register a secret DISCOVERED MID-RUN so every later scan covers it.
 *
 * The one-time reveal is the case this exists for: the create response carries a
 * token that neither the spec nor the fixture could know in advance, and it is
 * precisely the value that must appear in that response and nowhere else. Called
 * after the probes and before the file/telemetry scans.
 */
export function registerRevealedSecret(id: string, label: string, value: string, role: string): void {
  if (value === '' || RUNTIME_SENTINELS.some((s) => s.value === value)) return;
  RUNTIME_SENTINELS.push({ id, label, value, role });
}

export function findSentinels(text: string): ReadonlyArray<Sentinel> {
  return [...SENTINELS, ...RUNTIME_SENTINELS].filter((s) => text.includes(s.value));
}

/**
 * Every access-token shape (`tokedex_ik_`, `tokedex_mk_`, `tokedex_ss_`, `tokedex_iv_`, `tokedex_rs_`)
 * in the text, by the scanner rule the docs publish. Unlike `findSentinels`
 * it needs no registered value, so it also catches a token the lane never saw
 * revealed: an invite or reset secret written to a log, say.
 */
export function accessTokenShapes(text: string): ReadonlyArray<string> {
  return [...text.matchAll(new RegExp(ACCESS_TOKEN_SCANNER_PATTERN, 'g'))].map((match) => match[1]!);
}

export interface ScannedFile {
  readonly path: string;
  readonly relative: string;
  readonly text: string;
}

/**
 * Every file under `dir`, read as latin1 so binary artifacts (the observability
 * sqlite, its -wal sidecar) are still substring-scannable.
 *
 * Files can vanish between the walk and the read as the terminated child
 * checkpoints and closes sqlite; a file that no longer exists cannot be leaking,
 * so those are skipped rather than failing the scan on a race.
 */
export async function scanFileTree(dir: string): Promise<ReadonlyArray<ScannedFile>> {
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  await walk(dir);

  const scanned: ScannedFile[] = [];
  for (const path of files) {
    try {
      scanned.push({ path, relative: path.slice(dir.length), text: await readFile(path, 'latin1') });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
  }
  return scanned;
}

/** Render a leak as a message an operator can act on without re-running anything. */
export function describeLeak(surface: string, hits: ReadonlyArray<Sentinel>, text: string): string {
  const lines = text.split('\n').filter((line) => hits.some((h) => line.includes(h.value)));
  return [
    `SENTINEL LEAK — ${surface} disclosed: ${hits.map((h) => h.label).join(', ')}.`,
    'This is a credential-disclosure regression: a secret reached a surface that must never carry one.',
    'Offending line(s):',
    ...lines.slice(0, 10).map((line) => `  ${line.trim().slice(0, 400)}`),
  ].join('\n');
}

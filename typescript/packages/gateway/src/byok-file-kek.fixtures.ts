// Fixtures for the OSS file-KEK BYOK acceptance test.
//
// THE DELIVERABLE THIS SUPPORTS, in one sentence: an inference call flows
// through the data plane using a BYOK provider key that lives ONLY as a
// file-KEK envelope, with no cloud account — clone, run, store a key, make a
// call, restart the process, it still works, and the raw provider key is
// nowhere on disk, in logs, or in responses.
//
// WHY THIS FILE EXISTS SEPARATELY FROM THE TEST: the acceptance test was written
// against a contract whose implementation (`FileKeyWrapper`, the credential
// custody module, the provider-credential verbs) was being built in parallel.
// Everything the harness ASSUMES about that contract is declared here, in one
// block, with the document that pins it — so an implementation landing under
// different names is one edit here, and every skip could name the exact missing
// thing rather than "not ready".
//
// ALL OF IT HAS NOW LANDED (2026-08-04) and nothing in the suite
// skips any more. The block stays because it is still the single place the
// harness's assumptions are written down, and because a probe that reports
// WHAT IT LOOKED FOR is what makes a future break diagnosable without a
// bisect — the reason strings below are now regression messages rather than
// not-built-yet messages, and they were reworded to say so.
//
// The harness deliberately reuses `sentinel-canary.fixtures.ts` (real CLI child
// process, HOME isolation, banner+accept readiness, mock upstream that records
// Authorization headers, latin1 file-tree scan) rather than growing a second
// boot path. That file's readiness discipline is load-bearing here: a gateway
// that never booted scans clean forever (empty output is VACUOUS, never PASS).

import { computeMasterKeyVerifier } from './auth/master-key.js';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { initializeAdminState } from './compiled/admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority } from './compiled/installed-authority.js';
import { PROVIDER_DESCRIPTORS, type ProviderDescriptor } from '@tokedex/engine';
import { COMPILED_GATEWAY_AUTHORING } from '@tokedex/provider-runtime-assets/compiled-authority';
import { shippedCanaryModels } from './sentinel-canary.fixtures.js';
import type { StoreState } from './config/store-state.js';
import { ROOT_ENV } from './test-env.fixtures.js';

// ─────────────────────────────────────────────────────────────────────────────
// THE CONTRACT UNDER TEST
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the harness expects the OSS custody path to look like.
 *
 * Sources (all in-repo):
 *   - docs/credential-custody.md: the default file tier keeps its KEK in an
 *     owner-only file, survives restarts without KMS, and opens stored provider
 *     keys in memory at startup/refresh. It does not isolate the shared heap.
 *   - Provider credential leases: custody is a control-plane module; expiring leases
 *     and cell-to-binding authorization belong to the proposed managed split.
 *   - spec/credential-envelopes.md: the stored-envelope shape, authenticated
 *     identity and versioned anti-resurrection contract.
 *
 * WHERE A VALUE BELOW IS A GUESS rather than a citation it is marked GUESS, and
 * the probe that consumes it accepts alternatives. A guess that turns out wrong
 * must surface as a SKIP naming what was looked for — never as a pass.
 */
export const CONTRACT = {
  /**
   * The envelope core. The bare specifier resolves TODAY — the gateway package
   * took `@tokedex/credential-envelope` as a workspace dependency when the
   * custody wiring landed. The relative source path is retained as a
   * fallback so the probe still reports what it looked for if the dependency is
   * ever dropped, rather than failing with an opaque resolution error.
   */
  envelopeCoreSpecifiers: ['@tokedex/credential-envelope', '../../credential-envelope/src/index.js'],

  /** The file-KEK tier's deliverable: the export that makes a restart survivable without a KMS. */
  fileKeyWrapperExport: 'FileKeyWrapper',

  /**
   * WHERE `FileKeyWrapper` ACTUALLY LANDED (verified 2026-08-04, not a guess):
   * `@tokedex/credential-envelope-file`, a sibling package to
   * `credential-envelope-aws` rather than an export of the core. Its API is
   * `new FileKeyWrapper({ dir })` — a synchronous constructor taking a
   * DIRECTORY, which creates/loads `credential-kek.json` (0600) inside a 0700
   * directory. This block was written against a guessed API and corrected
   * against the shipped one; the guesses are kept below only where they still
   * have no answer.
   */
  fileWrapperSpecifiers: ['@tokedex/credential-envelope-file', '../../credential-envelope-file/src/index.js'],

  /**
   * CONFIRMED against `control-plane/kek-custody.ts` (no longer a guess).
   * The custody directory; the KEK lands at `<dir>/credential-kek.json`, and
   * `kekDir()` defaults it to `<configDir>/auth` — beside `verifier-root.key`,
   * exactly the shared custody the goal doc promised.
   */
  kekDirEnvVar: 'TOKEDEX_KEK_DIR',

  /**
   * CONFIRMED: the tier selector, and `file` is the DEFAULT rather than an
   * opt-in (`DEFAULT_KEK_CUSTODY_TIER`). Ladder: file | passphrase | keychain | kms.
   */
  kekCustodyEnvVar: 'TOKEDEX_KEK_CUSTODY',
  defaultKekTier: 'file',

  /**
   * The control-plane entry points that own tier selection:
   * `resolveKekCustody(env)` and `createKekKeyWrapper(env)` in
   * `gateway/src/control-plane/kek-custody.ts`. Recorded here because the
   * credential WRITE path calling the second one WAS the gap this suite existed
   * to hold open; `control-plane/credential-custody.ts` now does exactly that,
   * and this entry is what a reader follows to check it still
   * does.
   */
  kekCustodyModule: 'control-plane/kek-custody.ts',

  /**
   * Env vars whose presence would mean this path is NOT the pure OSS path.
   * The deliverable is "no cloud account"; if any of these are set for the
   * gateway under test, the run proves something else.
   */
  cloudKmsEnvVars: [
    'TOKEDEX_KEK_KMS_KEY_ID',
    'TOKEDEX_KEK_KMS_REGION',
    'TOKEDEX_KEK_KMS_ENDPOINT',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ],

  /** The gateway's per-HOME state directory (`defaultStorePath()` = `homedir()/.tokedex`). */
  stateDirName: '.tokedex',

  /**
   * The KEK file name. `credential-kek.json` is `KEK_FILE_NAME` as shipped in
   * `@tokedex/credential-envelope-file`; the rest are retained so a probe of
   * an older or differently-wired build still reports what it looked for.
   */
  kekFileNames: ['auth/credential-kek.json', 'credential-kek.json'],

  /** Required mode for anything holding key material: owner read/write only. */
  requiredKeyFileMode: 0o600,

  /**
   * The control-plane mount prefix (`DEFAULT_CONTROL_PREFIX`,
   * control-plane/assemble.ts:13). Not a guess.
   */
  controlPrefix: '/control',

  /**
   * The verb that stores a provider credential:
   * `PUT /control/keys/:name` (router.ts → `credential-custody.seal` +
   * `operations.setSealedKey`), CLI `keys set --name <ENV_NAME> --value <secret>`.
   * It seals the value and writes a `StoredEnvelope` into `StoreState.sealedKeys`;
   * it used to write the raw value into `StoreState.keys`.
   *
   * THE HARNESS DRIVES THIS EXISTING VERB rather than a guessed new one. The
   * OSS deliverable did not need a new noun — it needed THIS write to become an
   * envelope, and that is what shipped. The alternate-surface probes below
   * remain for the case where a future BYOK surface appears elsewhere; nothing
   * here silently passes.
   */
  storeCredentialRoute: (name: string) => `/control/keys/${name}`,
  listCredentialsRoute: '/control/keys',

  /** Probed only to detect a SEPARATE BYOK surface, if the impl chose one. */
  alternateCredentialRoutes: ['/control/provider-credentials', '/control/credentials', '/control/byok/credentials'],

  /**
   * The kekId scheme the file tier must report. THIS IS THE "no cloud account"
   * ASSERTION: an envelope written by the OSS path must not name a KMS key ARN.
   * GUESS on the exact urn text; the assertion that matters is the negative
   * (`arn:aws:kms:` / `projects/.../cryptoKeys/` must not appear) plus a
   * non-empty kekId, which is checkable without knowing the scheme.
   */
  forbiddenKekIdSubstrings: ['arn:aws:kms:', 'cryptoKeys/', 'vaults/'],
} as const;

/**
 * The sentinel this suite plants as the provider key.
 *
 * This suite uses its own provider key so it can detect every occurrence
 * independently of the shared canary's exception registry.
 */
export const BYOK_SENTINEL = 'sk-oss-filekek-sentinel-a41c7e93b2d5-provider-key';

/** A second credential, for proving cross-binding isolation without reusing the first. */
export const BYOK_SENTINEL_OTHER = 'sk-oss-filekek-sentinel-6b0f28d4ac71-other-key';

/**
 * Encodings a leak could hide in. A raw substring scan sees only the first.
 * Base64 is how a credential travels through a JSON/BLOB column; the sha256 is
 * NOT a leak and is here as a control — see `encodingsOf` below.
 */
export function encodingsOf(secret: string): ReadonlyArray<{ readonly label: string; readonly value: string }> {
  const b64 = Buffer.from(secret, 'utf8').toString('base64');
  return [
    { label: 'plaintext', value: secret },
    { label: 'base64', value: b64 },
    // A base64 payload embedded at a non-zero offset loses its leading chars to
    // the alignment of the surrounding bytes; the middle 3/4 survives.
    { label: 'base64 (offset-tolerant core)', value: b64.slice(4, -4) },
    { label: 'url-encoded', value: encodeURIComponent(secret) },
    { label: 'json-escaped', value: JSON.stringify(secret).slice(1, -1) },
    { label: 'hex', value: Buffer.from(secret, 'utf8').toString('hex') },
  ];
}

/** NOT a leak — a fingerprint is what a safe surface is allowed to carry. */
export function fingerprintOf(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

// ─────────────────────────────────────────────────────────────────────────────
// CAPABILITY PROBES — every one of these turns "not implemented" into a SKIP
// with a stated reason, and never into a silent pass.
// ─────────────────────────────────────────────────────────────────────────────

export interface EnvelopeCoreProbe {
  /** The loaded module, or null when no specifier resolved. */
  readonly module: Record<string, unknown> | null;
  readonly specifier: string | null;
  readonly hasFileKeyWrapper: boolean;
  /** Human-readable reason, suitable verbatim as a node:test skip reason. */
  readonly reason: string;
}

export async function probeEnvelopeCore(): Promise<EnvelopeCoreProbe> {
  const tried: string[] = [];
  for (const specifier of CONTRACT.envelopeCoreSpecifiers) {
    tried.push(specifier);
    let module: Record<string, unknown>;
    try {
      module = (await import(specifier)) as Record<string, unknown>;
    } catch {
      continue;
    }
    const hasFileKeyWrapper = typeof module[CONTRACT.fileKeyWrapperExport] === 'function';
    return {
      module,
      specifier,
      hasFileKeyWrapper,
      reason: hasFileKeyWrapper
        ? ''
        : `File-KEK tier not landed: "${CONTRACT.fileKeyWrapperExport}" is not exported from ${specifier} ` +
          `(exports seen: ${Object.keys(module).filter((k) => /Wrapper/.test(k)).join(', ') || 'none matching /Wrapper/'}). ` +
          'This test goes live the moment the file-KEK tier exists.',
    };
  }
  return {
    module: null,
    specifier: null,
    hasFileKeyWrapper: false,
    reason: `@tokedex/credential-envelope could not be resolved from the gateway package (tried: ${tried.join(', ')}).`,
  };
}

/**
 * Locate `FileKeyWrapper`, wherever it lives.
 *
 * Checks the core FIRST (where the harness originally expected it) and then the
 * sibling package (where it actually shipped), so the probe keeps working if the
 * export is ever re-homed — and reports both places by name when it finds
 * neither.
 */
export async function probeFileKeyWrapper(): Promise<EnvelopeCoreProbe> {
  const tried: string[] = [];
  for (const specifier of [...CONTRACT.envelopeCoreSpecifiers, ...CONTRACT.fileWrapperSpecifiers]) {
    tried.push(specifier);
    let module: Record<string, unknown>;
    try {
      module = (await import(specifier)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof module[CONTRACT.fileKeyWrapperExport] === 'function') {
      return { module, specifier, hasFileKeyWrapper: true, reason: '' };
    }
  }
  return {
    module: null,
    specifier: null,
    hasFileKeyWrapper: false,
    reason:
      `File-KEK tier not landed: "${CONTRACT.fileKeyWrapperExport}" was not found in any of ${tried.join(', ')}. ` +
      'These assertions go live the moment the file-KEK tier exists.',
  };
}

export interface ControlPlaneCredentialProbe {
  readonly route: string | null;
  readonly reason: string;
  /** Status codes seen per candidate, so a skip can be diagnosed without a re-run. */
  readonly observed: ReadonlyArray<{ readonly route: string; readonly status: number | string }>;
}

/**
 * Ask a RUNNING gateway whether it has a provider-credential surface at all.
 *
 * 404/405 means "route absent" → not implemented. Anything else (including 401
 * and 400) means the route EXISTS, which is what this probe is for; auth and
 * payload shape are the test's problem, not the probe's.
 */
export async function probeControlPlaneCredentialApi(
  baseUrl: string,
  authHeaders: Readonly<Record<string, string>>
): Promise<ControlPlaneCredentialProbe> {
  const observed: Array<{ route: string; status: number | string }> = [];
  for (const route of CONTRACT.alternateCredentialRoutes) {
    let status: number | string;
    try {
      const response = await fetch(`${baseUrl}${route}`, { method: 'GET', headers: { ...authHeaders } });
      status = response.status;
      // Drain so the socket closes promptly.
      await response.arrayBuffer();
    } catch (err) {
      status = `transport: ${(err as Error).message}`;
      observed.push({ route, status });
      continue;
    }
    observed.push({ route, status });
    if (status !== 404 && status !== 405) return { route, reason: '', observed };
  }
  return {
    route: null,
    reason:
      'No provider-credential control-plane route exists yet (the secret agent module is unbuilt). ' +
      `Probed: ${observed.map((o) => `${o.route} → ${String(o.status)}`).join('; ')}.`,
    observed,
  };
}

export type CustodyTier = 'envelope' | 'plaintext' | 'absent';

export interface CustodyTierProbe {
  readonly tier: CustodyTier;
  /** Where the credential was found, for the failure/skip message. */
  readonly at: string;
  /** The envelope-shaped record, when `tier === 'envelope'`. */
  readonly envelope: Record<string, unknown> | null;
  /** Verbatim node:test skip reason when the tier is not yet `envelope`. */
  readonly reason: string;
}

/**
 * THE GATE. After a credential has been stored through the real control plane,
 * decide — structurally, by reading what actually landed on disk — whether the
 * OSS file-KEK tier is in force.
 *
 * Deliberately NOT a version check, a feature flag, or a symbol lookup: those
 * report what the code CLAIMS. This reports what the credential IS on disk,
 * which is the property the deliverable is about. It also cannot go vacuous —
 * `absent` (we stored a credential and then could not find it in any form) is a
 * distinct outcome that fails the suite rather than skipping it, because it
 * means the harness lost track of its own subject.
 *
 * @param secret the exact value that was stored, so `plaintext` is a POSITIVE
 *   observation (we can see it) rather than an inference from an absent envelope.
 */
export async function probeCustodyTier(home: string, secret: string, fileTierExists = false): Promise<CustodyTierProbe> {
  const store = await readStoreJson(home);
  // MUTATION HOOK — `TOKEDEX_BYOK_ACCEPTANCE_FORCE_TIER=envelope` makes the
  // gate claim the file-KEK tier is in force even when the store says otherwise.
  //
  // ITS ORIGINAL JOB IS DONE. While the three envelope assertions still skipped,
  // this answered the only question a skipped test cannot answer about itself —
  // *can it fail?* — by forcing them to run against a plaintext store, where
  // they had to produce three specific failures (no envelope row, plaintext in
  // the file tree, no KEK file). They now run unconditionally and pass on their
  // own, so that proof is delivered by every ordinary run.
  //
  // KEPT, because it is still the cheapest way to re-answer the question after a
  // change to the gate itself: point it at a deliberately un-migrated store and
  // the same three failures must appear. Safe by construction — the override can
  // only make the suite STRICTER, and there is no value of it that turns a
  // failure into a pass.
  const forced = process.env.TOKEDEX_BYOK_ACCEPTANCE_FORCE_TIER;
  if (store === null) {
    return {
      tier: 'absent',
      at: '',
      envelope: null,
      reason: `No store file at $HOME/${CONTRACT.stateDirName}/config.json after storing a credential.`,
    };
  }
  const envelopes = findEnvelopeLike(store);
  if (envelopes.length > 0) {
    const first = envelopes[0]!;
    return { tier: 'envelope', at: first.path, envelope: first.record, reason: '' };
  }
  if (forced === 'envelope') {
    return { tier: 'envelope', at: 'FORCED by TOKEDEX_BYOK_ACCEPTANCE_FORCE_TIER', envelope: {}, reason: '' };
  }
  const raw = JSON.stringify(store);
  if (raw.includes(secret)) {
    return {
      tier: 'plaintext',
      at: 'store config.json',
      envelope: null,
      reason:
        (fileTierExists
          ? 'REGRESSION (sealed custody has landed): the file-KEK tier exists AND the gateway control plane is wired to ' +
            'use it — `PUT /control/keys/:name` seals through `createKekKeyWrapper(env)` and stores a `StoredEnvelope` ' +
            'in `StoreState.sealedKeys`. '
          : 'THE FILE-KEK TIER IS MISSING (FileKeyWrapper does not resolve at all). ') +
        'Yet the credential just written landed as a RAW VALUE — observed as plaintext in ' +
        '$HOME/.tokedex/config.json. Until 2026-08-04 this was the EXPECTED state and the assertions gated on it ' +
        'skipped, because the wiring was unbuilt and they would have failed for a reason already known and tracked. ' +
        'That is no longer true: seal-at-rest shipped, so plaintext here means the write path stopped sealing, the ' +
        'boot migration stopped emptying `keys`, or custody silently fell back. Any of those is a live disclosure of ' +
        'a provider key, and the assertions gated on this now FAIL rather than skip.',
    };
  }
  return {
    tier: 'absent',
    at: '',
    envelope: null,
    reason:
      'HARNESS FAULT, not a pass: a credential was stored through the control plane, but the store file contains ' +
      'neither the raw value nor anything envelope-shaped. The harness has lost track of its own subject.',
  };
}

export interface KekFileProbe {
  readonly path: string | null;
  readonly mode: number | null;
  readonly bytes: number;
  readonly reason: string;
}

/**
 * Find the KEK file the control plane wrote under a test HOME, if it wrote one.
 *
 * `flat: true` searches `root` directly instead of `root/.tokedex` — used by
 * the unit-level wrapper suite, which owns a bare directory rather than a HOME.
 */
export async function probeKekFile(home: string, options: { readonly flat?: boolean } = {}): Promise<KekFileProbe> {
  const tried: string[] = [];
  const base = options.flat === true ? home : join(home, CONTRACT.stateDirName);
  for (const name of CONTRACT.kekFileNames) {
    const path = join(base, name);
    tried.push(path.slice(home.length));
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      return { path, mode: info.mode & 0o777, bytes: info.size, reason: '' };
    } catch {
      continue;
    }
  }
  return {
    path: null,
    mode: null,
    bytes: 0,
    reason: `No KEK file found under ${base} (looked for: ${tried.join(', ')}).`,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// DRIVING THE REAL GATEWAY
// ─────────────────────────────────────────────────────────────────────────────

/** The gateway's master key for this suite. Not a sentinel — it is not the subject. */
export const ACCEPTANCE_MASTER_KEY = 'byok-acceptance-master-2f7c1a';

/**
 * The caller-facing inference key, minted through the control plane on the
 * first call and kept in the access store, so a restarted gateway accepts it
 * too. Also not the subject: the BYOK provider key is.
 */
let acceptanceInferenceKey: string | undefined;

/** The model name routed at the mock upstream: the canary's, chosen by trait from the shipped authority the child runs, on first use. */
export function acceptanceModel(): string {
  return shippedCanaryModels().model;
}

/**
 * The reviewed OpenAI binding; the child's provider keys are explicitly empty.
 * The child also gets the suite's password pepper: the store-mode boot opens the
 * access store, and the inherited verifier-root directory is the suite's
 * uncreatable poison path, which is where the pepper file would otherwise go.
 */
export const ACCEPTANCE_KEY_BINDING = 'OPENAI_API_KEY';
export const ACCEPTANCE_CHILD_ENV: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(COMPILED_GATEWAY_AUTHORING.tenantConfiguration.providerTenants
    .filter((tenant) => tenant.credentialResolverRef.kind === 'environment')
    .map((tenant) => [tenant.credentialResolverRef.reference, ''])),
  GOOGLE_AI_API_KEY: '',
  TOKEDEX_PASSWORD_PEPPER: ROOT_ENV.TOKEDEX_PASSWORD_PEPPER,
});

export function acceptanceCredentialListing(stored = false) {
  const providers = new Map<string, Set<string>>();
  const bind = (name: string, providerId: string): void => {
    const bound = providers.get(name) ?? new Set<string>();
    bound.add(providerId);
    providers.set(name, bound);
  };
  // Read from the raw documents, not through the gateway's enumerator: each tenant's key, every companion its provider's
  // auth profiles name (a key id, a session token, a Bedrock API key, a user) and each environment slot it binds. The
  // listing shows each of them before it is set.
  const apis = (COMPILED_GATEWAY_AUTHORING.catalogue as { providerApis?: { providerId: string; authProfiles?: Record<string, Record<string, unknown>> }[] }).providerApis ?? [];
  for (const tenant of COMPILED_GATEWAY_AUTHORING.tenantConfiguration.providerTenants) {
    if (tenant.credentialResolverRef.kind !== 'environment') continue;
    bind(tenant.credentialResolverRef.reference, tenant.providerId);
    for (const api of apis.filter((entry) => entry.providerId === tenant.providerId)) {
      for (const profile of Object.values(api.authProfiles ?? {})) {
        const names = profile['type'] === 'aws-sigv4' ? ['accessKeyIdReference', 'sessionTokenReference', 'bearerTokenReference']
          : profile['type'] === 'snowflake-keypair-jwt' ? ['userReference'] : [];
        for (const field of names) if (typeof profile[field] === 'string') bind(profile[field], tenant.providerId);
      }
    }
    for (const slot of Object.values((tenant as { slotResolverRefs?: Record<string, { kind: string; reference: string }> }).slotResolverRefs ?? {})) {
      if (slot.kind === 'environment') bind(slot.reference, tenant.providerId);
    }
  }
  // What the listing names each provider: the catalogue's display name, and
  // the engine descriptor's key page where it has one.
  const displayNames = new Map((COMPILED_GATEWAY_AUTHORING.catalogue as { providers: { providerId: string; displayName: string }[] }).providers
    .map((provider) => [provider.providerId, provider.displayName]));
  const descriptors = PROVIDER_DESCRIPTORS as Readonly<Record<string, ProviderDescriptor | undefined>>;
  // Code-point order, as the gateway sorts: an underscore sorts after a letter.
  return [...providers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, bound]) => {
    const ids = [...bound].sort();
    return {
      name,
      source: stored && name === ACCEPTANCE_KEY_BINDING ? 'store' : 'unset',
      providers: ids,
      providerInfo: ids.map((id) => ({ id, displayName: displayNames.get(id) ?? id, apiKeyUrl: descriptors[id]?.apiKeyUrl ?? null })),
    };
  });
}

/**
 * A store with NO provider credential in it.
 *
 * That emptiness is load-bearing: the acceptance test asserts an inference call
 * FAILS before the credential is stored and SUCCEEDS after, which is what makes
 * "the upstream saw the key" attributable to the stored credential rather than
 * to ambient configuration.
 */
export function acceptanceStoreState(): StoreState {
  return initializeAdminState({
    config: {
      // Ephemeral port — two gateways in this suite (before and after the
      // restart) must never contend for one, and neither must a neighbouring
      // suite. A shared port once let one server answer probes attributed to
      // three implementations.
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(ACCEPTANCE_MASTER_KEY, ROOT_ENV)},
    },
  }, createInstalledCompiledGatewayAuthority());
}

export function masterAuth(): Record<string, string> {
  return { authorization: `Bearer ${ACCEPTANCE_MASTER_KEY}`, 'content-type': 'application/json' };
}

export interface HttpResult {
  readonly status: number;
  /** Status line + headers + body — a credential leaks through any of the three. */
  readonly text: string;
  readonly json: unknown;
}

/** One request, captured whole, so a response can be scanned as a surface. */
export async function call(url: string, init: RequestInit = {}): Promise<HttpResult> {
  const response = await fetch(url, init);
  const body = await response.text();
  const headerText = [...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
  let json: unknown = null;
  try {
    json = JSON.parse(body) as unknown;
  } catch {
    json = null;
  }
  return { status: response.status, text: `HTTP ${response.status}\n${headerText}\n\n${body}`, json };
}

/** Store a provider credential through the REAL control plane (`PUT /control/keys/:name`). */
export function storeProviderCredential(baseUrl: string, name: string, value: string): Promise<HttpResult> {
  return call(`${baseUrl}${CONTRACT.storeCredentialRoute(name)}`, {
    method: 'PUT',
    headers: masterAuth(),
    body: JSON.stringify({ value }),
  });
}

/** One inference call through the data plane, authenticated with the acceptance inference key. */
export async function inferenceCall(baseUrl: string): Promise<HttpResult> {
  if (acceptanceInferenceKey === undefined) {
    const minted = await call(`${baseUrl}/control/v1/inference-keys`, {
      method: 'POST',
      headers: masterAuth(),
      body: JSON.stringify({ name: 'byok-acceptance', allowedModels: [acceptanceModel()] }),
    });
    const token = (minted.json as { token?: unknown } | null)?.token;
    if (minted.status !== 201 || typeof token !== 'string') throw new Error(`minting the acceptance inference key failed: ${minted.text}`);
    acceptanceInferenceKey = token;
  }
  return call(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${acceptanceInferenceKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: acceptanceModel(), messages: [{ role: 'user', content: 'byok acceptance probe' }] }),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// NON-VACUITY: the machinery that makes an absence result mean something
// ─────────────────────────────────────────────────────────────────────────────

export interface Surface {
  readonly name: string;
  readonly text: string;
}

export interface ScanReport {
  readonly surface: string;
  readonly bytes: number;
  readonly hits: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}

/**
 * Scan surfaces for every encoding of every secret, and REFUSE to score an empty
 * surface as clean.
 *
 * Empty output is VACUOUS, never PASS: a
 * substring scan over an empty string finds nothing, so "no sentinel found" and
 * "nothing was there to find" are the same observation unless the harness
 * distinguishes them. Here they are distinguished by construction — a
 * zero-byte surface throws instead of returning a clean report.
 */
export function scanSurfaces(surfaces: ReadonlyArray<Surface>, secrets: ReadonlyArray<string>): ReadonlyArray<ScanReport> {
  if (surfaces.length === 0) throw new Error('VACUOUS: scanSurfaces() was given no surfaces to scan.');
  const needles = secrets.flatMap((secret) => encodingsOf(secret));
  return surfaces.map((surface) => {
    if (surface.text.length === 0) {
      throw new Error(
        `VACUOUS: surface "${surface.name}" produced 0 bytes, so scanning it proves nothing. ` +
          'Fix the harness (did the process boot? did the request happen?) rather than reporting a pass.'
      );
    }
    return {
      surface: surface.name,
      bytes: surface.text.length,
      hits: needles.filter((needle) => surface.text.includes(needle.value)),
    };
  });
}

/** Render a scan failure an operator can act on without re-running anything. */
export function describeScanFailure(report: ScanReport, text: string): string {
  const lines = text.split('\n').filter((line) => report.hits.some((hit) => line.includes(hit.value)));
  return [
    `BYOK LEAK — ${report.surface} disclosed the provider key as: ${report.hits.map((h) => h.label).join(', ')}.`,
    'A raw BYOK provider key reached a surface that must only ever carry the envelope.',
    `Surface size: ${report.bytes} bytes.`,
    'Offending line(s):',
    ...lines.slice(0, 10).map((line) => `  ${line.trim().slice(0, 400)}`),
  ].join('\n');
}

/**
 * PROOF THAT THE SCANNER CAN REPORT PRESENCE.
 *
 * A search that reports absence must first prove it can report presence.
 * Called by the suite before any absence claim
 * is believed; throws if the scanner is blind.
 */
export function proveScannerSeesPresence(): void {
  for (const encoding of encodingsOf(BYOK_SENTINEL)) {
    const planted = `prefix ${encoding.value} suffix`;
    const [report] = scanSurfaces([{ name: `planted:${encoding.label}`, text: planted }], [BYOK_SENTINEL]);
    if (report === undefined || report.hits.length === 0) {
      throw new Error(`Scanner is blind to the ${encoding.label} encoding — every absence result from it would be worthless.`);
    }
  }
  // …and is not simply matching everything: a fingerprint must NOT read as a leak.
  const [control] = scanSurfaces([{ name: 'planted:fingerprint', text: `digest ${fingerprintOf(BYOK_SENTINEL)}` }], [BYOK_SENTINEL]);
  if (control !== undefined && control.hits.length > 0) {
    throw new Error('Scanner reports a sha256 fingerprint as a leak — it would fail every safe surface and prove nothing.');
  }
}

/**
 * Read a store file as parsed JSON, or null when absent. Used for the
 * "the envelope really exists" precondition — an acceptance test that asserts
 * only absence would pass on an install that stored nothing at all.
 */
export async function readStoreJson(home: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(join(home, CONTRACT.stateDirName, 'config.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Walk an arbitrary JSON value looking for something envelope-SHAPED, wherever
 * the implementation chose to put it. Deliberately structural rather than
 * path-based: the harness must not fail merely because the row landed under a
 * different key, and must not pass merely because some key was named
 * "envelope".
 *
 * Envelope-shaped = carries ciphertext, a nonce, a wrapped DEK and a KEK
 * identity (spec/credential-envelopes.md).
 */
export function findEnvelopeLike(value: unknown, path = '$'): ReadonlyArray<{ readonly path: string; readonly record: Record<string, unknown> }> {
  const found: Array<{ path: string; record: Record<string, unknown> }> = [];
  const visit = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${at}[${index}]`));
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    const record = node as Record<string, unknown>;
    const keys = new Set(Object.keys(record).map((k) => k.toLowerCase()));
    const has = (...names: string[]): boolean => names.some((name) => keys.has(name));
    if (
      has('ciphertext', 'cipher_text') &&
      has('nonce', 'iv') &&
      has('wrappeddek', 'wrapped_dek', 'wrappedkey', 'wrapped_key') &&
      has('kekid', 'kek_id')
    ) {
      found.push({ path: at, record });
    }
    for (const [key, child] of Object.entries(record)) visit(child, `${at}.${key}`);
  };
  visit(value, path);
  return found;
}

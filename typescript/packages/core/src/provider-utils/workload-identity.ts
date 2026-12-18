import type { AwsCredentials } from './aws-sigv4.js';
import { stsCredentials, stsErrorCode } from './aws-sts.js';
import { ConfigurationError } from '../errors.js';
import { whileActive } from '../internal/cancellation.js';
import { CredentialExchangeError, isCredentialExchangeError, oauthErrorCode, postTokenRequest } from './oauth2-jwt-bearer.js';
import type { RequestAuthorizationContext } from './request-authorization.js';
import type { CredentialScope } from './request-authorizers.js';

/** What every first-party workload identity federation names, whichever exchange it runs. */
export interface WorkloadIdentityProfileBase {
  /** The reviewed token endpoint; a principal never names one. */
  readonly tokenEndpoint: string;
  /** The binding that holds the principal, a JSON object. */
  readonly reference: string;
}

/** A regional STS session for signing the final Bedrock request. */
export interface AwsWorkloadIdentityProfile extends WorkloadIdentityProfileBase {
  /** The STS Query API exchange. */
  readonly exchange: 'aws-web-identity';
  /** STS takes a role instead of an OAuth scope. */
  readonly scope?: never;
  /** Only Anthropic's exchange needs a beta. */
  readonly anthropicBeta?: never;
}

/** OpenAI's federation: an RFC 8693 token exchange. */
export interface OpenAiWorkloadIdentityProfile extends WorkloadIdentityProfileBase {
  /** The exchange the token endpoint runs. */
  readonly exchange: 'openai-token-exchange';
  /** Only Anthropic's exchange needs a beta. */
  readonly anthropicBeta?: never;
  /** This exchange requests no scope. */
  readonly scope?: never;
}

/** Anthropic's federation: an RFC 7523 JWT bearer grant. */
export interface AnthropicWorkloadIdentityProfile extends WorkloadIdentityProfileBase {
  /** The exchange the token endpoint runs. */
  readonly exchange: 'anthropic-jwt-bearer';
  /** The beta Anthropic requires on API calls made with a minted token, added to the `anthropic-beta` header. */
  readonly anthropicBeta: string;
  /** This exchange requests no scope. */
  readonly scope?: never;
}

/**
 * Microsoft Entra's federation: client credentials with the identity token as
 * a federated `client_assertion`. The token endpoint holds `{tenantId}`, which
 * the principal's tenant id fills.
 */
export interface EntraWorkloadIdentityProfile extends WorkloadIdentityProfileBase {
  /** The exchange the token endpoint runs. */
  readonly exchange: 'entra-client-assertion';
  /** The scope the minted token is for, such as `https://ai.azure.com/.default`. Deployments with one scope share a token. */
  readonly scope: string;
  /** Only Anthropic's exchange needs a beta. */
  readonly anthropicBeta?: never;
}

/** Google STS federation, optionally followed by IAM service account impersonation. */
export interface GoogleWorkloadIdentityProfile extends WorkloadIdentityProfileBase {
  /** The exchange the token endpoint runs. */
  readonly exchange: 'google-sts';
  /** The Cloud Platform scope requested at both STS and IAM Credentials. */
  readonly scope: string;
  /** Only Anthropic's exchange needs a beta. */
  readonly anthropicBeta?: never;
}

/**
 * A first-party provider's workload identity federation: which exchange it
 * runs, at which reviewed token endpoint, and the binding that holds the
 * principal. Only a reviewed trusted implementation carries one.
 */
export type WorkloadIdentityProfile = OpenAiWorkloadIdentityProfile | AnthropicWorkloadIdentityProfile | EntraWorkloadIdentityProfile | AwsWorkloadIdentityProfile | GoogleWorkloadIdentityProfile;

/** The reviewed exchanges a principal can name. */
export type WorkloadIdentityExchange = WorkloadIdentityProfile['exchange'];

/**
 * The identity tokens a deployer made available, by name. Each source is
 * bound to one binding, so two principals never share one assertion stream,
 * and a principal can only name a source its own binding was given.
 */
export interface IdentitySources {
  /** Whether the deployer bound this source to this binding. Reads nothing. */
  bound(source: string, binding: string): boolean;
  /** The source's current identity token. */
  read(source: string): Promise<string>;
}

/** A principal: the provider-side ids its exchange reads, and the name of the source its identity token comes from. */
export interface WorkloadIdentityPrincipal {
  /** The exchange the principal is for. */
  readonly exchange: WorkloadIdentityExchange;
  /** The deployer's identity source its identity token comes from. */
  readonly source: string;
  /** The ids, by the principal's own field names, in schema order. */
  readonly ids: Readonly<Record<string, string>>;
}

/** A parsed principal, or why it is refused. */
export type ParsedWorkloadIdentityPrincipal =
  | { readonly principal: WorkloadIdentityPrincipal; readonly refused?: undefined }
  | { readonly principal?: undefined; readonly refused: string };

// Each exchange's principal fields beside `source`, and the token request field each id is sent as.
const PRINCIPAL_FIELDS: Readonly<Record<WorkloadIdentityExchange, { readonly required: Readonly<Record<string, string>>; readonly optional: Readonly<Record<string, string>> }>> = {
  'aws-web-identity': { required: { roleArn: 'RoleArn' }, optional: { roleSessionName: 'RoleSessionName' } },
  // https://developers.openai.com/api/reference/workload-identity-federation; openai-node sends client_id where the identity provider requires one.
  'openai-token-exchange': { required: { identityProviderId: 'identity_provider_id', serviceAccountId: 'service_account_id' }, optional: { clientId: 'client_id' } },
  // https://platform.claude.com/docs/en/manage-claude/wif-reference
  'anthropic-jwt-bearer': {
    required: { organizationId: 'organization_id', federationRuleId: 'federation_rule_id' },
    optional: { serviceAccountId: 'service_account_id', workspaceId: 'workspace_id' },
  },
  'google-sts': { required: { projectNumber: 'projectNumber', poolId: 'poolId', providerId: 'providerId' }, optional: { serviceAccountEmail: 'serviceAccountEmail' } },
  // https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow; the tenant id goes in the token endpoint's path.
  'entra-client-assertion': { required: { tenantId: 'tenant', clientId: 'client_id' }, optional: {} },
};

const ID = /^[\x21-\x7e]{1,256}$/u;
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
// A field that goes into a URL has its own, narrower pattern.
// Google reserves gcp- for its own pools and providers.
const POOL_OR_PROVIDER = /^(?!gcp-)[a-z0-9-]{4,32}$/u;
// User-managed, Compute Engine default and App Engine default service accounts.
const SERVICE_ACCOUNT = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam|[0-9]{1,20}-compute@developer|[a-z][a-z0-9-]{4,28}[a-z0-9]@appspot)\.gserviceaccount\.com$/u;
const FIELD_PATTERNS: Readonly<Partial<Record<WorkloadIdentityExchange, Readonly<Record<string, RegExp>>>>> = {
  'aws-web-identity': {
    roleArn: /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/u,
    roleSessionName: /^[\w+=,.@-]{2,64}$/u,
  },
  'google-sts': { projectNumber: /^[0-9]{1,20}$/u, poolId: POOL_OR_PROVIDER, providerId: POOL_OR_PROVIDER, serviceAccountEmail: SERVICE_ACCOUNT },
  'entra-client-assertion': { tenantId: GUID, clientId: GUID },
};
/** Only public AWS regions can exchange a projected assertion with STS. */
export function publicAwsRegion(region: string): boolean {
  return /^(?:af|ap|ca|eu|il|me|mx|sa|us)-(?:central|east|north|northeast|northwest|south|southeast|southwest|west)-\d{1,2}$/u.test(region);
}

const SOURCE = /^[a-z0-9][a-z0-9._-]{0,62}$/u;

/** Which credential a Provider with a first-party workload identity authorizes with. */
export interface WorkloadIdentityUse {
  /** The principal authorizes, and nothing else does. Otherwise the key does. */
  readonly principal: boolean;
  /** A key is set but ignored, because a principal is set. */
  readonly keyIgnored: boolean;
}

/**
 * Whether a principal is set: any non-empty value. A value of only whitespace
 * is set, and is refused as an invalid principal, so it never makes way for the
 * key. A host that stores principals counts a stored one as set even while it
 * cannot read it.
 */
export function workloadIdentityPrincipalSet(value: string | undefined): value is string {
  return value !== undefined && value !== '';
}

/**
 * The one rule readiness, request authorization and the credential view share:
 * a principal that is set (`workloadIdentityPrincipalSet`) is used, even where
 * this host cannot read it or mint for it, and the key beside it is ignored,
 * never a fallback. Without one, the key is used. A key pool beside a
 * principal is ignored too, but still decides which workspaces get the
 * Provider: the principal is used in its place only there.
 */
export function workloadIdentityUse(principalSet: boolean, keySet = false): WorkloadIdentityUse {
  return { principal: principalSet, keyIgnored: principalSet && keySet };
}

/**
 * Why this host cannot mint for a principal, or undefined when it can: `invalid`
 * when it does not parse, `unbound` when no source of the name it gives is bound
 * to its binding (or the host declares no sources).
 */
export function workloadIdentityRefusal(sources: Pick<IdentitySources, 'bound'> | undefined, profile: Pick<WorkloadIdentityProfile, 'exchange' | 'reference'>, text: string): 'invalid' | 'unbound' | undefined {
  const { principal } = parseWorkloadIdentityPrincipal(profile.exchange, text);
  if (principal === undefined) return 'invalid';
  return sources?.bound(principal.source, profile.reference) === true ? undefined : 'unbound';
}

/**
 * Reads a principal, or returns why it is refused. The reason names only the
 * schema's own fields, never a key or value the writer supplied.
 */
export function parseWorkloadIdentityPrincipal(exchange: WorkloadIdentityExchange, text: string): ParsedWorkloadIdentityPrincipal {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { refused: 'the workload identity principal is not one JSON object' }; }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { refused: 'the workload identity principal is not one JSON object' };
  const record = value as Record<string, unknown>;
  const fields = PRINCIPAL_FIELDS[exchange];
  const names = ['source', ...Object.keys(fields.required), ...Object.keys(fields.optional)];
  if (Object.keys(record).some((key) => !names.includes(key))) {
    return { refused: `the workload identity principal has a field it does not read; it reads ${names.join(', ')}` };
  }
  for (const name of ['source', ...Object.keys(fields.required)]) if (record[name] === undefined) return { refused: `the workload identity principal needs ${name}` };
  const ids: Record<string, string> = {};
  for (const name of names) {
    const field = record[name];
    if (field === undefined) continue;
    if (typeof field !== 'string' || !(name === 'source' ? SOURCE : FIELD_PATTERNS[exchange]?.[name] ?? ID).test(field)) return { refused: `the workload identity principal's ${name} is not valid` };
    if (name !== 'source') ids[name] = field;
  }
  return { principal: { exchange, source: record['source'] as string, ids } };
}

/** What a minter is built with. */
export interface WorkloadIdentityMinterOptions {
  /** The only transport the exchange uses. */
  readonly fetch: typeof fetch;
  /** The deployer's identity sources. */
  readonly sources: IdentitySources;
  /** Milliseconds since the epoch; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Told each time a binding's minting changes state: why it fails, or that it
   * minted again. Messages name only the binding, the source and a closed reason.
   */
  readonly report?: (message: string) => void;
}

/** Mints and caches provider tokens for principals. Create one per process, so a store change never mints again. */
export interface WorkloadIdentityMinter {
  /** Whether this principal parses and names a source the deployer bound to its binding. Reads no token. */
  admits(profile: WorkloadIdentityProfile, principal: string): boolean;
  /** A temporary signing credential from the request's region. */
  aws(profile: AwsWorkloadIdentityProfile, region: string, scope: CredentialScope, candidateId: string, principal: string, context: RequestAuthorizationContext): Promise<Required<AwsCredentials>>;
  /** A minted token for the principal, from the cache while it is fresh. */
  token(profile: WorkloadIdentityProfile, scope: CredentialScope, candidateId: string, principal: string, context: RequestAuthorizationContext): Promise<string>;
  /** Resolves once every refresh now in flight, including one running behind a request, has finished. */
  settled(): Promise<void>;
}

// The whole mint, the source read and the exchange together.
const MINT_TIMEOUT_MS = 30_000;
// Refresh skew before the hard deadline, at most half the token's lifetime: OpenAI's own SDK refreshes 1200 s early, and Entra takes the same.
// Anthropic refreshes at half its token's life, so a failed refresh still meets the next rotation of a single-use identity token.
const REFRESH_SKEW_MS: Readonly<Record<WorkloadIdentityExchange, number>> = { 'openai-token-exchange': 1_200_000, 'anthropic-jwt-bearer': Infinity, 'entra-client-assertion': 1_200_000, 'aws-web-identity': 1_200_000, 'google-sts': 1_200_000 };
// OpenAI documents at most an hour; Entra 60 to 90 minutes, so 24 h only bounds a bad answer.
const MAX_LIFETIME_MS: Readonly<Record<WorkloadIdentityExchange, number>> = { 'openai-token-exchange': 3600_000, 'anthropic-jwt-bearer': 24 * 3600_000, 'entra-client-assertion': 24 * 3600_000, 'aws-web-identity': 12 * 3600_000, 'google-sts': 12 * 3600_000 };
// Anthropic accepts an identity token carrying a `jti` once per issuer.
const SINGLE_USE: Readonly<Record<WorkloadIdentityExchange, boolean>> = { 'openai-token-exchange': false, 'anthropic-jwt-bearer': true, 'entra-client-assertion': false, 'aws-web-identity': false, 'google-sts': false };
// Unexpired identity tokens a single-use source may have exchanged; past this the source fails closed.
const MAX_SPENT_PER_SOURCE = 64;
// A spent identity token is remembered this long past its `exp`, for the issuer's clock skew.
const SPENT_SKEW_MS = 300_000;
// The hard deadline is this long before the provider's own expiry.
const EXPIRY_MARGIN_MS = 30_000;
// A failed exchange or source read is not tried again sooner than this, and a valid token's source is checked no more often.
const RETRY_INTERVAL_MS = 10_000;
const MAX_ENTRIES = 256;
const MAX_ASSERTION_BYTES = 16 * 1024;

interface MintedToken {
  readonly credential: string | Required<AwsCredentials>;
  readonly softAt: number;
  readonly hardAt: number;
  // The digest of the identity token this one was minted from.
  readonly from: string;
}

interface Entry {
  token?: MintedToken;
  pending?: Promise<MintedToken>;
  // While a valid token is held past its soft deadline: when its source is next checked.
  nextCheckAt: number;
  // After a failure: when the next attempt may start (ten seconds after the exchange was sent, or after the source failed), and the failure answered until then.
  retryAt: number;
  failure?: unknown;
}

function configuration(message: string): never {
  throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message });
}

const encoder = new TextEncoder();

async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function wireIds(principal: WorkloadIdentityPrincipal): Record<string, string> {
  const fields = PRINCIPAL_FIELDS[principal.exchange];
  const wire = { ...fields.required, ...fields.optional } as Readonly<Record<string, string>>;
  return Object.fromEntries(Object.entries(principal.ids).map(([name, id]) => [wire[name]!, id]));
}

// The betas Anthropic's SDK sends on the exchange (src/lib/credentials/oidc-federation.ts).
const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';
const ANTHROPIC_FEDERATION_BETA = 'oidc-federation-2026-04-01';

function request(profile: WorkloadIdentityProfile, principal: WorkloadIdentityPrincipal, assertion: string): { readonly url: string; readonly headers: Readonly<Record<string, string>>; readonly body: string } {
  if (profile.exchange === 'aws-web-identity') {
    return {
      url: profile.tokenEndpoint,
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/xml' },
      body: new URLSearchParams({
        Action: 'AssumeRoleWithWebIdentity', Version: '2011-06-15', RoleArn: principal.ids['roleArn']!,
        RoleSessionName: principal.ids['roleSessionName'] ?? 'tokedex', WebIdentityToken: assertion,
      }).toString(),
    };
  }
  if (profile.exchange === 'google-sts') {
    const { projectNumber, poolId, providerId } = principal.ids;
    return {
      url: profile.tokenEndpoint,
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        audience: `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${poolId}/providers/${providerId}`,
        scope: profile.scope,
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        subject_token: assertion,
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      }).toString(),
    };
  }
  if (profile.exchange === 'entra-client-assertion') {
    return {
      url: profile.tokenEndpoint.replace('{tenantId}', encodeURIComponent(principal.ids['tenantId']!)),
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        client_id: principal.ids['clientId']!,
        scope: profile.scope,
        grant_type: 'client_credentials',
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: assertion,
      }).toString(),
    };
  }
  if (principal.exchange === 'anthropic-jwt-bearer') {
    return {
      url: profile.tokenEndpoint,
      headers: { 'content-type': 'application/json', accept: 'application/json', 'anthropic-beta': [ANTHROPIC_OAUTH_BETA, ANTHROPIC_FEDERATION_BETA].join(',') },
      body: JSON.stringify({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion, ...wireIds(principal) }),
    };
  }
  return {
    url: profile.tokenEndpoint,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: assertion,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      ...wireIds(principal),
    }),
  };
}

// How long a spent identity token must be remembered: until its unverified `exp`, or for good when it has none.
function spentUntil(assertion: string): number {
  try {
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(assertion.split('.')[1]!.replace(/-/gu, '+').replace(/_/gu, '/')), (c) => c.charCodeAt(0)))) as { exp?: unknown };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) return payload.exp * 1000 + SPENT_SKEW_MS;
  } catch { /* not a readable JWT */ }
  return Infinity;
}

// The token endpoint answered: the identity token was refused, so it was not used up.
function answered(error: unknown): boolean {
  return isCredentialExchangeError(error) && (error.reason === 'http-status' || error.reason === 'redirect');
}

// The provider's expiry in milliseconds: the earlier of `expires_at` (seconds since the epoch) and `expires_in`.
function expiryOf(body: Record<string, unknown>, sentAt: number): number {
  const { expires_at: expiresAt, expires_in: expiresIn } = body;
  const absolute = typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) ? expiresAt * 1000 : undefined;
  const relative = typeof expiresIn === 'number' && Number.isSafeInteger(expiresIn) ? sentAt + expiresIn * 1000 : undefined;
  if (absolute === undefined && relative === undefined) throw new CredentialExchangeError('malformed-response');
  return Math.min(absolute ?? Infinity, relative ?? Infinity);
}

// IAM returns a UTC protobuf Timestamp. Date.parse alone normalises invalid dates.
function iamExpiry(value: unknown): number {
  if (typeof value === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z$/u.test(value)) {
    const expiry = Date.parse(value);
    if (Number.isFinite(expiry) && new Date(expiry).toISOString().slice(0, 19) === value.slice(0, 19)) return expiry;
  }
  throw new CredentialExchangeError('malformed-response');
}

function minted(text: string, exchange: WorkloadIdentityExchange, from: string, sentAt: number, now: number, impersonated = false): MintedToken {
  if (exchange === 'aws-web-identity') {
    const { credentials, expiry } = stsCredentials(text);
    return issuedCredential(credentials, expiry, exchange, from, sentAt, now);
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new CredentialExchangeError('malformed-response'); }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new CredentialExchangeError('malformed-response');
  const record = body as Record<string, unknown>;
  const accessToken = impersonated ? record['accessToken'] : record['access_token'];
  const tokenType = record['token_type'];
  const sts = exchange === 'google-sts' && !impersonated;
  if (sts && (tokenType === undefined || !Number.isSafeInteger(record['expires_in'])
    || (record['issued_token_type'] !== undefined && record['issued_token_type'] !== 'urn:ietf:params:oauth:token-type:access_token'))) {
    throw new CredentialExchangeError('malformed-response');
  }
  if (typeof accessToken !== 'string' || accessToken.length > (sts ? 12 * 1024 : 8192) || !/^[\x21-\x7e]+$/u.test(accessToken)
    || (tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer'))) {
    throw new CredentialExchangeError('malformed-response');
  }
  return issuedCredential(accessToken, impersonated ? iamExpiry(record['expireTime']) : expiryOf(record, sentAt), exchange, from, sentAt, now);
}

function issuedCredential(credential: MintedToken['credential'], expires: number, exchange: WorkloadIdentityExchange, from: string, sentAt: number, now: number): MintedToken {
  const expiry = Math.min(expires, sentAt + MAX_LIFETIME_MS[exchange]);
  const hardAt = expiry - EXPIRY_MARGIN_MS;
  // A token whose cut-off passed while it was being issued is never served.
  if (hardAt <= now) throw new CredentialExchangeError('malformed-response');
  const softAt = hardAt - Math.min(REFRESH_SKEW_MS[exchange], (hardAt - sentAt) / 2);
  return { credential, softAt, hardAt, from };
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CredentialExchangeError('timeout')), Math.max(0, ms)); });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/**
 * The token minter. A token is served until its soft deadline; then the
 * source is read again and its token exchanged, in the background while the
 * held token is still valid, even when the identity token is unchanged. Only a
 * single-use exchange keeps the held token while its identity token is
 * unchanged, since that identity token cannot be sent again. Without a valid token, every
 * attempt exchanges, no sooner than ten seconds after the last, and until
 * then the last attempt's failure is answered again. Concurrent requests share
 * one exchange. An upstream refusal of a minted token never evicts it.
 */
export function createWorkloadIdentityMinter(options: WorkloadIdentityMinterOptions): WorkloadIdentityMinter {
  if (typeof options.fetch !== 'function' || typeof options.sources?.read !== 'function' || typeof options.sources.bound !== 'function') {
    configuration('workload identity requires a fetch and identity sources');
  }
  const now = options.now ?? Date.now;
  const cache = new Map<string, Entry>();
  const inFlight = new Set<Promise<MintedToken>>();
  // For a single-use exchange: each source's identity tokens that were accepted, or whose exchange had no answer, until they expire.
  const spent = new Map<string, Map<string, number>>();
  const spentOf = (source: string) => {
    let used = spent.get(source);
    if (used === undefined) spent.set(source, used = new Map());
    const at = now();
    for (const [key, until] of used) if (until <= at) used.delete(key);
    return used;
  };
  // The last state reported per binding, so a state is reported once.
  const reported = new Map<string, string>();
  const report = (binding: string, state: string) => {
    if (reported.get(binding) === state) return;
    reported.set(binding, state);
    try { options.report?.(`workload identity for ${binding}: ${state}`); } catch { /* reporting never changes minting */ }
  };
  const reasonOf = (error: unknown) => error instanceof Error ? error.message : 'failed';

  const admit = (key: string, entry: Entry) => {
    if (cache.size >= MAX_ENTRIES) {
      const at = now();
      // Only an expired, idle entry is ever evicted.
      for (const [existingKey, existing] of cache) {
        if (existing.pending === undefined && (existing.token === undefined || existing.token.hardAt <= at)) cache.delete(existingKey);
      }
      if (cache.size >= MAX_ENTRIES) configuration('workload identity token cache is full');
    }
    cache.set(key, entry);
  };

  const refresh = (profile: WorkloadIdentityProfile, principal: WorkloadIdentityPrincipal, entry: Entry, context: RequestAuthorizationContext): Promise<MintedToken> => {
    const deadline = now() + MINT_TIMEOUT_MS;
    let sentAt: number | undefined;
    const pending = (async () => {
      let assertion: string;
      try {
        assertion = (await within(Promise.resolve().then(() => options.sources.read(principal.source)), deadline - now())).trim();
      } catch (error) {
        if (isCredentialExchangeError(error)) throw error;
        throw new CredentialExchangeError('source-unavailable');
      }
      if (assertion === '' || encoder.encode(assertion).byteLength > MAX_ASSERTION_BYTES || /[\s\u0000-\u001f\u007f]/u.test(assertion)) {
        throw new CredentialExchangeError('source-unavailable');
      }
      context.registerSensitiveValues(assertion);
      const from = await digest(assertion);
      const held = entry.token;
      // A single-use exchange cannot send this identity token again, so the token it minted is kept.
      if (SINGLE_USE[profile.exchange] && held !== undefined && held.from === from && now() < held.hardAt) return held;
      sentAt = now();
      if (sentAt >= deadline) throw new CredentialExchangeError('timeout');
      const used = SINGLE_USE[profile.exchange] ? spentOf(principal.source) : undefined;
      if (used !== undefined) {
        if (used.has(from)) throw new CredentialExchangeError('identity-token-spent');
        if (used.size >= MAX_SPENT_PER_SOURCE) configuration(`workload identity source ${principal.source} has too many unexpired exchanged tokens`);
        // Reserved before it is sent, so no other principal on this source sends it meanwhile.
        used.set(from, spentUntil(assertion));
      }
      try {
        const { url, ...init } = request(profile, principal, assertion);
        const text = await postTokenRequest(options.fetch, url, init, deadline - sentAt, profile.exchange === 'entra-client-assertion' ? oauthErrorCode : profile.exchange === 'aws-web-identity' ? stsErrorCode : undefined);
        const received = now();
        if (received >= deadline) throw new CredentialExchangeError('timeout');
        const token = minted(text, profile.exchange, from, sentAt, received);
        const email = principal.ids['serviceAccountEmail'];
        if (profile.exchange !== 'google-sts' || email === undefined) return token;
        // The intermediate bearer authorizes only IAM. Never cache it or return it on failure.
        if (typeof token.credential !== 'string') throw new CredentialExchangeError('malformed-response');
        context.registerSensitiveValues(token.credential);
        const endpoint = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(email)}:generateAccessToken`;
        sentAt = now();
        if (sentAt >= deadline) throw new CredentialExchangeError('timeout');
        const answer = await postTokenRequest(options.fetch, endpoint, {
          headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token.credential}` },
          body: JSON.stringify({ scope: [profile.scope] }),
        }, deadline - sentAt);
        const finished = now();
        if (finished >= deadline) throw new CredentialExchangeError('timeout');
        return minted(answer, profile.exchange, from, sentAt, finished, true);
      } catch (error) {
        // Only an answer that refused it leaves the identity token unused; a lost or accepted exchange used it up.
        if (used !== undefined && answered(error)) used.delete(from);
        throw error;
      }
    })().then((token) => {
      if (entry.pending === pending) delete entry.pending;
      delete entry.failure;
      entry.retryAt = 0;
      if (token !== entry.token) report(profile.reference, 'minted');
      entry.token = token;
      return token;
    }, (error: unknown) => {
      if (entry.pending === pending) delete entry.pending;
      entry.failure = error;
      entry.retryAt = (sentAt ?? now()) + RETRY_INTERVAL_MS;
      report(profile.reference, `source ${principal.source}: ${reasonOf(error)}`);
      throw error;
    });
    entry.pending = pending;
    inFlight.add(pending);
    void pending.catch(() => undefined).finally(() => inFlight.delete(pending));
    return pending;
  };

  const token = async (profile: WorkloadIdentityProfile, key: string, principal: WorkloadIdentityPrincipal, context: RequestAuthorizationContext): Promise<MintedToken> => {
    let entry = cache.get(key);
    if (entry === undefined) {
      entry = { nextCheckAt: 0, retryAt: 0 };
      admit(key, entry);
    }
    const at = now();
    const current = entry.token !== undefined && at < entry.token.hardAt ? entry.token : undefined;
    if (current !== undefined && at < current.softAt) return current;
    if (entry.pending !== undefined) return current ?? entry.pending;
    if (current !== undefined) {
      // The refresh runs behind this request; the held token answers it.
      if (at >= entry.nextCheckAt && at >= entry.retryAt) {
        entry.nextCheckAt = at + RETRY_INTERVAL_MS;
        void refresh(profile, principal, entry, context);
      }
      return current;
    }
    // No valid token: the last failure answers until its retry is due, so a Group fails over on its class.
    if (at < entry.retryAt && entry.failure !== undefined) throw entry.failure;
    return refresh(profile, principal, entry, context);
  };

  const parsed = (profile: WorkloadIdentityProfile, text: string): WorkloadIdentityPrincipal => {
    const { principal, refused } = parseWorkloadIdentityPrincipal(profile.exchange, text);
    if (refused !== undefined) {
      report(profile.reference, refused);
      configuration(refused);
    }
    if (!options.sources.bound(principal.source, profile.reference)) {
      const message = `workload identity source ${principal.source} is not bound to ${profile.reference}`;
      report(profile.reference, message);
      configuration(message);
    }
    return principal;
  };

  const issue = async (profile: WorkloadIdentityProfile, scope: CredentialScope, candidateId: string, text: string, context: RequestAuthorizationContext) => {
    const principal = parsed(profile, text);
    // The resolved STS endpoint partitions sessions by region.
    const key = JSON.stringify([scope.tenantId, scope.providerTenantId, scope.reference, candidateId, profile.exchange, profile.tokenEndpoint, profile.scope ?? null, profile.reference, await digest(JSON.stringify(principal))]);
    const issued = await whileActive(context.signal, () => token(profile, key, principal, context));
    if (issued.hardAt <= now()) throw new CredentialExchangeError('malformed-response');
    return issued.credential;
  };

  return {
    async settled() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
    admits(profile, text) {
      return workloadIdentityRefusal(options.sources, profile, text) === undefined;
    },
    async aws(profile, region, scope, candidateId, text, context) {
      if (profile.tokenEndpoint !== 'https://sts.{region}.amazonaws.com/' || !publicAwsRegion(region)) configuration('invalid STS endpoint');
      const session = await issue({ ...profile, tokenEndpoint: profile.tokenEndpoint.replace('{region}', region) }, scope, candidateId, text, context);
      if (typeof session === 'string') configuration('invalid STS credential');
      context.registerSensitiveValues(session.accessKeyId, session.secretAccessKey, session.sessionToken);
      return session;
    },
    async token(profile, scope, candidateId, text, context) {
      if (profile.exchange === 'aws-web-identity') configuration('a signing credential is not a bearer token');
      const bearer = await issue(profile, scope, candidateId, text, context);
      if (typeof bearer !== 'string') configuration('invalid bearer credential');
      context.registerSensitiveValues(bearer);
      return bearer;
    },
  };
}

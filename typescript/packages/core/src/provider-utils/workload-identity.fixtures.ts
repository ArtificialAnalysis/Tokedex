// The workload identity minting cases every SDK runs. The expected values are
// written by hand, never computed by the minter, and exported with the reviewed
// bindings to conformance/vectors/workload-identity/minting.json.
import type { WorkloadIdentityExchange } from './workload-identity.js';

/** How the shared vector describes itself and its rules. */
export const WORKLOAD_IDENTITY_VECTOR_NOTE =
  'Workload identity federation minting, shared by every SDK. `bindings` is the reviewed table: only a deployment of that trusted implementation, '
  + 'of that Provider, at that origin mints, and a principal is read from `reference`. `principals` lists how a principal is parsed: its source and ids '
  + 'by field name, or the exact refusal. Each script runs one minter (a `restart` step starts a new one, as a restarted process does) over one identity '
  + 'source named `pod`, bound to the binding, on a clock starting at `startMs`; requests go to the script\'s resolved `origin`, and exchanges to its `tokenUrl`. Each step first advances the clock by `advanceMs`, sets the source\'s '
  + 'identity token when `token` is given, makes each source read during the step advance the clock by `readMs` (0 when absent), authorizes one request whose headers are `requestHeaders` for the script\'s static profile, then waits until '
  + 'the minter has no refresh in flight. The mock issuer answers each exchange as follows: with `issuerStatus` when the step gives one; by failing the '
  + 'request with no answer when the step gives `issuerFailure: network`; with `issuerBody` as that status\'s JSON body when the step gives one ({"error":"fixture"} otherwise); for a `singleUse` script, with HTTP 401 for an identity token it '
  + 'accepted before; otherwise with {access_token: tokenPrefix + n, token_type: Bearer, expires_in: expiresIn} (and, for OpenAI, expires_at: the clock '
  + 'in seconds + expiresIn), where n counts every exchange request the script has sent. `exchange` is the exact request the step sends (the body '
  + 'compared as form fields when its content type is application/x-www-form-urlencoded, otherwise as JSON; header names lowercase), or null when it sends none. '
  + '`sent` is the complete header map sent upstream; `refused: credential-fault` is Provider/Authentication with credentialFault, `service-unavailable` '
  + 'is Provider/ServiceUnavailable and `rate-limit` is Provider/RateLimit, neither with credentialFault. Entra\'s exchange reads only the `error` field of a 400, '
  + '401 or 403 answer: `temporarily_unavailable` is service-unavailable; every other status keeps its own class. A minted Anthropic token\'s oauth beta is sent once, last, after the request\'s other betas. Messages never carry a token, an identity token or a principal value. Rules: the hard deadline is '
  + 'the earliest of expires_at, the send time + expires_in and the send time + the exchange\'s maximum lifetime (1 h for OpenAI, 24 h for Anthropic and Entra), '
  + 'less 30 s; the soft deadline is the hard one less 1200 s for OpenAI and Entra, or less half the time from sending to the hard deadline, whichever is less, and '
  + 'half that time for Anthropic. An identity token is trimmed and must be at most 16 KiB. Before the soft deadline the held token is served. Between the deadlines the held token is served, and behind the '
  + 'request the source is checked at most every 10 s and not before a failure\'s retry time, and its identity token is exchanged even when unchanged, '
  + 'except for a single-use script, where only a changed one is. With no valid token the request waits for its own refresh; the last failure answers again, with its class, until its retry time, 10 s after '
  + 'the failed exchange was sent. Anthropic accepts an identity token once, so a minter never sends one the issuer accepted or whose exchange got no '
  + 'answer, and a refresh with only such a token fails as a credential fault without sending it; a 4xx or 5xx answer leaves it unused.';

/** A principal's text, and its source and ids by field name, or the exact refusal. */
export interface WorkloadIdentityPrincipalCase {
  /** What the case shows. */
  readonly name: string;
  /** The exchange the principal is read for. */
  readonly exchange: WorkloadIdentityExchange;
  /** The principal's JSON text. */
  readonly text: string;
  /** Its source and ids, or the exact refusal. */
  readonly expected: { readonly source: string; readonly ids: Readonly<Record<string, string>> } | { readonly refused: string };
}

const OPENAI_READS = 'source, identityProviderId, serviceAccountId, clientId';
const ENTRA_TENANT = '00000000-0000-4000-8000-00000000aaaa';
const ENTRA_CLIENT = '00000000-0000-4000-8000-00000000cccc';
const OPENAI_IDS = { identityProviderId: 'idp-fixture', serviceAccountId: 'sa-fixture' };

/** How a principal's text is parsed, case by case. */
export const WORKLOAD_IDENTITY_PRINCIPAL_CASES: readonly WorkloadIdentityPrincipalCase[] = [
  { name: 'OpenAI principal', exchange: 'openai-token-exchange', text: '{"identityProviderId": "idp-fixture", "serviceAccountId": "sa-fixture", "source": "pod"}',
    expected: { source: 'pod', ids: OPENAI_IDS } },
  { name: 'formatted JSON is the same principal', exchange: 'openai-token-exchange', text: '{\n  "identityProviderId": "idp-fixture",\n  "serviceAccountId": "sa-fixture",\n  "source": "pod"\n}',
    expected: { source: 'pod', ids: OPENAI_IDS } },
  { name: 'OpenAI principal with a client id', exchange: 'openai-token-exchange', text: '{"clientId": "client-fixture", "identityProviderId": "idp-fixture", "serviceAccountId": "sa-fixture", "source": "pod"}',
    expected: { source: 'pod', ids: { ...OPENAI_IDS, clientId: 'client-fixture' } } },
  { name: 'Anthropic principal with its optional ids', exchange: 'anthropic-jwt-bearer', text: '{"organizationId": "org-fixture", "federationRuleId": "fdrl_fixture", "workspaceId": "wrkspc_fixture", "source": "pod", "serviceAccountId": "svac_fixture"}',
    expected: { source: 'pod', ids: { organizationId: 'org-fixture', federationRuleId: 'fdrl_fixture', serviceAccountId: 'svac_fixture', workspaceId: 'wrkspc_fixture' } } },
  { name: 'a field the exchange does not read', exchange: 'openai-token-exchange', text: '{"identityProviderId": "idp-fixture", "serviceAccountId": "sa-fixture", "source": "pod", "path": "/etc/passwd"}',
    expected: { refused: `the workload identity principal has a field it does not read; it reads ${OPENAI_READS}` } },
  { name: 'a missing id', exchange: 'anthropic-jwt-bearer', text: '{"organizationId": "org-fixture", "source": "pod"}',
    expected: { refused: 'the workload identity principal needs federationRuleId' } },
  { name: 'an id that is not a string', exchange: 'openai-token-exchange', text: '{"identityProviderId": "idp-fixture", "serviceAccountId": 7, "source": "pod"}',
    expected: { refused: 'the workload identity principal\'s serviceAccountId is not valid' } },
  { name: 'a source name with a path in it', exchange: 'openai-token-exchange', text: '{"identityProviderId": "idp-fixture", "serviceAccountId": "sa-fixture", "source": "../pod"}',
    expected: { refused: 'the workload identity principal\'s source is not valid' } },
  { name: 'not an object', exchange: 'openai-token-exchange', text: '["pod"]',
    expected: { refused: 'the workload identity principal is not one JSON object' } },
  { name: 'Entra principal', exchange: 'entra-client-assertion', text: `{"tenantId": "${ENTRA_TENANT}", "clientId": "${ENTRA_CLIENT}", "source": "pod"}`,
    expected: { source: 'pod', ids: { tenantId: ENTRA_TENANT, clientId: ENTRA_CLIENT } } },
  { name: 'an Entra tenant id that is not a GUID, refused before it reaches a URL', exchange: 'entra-client-assertion',
    text: `{"tenantId": "${ENTRA_TENANT}/../common", "clientId": "${ENTRA_CLIENT}", "source": "pod"}`,
    expected: { refused: 'the workload identity principal\'s tenantId is not valid' } },
  { name: 'an Entra client id that is not a GUID', exchange: 'entra-client-assertion', text: `{"tenantId": "${ENTRA_TENANT}", "clientId": "app?x=1", "source": "pod"}`,
    expected: { refused: 'the workload identity principal\'s clientId is not valid' } },
];

/** The exact token request a step sends. */
interface ExchangeRequest {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, string>>;
}

/** One step of a script; see the note. */
export interface WorkloadIdentityStep {
  /** How far the clock moves before the step. */
  readonly advanceMs: number;
  /** The source's new identity token. */
  readonly token?: string;
  /** Start a new minter, as a restarted process does. */
  readonly restart?: true;
  /** The status the issuer answers with. */
  readonly issuerStatus?: number;
  /** The JSON body the issuer answers `issuerStatus` with. */
  readonly issuerBody?: string;
  /** The issuer gives no answer. */
  readonly issuerFailure?: 'network';
  /** How far each source read moves the clock. */
  readonly readMs?: number;
  /** The exact token request the step sends, or null when it sends none. */
  readonly exchange: ExchangeRequest | null;
  /** The complete header map sent upstream. */
  readonly sent?: Readonly<Record<string, string>>;
  /** How the request is refused. */
  readonly refused?: 'credential-fault' | 'service-unavailable' | 'rate-limit';
}

/** One minter's life over one source; see the note. */
export interface WorkloadIdentityScript {
  /** What the script shows. */
  readonly name: string;
  /** The reviewed binding the source is bound to. */
  readonly binding: 'openai.direct' | 'anthropic.direct' | 'azure.messages';
  /** The deployment's resolved origin, where requests go. */
  readonly origin: string;
  /** The exact URL every exchange is sent to. */
  readonly tokenUrl: string;
  /** Whether the issuer accepts an identity token once. */
  readonly singleUse: boolean;
  /** The deployment's static key profile. */
  readonly profile: { readonly type: 'bearer' | 'api-key'; readonly header: string };
  /** The principal's JSON text. */
  readonly principal: string;
  /** Where the clock starts. */
  readonly startMs: number;
  /** What every minted token starts with. */
  readonly tokenPrefix: string;
  /** The issuer's expires_in, in seconds. */
  readonly expiresIn: number;
  /** The headers of every request the script authorizes. */
  readonly requestHeaders: Readonly<Record<string, string>>;
  /** The steps, in order. */
  readonly steps: readonly WorkloadIdentityStep[];
}

/** A synthetic JWT-shaped identity token. */
const identityToken = (n: number): string => `eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwb2QifQ.synthetic-signature-${n}`;

/** A synthetic JWT-shaped identity token of exactly `size` bytes. */
function sized(size: number): string {
  const head = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwb2QifQ.synthetic-signature-';
  return head + 'x'.repeat(size - head.length);
}

const openAiExchangeOf = (token: string): ExchangeRequest => ({
  headers: { 'content-type': 'application/json', accept: 'application/json' },
  body: {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: token, subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    identity_provider_id: 'idp-fixture', service_account_id: 'sa-fixture',
  },
});
const openAiExchange = (n: number): ExchangeRequest => openAiExchangeOf(identityToken(n));
const openAiSent = (n: number) => ({ 'content-type': 'application/json', authorization: `Bearer minted-${n}` });
const OAUTH_BETA = 'oauth-2025-04-20';
const FEDERATION_BETA = 'oidc-federation-2026-04-01';
/** The betas Anthropic's token endpoint needs, in the order they are sent. */
const ANTHROPIC_EXCHANGE_BETAS = [OAUTH_BETA, FEDERATION_BETA];
const anthropicExchange = (n: number): ExchangeRequest => ({
  headers: { 'content-type': 'application/json', accept: 'application/json', 'anthropic-beta': ANTHROPIC_EXCHANGE_BETAS.join(',') },
  body: {
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: identityToken(n), organization_id: 'org-fixture', federation_rule_id: 'fdrl_fixture',
    workspace_id: 'wrkspc_fixture',
  },
});
const anthropicSent = (n: number) => ({ 'anthropic-version': '2023-06-01', authorization: `Bearer sk-ant-oat01-minted-${n}`, 'anthropic-beta': 'files-api-2025-04-14,oauth-2025-04-20' });

type StepExtra = Pick<WorkloadIdentityStep, 'token' | 'restart' | 'issuerStatus' | 'issuerBody' | 'issuerFailure' | 'readMs'>;

/** A step `advanceS` seconds after the last that serves `sent`. */
function served(advanceS: number, exchange: ExchangeRequest | null, sent: Readonly<Record<string, string>>, extra: StepExtra = {}): WorkloadIdentityStep {
  return { advanceMs: advanceS * 1000, ...extra, exchange, sent };
}

/** A step `advanceS` seconds after the last that is refused, as a credential fault unless `as` says otherwise. */
function refused(advanceS: number, exchange: ExchangeRequest | null, extra: StepExtra = {}, as: NonNullable<WorkloadIdentityStep['refused']> = 'credential-fault'): WorkloadIdentityStep {
  return { advanceMs: advanceS * 1000, ...extra, exchange, refused: as };
}

// OpenAI: 3600 s tokens; hard deadline = sent + 3570 s, soft = hard - 1200 s.
const OPENAI_STEPS: readonly WorkloadIdentityStep[] = [
  served(0, openAiExchange(1), openAiSent(1), { token: identityToken(1) }),
  served(1, null, openAiSent(1)),
  // t=2500 s: past soft (2370); the unchanged identity token is exchanged again behind the request (hard 6070, soft 4870).
  served(2499, openAiExchange(1), openAiSent(1)),
  served(0, null, openAiSent(2)),
  // t=4880 s: past soft; the rotated identity token is exchanged behind the held token (hard 8450, soft 7250).
  served(2380, openAiExchange(2), openAiSent(2), { token: identityToken(2) }),
  served(0, null, openAiSent(3)),
  // t=7260 s: past soft; the source takes 3 s to read, and the exchange behind the request, sent at 7263 s, fails with 503.
  served(2380, openAiExchange(3), openAiSent(3), { token: identityToken(3), issuerStatus: 503, readMs: 3000 }),
  // t=7268 s: not retried within 10 s of sending.
  served(5, null, openAiSent(3)),
  // t=7270.5 s: the next check is due, but not the failure's retry time (7273 s), so nothing is read or sent.
  served(2.5, null, openAiSent(3)),
  // t=7273 s: the same identity token is exchanged again, and recovers (hard 10843).
  served(2.5, openAiExchange(3), openAiSent(3)),
  served(0, null, openAiSent(5)),
  // t=10873 s: past the hard deadline; the exchange is refused, and so is the request.
  refused(3600, openAiExchange(3), { issuerStatus: 401 }),
  // Within 10 s the failure answers again with its class, with no exchange.
  refused(5, null),
  // t=10883 s: retried with the same identity token, and served (hard 14453).
  served(5, openAiExchange(3), openAiSent(7)),
  // t=14483 s: past the hard deadline; an identity token over 16 KiB is refused without an exchange.
  refused(3600, null, { token: sized(16 * 1024 + 1) }),
  // t=14493 s: one of exactly 16 KiB is exchanged, and served.
  served(10, openAiExchangeOf(sized(16 * 1024)), openAiSent(8), { token: sized(16 * 1024) }),
];

// Anthropic: 1200 s tokens; hard = sent + 1170 s, soft at half of that, 585 s.
const ANTHROPIC_STEPS: readonly WorkloadIdentityStep[] = [
  served(0, anthropicExchange(1), anthropicSent(1), { token: identityToken(1) }),
  served(580, null, anthropicSent(1)),
  // t=590 s: past soft; the identity token is unchanged.
  served(10, null, anthropicSent(1)),
  // t=600 s: rotated; exchanged behind the request (hard 1770, soft 1185).
  served(10, anthropicExchange(2), anthropicSent(1), { token: identityToken(2) }),
  served(0, null, anthropicSent(2)),
  // t=1200 s: a 503 is an answer, so the identity token is not used up.
  served(600, anthropicExchange(3), anthropicSent(2), { token: identityToken(3), issuerStatus: 503 }),
  // t=1210 s: the same identity token is exchanged again (hard 2380, soft 1795).
  served(10, anthropicExchange(3), anthropicSent(2)),
  served(0, null, anthropicSent(4)),
  // A restarted process presents the identity token the issuer already accepted: refused.
  refused(0, anthropicExchange(3), { restart: true }),
  refused(5, null),
  // t=1220 s: rotated, and the restarted process recovers (hard 2390, soft 1805).
  served(5, anthropicExchange(4), anthropicSent(6), { token: identityToken(4) }),
  // t=1820 s: past soft; the exchange behind the request gets no answer, so its identity token is used up.
  served(600, anthropicExchange(5), anthropicSent(6), { token: identityToken(5), issuerFailure: 'network' }),
  // t=1830 s: a used-up identity token is never sent again.
  served(10, null, anthropicSent(6)),
  // t=2400 s: past the hard deadline with only a used-up identity token: refused, with no exchange.
  refused(570, null),
  // t=2410 s: rotated, and served.
  served(10, anthropicExchange(6), anthropicSent(8), { token: identityToken(6) }),
];

const entraExchange = (n: number): ExchangeRequest => ({
  headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
  body: {
    client_id: ENTRA_CLIENT, scope: 'https://ai.azure.com/.default', grant_type: 'client_credentials',
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: identityToken(n),
  },
});
const entraSent = (n: number) => ({ 'anthropic-version': '2023-06-01', authorization: `Bearer entra-minted-${n}` });

// Entra: 3600 s tokens; hard = sent + 3570 s, soft = hard - 1200 s.
const ENTRA_STEPS: readonly WorkloadIdentityStep[] = [
  served(0, entraExchange(1), entraSent(1), { token: identityToken(1) }),
  // t=2400 s: past soft (2370); the unchanged identity token is exchanged again behind the request (hard 5970).
  served(2400, entraExchange(1), entraSent(1)),
  served(0, null, entraSent(2)),
  // t=6000 s: past the hard deadline; a 400 whose OAuth error is temporarily_unavailable is transient.
  refused(3600, entraExchange(1), { issuerStatus: 400, issuerBody: '{"error":"temporarily_unavailable"}' }, 'service-unavailable'),
  refused(5, null, {}, 'service-unavailable'),
  // t=6010 s: a 429 keeps its own class, whatever its body says.
  refused(5, entraExchange(1), { issuerStatus: 429, issuerBody: '{"error":"temporarily_unavailable"}' }, 'rate-limit'),
  // t=6020 s: any other OAuth error on a 400 is the credential's fault.
  refused(10, entraExchange(1), { issuerStatus: 400, issuerBody: '{"error":"invalid_client"}' }),
  // t=6030 s: rotated, and served.
  served(10, entraExchange(2), entraSent(6), { token: identityToken(2) }),
];

/** One script per Provider. */
export const WORKLOAD_IDENTITY_SCRIPTS: readonly WorkloadIdentityScript[] = [
  {
    name: 'OpenAI: hold the token, refresh behind the request on rotation, recover from a 503 and a refused exchange with the same identity token',
    binding: 'openai.direct', origin: 'https://api.openai.com', tokenUrl: 'https://auth.openai.com/oauth/token',
    singleUse: false, profile: { type: 'bearer', header: 'authorization' },
    principal: '{"identityProviderId": "idp-fixture", "serviceAccountId": "sa-fixture", "source": "pod"}',
    startMs: 1_000_000_000_000, tokenPrefix: 'minted-', expiresIn: 3600,
    requestHeaders: { authorization: 'caller', 'content-type': 'application/json' }, steps: OPENAI_STEPS,
  },
  {
    name: 'Anthropic: an identity token is used up only when accepted or unanswered, and a restarted process recovers when it rotates',
    binding: 'anthropic.direct', origin: 'https://api.anthropic.com', tokenUrl: 'https://api.anthropic.com/v1/oauth/token',
    singleUse: true, profile: { type: 'api-key', header: 'x-api-key' },
    principal: '{"organizationId": "org-fixture", "federationRuleId": "fdrl_fixture", "workspaceId": "wrkspc_fixture", "source": "pod"}',
    startMs: 1_000_000_000_000, tokenPrefix: 'sk-ant-oat01-minted-', expiresIn: 1200,
    requestHeaders: { 'x-api-key': 'caller', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20,files-api-2025-04-14' }, steps: ANTHROPIC_STEPS,
  },
  {
    name: 'Entra: exchange an unchanged identity token again at the soft deadline, and class a refusal by its OAuth error only on a 400, 401 or 403',
    binding: 'azure.messages', origin: 'https://fixture.services.ai.azure.com/anthropic', tokenUrl: `https://login.microsoftonline.com/${ENTRA_TENANT}/oauth2/v2.0/token`,
    singleUse: false, profile: { type: 'api-key', header: 'x-api-key' },
    principal: `{"tenantId": "${ENTRA_TENANT}", "clientId": "${ENTRA_CLIENT}", "source": "pod"}`,
    startMs: 1_000_000_000_000, tokenPrefix: 'entra-minted-', expiresIn: 3600,
    requestHeaders: { 'x-api-key': 'caller', 'anthropic-version': '2023-06-01' }, steps: ENTRA_STEPS,
  },
];

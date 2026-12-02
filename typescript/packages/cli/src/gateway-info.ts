// Gateway status, configuration and the caller's own gateway account profile.
// Each command sends one request and masks its projection once, together with
// the request and the whole raw reply. Projections use CLI-owned field names.
import type { HttpResponseBody, HttpRoute } from '@tokedex/gateway/http-types';
import { canonicalOrigin, configuredHost, selectedProfile } from './connection.js';
import type { Environment } from './connection.js';
import { bearerConnection, getJson, getPublicJson, invalidResponse, requestJson } from './http.js';
import { preview, record, text, writeResponseInvalid } from './keys.js';
import { maskedOutput, preflightRequest } from './masked-output.js';
import type { ParsedCommand } from './parser.js';
import { user } from './people.js';
import { readProfile } from './profiles.js';

type Secrets = readonly string[];
type GatewayStatus = HttpResponseBody<'GET /control/status'>;

const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function invalid(): never { throw invalidResponse(); }
function string(value: unknown, secrets: Secrets): string { return text(value, secrets) ? value : invalid(); }
function nullableString(value: unknown, secrets: Secrets): string | null { return value === null ? null : string(value, secrets); }
function time(value: unknown, secrets: Secrets): string {
  const checked = string(value, secrets);
  return isoTime.test(checked) && Number.isFinite(Date.parse(checked)) ? checked : invalid();
}
function nullableTime(value: unknown, secrets: Secrets): string | null { return value === null ? null : time(value, secrets); }
function flag(value: unknown): boolean { return typeof value === 'boolean' ? value : invalid(); }
function count(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid(); }
function nullableCount(value: unknown): number | null { return value === null ? null : count(value); }
function nullableAmount(value: unknown): number | null {
  return value === null ? null : typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : invalid();
}
function object(value: unknown): Record<string, unknown> { return record(value) ? value : invalid(); }
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : invalid(); }
// Returns the CLI's own literal, never the gateway's string.
function oneOf<const T extends string>(value: unknown, values: readonly T[]): T { return values.find((entry) => entry === value) ?? invalid(); }

async function bearerRead(parsed: ParsedCommand, env: Environment, route: `GET /${string}`) {
  const connection = bearerConnection(parsed, env);
  const request = { method: 'GET', path: route.slice(4) };
  return { value: await getJson(connection, request.path), request, secrets: [connection.token] };
}

export async function statusControl(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const { value, request, secrets } = await bearerRead(parsed, env, 'GET /control/v1/status');
  const reply = object(value);
  if (reply.object !== 'control_status' || reply.apiVersion !== 1) invalid();
  const mode = oneOf(reply.mode, ['local-required', 'local-best-effort', 'off']);
  const local = oneOf(reply.local, ['on', 'off', 'degraded']);
  const writer = object(reply.writer); const journal = object(reply.journal); const queues = object(reply.queues);
  const output = {
    mutationReady: flag(reply.mutationReady), unsafeOverride: flag(reply.unsafeOverride),
    writer: { owned: flag(writer.owned), conflict: flag(writer.conflict), ownerNodeId: nullableString(writer.ownerNodeId, secrets),
      ownerReplicaId: nullableString(writer.ownerReplicaId, secrets),
      ownerLanguage: writer.ownerLanguage === null ? null : oneOf(writer.ownerLanguage, ['typescript', 'rust', 'python']),
      lastHeartbeatAt: nullableString(writer.lastHeartbeatAt, secrets) },
    journal: { journalId: nullableString(journal.journalId, secrets), generation: nullableCount(journal.generation),
      retainedFromSequence: nullableCount(journal.retainedFromSequence), retainedToSequence: nullableCount(journal.retainedToSequence),
      segments: count(journal.segments), bytes: count(journal.bytes), oldestEventAgeSeconds: nullableCount(journal.oldestEventAgeSeconds) },
    queues: { auditQueueDepth: count(queues.auditQueueDepth), auditQueueCapacity: count(queues.auditQueueCapacity),
      operationalQueueDepth: count(queues.operationalQueueDepth), operationalQueueCapacity: count(queues.operationalQueueCapacity),
      droppedOperational: count(queues.droppedOperational) },
    exporters: array(reply.exporters).map((entry) => {
      const exporter = object(entry);
      return { id: string(exporter.id, secrets), origin: nullableString(exporter.origin, secrets),
        state: oneOf(exporter.state, ['ok', 'backpressure', 'failed', 'stopped']), lagSeconds: nullableAmount(exporter.lagSeconds),
        queueDepth: count(exporter.queueDepth) };
    }),
  };
  return { mode, local, ...maskedOutput({ request, response: value, output }, secrets) };
}

export async function statusObservability(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const { value, request, secrets } = await bearerRead(parsed, env, 'GET /observability/v1/status');
  const reply = object(value);
  if (reply.object !== 'observability_status' || reply.apiVersion !== 'v1') invalid();
  const state = oneOf(reply.state, ['ok', 'degraded', 'disabled']);
  const retention = object(reply.retention); const ingest = object(reply.ingest);
  const output = {
    enabled: flag(reply.enabled), configEnabled: reply.configEnabled === undefined ? null : flag(reply.configEnabled),
    captureText: flag(reply.captureText), traces: count(reply.traces), spans: count(reply.spans),
    oldestStartedAt: nullableString(reply.oldestStartedAt, secrets), newestStartedAt: nullableString(reply.newestStartedAt, secrets),
    storageBytes: nullableCount(reply.storageBytes),
    retention: { maxAgeSeconds: nullableCount(retention.maxAgeSeconds), maxBytes: nullableCount(retention.maxBytes),
      maxTraces: nullableCount(retention.maxTraces), lastPrunedAt: nullableString(retention.lastPrunedAt, secrets) },
    ingest: { queueDepth: count(ingest.queueDepth), queueCapacity: count(ingest.queueCapacity), droppedEvents: count(ingest.droppedEvents),
      degraded: flag(ingest.degraded), lastErrorAt: nullableString(ingest.lastErrorAt, secrets) },
  };
  return { state, ...maskedOutput({ request, response: value, output }, secrets) };
}

export async function configShow(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const { value, request, secrets } = await bearerRead(parsed, env, 'GET /control/status' satisfies HttpRoute);
  const reply = object(value);
  // Binding names stay in the masking context only: under a secret-like name they become aliases.
  if (array(reply.keyNames).some((name) => typeof name !== 'string')) invalid();
  const output = {
    providers: array(reply.deploymentGroups).map((entry) => {
      const group = object(entry);
      return { groupId: string(group.groupId, secrets), clientDialectId: string(group.clientDialectId, secrets),
        publicModelId: string(group.publicModelId, secrets), enabled: flag(group.enabled), listed: flag(group.listed),
      } satisfies GatewayStatus['deploymentGroups'][number];
    }),
    routers: array(reply.modelGroups).map((entry) => {
      const group = object(entry);
      return { modelGroupId: string(group.modelGroupId, secrets), publicModelId: string(group.publicModelId, secrets),
      } satisfies GatewayStatus['modelGroups'][number];
    }),
  };
  return maskedOutput({ request, response: value, output }, secrets);
}

// A public route: resolve only the origin and send no credential. A saved
// profile's token is read with its origin and used only to mask output.
export async function configAuth(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const host = configuredHost(parsed, env);
  const saved = host ? undefined : readProfile(env, selectedProfile(parsed, env).profile);
  const origin = host?.origin ?? canonicalOrigin(saved?.origin);
  const secrets = [env.TOKEDEX_TOKEN, saved?.token].filter((secret): secret is string => typeof secret === 'string' && secret.length > 0);
  const request = { method: 'GET', path: '/auth/v1/config' };
  const value = await getPublicJson(origin, request.path);
  const reply = object(value);
  if (reply.object !== 'auth_config') invalid();
  const types: ('oidc' | 'password' | 'bearer')[] = [];
  const methods = array(reply.methods).map((entry) => {
    const method = object(entry);
    const type = oneOf(method.type, ['oidc', 'password', 'bearer']);
    types.push(type);
    if (type === 'oidc') return { id: string(method.id, secrets), displayName: string(method.displayName, secrets) };
    if (type === 'password') return { breakGlassOnly: flag(method.breakGlassOnly), minLength: count(method.minLength) };
    return { accepts: array(method.accepts).map((kind) => oneOf(kind, ['management_key', 'master_key'])) };
  });
  const session = object(reply.session); const prefixes = object(reply.tokenPrefixes);
  const issuedPrefixes = {
    inference: oneOf(prefixes.inference, ['tokedex_ik_']),
    management: oneOf(prefixes.management, ['tokedex_mk_']),
  };
  const masked = maskedOutput({ request, response: value, output: {
    methods, ssoRequired: flag(reply.ssoRequired), firstRun: flag(reply.firstRun),
    session: { browserBound: flag(session.cookie), antiForgeryHeader: string(session.csrfHeader, secrets) },
  } }, secrets);
  return { ...masked, methods: masked.methods.map((method, index) => ({ type: types[index], ...method })), issuedPrefixes };
}

export async function configObservability(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const enabled = parsed.values.get('enabled') === 'true';
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: 'set-observability', enabled }) };
  const connection = bearerConnection(parsed, env);
  const request = { method: 'PUT', path: '/control/observability', body: { enabled } };
  preflightRequest(request, [connection.token]);
  const value = await requestJson(connection, request.path, { method: request.method, body: request.body });
  if (!record(value) || value.enabled !== enabled) throw writeResponseInvalid();
  const masked = maskedOutput({ request, response: value, output: { enabled: value.enabled } }, [connection.token], writeResponseInvalid);
  return { ...masked, preview: null };
}

function publicUser(value: unknown, secrets: Secrets) {
  user(value);
  const creator = object(value.createdBy);
  return {
    id: string(value.id, secrets), displayName: string(value.displayName, secrets), email: string(value.email, secrets),
    emailVerified: flag(value.emailVerified), status: string(value.status, secrets), statusChangedAt: nullableTime(value.statusChangedAt, secrets),
    breakGlass: flag(value.breakGlass), via: string(value.via, secrets), createdAt: time(value.createdAt, secrets),
    createdBy: { kind: string(creator.kind, secrets), id: nullableString(creator.id, secrets) },
    manageable: flag(value.manageable), signInManageable: flag(value.signInManageable),
    assignments: array(value.assignments).map((entry) => {
      const assignment = object(entry); const scope = object(assignment.scope);
      return { id: string(assignment.id, secrets), role: string(assignment.role, secrets),
        workspaceId: scope.workspaceId === undefined ? null : string(scope.workspaceId, secrets), source: string(assignment.source, secrets),
        providerId: nullableString(assignment.providerId, secrets), expiresAt: nullableTime(assignment.expiresAt, secrets),
        createdAt: time(assignment.createdAt, secrets), changeable: flag(assignment.changeable) };
    }),
    lastSignInAt: value.lastSignInAt === undefined ? null : nullableTime(value.lastSignInAt, secrets),
    lastSignInMethod: value.lastSignInMethod === undefined ? null : nullableString(value.lastSignInMethod, secrets),
    identities: value.identities === undefined ? null : array(value.identities).map((entry) => {
      const identity = object(entry);
      return { id: string(identity.id, secrets), providerId: string(identity.providerId, secrets), issuerHost: string(identity.issuerHost, secrets),
        linkedAt: time(identity.linkedAt, secrets), status: string(identity.status, secrets) };
    }),
  };
}

export async function profileShow(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const { value, request, secrets } = await bearerRead(parsed, env, 'GET /control/v1/profile');
  const reply = object(value);
  if (reply.object !== 'profile') invalid();
  const kind = oneOf(reply.kind, ['master', 'management_key', 'user']);
  const none = { id: null, accountsExist: null, breakGlass: null, user: null, localSignInSet: null, localSignInAllowed: null,
    lastSsoSignInAt: null, stepUpUntil: null };
  const output = kind === 'master' ? { ...none, accountsExist: flag(reply.accountsExist), breakGlass: flag(reply.breakGlass) }
    : kind === 'management_key' ? { ...none, id: string(reply.id, secrets) }
      : (() => {
        const person = publicUser(reply.user, secrets);
        return { ...none, id: person.id, user: person, localSignInSet: flag(reply.hasPassword), localSignInAllowed: flag(reply.mayHoldPassword),
          lastSsoSignInAt: nullableTime(reply.lastSsoSignInAt, secrets), stepUpUntil: nullableTime(reply.stepUpUntil, secrets) };
      })();
  return { kind, ...maskedOutput({ request, response: value, output }, secrets) };
}

export async function profileIdentities(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const { value, request, secrets } = await bearerRead(parsed, env, 'GET /control/v1/profile/identities');
  const reply = object(value);
  if (reply.object !== 'list') invalid();
  const identities = array(reply.data).map((entry) => {
    const identity = object(entry);
    return { id: string(identity.id, secrets), providerId: string(identity.providerId, secrets), displayName: string(identity.displayName, secrets),
      issuerHost: string(identity.issuerHost, secrets), linkedAt: nullableTime(identity.linkedAt, secrets), authoritative: flag(identity.authoritative) };
  });
  return { identities: maskedOutput({ request, response: value, output: { records: identities } }, secrets).records };
}

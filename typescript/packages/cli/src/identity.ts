// SSO providers and identity settings: one gateway request per command and
// only validated public fields in output. These routes are outside the
// gateway's HttpRoute types, so their replies are checked here.
import type { Environment } from './connection.js';
import { bearerConnection, getJson, invalidResponse, requestJson } from './http.js';
import { assertPublicStrings, preview, publicInput, record, text, writeResponseInvalid } from './keys.js';
import { maskedOutput, preflightRequest } from './masked-output.js';
import { maskedValue } from './output-mask.js';
import type { ParsedCommand } from './parser.js';

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function texts(value: unknown, secrets: readonly string[]): value is string[] {
  return Array.isArray(value) && value.every((entry) => text(entry, secrets));
}

interface Discovery { state: string; checked?: number; retry?: number; reason?: string }

// Validated values under neutral names the masker never erases by name; publicProvider restores the gateway's.
function providerProjection(value: unknown, secrets: readonly string[]) {
  if (!record(value) || value.object !== 'sso_provider' || !text(value.id, secrets) || !text(value.displayName, secrets) ||
    value.source !== 'file' || !text(value.issuerHost, secrets) || (value.redirectUri !== null && !text(value.redirectUri, secrets)) ||
    typeof value.enabled !== 'boolean' || typeof value.jit !== 'boolean' || typeof value.authoritative !== 'boolean' ||
    !texts(value.allowedEmailDomains, secrets) || !text(value.sync, secrets) || !texts(value.trustedClaims, secrets)) throw invalidResponse();
  const { discovery } = value;
  if (!record(discovery) || !text(discovery.state, secrets) || (discovery.checkedAt !== undefined && !integer(discovery.checkedAt)) ||
    (discovery.retryAt !== undefined && !integer(discovery.retryAt)) ||
    (discovery.reason !== undefined && typeof discovery.reason !== 'string')) throw invalidResponse();
  const state: Discovery = { state: discovery.state };
  if (discovery.checkedAt !== undefined) state.checked = discovery.checkedAt;
  if (discovery.retryAt !== undefined) state.retry = discovery.retryAt;
  // The identity provider controls this text (quoted HTML, newlines), so an unprintable reason is withheld, not fatal.
  if (discovery.reason !== undefined) state.reason = text(discovery.reason, secrets) ? discovery.reason : maskedValue;
  return { name: value.id, label: value.displayName, host: value.issuerHost, redirect: value.redirectUri, enabled: value.enabled,
    jit: value.jit, authoritative: value.authoritative, domains: [...value.allowedEmailDomains], mode: value.sync,
    claims: [...value.trustedClaims], discovery: state };
}

function publicProvider(masked: ReturnType<typeof providerProjection>) {
  const { discovery } = masked;
  return {
    id: masked.name, displayName: masked.label, source: 'file', issuerHost: masked.host, redirectUri: masked.redirect,
    enabled: masked.enabled, jit: masked.jit, authoritative: masked.authoritative, allowedEmailDomains: masked.domains,
    sync: masked.mode, trustedClaims: masked.claims,
    discovery: { state: discovery.state, ...(discovery.checked === undefined ? {} : { checkedAt: discovery.checked }),
      ...(discovery.retry === undefined ? {} : { retryAt: discovery.retry }), ...(discovery.reason === undefined ? {} : { reason: discovery.reason }) },
  };
}

async function read(parsed: ParsedCommand, env: Environment, path: string) {
  const connection = bearerConnection(parsed, env);
  return { value: await getJson(connection, path), token: connection.token, request: { method: 'GET', path } };
}

export async function ssoProvidersList(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const { value, token, request } = await read(parsed, env, '/control/v1/sso-providers');
  if (!record(value) || value.object !== 'list' || !Array.isArray(value.data)) throw invalidResponse();
  const projected = value.data.map((entry: unknown) => providerProjection(entry, [token]));
  return { ssoProviders: maskedOutput({ request, response: value, output: projected }, [token]).map(publicProvider) };
}

export async function ssoProvidersCheck(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const id = publicInput(parsed.values.get('id'));
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: 'check-sso-provider', id }) };
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(id, connection.token);
  const body = {};
  const request = { method: 'POST', path: `/control/v1/sso-providers/${encodeURIComponent(id)}/check`, body };
  preflightRequest(request, [connection.token]);
  const reply = await requestJson(connection, request.path, { method: 'POST', body, timeoutMs: 6000 });
  let projected;
  try { projected = providerProjection(reply, [connection.token]); }
  catch { throw writeResponseInvalid(); }
  if (projected.name !== id) throw writeResponseInvalid();
  return { ssoProvider: publicProvider(maskedOutput({ request, response: reply, output: projected }, [connection.token], writeResponseInvalid)), preview: null };
}

// A SCIM inventory under neutral names, as providerProjection does; publicPerson and publicRecord restore the gateway's.
function personProjection(value: unknown, secrets: readonly string[]) {
  if (value === null) return null;
  if (!record(value) || !text(value.id, secrets) || typeof value.displayName !== 'string' || !text(value.email, secrets) || !text(value.status, secrets) ||
    (value.displayName !== '' && !text(value.displayName, secrets))) throw invalidResponse();
  return { ref: value.id, label: value.displayName, mail: value.email, state: value.status };
}
function scimRecordProjection(value: unknown, secrets: readonly string[]) {
  if (!record(value) || !text(value.id, secrets) || !text(value.userName, secrets) || !text(value.externalId, secrets)) throw invalidResponse();
  return { ref: value.id, login: value.userName, external: value.externalId, person: personProjection(value.person, secrets) };
}
function records(value: unknown, secrets: readonly string[]) {
  if (!Array.isArray(value)) throw invalidResponse();
  return value.map((entry) => scimRecordProjection(entry, secrets));
}
type PersonProjection = ReturnType<typeof personProjection>;
type RecordProjection = ReturnType<typeof scimRecordProjection>;
function publicPerson(person: PersonProjection) {
  return person === null ? null : { id: person.ref, displayName: person.label, email: person.mail, status: person.state };
}
function publicRecord(entry: RecordProjection) {
  return { id: entry.ref, userName: entry.login, externalId: entry.external, person: publicPerson(entry.person) };
}

export async function ssoProvidersScimList(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const id = publicInput(parsed.values.get('id'));
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(id, connection.token);
  const path = `/control/v1/sso-providers/${encodeURIComponent(id)}/scim`;
  const value = await getJson(connection, path);
  const secrets = [connection.token];
  if (!record(value) || value.object !== 'scim_inventory' || value.providerId !== id || !Array.isArray(value.unmanaged) ||
    !Array.isArray(value.conflicts) || !integer(value.linksWithoutDirectoryId)) throw invalidResponse();
  const projected = {
    waiting: records(value.waiting, secrets),
    removed: records(value.removed, secrets),
    unmanaged: value.unmanaged.map((entry: unknown) => {
      const person = personProjection(entry, secrets);
      if (person === null) throw invalidResponse();
      return person;
    }),
    conflicts: value.conflicts.map((entry: unknown) => {
      if (!record(entry)) throw invalidResponse();
      return { ...scimRecordProjection(entry, secrets), other: personProjection(entry.signsInAs, secrets) };
    }),
    unlinked: value.linksWithoutDirectoryId,
  };
  const masked = maskedOutput({ request: { method: 'GET', path }, response: value, output: projected }, secrets);
  return { scim: {
    providerId: id,
    waiting: masked.waiting.map(publicRecord),
    removed: masked.removed.map(publicRecord),
    unmanaged: masked.unmanaged.map(publicPerson),
    conflicts: masked.conflicts.map((entry) => ({ ...publicRecord(entry), signsInAs: publicPerson(entry.other) })),
    linksWithoutDirectoryId: masked.unlinked,
  } };
}

export async function identitySettingsShow(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const { value, token, request } = await read(parsed, env, '/control/v1/identity-settings');
  if (!record(value) || value.object !== 'identity_settings' || typeof value.passwordLogin !== 'boolean' || typeof value.ssoRequired !== 'boolean' ||
    !integer(value.minPasswordLength) || !integer(value.sessionIdleMinutes) || !integer(value.sessionAbsoluteHours) ||
    !integer(value.sessionEpoch) || typeof value.allowLocalPasswordForSsoUsers !== 'boolean' || !integer(value.providers) ||
    !texts(value.warnings, [token])) throw invalidResponse();
  const masked = maskedOutput({ request, response: value, output: {
    signIn: value.passwordLogin, requireSso: value.ssoRequired, minLength: value.minPasswordLength, idle: value.sessionIdleMinutes,
    absolute: value.sessionAbsoluteHours, epoch: value.sessionEpoch, localForSso: value.allowLocalPasswordForSsoUsers,
    count: value.providers, notes: [...value.warnings],
  } }, [token]);
  return { identitySettings: {
    passwordLogin: masked.signIn, ssoRequired: masked.requireSso, minPasswordLength: masked.minLength, sessionIdleMinutes: masked.idle,
    sessionAbsoluteHours: masked.absolute, sessionEpoch: masked.epoch, allowLocalPasswordForSsoUsers: masked.localForSso,
    providers: masked.count, warnings: masked.notes,
  } };
}

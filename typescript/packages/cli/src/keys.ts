import type { HttpRequestBody, HttpResponseBody, HttpRoute } from '@tokedex/gateway/http-types';
import { readSecretStdin } from './auth.js';
import { commandName } from './command-name.js';
import { configuredHost, selectedProfile } from './connection.js';
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { bearerConnection, getJson, invalidResponse, requestJson } from './http.js';
import { maskedOutput, preflightRequest } from './masked-output.js';
import type { ParsedCommand } from './parser.js';
import { readTokenFile, reserveTokenFile } from './profiles.js';

type Key = HttpResponseBody<'GET /control/v1/inference-keys'>['data'][number];
type Created = HttpResponseBody<'POST /control/v1/inference-keys'>;
type Rotated = HttpResponseBody<'POST /control/v1/inference-keys/:keyId/rotate'>;
type Grace = NonNullable<HttpRequestBody<'POST /control/v1/inference-keys/:keyId/rotate'>['grace']>;
type Binding = HttpResponseBody<'GET /control/keys'>[number];

// Independently checked against the gateway's exported grammar in the CLI tests.
export const credentialTokenPrefixes = ['tokedex_ik_', 'tokedex_mk_', 'tokedex_ss_', 'tokedex_iv_', 'tokedex_rs_', 'tokedex_vk_'] as const;

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function assertPublicStrings(value: unknown, token?: string): void {
  if (typeof value === 'string') {
    if ((token && value.includes(token)) || credentialTokenPrefixes.some((prefix) => value.startsWith(prefix))) throw usageError(
      'Public request fields must not contain credentials.', 'Use non-secret names, ids and metadata, never a gateway token.');
  } else if (Array.isArray(value)) {
    for (const entry of value) assertPublicStrings(entry, token);
  } else if (record(value)) {
    for (const entry of Object.values(value)) assertPublicStrings(entry, token);
  }
}
export function text(value: unknown, secrets: readonly string[]): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    !/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value) && !secrets.some((secret) => value.includes(secret));
}
function publicKey(value: unknown, secrets: readonly string[]) {
  if (!record(value) || value.object !== 'inference_key' || !text(value.id, secrets) || !text(value.name, secrets) ||
    (value.status !== 'active' && value.status !== 'disabled' && value.status !== 'revoked' && value.status !== 'expired' && value.status !== 'awaiting_pickup') ||
    !text(value.createdAt, secrets) || (value.expiresAt !== null && !text(value.expiresAt, secrets))) throw invalidResponse();
  const status = value.status;
  return { id: value.id, name: value.name, status, createdAt: value.createdAt, expiresAt: value.expiresAt } satisfies Pick<Key, 'id' | 'name' | 'status' | 'createdAt' | 'expiresAt'>;
}
// Generations travel under a neutral name: the masker erases anything under a secret-like name.
function keyDetail(value: unknown, secrets: readonly string[]) {
  const key = publicKey(value, secrets);
  if (!record(value) || (value.allowedModels !== null && (!Array.isArray(value.allowedModels) || value.allowedModels.length > 10_000 ||
    !value.allowedModels.every((model: unknown) => text(model, secrets)))) || !Array.isArray(value.secrets) || value.secrets.length > 10_000) throw invalidResponse();
  if (value.allowedProviders !== null && (!Array.isArray(value.allowedProviders) || value.allowedProviders.length > 10_000 || !value.allowedProviders.every((provider: unknown) => text(provider, secrets)))) throw invalidResponse();
  const generations = value.secrets.map((entry: unknown) => {
    if (!record(entry) || !Number.isSafeInteger(entry.generation) || (entry.generation as number) < 0 ||
      (entry.state !== 'current' && entry.state !== 'grace' && entry.state !== 'retired')) throw invalidResponse();
    return { generation: entry.generation as number, state: entry.state } satisfies Pick<Key['secrets'][number], 'generation' | 'state'>;
  });
  return { ...key, allowedModels: value.allowedModels as string[] | null, allowedProviders: value.allowedProviders as string[] | null, generations };
}
// Fields the CLI itself sets; every other previewed value is caller input and is masked.
const previewConstants = new Set(['action', 'secretless']);
export function preview(parsed: ParsedCommand, env: Environment, request: Record<string, unknown>) {
  // Resolve only public flag/environment metadata; never open profile custody.
  const profile = selectedProfile(parsed, env);
  const host = configuredHost(parsed, env);
  const requested = { ...request, profile: profile.profile, origin: host?.origin ?? null };
  assertPublicStrings(requested, env.TOKEDEX_TOKEN);
  const entries = Object.entries(requested);
  const masked = maskedOutput({ request: requested, output: entries.filter(([name]) => !previewConstants.has(name)).map(([, value]) => value) },
    [env.TOKEDEX_TOKEN]);
  let index = 0;
  return { applied: false, authoritative: false, basis: 'unavailable',
    request: Object.fromEntries(entries.map(([name, value]) => [name, previewConstants.has(name) ? value : masked[index++]])),
    diff: { before: null, after: null },
    limitations: ['Requested changes only; current state, permissions and gateway adjustments are unobserved.',
      'No gateway request, provider credential input or profile read, file creation or lock was performed.'] };
}
export function publicInput(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value)) throw usageError(
    'Invalid public resource identifier.', 'Use a non-secret public identifier containing ASCII letters, digits, dots, underscores or hyphens.');
  assertPublicStrings(value);
  return value;
}
function deliveryFailure(): CliError {
  return new CliError(1, 'KEY_CREATED_DELIVERY_FAILED', 'The gateway created the key, but credential delivery failed or could not be confirmed.',
    'Do not repeat creation blindly. Inspect the destination privately and the gateway key list; revoke the created key if its credential was not retained. No token is displayed as a fallback.');
}

function rotationDeliveryFailure(grace: Grace | undefined): CliError {
  return new CliError(1, 'KEY_ROTATED_DELIVERY_FAILED', 'The gateway rotated the key, but delivery of the new credential failed or could not be confirmed.',
    `Do not repeat rotation blindly. Inspect the destination privately and ${commandName} api-keys view. ${grace === 'now'
      ? 'With --grace now the previous secret stopped working at rotation.'
      : 'The previous secret may still work until its grace window ends.'} If the new credential was not retained, rotate again deliberately or revoke the key. No token is displayed as a fallback.`);
}

function rotationOutcomeUnknown(grace: Grace | undefined): CliError {
  return new CliError(7, 'REQUEST_TIMEOUT', 'The gateway request timed out; whether the key was rotated could not be determined.',
    `Do not repeat rotation blindly. Inspect the key's secret generations with ${commandName} api-keys view before rotating again. A rotation that did commit delivered no credential${grace === 'now'
      ? ', and with --grace now it would already have ended the previous secret.'
      : '; the previous secret would keep working until its grace window ends.'} Requests are not retried; allow longer with --timeout <seconds> or TOKEDEX_TIMEOUT. No token is displayed as a fallback.`);
}

function rotatedResponseInvalid(): CliError {
  return new CliError(1, 'KEY_ROTATED_RESPONSE_INVALID', 'The key was rotated and credential delivery completed, but public metadata was invalid.',
    `Inspect the key with ${commandName} api-keys view before rotating again. The credential destination is unchanged.`);
}

function cleanupUncertain(primary: CliError | undefined): CliError {
  return new CliError(1, 'TOKEN_FILE_CLEANUP_UNCERTAIN', 'Cleanup of the unused credential reservation could not be confirmed.',
    `${primary ? `Primary failure: ${primary.code}. ${primary.hint} ${primary.fix} ` : ''}Inspect the destination privately and gateway state before any further action. No cleanup retry or gateway retry was attempted.`);
}

function createdResponseInvalid(secretless: boolean): CliError {
  return new CliError(1, 'KEY_CREATED_RESPONSE_INVALID', secretless
    ? 'The secretless offer was created, but public metadata was invalid.'
    : 'The key was created and credential delivery completed, but public metadata was invalid.',
  secretless ? 'Inspect the gateway key list before repeating creation. No credential was issued or delivered.'
    : 'Inspect the gateway key list before repeating creation. The credential destination is unchanged.');
}

function listMaskLimit(): CliError {
  return new CliError(7, 'OUTPUT_MASK_LIMIT', 'The response could not be masked within the fixed output-mask limits; no values are displayed.',
    `Large pages can exceed these limits. A smaller page may fit through the generic api command, masked by the same policy: ${commandName} api GET /control/v1/inference-keys --field limit=20 --json. Masking cannot be disabled and no automatic retry was made.`);
}

export function writeResponseInvalid(): CliError {
  return new CliError(1, 'CHANGE_APPLIED_RESPONSE_INVALID', 'The gateway accepted the write, but its public response was invalid.',
    'Inspect gateway state before repeating the write. No response details or credentials are displayed, and no automatic retry was made.');
}

function requestedOwner(raw: unknown) {
  if (raw === undefined) return undefined;
  const invalid = () => usageError('Invalid owner JSON.',
    'Use an object with kind personal, service or none, and optional userId/workspaceId strings or null. Ownership and permissions are enforced by the gateway.');
  if (typeof raw !== 'string') throw invalid();
  let value: unknown;
  try { value = JSON.parse(raw) as unknown; } catch { throw invalid(); }
  if (!record(value) || Object.keys(value).some((key) => !['kind', 'userId', 'workspaceId'].includes(key)) ||
    (value.kind !== 'personal' && value.kind !== 'service' && value.kind !== 'none')) throw invalid();
  const userId = value.userId ?? null; const workspaceId = value.workspaceId ?? null;
  if ((userId !== null && typeof userId !== 'string') || (workspaceId !== null && typeof workspaceId !== 'string')) throw invalid();
  return { kind: value.kind, userId, workspaceId } satisfies NonNullable<HttpRequestBody<'POST /control/v1/inference-keys'>['owner']>;
}

export async function apiKeysList(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const connection = bearerConnection(parsed, env);
  const route = 'GET /control/v1/inference-keys' satisfies HttpRoute;
  const path = route.slice(4);
  const value = await getJson(connection, path);
  if (!record(value) || value.object !== 'list' || !Array.isArray(value.data) || !record(value.page) ||
    typeof value.page.hasMore !== 'boolean' || (value.page.next !== null && !text(value.page.next, [connection.token]))) throw invalidResponse();
  const masked = maskedOutput({ request: { method: 'GET', path }, response: value,
    output: { records: value.data.map((entry: unknown) => publicKey(entry, [connection.token])), cursor: value.page.next } }, [connection.token],
  listMaskLimit);
  return { keys: masked.records, hasMore: value.page.hasMore, nextCursor: masked.cursor };
}

export async function apiKeysCreate(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const secretless = parsed.values.get('secretless') === true;
  const file = parsed.values.get('token-file');
  const models = parsed.values.get('allowed-model');
  const owner = requestedOwner(parsed.values.get('owner'));
  const name = parsed.values.get('name'); const description = parsed.values.get('description'); const expiresAt = parsed.values.get('expires-at');
  if (typeof name !== 'string') throw usageError('A key name is required.');
  const body = { name, allowedModels: parsed.values.get('all-models') === true ? null : models as string[], secretless,
    ...(parsed.values.has('allowed-provider') ? { allowedProviders: (parsed.values.get('allowed-provider') as string[]).map(publicInput) } : parsed.values.get('all-providers') === true ? { allowedProviders: null } : {}),
    ...(typeof description === 'string' ? { description } : {}), ...(typeof expiresAt === 'string' ? { expiresAt } : {}),
    ...(owner === undefined ? {} : { owner }),
  } satisfies HttpRequestBody<'POST /control/v1/inference-keys'>;
  assertPublicStrings(body);
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: 'create-inference-key', ...body }) };
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(body, connection.token);
  const route = 'POST /control/v1/inference-keys' satisfies HttpRoute;
  const path = route.slice(5);
  preflightRequest({ method: 'POST', path, body }, [connection.token]);
  const destination = typeof file === 'string' ? reserveTokenFile(file, connection.token) : undefined;
  let committed = false;
  let primaryFailure: CliError | undefined;
  try {
    const value = await requestJson(connection, path, { method: 'POST', body });
    committed = true;
    if (!record(value) || (secretless ? value.token !== null : typeof value.token !== 'string' ||
      value.token.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(value.token))) throw deliveryFailure();
    const token = value.token as Created['token'];
    // Deliver before validating optional public metadata: a committed mint must not lose its only credential.
    if (typeof token === 'string' && destination) destination.deliver(token);
    const known = [connection.token, ...(typeof token === 'string' ? [token] : [])];
    let key;
    try { key = publicKey(value, known); }
    catch { throw createdResponseInvalid(secretless); }
    const masked = maskedOutput({ request: { method: 'POST', path, body }, response: value, output: { record: key } }, known,
      () => createdResponseInvalid(secretless));
    return { key: masked.record, credential: { delivered: !secretless, destination: secretless ? 'none' : 'token-file' }, preview: null };
  } catch (error: unknown) {
    if (error instanceof CliError) primaryFailure = error;
    if (committed && !(error instanceof CliError && error.code === 'KEY_CREATED_RESPONSE_INVALID')) throw deliveryFailure();
    if (error instanceof CliError && error.code === 'FORBIDDEN' && !secretless && owner?.kind === 'personal') throw new CliError(
      4, 'FORBIDDEN', 'The gateway denied key creation; a permission_denied refusal may require a secretless offer.',
      'A personal key for another holder requires --secretless; use the dashboard for session-only pickup. Gateway permissions and workspace policy still apply; no authorization bypass or retry was attempted.');
    throw error;
  } finally {
    try { destination?.close(); } catch {
      if (committed) throw deliveryFailure();
      throw cleanupUncertain(primaryFailure);
    }
  }
}

export async function apiKeysEdit(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const id = publicInput(parsed.values.get('id'));
  const body = { allowedProviders: parsed.values.get('all-providers') === true ? null : (parsed.values.get('allowed-provider') as string[]).map(publicInput) };
  if (parsed.values.get('dry-run') === true) return { key: null, preview: preview(parsed, env, { action: 'edit-inference-key', id, ...body }) };
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(body, connection.token);
  assertPublicStrings(id, connection.token);
  const path = `/control/v1/inference-keys/${encodeURIComponent(id)}`;
  preflightRequest({ method: 'PATCH', path, body }, [connection.token]);
  const value = await requestJson(connection, path, { method: 'PATCH', body });
  let key;
  try { key = keyDetail(value, [connection.token]); } catch { throw writeResponseInvalid(); }
  return { key: maskedOutput({ request: { method: 'PATCH', path, body }, response: value, output: key }, [connection.token], writeResponseInvalid), preview: null };
}

export async function apiKeysRevoke(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const id = publicInput(parsed.values.get('id'));
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: 'revoke-inference-key', id }) };
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(id, connection.token);
  const route = 'POST /control/v1/inference-keys/:keyId/revoke' satisfies HttpRoute;
  const body = {} satisfies HttpRequestBody<typeof route>;
  const path = route.slice(5).replace(':keyId', encodeURIComponent(id));
  preflightRequest({ method: 'POST', path, body }, [connection.token]);
  const value = await requestJson(connection, path, { method: 'POST', body });
  let key;
  try { key = publicKey(value, [connection.token]); }
  catch { throw writeResponseInvalid(); }
  const masked = maskedOutput({ request: { method: 'POST', path, body }, response: value, output: { record: key } },
    [connection.token], writeResponseInvalid);
  return { key: masked.record, preview: null };
}

export async function apiKeysView(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const id = publicInput(parsed.values.get('id'));
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(id, connection.token);
  const route = 'GET /control/v1/inference-keys/:keyId' satisfies HttpRoute;
  const path = route.slice(4).replace(':keyId', encodeURIComponent(id));
  const value = await getJson(connection, path);
  const key = keyDetail(value, [connection.token]);
  return { key: maskedOutput({ request: { method: 'GET', path }, response: value, output: { record: key } }, [connection.token]).record };
}

export async function apiKeysToggle(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const action = parsed.node.operation!.id === 'api-keys.disable' ? 'disable' : 'enable';
  const id = publicInput(parsed.values.get('id'));
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: `${action}-inference-key`, id }) };
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(id, connection.token);
  const route = (action === 'disable' ? 'POST /control/v1/inference-keys/:keyId/disable' : 'POST /control/v1/inference-keys/:keyId/enable') satisfies HttpRoute;
  // The gateway parses no body on these routes, so none is sent.
  const path = route.slice(5).replace(':keyId', encodeURIComponent(id));
  preflightRequest({ method: 'POST', path }, [connection.token]);
  const value = await requestJson(connection, path, { method: 'POST' });
  let key;
  try { key = publicKey(value, [connection.token]); }
  catch { throw writeResponseInvalid(); }
  const masked = maskedOutput({ request: { method: 'POST', path }, response: value, output: { record: key } },
    [connection.token], writeResponseInvalid);
  return { key: masked.record, preview: null };
}

function rotation(value: unknown, secrets: readonly string[]) {
  const generation = (entry: unknown) => entry === null || (Number.isSafeInteger(entry) && (entry as number) >= 0);
  if (!record(value) || !record(value.rotated) || !generation(value.rotated.generation) || !generation(value.rotated.previousGeneration) ||
    (value.rotated.previousNotAfter !== null && !text(value.rotated.previousNotAfter, secrets))) throw rotatedResponseInvalid();
  const { generation: next, previousGeneration, previousNotAfter } = value.rotated;
  return { generation: next, previousGeneration, previousNotAfter } as Rotated['rotated'];
}

export async function apiKeysRotate(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const id = publicInput(parsed.values.get('id'));
  const grace = parsed.values.get('grace') as Grace | undefined;
  const route = 'POST /control/v1/inference-keys/:keyId/rotate' satisfies HttpRoute;
  const body = { ...(grace === undefined ? {} : { grace }),
    ...(parsed.values.get('end-previous-grace') === true ? { endPreviousGrace: true } : {}) } satisfies HttpRequestBody<typeof route>;
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: 'rotate-inference-key', id, ...body }) };
  const file = parsed.values.get('token-file');
  if (typeof file !== 'string') throw usageError('A new --token-file is required.');
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(id, connection.token);
  const path = route.slice(5).replace(':keyId', encodeURIComponent(id));
  preflightRequest({ method: 'POST', path, body }, [connection.token]);
  const destination = reserveTokenFile(file, connection.token);
  let committed = false;
  let primaryFailure: CliError | undefined;
  try {
    let value: unknown;
    try { value = await requestJson(connection, path, { method: 'POST', body }); }
    catch (error: unknown) {
      // requestJson's code for an accepted 2xx whose body could not be read: the rotation stands.
      if (error instanceof CliError && error.code === 'CHANGE_APPLIED_RESPONSE_INVALID') committed = true;
      else if (error instanceof CliError && error.code === 'REQUEST_TIMEOUT') throw rotationOutcomeUnknown(grace);
      throw error;
    }
    committed = true;
    if (!record(value) || typeof value.token !== 'string' || value.token.length > 8192 ||
      !/^[A-Za-z0-9._~+/-]+=*$/u.test(value.token)) throw rotationDeliveryFailure(grace);
    const token = value.token as Rotated['token'];
    // Deliver before validating public metadata: a committed rotation must not lose its only credential.
    destination.deliver(token);
    const known = [connection.token, token];
    let key;
    try { key = publicKey(value, known); }
    catch { throw rotatedResponseInvalid(); }
    const masked = maskedOutput({ request: { method: 'POST', path, body }, response: value,
      output: { record: key, rotation: rotation(value, known) } }, known, rotatedResponseInvalid);
    return { key: masked.record, rotation: masked.rotation, credential: { delivered: true, destination: 'token-file' }, preview: null };
  } catch (error: unknown) {
    if (error instanceof CliError) primaryFailure = error;
    if (committed && !(error instanceof CliError && error.code === 'KEY_ROTATED_RESPONSE_INVALID')) throw rotationDeliveryFailure(grace);
    throw error;
  } finally {
    try { destination.close(); } catch {
      if (committed) throw rotationDeliveryFailure(grace);
      throw cleanupUncertain(primaryFailure);
    }
  }
}

const CREDENTIAL_KINDS: readonly NonNullable<Binding['kind']>[] = ['key', 'companion', 'bearer-token', 'slot'];

export async function providerKeysList(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const connection = bearerConnection(parsed, env);
  const route = 'GET /control/keys' satisfies HttpRoute;
  const path = route.slice(4);
  const value = await getJson(connection, path);
  if (!Array.isArray(value)) throw invalidResponse();
  const records = value.map((entry: unknown) => {
    if (!record(entry) || !text(entry.name, [connection.token]) ||
      (entry.source !== 'store' && entry.source !== 'environment' && entry.source !== 'unset')) throw invalidResponse();
    // What the catalogue binds the name as (key, companion, bearer-token or slot), as the init wizard asks for it; an older
    // gateway does not say, and a stored credential no binding claims has none.
    const kind = entry.kind;
    if (kind !== undefined && !CREDENTIAL_KINDS.includes(kind as NonNullable<Binding['kind']>)) throw invalidResponse();
    // A key ignored beside a workload identity principal, or a principal the gateway cannot use, and what to do.
    const warning = entry.warning;
    if (warning !== undefined && !text(warning, [connection.token])) throw invalidResponse();
    const listed = { name: entry.name, source: entry.source, ...(kind === undefined ? {} : { kind: kind as NonNullable<Binding['kind']> }),
      ...(warning === undefined ? {} : { warning }) } satisfies Pick<Binding, 'name' | 'source' | 'kind' | 'warning'>;
    const setting = entry.setting;
    if (setting === undefined) return listed;
    if (!record(setting) || !text(setting.label, [connection.token]) || (setting.value !== null && !text(setting.value, [connection.token]))) throw invalidResponse();
    return { ...listed, setting: { label: setting.label, value: setting.value } } satisfies Pick<Binding, 'name' | 'source' | 'kind' | 'warning' | 'setting'>;
  });
  return { bindings: maskedOutput({ request: { method: 'GET', path }, response: value, output: { records } }, [connection.token]).records };
}

function providerFieldOptions(parsed: ParsedCommand, option: 'setting' | 'field-env'): Map<string, string> {
  const entries = parsed.values.get(option);
  const fields = new Map<string, string>();
  if (!Array.isArray(entries)) return fields;
  for (const entry of entries) {
    const equals = String(entry).indexOf('=');
    if (equals < 1) throw usageError(`Invalid --${option} input.`, 'Use BINDING=VALUE for a public setting or BINDING=VARIABLE for a companion credential.');
    const name = publicInput(String(entry).slice(0, equals));
    const value = String(entry).slice(equals + 1);
    if (fields.has(name) || value.length === 0 || value.length > 1024 || /[\x00-\x1f\x7f]/u.test(value)
      || (option === 'field-env' && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value))) {
      throw usageError(`Invalid --${option} input.`, 'Supply one value per binding. For a companion credential, use the environment variable name.');
    }
    fields.set(name, value);
  }
  return fields;
}

function validProviderCredential(value: unknown, configuration: boolean): value is string {
  if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(value) > 8192) return false;
  if (configuration) return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value);
  return !/[\s\x00-\x1f\x7f]/u.test(value) || jsonObjectCredential(value);
}

/**
 * One JSON object, such as a service-account key, whose interior may hold JSON whitespace (its private key does even when
 * compacted), with none around it and no other whitespace or control character. providerKeysSet sends one as a jsonCredential
 * write, which the gateway takes only for a binding that reads JSON.
 */
function jsonObjectCredential(value: string): boolean {
  if (value !== value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|[^\S \t\n\r]/u.test(value)) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch { return false; }
}

export async function providerKeysSet(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const name = publicInput(parsed.values.get('name'));
  const source = parsed.values.get('value-env');
  if (source !== undefined && (typeof source !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(source))) throw usageError(
    'Invalid credential environment selector.', 'Use --value-env NAME with an environment variable name, never a literal value.');
  const settings = providerFieldOptions(parsed, 'setting');
  const selectors = providerFieldOptions(parsed, 'field-env');
  const configuration = settings.size + selectors.size > 0;
  const fields = [...settings.keys(), ...selectors.keys()];
  if (fields.includes(name) || new Set(fields).size !== fields.length) throw usageError('Each provider binding may be supplied once.');
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: 'set-provider-binding', name, ...(configuration ? { fields } : {}) }) };
  const connection = bearerConnection(parsed, env);
  assertPublicStrings([name, ...fields, ...settings.values()], connection.token);
  const file = parsed.values.get('value-file');
  const raw = typeof source === 'string' ? env[source] : typeof file === 'string' ? readTokenFile(file) : await readSecretStdin();
  const value = typeof source === 'string' ? raw : raw?.replace(/\r?\n$/u, '');
  if (!validProviderCredential(value, configuration)) throw usageError(
    'Invalid provider credential input.', 'Supply a nonempty UTF-8 credential of at most 8192 bytes, without whitespace unless it is one JSON object such as a service-account key, via protected file, redirected stdin or explicit environment selector.');
  const credentials = new Map([[name, value]]);
  for (const [binding, selector] of selectors) {
    const companion = env[selector];
    if (!validProviderCredential(companion, true)) throw usageError('Invalid companion credential input.', 'Set the explicitly selected environment variable to a nonempty UTF-8 credential of at most 8192 bytes.');
    credentials.set(binding, companion);
  }
  const secrets = [...credentials.values()];
  if (secrets.some((secret) => name.includes(secret))) throw usageError('A credential binding name must not contain the credential.');
  const route = 'PUT /control/keys/:name' satisfies HttpRoute;
  // A value holding whitespace can only be one JSON object (checked above), so it goes as a jsonCredential write: the
  // gateway takes it only for a binding that reads JSON, checked as it seals, and a gateway that predates it refuses it.
  const body = (configuration ? { configuration: { settings: Object.fromEntries(settings), credentials: Object.fromEntries(credentials) } }
    : /\s/u.test(value) ? { jsonCredential: value } : { value }) satisfies HttpRequestBody<typeof route>;
  const path = route.slice(4).replace(':name', encodeURIComponent(name));
  preflightRequest({ method: 'PUT', path, body }, [connection.token, ...secrets]);
  const reply = await requestJson(connection, path, { method: 'PUT', body });
  if (!record(reply) || reply.name !== name || reply.set !== true) throw writeResponseInvalid();
  const masked = maskedOutput({ request: { method: 'PUT', path, body }, response: reply, output: { name: reply.name } },
    [connection.token, ...secrets], writeResponseInvalid);
  return { binding: { name: masked.name, set: true } satisfies HttpResponseBody<typeof route>, preview: null };
}

export async function providerKeysRemove(parsed: ParsedCommand, env: Environment): Promise<Record<string, unknown>> {
  const name = publicInput(parsed.values.get('name'));
  if (parsed.values.get('dry-run') === true) return { preview: preview(parsed, env, { action: 'remove-provider-binding', name }) };
  const connection = bearerConnection(parsed, env);
  assertPublicStrings(name, connection.token);
  const route = 'DELETE /control/keys/:name' satisfies HttpRoute;
  const path = route.slice(7).replace(':name', encodeURIComponent(name));
  preflightRequest({ method: 'DELETE', path }, [connection.token]);
  const value = await requestJson(connection, path, { method: 'DELETE' });
  if (!record(value) || value.removed !== name) throw writeResponseInvalid();
  const masked = maskedOutput({ request: { method: 'DELETE', path }, response: value, output: { name: value.removed } },
    [connection.token], writeResponseInvalid);
  return { removed: masked.name satisfies HttpResponseBody<typeof route>['removed'], preview: null };
}

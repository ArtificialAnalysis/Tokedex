import type { HttpResponseBody, HttpRoute } from '@tokedex/gateway/http-types';
import { readInput } from './api.js';
import type { Environment } from './connection.js';
import { commandName } from './command-name.js';
import { CliError, usageError } from './errors.js';
import { bearerConnection, getJson, invalidResponse, isRefusedInput, requestJson } from './http.js';
import { assertPublicStrings, preview, record, writeResponseInvalid } from './keys.js';
import { outputMaskLimit, preflightRequest, requestMaskLimit } from './masked-output.js';
import { createMasker, maskOutput } from './output-mask.js';
import type { ParsedCommand } from './parser.js';

type Data = Record<string, unknown>;
type Accept = (value: unknown) => Data | undefined;
type Operation = (parsed: ParsedCommand, env: Environment) => Promise<Data>;
interface Request {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  /** Displayed in a dry-run instead of the body, when the body must not be echoed. */
  shown?: unknown;
}

/** Never stricter than the gateway's public id grammar. */
function publicId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || /[\p{Cc}\p{Cf}\u2028\u2029]|^\s|\s$/u.test(value)) throw usageError(`Invalid ${label}.`,
    'Use 1-512 characters without control or format characters, line separators, or whitespace at either end; never a credential.');
  assertPublicStrings(value);
  return value;
}
/** Route parameters only: a dot segment cannot name one. */
function idOf(parsed: ParsedCommand): string {
  const id = publicId(parsed.values.get('id'), 'resource id');
  if (id === '.' || id === '..') throw usageError('Invalid resource id.', 'A resource id in a route cannot be . or ..; never a credential.');
  return id;
}
function route(template: string, ...ids: readonly string[]): string {
  let index = 0;
  return template.replace(/:[A-Za-z]+/gu, () => encodeURIComponent(ids[index++]!));
}
const state = (value: unknown) => value === undefined ? undefined : value === 'true';
const groupInventoryPath = '/control/v1/catalogue/groups';

async function jsonFile(path: unknown, check: (value: unknown) => boolean = record): Promise<unknown> {
  const invalid = () => usageError('The definition file must contain the documented JSON object.',
    'Supply a UTF-8 JSON object file of at most 1 MiB; no file content is displayed.');
  if (typeof path !== 'string') throw invalid();
  let value: unknown;
  try { value = JSON.parse(await readInput(path)) as unknown; } catch { throw invalid(); }
  if (!check(value)) throw invalid();
  return value;
}

/** Runs one route; local input is already validated, and nothing is sent or read for a write dry-run. */
async function send(parsed: ParsedCommand, env: Environment, request: Request, accept: Accept): Promise<Data> {
  const write = parsed.node.operation?.effect === 'write';
  const { method, path, body } = request;
  if (write && parsed.values.get('dry-run') === true) {
    assertPublicStrings([decodeURIComponent(path), body], env.TOKEDEX_TOKEN);
    const planned = preview(parsed, env, { action: parsed.node.operation!.id, method, path,
      body: request.shown ?? body ?? null });
    let limited = false;
    const shown = maskOutput(planned, [env.TOKEDEX_TOKEN ?? ''], { requestRoot: planned.request, onLimit: () => { limited = true; } });
    if (limited || !record(shown)) throw requestMaskLimit();
    return { preview: shown };
  }
  const connection = bearerConnection(parsed, env);
  assertPublicStrings([decodeURIComponent(path), body], connection.token);
  const sent = { method, path, body: body ?? null };
  // A request the masker cannot finish would make any reply unprintable: refuse before anything is applied.
  preflightRequest(sent, [connection.token]);
  // Compiled-catalogue writes and previews republish the catalogue, which can take seconds on a large one.
  const publication = method !== 'GET' && path.startsWith('/control/compiled/');
  // The inventory combines all Groups, routers and deployments in one reply,
  // so it may be twice the usual size and have twice the nodes to mask.
  const inventory = path === groupInventoryPath;
  const inventoryLimits = inventory ? { responseLimitMiB: 2 } : undefined;
  const value = method === 'GET' && !path.includes('?') ? await getJson(connection, path, inventoryLimits)
    : await requestJson(connection, path, { method, mutating: write, ...(publication ? { timeoutMs: 30_000 } : {}),
      ...(body === undefined ? {} : { body }) });
  const data = accept(value);
  if (data === undefined) throw write ? writeResponseInvalid() : invalidResponse();
  const output = write ? { ...data, preview: null } : data;
  // Learn aliases from the whole reply, then mask the projection in one pass.
  // The projection copies validated values out of the reply, so learning from
  // it again would visit parts of the catalogue twice against the same limit.
  const masker = createMasker({ request: sent, response: value }, [connection.token], { requestRoot: sent, ...(inventory ? { maxNodes: 200_000 } : {}) });
  const masked = masker.mask(output);
  if (masker.limit !== null || !record(masked)) {
    if (!write) throw outputMaskLimit();
    throw new CliError(1, 'OUTPUT_MASK_LIMIT', 'The gateway applied the change, but its response could not be masked within the fixed output-mask limits; no values are displayed.',
      'Inspect gateway state before repeating the write. Masking cannot be disabled, no values are displayed and no automatic retry was made.');
  }
  return masked;
}

// Response records are checked against the gateway's documented fields; extra fields pass through and are masked.
type Check = (value: unknown) => boolean;
const text: Check = (value) => typeof value === 'string';
const flag: Check = (value) => typeof value === 'boolean';
const count: Check = (value) => typeof value === 'number' && Number.isFinite(value);
const nullable = (check: Check): Check => (value) => value === null || check(value);
const optional = (check: Check): Check => (value) => value === undefined || check(value);
const oneOf = (...values: readonly unknown[]): Check => (value) => values.includes(value);
const list = (check: Check): Check => (value) => Array.isArray(value) && value.every((entry) => check(entry));
const texts = list(text);
const shape = (fields: Readonly<Record<string, Check>>) => (value: unknown): value is Data =>
  record(value) && Object.entries(fields).every(([name, check]) => check(Object.hasOwn(value, name) ? value[name] : undefined));

type CatalogueModel = HttpResponseBody<'GET /control/v1/catalogue/models'>['data'][number];
const modelKinds = ['group', 'model-group', 'custom'] as const satisfies readonly CatalogueModel['kind'][];
const catalogueModel = shape({ object: oneOf('catalogue_model'), id: text, clientDialects: texts, kind: oneOf(...modelKinds), clientProfiles: optional(record) });
const inventoryGroup = { groupId: text, clientDialectId: text, publicModelId: text, addressable: flag, enabled: flag, listed: flag, available: flag, deploymentIds: texts };
const customRoute = shape({ groupId: text, clientDialectId: text, publicModelId: text, providerOrder: texts, defaultProviderOrder: texts,
  listed: flag, available: flag, readyProviderIds: optional(texts), routingSetBy: optional(oneOf('operator')) });
const groupsView = shape({ object: oneOf('list'), dialect_bindings_digest: text, data: list(shape(inventoryGroup)),
  unreviewed: list(shape({ ...inventoryGroup, trust: oneOf('unreviewed') })),
  unreviewed_routes: optional(list(customRoute)),
  model_groups: list(shape({ modelGroupId: text, publicModelId: text, enabled: flag, listed: flag,
    clientDialects: list(shape({ clientDialectId: text, available: flag, candidates: list(shape({ modelId: text, groupId: text, available: flag })) })) })) });
const reach = shape({ memberOnly: list(shape({ groupId: text, clientDialectId: text, usedBy: texts })), unaddressed: texts });
const addressesView = shape({
  sources: list(shape({ groupId: text, publicModelId: text, clientDialectId: text, enabled: flag, listed: flag, totalNativeAttemptCeiling: optional(count) })),
  intent: shape({ sourceEdits: record, addresses: record }),
  addresses: list(shape({ clientDialectId: text, address: text, groupId: text, reviewedHolder: nullable(text), sourceGroupId: nullable(text),
    modelGroupId: optional(text), origin: oneOf('reviewed', 'repointed', 'released', 'added'), listed: optional(flag) })),
  modelGroups: list(shape({ modelGroupId: text, origin: oneOf('reviewed', 'operator'), enabled: flag, listed: flag,
    addresses: list(shape({ clientDialectId: text, address: text })), stale: optional(text) })),
  problems: texts, serving: reach });
const explanation = shape({ members: list(shape({ model: text, outcome: oneOf('ranked', 'excluded') })),
  strategy: optional(shape({ source: oneOf('reviewed', 'operator'), id: text, digest: text })) });
const strategyGroup = shape({ id: text, available: flag, explanation: optional(explanation), problem: optional(text) });
const strategyView = shape({ language: oneOf('strategy-tree.v1'), fields: list(shape({ name: text, type: text, minimum: count, maximum: count })),
  comparisons: texts, sortFields: texts, metrics: texts, sortDirections: texts, limits: record, facts: record, maximumNativeAttempts: count,
  definitions: list(shape({ id: text, digest: optional(text), errors: list(shape({ path: text, code: text, message: text })), modelGroups: list(strategyGroup) })) });
const capabilitiesView = shape({ schema: oneOf('compiled-admin-capabilities.v1'), addresses: flag, modelGroups: flag, customModels: flag,
  modelGroupStrategies: list(shape({ id: text, version: text, needsMetadata: flag, needsRankingVariant: flag, maximumNativeAttempts: count })),
  operatorStrategies: optional(strategyView), failureClasses: texts, clientDialects: texts,
  customModelPolicy: optional(shape({ allowPrivateNetworkOrigins: flag, credentialSources: texts, credentialPrefix: text })) });
// Prices stay the decimal strings the gateway sent. Tool names are not checked, so a new priced tool is not a failure.
const perCall: Check = (value) => record(value) && Object.values(value).every(text);
const rates = (rate: Check) => ({ input: text, output: text, cachedInput: rate, cacheWrite: rate, cacheWriteLong: rate });
const cardRates = { ...rates(optional(text)), reasoningOutput: optional(text) };
const priceCard = shape({ ...cardRates, tiers: optional(list(shape({ ...cardRates, aboveInputTokens: count }))), toolCalls: optional(perCall) });
const cataloguePrice = shape({ ...rates(nullable(text)), tiers: list(shape({ ...rates(nullable(text)), aboveInputTokens: count })), toolCalls: perCall });
const priceOverride = shape({ object: oneOf('price_override'), id: text, provider: text, model: text, price: priceCard, free: flag,
  note: nullable(text), updatedAt: nullable(text) });
// The catalogue's list price comes from a capture, or from the provider's cited pricing page.
const rateSource: Check = (value) => shape({ kind: oneOf('capture'), capturedAt: text })(value)
  || shape({ kind: oneOf('reviewed'), documentation: text, retrievedAt: text })(value);
const pricingView = shape({ object: oneOf('pricing'), catalogueRevision: nullable(text),
  month: shape({ windowStart: nullable(text), calls: count, unpricedCalls: count, estimatedCalls: count }),
  coverage: shape({ deployments: count, priced: count, unpriced: texts }),
  data: list(shape({ deploymentId: text, provider: text, model: text, source: nullable(text), version: nullable(text), price: nullable(priceCard),
    free: flag, catalogue: nullable(shape({ price: cataloguePrice, sources: shape({ rates: rateSource }) })),
    override: nullable(priceOverride) })),
  models: list(shape({ id: text, kind: oneOf(...modelKinds), deploymentIds: texts })), overrides: list(priceOverride) });
const modelGroupPreview = shape({ members: list(shape({ modelId: text, rankingVariants: list(shape({ variantId: text, intelligenceIndex: nullable(shape({ value: count, estimated: flag })) })) })),
  customMembers: optional(list(shape({ position: count, customModel: text, modelId: text, available: flag, reason: optional(text) }))), explanation });

const viewed: Accept = (value) => addressesView(value) ? { view: value } : undefined;
const strategies: Accept = (value) => strategyView(value) ? { strategies: value } : undefined;

const declarationKeys = ['publicModelId', 'baseUrl', 'upstreamModelId', 'protocol', 'messages', 'headers', 'sessionHeader', 'price', 'credential', 'listed'];
const providerDeclarationKeys = ['publicModelId', 'provider', 'upstreamModelId', 'protocol', 'messages', 'inputs', 'price', 'listed'];
const protocols = ['openai.chat-completions', 'openai.responses', 'anthropic.messages'];
const providerProtocols = [...protocols, 'google.generate-content', 'bedrock.converse'];
// A declared price: input and output, with optional prompt-cache rates.
const priceRateKeys = ['input', 'output', 'cachedInput', 'cacheWrite', 'cacheWriteLong'];
const cacheRateFlags = [['price-cached-input', 'cachedInput'], ['price-cache-write', 'cacheWrite'], ['price-cache-write-long', 'cacheWriteLong']] as const;

function declaredPrice(value: unknown, rate: Check = text): value is Data {
  return record(value) && ((value.free === true && Object.keys(value).length === 1)
    || (shape({ input: rate, output: rate, cachedInput: optional(rate), cacheWrite: optional(rate), cacheWriteLong: optional(rate) })(value)
      && Object.keys(value).every((key) => priceRateKeys.includes(key))));
}

// The gateway's USD per million token grammar accepts up to seven integer and six fractional digits.
const priceRate: Check = (value) => typeof value === 'string' && /^(?:0|[1-9]\d{0,6})(?:\.\d{1,6})?$/u.test(value);

function requireCreatePrice(value: unknown): void {
  if (!declaredPrice(value, priceRate) || (value.free !== true && Number(value.input) === 0 && Number(value.output) === 0)) {
    throw usageError('Creating a custom model requires an explicit price.',
      'Use --free or --price-input with --price-output. With --body-file, include price {"free":true} or decimal-string input and output rates in USD per million tokens. Choose explicit free if both rates are zero.');
  }
}

/**
 * Only the gateway's unconditional shape rules; origin policy and naming rules stay the gateway's. Replies may add fields, which are dropped.
 * A model from a provider names `provider` in place of `baseUrl` and `credential`; its reply shows the provider's origin and API.
 */
function declaration(value: unknown, strict = true) {
  if (!record(value)) return undefined;
  const hosted = typeof value.provider === 'string';
  if (strict && Object.keys(value).some((key) => !(hosted ? providerDeclarationKeys : declarationKeys).includes(key))) return undefined;
  const { publicModelId, baseUrl, upstreamModelId, protocol, messages, headers, sessionHeader, inputs, price, credential, listed, qualification } = value;
  if (typeof publicModelId !== 'string' || typeof upstreamModelId !== 'string' || (listed !== undefined && typeof listed !== 'boolean')) return undefined;
  if (!hosted && typeof baseUrl !== 'string') return undefined;
  // A provider's default API needs no protocol in a request; a reply always names it.
  if (!(hosted && strict && protocol === undefined) && (typeof protocol !== 'string' || !(hosted ? providerProtocols : protocols).includes(protocol))) return undefined;
  const messagesShape = hosted ? shape({ apiVersion: optional(text), maxOutputTokens: (value) => Number.isSafeInteger(value) && Number(value) > 0 })
    : shape({ apiVersion: text, maxOutputTokens: (value) => Number.isSafeInteger(value) && Number(value) > 0 });
  if (messages !== undefined && (!messagesShape(messages) || Object.keys(messages).some((key) => !['apiVersion', 'maxOutputTokens'].includes(key)))) return undefined;
  if ((!hosted && protocol === 'anthropic.messages' && messages === undefined)
    || (protocol !== undefined && protocol !== 'anthropic.messages' && messages !== undefined)) return undefined;
  if (headers !== undefined && (hosted || !record(headers) || Object.values(headers).some((header) => typeof header !== 'string'))) return undefined;
  if (sessionHeader !== undefined && (hosted || typeof sessionHeader !== 'string')) return undefined;
  if (inputs !== undefined && (!hosted || !Array.isArray(inputs) || inputs.some((input) => input !== 'image' && input !== 'file'))) return undefined;
  if (price !== undefined && !declaredPrice(price)) return undefined;
  if (!strict && qualification !== undefined && !shape({ status: oneOf('pending', 'testing', 'failed', 'enabled') })(qualification)) return undefined;
  if (hosted && strict && credential !== undefined) return undefined;
  const source = hosted ? 'provider' : credential === undefined ? 'none' : record(credential) && Object.keys(credential).length === 1 &&
    ['environment', 'custody', 'provider', 'pool'].includes(Object.keys(credential)[0]!) && typeof Object.values(credential)[0] === 'string'
    ? Object.keys(credential)[0]! : undefined;
  if (source === undefined) return undefined;
  if (typeof baseUrl === 'string') {
    let url: URL;
    try { url = new URL(baseUrl); } catch { return undefined; }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' ||
      url.search !== '' || url.hash !== '' || baseUrl.includes('?') || baseUrl.includes('#')) return undefined;
  } else if (baseUrl !== undefined) return undefined;
  return { publicModelId, ...(hosted ? { provider: value.provider } : {}), ...(baseUrl === undefined ? {} : { baseUrl }), upstreamModelId,
    ...(protocol === undefined ? {} : { protocol }), ...(messages === undefined ? {} : { messages }),
    ...(headers === undefined ? {} : { headers }), ...(sessionHeader === undefined ? {} : { sessionHeader }), ...(inputs === undefined ? {} : { inputs }),
    ...(price === undefined ? {} : { price }), ...(!strict && qualification !== undefined ? { qualification } : {}), ...(listed === undefined ? {} : { listed }),
    ...(source === 'pool' && record(credential) ? { pool: credential.pool } : {}), upstreamAuth: source };
}

const apis: Readonly<Record<string, string>> = { 'chat-completions': 'openai.chat-completions', responses: 'openai.responses', messages: 'anthropic.messages',
  gemini: 'google.generate-content', 'bedrock-converse': 'bedrock.converse' };

/** A model from a provider, as the flags declare it. The gateway applies every rule beyond its shape. */
function providerModelBody(parsed: ParsedCommand): Data {
  const values = parsed.values;
  const api = values.get('api');
  const maximum = values.get('max-output-tokens');
  const inputs = typeof values.get('inputs') === 'string' ? (values.get('inputs') as string).split(',').map((input) => input.trim()) : undefined;
  if (inputs !== undefined && (inputs.some((input) => input !== 'image' && input !== 'file') || new Set(inputs).size !== inputs.length)) {
    throw usageError('--inputs lists image, file or both, comma-separated.');
  }
  const priceInput = values.get('price-input');
  const priceOutput = values.get('price-output');
  // The provider model id travels in a response header, so the gateway takes visible ASCII only.
  const providerModel = values.get('provider-model');
  if (typeof providerModel !== 'string' || providerModel.length > 512 || !/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/u.test(providerModel)) {
    throw usageError('--provider-model takes 1 to 512 visible ASCII characters, with no space at either end.');
  }
  return {
    publicModelId: publicId(values.get('id'), 'gateway model id'),
    provider: publicId(values.get('provider'), 'provider id'),
    upstreamModelId: publicId(values.get('provider-model'), 'provider model id'),
    ...(typeof api === 'string' ? { protocol: apis[api] } : {}),
    ...(typeof maximum === 'number' ? { messages: { maxOutputTokens: maximum } } : {}),
    ...(inputs === undefined ? {} : { inputs }),
    ...(values.get('free') === true ? { price: { free: true } } : typeof priceInput === 'string' ? { price: { input: priceInput, output: priceOutput,
      ...Object.fromEntries(cacheRateFlags.flatMap(([flag, rate]) => (typeof values.get(flag) === 'string' ? [[rate, values.get(flag)]] : []))) } } : {}),
    ...(values.get('unlisted') === true ? { listed: false } : {}),
  };
}

const read = (path: string, accept: Accept): Operation => (parsed, env) => send(parsed, env, { method: 'GET', path }, accept);

export const groupsList = read(groupInventoryPath, (value) => groupsView(value)
    ? { providers: value.data, routers: value.model_groups, unreviewed: value.unreviewed, bindingsDigest: value.dialect_bindings_digest } : undefined);

const inventoryDeployments = shape({ deployments: optional(list(shape({ deploymentId: text, providerId: text, providerName: optional(text), ready: flag,
  price: optional(shape({ input: text, output: text })) }))) });
type InventoryDeployment = { deploymentId: string; providerId: string; providerName?: string; ready: boolean; price?: Data };

/**
 * One Group's provider order, read from the inventory: its members' providers
 * in member order, each ready when any of its members is, priced by its first
 * member with a catalogue list price or a declared hosted price.
 */
export const groupsShow: Operation = (parsed, env) => {
  const id = idOf(parsed);
  return send(parsed, env, { method: 'GET', path: groupInventoryPath }, (value) => {
    if (!groupsView(value) || !inventoryDeployments(value)) return undefined;
    const group = (value.data as Data[]).find((row) => row.groupId === id);
    const unreviewed = ((value.unreviewed_routes ?? []) as Data[]).find((row) => row.groupId === id);
    if (group === undefined && unreviewed !== undefined) {
      const serving = (value.unreviewed as Data[]).find((row) => row.groupId === id);
      const deploymentIds = new Set((serving?.deploymentIds ?? []) as string[]);
      const deployments = ((value.deployments ?? []) as InventoryDeployment[]).filter((deployment) => deploymentIds.has(deployment.deploymentId));
      const ready = unreviewed.readyProviderIds === undefined ? undefined : new Set(unreviewed.readyProviderIds as string[]);
      return { provider: { groupId: id, publicModelId: unreviewed.publicModelId, clientDialectId: unreviewed.clientDialectId,
        strategy: 'routing.ordered.v1', setBy: unreviewed.routingSetBy === 'operator' ? 'operator' : 'catalogue',
        order: (unreviewed.providerOrder as string[]).map((providerId) => {
          const deployment = deployments.find((candidate) => candidate.providerId === providerId);
          return { providerId, ready: ready?.has(providerId) ?? deployment?.ready ?? false,
            ...(deployment?.providerName === undefined ? {} : { providerName: deployment.providerName }),
            ...(deployment?.price === undefined ? {} : { price: { input: deployment.price.input, output: deployment.price.output } }) };
        }),
        ...(unreviewed.routingSetBy === 'operator' ? { defaultOrder: unreviewed.defaultProviderOrder } : {}) } };
    }
    if (group === undefined) throw new CliError(5, 'NOT_FOUND', 'The inventory lists no provider configuration with this id.',
      'List provider configurations with models providers list and use a groupId it prints.');
    const routingSetBy = group.routingSetBy; const defaultOrder = group.defaultProviderOrder;
    if ((routingSetBy !== undefined && routingSetBy !== 'operator') || !optional(texts)(defaultOrder)) return undefined;
    const byId = new Map(((value.deployments ?? []) as InventoryDeployment[]).map((deployment) => [deployment.deploymentId, deployment]));
    const members = (group.deploymentIds as string[]).flatMap((deploymentId) => byId.get(deploymentId) ?? []);
    const order = [...new Set(members.map((member) => member.providerId))].map((providerId) => {
      const own = members.filter((member) => member.providerId === providerId);
      const providerName = own.find((member) => member.providerName !== undefined)?.providerName;
      const price = own.find((member) => member.price !== undefined)?.price;
      return { providerId, ...(providerName === undefined ? {} : { providerName }), ready: own.some((member) => member.ready),
        ...(price === undefined ? {} : { price: { input: price.input, output: price.output } }) };
    });
    return { provider: { groupId: id, publicModelId: group.publicModelId, clientDialectId: group.clientDialectId,
      strategy: typeof group.routingStrategyId === 'string' ? group.routingStrategyId : null,
      setBy: routingSetBy === 'operator' ? 'operator' : 'catalogue', order,
      ...(routingSetBy === 'operator' && defaultOrder !== undefined ? { defaultOrder } : {}) } };
  });
};

export const groupsToggle: Operation = (parsed, env) => {
  const id = idOf(parsed);
  return send(parsed, env, { method: 'PATCH', path: route('/control/compiled/groups/:groupId', id),
    body: { enabled: parsed.node.name === 'enable' } }, (value) => shape({ groupId: oneOf(id), clientDialectId: text, publicModelId: text,
    enabled: flag, discovery: shape({ listed: flag }) })(value) ? { provider: value } : undefined);
};

export const groupsEdit: Operation = (parsed, env) => {
  const enabled = state(parsed.values.get('enabled')); const listed = state(parsed.values.get('listed'));
  const order = parsed.values.has('provider-order') ? parsed.values.get('provider-order') as string[] : undefined;
  // --default-order restores the catalogue's routing.
  const routing = parsed.values.get('default-order') === true ? null : order === undefined ? undefined : { providerOrder: order };
  return send(parsed, env, { method: 'PATCH', path: route('/control/compiled/source-edits/:groupId', idOf(parsed)),
    body: { ...(enabled === undefined ? {} : { enabled }), ...(listed === undefined ? {} : { listed }), ...(routing === undefined ? {} : { routing }) } }, viewed);
};

export const sourceEditsRemove: Operation = (parsed, env) =>
  send(parsed, env, { method: 'DELETE', path: route('/control/compiled/source-edits/:groupId', idOf(parsed)) }, viewed);

export const modelsList: Operation = (parsed, env) => {
  const path = 'GET /control/v1/catalogue/models' satisfies HttpRoute;
  return send(parsed, env, { method: 'GET', path: path.slice(4) },
    (value) => shape({ object: oneOf('list'), data: list(catalogueModel) })(value) ? { models: value.data } : undefined);
};

export const modelsToggle: Operation = async (parsed, env) => {
  const body = await jsonFile(parsed.values.get('body-file'), (value) => record(value) && Array.isArray(value.changes));
  return send(parsed, env, { method: 'PATCH', path: '/control/compiled/toggles', body },
    (value) => record(value) && Number.isSafeInteger(value.updated) ? { updated: value.updated } : undefined);
};

export const customModelsList = read('/control/compiled/custom-models', (value) => {
  if (!shape({ customModels: list(record) })(value)) return undefined;
  const models = (value.customModels as unknown[]).map((model) => {
    if (shape({ publicModelId: text, entryIndex: count, entryRevision: text, problem: shape({ code: oneOf('invalid_declaration'), message: text }) })(model)) {
      return { publicModelId: model.publicModelId, entryIndex: model.entryIndex, entryRevision: model.entryRevision, problem: model.problem };
    }
    const parsed = declaration(model, false);
    return parsed !== undefined && typeof parsed.listed === 'boolean'
      ? { ...parsed, ...(record(model) && typeof model.revision === 'string' ? { revision: model.revision } : {}) } : undefined;
  });
  return models.every((model) => model !== undefined) ? { customModels: models } : undefined;
});

export const customModelsStatus = read('/control/v1/catalogue/custom-models',
  (value) => shape({ customModels: list(shape({ publicModelId: text, provider: optional(text), status: oneOf('serving', 'disabled'),
    qualification: optional(shape({ status: oneOf('pending', 'testing', 'failed', 'enabled'),
      failure: optional(oneOf('missing_credential', 'upstream_auth', 'upstream_not_found', 'upstream_rate_limited', 'upstream_error', 'timeout', 'protocol_mismatch', 'cap_exceeded', 'cancelled', 'stale', 'incompatible', 'interrupted')),
      failedCheck: optional(oneOf('history', 'streaming', 'function_call', 'function_result')) })),
    problem: optional(shape({ code: text, message: text })) })) })(value) ? { customModels: value.customModels } : undefined);

export const customModelProviders: Operation = (parsed, env) => {
  const workspace = parsed.values.get('workspace-id');
  const path = `/control/compiled/custom-model-providers${workspace === undefined ? '' : `?workspaceId=${encodeURIComponent(publicId(workspace, 'workspace id'))}`}`;
  return send(parsed, env, { method: 'GET', path }, (value) => shape({ providers: list(shape({
    providerId: text, label: text, protocols: list(oneOf(...providerProtocols)), defaultProtocol: optional(oneOf(...providerProtocols)), workspaceDependent: flag,
    unavailableReason: optional(text),
  })) })(value) ? { providers: value.providers } : undefined);
};

export const customModelPools: Operation = (parsed, env) => {
  const workspace = parsed.values.get('workspace-id');
  const path = `/control/compiled/custom-model-pools${workspace === undefined ? '' : `?workspaceId=${encodeURIComponent(publicId(workspace, 'workspace id'))}`}`;
  return send(parsed, env, { method: 'GET', path }, (value) => {
    if (!shape({ pools: list(shape({ id: text, baseUrl: text, protocol: oneOf(...protocols), available: flag, unavailableReason: optional(text) })) })(value)) return undefined;
    return { pools: (value.pools as Data[]).map(({ id, baseUrl, protocol, available, unavailableReason }) => ({ id, baseUrl, protocol, available,
      ...(unavailableReason === undefined ? {} : { unavailableReason }) })) };
  });
};

const apiFlag: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(apis).map(([flag, protocol]) => [protocol, flag]));

/**
 * What the gateway would refuse about a model from a provider, said here from
 * the provider list's metadata: a refusal's server details are never shown.
 */
async function checkProviderModel(parsed: ParsedCommand, env: Environment, body: Data): Promise<void> {
  const { providers } = await customModelProviders(parsed, env);
  const choice = (providers as Data[]).find((entry) => entry.providerId === body.provider);
  if (choice === undefined) throw usageError(`No catalogue provider has the id ${String(body.provider)}.`, `Run ${commandName} models custom providers for provider ids; nothing was saved.`);
  if (typeof choice.unavailableReason === 'string') throw usageError(choice.unavailableReason, 'Nothing was saved.');
  const offered = choice.protocols as string[];
  const flags = offered.map((protocol) => `--api ${apiFlag[protocol]}`).join(' or ');
  const fallback = offered.length === 1 ? offered[0] : choice.defaultProtocol;
  const protocol = typeof body.protocol === 'string' ? body.protocol : typeof fallback === 'string' ? fallback : undefined;
  if (protocol === undefined) throw usageError(`${String(choice.label)} serves more than one API; choose one.`, `Add ${flags}; nothing was saved.`);
  if (!offered.includes(protocol)) throw usageError(`${String(choice.label)} can't serve a custom model on ${apiFlag[protocol] ?? protocol}.`, `Use ${flags}; nothing was saved.`);
  if (protocol !== 'anthropic.messages' && body.messages !== undefined) throw usageError('--max-output-tokens applies only to a Messages API.', 'Leave it out; nothing was saved.');
}

export const customModelsCreate: Operation = async (parsed, env) => {
  const fromProvider = parsed.values.get('provider') !== undefined;
  const body = fromProvider ? providerModelBody(parsed) : await jsonFile(parsed.values.get('body-file'));
  requireCreatePrice(record(body) ? body.price : undefined);
  if (fromProvider && parsed.values.get('dry-run') !== true) await checkProviderModel(parsed, env, body as Data);
  const requested = declaration(body);
  if (requested === undefined) throw usageError('The custom model declaration does not match the gateway shape.',
    'From a provider, include provider, upstreamModelId and publicModelId, with optional protocol to override automatic API selection. You can add inputs (image, file), listed and messages {maxOutputTokens} for Messages. A model on your own server needs publicModelId, baseUrl, upstreamModelId and protocol (openai.chat-completions, openai.responses or anthropic.messages). A Messages server also needs messages {apiVersion,maxOutputTokens}. You can add headers {NAME: VALUE}, sessionHeader NAME, listed and credential {"environment": NAME}, {"custody": NAME}, {"pool": ID}, or {"provider": ID}. Each declaration needs price {input,output} or {free:true}.');
  try {
    return await send(parsed, env, { method: 'POST', path: '/control/compiled/custom-models', body, shown: requested }, (value) => {
      const created = declaration(value, false);
      return created?.publicModelId === requested.publicModelId && created.provider === requested.provider && typeof created.listed === 'boolean' ? { customModel: created } : undefined;
    });
  } catch (error) {
    // What is left for the gateway to refuse, named without its server details.
    if (fromProvider && isRefusedInput(error)) {
      throw usageError('The gateway refused this model.', `Check for a reviewed model, an existing declaration for this provider and gateway model ID, a conflicting model ID or visibility setting, or invalid price rates. Run ${commandName} models custom list. Nothing was saved.`);
    }
    throw error;
  }
};

function customModelMemberPath(parsed: ParsedCommand, id: string): { path: string; provider?: string } {
  const base = route('/control/compiled/custom-models/:publicModelId', id);
  const requestProvider = parsed.values.get('provider');
  const query = new URLSearchParams();
  const provider = requestProvider === undefined ? undefined : publicId(requestProvider, 'provider id');
  if (provider !== undefined) query.set('provider', provider);
  const revision = parsed.node.name === 'remove' && parsed.values.has('revision') ? publicId(parsed.values.get('revision'), 'declaration revision') : undefined;
  if (revision !== undefined) query.set('revision', revision);
  return { path: query.size === 0 ? base : `${base}?${query.toString()}`, ...(provider === undefined ? {} : { provider }) };
}

export const customModelsEdit: Operation = async (parsed, env) => {
  const id = idOf(parsed);
  const { path, provider } = customModelMemberPath(parsed, id);
  const revision = publicId(parsed.values.get('revision'), 'declaration revision');
  const body = await jsonFile(parsed.values.get('body-file'));
  const requested = declaration(body);
  if (requested === undefined || requested.publicModelId !== id || (provider !== undefined && requested.provider !== provider)) {
    throw usageError('The declaration must match the selected gateway model ID and provider.');
  }
  return send(parsed, env, { method: 'PUT', path, body: { revision, declaration: body }, shown: { revision, declaration: requested } }, (value) => {
    const edited = declaration(value, false);
    return edited?.publicModelId === id && edited.provider === requested.provider && typeof edited.listed === 'boolean' ? { customModel: edited } : undefined;
  });
};

export const customModelsSetVisibility: Operation = (parsed, env) => {
  const id = idOf(parsed);
  const listed = state(parsed.values.get('listed'));
  const expectedListed = state(parsed.values.get('expected-listed'));
  return send(parsed, env, { method: 'PATCH', path: route('/control/compiled/custom-models/:publicModelId', id), body: { listed, expectedListed } },
    (value) => record(value) && value.publicModelId === id && value.listed === listed ? { customModel: { publicModelId: id, listed } } : undefined);
};

export const customModelsRemove: Operation = (parsed, env) => {
  const id = idOf(parsed);
  const { path, provider } = customModelMemberPath(parsed, id);
  return send(parsed, env, { method: 'DELETE', path },
    (value) => record(value) && value.removed === id && value.provider === provider ? { removed: id, ...(provider === undefined ? {} : { provider }) } : undefined);
};

export const adminCapabilities = read('/control/compiled/capabilities', (value) => capabilitiesView(value) ? { capabilities: value } : undefined);

export const addressesList = read('/control/compiled/addresses', (value) => addressesView(value)
  ? { sources: value.sources, intent: value.intent, aliases: value.addresses, routers: value.modelGroups,
    problems: value.problems, serving: value.serving } : undefined);

function addressChange(parsed: ParsedCommand) {
  const clientDialectId = publicId(parsed.values.get('client-dialect'), 'client dialect id');
  const address = publicId(parsed.values.get('address'), 'alias');
  if (parsed.node.name === 'remove' || parsed.values.get('restore') === true) return { clientDialectId, address, entry: null };
  const group = parsed.values.get('group'); const router = parsed.values.get('router');
  const replaces = parsed.values.get('replaces'); const listed = state(parsed.values.get('listed'));
  const target = group !== undefined ? { sourceGroupId: publicId(group, 'Group id') }
    : router !== undefined ? { modelGroupId: publicId(router, 'router id') } : null;
  return { clientDialectId, address, entry: { target, replaces: replaces === undefined ? null : publicId(replaces, 'reviewed holder id'),
    ...(listed === undefined ? {} : { listed }) } };
}

export const addressesEdit: Operation = (parsed, env) =>
  send(parsed, env, { method: 'PATCH', path: '/control/compiled/addresses', body: { changes: [addressChange(parsed)] } }, viewed);

export const addressesPreview: Operation = (parsed, env) =>
  send(parsed, env, { method: 'POST', path: '/control/compiled/addresses/preview', body: { changes: [addressChange(parsed)] } },
    (value) => reach(value) ? { memberOnly: value.memberOnly, unaddressed: value.unaddressed } : undefined);

export const modelGroupsList = read('/control/compiled/addresses',
  (value) => addressesView(value) ? { routers: value.modelGroups, settings: (value.intent as Data).modelGroups ?? {} } : undefined);

export const modelGroupsPut: Operation = async (parsed, env) => {
  const id = idOf(parsed);
  const body = await jsonFile(parsed.values.get('body-file'));
  return send(parsed, env, { method: 'PUT', path: route('/control/compiled/model-groups/:modelGroupId', id), body }, viewed);
};

export const modelGroupsPreview: Operation = async (parsed, env) => {
  const body = await jsonFile(parsed.values.get('body-file'));
  return send(parsed, env, { method: 'POST', path: '/control/compiled/model-groups/preview', body },
    (value) => modelGroupPreview(value) ? { members: value.members, customMembers: value.customMembers ?? [], explanation: value.explanation } : undefined);
};

export const modelGroupsRemove: Operation = (parsed, env) =>
  send(parsed, env, { method: 'DELETE', path: route('/control/compiled/model-groups/:modelGroupId', idOf(parsed)) }, viewed);

export const modelGroupsEdit: Operation = (parsed, env) => {
  const enabled = state(parsed.values.get('enabled')); const listed = state(parsed.values.get('listed'));
  return send(parsed, env, { method: 'PATCH', path: route('/control/compiled/model-group-edits/:modelGroupId', idOf(parsed)),
    body: { ...(enabled === undefined ? {} : { enabled }), ...(listed === undefined ? {} : { listed }) } }, viewed);
};

export const modelGroupEditsRemove: Operation = (parsed, env) =>
  send(parsed, env, { method: 'DELETE', path: route('/control/compiled/model-group-edits/:modelGroupId', idOf(parsed)) }, viewed);

export const strategiesList = read('/control/compiled/model-group-strategies', strategies);

export const strategiesExplain: Operation = (parsed, env) => {
  const router = parsed.values.get('router');
  const query = router === undefined ? '' : `?${new URLSearchParams({ 'model-group': publicId(router, 'router id') }).toString()}`;
  return send(parsed, env, { method: 'GET', path: `${route('/control/compiled/model-group-strategies/:strategyId/explain', idOf(parsed))}${query}` },
    (value) => list(strategyGroup)(value) ? { explanations: value } : undefined);
};

export const strategiesPut: Operation = async (parsed, env) => {
  const id = idOf(parsed);
  const body = await jsonFile(parsed.values.get('body-file'));
  return send(parsed, env, { method: 'PUT', path: route('/control/compiled/model-group-strategies/:strategyId', id), body }, strategies);
};

export const strategiesRemove: Operation = (parsed, env) =>
  send(parsed, env, { method: 'DELETE', path: route('/control/compiled/model-group-strategies/:strategyId', idOf(parsed)) }, strategies);

export const pricingList = read('/control/v1/pricing', (value) => pricingView(value)
    ? { catalogueRevision: value.catalogueRevision, coverage: value.coverage, month: value.month,
      deployments: value.data, models: value.models, overrides: value.overrides } : undefined);

async function priceBody(parsed: ParsedCommand) {
  const note = parsed.values.get('note');
  if (note !== undefined) assertPublicStrings(note);
  const price = parsed.values.get('free') === true ? { free: true } : { price: await jsonFile(parsed.values.get('price-file')) };
  const apply = parsed.values.get('apply-to-unpriced') === true;
  return { ...price, ...(note === undefined ? {} : { note }), ...(apply ? { applyToUnpriced: true } : {}) };
}
// What pricing calls made with no price did: counts, and the cost when the reader may see money.
const repriced = shape({ calls: count, estimatedCalls: count, unpricedCalls: count, cost: nullable(shape({ amount: text, currency: text })), workspaceIds: texts });
const repricedOf = (value: Data) => ({ calls: value.calls, estimatedCalls: value.estimatedCalls, unpricedCalls: value.unpricedCalls, cost: value.cost, workspaceIds: value.workspaceIds });
// An override set with --apply-to-unpriced also says what it priced.
const override = (matches: (value: Data) => boolean): Accept => (value) => {
  if (!priceOverride(value) || !matches(value)) return undefined;
  const priced = value.repriced;
  if (priced === undefined) return { override: value };
  return repriced(priced) ? { override: value, repriced: repricedOf(priced) } : undefined;
};

/** Refusals to price calls, named without the gateway's details. */
async function pricingUnpriced<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isRefusedInput(error)) {
      throw usageError('The gateway refused to price these calls.', `No price covers this provider model yet: set one with ${commandName} pricing overrides set, or give the model its own price, then run this again. Nothing was priced.`);
    }
    throw error;
  }
}

const unpricedView = shape({ object: oneOf('list'), retentionDays: count,
  data: list(shape({ provider: text, model: text, models: texts, deploymentIds: texts, calls: count, estimatedCalls: count,
    usage: shape({ inputTokens: count, outputTokens: count, cachedInputTokens: count, cacheCreationInputTokens: count, reasoningOutputTokens: count }),
    firstSeenAt: nullable(text), lastSeenAt: nullable(text),
    price: nullable(shape({ source: text, version: text, price: priceCard, free: flag })), uncoveredCalls: count })) });

/** `--since`: an ISO time, or a number of days back (`30d`). */
function sinceOf(raw: unknown, now: number): string | undefined {
  if (raw === undefined) return undefined;
  const days = typeof raw === 'string' ? /^([1-9][0-9]{0,4})d$/u.exec(raw) : null;
  if (days !== null) return new Date(now - Number(days[1]) * 86_400_000).toISOString();
  const at = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/u.test(raw) ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(at)) throw usageError('Invalid --since.', 'Use an ISO time such as 2026-11-01T00:00:00Z, or a number of days back such as 30d.');
  return new Date(at).toISOString();
}

export const unpricedList: Operation = (parsed, env) => {
  const since = sinceOf(parsed.values.get('since'), Date.now());
  const query = since === undefined ? '' : `?${new URLSearchParams({ since }).toString()}`;
  return send(parsed, env, { method: 'GET', path: `/control/v1/pricing/unpriced${query}` },
    (value) => unpricedView(value) ? { retentionDays: value.retentionDays, models: value.data } : undefined);
};

export const unpricedPrice: Operation = (parsed, env) => {
  const provider = publicId(parsed.values.get('provider'), 'provider id');
  const model = publicId(parsed.values.get('model'), 'model id');
  const estimate = parsed.values.get('preview') === true;
  return pricingUnpriced(() => send(parsed, env, { method: 'POST', path: '/control/v1/pricing/unpriced/reprice', body: { provider, model, ...(estimate ? { dryRun: true } : {}) } },
    (value) => shape({ object: oneOf('unpriced_reprice'), provider: oneOf(provider), model: oneOf(model), dryRun: oneOf(estimate) })(value) && repriced(value)
      ? { priced: { preview: estimate, ...repricedOf(value) } } : undefined));
};

export const overridesSet: Operation = async (parsed, env) => {
  const provider = publicId(parsed.values.get('provider'), 'provider id');
  const model = publicId(parsed.values.get('model'), 'model id');
  const body = { provider, model, ...await priceBody(parsed) };
  return pricingUnpriced(() => send(parsed, env, { method: 'POST', path: '/control/v1/pricing/overrides', body },
    override((value) => value.provider === provider && value.model === model)));
};

export const overridesEdit: Operation = async (parsed, env) => {
  const id = idOf(parsed);
  const body = await priceBody(parsed);
  return pricingUnpriced(() => send(parsed, env, { method: 'PATCH', path: route('/control/v1/pricing/overrides/:overrideId', id), body },
    override((value) => value.id === id)));
};

export const overridesRemove: Operation = (parsed, env) => {
  const id = idOf(parsed);
  return send(parsed, env, { method: 'DELETE', path: route('/control/v1/pricing/overrides/:overrideId', id) },
    (value) => shape({ object: oneOf('price_override'), id: oneOf(id), deleted: oneOf(true) })(value) ? { removed: id } : undefined);
};

// Workspaces, their policy layers, key previews, provenance, availability, spend
// reports and key templates. These routes are outside the gateway's HttpRoute
// types, so each reply is checked here. Each projection keeps validated leaves
// under neutral names (the masker erases anything under a key-like name), is
// masked once together with the request and the whole raw reply, and is then
// renamed to its public output names.
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { bearerConnection, invalidResponse, requestJson } from './http.js';
import { assertPublicStrings, preview, publicInput, record, text, writeResponseInvalid } from './keys.js';
import { maskedOutput, outputMaskLimit, preflightRequest } from './masked-output.js';
import type { ParsedCommand } from './parser.js';

type Data = Record<string, unknown>;
/** A validated neutral projection and how its masked copy becomes public output. */
interface Projection<Output> { output: Output; publish: (masked: Output) => Data }
function projection<Output>(output: Output, publish: (masked: Output) => Data): Projection<Output> {
  return { output, publish };
}

const base = '/control/v1/workspaces';

// ── Local input ─────────────────────────────────────────────────────────────

/** An opaque public value the gateway validates; only shape and credential checks are local. */
function opaque(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) throw usageError(
    `Invalid ${label}.`, 'Use 1-512 characters without control or format characters; never a credential.');
  assertPublicStrings(value);
  return value;
}
function optionalOpaque(parsed: ParsedCommand, name: string, label: string): string | undefined {
  const value = parsed.values.get(name);
  return value === undefined ? undefined : opaque(value, label);
}
/** Object keys checked against the bearer; previews and output take key names from the input, unmasked. */
function assertPublicKeys(value: unknown, token?: string): void {
  if (Array.isArray(value)) for (const entry of value) assertPublicKeys(entry, token);
  else if (record(value)) for (const [name, entry] of Object.entries(value)) {
    assertPublicStrings(name, token);
    assertPublicKeys(entry, token);
  }
}
// The object keys the gateway accepts in each JSON option, at every depth: its policy layer and budget
// parsers refuse any other field. A leaf holds no object anywhere beneath it.
type Fields = 'leaf' | { readonly [name: string]: Fields };
const moneyCap: Fields = { window: 'leaf', limit: 'leaf' };
const layerFields: Fields = { models: 'leaf', providers: 'leaf', maxKeyLifetimeDays: 'leaf', keyRpmMax: 'leaf', keyBudgetMax: moneyCap };
function onlyFields(value: unknown, fields: Fields): boolean {
  if (Array.isArray(value)) return value.every((entry) => onlyFields(entry, fields));
  if (!record(value)) return true;
  if (fields === 'leaf') return false;
  return Object.entries(value).every(([name, entry]) => Object.hasOwn(fields, name) && onlyFields(entry, fields[name]!));
}
function fieldList(fields: Fields): string {
  return fields === 'leaf' ? '' : Object.entries(fields).map(([name, inner]) => inner === 'leaf' ? name : `${name} (${fieldList(inner)})`).join(', ');
}
interface JsonInput { readonly check: (value: unknown) => boolean; readonly expected: string; readonly fields: Fields }
const objectOrNull = (value: unknown) => value === null || record(value);
const layerInput: JsonInput = { check: objectOrNull, expected: 'a JSON policy layer object or null', fields: layerFields };
const budgetInput: JsonInput = { check: objectOrNull, expected: 'a JSON {"window","limit"} object or null', fields: moneyCap };
const tagsInput: JsonInput = { check: (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string'),
  expected: 'a JSON array of tag strings', fields: 'leaf' };
/**
 * Inline JSON options only, so a dry-run reads no file or stdin. Only the gateway's field names may be keys,
 * checked before any profile access: a dry-run cannot compare keys with a bearer kept only in a profile.
 */
function json(parsed: ParsedCommand, name: string, input: JsonInput): unknown {
  const raw = parsed.values.get(name);
  if (raw === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(String(raw)) as unknown; } catch { value = undefined; }
  if (value === undefined || !input.check(value)) throw usageError(`Invalid --${name} JSON.`, `Use ${input.expected}; the gateway validates its fields.`);
  if (!onlyFields(value, input.fields)) throw usageError('JSON object keys must be gateway field names.',
    `--${name} takes only ${fieldList(input.fields)}; never a credential.`);
  assertPublicKeys(value);
  return value;
}
function workspaceId(parsed: ParsedCommand): string {
  return publicInput(parsed.values.get('id'));
}
function path(...segments: readonly string[]): string {
  return [base, ...segments.map((segment) => encodeURIComponent(segment))].join('/');
}
/** Only supplied values are sent; omitted options leave gateway state unchanged. */
function defined(body: Record<string, unknown>): Data {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}
function acknowledge(parsed: ParsedCommand): string | undefined {
  return optionalOpaque(parsed, 'acknowledge', 'review digest');
}
function remediation(parsed: ParsedCommand): { clampExpiryDays: number } | undefined {
  const days = parsed.values.get('clamp-expiry-days');
  return typeof days === 'number' ? { clampExpiryDays: days } : undefined;
}

// ── Reply checks ────────────────────────────────────────────────────────────

// Echoes of the bearer are left to the masker, which prints them as █.
function str(value: unknown): string {
  if (!text(value, [])) throw invalidResponse();
  return value;
}
function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : str(value);
}
function strs(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value.map((entry) => str(entry));
}
function int(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw invalidResponse();
  return value;
}
function nullableInt(value: unknown): number | null {
  return value === null || value === undefined ? null : int(value);
}
function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw invalidResponse();
  return value;
}
function obj(value: unknown): Record<string, unknown> {
  if (!record(value)) throw invalidResponse();
  return value;
}
function money(value: unknown) {
  const v = obj(value);
  const limit = str(v.limit);
  if (!/^\d+(?:\.\d+)?$/u.test(limit)) throw invalidResponse();
  return { window: str(v.window), limit };
}
function nullableMoney(value: unknown) {
  return value === null || value === undefined ? null : money(value);
}

function layer(value: unknown) {
  const v = obj(value);
  return { models: v.models === undefined ? null : strs(v.models), providers: v.providers === undefined ? null : strs(v.providers), lifetimeDays: nullableInt(v.maxKeyLifetimeDays),
    rpmMax: nullableInt(v.keyRpmMax), budgetMax: nullableMoney(v.keyBudgetMax) };
}
type Layer = ReturnType<typeof layer>;
function publicLayer(m: Layer | null) {
  return m === null ? null : { models: m.models, providers: m.providers, maxKeyLifetimeDays: m.lifetimeDays, keyRpmMax: m.rpmMax,
    keyBudgetMax: m.budgetMax };
}

/** A workspace view; `detail` replies also carry its layers and budgets. */
function workspace(value: unknown, detail: boolean) {
  const v = obj(value);
  if (v.object !== 'workspace') throw invalidResponse();
  const counts = obj(v.counts); const access = obj(v.modelAccess);
  const spend = v.spend === undefined || v.spend === null ? null : obj(v.spend);
  if (detail && (v.guardrail === undefined || v.rules === undefined || v.budget === undefined || v.keyBudgetDefault === undefined)) throw invalidResponse();
  return {
    id: str(v.id), slug: str(v.slug), name: str(v.name), purpose: nullableStr(v.purpose), tags: strs(v.tags),
    status: str(v.status), statusChangedAt: nullableStr(v.statusChangedAt), statusReason: nullableStr(v.statusReason),
    isDefault: bool(v.isDefault), policyRevision: int(v.policyRevision),
    counts: { active: int(counts.activeKeys), people: int(counts.people),
      nonCompliant: nullableInt(counts.nonCompliant), expiringSoon: nullableInt(counts.expiringSoon) },
    delegatedTo: strs(v.delegatedTo),
    modelAccess: { mode: str(access.mode), listed: nullableInt(access.listed), restricted: int(access.restricted), providersOff: int(access.providersOff) },
    // Not named guardrail: a limit the guardrail sets carries source "guardrail" under a key-like name, which masks that name.
    ceiling: v.guardrail === undefined ? null : layer(v.guardrail), rules: v.rules === undefined ? null : layer(v.rules),
    budget: nullableMoney(v.budget), budgetDefault: nullableMoney(v.keyBudgetDefault),
    idpBindings: v.idpBindings === undefined ? null : (Array.isArray(v.idpBindings) ? v.idpBindings : invalid()).map((entry: unknown) => {
      const binding = obj(entry);
      // pushed: whether the provider has pushed this group over SCIM; null where it pushes no groups.
      return { providerId: str(binding.providerId), group: str(binding.group), role: str(binding.role),
        budget: nullableMoney(binding.budget), pushed: binding.pushed === undefined ? null : bool(binding.pushed) };
    }),
    spend: spend === null ? null : { spent: nullableStr(spend.spent), calls: nullableInt(spend.calls), limit: nullableStr(spend.limit), percent: nullableInt(spend.percent) },
  };
}
type Workspace = ReturnType<typeof workspace>;
function publicWorkspace(m: Workspace) {
  const { counts, ceiling, rules, budgetDefault, ...rest } = m;
  return { ...rest, counts: { activeKeys: counts.active, people: counts.people,
    nonCompliant: counts.nonCompliant, expiringSoon: counts.expiringSoon },
  guardrail: publicLayer(ceiling), rules: publicLayer(rules), keyBudgetDefault: budgetDefault };
}
function invalid(): never {
  throw invalidResponse();
}

function review(value: unknown) {
  const v = obj(value);
  if (v.object !== 'access_review') throw invalidResponse();
  const c = obj(v.counts);
  return { kind: str(v.kind), target: str(v.target), baseRevision: int(v.baseRevision),
    requiresAcknowledgment: bool(v.requiresAcknowledgment), digest: str(v.digest),
    counts: { changes: int(c.changes), losingModels: int(c.keysLosingModels), suspended: int(c.keysSuspended),
      limitsLowered: int(c.limitsLowered), budgetsLowered: int(c.budgetsLowered), nonCompliant: int(c.nonCompliant),
      newlyNonCompliant: int(c.newlyNonCompliant), widening: int(c.widening), bindingsNarrowed: int(c.bindingsNarrowed),
      providersNarrowed: int(c.providersNarrowed) } };
}
type Review = ReturnType<typeof review>;
function publicReview(m: Review | null) {
  if (m === null) return null;
  const { counts, ...rest } = m;
  return { ...rest, counts: { changes: counts.changes, keysLosingModels: counts.losingModels, keysSuspended: counts.suspended,
    limitsLowered: counts.limitsLowered, budgetsLowered: counts.budgetsLowered, nonCompliant: counts.nonCompliant,
    newlyNonCompliant: counts.newlyNonCompliant, widening: counts.widening, bindingsNarrowed: counts.bindingsNarrowed,
    providersNarrowed: counts.providersNarrowed } };
}

/** A plain workspace view, or `{ workspace, review }`; the review is null when the reply has none. */
function workspaceChange(shape: 'view' | 'reviewed' | 'either') {
  return (value: unknown): Projection<{ workspace: Workspace; review: Review | null }> => {
    const v = obj(value);
    const plain = v.object === 'workspace';
    if ((shape === 'view' && !plain) || (shape === 'reviewed' && plain)) throw invalidResponse();
    const output = plain ? { workspace: workspace(v, true), review: null }
      : { workspace: workspace(v.workspace, true), review: v.review === null ? null : review(v.review) };
    return { output, publish: (m) => ({ workspace: publicWorkspace(m.workspace), ...(shape === 'view' ? {} : { review: publicReview(m.review) }) }) };
  };
}

function template(value: unknown) {
  const v = obj(value);
  if (v.object !== 'key_template') throw invalidResponse();
  return { id: str(v.id), slug: str(v.slug), name: str(v.name), description: str(v.description), kind: str(v.kind),
    lifetimeDays: nullableInt(v.lifetimeDays), budget: nullableMoney(v.budget), rpm: nullableInt(v.rpm),
    asksHeldBy: bool(v.asksHeldBy), seeded: bool(v.seeded), ...(v.usedBy === undefined ? {} : { usedBy: int(v.usedBy) }) };
}

function scalar(value: unknown): string | number | boolean | null | string[] {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return int(value);
  return Array.isArray(value) ? strs(value) : str(value);
}

function keyPreview(value: unknown): Projection<Data> {
  const v = obj(value);
  if (v.object !== 'key_preview') throw invalidResponse();
  if (bool(v.allowed) === false) {
    const refusal = obj(v.refusal);
    const output = { allowed: false, refusal: { code: str(refusal.code), message: str(refusal.message), param: nullableStr(refusal.param) },
      template: null, draft: null, adjustments: [], holderAccessEndsAt: null };
    return { output, publish: (m) => m };
  }
  const draft = obj(v.draft); const owner = obj(draft.owner); const limits = obj(draft.limits);
  const extension = draft.extension === undefined ? null : obj(draft.extension);
  if (!Array.isArray(v.adjustments)) throw invalidResponse();
  const output = {
    allowed: true, refusal: null, template: v.template === null ? null : template(v.template),
    draft: { owner: { kind: str(owner.kind), userId: nullableStr(owner.userId), workspaceId: str(owner.workspaceId) },
      allowedModels: draft.allowedModels === null ? null : strs(draft.allowedModels), expiresAt: nullableStr(draft.expiresAt),
      rpm: nullableInt(limits.rpm), templateId: extension === null ? null : str(extension.templateId) },
    adjustments: v.adjustments.map((entry: unknown) => {
      const adjustment = obj(entry);
      return { field: str(adjustment.field), from: scalar(adjustment.from), to: scalar(adjustment.to), reason: str(adjustment.reason) };
    }),
    holderAccessEndsAt: nullableStr(v.holderAccessEndsAt),
  };
  return { output, publish: (m) => m };
}

function provenance(value: unknown): Projection<Data> {
  const v = obj(value);
  if (v.object !== 'key_provenance') throw invalidResponse();
  const by = obj(v.createdBy); const minted = obj(v.rulesRevision); const current = obj(v.currentRulesRevision);
  const used = v.template === null ? null : obj(v.template);
  // The key id is withheld: the reply carries it under a key-like name, so it would always print masked.
  const output = { provenance: {
    name: str(v.name), createdAt: str(v.createdAt),
    createdBy: { kind: str(by.kind), id: nullableStr(by.id), name: nullableStr(by.name) },
    authority: nullableStr(v.authority),
    template: used === null ? null : { id: str(used.id), slug: str(used.slug), name: str(used.name) },
    rulesRevision: { org: nullableInt(minted.org), workspace: nullableInt(minted.workspace) },
    currentRulesRevision: { org: int(current.org), workspace: int(current.workspace) },
    policyChangedSince: bool(v.policyChangedSince),
  } };
  return { output, publish: (m) => m };
}

function availability(value: unknown): Projection<Data> {
  const v = obj(value);
  if (v.object !== 'workspace_availability' || !Array.isArray(v.models) || !Array.isArray(v.providers)) throw invalidResponse();
  const access = obj(v.modelAccess);
  const output = {
    workspaceId: str(v.workspaceId), workspaceStatus: str(v.workspaceStatus),
    modelAccess: { mode: str(access.mode), listed: access.listed === null ? null : strs(access.listed), source: nullableStr(access.source) },
    models: v.models.map((entry: unknown) => {
      const model = obj(entry);
      return { id: str(model.id), kind: str(model.kind), providers: strs(model.providers), status: str(model.status),
        restricted: bool(model.restricted), providersOff: strs(model.providersOff),
        prices: model.prices === undefined ? null : (Array.isArray(model.prices) ? model.prices : invalid()).map((item: unknown) => {
          const price = obj(item); const rates = price.price === null ? null : obj(price.price);
          return { provider: str(price.provider), model: str(price.model), free: bool(price.free),
            price: rates === null ? null : { input: str(rates.input), output: str(rates.output),
              cachedInput: nullableStr(rates.cachedInput), cacheWrite: nullableStr(rates.cacheWrite) } };
        }) };
    }),
    providers: v.providers.map((entry: unknown) => {
      const provider = obj(entry);
      return { id: str(provider.id), displayName: str(provider.displayName), status: str(provider.status),
        models: int(provider.models), callableModels: int(provider.callableModels) };
    }),
  };
  return { output, publish: (m) => m };
}

function spendRow(value: unknown) {
  const v = obj(value);
  // Key ids and names are withheld from rows.
  return { group: str(v.group), kind: str(v.kind), name: str(v.name), workspaceId: nullableStr(v.workspaceId),
    workspaceSlug: nullableStr(v.workspaceSlug), workspaceName: nullableStr(v.workspaceName), holderKind: nullableStr(v.keyKind),
    userId: nullableStr(v.userId), person: nullableStr(v.person), heldBy: nullableStr(v.heldBy), model: nullableStr(v.model),
    calls: int(v.calls), unpricedCalls: nullableInt(v.unpricedCalls), estimatedCalls: nullableInt(v.estimatedCalls),
    inputTokens: int(v.inputTokens), cachedInputTokens: int(v.cachedInputTokens), outputTokens: int(v.outputTokens),
    costUsd: str(v.costUsd), previousCostUsd: nullableStr(v.previousCostUsd), daily: strs(v.daily) };
}
type SpendRow = ReturnType<typeof spendRow>;
function publicSpendRow(m: SpendRow) {
  const { holderKind, ...rest } = m;
  return { ...rest, keyKind: holderKind };
}

function spendReport(value: unknown) {
  const v = obj(value);
  if (v.object !== 'spend_report' || !Array.isArray(v.data)) throw invalidResponse();
  const compare = v.compare === null ? null : obj(v.compare); const coverage = obj(v.coverage);
  const output = {
    period: str(v.period), periodStart: str(v.periodStart), periodEnd: str(v.periodEnd), current: bool(v.current),
    groupBy: str(v.groupBy), modelIds: nullableStr(v.modelIds), days: strs(v.days),
    compare: compare === null ? null : { period: str(compare.period), from: str(compare.from), to: str(compare.to), likeForLike: bool(compare.likeForLike) },
    rows: v.data.map((row: unknown) => spendRow(row)), total: spendRow(v.total),
    projectedCostUsd: nullableStr(v.projectedCostUsd),
    coverage: { calls: int(coverage.calls), pricedCalls: int(coverage.pricedCalls), unpricedCalls: int(coverage.unpricedCalls), estimatedCalls: int(coverage.estimatedCalls) },
  };
  return { output, publish: (m: typeof output) => ({ ...m, rows: m.rows.map(publicSpendRow), total: publicSpendRow(m.total) }) };
}

// ── Dry-run previews ────────────────────────────────────────────────────────

// The masker turns an object under a key-like name into one masked string, which a preview cannot rebuild,
// so budget objects there are previewed as their JSON text. A layer's number and null limits sit under
// key-like names too; they are previewed under these neutral names and restored afterwards.
const layerLeaves: Readonly<Record<string, string>> = { maxKeyLifetimeDays: 'lifetimeDays', keyRpmMax: 'rpmMax' };
const layers = ['guardrail', 'rules'];
const asText = (value: unknown) => value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
function previewName(layer: Record<string, unknown>, name: string): string {
  const neutral = layerLeaves[name];
  const value = layer[name];
  return neutral !== undefined && !Object.hasOwn(layer, neutral) &&
    (value === null || typeof value === 'number') ? neutral : name;
}
function previewBody(body: Data): Data {
  return Object.fromEntries(Object.entries(body).map(([name, value]) => {
    if (name === 'keyBudgetDefault') return [name, asText(value)];
    if (!layers.includes(name) || !record(value)) return [name, value];
    return [name, Object.fromEntries(Object.entries(value).map(([leaf, child]) =>
      [previewName(value, leaf), leaf === 'keyBudgetMax' ? asText(child) : child]))];
  }));
}
function restoredBody(body: Data, masked: unknown): unknown {
  if (!record(masked)) return masked;
  return Object.fromEntries(Object.entries(body).map(([name, value]) => {
    const shown = masked[name];
    if (!layers.includes(name) || !record(value) || !record(shown)) return [name, shown];
    return [name, Object.fromEntries(Object.keys(value).map((leaf) => [leaf, shown[previewName(value, leaf)]]))];
  }));
}
function previewMaskLimit(): CliError {
  return new CliError(7, 'OUTPUT_MASK_LIMIT', 'The dry-run preview could not be masked within the fixed output-mask limits; nothing was sent and no values are displayed.',
    'Nothing was applied. Change the requested values to preview them. Masking cannot be disabled.');
}

// ── Dispatch ────────────────────────────────────────────────────────────────

/** One GET; local input is validated by the caller first. Failures are read failures. */
async function read<Output>(parsed: ParsedCommand, env: Environment, route: string, query: Record<string, string | undefined>,
  project: (value: unknown) => Projection<Output>): Promise<Data> {
  const connection = bearerConnection(parsed, env);
  assertPublicStrings([route, query], connection.token);
  const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => value === undefined ? [] : [[name, value]])).toString();
  const request = { method: 'GET', path: search ? `${route}?${search}` : route };
  const value = await requestJson(connection, request.path, { method: 'GET' });
  const { output, publish } = project(value);
  return publish(maskedOutput({ request, response: value, output }, [connection.token]));
}

/**
 * One request with a JSON body. A write dry-run sends nothing and reads no profile, credential or input.
 * Once the gateway accepts a write, any reply or masking failure reports the change as applied.
 */
async function send<Output>(parsed: ParsedCommand, env: Environment, method: 'POST' | 'PUT' | 'PATCH', route: string, body: Data,
  project: (value: unknown) => Projection<Output>): Promise<Data> {
  const write = parsed.node.operation?.effect === 'write';
  assertPublicStrings([route, body]);
  if (write && parsed.values.get('dry-run') === true) {
    assertPublicKeys(body, env.TOKEDEX_TOKEN);
    let planned: ReturnType<typeof preview>;
    try { planned = preview(parsed, env, { action: parsed.node.operation!.id, method, path: route, body: previewBody(body) }); }
    catch (error: unknown) {
      if (error instanceof CliError && error.code === 'OUTPUT_MASK_LIMIT') throw previewMaskLimit();
      throw error;
    }
    return { preview: { ...planned, request: { ...planned.request, body: restoredBody(body, planned.request.body) } } };
  }
  const connection = bearerConnection(parsed, env);
  assertPublicStrings([route, body], connection.token);
  assertPublicKeys(body, connection.token);
  const request = { method, path: route, body };
  preflightRequest(request, [connection.token]);
  const value = await requestJson(connection, route, { method, body, mutating: write });
  let projected: Projection<Output>;
  if (!write) projected = project(value);
  else {
    try { projected = project(value); }
    catch { throw writeResponseInvalid(); }
  }
  const masked = maskedOutput({ request, response: value, output: projected.output }, [connection.token],
    write ? writeResponseInvalid : outputMaskLimit);
  return write ? { ...projected.publish(masked), preview: null } : projected.publish(masked);
}

export function workspacesList(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const status = optionalOpaque(parsed, 'status', 'status filter');
  return read(parsed, env, base, { status }, (value) => {
    const v = obj(value);
    if (v.object !== 'list' || !Array.isArray(v.data)) throw invalidResponse();
    return projection({ records: v.data.map((entry: unknown) => workspace(entry, false)) },
      (m) => ({ workspaces: m.records.map(publicWorkspace) }));
  });
}

export function workspacesShow(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = workspaceId(parsed);
  return read(parsed, env, path(id), {}, (value) => projection({ record: workspace(value, true) },
    (m) => ({ workspace: publicWorkspace(m.record) })));
}

export function workspacesCreate(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const body = defined({
    name: opaque(parsed.values.get('name'), 'workspace name'), slug: optionalOpaque(parsed, 'slug', 'slug'),
    purpose: optionalOpaque(parsed, 'purpose', 'purpose'), tags: json(parsed, 'tags', tagsInput),
    guardrail: json(parsed, 'guardrail', layerInput), rules: json(parsed, 'rules', layerInput),
    budget: json(parsed, 'budget', budgetInput),
    keyBudgetDefault: json(parsed, 'key-budget-default', budgetInput),
  });
  // The reply's suggested first-key call is withheld; the remaining reply is a workspace view.
  return send(parsed, env, 'POST', base, body, (value) => projection({ record: workspace(value, true) },
    (m) => ({ workspace: publicWorkspace(m.record) })));
}

export function workspacesEdit(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = workspaceId(parsed);
  const body = defined({
    name: optionalOpaque(parsed, 'name', 'workspace name'),
    purpose: optionalOpaque(parsed, 'purpose', 'purpose'), tags: json(parsed, 'tags', tagsInput),
  });
  return send(parsed, env, 'PATCH', path(id), body, workspaceChange('view'));
}

export function workspacesGuardrailSet(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = workspaceId(parsed);
  const body = defined({
    guardrail: json(parsed, 'guardrail', layerInput),
    budget: json(parsed, 'budget', budgetInput),
    keyBudgetDefault: json(parsed, 'key-budget-default', budgetInput),
    remediation: remediation(parsed), acknowledge: acknowledge(parsed),
  });
  return send(parsed, env, 'PUT', path(id, 'guardrail'), body, workspaceChange('reviewed'));
}

export function workspacesRulesSet(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = workspaceId(parsed);
  const body = defined({
    rules: json(parsed, 'rules', layerInput),
    keyBudgetDefault: json(parsed, 'key-budget-default', budgetInput),
    remediation: remediation(parsed), acknowledge: acknowledge(parsed),
  });
  return send(parsed, env, 'PUT', path(id, 'rules'), body, workspaceChange('reviewed'));
}

export function workspacesStatus(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = workspaceId(parsed);
  const action = parsed.node.name;
  const body = defined({ ...(action === 'pause' ? { reason: optionalOpaque(parsed, 'reason', 'pause reason') } : {}),
    ...(action === 'restore' ? {} : { acknowledge: acknowledge(parsed) }) });
  const shape = action === 'pause' ? 'reviewed' : action === 'archive' ? 'either' : 'view';
  return send(parsed, env, 'POST', path(id, action), body, workspaceChange(shape));
}

export function workspacesKeyPreview(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = workspaceId(parsed);
  const models = parsed.values.get('allowed-model');
  const rpm = parsed.values.get('rpm');
  const template = parsed.values.get('template-id');
  const body = defined({
    templateId: template === undefined ? undefined : publicInput(template), owner: optionalOpaque(parsed, 'owner', 'owner kind'),
    allowedModels: Array.isArray(models) ? models.map((model) => opaque(model, 'model id')) : undefined,
    expiresIn: optionalOpaque(parsed, 'expires-in', 'lifetime'), rpm: typeof rpm === 'number' ? rpm : undefined,
  });
  return send(parsed, env, 'POST', path(id, 'key-preview'), body, keyPreview);
}

export function workspacesKeyProvenance(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = workspaceId(parsed);
  const key = publicInput(parsed.values.get('key-id'));
  return read(parsed, env, `${path(id, 'keys', key)}/provenance`, {}, provenance);
}

export function workspacesAvailability(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = workspaceId(parsed);
  return read(parsed, env, path(id, 'availability'), {}, availability);
}

export function workspacesSpendReport(parsed: ParsedCommand, env: Environment): Promise<Data> {
  const id = parsed.values.get('id');
  const route = id === undefined ? path('spend-report') : path(publicInput(id), 'spend-report');
  const key = parsed.values.get('key-id');
  const query = { period: optionalOpaque(parsed, 'period', 'period'), groupBy: optionalOpaque(parsed, 'group-by', 'grouping'),
    keyId: key === undefined ? undefined : publicInput(key) };
  return read(parsed, env, route, query, spendReport);
}

export function workspacesTemplates(parsed: ParsedCommand, env: Environment): Promise<Data> {
  return read(parsed, env, '/control/v1/templates', {}, (value) => {
    const v = obj(value);
    if (v.object !== 'list' || !Array.isArray(v.data)) throw invalidResponse();
    return projection({ records: v.data.map((entry: unknown) => template(entry)) }, (m) => ({ templates: m.records }));
  });
}

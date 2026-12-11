// The records the workspaces model keeps in its own namespace, and the policy
// arithmetic the rest of the model and its routes share.
//
// A workspace carries two policy layers: the guardrail the organisation sets
// for it, and the rules its own administrators write, which may only tighten
// what the organisation allows. With the org layer on top, a key in a
// workspace is held to `[org, guardrail, rules, key]`: conjunctive for
// models and the smallest value for every limit. Who holds a role in a
// workspace is never stored here: that is a foundation role assignment scoped
// to the workspace's id.

import {
  CONTROL_CHARACTERS,
  DEFAULT_WORKSPACE_ID,
  MAX_ALLOWED_MODELS,
  MAX_BUDGET_LIMIT_NANO_USD,
  MAX_TAGS,
  TAG_PATTERN,
  displayNameOf,
  formatUsdAmount,
  invalid,
  isBudgetWindow,
  isDistinct,
  isIdentityProviderId,
  isEntityId,
  isIntegerIn,
  isModelId,
  isRecord,
  isUpstreamProviderId,
  isTagList,
  onlyFields,
  parseUsdAmount,
  seededEntityId,
  type AccessJson,
  type BudgetWindow,
  type EntityBody,
} from '../contract/index.js';

export { DEFAULT_WORKSPACE_ID };
export const DEFAULT_WORKSPACE_SLUG = 'default';
/** The Default workspace's name until someone renames it. */
export const DEFAULT_WORKSPACE_NAME = 'Default';

export const WORKSPACE_PURPOSES = ['project', 'team', 'app', 'environment', 'sandbox'] as const;
export type WorkspacePurpose = (typeof WORKSPACE_PURPOSES)[number];

export type WorkspaceStatus = 'active' | 'paused' | 'archived';

/** A workspace role as the API names it; stored as the `workspace_<role>` role of the catalogue. */
export const WORKSPACE_ROLE_NAMES = ['admin', 'developer', 'viewer'] as const;
export type WorkspaceRoleName = (typeof WORKSPACE_ROLE_NAMES)[number];

export const WORKSPACE_ROLE_IDS: Readonly<Record<WorkspaceRoleName, string>> = {
  admin: 'workspace_admin',
  developer: 'workspace_developer',
  viewer: 'workspace_viewer',
};

/** Within a workspace, Admin > Developer > Viewer. */
export const WORKSPACE_ROLE_RANK: Readonly<Record<WorkspaceRoleName, number>> = { admin: 3, developer: 2, viewer: 1 };

export function workspaceRoleName(roleId: string): WorkspaceRoleName | undefined {
  return WORKSPACE_ROLE_NAMES.find((name) => WORKSPACE_ROLE_IDS[name] === roleId);
}

export const ORG_ROLE_NAMES = ['owner', 'admin', 'viewer', 'member'] as const;
export type OrgRoleName = (typeof ORG_ROLE_NAMES)[number];

export const ORG_ROLE_RANK: Readonly<Record<OrgRoleName, number>> = { owner: 4, admin: 3, viewer: 2, member: 1 };

export function isOrgRole(roleId: string): roleId is OrgRoleName {
  return (ORG_ROLE_NAMES as readonly string[]).includes(roleId);
}

// ── Policy layers ────────────────────────────────────────────────────────────

export interface KeyBudgetCap {
  readonly window: BudgetWindow;
  readonly limitNanoUsd: number;
}

/** One layer. An absent field does not restrict. */
export interface PolicyLayer {
  /** A ceiling: a key may call only models every layer lists. */
  readonly models?: readonly string[];
  /** A ceiling over the upstream provider ids, intersected across layers. */
  readonly providers?: readonly string[];
  /** Issuance: a new key's expiry is clamped to it, and "never" is not offered. */
  readonly maxKeyLifetimeDays?: number;
  /** Runtime: every key in scope is held to this many requests a minute. */
  readonly keyRpmMax?: number;
  /** The most a per-key default budget may allow, in its window. */
  readonly keyBudgetMax?: KeyBudgetCap;
}

export const POLICY_FIELDS = ['models', 'providers', 'maxKeyLifetimeDays', 'keyRpmMax', 'keyBudgetMax'] as const;

export const EMPTY_LAYER: PolicyLayer = Object.freeze({});

export interface IdpBinding {
  /** Bindings are keyed by provider: the same group name from another provider means nothing here. */
  readonly providerId: string;
  readonly group: string;
  readonly role: WorkspaceRoleName;
  /**
   * The default budget of each person in the group, in this workspace (their
   * `user@workspace` budget), set while the provider pushes the group over
   * SCIM. The most generous of a person's bound groups applies; a budget an
   * administrator set for them wins.
   */
  readonly budget?: MoneyCapInput;
}

export const MAX_IDP_BINDINGS = 50;

const FORMAT_CHARACTERS = /\p{Cf}/u;

export interface WorkspaceRecord {
  readonly slug: string;
  readonly name: string;
  readonly purpose: WorkspacePurpose | null;
  readonly tags: readonly string[];
  readonly status: WorkspaceStatus;
  readonly statusChangedAt: number | null;
  /** Why it was paused ("security review"), shown to its viewers. */
  readonly statusReason: string | null;
  /** The organisation's layer for this workspace. */
  readonly guardrail: PolicyLayer;
  /** The workspace's own layer, tighten-only under the guardrail. */
  readonly rules: PolicyLayer;
  readonly idpBindings: readonly IdpBinding[];
  /** Moves with every guardrail or rules change; a key records the revision it was minted under. */
  readonly policyRevision: number;
  readonly createdAt: number;
}

export interface OrgPolicyRecord {
  readonly policy: PolicyLayer;
  /** When set, only the organisation edits identity-provider bindings; workspace admins may not. */
  readonly lockIdpBindings: boolean;
  readonly policyRevision: number;
}

export const DEFAULT_ORG_POLICY: OrgPolicyRecord = Object.freeze({ policy: EMPTY_LAYER, lockIdpBindings: false, policyRevision: 0 });

/** The Default workspace exists on every install, whether or not it was ever written. */
export function defaultWorkspace(): WorkspaceRecord {
  return {
    slug: DEFAULT_WORKSPACE_SLUG,
    name: DEFAULT_WORKSPACE_NAME,
    purpose: null,
    tags: [],
    status: 'active',
    statusChangedAt: null,
    statusReason: null,
    guardrail: EMPTY_LAYER,
    rules: EMPTY_LAYER,
    idpBindings: [],
    policyRevision: 0,
    createdAt: 0,
  };
}

// ── Seeded templates ─────────────────────────────────────────────────────────

export interface KeyTemplate {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  /** `personal` is the caller's own key; `workspace` is a workspace key that outlives its creator. */
  readonly kind: 'personal' | 'workspace';
  readonly lifetimeDays: number | null;
  readonly budget: { readonly window: BudgetWindow; readonly limitNanoUsd: number } | null;
  readonly rpm: number | null;
  /** Prompts for a "Held by" note: a key a person carries without signing in. */
  readonly asksHeldBy: boolean;
}

const TEMPLATE_IDS = {
  'coding-agent': seededEntityId('tpl', 1),
  'production-service': seededEntityId('tpl', 2),
  contractor: seededEntityId('tpl', 3),
} as const;

/** Code constants with fixed ids, so every install has them and none can be edited in this slice. */
export const SEEDED_TEMPLATES: readonly KeyTemplate[] = [
  {
    id: TEMPLATE_IDS['coding-agent'],
    slug: 'coding-agent',
    name: 'Coding agent',
    description: 'Your own key for Claude Code, Cursor or any SDK: 30 days, every model the workspace allows, $500 a month.',
    kind: 'personal',
    lifetimeDays: 30,
    budget: { window: 'month', limitNanoUsd: 500_000_000_000 },
    rpm: null,
    asksHeldBy: false,
  },
  {
    id: TEMPLATE_IDS['production-service'],
    slug: 'production-service',
    name: 'Production service',
    description: 'A workspace key for an app or service: it keeps working when people leave. 600 requests a minute.',
    kind: 'workspace',
    lifetimeDays: null,
    budget: null,
    rpm: 600,
    asksHeldBy: false,
  },
  {
    id: TEMPLATE_IDS.contractor,
    slug: 'contractor',
    name: 'Contractor',
    description: 'A workspace key someone carries without signing in: 30 days and $500 in total.',
    kind: 'workspace',
    lifetimeDays: 30,
    budget: { window: 'total', limitNanoUsd: 500_000_000_000 },
    rpm: null,
    asksHeldBy: true,
  },
];

/** A template by id or slug. */
export function findTemplate(idOrSlug: string): KeyTemplate | undefined {
  return SEEDED_TEMPLATES.find((template) => template.id === idOrSlug || template.slug === idOrSlug);
}

// ── Parsing ──────────────────────────────────────────────────────────────────

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_LIFETIME_DAYS = 3650;
const MAX_RPM = 1_000_000;

export function parseName(raw: unknown, param: string, max = 64): string {
  return displayNameOf(raw, param, max);
}

export function parseSlug(raw: unknown, param: string): string {
  if (typeof raw !== 'string' || !SLUG_PATTERN.test(raw)) throw invalid(param, `${param} is lower-case letters, digits and hyphens, 1 to 40 characters`);
  return raw;
}

/** A slug from a name: what the New workspace form suggests without asking. */
export function slugFrom(name: string): string {
  const base = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return base === '' ? 'workspace' : base;
}

export function parseTags(raw: unknown, param: string): readonly string[] {
  if (!isTagList(raw)) throw invalid(param, `${param} is at most ${MAX_TAGS} distinct tags matching ${TAG_PATTERN.source}`);
  return raw;
}

function parseModels(raw: unknown, param: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ALLOWED_MODELS) throw invalid(param, `${param} lists 1 to ${MAX_ALLOWED_MODELS} models; omit it for every model`);
  const models = raw.map((model, index) => {
    if (!isModelId(model)) throw invalid(`${param}[${index}]`, `${param}[${index}] is a model id`);
    return model;
  });
  if (!isDistinct(models)) throw invalid(param, `${param} must not repeat a model`);
  return models;
}

export function parseProviders(raw: unknown, param: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(isUpstreamProviderId) || !isDistinct(raw)) {
    throw invalid(param, `${param} must list distinct, non-empty upstream provider ids; omit it for every provider`);
  }
  return raw as string[];
}

function parseInteger(raw: unknown, param: string, min: number, max: number): number {
  if (!isIntegerIn(raw, min, max)) throw invalid(param, `${param} is an integer from ${min} to ${max}`);
  return raw;
}

function parseWindow(raw: unknown, param: string): BudgetWindow {
  if (!isBudgetWindow(raw)) throw invalid(param, `${param} is day, week, month or total`);
  return raw;
}

/** A USD amount as the API carries it: a decimal string, at most $1M. */
export function parseMoney(raw: unknown, param: string): number {
  const value = typeof raw === 'string' ? parseUsdAmount(raw) : undefined;
  if (value === undefined || value <= 0 || value > MAX_BUDGET_LIMIT_NANO_USD) throw invalid(param, `${param} is a positive USD amount such as "10.00", at most 1000000`);
  return value;
}

export function moneyText(nanoUsd: number): string {
  return formatUsdAmount(nanoUsd, 2);
}

export interface MoneyCapInput {
  readonly window: BudgetWindow;
  readonly limitNanoUsd: number;
}

/** `{ window, limitNanoUsd }` as the store holds it. */
function storedMoneyCap(raw: unknown, param: string): MoneyCapInput {
  if (!isRecord(raw)) throw invalid(param, `${param} is { window, limitNanoUsd }`);
  onlyFields(raw, ['window', 'limitNanoUsd'], param);
  return { window: parseWindow(raw['window'], `${param}.window`), limitNanoUsd: parseInteger(raw['limitNanoUsd'], `${param}.limitNanoUsd`, 1, MAX_BUDGET_LIMIT_NANO_USD) };
}

/** A binding as the store holds it. */
export function storedBinding(binding: IdpBinding): Record<string, AccessJson> {
  return {
    providerId: binding.providerId,
    group: binding.group,
    role: binding.role,
    ...(binding.budget === undefined ? {} : { budget: { window: binding.budget.window, limitNanoUsd: binding.budget.limitNanoUsd } }),
  };
}

/** A budget's exact amount, with at least two decimals: "50.00", "50.009". */
function exactMoneyText(nanoUsd: number): string {
  return formatUsdAmount(nanoUsd, 9).replace(/(\.\d\d\d*?)0+$/u, '$1');
}

/**
 * A binding as responses and policy files show it: money in USD, exactly, so
 * a client that keeps a binding's budget keeps it to the nano-dollar and no
 * change to it hides below a cent.
 */
export function bindingView(binding: IdpBinding): Record<string, AccessJson> {
  return {
    providerId: binding.providerId,
    group: binding.group,
    role: binding.role,
    ...(binding.budget === undefined ? {} : { budget: { window: binding.budget.window, limit: exactMoneyText(binding.budget.limitNanoUsd) } }),
  };
}

/** `{ window, limit: "10.00" }` from the API. */
export function parseMoneyCap(raw: unknown, param: string): MoneyCapInput {
  if (!isRecord(raw)) throw invalid(param, `${param} is { window, limit }`);
  onlyFields(raw, ['window', 'limit'], param);
  return { window: parseWindow(raw['window'], `${param}.window`), limitNanoUsd: parseMoney(raw['limit'], `${param}.limit`) };
}

/**
 * A layer as the API writes it (`keyBudgetMax.limit` in USD) or as the store
 * holds it (`keyBudgetMax.limitNanoUsd`). Strict: an unknown field is refused,
 * so a misspelt restriction is never silently dropped.
 */
export function parsePolicyLayer(raw: unknown, param: string, form: 'api' | 'stored'): PolicyLayer {
  if (raw === undefined || raw === null) return EMPTY_LAYER;
  if (!isRecord(raw)) throw invalid(param, `${param} is an object of ${POLICY_FIELDS.join(', ')}`);
  onlyFields(raw, POLICY_FIELDS, param);
  const layer: { -readonly [K in keyof PolicyLayer]: PolicyLayer[K] } = {};
  if (raw['models'] !== undefined && raw['models'] !== null) layer.models = parseModels(raw['models'], `${param}.models`);
  if (raw['providers'] !== undefined && raw['providers'] !== null) layer.providers = parseProviders(raw['providers'], `${param}.providers`);
  if (raw['maxKeyLifetimeDays'] !== undefined && raw['maxKeyLifetimeDays'] !== null) layer.maxKeyLifetimeDays = parseInteger(raw['maxKeyLifetimeDays'], `${param}.maxKeyLifetimeDays`, 1, MAX_LIFETIME_DAYS);
  if (raw['keyRpmMax'] !== undefined && raw['keyRpmMax'] !== null) layer.keyRpmMax = parseInteger(raw['keyRpmMax'], `${param}.keyRpmMax`, 1, MAX_RPM);
  const cap = raw['keyBudgetMax'];
  if (cap !== undefined && cap !== null) {
    if (form === 'api') {
      layer.keyBudgetMax = parseMoneyCap(cap, `${param}.keyBudgetMax`);
    } else {
      if (!isRecord(cap)) throw invalid(`${param}.keyBudgetMax`, 'keyBudgetMax is { window, limitNanoUsd }');
      onlyFields(cap, ['window', 'limitNanoUsd'], `${param}.keyBudgetMax`);
      layer.keyBudgetMax = {
        window: parseWindow(cap['window'], `${param}.keyBudgetMax.window`),
        limitNanoUsd: parseInteger(cap['limitNanoUsd'], `${param}.keyBudgetMax.limitNanoUsd`, 1, MAX_BUDGET_LIMIT_NANO_USD),
      };
    }
  }
  return layer;
}

function serializePolicyLayer(layer: PolicyLayer): EntityBody {
  const body: Record<string, AccessJson> = {};
  if (layer.models !== undefined) body['models'] = [...layer.models];
  if (layer.providers !== undefined) body['providers'] = [...layer.providers];
  if (layer.maxKeyLifetimeDays !== undefined) body['maxKeyLifetimeDays'] = layer.maxKeyLifetimeDays;
  if (layer.keyRpmMax !== undefined) body['keyRpmMax'] = layer.keyRpmMax;
  if (layer.keyBudgetMax !== undefined) body['keyBudgetMax'] = { window: layer.keyBudgetMax.window, limitNanoUsd: layer.keyBudgetMax.limitNanoUsd };
  return body;
}

/** A layer as responses and policy files show it: money in USD. */
export function policyLayerView(layer: PolicyLayer): Record<string, AccessJson> {
  const view: Record<string, AccessJson> = { ...serializePolicyLayer(layer) };
  delete view['keyBudgetMax'];
  if (layer.keyBudgetMax !== undefined) view['keyBudgetMax'] = { window: layer.keyBudgetMax.window, limit: moneyText(layer.keyBudgetMax.limitNanoUsd) };
  return view;
}

export function parseRoleName(raw: unknown, param: string): WorkspaceRoleName {
  const name = typeof raw === 'string' ? (raw.startsWith('workspace_') ? workspaceRoleName(raw) : (WORKSPACE_ROLE_NAMES as readonly string[]).includes(raw) ? (raw as WorkspaceRoleName) : undefined) : undefined;
  if (name === undefined) throw invalid(param, `${param} is admin, developer or viewer`);
  return name;
}

/** What a write of a workspace's bindings is checked against: the ids the providers file configures, and the bindings the workspace holds now. */
export interface BindingWrite {
  readonly configured: readonly string[];
  readonly held: readonly IdpBinding[];
}

/**
 * A write's bindings each name a configured provider, or are one the
 * workspace already holds exactly as sent: a binding whose provider has left
 * the file is kept, so an export still plans, but is not added again or
 * changed. `stored` never consults the providers file: such a binding loads,
 * and matches nobody at sign-in.
 */
export function parseIdpBindings(raw: unknown, param: string, write: BindingWrite | 'stored'): readonly IdpBinding[] {
  if (!Array.isArray(raw) || raw.length > MAX_IDP_BINDINGS) throw invalid(param, `${param} is at most ${MAX_IDP_BINDINGS} bindings of { providerId, group, role }`);
  const bindings = raw.map((entry, index): IdpBinding => {
    const at = `${param}[${index}]`;
    if (!isRecord(entry)) throw invalid(at, `${at} is { providerId, group, role }`);
    onlyFields(entry, ['providerId', 'group', 'role', 'budget'], at);
    const providerId = entry['providerId'];
    if (!isIdentityProviderId(providerId)) throw invalid(`${at}.providerId`, `${at}.providerId is an identity provider id`);
    const group = entry['group'];
    if (typeof group !== 'string' || group.length === 0 || group.length > 256 || CONTROL_CHARACTERS.test(group)) throw invalid(`${at}.group`, `${at}.group is a group name or id`);
    // Format characters (bidi overrides, zero-width joiners) can make one group
    // name read as another on a review, so no write adds one.
    if (write !== 'stored' && FORMAT_CHARACTERS.test(group) && !write.held.some((held) => held.providerId === providerId && held.group === group)) {
      throw invalid(`${at}.group`, `${at}.group has a format character (a direction override or an invisible joiner); bind the group by a name without one`);
    }
    const role = parseRoleName(entry['role'], `${at}.role`);
    if (write !== 'stored' && !write.configured.includes(providerId) && !write.held.some((held) => held.providerId === providerId && held.group === group && held.role === role)) {
      throw invalid(`${at}.providerId`, `${at}.providerId names an identity provider this gateway configures`);
    }
    const rawBudget = entry['budget'];
    if (rawBudget === undefined || rawBudget === null) return { providerId, group, role };
    const budget = write === 'stored' ? storedMoneyCap(rawBudget, `${at}.budget`) : parseMoneyCap(rawBudget, `${at}.budget`);
    // A lifetime budget counts from when it is made, and a group default is made again each time someone rejoins.
    if (write !== 'stored' && budget.window === 'total') throw invalid(`${at}.budget.window`, `${at}.budget is a day, week or month budget: a group default is written again whenever someone rejoins, so a lifetime one would start over`);
    return { providerId, group, role, budget };
  });
  const seen = new Set(bindings.map((binding) => `${binding.providerId}\u0000${binding.group}`));
  if (seen.size !== bindings.length) throw invalid(param, `${param} binds a provider's group at most once`);
  return canonicalBindings(bindings);
}

export function canonicalBindings(bindings: readonly IdpBinding[]): readonly IdpBinding[] {
  const order = (binding: IdpBinding) => `${binding.providerId}\u0000${binding.group}`;
  return [...bindings].sort((left, right) => (order(left) < order(right) ? -1 : order(left) > order(right) ? 1 : 0));
}

// ── The entity bodies ────────────────────────────────────────────────────────

const WORKSPACE_FIELDS = [
  'slug', 'name', 'purpose', 'tags', 'status', 'statusChangedAt', 'statusReason', 'guardrail', 'rules', 'idpBindings', 'policyRevision', 'createdAt',
] as const;

function nullableMs(raw: unknown, param: string): number | null {
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw invalid(param, `${param} is epoch milliseconds or null`);
  return raw;
}

export function parseWorkspaceBody(body: unknown): WorkspaceRecord {
  if (!isRecord(body)) throw invalid('workspace', 'a workspace record is an object');
  onlyFields(body, WORKSPACE_FIELDS, 'workspace');
  const purpose = body['purpose'];
  if (purpose !== null && !(WORKSPACE_PURPOSES as readonly unknown[]).includes(purpose)) throw invalid('purpose', `purpose is one of ${WORKSPACE_PURPOSES.join(', ')}`);
  const status = body['status'];
  if (status !== 'active' && status !== 'paused' && status !== 'archived') throw invalid('status', 'status is active, paused or archived');
  const statusReason = body['statusReason'];
  if (statusReason !== null && typeof statusReason !== 'string') throw invalid('statusReason', 'statusReason is text or null');
  return {
    slug: parseSlug(body['slug'], 'slug'),
    name: parseName(body['name'], 'name'),
    purpose: purpose as WorkspacePurpose | null,
    tags: parseTags(body['tags'], 'tags'),
    status,
    statusChangedAt: nullableMs(body['statusChangedAt'], 'statusChangedAt'),
    statusReason,
    guardrail: parsePolicyLayer(body['guardrail'], 'guardrail', 'stored'),
    rules: parsePolicyLayer(body['rules'], 'rules', 'stored'),
    idpBindings: parseIdpBindings(body['idpBindings'], 'idpBindings', 'stored'),
    policyRevision: parseInteger(body['policyRevision'], 'policyRevision', 0, Number.MAX_SAFE_INTEGER),
    createdAt: parseInteger(body['createdAt'], 'createdAt', 0, Number.MAX_SAFE_INTEGER),
  };
}

export function serializeWorkspace(workspace: WorkspaceRecord): EntityBody {
  return {
    slug: workspace.slug,
    name: workspace.name,
    purpose: workspace.purpose,
    tags: [...workspace.tags],
    status: workspace.status,
    statusChangedAt: workspace.statusChangedAt,
    statusReason: workspace.statusReason,
    guardrail: serializePolicyLayer(workspace.guardrail),
    rules: serializePolicyLayer(workspace.rules),
    idpBindings: workspace.idpBindings.map(storedBinding),
    policyRevision: workspace.policyRevision,
    createdAt: workspace.createdAt,
  };
}

// ── Model access ─────────────────────────────────────────────────────────────

/**
 * Which workspaces may call one public model id. Every model is in every
 * workspace unless the organisation restricts it: then only the workspaces
 * listed (none, to keep it from all of them), and a workspace created later
 * is not among them. `null` is every workspace again, kept as a record
 * because an entity is written, never deleted. Restricted by the id a key
 * names: a router (`aa/…`) is its own id, and choosing a restricted
 * model as one of its candidates is the router's to restrict.
 */
export interface ModelAccessRecord {
  readonly modelId: string;
  /** Sorted and distinct; null for every workspace. */
  readonly workspaceIds: readonly string[] | null;
}

/** How many workspaces one model's or provider's access may list. */
export const MAX_ACCESS_WORKSPACES = 500;

/** The workspaces a model or provider is restricted to, sorted; null for every workspace. */
export function parseAccessWorkspaces(raw: unknown, param: string): readonly string[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_ACCESS_WORKSPACES) throw invalid(param, `${param} lists at most ${MAX_ACCESS_WORKSPACES} workspace ids, or is null for every workspace`);
  const ids = raw.map((id, index) => {
    if (typeof id !== 'string' || !isEntityId('ws', id)) throw invalid(`${param}[${index}]`, `${param}[${index}] is a workspace id (ws_…)`);
    return id;
  });
  if (!isDistinct(ids)) throw invalid(param, `${param} must not repeat a workspace`);
  return [...ids].sort();
}

export function parseModelAccessBody(body: unknown): ModelAccessRecord {
  if (!isRecord(body)) throw invalid('model_access', 'a model access record is an object');
  onlyFields(body, ['modelId', 'workspaceIds'], 'model_access');
  const modelId = body['modelId'];
  if (!isModelId(modelId)) throw invalid('modelId', 'modelId is a model id');
  return { modelId, workspaceIds: parseAccessWorkspaces(body['workspaceIds'], 'workspaceIds') };
}

export function serializeModelAccess(record: ModelAccessRecord): EntityBody {
  return { modelId: record.modelId, workspaceIds: record.workspaceIds === null ? null : [...record.workspaceIds] };
}

/**
 * Which workspaces may call one upstream provider (a deployment's
 * `providerId`, the host called, not the model's maker). Every provider is on
 * in every workspace unless the organisation restricts it: then only in the
 * workspaces listed, and a workspace created later is not among them. Where
 * it is off, a model another provider also serves routes there instead, and
 * a model only it serves cannot be called. `null` is every workspace again.
 */
export interface ProviderAccessRecord {
  readonly providerId: string;
  /** Sorted and distinct; null for every workspace. */
  readonly workspaceIds: readonly string[] | null;
}

export function parseProviderAccessBody(body: unknown): ProviderAccessRecord {
  if (!isRecord(body)) throw invalid('provider_access', 'a provider access record is an object');
  onlyFields(body, ['providerId', 'workspaceIds'], 'provider_access');
  const providerId = body['providerId'];
  if (!isUpstreamProviderId(providerId)) throw invalid('providerId', 'providerId is a provider id');
  return { providerId, workspaceIds: parseAccessWorkspaces(body['workspaceIds'], 'workspaceIds') };
}

export function serializeProviderAccess(record: ProviderAccessRecord): EntityBody {
  return { providerId: record.providerId, workspaceIds: record.workspaceIds === null ? null : [...record.workspaceIds] };
}

export function parseOrgPolicyBody(body: unknown): OrgPolicyRecord {
  if (!isRecord(body)) throw invalid('policy', 'the organisation policy record is an object');
  onlyFields(body, ['policy', 'lockIdpBindings', 'policyRevision'], 'policy');
  if (typeof body['lockIdpBindings'] !== 'boolean') throw invalid('lockIdpBindings', 'lockIdpBindings is true or false');
  return {
    policy: parsePolicyLayer(body['policy'], 'policy', 'stored'),
    lockIdpBindings: body['lockIdpBindings'],
    policyRevision: parseInteger(body['policyRevision'], 'policyRevision', 0, Number.MAX_SAFE_INTEGER),
  };
}

export function serializeOrgPolicy(policy: OrgPolicyRecord): EntityBody {
  return { policy: serializePolicyLayer(policy.policy), lockIdpBindings: policy.lockIdpBindings, policyRevision: policy.policyRevision };
}

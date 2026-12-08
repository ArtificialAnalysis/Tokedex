// How budgets, price overrides, spend-alert channels and the limits settings
// live in the access store's `limits` namespace, and how they are compiled
// into the snapshot's limits half.
//
// They are access entities rather than whole-state configuration: written
// through `AccessService.mutate` (so audited, replicated through the change
// log and held to the same serialiser as keys), and never touching the data
// plane's build. Control-side: the request path reads only the compiled
// `LimitsSnapshot`, which alert channels take no part in.

import { createHash } from 'node:crypto';
import { SLACK_CLIENT_ID_PATTERN } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import { SPEND_SCOPE_ID, type AccessJson, type SpendScope, type StoredEntity } from '@tokedex/ports';
import {
  BUDGET_ALERT_RECIPIENTS,
  MAX_BUDGET_LIMIT_NANO_USD,
  ORG_SCOPE_ID,
  budgetHasPerson,
  defaultAlertRecipients,
  describeError,
  memberScopeId,
  modelScopeId,
  isBudgetOnLimit,
  isBudgetWindow,
  isEntityId,
  isNanoUsd,
  isRecord,
  type ActorRef,
  type BudgetAlertRecipient,
  type BudgetDefinition,
  type BudgetTarget,
  type EntityId,
} from '../access/contract/index.js';
import { compilePriceCard, parsePriceCardInput, type PriceCardInput } from '@tokedex/provider-configuration/pricing';
import { parsePublicModelId } from '../compiled/public-model-id.js';
import { frozenPrice, priceKeyId, readOnlyIndex } from '../pricing/pricer.js';
import type { ResolvedPrice } from '../pricing/types.js';
import {
  DEFAULT_LIMITS_SETTINGS,
  EMPTY_LIMITS,
  scopeIndexKey,
  type DefaultBudgetRule,
  type ExplicitBudgetRule,
  type LimitsSettings,
  type LimitsSnapshot,
} from './snapshot.js';

export const LIMITS_NAMESPACE = 'limits';
export const BUDGET_KIND = 'budget';
export const PRICE_OVERRIDE_KIND = 'price_override';
export const LIMITS_SETTINGS_KIND = 'settings';
export const LIMITS_SETTINGS_ID: EntityId<'set'> = 'set_default';
export const ALERT_CHANNEL_KIND = 'alert_channel';
/**
 * A Slack channel's sealed incoming-webhook URL, under the channel's own id.
 * Not one of `LIMITS_ENTITY_KINDS`: the model, the snapshot and every view
 * leave it out, and only a mutation that prefetches it, or a read of the
 * store, ever sees it.
 */
export const ALERT_CHANNEL_SECRET_KIND = 'alert_channel_secret';
/** The Slack app this install adds Slack channels through: one record, under the settings' singleton id. */
export const ALERT_SLACK_APP_KIND = 'alert_slack_app';
/** That app's sealed Client Secret: left out of the model as a channel's sealed URL is. */
export const ALERT_SLACK_APP_SECRET_KIND = 'alert_slack_app_secret';
export const ALERT_SLACK_APP_ID: EntityId<'set'> = 'set_default';

export const LIMITS_ENTITY_KINDS: ReadonlySet<string> = new Set([BUDGET_KIND, PRICE_OVERRIDE_KIND, LIMITS_SETTINGS_KIND, ALERT_CHANNEL_KIND, ALERT_SLACK_APP_KIND]);

/** A creator's playground keys share $1 a day between them, on top of whatever binds the creator. */
export const PLAYGROUND_BUDGET_NANO_USD = 1_000_000_000;

/** Alert thresholds when a budget names none. */
export const DEFAULT_ALERT_THRESHOLDS: readonly number[] = [50, 75, 90, 100];

export class LimitsEntityError extends Error {
  readonly param: string;
  constructor(param: string, message: string) {
    super(message);
    this.name = 'LimitsEntityError';
    this.param = param;
  }
}

function onlyFields(raw: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const stray = Object.keys(raw).find((field) => !allowed.includes(field));
  if (stray !== undefined) throw new LimitsEntityError(`${path}.${stray}`, `${path}.${stray} is not a field of ${path}`);
}

// ── Targets ──────────────────────────────────────────────────────────────────

/** Strictly: an unknown field or kind is refused, never read as a wider target. */
export function parseBudgetTarget(raw: unknown, path = 'target'): BudgetTarget {
  if (!isRecord(raw)) throw new LimitsEntityError(path, `${path} must be an object`);
  const kind = raw['kind'];
  if (kind === 'org') {
    onlyFields(raw, ['kind'], path);
    return { kind: 'org' };
  }
  if (kind === 'key' || kind === 'workspace') {
    onlyFields(raw, ['kind', 'id'], path);
    const id = raw['id'];
    if (typeof id !== 'string' || !SPEND_SCOPE_ID.test(id)) throw new LimitsEntityError(`${path}.id`, `${path}.id must be the ${kind}'s id`);
    return { kind, id };
  }
  if (kind === 'user') {
    onlyFields(raw, ['kind', 'id', 'within'], path);
    const id = raw['id'];
    // Both ids compose the `member` scope's (`<workspace>:<user>`), so neither may hold a colon.
    if (typeof id !== 'string' || !SPEND_SCOPE_ID.test(id) || !id.startsWith('usr_') || id.includes(':')) throw new LimitsEntityError(`${path}.id`, `${path}.id must be the person's user id`);
    const within = parseWithin(raw, path);
    if (within?.id.includes(':') === true) throw new LimitsEntityError(`${path}.within`, `${path}.within names a workspace by id`);
    return { kind: 'user', id, ...(within === undefined ? {} : { within }) };
  }
  if (kind === 'model') {
    onlyFields(raw, ['kind', 'id', 'within'], path);
    const id = parsePublicModelId(raw['id']);
    if (!id.success) throw new LimitsEntityError(`${path}.id`, `${path}.id must be the model's public id: it ${id.problem}`);
    // The workspace's id begins the `model` scope's (`<workspace>:<model>`), so it may not hold a colon; the model's may.
    const within = parseWithin(raw, path);
    if (within !== undefined && (within.id.includes(':') || within.id === ORG_SCOPE_ID)) throw new LimitsEntityError(`${path}.within`, `${path}.within names a workspace by id`);
    return { kind: 'model', id: id.data, ...(within === undefined ? {} : { within }) };
  }
  if (kind === 'each') {
    onlyFields(raw, ['kind', 'member', 'within'], path);
    const member = raw['member'];
    if (member !== 'key') throw new LimitsEntityError(`${path}.member`, `${path}.member is key: a default applies to every key`);
    const within = parseWithin(raw, path);
    return { kind: 'each', member, ...(within === undefined ? {} : { within }) };
  }
  throw new LimitsEntityError(`${path}.kind`, `${path}.kind is org, key, workspace, user, model or each`);
}

/** A target's `within`: the one workspace it is confined to, when it names one. */
function parseWithin(raw: Record<string, unknown>, path: string): { readonly kind: 'workspace'; readonly id: string } | undefined {
  if (raw['within'] === undefined) return undefined;
  const w = raw['within'];
  if (!isRecord(w)) throw new LimitsEntityError(`${path}.within`, `${path}.within must be an object`);
  onlyFields(w, ['kind', 'id'], `${path}.within`);
  if (w['kind'] !== 'workspace' || typeof w['id'] !== 'string' || !SPEND_SCOPE_ID.test(w['id'])) throw new LimitsEntityError(`${path}.within`, `${path}.within names a workspace by id`);
  return { kind: 'workspace', id: w['id'] };
}

/**
 * The counter a budget on one scope reads: a person's within a workspace is
 * their `member` counter there, and a model's its `model` counter in the
 * workspace, or across the organisation.
 */
export function budgetScope(target: Exclude<BudgetTarget, { readonly kind: 'each' }>): SpendScope {
  switch (target.kind) {
    case 'org':
      return { kind: 'org', id: ORG_SCOPE_ID };
    case 'user':
      return target.within === undefined ? { kind: 'user', id: target.id } : { kind: 'member', id: memberScopeId(target.within.id, target.id) };
    case 'model':
      return { kind: 'model', id: modelScopeId(target.within?.id ?? ORG_SCOPE_ID, target.id) };
    default:
      return { kind: target.kind, id: target.id };
  }
}

/** A public model id as a budget's unique key holds it: its SHA-256, base64url, 43 characters whatever the id's length. */
function modelKey(publicModelId: string): string {
  return createHash('sha256').update(publicModelId, 'utf8').digest('base64url');
}

/** One string per target, used as the budget's unique key with its window. */
export function budgetTargetKey(target: BudgetTarget): string {
  switch (target.kind) {
    case 'org':
      return 'org';
    case 'each':
      return `each:${target.member}${target.within === undefined ? '' : `@${target.within.id}`}`;
    case 'user':
      return `user:${target.id}${target.within === undefined ? '' : `@${target.within.id}`}`;
    // A model id may hold `@` or `:`, so the workspace comes first, where neither can be; and it
    // may run to 512 characters, so it is keyed by its digest, keeping the key within the store's 256.
    case 'model':
      return target.within === undefined ? `model:${modelKey(target.id)}` : `model@${target.within.id}:${modelKey(target.id)}`;
    default:
      return `${target.kind}:${target.id}`;
  }
}

// ── Budgets ──────────────────────────────────────────────────────────────────

function parseThresholds(raw: unknown, path: string): readonly number[] {
  if (!Array.isArray(raw) || raw.length > 8) throw new LimitsEntityError(path, `${path} is at most eight percentages`);
  const values = raw.map((value) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) throw new LimitsEntityError(path, `${path} holds whole percentages from 1 to 100`);
    return value;
  });
  for (let index = 1; index < values.length; index += 1) {
    if (values[index]! <= values[index - 1]!) throw new LimitsEntityError(path, `${path} ascends without repeats`);
  }
  return values;
}

/**
 * Who a budget's alerts are told to: distinct `admins` and `person`, in that
 * order, `person` only on a budget about one (`budgetHasPerson`). Empty: no
 * one, so its alerts are found only on the Alerts page.
 */
export function parseAlertRecipients(raw: unknown, target: BudgetTarget, path = 'alertRecipients'): readonly BudgetAlertRecipient[] {
  if (!Array.isArray(raw) || raw.some((value) => !(BUDGET_ALERT_RECIPIENTS as readonly unknown[]).includes(value)) || new Set(raw).size !== raw.length) {
    throw new LimitsEntityError(path, `${path} lists admins, person, both or neither`);
  }
  if (raw.includes('person') && !budgetHasPerson(target)) throw new LimitsEntityError(path, `${path} names a person only on a key's, a person's or a per-key default's budget`);
  return BUDGET_ALERT_RECIPIENTS.filter((recipient) => raw.includes(recipient));
}

export function assertBudgetLimit(value: unknown, param = 'limit', target?: BudgetTarget): number {
  const maximum = target?.kind === 'key' ? Number.MAX_SAFE_INTEGER : MAX_BUDGET_LIMIT_NANO_USD;
  if (typeof value !== 'number' || !isNanoUsd(value) || value < 1 || value > maximum) {
    throw new LimitsEntityError(param, target?.kind === 'key' ? `${param} is a positive safe-integer nanoUSD amount` : `${param} is more than $0 and at most $1,000,000`);
  }
  return value;
}

type BudgetBody = Omit<BudgetDefinition, 'budgetId'>;

/** A stored budget body, checked as strictly as a written one. */
export function parseBudgetBody(id: string, body: unknown): BudgetDefinition {
  if (!isEntityId('bud', id)) throw new LimitsEntityError('budgetId', 'a budget id is bud_<ULID>');
  if (!isRecord(body)) throw new LimitsEntityError('budget', 'a budget is an object');
  onlyFields(body, ['target', 'window', 'limitNanoUsd', 'baselineNanoUsd', 'unknownPrice', 'onLimit', 'alertThresholds', 'alertRecipients', 'note', 'overridesDefaults', 'createdAt', 'updatedAt'], 'budget');
  const window = body['window'];
  if (!isBudgetWindow(window)) throw new LimitsEntityError('window', 'window is day, week, month or total');
  const baseline = body['baselineNanoUsd'];
  if (typeof baseline !== 'number' || !isNanoUsd(baseline)) throw new LimitsEntityError('baselineNanoUsd', 'baselineNanoUsd is a nano-USD amount');
  const unknownPrice = body['unknownPrice'];
  if (unknownPrice !== 'block' && unknownPrice !== 'allow') throw new LimitsEntityError('unknownPrice', 'unknownPrice is block or allow');
  const onLimit = body['onLimit'] ?? 'refuse';
  if (!isBudgetOnLimit(onLimit)) throw new LimitsEntityError('onLimit', 'onLimit is refuse or alert');
  const target = parseBudgetTarget(body['target']);
  if (onLimit === 'alert' && target.kind === 'each') throw new LimitsEntityError('onLimit', 'a per-key default refuses once spent; only a budget on one key, person, model or workspace may alert alone');
  const note = body['note'];
  if (note !== null && (typeof note !== 'string' || note.length > 200)) throw new LimitsEntityError('note', 'note is at most 200 characters, or null');
  const overridesDefaults = body['overridesDefaults'];
  if (typeof overridesDefaults !== 'boolean') throw new LimitsEntityError('overridesDefaults', 'a budget records whether it overrides the defaults');
  const createdAt = body['createdAt'];
  const updatedAt = body['updatedAt'];
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt)) {
    throw new LimitsEntityError('createdAt', 'a budget carries its creation and update times');
  }
  return {
    budgetId: id as EntityId<'bud'>,
    target,
    window,
    limitNanoUsd: assertBudgetLimit(body['limitNanoUsd'], 'limitNanoUsd', target),
    baselineNanoUsd: baseline,
    unknownPrice,
    onLimit,
    alertThresholds: parseThresholds(body['alertThresholds'], 'alertThresholds'),
    alertRecipients: body['alertRecipients'] === undefined ? defaultAlertRecipients(target) : parseAlertRecipients(body['alertRecipients'], target),
    note,
    overridesDefaults,
    createdAt,
    updatedAt,
  };
}

export function serializeBudget(budget: BudgetDefinition): { readonly [field: string]: AccessJson } {
  const { budgetId: _id, ...body } = budget;
  return JSON.parse(JSON.stringify(body satisfies BudgetBody)) as { readonly [field: string]: AccessJson };
}

// ── Price overrides ──────────────────────────────────────────────────────────

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// A model id may carry `/` (namespaced models) and `:` (Bedrock), never a control character.
const MODEL_ID = /^[\x21-\x7e]{1,200}$/;

export interface PriceOverride {
  readonly provider: string;
  readonly model: string;
  readonly price: PriceCardInput;
  readonly note: string | null;
  readonly updatedAt: number;
}

/**
 * An override is keyed by what it prices, `<providerId>:<upstreamModelId>`:
 * that key is its entity id and the URL's `:overrideId` (a model id's `/` is
 * percent-encoded there). A provider id holds no `:`, so the first one splits.
 */
export function priceOverrideId(provider: string, model: string): string {
  return `${provider}:${model}`;
}

export function parsePriceOverrideId(id: string): { readonly provider: string; readonly model: string } | undefined {
  const at = id.indexOf(':');
  if (at <= 0) return undefined;
  const provider = id.slice(0, at);
  const model = id.slice(at + 1);
  return PROVIDER_ID.test(provider) && MODEL_ID.test(model) ? { provider, model } : undefined;
}

export function assertPriceKey(provider: unknown, model: unknown): { readonly provider: string; readonly model: string } {
  if (typeof provider !== 'string' || !PROVIDER_ID.test(provider)) throw new LimitsEntityError('provider', 'provider is a provider id such as openai, anthropic or google');
  if (typeof model !== 'string' || !MODEL_ID.test(model)) throw new LimitsEntityError('model', 'model is the upstream model id, at most 200 printable characters');
  return { provider, model };
}

export function parsePriceOverrideBody(id: string, body: unknown): PriceOverride {
  if (!isRecord(body)) throw new LimitsEntityError('price_override', 'a price override is an object');
  onlyFields(body, ['provider', 'model', 'price', 'note', 'updatedAt'], 'price_override');
  const key = assertPriceKey(body['provider'], body['model']);
  if (priceOverrideId(key.provider, key.model) !== id) throw new LimitsEntityError('overrideId', 'a price override is stored under its own key');
  const note = body['note'];
  if (note !== null && (typeof note !== 'string' || note.length > 200)) throw new LimitsEntityError('note', 'note is at most 200 characters, or null');
  const updatedAt = body['updatedAt'];
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt)) throw new LimitsEntityError('updatedAt', 'a price override carries its update time');
  let price: PriceCardInput;
  try {
    price = parsePriceCardInput(body['price']);
  } catch (error) {
    throw new LimitsEntityError('price', describeError(error));
  }
  return { ...key, price, note, updatedAt };
}

export function serializePriceOverride(override: PriceOverride): { readonly [field: string]: AccessJson } {
  return JSON.parse(JSON.stringify(override)) as { readonly [field: string]: AccessJson };
}

/** An override as the pricer applies it; its version names when it was set, so a settlement says which one priced it. */
export function resolvedOverride(override: PriceOverride): ResolvedPrice {
  return {
    input: override.price,
    card: compilePriceCard(override.price),
    source: 'override',
    version: `override:${new Date(override.updatedAt).toISOString()}`,
  };
}

// ── Settings ─────────────────────────────────────────────────────────────────

export function parseLimitsSettings(body: unknown): LimitsSettings {
  if (!isRecord(body)) throw new LimitsEntityError('settings', 'limits settings are an object');
  onlyFields(body, ['amountDisclosure', 'successHeaders'], 'settings');
  const disclosure = body['amountDisclosure'] ?? DEFAULT_LIMITS_SETTINGS.amountDisclosure;
  if (disclosure !== 'key_and_user' && disclosure !== 'none') throw new LimitsEntityError('amountDisclosure', 'amountDisclosure is key_and_user or none');
  const successHeaders = body['successHeaders'] ?? DEFAULT_LIMITS_SETTINGS.successHeaders;
  if (typeof successHeaders !== 'boolean') throw new LimitsEntityError('successHeaders', 'successHeaders is a boolean');
  return { amountDisclosure: disclosure, successHeaders };
}

// ── Spend-alert channels ─────────────────────────────────────────────────────
//
// Where an alert goes beyond the in-app inbox: an email channel's people and
// addresses, or a Slack channel's incoming webhook. A channel is read
// tolerantly, unlike every other limits record: one this build cannot read (a
// later build's kind, a body it does not know) is left out with a warning
// rather than failing the model's build, because the model carries every key
// too, and neither a rolling upgrade nor a rollback may stop it building over
// a channel. Fields this build does not know are ignored for the same reason.
// Only shape is checked here: whether the people a channel names exist is the
// write's to judge, and the send's, so a deprovision never makes a channel
// unreadable.

export const MAX_ALERT_CHANNEL_PEOPLE = 50;
export const MAX_ALERT_CHANNEL_ADDRESSES = 20;
export const MAX_ALERT_FILTER_WORKSPACES = 50;
export const ALERT_CHANNEL_NAME_MAX = 80;
export const ALERT_ADDRESS_MAX = 254;

/**
 * A mailbox and nothing else, its domain in lowercase ASCII: no display name,
 * quoting, comment or separator a mail library's address parser could split
 * into a second recipient.
 */
export const ALERT_ADDRESS_PATTERN = /^[^\s@<>()",;:\\[\]]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/u;

// Visible text only: a control, format or line-separator character could make
// a subject line, a log line or a bidi-rendered list read as something else.
export const VISIBLE_TEXT = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;
const ACTOR_KINDS = ['master_key', 'management_key', 'user', 'system', 'operator', 'identity_provider'] as const satisfies readonly ActorRef['kind'][];

export interface AlertChannelFilter {
  /** An alert goes out when its threshold is at least this, 1 to 100. */
  readonly minThreshold: number;
  /** Null: every alert, the org's included. Otherwise only alerts about a listed workspace. */
  readonly workspaceIds: readonly EntityId<'ws'>[] | null;
  /**
   * Whether alerts a per-key default raises go out. They always reach the
   * inbox; outward there can be one per key, so a channel opts in.
   */
  readonly perKeyDefaults: boolean;
}

interface AlertChannelRecord {
  readonly channelId: EntityId<'ach'>;
  readonly name: string;
  readonly enabled: boolean;
  readonly filter: AlertChannelFilter;
  /**
   * Who last set where the channel sends (its people, addresses or URL), so
   * a channel someone set up is noticed once they no longer administer.
   */
  readonly destinationSetBy: ActorRef;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface EmailAlertChannel extends AlertChannelRecord {
  readonly kind: 'email';
  /** People on this gateway, each sent only what they may see. */
  readonly people: readonly EntityId<'usr'>[];
  /** Addresses outside it (`ALERT_ADDRESS_PATTERN`), sent everything the filter admits. */
  readonly addresses: readonly string[];
}

/** A Slack channel id: C…, G… or D…, as Slack issues one. */
export const SLACK_CHANNEL_ID_PATTERN = /^[CGD][A-Z0-9]{2,30}$/u;
/** A Slack app's id, as Slack issues one. */
export const SLACK_APP_ID_PATTERN = /^A[A-Z0-9]{2,31}$/u;
/** The longest Slack workspace name kept for display. */
export const SLACK_TEAM_NAME_MAX = 100;

/**
 * What Add to Slack learned of where a channel posts, for display: the app it
 * was added through, the Slack channel Slack named, and its Slack workspace;
 * and the Redirect URL the code was redeemed with, which that app in Slack
 * therefore lists. Nothing of the webhook's URL: not the Slack workspace's id
 * or the configuration URL Slack also answers with, which carry parts of it.
 */
export interface SlackWebhookMeta {
  readonly via: 'add_to_slack';
  /** The Client ID of the Slack app it was added through. */
  readonly clientId: string;
  /** The Redirect URL Slack redeemed the code with. */
  readonly redirectUrl: string;
  /** That app's id, for its Manage in Slack link; null when Slack gave none. */
  readonly appId: string | null;
  readonly channelId: string;
  /** Without a leading `#`. */
  readonly channelName: string;
  readonly teamName: string | null;
}

/**
 * One Slack channel, through the incoming webhook a Slack app posts to it
 * with. The webhook's URL is the whole credential, so it is sealed in the
 * channel's `alert_channel_secret` record and nothing here says anything of
 * it: it was sealed at the version kept here, and its envelope is bound to
 * that version, so an older URL put back in the sealed record does not open.
 * A channel added or reconnected through Add to Slack also names the Slack
 * channel and Slack workspace Slack made the webhook for (`slack`), for
 * display; a pasted URL could point anywhere, so it names none.
 */
export interface SlackAlertChannel extends AlertChannelRecord {
  readonly kind: 'slack';
  /** Moves whenever the URL is replaced. */
  readonly destinationVersion: number;
  /** Null for a pasted URL. */
  readonly slack: SlackWebhookMeta | null;
}

export type AlertChannel = EmailAlertChannel | SlackAlertChannel;

function wholeNumber(raw: unknown, param: string, min = 0): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min) throw new LimitsEntityError(param, `${param} is a whole number of at least ${min}`);
  return raw;
}

function boolean(raw: unknown, param: string): boolean {
  if (typeof raw !== 'boolean') throw new LimitsEntityError(param, `${param} is true or false`);
  return raw;
}

function distinctIds<P extends 'usr' | 'ws'>(raw: unknown, prefix: P, max: number, param: string): readonly EntityId<P>[] {
  if (!Array.isArray(raw) || raw.length > max) throw new LimitsEntityError(param, `${param} is a list of at most ${max}`);
  const seen = new Set<string>();
  raw.forEach((id: unknown, index) => {
    if (typeof id !== 'string' || !isEntityId(prefix, id)) throw new LimitsEntityError(`${param}[${index}]`, `${param}[${index}] is a ${prefix}_ id`);
    if (seen.has(id)) throw new LimitsEntityError(`${param}[${index}]`, `${param}[${index}] repeats an earlier entry`);
    seen.add(id);
  });
  return raw as EntityId<P>[];
}

/** Visible text of 1 to `max` characters, without surrounding spaces. */
export function isVisibleText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && [...value].length <= max && VISIBLE_TEXT.test(value);
}

/** A channel's name: visible text without surrounding spaces. */
export function isAlertChannelName(value: unknown): value is string {
  return isVisibleText(value, ALERT_CHANNEL_NAME_MAX);
}

/** A stored address: already normalised, so held to the pattern exactly. */
export function isAlertAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= ALERT_ADDRESS_MAX && ALERT_ADDRESS_PATTERN.test(value);
}

export function parseAlertChannelFilter(raw: unknown, path = 'filter'): AlertChannelFilter {
  if (!isRecord(raw)) throw new LimitsEntityError(path, `${path} is an object`);
  const minThreshold = raw['minThreshold'];
  if (typeof minThreshold !== 'number' || !Number.isInteger(minThreshold) || minThreshold < 1 || minThreshold > 100) {
    throw new LimitsEntityError(`${path}.minThreshold`, `${path}.minThreshold is a whole percentage from 1 to 100`);
  }
  const workspaces = raw['workspaceIds'];
  const workspaceIds = workspaces === null ? null : distinctIds(workspaces, 'ws', MAX_ALERT_FILTER_WORKSPACES, `${path}.workspaceIds`);
  if (workspaceIds !== null && workspaceIds.length === 0) {
    throw new LimitsEntityError(`${path}.workspaceIds`, `${path}.workspaceIds names at least one workspace, or is null for every alert`);
  }
  return { minThreshold, workspaceIds, perKeyDefaults: boolean(raw['perKeyDefaults'], `${path}.perKeyDefaults`) };
}

/** Who did something, as a record names them; `param` names the field in a refusal. */
export function parseActorRef(raw: unknown, param: string): ActorRef {
  const kind = isRecord(raw) ? raw['kind'] : undefined;
  const id = isRecord(raw) ? raw['id'] : undefined;
  if (!ACTOR_KINDS.includes(kind as ActorRef['kind']) || !(id === null || (typeof id === 'string' && id.length > 0 && id.length <= 256))) {
    throw new LimitsEntityError(param, `${param} names who set it`);
  }
  return { kind: kind as ActorRef['kind'], id };
}

/**
 * A Slack channel's Add to Slack metadata, or null when it has none or what
 * it has is not of the shape written: it is for display, so it never makes a
 * channel undeliverable.
 */
export function parseSlackWebhookMeta(raw: unknown): SlackWebhookMeta | null {
  if (!isRecord(raw) || raw['via'] !== 'add_to_slack') return null;
  const { clientId, redirectUrl, appId, channelId, channelName, teamName } = raw;
  if (typeof clientId !== 'string' || !SLACK_CLIENT_ID_PATTERN.test(clientId)) return null;
  if (!isSlackRedirectUrl(redirectUrl)) return null;
  if (appId !== null && (typeof appId !== 'string' || !SLACK_APP_ID_PATTERN.test(appId))) return null;
  if (typeof channelId !== 'string' || !SLACK_CHANNEL_ID_PATTERN.test(channelId)) return null;
  // A Slack channel's name is held to a channel name's shape, which every name it is cut to keeps.
  if (!isAlertChannelName(channelName)) return null;
  if (teamName !== null && !isVisibleText(teamName, SLACK_TEAM_NAME_MAX)) return null;
  return { via: 'add_to_slack', clientId, redirectUrl, appId, channelId, channelName, teamName };
}

/** A stored channel, checked for shape; fields this build does not know are ignored. */
export function parseAlertChannelBody(id: string, body: unknown): AlertChannel {
  if (!isEntityId('ach', id)) throw new LimitsEntityError('channelId', 'an alert channel id is ach_<ULID>');
  if (!isRecord(body)) throw new LimitsEntityError('alert_channel', 'an alert channel is an object');
  const name = body['name'];
  if (!isAlertChannelName(name)) throw new LimitsEntityError('name', `name is 1 to ${ALERT_CHANNEL_NAME_MAX} characters of visible text, without surrounding spaces`);
  const base = {
    channelId: id as EntityId<'ach'>,
    name,
    enabled: boolean(body['enabled'], 'enabled'),
    filter: parseAlertChannelFilter(body['filter']),
    destinationSetBy: parseActorRef(body['destinationSetBy'], 'destinationSetBy'),
    createdAt: wholeNumber(body['createdAt'], 'createdAt'),
    updatedAt: wholeNumber(body['updatedAt'], 'updatedAt'),
  };
  const kind = body['kind'];
  if (kind === 'email') {
    const addresses = body['addresses'];
    if (!Array.isArray(addresses) || addresses.length > MAX_ALERT_CHANNEL_ADDRESSES) throw new LimitsEntityError('addresses', `addresses is a list of at most ${MAX_ALERT_CHANNEL_ADDRESSES}`);
    addresses.forEach((address: unknown, index) => {
      if (!isAlertAddress(address)) throw new LimitsEntityError(`addresses[${index}]`, `addresses[${index}] is not a plain email address`);
      if (addresses.indexOf(address) !== index) throw new LimitsEntityError(`addresses[${index}]`, `addresses[${index}] repeats an earlier entry`);
    });
    return { ...base, kind, people: distinctIds(body['people'], 'usr', MAX_ALERT_CHANNEL_PEOPLE, 'people'), addresses: addresses as string[] };
  }
  if (kind === 'slack') {
    return { ...base, kind, destinationVersion: wholeNumber(body['destinationVersion'], 'destinationVersion', 1), slack: parseSlackWebhookMeta(body['slack']) };
  }
  throw new LimitsEntityError('kind', 'kind is email or slack');
}

/** A channel's stored body: a Slack channel without Add to Slack metadata stores none. */
export function serializeAlertChannel(channel: AlertChannel): { readonly [field: string]: AccessJson } {
  const { channelId: _id, ...body } = channel;
  const stored = body.kind === 'slack' && body.slack === null ? (({ slack: _slack, ...rest }) => rest)(body) : body;
  return JSON.parse(JSON.stringify(stored)) as { readonly [field: string]: AccessJson };
}

/**
 * Channels already reported unreadable, so a model rebuilt on every limits
 * change says so once. Bounded: an install holds ten channels.
 */
const UNREADABLE_CHANNELS = new Set<string>();
const UNREADABLE_CHANNELS_REMEMBERED = 256;

function readAlertChannel(entity: StoredEntity, warn: (message: string) => void): AlertChannel | undefined {
  try {
    return parseAlertChannelBody(entity.id, entity.body);
  } catch (error) {
    if (!UNREADABLE_CHANNELS.has(entity.id)) {
      if (UNREADABLE_CHANNELS.size < UNREADABLE_CHANNELS_REMEMBERED) UNREADABLE_CHANNELS.add(entity.id);
      // The parser's messages name fields, never values.
      const named = isEntityId('ach', entity.id) ? `alert channel ${entity.id}` : 'an alert channel stored under a malformed id';
      warn(`[tokedex] spend alerts: ${named} cannot be read by this build (${describeError(error)}), so nothing is sent through it`);
    }
    return undefined;
  }
}

// ── The Slack app ────────────────────────────────────────────────────────────
//
// The Slack app an administrator made in their Slack workspace, which Add to
// Slack sends people through: its Client ID, and when and by whom it was
// connected. Its Client Secret is sealed in the `alert_slack_app_secret`
// record, bound to the connection and the version kept here, so a secret
// sealed for an earlier connection or an older version does not open. Read
// tolerantly, like a channel: a record this build cannot read reads as no
// app connected, with a warning, and never stops the model building.

/** A connection's random id: 16 bytes, base64url. */
export const ALERT_SLACK_CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const REDIRECT_URL_MAX = 2_048;

/** A Redirect URL as one is stored: https, and no longer than any public URL makes. */
function isSlackRedirectUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://') && value.length <= REDIRECT_URL_MAX;
}

export interface AlertSlackApp {
  /** Made when a connect finds no app; binds the sealed secret, so a later connection's version 1 is another secret's. */
  readonly connectionId: string;
  readonly clientId: string;
  /** Moves with every write of its credentials; binds the sealed secret. */
  readonly version: number;
  /**
   * The Redirect URL in force when it was connected, or given another Client
   * ID; null when the public URL was not https then. New credentials for the
   * same app keep it, since a Redirect URL is added in Slack, not here.
   */
  readonly redirectUrl: string | null;
  /** Who last set its credentials. */
  readonly connectedBy: ActorRef;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A stored app, checked for shape; fields this build does not know are ignored. */
export function parseAlertSlackAppBody(id: string, body: unknown): AlertSlackApp {
  if (id !== ALERT_SLACK_APP_ID) throw new LimitsEntityError('id', `the Slack app is stored under ${ALERT_SLACK_APP_ID}`);
  if (!isRecord(body)) throw new LimitsEntityError('alert_slack_app', 'the Slack app is an object');
  const connectionId = body['connectionId'];
  if (typeof connectionId !== 'string' || !ALERT_SLACK_CONNECTION_ID_PATTERN.test(connectionId)) throw new LimitsEntityError('connectionId', 'connectionId is 22 base64url characters');
  const clientId = body['clientId'];
  if (typeof clientId !== 'string' || !SLACK_CLIENT_ID_PATTERN.test(clientId)) throw new LimitsEntityError('clientId', 'clientId is a Slack app\'s Client ID');
  const redirectUrl = body['redirectUrl'];
  if (redirectUrl !== null && !isSlackRedirectUrl(redirectUrl)) throw new LimitsEntityError('redirectUrl', 'redirectUrl is an https URL, or null');
  return {
    connectionId,
    clientId,
    version: wholeNumber(body['version'], 'version', 1),
    redirectUrl,
    connectedBy: parseActorRef(body['connectedBy'], 'connectedBy'),
    createdAt: wholeNumber(body['createdAt'], 'createdAt'),
    updatedAt: wholeNumber(body['updatedAt'], 'updatedAt'),
  };
}

export function serializeAlertSlackApp(app: AlertSlackApp): { readonly [field: string]: AccessJson } {
  return JSON.parse(JSON.stringify(app)) as { readonly [field: string]: AccessJson };
}

/** The revision of the app record last reported unreadable, so a model rebuilt on every limits change says so once. */
let unreadableSlackAppRevision: number | undefined;

function readAlertSlackApp(entity: StoredEntity, warn: (message: string) => void): AlertSlackApp | null {
  try {
    return parseAlertSlackAppBody(entity.id, entity.body);
  } catch (error) {
    if (unreadableSlackAppRevision !== entity.recordRevision) {
      unreadableSlackAppRevision = entity.recordRevision;
      // The parser's messages name fields, never values.
      warn(`[tokedex] spend alerts: the connected Slack app cannot be read by this build (${describeError(error)}), so it reads as not connected`);
    }
    return null;
  }
}

// ── Compilation ──────────────────────────────────────────────────────────────

export interface LimitsEntities {
  readonly budgets: readonly BudgetDefinition[];
  readonly overrides: readonly PriceOverride[];
  readonly settings: LimitsSettings;
  /** The channels this build can read, oldest first; the request path never reads them. */
  readonly alertChannels: readonly AlertChannel[];
  /** The connected Slack app; null when none is, or this build cannot read it. */
  readonly alertSlackApp: AlertSlackApp | null;
}

/**
 * The live `limits` entities of a model, parsed. A budget, override or
 * settings record that does not parse fails the build, as any other entity
 * does; an alert channel that does not is left out (`warn`, once per
 * channel), and a Slack app that does not reads as none (`warn`, once).
 */
export function readLimitsEntities(entities: Iterable<StoredEntity>, warn: (message: string) => void = (message) => console.warn(message)): LimitsEntities {
  const budgets: BudgetDefinition[] = [];
  const overrides: PriceOverride[] = [];
  const alertChannels: AlertChannel[] = [];
  let alertSlackApp: AlertSlackApp | null = null;
  let settings = DEFAULT_LIMITS_SETTINGS;
  for (const entity of entities) {
    if (entity.namespace !== LIMITS_NAMESPACE || entity.deletedAt !== null) continue;
    if (entity.kind === BUDGET_KIND) budgets.push(parseBudgetBody(entity.id, entity.body));
    else if (entity.kind === PRICE_OVERRIDE_KIND) overrides.push(parsePriceOverrideBody(entity.id, entity.body));
    else if (entity.kind === LIMITS_SETTINGS_KIND && entity.id === LIMITS_SETTINGS_ID) settings = parseLimitsSettings(entity.body);
    else if (entity.kind === ALERT_CHANNEL_KIND) {
      const channel = readAlertChannel(entity, warn);
      if (channel !== undefined) alertChannels.push(channel);
    } else if (entity.kind === ALERT_SLACK_APP_KIND && entity.id === ALERT_SLACK_APP_ID) alertSlackApp = readAlertSlackApp(entity, warn);
  }
  alertChannels.sort((left, right) => (left.channelId < right.channelId ? -1 : left.channelId > right.channelId ? 1 : 0));
  return { budgets, overrides, settings, alertChannels, alertSlackApp };
}

/** Whether a key has a budget of its own (target `{ kind: 'key', id }`) in any window. */
export function keyHasOwnBudget(parsed: LimitsEntities, keyId: string): boolean {
  return parsed.budgets.some((budget) => budget.target.kind === 'key' && budget.target.id === keyId);
}

/** The request path's view of the limits entities, and of which keys are playground keys. */
export function compileLimits(parsed: LimitsEntities, playgroundKeys: ReadonlyMap<string, string>): LimitsSnapshot {
  if (parsed.budgets.length === 0 && parsed.overrides.length === 0 && parsed.settings === DEFAULT_LIMITS_SETTINGS && playgroundKeys.size === 0) {
    return Object.freeze({ ...EMPTY_LIMITS, playgroundBudgetNanoUsd: PLAYGROUND_BUDGET_NANO_USD });
  }
  const explicit = new Map<string, ExplicitBudgetRule[]>();
  const defaults: DefaultBudgetRule[] = [];
  for (const budget of parsed.budgets) {
    // An alert-only budget binds no request: only the alert evaluator, which reads the definitions, watches it.
    if (budget.onLimit === 'alert') continue;
    const target = budget.target;
    if (target.kind === 'each') {
      defaults.push({
        budgetId: budget.budgetId,
        withinWorkspaceId: target.within?.id ?? null,
        window: budget.window,
        limitNanoUsd: budget.limitNanoUsd,
        unknownPrice: budget.unknownPrice,
        overridesDefaults: budget.overridesDefaults,
      });
      continue;
    }
    const { kind: scopeKind, id: scopeId } = budgetScope(target);
    const key = scopeIndexKey(scopeKind, scopeId);
    explicit.set(key, [...(explicit.get(key) ?? []), {
      budgetId: budget.budgetId,
      scopeKind,
      scopeId,
      window: budget.window,
      limitNanoUsd: budget.limitNanoUsd,
      baselineNanoUsd: budget.window === 'total' ? budget.baselineNanoUsd : 0,
      unknownPrice: budget.unknownPrice,
      overridesDefaults: budget.overridesDefaults,
    }]);
  }
  // Frozen, so no holder points a field of it, the override index among them, at another object.
  return Object.freeze({
    explicit,
    defaults,
    // An index with no mutators over entries frozen at every level, once per snapshot: no request's price is edited in place.
    priceOverrides: readOnlyIndex(parsed.overrides.map((override) => [priceKeyId(override.provider, override.model), frozenPrice(resolvedOverride(override))] as const)),
    playgroundKeys,
    playgroundBudgetNanoUsd: PLAYGROUND_BUDGET_NANO_USD,
    settings: parsed.settings,
  });
}

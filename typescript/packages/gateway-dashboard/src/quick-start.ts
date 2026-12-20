// Home's quick start: connect a provider, make a first request, see its trace
// and cost, then connect a coding agent with the same key. Every step's state comes from what the gateway says (its
// credential bindings, a key, a served call), never from a flag saved in the
// browser, so it reads the same after a reload or on another machine. The
// provider step is the gateway's, the same for everyone; the request and
// trace steps follow only the key this person made, so each person's quick
// start is their own. Only three choices are remembered, per person, in this
// browser: hiding the card, opening the finished card's steps again, and
// where a reset started it over.

import { agentModelCandidates, type CodingAgentId } from './agent-configs.js';
import { credentialStatus, formatCost, type KeyView as CredentialView } from './client.js';
import type { CallSummary } from './observability-dto.js';
import { catalogueCandidates, preferredConcreteModel, type CatalogueModelRow, type ClientApi } from './model-choice.js';
import { ALL_WORKSPACES, keyWorkspaceId, type FirstKeyDefaults, type KeyPreviewView, type WorkspaceAvailabilityView, firstKeyShapeFromPreview } from './user-management/workspaces.js';
import { ONE_CLICK_KEY_EXPIRY, type InferenceKeyDraft } from './user-management/shared.js';
import type { KeyOwnerView } from './user-management/shared-dto.js';

/** A 401 leaves the page mounted for reentry, but its secrets must expire immediately. */
export function quickStartSession(page: AbortSignal) {
  const expiry = new AbortController();
  return { signal: AbortSignal.any([page, expiry.signal]), expire: () => expiry.abort() };
}

/** The tag on keys the quick start makes, so a later visit finds the one it made. */
export const QUICK_START_TAG = 'quick-start';
export const QUICK_START_KEY_NAME = 'Quick start';

/**
 * The providers the quick start lists first. A product choice of which to
 * feature, not a fact about them: their names and credentials come from the
 * gateway, and one the catalogue does not serve is left out.
 */
export const QUICK_START_PROVIDERS: readonly string[] = ['openai', 'anthropic', 'google'];

/** The prompt of the first command. */
export const QUICK_START_PROMPT = 'Say hello in one short sentence.';

export interface QuickStartProvider {
  readonly id: string;
  readonly displayName: string;
  /** The credential a pasted key is saved as: the binding's name. */
  readonly variable: string;
  readonly configured: boolean;
  readonly needsConfiguration?: true;
  /** One of `QUICK_START_PROVIDERS`, listed before the rest. */
  readonly featured: boolean;
}

/**
 * Every provider the gateway serves, each by the binding that feeds it (a
 * configured one first): the featured providers first, in their order, then
 * the rest by name, so someone without a key from the first few finds another.
 */
export function quickStartProviders(bindings: readonly CredentialView[]): readonly QuickStartProvider[] {
  const primary = bindings.filter((binding) => binding.fieldOnly !== true);
  const ids = [...new Set(primary.flatMap((binding) => binding.providers))];
  const providers = ids.flatMap((id): QuickStartProvider[] => {
    const feeding = primary.filter((binding) => binding.providers.includes(id));
    const binding = feeding.find(bindingConfigured) ?? feeding[0];
    if (binding === undefined) return [];
    return [{
      id,
      displayName: binding.providerInfo.find((provider) => provider.id === id)?.displayName ?? id,
      variable: binding.name,
      configured: bindingConfigured(binding),
      ...(takesPastedKey(binding) ? {} : { needsConfiguration: true }),
      featured: QUICK_START_PROVIDERS.includes(id),
    }];
  });
  const rank = (provider: QuickStartProvider) => (provider.featured ? QUICK_START_PROVIDERS.indexOf(provider.id) : QUICK_START_PROVIDERS.length);
  return providers.sort((left, right) => rank(left) - rank(right) || left.displayName.localeCompare(right.displayName));
}

/** "OpenAI and Fireworks AI are connected.": the provider step once it is done, naming at most three. */
export function connectedProvidersText(providers: readonly QuickStartProvider[]): string {
  const names = providers.filter((provider) => provider.configured).map((provider) => provider.displayName);
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more providers`] : names;
  const list = shown.length <= 1 ? (shown[0] ?? 'A provider') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return `${list} ${names.length > 1 ? 'are' : 'is'} connected.`;
}

/** "OpenAI, Anthropic or Google": the featured providers, as the hint under the list names them. */
export function featuredProvidersText(providers: readonly QuickStartProvider[]): string | null {
  const names = providers.filter((provider) => provider.featured).map((provider) => provider.displayName);
  if (names.length === 0) return null;
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/** Whether any provider credential is configured: the first step is done. */
export function anyProviderConfigured(bindings: readonly CredentialView[]): boolean {
  return bindings.some(bindingConfigured);
}

function bindingConfigured(binding: CredentialView): boolean {
  if (binding.fieldOnly === true) return false;
  return binding.configuration?.some(({ fields }) => fields.every((field) => !field.required || field.configured))
    ?? credentialStatus(binding).configured;
}

// A binding takes a pasted key unless every way to configure it needs more than its own key alone (a workload identity principal, AWS keys and a region).
function takesPastedKey(binding: CredentialView): boolean {
  return binding.configuration?.some((method) => method.binding === binding.name && method.fields.length === 1 && method.fields[0]?.kind === 'secret') ?? true;
}

/** The first step as this reader can tell it: `reading` until what it is told by has been read. */
export type ProviderState = 'connected' | 'none' | 'unknown' | 'reading';

/**
 * Whether a provider is connected, as this reader can tell: from the
 * credentials when they may read them; else from the models the gateway can
 * call now, which the catalogue lists only once a provider serves them; else
 * not at all. A served request proves one either way. `undefined` is a read
 * this reader cannot make, `null` one not answered yet.
 */
export function providerState({ requestDone, bindings, callableModels }: {
  readonly requestDone: boolean;
  readonly bindings: readonly CredentialView[] | null | undefined;
  readonly callableModels: number | null | undefined;
}): ProviderState {
  if (requestDone) return 'connected';
  if (bindings !== undefined) return bindings === null ? 'reading' : anyProviderConfigured(bindings) ? 'connected' : 'none';
  if (callableModels !== undefined) return callableModels === null ? 'reading' : callableModels > 0 ? 'connected' : 'none';
  return 'unknown';
}

/** "A provider is connected: 8 models are ready to call.": the first step for a reader who cannot see the credentials. */
export function callableModelsText(callableModels: number | null | undefined): string {
  if (typeof callableModels !== 'number' || callableModels <= 0) return 'A provider is connected.';
  return `A provider is connected: ${callableModels} model${callableModels === 1 ? ' is' : 's are'} ready to call.`;
}

/**
 * The key the first command uses: every model, the one-click lifetime, in the
 * Default workspace unless `owner` says otherwise, tagged so a later visit
 * finds it. Workspace policy and the holder's access may end it sooner, and
 * the gateway reports what it changed.
 */
export function quickStartKeyDraft(owner?: KeyOwnerView): InferenceKeyDraft & { readonly tags: readonly string[] } {
  return { name: QUICK_START_KEY_NAME, allowedModels: null, expiry: { expiresIn: ONE_CLICK_KEY_EXPIRY }, tags: [QUICK_START_TAG], ...(owner === undefined ? {} : { owner }) };
}

/** First-key defaults can suggest another workspace. Home must follow the sidebar even for a viewer. */
export function quickStartTarget(selected: string | null, defaults: FirstKeyDefaults | undefined) {
  const suggested = defaults?.owner ? keyWorkspaceId(defaults.owner) : null;
  if (selected && selected !== ALL_WORKSPACES && selected !== suggested) {
    return { workspace: selected, defaults: undefined };
  }
  return { workspace: suggested, defaults };
}

type QuickStartGrant = { readonly allowedModels: readonly string[] | null; readonly allowedProviders: readonly string[] | null };

/** Intersect a workspace's live routes with the key's grant before selecting an API. */
function reachableModels(rows: readonly CatalogueModelRow[], availability: WorkspaceAvailabilityView, grant: QuickStartGrant) {
  if (availability.workspaceStatus !== 'active') return [];
  const connected = new Set(availability.providers.filter((provider) => provider.status === 'connected').map(({ id }) => id));
  const reachable = new Set(availability.models.filter((model) =>
    model.status === 'available' && !model.restricted && model.providers.some((provider) =>
      connected.has(provider) && !model.providersOff.includes(provider) &&
      (grant.allowedProviders === null || grant.allowedProviders.includes(provider)) &&
      (model.kind === 'custom' || !model.prices?.length || model.prices.some((price) => price.provider === provider)),
    ),
  ).map(({ id }) => id));
  return rows.filter(({ id }) => reachable.has(id) && (grant.allowedModels === null || grant.allowedModels.includes(id)));
}

export function quickStartModel(rows: readonly CatalogueModelRow[], availability: WorkspaceAvailabilityView, grant: QuickStartGrant, api: ClientApi = 'chat'): string | null {
  return preferredConcreteModel(catalogueCandidates(reachableModels(rows, availability, grant), api));
}

export function quickStartAgentReady(agent: CodingAgentId, rows: readonly CatalogueModelRow[], availability: WorkspaceAvailabilityView, grant: QuickStartGrant): boolean {
  return agentModelCandidates(agent, reachableModels(rows, availability, grant), null).length > 0;
}

export function quickStartGrant(preview: KeyPreviewView) {
  if (!preview.allowed || !preview.draft) return null;
  const { models } = firstKeyShapeFromPreview(preview);
  const providers = preview.draft['allowedProviders'];
  const effective = preview.effective.providers.value;
  return {
    allowedModels: models ?? (preview.effective.models.value === 'all' ? null : preview.effective.models.value),
    allowedProviders: Array.isArray(providers) ? providers.filter((id): id is string => typeof id === 'string') : effective === 'all' ? null : effective,
  };
}

export interface QuickStartCommand {
  /** What Copy copies: the real token when there is one. */
  readonly text: string;
  /** What the page shows until someone asks to see the token. */
  readonly masked: string;
  readonly containsSecret: boolean;
}

/**
 * The first request, ready to paste into a terminal: the gateway's address,
 * a model the key can call, and the key itself while the page holds it, or
 * `$TOKEDEX_API_KEY` once it does not.
 */
export function quickStartCommand({ origin, model, token }: { readonly origin: string; readonly model: string; readonly token: string | null }): QuickStartCommand {
  const base = origin.replace(/\/+$/, '');
  const body = JSON.stringify({ model, messages: [{ role: 'user', content: QUICK_START_PROMPT }] });
  const command = (auth: string) => `curl ${base}/v1/chat/completions \\\n  -H "Authorization: Bearer ${auth}" \\\n  -H "Content-Type: application/json" \\\n  -d '${body.replace(/'/g, `'\\''`)}'`;
  const masked = '# TOKEDEX_API_KEY="your-api-key"\n' + command('${TOKEDEX_API_KEY:?Set TOKEDEX_API_KEY first}');
  return { text: token === null ? masked : command(token), masked, containsSecret: token !== null };
}

/**
 * What the first request used and cost, in words. The cost is null for a
 * reader the gateway hides money from, and says so when the model has no list
 * price rather than showing $0.00.
 */
export function firstRequestSummary(call: Pick<CallSummary, 'inputTokens' | 'outputTokens' | 'totalTokens' | 'costUsd' | 'costReported'>): { readonly tokens: string; readonly cost: string | null } {
  const count = (value: number) => value.toLocaleString('en-US');
  const tokens = `${count(call.totalTokens)} tokens (${count(call.inputTokens)} in, ${count(call.outputTokens)} out)`;
  if (call.costUsd === undefined) return { tokens, cost: null };
  return { tokens, cost: call.costReported ? formatCost(call.costUsd) : 'no list price for this model' };
}

/** Where a person's choice to hide the finished quick start is kept: this browser, per principal. */
export function quickStartHiddenKey(principal: { readonly kind: string; readonly id: string | null }): string {
  return `tokedex-quick-start-hidden:${principal.kind}:${principal.id ?? 'master'}`;
}

/** Where the point a person reset the quick start from is kept: this browser, per principal. */
export function quickStartResetKey(principal: { readonly kind: string; readonly id: string | null }): string {
  return `tokedex-quick-start-reset:${principal.kind}:${principal.id ?? 'master'}`;
}

/**
 * Where a reset starts the quick start over: the later of its key's creation
 * and the request that finished it. Both are the gateway's own times, so a
 * browser clock that runs ahead cannot hide the next key it makes.
 */
export function quickStartResetPoint(key: { readonly createdAt: string | null } | null, call: { readonly startedAt: string } | null): string {
  const times = [key?.createdAt, call?.startedAt].filter((time): time is string => typeof time === 'string' && Number.isFinite(Date.parse(time)));
  return times.reduce((latest, time) => (Date.parse(time) > Date.parse(latest) ? time : latest), times[0] ?? new Date(0).toISOString());
}

/**
 * Whether a principal made a key: a person by their id, the master key as the
 * master key, an admin key as itself, as the gateway records `createdBy`.
 */
export function madeBy(createdBy: { readonly kind: string; readonly id: string | null } | null, principal: { readonly kind: string; readonly id: string | null }): boolean {
  if (createdBy === null) return false;
  if (principal.kind === 'master') return createdBy.kind === 'master_key';
  return createdBy.kind === principal.kind && createdBy.id === principal.id;
}

/**
 * The quick-start key a principal's quick start follows: from a newest-first
 * list, the newest this principal made since their last reset. Someone else's
 * key, which an Owner or the master key can see, is never theirs.
 */
export function ownQuickStartKey<K extends { readonly createdBy: { readonly kind: string; readonly id: string | null } | null; readonly createdAt: string | null }>(
  keys: readonly K[],
  principal: { readonly kind: string; readonly id: string | null },
  resetAt: string | null,
): K | null {
  return keys.find((key) => madeBy(key.createdBy, principal) && madeSinceReset(key.createdAt, resetAt)) ?? null;
}

/**
 * Whether a quick-start key belongs to the run since the last reset: any key
 * when there was none, else one made after it. A key whose creation is not
 * known is taken as an earlier one.
 */
export function madeSinceReset(createdAt: string | null, resetAt: string | null): boolean {
  return resetAt === null || (createdAt !== null && Date.parse(createdAt) > Date.parse(resetAt));
}

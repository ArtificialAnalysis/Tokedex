// Which model the dashboard names when nobody has picked one: in the
// Playground, in a first command, and in every snippet. It must be a model
// the reader can call right now, and it must come from what the gateway
// serves, never from a model id written into the dashboard.

import { EXAMPLE_MODELS } from './example-models.generated.js';

/** The client APIs the dashboard calls models through, by their dialect ids. */
export const CLIENT_DIALECTS = {
  chat: 'openai.chat-completions',
  responses: 'openai.responses',
  messages: 'anthropic.messages',
} as const;

export type ClientApi = keyof typeof CLIENT_DIALECTS;

/**
 * The prefix of the gateway's own routers. The gateway reserves it, so
 * no custom model carries it; the ones that do are either one reviewed model
 * per provider or a group that ranks its members by benchmark score, price
 * or load.
 */
export const ROUTER_PREFIX = 'aa/';

/** What serves a model: one reviewed Group, a ModelGroup across members, or an operator's unreviewed custom model. */
export type ModelKind = 'group' | 'model-group' | 'custom';

export interface ModelCandidate {
  readonly id: string;
  /** Unknown when the reader only sees `/v1/models`, which lists Groups before ModelGroups. */
  readonly kind?: ModelKind | undefined;
}

function tier({ id, kind }: ModelCandidate): number {
  if (kind === 'custom') return 3;
  if (id.startsWith(ROUTER_PREFIX)) return kind === 'model-group' ? 1 : 0;
  return 2;
}

/** The router an example names when it only needs a model to call. */
export const GENERIC_EXAMPLE_MODEL = EXAMPLE_MODELS.router;

/**
 * The model to name, from candidates the reader can call: the generic
 * example router when callable, else in the gateway's order a router
 * for one provider (with several providers connected, the first the
 * gateway lists), then a router that chooses across providers, then any
 * reviewed model, then a custom one. Null when nothing is callable, so callers
 * say "connect a provider" instead of inventing a name.
 */
export function preferredModel(candidates: readonly ModelCandidate[]): string | null {
  const generic = candidates.find(({ id, kind }) => id === GENERIC_EXAMPLE_MODEL && kind !== 'custom');
  if (generic !== undefined) return generic.id;
  let best: ModelCandidate | undefined;
  for (const candidate of candidates) {
    if (best === undefined || tier(candidate) < tier(best)) best = candidate;
  }
  return best?.id ?? null;
}

/** Preferred first-request example; selected only when the gateway lists it as callable. */
export const QUICK_START_MODEL = EXAMPLE_MODELS.openai;

/** User-requested coding defaults, selected only from the key's callable models. */
export const CODING_AGENT_DEFAULT_MODELS = { codex: EXAMPLE_MODELS.codex, 'claude-code': EXAMPLE_MODELS.claudeCode } as const;

/** Prefer the coding default, then a concrete model, retaining gateway ordering as fallback. */
export function preferredCodingAgentModel(agent: string, candidates: readonly ModelCandidate[]): string | null {
  const preferred = CODING_AGENT_DEFAULT_MODELS[agent as keyof typeof CODING_AGENT_DEFAULT_MODELS];
  if (preferred === undefined) return preferredModel(candidates);
  return candidates.find(({ id, kind }) => id === preferred && kind !== 'custom')?.id
    ?? preferredConcreteModel(candidates) ?? preferredModel(candidates);
}

/** A concrete callable model for the first-request command. */
export function preferredConcreteModel(candidates: readonly ModelCandidate[]): string | null {
  const concrete = candidates.filter(({ id, kind }) => !id.startsWith(ROUTER_PREFIX) && !/(?:^|[-_/])latest(?:$|[-_/])/.test(id) && kind !== 'model-group');
  return concrete.find(({ id, kind }) => id === QUICK_START_MODEL && kind !== 'custom')?.id ?? preferredModel(concrete);
}

export type CodexSearch = 'native' | 'translated' | 'cached' | 'cached-translated' | 'disabled' | 'incompatible';

/** A catalogue row as the control API lists it. */
export interface CatalogueModelRow {
  readonly codexSearch?: CodexSearch;
  readonly id: string;
  readonly clientDialects: readonly string[];
  readonly kind?: ModelKind | undefined;
  /** Controls the gateway can send on the routes serving each client dialect. */
  readonly clientProfiles?: Readonly<Record<string, CatalogueClientProfile>>;
}

export interface CatalogueClientProfile {
  /** Attachment kinds with at least one serving deployment. Admission still checks each complete request. */
  readonly inputModalities?: readonly ('image' | 'file')[];
  readonly providerDialectIds: readonly string[];
  readonly reasoningEfforts: readonly string[];
  /** The efforts every member admits, where fewer than `reasoningEfforts`: what a setup sends. */
  readonly sharedReasoningEfforts?: readonly string[];
  /** What the members other than those fixed at max share, where those narrow the shared efforts. */
  readonly setupReasoningEfforts?: readonly string[];
  readonly reasoningSummaries?: readonly string[];
  readonly reasoningModes: readonly string[];
  readonly toolNamespaceModes?: readonly ('strict' | 'best_effort')[];
  readonly toolSearch?: true;
  readonly supportsScopedChatCaching?: true;
  readonly maxToolDefinitions?: number;
  /** False when the catalogue rules out function tool calls on this route. */
  readonly functionTools?: false;
  readonly requiresExplicitToolChoice?: true;
  readonly fidelityModes: readonly ('strict' | 'best_effort')[];
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
}

/** The catalogue's models callable on one client API, and inside `allowed` when that is a list. */
export function catalogueCandidates(models: readonly CatalogueModelRow[], api: ClientApi, allowed: readonly string[] | null = null): readonly ModelCandidate[] {
  const dialect = CLIENT_DIALECTS[api];
  return models
    .filter((model) => model.clientDialects.includes(dialect) && (allowed === null || allowed.includes(model.id)))
    .map(({ id, kind }) => ({ id, kind }));
}

/** The model a snippet on one client API names, or null when none is callable there. */
export function preferredCatalogueModel(models: readonly CatalogueModelRow[], api: ClientApi, allowed: readonly string[] | null = null): string | null {
  return preferredModel(catalogueCandidates(models, api, allowed));
}

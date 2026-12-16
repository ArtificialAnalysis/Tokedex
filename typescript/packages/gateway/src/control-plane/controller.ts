import type { CodexSearch } from '@tokedex/gateway-dashboard';
import type { StoreState } from '../config/store-state.js';
import type { CataloguePrices } from '../pricing/catalogue-prices.js';
import type { DeploymentPriceIndex } from '../pricing/pricer.js';
import type { CatalogueDeployment } from '../pricing/types.js';
import type { CompiledClientProfile, ModelGroupReadiness, ModelGroupReadinessInput } from '@tokedex/engine';
import type { SnapshotKey } from '../auth/access-types.js';

// A built-but-not-yet-live mutation. Opaque to callers; hand it back to
// `activate` unchanged. Holds the validated next state and its built handler.
export interface PreparedMutation {
  readonly state: StoreState;
  readonly handler: (request: Request) => Response | Promise<Response>;
}

export interface GatewayController {
  state(): StoreState;
  // Build + validate the next handler WITHOUT going live (may throw). See header.
  prepare(next: StoreState): PreparedMutation;
  // Swap in a prepared mutation. Never throws.
  activate(prepared: PreparedMutation): void;
  // Convenience in-process hot-swap (prepare + activate) for callers with NO
  // durable store to keep in step (e.g. embedded/test reconfiguration). The
  // persist-backed HTTP control plane MUST use prepare → persist → activate
  // explicitly instead, so a persistence failure can't leave the gateway ahead
  // of disk.
  apply(next: StoreState): void;
  // Current data-plane handler — delegated to by the standalone root for
  // every non-control route.
  fetch(request: Request): Response | Promise<Response>;
  // The models the live configuration serves, read by the control API's
  // catalogue routes and by key scoping. Operator inventory, read on the
  // control side only: the data plane never serves it with user management on.
  /** What the gateway serves; for one workspace, readiness counts only the keys it may use. */
  catalogue?(workspaceId?: string): ControllerCatalogue;
  /** Inspect a live or temporary publication without activation, request admission or provider dispatch. */
  inspectModelGroups?(inputs: readonly ModelGroupReadinessInput[], state?: StoreState): Promise<readonly ModelGroupReadiness[]>;
  /** Whether each declared custom model serves now, and the code of why not. */
  customModelStatuses?(): readonly { readonly publicModelId: string; readonly status: 'serving' | 'disabled'; readonly problem?: { readonly code: string } }[];
  /** Each serving router's custom members, by compiled ModelGroup id and dialect, with the Engine's reason one is left out. */
  routerCustomMemberStatuses?(): readonly { readonly modelGroupId: string; readonly clientDialectId: string; readonly customModel: string; readonly available: boolean; readonly reason?: string }[];
}

export interface CatalogueModel {
  readonly codexSearch?: CodexSearch;
  readonly id: string;
  // The client dialects serving it.
  readonly clientDialects: readonly string[];
  /** Reviewed settings by client dialect; absent for unreviewed custom models. */
  readonly clientProfiles?: Readonly<Record<string, CompiledClientProfile>>;
  // What serves it: one reviewed Group, a ModelGroup routing across members,
  // or an operator's unreviewed custom model. The dashboard ranks a default
  // model by it, so it never has to guess from the id.
  readonly kind: CatalogueModelKind;
}

export type CatalogueModelKind = 'group' | 'model-group' | 'custom';

export interface ControllerCatalogue {
  /** Exact reviewed catalogue ids for provider scopes; absent without catalogue authority. */
  readonly providerIds?: readonly string[];
  readonly models: readonly CatalogueModel[];
  // Whether a key may name this model.
  accepts(modelId: string): boolean;
  // Every model id a key may name, in inventory order: what `accepts` accepts.
  readonly known: readonly string[];
  // The compiled inventory, as `/v1/compiled/groups` serves it to the master key.
  readonly groups: {
    readonly dialect_bindings_digest: string;
    readonly data: readonly unknown[];
    readonly model_groups: readonly unknown[];
    readonly unreviewed: readonly unknown[];
  };
  // Each declared custom model and whether it serves.
  readonly customModels: readonly unknown[];
  // Every deployment a request can be served by, under the sealed provider,
  // ProviderApi and upstream model the pricing view prices it by.
  readonly deployments: readonly CatalogueDeployment[];
  // The installed catalogue's route prices; undefined when it carries none.
  readonly prices: CataloguePrices | undefined;
  // Each deployment's own price, by deployment id; undefined when none has one.
  readonly deploymentPrices: DeploymentPriceIndex | undefined;
  // Each enabled, listed model a key may name, served now or not: what
  // serves it, for a workspace's availability and the price list. A
  // ModelGroup is reached through its candidate Groups.
  readonly reach: readonly CatalogueReach[];
  // Every upstream provider the reviewed catalogue routes to, by id, and
  // `operator` (Custom endpoints) while a custom model calls no reviewed
  // provider's API.
  readonly providers: readonly CatalogueProvider[];
  // The setup efforts one inference key's coding-agent setups may default
  // from, as its own calls would reach the Groups, for the models it may
  // call. `models` leaves them out: which members a caller reaches decides them.
  setupEfforts?(key: Pick<SnapshotKey, 'limitSubject' | 'deniedProviders' | 'providerConfinement' | 'modelLayers' | 'deniedModels'>): readonly CatalogueSetupEfforts[];
}

/** One key's effort choices and Codex search support for a model and dialect. */
export interface CatalogueSetupEfforts {
  readonly codexSearch?: CodexSearch;
  readonly id: string;
  readonly clientDialect: string;
  readonly setupReasoningEfforts?: readonly string[];
}

export interface CatalogueReach {
  readonly id: string;
  readonly kind: CatalogueModelKind;
  // The providers its deployments call, sorted; a custom model's is the one
  // provider access judges it by.
  readonly providers: readonly string[];
  // Those of them with a deployment of it ready to serve now, sorted.
  readonly readyProviders: readonly string[];
  // The deployments that answer it (a ModelGroup: its candidates'), sorted;
  // fallback and capability-routed Groups are not counted.
  readonly deploymentIds: readonly string[];
  // Whether it is enabled and one of its deployments has its credentials here.
  readonly available: boolean;
}

export interface CatalogueProvider {
  readonly id: string;
  readonly displayName: string;
  // Whether one of its deployments is ready to serve now.
  readonly ready: boolean;
}

// What a gateway lets an operator edit, in one document the dashboard
// reads instead of probing each feature. Choices it offers come from the pinned
// registries, so no client hard-codes them.

import { getInstalledModelGroupStrategies } from '@tokedex/provider-runtime-assets/installed-runtime';
import { STRATEGY_TREE_METRIC_FACTS, reviewedStrategyTree } from '@tokedex/provider-configuration';
import { OPERATOR_MESSAGES_API_VERSION, OPERATOR_PROTOCOLS, type OperatorProtocol } from '@tokedex/custom-models';
import type { AdminAddressesView } from './admin-addresses.js';
import type { AdminCustomModelManager } from './admin-custom-models.js';
import { MODEL_GROUP_FAILURE_CLASSES } from './admin-model-groups.js';
import type { AdminModelGroupStrategiesView } from './admin-strategies.js';
import { OPERATOR_KEY_PREFIX } from './operator/credentials.js';

export const COMPILED_ADMIN_CAPABILITIES_SCHEMA = 'compiled-admin-capabilities.v1';

export interface CompiledAdminCapabilities {
  readonly schema: typeof COMPILED_ADMIN_CAPABILITIES_SCHEMA;
  readonly addresses: boolean;
  readonly modelGroups: boolean;
  readonly customModels: boolean;
  readonly modelGroupStrategies: readonly {
    readonly id: string;
    readonly version: string;
    readonly needsMetadata: boolean;
    /** Whether it ranks each member by a variant the member must name. */
    readonly needsRankingVariant: boolean;
    /** The most native attempts one request may make under this strategy. */
    readonly maximumNativeAttempts: number;
  }[];
  readonly operatorStrategies?: AdminModelGroupStrategiesView;
  readonly failureClasses: readonly string[];
  readonly clientDialects: readonly string[];
  /** Startup configuration, shown read-only: the admin API cannot change it. */
  readonly customModelPolicy?: {
    readonly allowPrivateNetworkOrigins: boolean;
    readonly credentialSources: readonly ('environment' | 'custody')[];
    /** The gateway's own credential name rule, so a client never keeps a copy that can drift. */
    readonly credentialPrefix: string;
    readonly protocols: readonly OperatorProtocol[];
    readonly messagesApiVersion: string;
  };
}

/** A gateway that keeps no admin intent: it answers the document too, so a client never has to guess from a missing route. */
export const READ_ONLY_ADMIN_CAPABILITIES: CompiledAdminCapabilities = {
  schema: COMPILED_ADMIN_CAPABILITIES_SCHEMA,
  addresses: false,
  modelGroups: false,
  customModels: false,
  modelGroupStrategies: [],
  failureClasses: [],
  clientDialects: [],
};

export function compiledAdminCapabilities(
  view: AdminAddressesView,
  customModels: Pick<AdminCustomModelManager, 'policy' | 'credentialSources'> | undefined,
  operatorStrategies: AdminModelGroupStrategiesView,
): CompiledAdminCapabilities {
  const strategies = getInstalledModelGroupStrategies().strategies;
  return {
    schema: COMPILED_ADMIN_CAPABILITIES_SCHEMA,
    addresses: true,
    modelGroups: true,
    customModels: customModels !== undefined,
    modelGroupStrategies: strategies.map((strategy) => ({
      id: strategy.id,
      version: strategy.version,
      needsMetadata: Object.keys(reviewedStrategyTree(strategy).facts).length > 0,
      needsRankingVariant: STRATEGY_TREE_METRIC_FACTS.some((fact) => reviewedStrategyTree(strategy).facts[fact] !== undefined),
      maximumNativeAttempts: strategy.maximumNativeAttempts,
    })),
    operatorStrategies,
    failureClasses: MODEL_GROUP_FAILURE_CLASSES,
    clientDialects: [...new Set(view.sources.map((source) => source.clientDialectId))].sort(),
    ...(customModels === undefined ? {} : {
      customModelPolicy: {
        allowPrivateNetworkOrigins: customModels.policy.allowPrivateNetworkOrigins,
        credentialSources: customModels.credentialSources,
        credentialPrefix: OPERATOR_KEY_PREFIX,
        protocols: OPERATOR_PROTOCOLS,
        messagesApiVersion: OPERATOR_MESSAGES_API_VERSION,
      },
    }),
  };
}

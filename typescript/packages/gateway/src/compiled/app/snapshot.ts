import type { ServerConfig, VirtualKey } from '../../config/types.js';
import type { CompiledEngine, CompiledEngineOptions, DialectRoutePlan } from '@tokedex/engine';
import type { OperatorModelStatus } from '../operator/serving.js';
import type { GatewayDialectBinding, DialectErrorEncoding } from '../standard-bindings.js';
import type { ModelMetadataIndex } from '@tokedex/provider-configuration/model-metadata';
import type { DeploymentPriceInputs, DeploymentPriceIndex } from '../../pricing/pricer.js';
import type { ModelAddedAtIndex } from '../model-added-at.js';
import type { ProviderNameIndex } from '../provider-names.js';
import type { RouterCustomMembers, OperatorRoutedGroup } from '../admin-configuration.js';
import type { ServingDisclosure } from './serving-disclosure.js';
import type { CataloguePrices } from '../../pricing/catalogue-prices.js';

/** Authentication is deliberately a small gateway concern, separate from legacy routing configuration. */
export interface CompiledGatewayAuthConfiguration {
  readonly server: ServerConfig;
  readonly virtualKeys?: readonly VirtualKey[];
}

/** Operator-declared (unreviewed) models, served by their own Engine beside the reviewed one. */
export interface CompiledOperatorServing {
  readonly withoutLimit?: { readonly engine: CompiledEngine; readonly compiled: unknown; readonly reasons: ReadonlyMap<string, string> };
  /** Absent when no operator model is serving. */
  readonly engine?: CompiledEngine;
  /**
   * The operator Engine's compiled plan, which its responses disclose from as
   * reviewed ones do, and each deployment's admitted base URL, which says
   * the provider access judges it by (`customModelProviders`).
   */
  readonly authority?: {
    readonly compiled: unknown;
    readonly deployments?: ReadonlyMap<string, {
      readonly model: {
        readonly origin?: { readonly origin: string };
        readonly declaration?: { readonly publicModelId: string; readonly messages?: { readonly apiVersion: string }; readonly credential?: { readonly provider: string } | { readonly pool: string } | { readonly custody: string } | { readonly environment: string } };
      };
      /** Present for a provider-hosted model: the catalogue provider it is served under. */
      readonly providerId?: string;
      readonly template?: unknown;
    }>;
  };
  readonly models: readonly OperatorModelStatus[];
  readonly providerOrders?: ReadonlyMap<string, readonly string[]>;
  /** Closes the operator egress pools; in-flight requests finish first. */
  readonly close?: () => Promise<void>;
}

export interface CompiledGatewaySnapshotInput {
  /** Optional declaration for replacement callers; it must match sealed authority. */
  readonly tenantId?: string;
  /** Raw compiled authority is admitted into a private Engine by this gateway. */
  readonly compiled: CompiledEngineOptions['compiled'];
  readonly bindings: readonly GatewayDialectBinding[];
  readonly operator?: CompiledOperatorServing;
  /** Addresses retained by operator configuration, including released or unavailable targets. */
  readonly claimedModelIds?: readonly string[];
  /** Public addresses edited on any API, including aliases and repointed IDs. */
  readonly editedAddresses?: ReadonlySet<string>;
  /** The catalogue's route prices; without them a compiled call is priced only by an operator override. */
  readonly modelMetadata?: ModelMetadataIndex;
  /** Each deployment's own price, by deployment id: priced ahead of an operator override and the catalogue. None by default. */
  readonly deploymentPrices?: DeploymentPriceInputs;
  /** The day each catalogue Model was added; `inventoryView` dates each reviewed Group by its canonical Model. */
  readonly modelAddedAt?: ModelAddedAtIndex;
  /** Each catalogue provider's name; `inventoryView` names each deployment's provider by it. */
  readonly providerNames?: ProviderNameIndex;
  /**
   * The largest output ceiling the installed authority declares. The output an
   * undeclared attempt, reviewed or custom-model, is charged never falls below
   * it, so an admin edit that removes declared deployments cannot lower that charge.
   */
  readonly installedOutputCeiling?: number;
  /** Operator routers' custom members, served through `operator` when it serves them. */
  readonly routerCustomMembers?: readonly RouterCustomMembers[];
  /**
   * The compiled Groups whose provider order an operator set, each with the
   * catalogue's default order where known; their model details and inventory
   * say so. None by default.
   */
  readonly operatorRouted?: readonly OperatorRoutedGroup[];
}

export interface CompiledOperatorSnapshot {
  readonly withoutLimit?: { readonly engine: CompiledEngine; readonly plan: DialectRoutePlan; readonly disclosure: ServingDisclosure; readonly reasons: ReadonlyMap<string, string> };
  readonly engine: CompiledEngine;
  readonly plan: DialectRoutePlan;
  readonly disclosure: ServingDisclosure;
  readonly messagesVersions: ReadonlyMap<string, string>;
  /** Each provider-hosted custom model's deployment id, with the catalogue provider it is served under. */
  readonly hostedProviders: ReadonlyMap<string, string>;
  /** The public ids of provider-hosted custom models, as `publicModelIdKey` spells them. */
  readonly hostedModels: ReadonlySet<string>;
  readonly legacyDeploymentIds: ReadonlyMap<string, string>;
  readonly providerOrders: ReadonlyMap<string, readonly string[]>;
}

export interface CompiledGatewaySnapshot {
  readonly pickerAliases: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  readonly engine: CompiledEngine;
  readonly plan: DialectRoutePlan;
  /** Each installed dialect's error encoding, including the operator tier's native protocols. */
  readonly errors: ReadonlyMap<string, DialectErrorEncoding>;
  /** The stable identity of the installed route and projection set. */
  readonly bindingsDigest: string;
  readonly disclosure: ServingDisclosure;
  readonly operator?: CompiledOperatorSnapshot;
  /** Reviewed and operator deployments together, for a router whose custom members `operator` serves. */
  readonly routerDisclosure?: ServingDisclosure;
  readonly customModels: readonly OperatorModelStatus[];
  readonly closeOperator: () => Promise<void>;
  readonly prices: CataloguePrices | undefined;
  readonly deploymentPrices?: DeploymentPriceIndex;
  readonly modelMetadataContentDigest?: string;
  /** Each reviewed Group's catalogue `addedAt`, by Group id; undated Groups are absent. */
  readonly addedAt: ReadonlyMap<string, string>;
  readonly releaseSlugs: ReadonlyMap<string, string>;
  readonly providerNames?: ProviderNameIndex;
  /** The compiled Groups whose provider order an operator set, by id, to the catalogue's default order where known. */
  readonly operatorRouted: ReadonlyMap<string, (() => readonly string[]) | undefined>;
}

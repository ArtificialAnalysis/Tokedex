// Effective policy: what the org, a workspace's guardrail and its own rules
// allow together, where each value came from, and the tighten-only rule that
// keeps a lower layer from loosening a higher one.
//
// Models are compared literally, as the request path compares them, so an
// issuance clamp here and the layers there agree on every model.

import { AccessApiError, type AccessJson, type BudgetWindow } from '../contract/index.js';
import { EMPTY_LAYER, moneyText, type KeyBudgetCap, type OrgPolicyRecord, type PolicyLayer, type WorkspaceRecord } from './model.js';

export type PolicySource = 'org' | 'guardrail' | 'rules';

export interface SourcedLayer {
  readonly source: PolicySource;
  readonly layer: PolicyLayer;
}

export interface Sourced<T> {
  readonly value: T;
  /** The layer that set it; null when nothing does. */
  readonly source: PolicySource | null;
}

export interface EffectivePolicy {
  /**
   * The policy's model layers for the request path, outermost first; each
   * array is the record's own, so a snapshot shares them by reference.
   */
  readonly modelLayers: readonly (readonly string[])[];
  /** The literal intersection of every model layer, or `all`. */
  readonly models: Sourced<readonly string[] | 'all'>;
  /** Sourced restrictions for trusted serving; an empty intersection denies all. */
  readonly providerLayers: readonly { readonly source: PolicySource; readonly providers: readonly string[] }[];
  readonly providers: Sourced<readonly string[] | 'all'>;
  readonly maxKeyLifetimeDays: Sourced<number | null>;
  readonly keyRpmMax: Sourced<number | null>;
  /** The tightest cap per window; caps in different windows all apply. */
  readonly keyBudgetMax: readonly Sourced<KeyBudgetCap>[];
}

export function workspaceLayers(org: OrgPolicyRecord, workspace: WorkspaceRecord | undefined): readonly SourcedLayer[] {
  return [
    { source: 'org', layer: org.policy },
    { source: 'guardrail', layer: workspace?.guardrail ?? EMPTY_LAYER },
    { source: 'rules', layer: workspace?.rules ?? EMPTY_LAYER },
  ];
}

function intersectModels(layers: readonly (readonly string[])[]): readonly string[] | 'all' {
  if (layers.length === 0) return 'all';
  const [first, ...rest] = layers;
  return (first ?? []).filter((model) => rest.every((layer) => layer.includes(model)));
}

function smallest(layers: readonly SourcedLayer[], pick: (layer: PolicyLayer) => number | undefined): Sourced<number | null> {
  let best: Sourced<number | null> = { value: null, source: null };
  for (const { source, layer } of layers) {
    const value = pick(layer);
    if (value !== undefined && (best.value === null || value < best.value)) best = { value, source };
  }
  return best;
}

export function effectivePolicy(layers: readonly SourcedLayer[]): EffectivePolicy {
  const modelLayers: (readonly string[])[] = [];
  let modelSource: PolicySource | null = null;
  const providerLayers = layers.flatMap(({ source, layer }) => layer.providers === undefined ? [] : [{ source, providers: layer.providers }]);
  for (const { source, layer } of layers) {
    if (layer.models === undefined) continue;
    modelLayers.push(layer.models);
    modelSource = source;
  }
  const caps = new Map<BudgetWindow, Sourced<KeyBudgetCap>>();
  for (const { source, layer } of layers) {
    const cap = layer.keyBudgetMax;
    if (cap === undefined) continue;
    const held = caps.get(cap.window);
    if (held === undefined || cap.limitNanoUsd < held.value.limitNanoUsd) caps.set(cap.window, { value: cap, source });
  }
  return {
    modelLayers,
    models: { value: intersectModels(modelLayers), source: modelSource },
    providerLayers,
    providers: { value: intersectModels(providerLayers.map((layer) => layer.providers)), source: providerLayers.at(-1)?.source ?? null },
    maxKeyLifetimeDays: smallest(layers, (layer) => layer.maxKeyLifetimeDays),
    keyRpmMax: smallest(layers, (layer) => layer.keyRpmMax),
    keyBudgetMax: [...caps.values()].sort((left, right) => (left.value.window < right.value.window ? -1 : 1)),
  };
}

/** The cap an each-key default budget in this window must stay under, if any. */
export function keyBudgetCeiling(policy: EffectivePolicy, window: BudgetWindow): number | null {
  return policy.keyBudgetMax.find((cap) => cap.value.window === window)?.value.limitNanoUsd ?? null;
}

/**
 * Where `child` would loosen what `parent` (the layers above it) allows, as
 * the paths a caller must fix. Empty means the child only tightens.
 */
export function wideningPaths(child: PolicyLayer, parent: EffectivePolicy, at: string): readonly string[] {
  const paths: string[] = [];
  const providers = parent.providers.value;
  if (child.providers !== undefined && providers !== 'all') {
    child.providers.forEach((provider, index) => {
      if (!providers.includes(provider)) paths.push(`${at}.providers[${index}]`);
    });
  }
  const models = parent.models.value;
  if (child.models !== undefined && models !== 'all') {
    child.models.forEach((model, index) => {
      if (!models.includes(model)) paths.push(`${at}.models[${index}]`);
    });
  }
  const ceiling = (value: number | undefined, bound: number | null, path: string) => {
    if (value !== undefined && bound !== null && value > bound) paths.push(`${at}.${path}`);
  };
  ceiling(child.maxKeyLifetimeDays, parent.maxKeyLifetimeDays.value, 'maxKeyLifetimeDays');
  ceiling(child.keyRpmMax, parent.keyRpmMax.value, 'keyRpmMax');
  if (child.keyBudgetMax !== undefined) ceiling(child.keyBudgetMax.limitNanoUsd, keyBudgetCeiling(parent, child.keyBudgetMax.window), 'keyBudgetMax.limit');
  return paths;
}

/** 400 `policy_widens_parent`, naming every path that loosens what is above it. */
export function assertTightensOnly(child: PolicyLayer, parent: EffectivePolicy, at: string): void {
  const paths = wideningPaths(child, parent, at);
  if (paths.length === 0) return;
  throw new AccessApiError('policy_widens_parent', `${paths.join(', ')} would allow more than the layer above it; a lower layer may only tighten`, { param: paths[0]!, extra: { paths } });
}

function sourcedView<T>(field: Sourced<T>, show: (value: T) => AccessJson): AccessJson {
  return { value: show(field.value), source: field.source };
}

/** The effective policy as responses show it, each value with its provenance. */
export function effectivePolicyView(policy: EffectivePolicy): Record<string, AccessJson> {
  return {
    models: sourcedView(policy.models, (value) => (value === 'all' ? 'all' : [...value])),
    providers: sourcedView(policy.providers, (value) => (value === 'all' ? 'all' : [...value])),
    maxKeyLifetimeDays: sourcedView(policy.maxKeyLifetimeDays, (value) => value),
    keyRpmMax: sourcedView(policy.keyRpmMax, (value) => value),
    keyBudgetMax: policy.keyBudgetMax.map((cap) => ({ value: { window: cap.value.window, limit: moneyText(cap.value.limitNanoUsd) }, source: cap.source })),
  };
}

/**
 * Whether the annotated example is a faithful excerpt of a catalogue file:
 * every value it shows is the value the catalogue holds at the same place.
 *
 * - A list of records may show only some records, matched by their id field,
 *   but never none when the catalogue has some. Each record shown is whole.
 * - A list of plain values is shown whole, except the few long id lists named
 *   in EXCERPTED_PLAIN_LISTS, which may show an ordered selection.
 * - A section's own seal is exempt, because the example seals its excerpt.
 * - The operator-authored ModelGroups the example uses to explain operator
 *   authoring are not in a reviewed catalogue. They are exempt only in
 *   ModelGroup lists, by modelGroupId. The strategies they reference are
 *   exempt only in the compiled closure, by modelGroupStrategyId, when the
 *   catalogue's closure lacks them. A separate test compiles the
 *   illustration and compares everything these exemptions skip.
 */

const ID_KEYS = [
  'groupId', 'deploymentId', 'endpointId', 'modelGroupId', 'modelGroupStrategyId', 'modelId', 'providerApiId', 'providerTenantId',
  'providerId', 'parameterDomainId', 'behaviorContractId', 'projectionContractId', 'routingStrategyId', 'adapterId', 'policyId',
  'fidelityPolicyId', 'degradationId', 'operationId', 'variantId', 'parameterId', 'clientDialectId', 'capabilityId',
  'recordId', 'id',
] as const;

const EXCERPTED_PLAIN_LISTS = [
  /^compiled\.closure\.(?:behaviorContractIds|parameterDomainIds)$/u,
  /\.providerTenants\[[^\]]+\]\.enabledEndpointIds$/u,
];

/** Operator-authored ModelGroups in the example's tenant authoring, and the compiled form they produce. */
export const OPERATOR_ILLUSTRATION_MODEL_GROUP_IDS: readonly string[] = ['openai-fast', 'ordered-openai-then-anthropic', 'operator-ordered'];

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const idOf = (value: Json): readonly [string, string] | undefined => {
  if (!isRecord(value)) return undefined;
  const key = ID_KEYS.find((candidate) => typeof value[candidate] === 'string');
  return key === undefined ? undefined : [key, value[key] as string];
};

const isOrderedSelection = (shown: readonly Json[], actual: readonly Json[]): boolean => {
  let next = 0;
  for (const entry of shown) {
    while (next < actual.length && actual[next] !== entry) next += 1;
    if (next === actual.length) return false;
    next += 1;
  }
  return shown.length > 0;
};

/** What the operator illustration adds to the example, which the fidelity check skips. */
export interface IllustrationExemptions {
  readonly modelGroups: ReadonlySet<string>;
  /** Strategies the illustration brings into the compiled closure, operator-defined ones included. */
  readonly closureStrategies: ReadonlySet<string>;
}

const MODEL_GROUP_PATHS = new Set(['compiled.modelGroups', 'authoring.tenantConfiguration.modelGroups']);
const CLOSURE_STRATEGY_PATH = 'compiled.closure.modelGroupStrategies';

/** Only the exact lists and id fields the illustration's records live in. */
const exempted = (exempt: IllustrationExemptions, path: string, [field, value]: readonly [string, string]): boolean =>
  (MODEL_GROUP_PATHS.has(path) && field === 'modelGroupId' && exempt.modelGroups.has(value))
  || (path === CLOSURE_STRATEGY_PATH && field === 'modelGroupStrategyId' && exempt.closureStrategies.has(value));

interface Context {
  readonly exempt: IllustrationExemptions;
  readonly out: string[];
  /** Called with each value the example shows that differs from the catalogue's at the same place. */
  readonly differs?: ((shown: Json, actual: Json) => void) | undefined;
}

function mismatches(shown: Json, actual: Json | undefined, path: string, context: Context): void {
  const { out } = context;
  if (actual === undefined) {
    out.push(`${path}: not in the catalogue`);
    return;
  }
  if (Array.isArray(shown)) {
    if (!Array.isArray(actual)) {
      out.push(`${path}: shows a list, the catalogue holds ${JSON.stringify(actual).slice(0, 80)}`);
      return;
    }
    const recordList = shown.some(isRecord) || actual.some(isRecord);
    if (!recordList) {
      const excerpted = EXCERPTED_PLAIN_LISTS.some((pattern) => pattern.test(path));
      if (excerpted ? !isOrderedSelection(shown, actual) : JSON.stringify(shown) !== JSON.stringify(actual)) {
        out.push(`${path}: shows ${JSON.stringify(shown).slice(0, 120)}, the catalogue holds ${JSON.stringify(actual).slice(0, 120)}`);
      }
      return;
    }
    if (shown.length === 0 && actual.length > 0) out.push(`${path}: shows no records, the catalogue holds ${actual.length}`);
    shown.forEach((entry, index) => {
      const id = idOf(entry);
      if (id !== undefined && exempted(context.exempt, path, id)) return;
      const label = id === undefined ? `${path}[${index}]` : `${path}[${id[0]}=${id[1]}]`;
      if (id !== undefined) {
        const match = actual.find((candidate) => idOf(candidate)?.[0] === id[0] && idOf(candidate)?.[1] === id[1]);
        mismatches(entry, match, label, context);
        return;
      }
      const faithful = actual.some((candidate) => {
        const found: string[] = [];
        mismatches(entry, candidate, label, { ...context, out: found, differs: undefined });
        return found.length === 0;
      });
      if (!faithful) out.push(`${label}: no catalogue record matches it`);
    });
    return;
  }
  if (isRecord(shown)) {
    if (!isRecord(actual)) {
      out.push(`${path}: shows a record, the catalogue holds ${JSON.stringify(actual).slice(0, 80)}`);
      return;
    }
    const missing = Object.keys(actual).filter((key) => !Object.hasOwn(shown, key));
    if (missing.length > 0) out.push(`${path}: omits ${missing.join(', ')}`);
    for (const key of Object.keys(shown)) mismatches(shown[key]!, actual[key], `${path}.${key}`, context);
    return;
  }
  if (shown !== actual) {
    context.differs?.(shown, actual);
    out.push(`${path}: shows ${JSON.stringify(shown)}, the catalogue holds ${JSON.stringify(actual)}`);
  }
}

const at = (file: unknown, section: string) =>
  section.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], file) as Json | undefined;

type StrategyRef = { readonly modelGroupStrategyId: string };

export function illustrationExemptions(example: unknown, catalogue: unknown): IllustrationExemptions {
  // A reviewed strategy is stored by reference, an operator-defined one inline.
  const compiledModelGroups = (at(example, 'compiled.modelGroups') ?? []) as readonly { modelGroupId: string; modelGroupStrategyRef?: StrategyRef; modelGroupStrategy?: StrategyRef }[];
  const modelGroups = new Set<string>(OPERATOR_ILLUSTRATION_MODEL_GROUP_IDS);
  const closed = new Set(((at(catalogue, 'compiled.closure.modelGroupStrategies') ?? []) as readonly StrategyRef[]).map(({ modelGroupStrategyId }) => modelGroupStrategyId));
  const closureStrategies = new Set<string>();
  for (const group of compiledModelGroups) {
    const strategyId = (group.modelGroupStrategyRef ?? group.modelGroupStrategy)?.modelGroupStrategyId;
    if (!modelGroups.has(group.modelGroupId) || strategyId === undefined) continue;
    if (!closed.has(strategyId)) closureStrategies.add(strategyId);
  }
  return { modelGroups, closureStrategies };
}

/** Every place the annotated example's sections disagree with the catalogue file; empty when it is a faithful excerpt. */
export function exampleValueMismatches(example: unknown, catalogue: unknown, sections: readonly string[], differs?: Context['differs']): string[] {
  const exempt = illustrationExemptions(example, catalogue);
  const out: string[] = [];
  for (const section of sections) {
    const shown = at(example, section);
    const actual = at(catalogue, section);
    if (!isRecord(shown) || !isRecord(actual)) {
      out.push(`${section}: missing from the example or the catalogue`);
      continue;
    }
    const { revision: _shownRevision, contentDigest: _shownDigest, ...shownBody } = shown;
    const { revision: _actualRevision, contentDigest: _actualDigest, ...actualBody } = actual;
    // Operator ModelGroup strategies exist only in tenant authoring the operator writes.
    const body = section === 'authoring.tenantConfiguration'
      ? Object.fromEntries(Object.entries(shownBody).filter(([key]) => key !== 'modelGroupStrategies'))
      : shownBody;
    mismatches(body, actualBody, section, { exempt, out, differs });
  }
  return out;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/u;

/**
 * Each digest the annotated example shows where the catalogue file holds
 * another at the same place, as old digest to new: the citations to bring up
 * to date when the catalogue is regenerated, before the example is resealed.
 * A section's own seal is not among them, since the example seals its own
 * excerpt. Throws when one old digest would become two different ones.
 */
export function exampleDigestCitations(example: unknown, catalogue: unknown, sections: readonly string[]): ReadonlyMap<string, string> {
  const citations = new Map<string, string>();
  exampleValueMismatches(example, catalogue, sections, (shown, actual) => {
    if (typeof shown !== 'string' || typeof actual !== 'string' || !DIGEST.test(shown) || !DIGEST.test(actual)) return;
    const cited = citations.get(shown);
    if (cited !== undefined && cited !== actual) throw new Error(`the annotated example shows ${shown} where the catalogue holds ${cited} and ${actual}`);
    citations.set(shown, actual);
  });
  return citations;
}

import { canonicalJson, canonicalJsonOfMembers, contentDigestOfCanonicalJson, indexModelMetadata, type JsonValue, type CompiledOperationContract } from '@tokedex/provider-configuration';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { consumedPriceFields, memberIntelligenceInputs, memberTaskMetricInputs } from '@tokedex/provider-configuration/strategy';
import { capabilityObligations, intentForDialect, intents, parameterCellRequest, toolControlScenarios, type CellFidelity, type Intent } from './capability-obligations.ts';
import { memberProofGroup } from '../../integration/endpoint/targets/member-proof-authority.ts';
import { cellAuthority, composedGroup } from './cell-authority.ts';
export { domainValues, intents, type Intent } from './capability-obligations.ts';

type ObjectValue = { [key: string]: JsonValue };

const compareId = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
const canonical = (value: unknown): string => canonicalJson(json(value));
const canonicalMembers = (value: ObjectValue): Record<string, string> => Object.fromEntries(Object.entries(value).map(([key, member]) => [key, canonicalJson(member)]));
const sets = new Set(['effectiveBehaviorBindings', 'parameterBindings', 'parameterRequirements', 'behaviorCeiling', 'behaviorContractDefinitions', 'parameterDomainDefinitions', 'values', 'requiredBehaviorContractIds', 'capabilities', 'deploymentIds']);
function canonicalSort<T>(values: T[]): T[] {
  return values.map((value) => ({ value, key: canonical(value) }))
    .sort((a, b) => compareId(a.key, b.key)).map(({ value }) => value);
}
function normalize(value: JsonValue, field = ''): JsonValue {
  if (Array.isArray(value)) {
    const result = value.map((entry) => normalize(entry));
    return sets.has(field) ? canonicalSort(result) : result;
  }
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalize(entry, key)]));
  return value;
}

export interface Target {
  scope: 'deployment' | 'group' | 'modelGroup';
  id: string;
  dialect: string;
  operation?: string;
  publicId?: string;
}

/** A basic proof sends only what its member's public Group admits. */
export function memberBasicParameters<T>(compiled: CatalogueRuntime['compiled'], target: Target, kind: string, parameters: T): T | Record<string, never> {
  const group = target.scope === 'deployment' && kind === 'basic-response' ? memberProofGroup(compiled, target.id, target.dialect) : undefined;
  return group && !group.capabilities.includes('reasoning.control') ? {} : parameters;
}

export interface Cell {
  selector: string;
  target: Target;
  kind: string;
  parameters: ObjectValue;
  fidelity?: CellFidelity['fidelity'];
  expectedLoss?: string;
  mapping: 'mapped-plan-only' | 'gap';
  key: string;
  dependencies: JsonValue;
  resolved: boolean;
}
export interface Inventory {
  schema: 'offline-cell-plan.v1';
  cells: Cell[];
  gaps: { target: JsonValue; reason: string }[];
  complete: false;
  executable: false;
  implementationIdentity: 'UNKNOWN';
}

// A single-entry cohort keyed on the authority's actual JSON, never on its
// advertised digests, which do not detect a mutated test or runtime authority.
// Callers read the runtime afresh, so equal bytes, not the same object, hit.
type CachedInventory = { bytes: string; plan: Inventory };
let cached: CachedInventory | undefined;
let cachedMembers: CachedInventory | undefined;
// Cells share their Group's closure, so a value can be reached again once
// frozen. Nothing in a plan is frozen except by this function, which freezes a
// value's children before the value: a frozen value's children are frozen.
function freezePlan(value: unknown): void {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezePlan);
    Object.freeze(value);
  }
}
/** Input is hydrated authority from the maintained catalogue reader, not authoring data. */
export function inventory(runtime: CatalogueRuntime, definitions: Readonly<Record<string, Intent>> = intents, nativeOperation?: (target: Target, operation: CompiledOperationContract) => void): Inventory {
  return plannedInventory(runtime, definitions, nativeOperation, false);
}
/** Historical receipts prove native members, without constructing unrelated aggregate cells. */
export function memberInventory(runtime: CatalogueRuntime, definitions: Readonly<Record<string, Intent>> = intents, nativeOperation?: (target: Target, operation: CompiledOperationContract) => void): Inventory {
  return plannedInventory(runtime, definitions, nativeOperation, true);
}
function plannedInventory(runtime: CatalogueRuntime, definitions: Readonly<Record<string, Intent>>, nativeOperation: ((target: Target, operation: CompiledOperationContract) => void) | undefined, membersOnly: boolean): Inventory {
  const bytes = JSON.stringify([runtime, definitions]);
  const cohort = membersOnly ? cachedMembers : cached;
  if (cohort?.bytes === bytes) {
    const plan = cohort.plan;
    for (const deployment of runtime.compiled.deployments) {
      if (!deployment.enabled) continue;
      for (const operation of deployment.operations) nativeOperation?.({ scope: 'deployment', id: deployment.deploymentId, operation: operation.operationId, dialect: operation.providerDialectId }, operation);
    }
    return plan;
  }
  // buildInventory detaches every cell and gap from caller-owned data, so freezing reaches only the plan's own values.
  const plan = buildInventory(runtime, definitions, nativeOperation, membersOnly);
  freezePlan(plan);
  const next = { bytes, plan };
  if (membersOnly) cachedMembers = next;
  else cached = next;
  return plan;
}
const upstreamKey = (value: ObjectValue) => JSON.stringify([value.providerApiId, value.upstreamModelId]);
/** The upstreams of the deployments in an authority closure. */
function upstreamsIn(value: JsonValue, found = new Set<string>()): Set<string> {
  if (value === null || typeof value !== 'object') return found;
  const entries = Object.values(value);
  const entry = value as ObjectValue;
  if (typeof entry.deploymentId === 'string' && typeof entry.providerApiId === 'string' && typeof entry.upstreamModelId === 'string') found.add(upstreamKey(entry));
  entries.forEach((child) => upstreamsIn(child, found));
  return found;
}
/** A shared domain's other upstreams do not change what this closure proves. */
function ownScope(definition: JsonValue, owners: Set<string>): JsonValue {
  const scope = (definition as ObjectValue).bindingScope as ObjectValue | undefined;
  if (scope?.kind !== 'upstreams') return definition;
  const upstreams = (scope.upstreams as ObjectValue[]).filter((upstream) => owners.has(upstreamKey(upstream)));
  return { ...(definition as ObjectValue), bindingScope: { ...scope, upstreams } };
}
function usableIntent(intent: Intent | undefined): boolean {
  return !!intent && intent.request.trim().length > 0 && intent.assertions.length > 0
    && intent.assertions.every((assertion) => assertion.trim().length > 0) && intent.calls > 0;
}
function buildInventory(runtime: CatalogueRuntime, definitions: Readonly<Record<string, Intent>>, nativeOperation: ((target: Target, operation: CompiledOperationContract) => void) | undefined, membersOnly: boolean): Inventory {
  const { compiled: c, registries } = runtime;
  const metadata = runtime.modelMetadata ? indexModelMetadata(runtime.modelMetadata) : undefined;
  const cells: Cell[] = [];
  const gaps: Inventory['gaps'] = [];
  const gap = (target: unknown, reason: string): void => { gaps.push({ target: json(target), reason }); };
  const obligations = capabilityObligations(runtime, definitions);
  const { contracts, domains } = obligations;
  function resolve(value: JsonValue): { registry: ObjectValue; resolved: boolean; gaps: Inventory['gaps'] } {
    const registry: ObjectValue = {};
    let resolved = true;
    const found: Inventory['gaps'] = [];
    const unresolved = (path: string, reason: string): void => { resolved = false; found.push({ target: path, reason }); };
    const visiting = new Set<string>();
    const owners = upstreamsIn(value);
    function visit(value: JsonValue): void {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (value === null || typeof value !== 'object') return;
      for (const [field, entry] of Object.entries(value)) {
        const ids = field === 'behaviorContractId' || field === 'parameterDomainId' ? [entry] : field === 'requiredBehaviorContractIds' && Array.isArray(entry) ? entry : [];
        for (const id of ids) {
          const path = `${field === 'parameterDomainId' ? 'domain' : 'behavior'}/${String(id)}`;
          if (visiting.has(path)) { unresolved(path, 'Dependency cycle'); continue; }
          if (Object.hasOwn(registry, path)) continue;
          const definition = field === 'parameterDomainId' ? domains.get(String(id)) : contracts.get(String(id));
          if (!definition) { registry[path] = null; unresolved(path, 'Unresolved registry dependency'); continue; }
          registry[path] = ownScope(json(definition), owners);
          visiting.add(path);
          const body = { ...json(definition) as ObjectValue };
          delete body.behaviorContractId; delete body.parameterDomainId;
          visit(body);
          visiting.delete(path);
        }
        if (field !== 'behaviorContractId' && field !== 'parameterDomainId') visit(entry);
      }
    }
    visit(value);
    return { registry, resolved, gaps: found };
  }
  // The closure members a cell takes from its authority, with the canonical JSON of each.
  type CellAuthority = { closure: { authority: JsonValue; registry: JsonValue }; closureJson: Record<string, string>; resolved: boolean; gaps: Inventory['gaps'] };
  function normalizedAuthority(target: Target, kind: string, parameters: ObjectValue, dependencies: unknown, fidelity?: CellFidelity): CellAuthority {
    const scoped = cellAuthority(runtime, obligations, target, kind, parameters, dependencies, fidelity);
    const registry = resolve(scoped.input);
    const closure = { authority: normalize(scoped.input, 'authority'), registry: normalize(registry.registry, 'registry') };
    return { closure, closureJson: canonicalMembers(closure), resolved: registry.resolved && scoped.resolved, gaps: registry.gaps };
  }
  // cellAuthority keeps an aggregate cell's whole closure, whatever its kind, so
  // every cell of one Group or ModelGroup resolves, normalizes and canonicalizes
  // the same value: do it once and share it, keyed on the one dependencies object
  // its cells pass. The gaps found resolving it are repeated for each cell.
  const aggregateAuthorities = new WeakMap<object, CellAuthority>();
  function authorityOf(target: Target, kind: string, parameters: ObjectValue, dependencies: unknown, fidelity?: CellFidelity): CellAuthority {
    if (target.scope === 'deployment' || dependencies === null || typeof dependencies !== 'object') return normalizedAuthority(target, kind, parameters, dependencies, fidelity);
    let shared = aggregateAuthorities.get(dependencies);
    if (shared === undefined) {
      shared = normalizedAuthority(target, kind, parameters, dependencies, fidelity);
      aggregateAuthorities.set(dependencies, shared);
    }
    return shared;
  }
  function add(target: Target, kind: string, parameters: ObjectValue, dependencies: unknown, mapped = false, graphResolved = true, fidelity?: CellFidelity): void {
    const authority = authorityOf(target, kind, parameters, dependencies, fidelity);
    gaps.push(...authority.gaps);
    const resolved = authority.resolved && graphResolved;
    const intent = intentForDialect(definitions[kind], target.dialect);
    const usable = mapped && resolved && usableIntent(intent);
    const requiredIntents: Record<string, Intent> = {};
    function includeIntent(id: string): void {
      const relevant = intentForDialect(definitions[id], target.dialect);
      if (Object.hasOwn(requiredIntents, id) || !relevant) return;
      requiredIntents[id] = relevant;
      contracts.get(id)?.requiredBehaviorContractIds.forEach(includeIntent);
    }
    if (usable) includeIntent(kind);
    const own = { resolved, mapped: usable, intent: usable ? normalize(json({ definitions: requiredIntents, parameterAssignments: parameters }), 'intent') : null, revision: 'marginal-obligations.v1', implementationIdentity: 'UNKNOWN' };
    const closure: JsonValue = { ...authority.closure, ...own };
    const selector = canonical({ target, kind, parameters, ...fidelity });
    // The content digest of { selector, closure }. Its canonical JSON is composed
    // from the members', so an aggregate's authority and registry are encoded once
    // for all of its cells rather than once in each.
    const key = contentDigestOfCanonicalJson('offline-cell-validity.v3', canonicalJsonOfMembers({
      selector: canonicalJson(selector),
      closure: canonicalJsonOfMembers({ ...authority.closureJson, ...canonicalMembers(own) }),
    }));
    // The closure is built here; only the cell's own fields can still refer to caller-owned data.
    const detached = json({ selector, target, kind, parameters, ...fidelity, resolved, mapping: usable ? 'mapped-plan-only' : 'gap', key }) as unknown as Omit<Cell, 'dependencies'>;
    cells.push({ ...detached, dependencies: closure });
    if (!usable) gap({ target, kind, parameters }, 'Unmapped obligation; no executable plan or evidence claim');
  }
  /** A Group's cells name no slice, so an obligation two slices share is planned once. */
  function enumerateGroup(group: CatalogueRuntime['compiled']['deploymentGroups'][number], emit: (target: Target, kind: string, parameters: ObjectValue, mapped: boolean) => void, report: typeof gap): void {
    const planned = new Set<string>();
    for (const slice of group.operations) {
      const target: Target = { scope: 'group', id: group.groupId, publicId: group.publicModelId, operation: slice.operationId, dialect: group.clientDialectId };
      obligations.enumerate(target, slice, (kind, parameters, mapped) => {
        const obligation = canonical({ target, kind, parameters });
        if (planned.has(obligation)) return;
        planned.add(obligation);
        emit(target, kind, parameters, mapped);
      }, report);
    }
  }
  function behaviors(target: Target, operation: Pick<CompiledOperationContract, 'effectiveBehaviorBindings' | 'fidelityAdmission'>, dependencies: unknown, native = false, graphResolved = true, accepts: (intent: Intent | undefined) => boolean = () => false): void {
    obligations.enumerate(target, operation, (kind, parameters, mapped) => {
      const maintained = kind === 'behavior.openai.chat-completions.reasoning.v1' || toolControlScenarios.some((entry) => entry.kind === kind);
      if (native && maintained && Object.keys(parameters).length) {
        const route = memberProofGroup(c, target.id, target.dialect);
        const fidelities = obligations.executableFidelities(target, operation as CompiledOperationContract, route, kind, parameters);
        if (mapped && fidelities.length) {
          for (const fidelity of fidelities) add(target, kind, parameters, { member: dependencies, request: parameterCellRequest(kind, route!.publicModelId, parameters) }, mapped, graphResolved, fidelity);
          return;
        }
        // Retain the existing generic reasoning plans when no public capture
        // route exists.
        if (toolControlScenarios.some((entry) => entry.kind === kind)) mapped = false;
      }
      add(target, kind, memberBasicParameters(c, target, kind, parameters), dependencies, mapped, graphResolved);
    }, gap, native, accepts);
  }
  const deployments = new Map<string, JsonValue>();
  const deploymentResolved = new Map<string, boolean>();
  for (const deployment of c.deployments) {
    if (!deployment.enabled) continue;
    // Native Batch documentation is outside the synchronous operations proved here.
    const { variants: _variants, nativeBatch: _nativeBatch, nativeBatchTransport: _batchTransport, operations, credentialResolverRef: _credentials, ...route } = deployment;
    const manifest = registries.adapter.manifests.find((entry) => entry.adapterId === deployment.adapterManifestRef.adapterId && entry.adapterVersion === deployment.adapterManifestRef.adapterVersion);
    const parts: JsonValue[] = [];
    let resolved = true;
    for (const operation of operations) {
      const adapterOperation = manifest?.operations.find((entry) => entry.operationId === operation.operationId);
      const dependencies = json({ route, operation, adapter: manifest ? { adapterId: manifest.adapterId, adapterVersion: manifest.adapterVersion, trustedImplementationId: manifest.trustedImplementationId, operation: adapterOperation ?? null } : null });
      const { gaps: registryGaps, ...registry } = resolve(dependencies);
      gaps.push(...registryGaps);
      const operationResolved = !!adapterOperation && registry.resolved;
      resolved = resolved && operationResolved;
      parts.push(json({ authority: dependencies, ...registry, resolved: operationResolved }));
      const target: Target = { scope: 'deployment', id: deployment.deploymentId, operation: operation.operationId, dialect: operation.providerDialectId };
      nativeOperation?.(target, operation);
      const reported = new Set<string>();
      const accepts = obligations.admission(operation, adapterOperation, (reason) => { if (!reported.has(reason)) { reported.add(reason); gap(target, reason); } });
      behaviors(target, operation, dependencies, true, operationResolved, accepts);
      if (!adapterOperation) gap(target, 'Adapter operation unresolved');
      obligations.image(target, operation, (kind, parameters, mapped) => add(target, kind, parameters, dependencies, mapped, operationResolved), gap);
    }
    deployments.set(deployment.deploymentId, json(parts));
    deploymentResolved.set(deployment.deploymentId, resolved);
  }
  if (membersOnly) {
    // Aggregate authority is irrelevant to member receipts, but duplicate
    // selectors still make the source plan invalid. Enumerate only their names.
    const selectors = new Set(cells.map((cell) => cell.selector));
    const remember = (target: Target, kind: string, parameters: ObjectValue): void => {
      const selector = canonical({ target, kind, parameters });
      if (selectors.has(selector)) throw new Error('Duplicate selector');
      selectors.add(selector);
    };
    for (const group of c.deploymentGroups) {
      if (!group.enabled) continue;
      enumerateGroup(group, (target, kind, parameters) => remember(target, kind, parameters), () => {});
    }
    for (const group of c.modelGroups ?? []) {
      if (!group.enabled) continue;
      for (const dialect of group.clientDialects) {
        const target: Target = { scope: 'modelGroup', id: group.modelGroupId, publicId: group.publicModelId, dialect: dialect.clientDialectId };
        for (const kind of ['routing-aggregation', ...dialect.capabilities.map((capability) => `capability/${capability}`)]) remember(target, kind, {});
      }
    }
    return finish();
  }
  function groupClosure(id: string, visiting = new Set<string>()): { value: JsonValue; resolved: boolean } {
    const group = c.deploymentGroups.find((entry) => entry.groupId === id && entry.enabled);
    if (!group || visiting.has(id)) { gap(id, 'Fallback group missing, disabled or cyclic'); return { value: json({ id, unresolved: true }), resolved: false }; }
    const { discovery: _discovery, ...authority } = composedGroup(group);
    const members = [...group.deploymentIds].sort(compareId).map((id) => ({ id, closure: deployments.get(id) ?? null }));
    const fallbacks = group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds).map((ref) => groupClosure(ref, new Set([...visiting, id])));
    const resolved = members.every((member) => deploymentResolved.get(member.id)) && fallbacks.every((entry) => entry.resolved);
    if (!resolved) gap(id, 'Unresolved group member or fallback closure');
    return { value: json({ group: authority, members, fallbacks }), resolved };
  }
  const groups = new Map<string, ReturnType<typeof groupClosure>>();
  for (const group of c.deploymentGroups) {
    if (!group.enabled) continue;
    const closure = groupClosure(group.groupId);
    groups.set(group.groupId, closure);
    enumerateGroup(group, (target, kind, parameters, mapped) => add(target, kind, parameters, closure.value, mapped, closure.resolved), gap);
    const target: Target = { scope: 'group', id: group.groupId, publicId: group.publicModelId, operation: [...new Set(group.operations.map((slice) => slice.operationId))].join('+'), dialect: group.clientDialectId };
    for (const capability of group.capabilities) if (!group.operations.some((slice) => slice.effectiveBehaviorBindings.some((binding) => contracts.get(binding.behaviorContractId)?.capabilityId === capability))) gap({ target, capability }, 'Advertised capability lacks effective behavior mapping');
  }
  for (const group of c.modelGroups ?? []) {
    if (!group.enabled) continue;
    const { discovery: _discovery, ...authority } = group;
    const members = [...new Set(group.clientDialects.flatMap((dialect) => dialect.candidates.map((entry) => entry.groupId)))].sort(compareId).map((id) => ({ id, closure: groups.get(id) ?? null }));
    const groupIds = new Set(group.models.flatMap((model) => model.deploymentGroups.map((entry) => entry.groupId)));
    const deploymentIds = new Set(c.deploymentGroups.filter((entry) => groupIds.has(entry.groupId)).flatMap((entry) => entry.deploymentIds));
    const endpointIds = new Set(c.deployments.filter((deployment) => deploymentIds.has(deployment.deploymentId)).map((deployment) => deployment.endpointId));
    const facts = group.modelGroupStrategy.facts;
    for (const fact of Object.keys(facts) as (keyof typeof facts)[]) {
      switch (fact) {
        case 'price': case 'intelligence': case 'cost-per-task': case 'time-per-task': break;
        default: {
          const unknown: never = fact;
          gap(group.modelGroupId, `Unmapped routing fact: ${String(unknown)}`);
        }
      }
    }
    const routingMetadata = {
      ...(facts.price ? { prices: runtime.modelMetadata?.endpoints.filter((endpoint) => endpointIds.has(endpoint.endpointId)).map((endpoint) => ({ endpointId: endpoint.endpointId, prices: Object.fromEntries(consumedPriceFields.map((field) => [field, endpoint.prices[field]])) })).sort((a, b) => compareId(a.endpointId, b.endpointId)) ?? null } : {}),
      ...(facts.intelligence ? { models: group.models.map((model) => ({ modelId: model.modelId, intelligence: model.rankingVariantId !== undefined || group.strategySource !== 'reviewed' ? memberIntelligenceInputs(model, metadata)
        // An unpinned member ranks at whichever variant the request's effort selects, by the
        // effort and reasoning metadata measured it at, so it reads all three facts of each.
        : Object.fromEntries((metadata?.variants(model.modelId) ?? []).map(({ variantId, intelligenceIndex, effort, reasoning }) => [variantId, { intelligenceIndex, effort, reasoning }])) })).sort((a, b) => compareId(a.modelId, b.modelId)) } : {}),
      // Cost and time per task read only the pinned variant, so an unpinned member's gap is the input.
      ...(facts['cost-per-task'] ? { costPerTask: group.models.map((model) => ({ modelId: model.modelId, costPerTask: memberTaskMetricInputs('cost-per-task', model, metadata) })).sort((a, b) => compareId(a.modelId, b.modelId)) } : {}),
      ...(facts['time-per-task'] ? { timePerTask: group.models.map((model) => ({ modelId: model.modelId, timePerTask: memberTaskMetricInputs('time-per-task', model, metadata) })).sort((a, b) => compareId(a.modelId, b.modelId)) } : {}),
    };
    const dependencies = { group: authority, members, routingMetadata };
    for (const dialect of group.clientDialects) {
      const target: Target = { scope: 'modelGroup', id: group.modelGroupId, publicId: group.publicModelId, dialect: dialect.clientDialectId };
      for (const kind of ['routing-aggregation', ...dialect.capabilities.map((capability) => `capability/${capability}`)]) add(target, kind, {}, dependencies, false, members.every((member) => member.closure?.resolved));
    }
  }
  return finish();

  function finish(): Inventory {
    gap('global', 'Implementation and host identities unknown; no evidence reuse certified. Groups have unknown required environments. Unlisted dialect mappings unsupported, not provider-unsupported. Cost authorization absent.');
    cells.sort((a, b) => compareId(a.selector, b.selector));
    if (new Set(cells.map((cell) => cell.selector)).size !== cells.length) throw new Error('Duplicate selector');
    return { schema: 'offline-cell-plan.v1', cells, gaps: canonicalSort(gaps), complete: false, executable: false, implementationIdentity: 'UNKNOWN' };
  }
}

/** Typed native-operation metadata kept outside serialized cells and validity hashes. */
export function inventoryWithNativeOperations(runtime: CatalogueRuntime) {
  const operations = new Map<string, string>();
  const plan = inventory(runtime, intents, (target, operation) => {
    operations.set(canonical(target), operation.nativeOperationId);
  });
  const nativeOperations = new Map(plan.cells.filter((cell) => cell.target.scope === 'deployment').map((cell) => [cell.selector, operations.get(canonical(cell.target))!]));
  return { plan, nativeOperations };
}

function changedPaths(a: JsonValue, b: JsonValue, path = '$'): string[] {
  if (canonical(a) === canonical(b)) return [];
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return [path];
  const left = a as ObjectValue, right = b as ObjectValue;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(compareId).flatMap((key) => !Object.hasOwn(left, key) || !Object.hasOwn(right, key) ? [`${path}.${key}`] : changedPaths(left[key]!, right[key]!, `${path}.${key}`));
}
interface Difference { selector: string; oldKey: string | null; newKey: string | null; reasonPaths: string[] }
export function compare(before: Inventory, after: Inventory) {
  const old = new Map(before.cells.map((cell) => [cell.selector, cell]));
  const next = new Map(after.cells.map((cell) => [cell.selector, cell]));
  const partitions: Record<'added' | 'removed' | 'invalidated' | 'unchanged', Difference[]> = { added: [], removed: [], invalidated: [], unchanged: [] };
  for (const selector of [...new Set([...old.keys(), ...next.keys()])].sort(compareId)) {
    const a = old.get(selector), b = next.get(selector);
    const status = !a ? 'added' : !b ? 'removed' : a.key === b.key ? 'unchanged' : 'invalidated';
    partitions[status].push({ selector, oldKey: a?.key ?? null, newKey: b?.key ?? null, reasonPaths: !a ? ['$added'] : !b ? ['$removed-or-disabled'] : changedPaths(a.dependencies, b.dependencies) });
  }
  const selected = new Set([...partitions.added, ...partitions.invalidated].map((entry) => entry.selector));
  return { partitions, counts: Object.fromEntries(Object.entries(partitions).map(([key, entries]) => [key, entries.length])), coldStart: after.cells.filter((cell) => cell.mapping === 'mapped-plan-only').map((cell) => cell.selector), conditionalReuse: after.cells.filter((cell) => cell.mapping === 'mapped-plan-only' && selected.has(cell.selector)).map((cell) => cell.selector), unchangedCandidates: partitions.unchanged.filter((entry) => next.get(entry.selector)?.resolved && next.get(entry.selector)?.mapping === 'mapped-plan-only').map((entry) => entry.selector), assumption: 'Conditional selection assumes base coverage, not passes. Unknown implementation identity blocks actual reuse. Mapped intents are not executable sealed plans or evidence.' };
}

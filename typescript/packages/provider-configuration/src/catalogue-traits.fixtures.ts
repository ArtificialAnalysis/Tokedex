import type { CatalogueContents } from './catalogue-file.js';
import type { CompiledDeployment, CompiledDeploymentGroup, CompiledModelGroup } from './schemas.js';
import type { MessagesNativeBlock } from './native-registry/anthropic-messages.js';
import { singleWireOperation } from './group-operations.js';

/**
 * Picks catalogue entries by what the catalogue says about them, never by id,
 * so a test asks for "a Group with named fallback" and keeps working when the
 * catalogue's models change.
 */

export interface GroupView {
  readonly group: CompiledDeploymentGroup;
  readonly deployments: readonly CompiledDeployment[];
}

export interface ModelGroupView {
  readonly modelGroup: CompiledModelGroup;
  /** Every Group a candidate names, across the ModelGroup's client dialects. */
  readonly candidates: readonly GroupView[];
}

export interface Trait<View> {
  readonly label: string;
  readonly test: (view: View, authority: CatalogueContents) => boolean;
}

type GroupTrait = Trait<GroupView>;
type MessagesWireField = keyof MessagesNativeBlock['messagesWire'];

const trait = <View>(label: string, test: Trait<View>['test']): Trait<View> => ({ label, test });

const bound = (view: GroupView, behaviorContractId: string) => singleWireOperation(view.group).effectiveBehaviorBindings
  .some((binding) => binding.behaviorContractId === behaviorContractId);

const pricedEndpoints = (authority: CatalogueContents) => new Set(
  (authority.modelMetadata?.endpoints ?? []).filter((endpoint) => endpoint.prices !== undefined).map((endpoint) => endpoint.endpointId),
);

export const traits = {
  imageInput: trait<GroupView>('image input', (view) => singleWireOperation(view.group).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.chat.image-input.v1' || binding.behaviorContractId === 'behavior.responses.image-input.v1')),
  textOnly: trait<GroupView>('text-only input', (view) => !singleWireOperation(view.group).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.chat.image-input.v1' || binding.behaviorContractId === 'behavior.responses.image-input.v1')),
  fileInput: trait<GroupView>('file input', (view) => bound(view, 'behavior.chat.file-input.v1') || bound(view, 'behavior.responses.file-input.v1')),
  not: (wanted: GroupTrait): GroupTrait => trait(`not ${wanted.label}`, (view, authority) => !wanted.test(view, authority)),
  binds: (behaviorContractId: string): GroupTrait => trait(`binds ${behaviorContractId}`, (view) => bound(view, behaviorContractId)),
  adaptiveThinking: trait<GroupView>('adaptive thinking', (view) => bound(view, 'behavior.anthropic.messages.adaptive-reasoning.v1')),
  manualThinking: trait<GroupView>('manual thinking budget', (view) => bound(view, 'behavior.anthropic.messages.reasoning.v1')),
  namedFallback: trait<GroupView>('named fallback', (view) => bound(view, 'behavior.anthropic.messages.named-fallback.v1')),
  served: trait<GroupView>('served', (view) => view.group.enabled && view.deployments.some((deployment) => deployment.enabled)),
  publicAddress: (publicModelId: string): GroupTrait => trait(`public address ${publicModelId}`, (view) => view.group.publicModelId === publicModelId),
  onClientDialect: (clientDialectId: string): GroupTrait => trait(`on client dialect ${clientDialectId}`, (view) => view.group.clientDialectId === clientDialectId),
  onProvider: (providerId: string): GroupTrait => trait(`on provider ${providerId}`, (view) => view.deployments.every((deployment) => deployment.providerId === providerId)),
  onProviderApi: (providerApiId: string): GroupTrait => trait(`on ProviderAPI ${providerApiId}`, (view) => view.deployments.every((deployment) => deployment.providerApiId === providerApiId)),
  priced: trait<GroupView>('priced', (view, authority) => {
    const priced = pricedEndpoints(authority);
    return view.deployments.every((deployment) => priced.has(deployment.endpointId));
  }),
  unpriced: trait<GroupView>('unpriced', (view, authority) => {
    const priced = pricedEndpoints(authority);
    return view.deployments.every((deployment) => !priced.has(deployment.endpointId));
  }),
  contextWindow: trait<GroupView>('a context window', (view) => view.deployments.every((deployment) => deployment.limits.contextWindowTokens !== undefined)),
  noContextWindow: trait<GroupView>('no context window', (view) => view.deployments.every((deployment) => deployment.limits.contextWindowTokens === undefined)),
  crossHost: trait<GroupView>('cross-host deployments', (view) => new Set(view.deployments.map((deployment) => deployment.providerId)).size > 1),
  messagesWire: (field: MessagesWireField, value: string): GroupTrait => trait(`Messages wire ${field} ${value}`,
    (view) => view.deployments.every((deployment) => (deployment.native as MessagesNativeBlock | undefined)?.messagesWire?.[field] === value)),
};

export const modelGroupTraits = {
  modelGroupStrategy: (modelGroupStrategyId: string): Trait<ModelGroupView> => trait(`strategy ${modelGroupStrategyId}`,
    (view) => view.modelGroup.modelGroupStrategy.modelGroupStrategyId === modelGroupStrategyId),
  everyCandidate: (wanted: GroupTrait): Trait<ModelGroupView> => trait(`every candidate ${wanted.label}`,
    (view, authority) => view.candidates.every((candidate) => wanted.test(candidate, authority))),
  someCandidate: (wanted: GroupTrait): Trait<ModelGroupView> => trait(`some candidate ${wanted.label}`,
    (view, authority) => view.candidates.some((candidate) => wanted.test(candidate, authority))),
};

function groupView(authority: CatalogueContents, group: CompiledDeploymentGroup): GroupView {
  const deployments = group.deploymentIds.map((deploymentId) => {
    const deployment = authority.compiled.deployments.find((candidate) => candidate.deploymentId === deploymentId);
    if (deployment === undefined) throw new Error(`Group ${group.groupId} names unknown deployment ${deploymentId}`);
    return deployment;
  });
  return { group, deployments };
}

function modelGroupView(authority: CatalogueContents, modelGroup: CompiledModelGroup): ModelGroupView {
  const candidates = modelGroup.clientDialects.flatMap((dialect) => dialect.candidates.map((candidate) => {
    const group = authority.compiled.deploymentGroups.find((entry) => entry.groupId === candidate.groupId);
    if (group === undefined) throw new Error(`ModelGroup ${modelGroup.modelGroupId} names unknown Group ${candidate.groupId}`);
    return groupView(authority, group);
  }));
  return { modelGroup, candidates };
}

export interface SelectOptions {
  /** Return `[]` instead of throwing; only for a test that asserts absence. */
  readonly allowEmpty?: boolean;
  /** Also consider disabled entries; by default only served ones are selected. */
  readonly includeInactive?: boolean;
}

const servedModelGroup = trait<ModelGroupView>('served', (view) => view.modelGroup.enabled);

function select<View>(
  kind: string,
  views: readonly View[],
  served: Trait<View>,
  authority: CatalogueContents,
  args: readonly (Trait<View> | SelectOptions)[],
): View[] {
  const wanted = args.filter((arg): arg is Trait<View> => 'test' in arg);
  const options: SelectOptions = Object.assign({}, ...args.filter((arg) => !('test' in arg)));
  const matching = views.filter((view) => wanted.every((entry) => entry.test(view, authority)));
  const found = options.includeInactive === true ? matching : matching.filter((view) => served.test(view, authority));
  if (found.length === 0 && options.allowEmpty !== true) {
    const describe = wanted.map((entry) => entry.label).join(', ') || 'no traits';
    const subject = matching.length > 0 ? `served ${kind}` : kind;
    throw new Error(`the catalogue has no ${subject} with: ${describe}`);
  }
  return found;
}

/**
 * Every served Group with all the wanted traits, in catalogue order. Throws
 * naming the traits when there is none, so a loop over the result cannot pass
 * vacuously; pass `{ allowEmpty: true }` to assert absence, and
 * `{ includeInactive: true }` to consider disabled Groups.
 */
export function selectGroups(authority: CatalogueContents, ...args: (GroupTrait | SelectOptions)[]): GroupView[] {
  const views = authority.compiled.deploymentGroups.map((group) => groupView(authority, group));
  return select('Group', views, traits.served, authority, args);
}

/** The first served Group with all the wanted traits; throws naming them when there is none. */
export function selectGroup(authority: CatalogueContents, ...args: (GroupTrait | SelectOptions)[]): GroupView {
  return selectGroups(authority, ...args, { allowEmpty: false })[0]!;
}

/** Every enabled ModelGroup with all the wanted traits, with the same options and refusal as `selectGroups`. */
export function selectModelGroups(authority: CatalogueContents, ...args: (Trait<ModelGroupView> | SelectOptions)[]): ModelGroupView[] {
  const views = (authority.compiled.modelGroups ?? []).map((modelGroup) => modelGroupView(authority, modelGroup));
  return select('ModelGroup', views, servedModelGroup, authority, args);
}

/** The first enabled ModelGroup with all the wanted traits; throws naming them when there is none. */
export function selectModelGroup(authority: CatalogueContents, ...args: (Trait<ModelGroupView> | SelectOptions)[]): ModelGroupView {
  return selectModelGroups(authority, ...args, { allowEmpty: false })[0]!;
}

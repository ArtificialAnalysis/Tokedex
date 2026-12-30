import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { compileProviderConfiguration, deriveGroupOperationFidelity, retiringLast, sealArtifact, validateCompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { validateCatalogueFile } from '@tokedex/provider-configuration/catalogue-file';
import { assertWireApprovals } from '@tokedex/provider-configuration/endpoint-native';
import { placeholderSlotValue } from '@tokedex/provider-configuration/tenant-slots';
import { validateCompiledAuthority } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import { companionReferences } from '@tokedex/core/provider-utils';
import { HANDOFF_REASONING } from './live-agent.mjs';

export const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
export const cataloguePath = new URL('../../typescript/catalogue/production/expected/compiled.v1.json', import.meta.url);
const authorities = new Map();
// Replay the authored order before the shipped retirement windows.
export const REPLAY_TIME_MS = Date.UTC(2026, 0, 2);

/** Independent singleton proofs retain exact dependencies; global workflows keep full authority. */
export function singletonQualificationAuthority(authority, cell, capabilityAuthority) {
  const aliases = new Set([cell.alias, cell.referenceAlias, cell.responsesAlias].filter(Boolean));
  const selected = authority.deploymentGroups.filter((group) => aliases.has(group.publicModelId));
  assert.ok(selected.length > 0, 'singleton cell must retain its public Group');
  for (const group of selected) {
    assert.deepEqual(group.deploymentIds, [cell.deploymentId], 'singleton cell cannot change deployment selection');
    assert.equal(group.routing.maxTotalNativeAttempts, 1, 'singleton scope cannot narrow retries');
    assert.equal(group.routing.maxRequestNativeAttempts ?? 1, 1, 'singleton scope cannot narrow a request budget');
    assert.equal(group.totalNativeAttemptCeiling, 1, 'singleton scope retains one native attempt');
    assert.deepEqual(group.routing.fallbackRules, [], 'base scope cannot narrow a fallback workflow');
    assert.equal(group.routing.whenUnavailableGroupId, undefined, 'singleton scope cannot narrow a provider route');
    assert.equal(group.routing.capabilityRoutes, undefined, 'base scope cannot narrow capability routing');
  }

  const retained = retainAuthorityClosure(authority, selected.map((group) => group.groupId), capabilityAuthority);
  assert.ok(retained.deployments.some((deployment) => deployment.deploymentId === cell.deploymentId));
  return retained;
}

/**
 * One pinned cell per provider of every Group several providers serve, on each
 * of the model's API formats: the Group's own address and API format, called
 * with a request pinned to that provider. The provider's deployment answers in
 * its own API, so a cell on another format crosses the translation too. A pin
 * names a provider, so a provider with two deployments in a Group has no pinned
 * cell there.
 */
export function pinnedCells(authority, cells) {
  const pinned = new Map();
  for (const group of authority.deploymentGroups) {
    if (!group.enabled || group.addressable === false || group.publicModelId.startsWith('sdk-qualification-')) continue;
    const members = group.deploymentIds.map((id) => authority.deployments.find((deployment) => deployment.deploymentId === id)).filter((deployment) => deployment?.enabled);
    const providers = members.map((deployment) => deployment.providerId);
    if (new Set(providers).size < 2) continue;
    for (const deployment of members) {
      if (providers.filter((provider) => provider === deployment.providerId).length !== 1) continue;
      // The deployment's own cell, on the Group's format where it speaks it natively.
      const own = cells.filter((candidate) => candidate.deploymentId === deployment.deploymentId);
      const cell = own.find((candidate) => candidate.dialect === group.clientDialectId) ?? own[0];
      const key = `pinned/${deployment.providerId}/${group.clientDialectId}/${deployment.deploymentId}`;
      if (cell === undefined || pinned.has(key)) continue;
      pinned.set(key, { ...cell, key, clientDialect: group.clientDialectId, operations: ['create'], alias: group.publicModelId, pin: { groupId: group.groupId, providers: [deployment.providerId] } });
    }
  }
  return [...pinned.values()];
}

/**
 * Two ordered cells per model several providers serve: the model's address,
 * unpinned, once in the catalogue's order and once in the reverse provider
 * order a caller sends (the SDKs' providerOrder option, the gateway's
 * x-tokedex-provider-order header). Every Group of a model lists the same
 * members, so one Group stands for the model: the one in its first member's
 * own API format, else the first by API format. A cell is its expected first
 * member's own cell, so a pass means that member served the call: the
 * first member of the current default order, and the first member of its
 * last provider for the reversed order.
 */
export function orderedCells(authority, cells, now) {
  assert.ok(Number.isFinite(now), 'ordered cells require a routing time');
  const deployments = new Map(authority.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const membersOf = (group) => {
    const members = group.deploymentIds.map((id) => deployments.get(id)).filter((deployment) => deployment?.enabled);
    return group.routingStrategy?.routingStrategyId === 'routing.ordered.v1'
      ? retiringLast(members, now, (deployment) => deployment.deprecatedAt) : members;
  };
  const byModel = Map.groupBy(authority.deploymentGroups.filter((group) => group.enabled && group.addressable !== false
    && !group.publicModelId.startsWith('sdk-qualification-') && new Set(membersOf(group).map((deployment) => deployment.providerId)).size >= 2),
  (group) => group.publicModelId);
  const ordered = [];
  for (const [alias, groups] of [...byModel].sort(([a], [b]) => a.localeCompare(b))) {
    const formats = [...groups].sort((a, b) => a.clientDialectId.localeCompare(b.clientDialectId));
    const ownFormat = (group) => cells.some((cell) => cell.deploymentId === membersOf(group)[0].deploymentId && cell.dialect === group.clientDialectId);
    const group = formats.find(ownFormat) ?? formats[0];
    const members = membersOf(group);
    const providers = [...new Set(members.map((deployment) => deployment.providerId))];
    const reversed = [...providers].reverse();
    for (const [variant, order, head] of [['default', undefined, members[0]], ['caller', reversed, members.find((deployment) => deployment.providerId === reversed[0])]]) {
      const own = cells.filter((candidate) => candidate.deploymentId === head.deploymentId);
      const cell = own.find((candidate) => candidate.dialect === group.clientDialectId) ?? own[0];
      if (cell === undefined) continue;
      ordered.push({ ...cell, key: `ordered/${variant}/${group.clientDialectId}/${alias}`, clientDialect: group.clientDialectId, operations: ['create'], alias,
        order: { groupId: group.groupId, ...(order === undefined ? {} : { providers: order }) } });
    }
  }
  return ordered;
}

const toolCapable = (cell) => cell.behaviorBindings.some((binding) => binding.behaviorContractId.includes('function-roundtrip'));

/** Whether a cell binds the adaptive thinking, at its effort, that every handoff turn asks for. */
function servesHandoff(authority, cell) {
  const admits = (binding, parameterId, value) => binding.parameterBindings.some((parameter) => parameter.parameterId === parameterId
    && authority.parameterDomainDefinitions.find((row) => row.parameterDomainId === parameter.parameterDomainId)?.domain.values?.includes(value) === true);
  return cell.behaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.anthropic.messages.adaptive-reasoning.v1'
    && admits(binding, 'reasoning.mode', HANDOFF_REASONING.mode) && admits(binding, 'reasoning.effort', HANDOFF_REASONING.effort));
}

/**
 * Agentic cells: a tool loop the harness drives as an agent would, and a
 * conversation handed between the providers of one model.
 * - `tool-loop`, one per provider: its tool-capable deployment with the
 *   largest context window, called at its own address in its own API.
 *   Also run each native Chat deployment that requires explicit tool selection.
 * - `tool-loop`, pinned: every pinned cell whose deployment speaks Messages
 *   itself (signed thinking beside tool calls), on each of its model's API
 *   formats, so the loop crosses the translation too.
 * - `handoff`, one per Messages Group several Messages hosts serve on one
 *   continuation domain: turn n is pinned to the n-th host, so each host
 *   receives the earlier hosts' tool calls, and their signed thinking where
 *   its bindings admit it (else the report names the loss). A host whose
 *   bindings refuse the handoff's reasoning request is not a hop.
 */
export function agenticCells(authority, cells) {
  const agentic = [];
  const best = new Map();
  for (const cell of cells.filter(toolCapable)) {
    const current = best.get(cell.providerId);
    const rank = (candidate) => candidate.limits?.contextWindowTokens ?? 0;
    if (current === undefined || rank(cell) > rank(current) || (rank(cell) === rank(current) && cell.deploymentId < current.deploymentId)) best.set(cell.providerId, cell);
  }
  const explicitChat = cells.filter((cell) => cell.dialect === 'openai.chat-completions' && cell.requiresExplicitToolChoice && toolCapable(cell));
  const toolLoops = new Map([...best.values(), ...explicitChat].map((cell) => [cell.deploymentId, cell]));
  for (const cell of [...toolLoops.values()].sort((a, b) => a.deploymentId.localeCompare(b.deploymentId))) {
    agentic.push({ ...cell, key: `agentic/tool-loop/${cell.deploymentId}`, scenario: 'tool-loop', operations: ['agent'] });
  }
  const pinned = pinnedCells(authority, cells).filter((cell) => cell.dialect === 'anthropic.messages' && toolCapable(cell));
  for (const cell of pinned) agentic.push({ ...cell, key: `agentic/tool-loop/${cell.key}`, scenario: 'tool-loop', operations: ['agent'] });
  const byGroup = Map.groupBy(pinned.filter((cell) => cell.clientDialect === 'anthropic.messages' && servesHandoff(authority, cell)), (cell) => cell.pin.groupId);
  for (const [groupId, members] of [...byGroup].sort(([a], [b]) => a.localeCompare(b))) {
    const domains = new Set(members.map((cell) => cell.continuationDomainId));
    if (members.length < 2 || domains.size !== 1) continue;
    const hops = [...members].sort((a, b) => a.providerId.localeCompare(b.providerId));
    agentic.push({ ...hops[0], key: `agentic/handoff/${hops[0].alias}/${hops.map((cell) => cell.providerId).join('-')}`, scenario: 'handoff', operations: ['agent'],
      pin: { groupId, providers: [hops[0].providerId] }, hops });
  }
  return agentic;
}

export function schemaCells(authority, cells) {
  const honoring = (cell) => cell.behaviorBindings.filter((binding) => authority.behaviorContractDefinitions.some((definition) =>
    definition.behaviorContractId === binding.behaviorContractId && definition.capabilityId === 'output.json-schema'))
    .flatMap((binding) => binding.parameterBindings).filter((parameter) => parameter.parameterId === 'control.honoring')
    .map((parameter) => authority.parameterDomainDefinitions.find((row) => row.parameterDomainId === parameter.parameterDomainId)?.domain.values ?? []);
  return cells.filter((cell) => cell.key === undefined).flatMap((cell) => {
    const domains = honoring(cell);
    const honoured = domains.length > 0 && domains.every((values) => values.join() === 'EXACT');
    if (!honoured && (domains.length === 0 || domains.some((values) => values.includes('EXACT')))) return [];
    return [{ ...cell, key: `schema/${cell.deploymentId}`, scenario: 'json-schema', schemaHonoured: honoured, operations: ['create'] }];
  });
}

export function budgetCells(cells) {
  // Claude's budget is Anthropic's own documented contract, and its long answers are the costly ones.
  return cells.filter((cell) => cell.key === undefined && cell.thinkingBudget !== undefined && cell.continuationDomainId !== 'anthropic.messages.conversation')
    .map((cell) => ({ ...cell, key: `budget/${cell.deploymentId}`, scenario: 'thinking-budget', operations: ['create'] }));
}

export function liveCells(authority, cells, now) {
  return [...cells, ...pinnedCells(authority, cells), ...orderedCells(authority, cells, now), ...agenticCells(authority, cells), ...schemaCells(authority, cells), ...budgetCells(cells)];
}

/** A pinned cell's authority: its Group with every member and dependency, as the catalogue serves it. */
export function pinnedQualificationAuthority(authority, cell) {
  assert.ok(cell.pin !== undefined, 'a pinned cell names its Group');
  const retained = retainAuthorityClosure(authority, [cell.pin.groupId]);
  assert.ok(retained.deploymentGroups.find((group) => group.groupId === cell.pin.groupId).deploymentIds.includes(cell.deploymentId));
  return retained;
}

/** Keep the planned address and API even when the default host changes while a job waits. */
export function orderedDispatch(authority, cells, cell, now) {
  if (cell.order === undefined || cell.order.providers !== undefined) return cell;
  const deploymentGroups = authority.deploymentGroups.filter((group) => group.groupId === cell.order.groupId);
  const current = orderedCells({ deployments: authority.deployments, deploymentGroups }, cells, now)
    .find((candidate) => candidate.key === cell.key);
  assert.ok(current, `missing default order for ${cell.key}`);
  return { ...current, routingTimeMs: now };
}

/**
 * Live SDK clocks also sign requests. Keep them running and omit only dates
 * whose 14-day windows had not opened at dispatch. Windows already open stay
 * open, so the SDK still orders the original Group on every retry.
 */
export function liveDispatchAuthority(authority, now) {
  const cutoff = now + 14 * 86_400_000;
  const pending = (row) => row.deprecatedAt !== undefined && Date.parse(row.deprecatedAt) > cutoff;
  if (!authority.deployments.some(pending)) return authority;
  const { revision: _revision, contentDigest: _digest, ...fields } = authority;
  const deployments = authority.deployments.map((row) => {
    if (!pending(row)) return row;
    const { deprecatedAt: _date, ...current } = row;
    return current;
  });
  return validateCompiledAuthority(sealArtifact('compiled-provider-configuration.v1', { ...fields, deployments }));
}

/** An ordered cell's authority: its Group with every member and dependency, in the order the catalogue gives them. */
export function orderedQualificationAuthority(authority, cell) {
  assert.ok(cell.order !== undefined, 'an ordered cell names its Group');
  const retained = retainAuthorityClosure(authority, [cell.order.groupId]);
  assert.ok(retained.deploymentGroups.find((group) => group.groupId === cell.order.groupId).deploymentIds.includes(cell.deploymentId));
  return retained;
}

/**
 * A Group's closure with its members in a recorded order, as an operator's
 * order would put them, so a recording replays on the deployment that answered
 * it whatever order the catalogue gives now. An order that lists other members
 * than the Group's is refused.
 */
export function recordedOrderAuthority(authority, groupId, deploymentIds) {
  const group = authority.deploymentGroups.find((candidate) => candidate.groupId === groupId);
  assert.ok(group !== undefined, `no Group ${groupId}`);
  assert.deepEqual([...deploymentIds].sort(), [...group.deploymentIds].sort(), 'a recorded order lists the Group\'s own members');
  const { revision: _revision, contentDigest: _digest, ...fields } = authority;
  const reordered = { ...fields, deploymentGroups: authority.deploymentGroups.map((candidate) => candidate === group
    ? { ...group, deploymentIds: [...deploymentIds] }
    : candidate) };
  return retainAuthorityClosure(sealArtifact('compiled-provider-configuration.v1', reordered), [groupId]);
}

/** Keep exact admitted facts for the selected groups and their full execution dependencies. */
export function retainAuthorityClosure(authority, groupIds, capabilityAuthority) {
  const requested = new Set(groupIds);
  const selected = authority.deploymentGroups.filter((group) => requested.has(group.groupId));
  assert.equal(selected.length, requested.size, 'every selected Group must exist');
  assert.ok(selected.length > 0, 'qualification needs a public Group');

  // Registry identity and ModelGroup carriage are coupled by the public schema.
  // Retain exact source witnesses for each strategy, with all their dependencies.
  const witnesses = new Set(authority.modelGroupStrategies?.map((strategy) => {
    const candidates = authority.modelGroups.filter((group) =>
      group.modelGroupStrategy.modelGroupStrategyId === strategy.modelGroupStrategyId
      && group.modelGroupStrategy.modelGroupStrategyVersion === strategy.modelGroupStrategyVersion);
    const references = (group) => group.models.flatMap((member) => member.deploymentGroups);
    candidates.sort((left, right) => references(left).length - references(right).length
      || left.modelGroupId.localeCompare(right.modelGroupId));
    assert.ok(candidates[0], 'installed strategy must retain a source ModelGroup witness');
    return candidates[0];
  }));
  const modelGroups = authority.modelGroups?.filter((group) => witnesses.has(group))
    .sort((left, right) => left.modelGroupId < right.modelGroupId ? -1 : left.modelGroupId > right.modelGroupId ? 1 : 0);
  const ids = new Set(selected.map((group) => group.groupId));
  for (const modelGroup of modelGroups ?? []) for (const member of modelGroup.models) {
    for (const reference of member.deploymentGroups) ids.add(reference.groupId);
  }
  // A directly selected hidden provider route needs the address that authorizes it.
  for (const group of authority.deploymentGroups) {
    if (group.routing.whenUnavailableGroupId !== undefined && ids.has(group.routing.whenUnavailableGroupId)) ids.add(group.groupId);
  }
  let previous;
  do {
    previous = ids.size;
    for (const group of authority.deploymentGroups.filter((candidate) => ids.has(candidate.groupId))) {
      for (const rule of group.routing.fallbackRules) for (const id of rule.fallbackGroupIds) ids.add(id);
      for (const route of group.routing.capabilityRoutes ?? []) ids.add(route.groupId);
      if (group.routing.whenUnavailableGroupId !== undefined) ids.add(group.routing.whenUnavailableGroupId);
    }
  } while (previous !== ids.size);
  const deploymentGroups = authority.deploymentGroups.filter((group) => ids.has(group.groupId));
  const deploymentIds = new Set(deploymentGroups.flatMap((group) => group.deploymentIds));
  const deployments = authority.deployments.filter((deployment) => deploymentIds.has(deployment.deploymentId));
  const projectionContracts = authority.projectionContracts.filter((projection) => deploymentGroups.some((group) =>
    group.projectionContract.projectionContractId === projection.projectionContractId
    && group.projectionContract.projectionContractVersion === projection.projectionContractVersion));
  const routingStrategies = authority.routingStrategies.filter((strategy) => deploymentGroups.some((group) =>
    group.routingStrategy.routingStrategyId === strategy.routingStrategyId
    && group.routingStrategy.routingStrategyVersion === strategy.routingStrategyVersion));
  const contracts = new Set();
  const domains = new Set();
  const references = (value) => {
    if (Array.isArray(value)) { value.forEach(references); return; }
    if (value === null || typeof value !== 'object') return;
    for (const [key, member] of Object.entries(value)) {
      if (key === 'behaviorContractId') contracts.add(member);
      if (key === 'parameterDomainId') domains.add(member);
      references(member);
    }
  };
  references([deploymentGroups, deployments, projectionContracts, routingStrategies]);
  const { revision: _revision, contentDigest: _digest, ...source } = authority;
  const retained = sealArtifact('compiled-provider-configuration.v1', {
    ...source, deployments, deploymentGroups, projectionContracts, routingStrategies,
    ...(modelGroups === undefined ? {} : { modelGroups }),
    behaviorContractDefinitions: authority.behaviorContractDefinitions.filter((row) => contracts.has(row.behaviorContractId)),
    parameterDomainDefinitions: authority.parameterDomainDefinitions.filter((row) => domains.has(row.parameterDomainId)),
  });
  return capabilityAuthority === undefined ? validateCompiledAuthority(retained) : validateCompiledProviderConfiguration(retained, capabilityAuthority);
}

/** An AWS access key id's shape, for a signing host's placeholder companion. */
const PLACEHOLDER_ACCESS_KEY_ID = 'AKIDREPLAYFIXTURE';

/** Placeholder credentials: every Deployment's key, each signing companion it requires, and every tenant slot value. */
export function fixtureCredentials(authority, key) {
  const credentials = {};
  for (const deployment of authority.deployments) {
    credentials[deployment.credentialResolverRef.reference] = key;
    for (const operation of deployment.operations ?? []) {
      for (const name of companionReferences(operation.authProfile ?? { type: 'none' }).required) credentials[name] = PLACEHOLDER_ACCESS_KEY_ID;
    }
    for (const [slot, ref] of Object.entries(deployment.slotResolverRefs ?? {})) {
      credentials[ref.reference] = placeholderSlotValue(deployment.slots[slot]);
    }
  }
  return credentials;
}

/** Where a deployment's operation is called and what authorizes it, as each live and recorded call checks it. */
export function callTarget(deployment, operation) {
  return {
    providerId: deployment.providerId,
    providerApiId: deployment.providerApiId,
    providerApiOrigin: deployment.providerApiOrigin,
    ...(deployment.nativeTransport === undefined ? {} : { nativeTransport: deployment.nativeTransport }),
    ...(deployment.modelPathSegments === undefined ? {} : { modelPathSegments: deployment.modelPathSegments }),
    dialect: operation.providerDialectId,
    ...(operation.requiresExplicitToolChoice ? { requiresExplicitToolChoice: true } : {}),
    upstreamModelId: deployment.wireModelId ?? deployment.upstreamModelId,
    credential: deployment.credentialResolverRef.reference,
    // A host that signs each request (Bedrock's SigV4) reads companions beside its key: the access key id, and a session token when one is set.
    ...(companionReferences(operation.authProfile ?? { type: 'none' }).required.length === 0 ? {} : { companions: companionReferences(operation.authProfile) }),
    // A SigV4 profile that names a Bedrock API key authorizes with that key alone when the key pair is absent.
    ...(operation.authProfile?.type === 'aws-sigv4' && operation.authProfile.bearerTokenReference !== undefined ? { bearerToken: operation.authProfile.bearerTokenReference } : {}),
    // A host that exchanges its key for an access token first (Vertex's service account) calls its reviewed token endpoint before the dispatch.
    ...(operation.authProfile?.type === 'oauth2-jwt-bearer' ? { tokenEndpoint: operation.authProfile.tokenEndpoint } : {}),
    // Tenant slots (Azure's resource name) fill the origin template.
    ...(deployment.slotResolverRefs === undefined ? {} : { slots: deployment.slots, slotResolverRefs: deployment.slotResolverRefs }),
  };
}

/** Expose each reviewed deployment without changing its native authority. */
export async function qualificationAuthority({ allResponsesControls = false, catalogue } = {}) {
  // `catalogue` is another revision's compiled.v1.json text (live-plan.mjs).
  const bytes = catalogue ?? await readFile(cataloguePath, 'utf8');
  const installed = catalogue === undefined;
  const key = `${installed}/${allResponsesControls}/${createHash('sha256').update(bytes).digest('hex')}`;
  if (authorities.has(key)) return structuredClone(authorities.get(key));
  const source = JSON.parse(bytes);
  const contents = validateCatalogueFile(source);
  const registries = contents.registries;
  const groups = [];
  const cells = [];
  // A provider dialect no client speaks (Cohere's) has no native public
  // projection to qualify through; it is skipped and named here.
  const skipped = [];
  const strategy = registries.routingStrategy.strategies.find((row) => row.routingStrategyId === 'routing.single.v1');
  assert.ok(strategy, 'installed authority must include its single-attempt strategy');
  for (const deployment of contents.compiled.deployments) {
    if (!deployment.enabled) continue;
    for (const operation of deployment.operations) {
      if (!registries.projectionContract.contracts.some((row) => row.clientDialectId === operation.providerDialectId)) {
        skipped.push({ deploymentId: deployment.deploymentId, operationId: operation.operationId, reason: 'no-public-client-dialect' });
        continue;
      }
      // A native public projection preserves the deployment's protocol and
      // prevents the facade's dialect preference from selecting another API.
      const projections = registries.projectionContract.contracts.filter((row) =>
        row.nativeProtocolId === operation.providerDialectId
        && row.nativeOperationId === operation.nativeOperationId
        && row.clientDialectId === operation.providerDialectId);
      projections.sort((a, b) => b.behaviorCeiling.length - a.behaviorCeiling.length || a.projectionContractId.localeCompare(b.projectionContractId));
      const projection = projections[0];
      assert.ok(projection, `no native public projection for ${deployment.deploymentId}/${operation.operationId}`);
      const ceiling = new Set(projection.behaviorCeiling.map((binding) => binding.behaviorContractId));
      const behaviorSelections = operation.effectiveBehaviorBindings.filter((binding) => ceiling.has(binding.behaviorContractId));
      const groupId = `sdk-qualification-${createHash('sha256').update(`${deployment.deploymentId}/${operation.operationId}`).digest('hex').slice(0, 32)}`;
      const alias = groupId;
      groups.push({
        groupId,
        clientDialectId: projection.clientDialectId,
        publicModelId: alias,
        projectionContractRef: {
          projectionContractId: projection.projectionContractId,
          projectionContractVersion: projection.projectionContractVersion,
        },
        enabled: true,
        discovery: { listed: false },
        deploymentIds: [deployment.deploymentId],
        operationId: projection.semanticOperationId,
        ...(projection.semanticOperationId === operation.operationId ? {} : { targetOperationId: operation.operationId }),
        behaviorSelections,
        routing: {
          routingStrategyRef: { routingStrategyId: strategy.routingStrategyId, routingStrategyVersion: strategy.routingStrategyVersion },
          maxTotalNativeAttempts: 1,
          withinGroupRetryableFailureClasses: [],
          fallbackRules: [],
        },
      });
      let referenceAlias;
      let responsesAlias;
      let referenceUnavailable;
      if (operation.providerDialectId !== 'openai.responses' && (allResponsesControls || operation.providerDialectId !== 'openai.chat-completions')) {
        // Explicit Responses controls exercise the same deployment through a
        // separate public projection, including its stored-response contract.
        const responseProjection = registries.projectionContract.contracts.find((row) => row.clientDialectId === 'openai.responses');
        assert.ok(responseProjection);
        const responseCeiling = new Set(responseProjection.behaviorCeiling.map((binding) => binding.behaviorContractId));
        const responseGroup = {
          ...groups.at(-1),
          groupId: `${alias}-responses-control`,
          publicModelId: `${alias}-responses-control`,
          clientDialectId: responseProjection.clientDialectId,
          projectionContractRef: { projectionContractId: responseProjection.projectionContractId, projectionContractVersion: responseProjection.projectionContractVersion },
          operationId: responseProjection.semanticOperationId,
          targetOperationId: operation.operationId,
          behaviorSelections: operation.effectiveBehaviorBindings.filter((binding) => responseCeiling.has(binding.behaviorContractId)),
        };
        // The installed projection can be narrower than the deployment's
        // reviewed approvals. An optional reference control must not expand it.
        const responseFidelity = deriveGroupOperationFidelity([operation], responseProjection);
        try {
          assertWireApprovals([{
            ...responseGroup,
            operations: [{ providerDialectId: operation.providerDialectId, ...responseFidelity }],
          }], [deployment]);
        } catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith(`Deployment Group ${responseGroup.groupId} serves ${deployment.deploymentId}, whose wire lacks `)) throw error;
          referenceUnavailable = 'unapproved-responses-projection';
        }
        if (referenceUnavailable === undefined) {
          responsesAlias = responseGroup.publicModelId;
          if (operation.providerDialectId !== 'openai.chat-completions') referenceAlias = responsesAlias;
          groups.push(responseGroup);
        }
      }
      cells.push({
        deploymentId: deployment.deploymentId,
        ...callTarget(deployment, operation),
        continuationDomainId: operation.continuationDomainId,
        operationId: operation.operationId,
        alias,
        ...(referenceAlias === undefined ? {} : { referenceAlias }),
        ...(referenceUnavailable === undefined ? {} : { referenceUnavailable }),
        responsesAlias: responsesAlias ?? alias,
        behaviorBindings: behaviorSelections,
        limits: deployment.limits,
        ...(deployment.native?.messagesWire?.thinkingBlock === 'accepted' ? {
          thinkingBudget: deployment.native.messagesWire.thinkingBudget ?? 'accepted',
          minimumThinkingBudgetWithoutEffort: deployment.native.messagesWire.minimumThinkingBudgetWithoutEffort,
        } : {}),
      });
    }
  }
  const { revision: _revision, contentDigest: _contentDigest, ...tenant } = contents.tenantConfiguration;
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    ...tenant,
    deploymentGroups: [...tenant.deploymentGroups, ...groups],
  });
  const authority = compileProviderConfiguration({
    catalogue: contents.catalogue,
    tenantConfiguration,
    adapterRegistry: registries.adapter,
    behaviorContractRegistry: registries.behaviorContract,
    projectionContractRegistry: registries.projectionContract,
    routingStrategyRegistry: registries.routingStrategy,
    modelGroupStrategyRegistry: registries.modelGroupStrategy,
    modelMetadata: contents.modelMetadata,
  });
  // Compilation validated the projection against this catalogue's sealed registries.
  // Only the authority used to make calls also has to match the installed SDK.
  if (installed) validateCompiledAuthority(authority);
  assert.deepEqual(authority.deployments, contents.compiled.deployments, 'qualification must not modify deployment definitions');
  assert.equal(new Set(cells.map((cell) => `${cell.deploymentId}/${cell.operationId}`)).size, cells.length);
  for (const cell of cells) {
    const group = authority.deploymentGroups.find((group) => group.publicModelId === cell.alias);
    assert.deepEqual(group.deploymentIds, [cell.deploymentId]);
    assert.equal(group.routing.maxTotalNativeAttempts, 1);
    assert.deepEqual(group.routing.fallbackRules, []);
  }
  const result = { authority, cells, skipped, sourceDigest: contents.compiled.contentDigest };
  authorities.set(key, result);
  // Keep the latest projections as the planner moves between catalogue revisions.
  while (authorities.size > 2) authorities.delete(authorities.keys().next().value);
  return structuredClone(result);
}
